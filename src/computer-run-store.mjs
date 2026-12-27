import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

const EMPTY = Object.freeze({ version: 1, runs: [] })

function clone(value) { return structuredClone(value) }

/**
 * Durable run-record port. Production must implement this against PostgreSQL
 * with a row lock; this JSON implementation is deliberately only for the
 * single-controller E2E canary.
 */
export class FileComputerRunStore {
  constructor(root) {
    this.root = root
    this.file = path.join(root, 'computer-runs.json')
    this.queue = Promise.resolve()
  }

  async #read() {
    try { return JSON.parse(await readFile(this.file, 'utf8')) }
    catch (error) {
      if (error.code === 'ENOENT') return clone(EMPTY)
      throw error
    }
  }

  async #write(data) {
    await mkdir(this.root, { recursive: true })
    const temporary = `${this.file}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`)
    await rename(temporary, this.file)
  }

  async transaction(callback) {
    const work = this.queue.then(async () => {
      const data = await this.#read()
      const result = await callback(data.runs)
      await this.#write(data)
      return clone(result)
    })
    this.queue = work.catch(() => {})
    return work
  }

  // Reading writes nothing.
  async list() { await this.queue; return (await this.#read()).runs }
  async get(computerRunId) { return (await this.list()).find(run => run.computer_run_id === computerRunId) ?? null }
}

/**
 * The same port on SQLite, for a service that keeps many runs: one run is read by
 * its number, and a change is committed whole. The runs of the JSON store next to
 * it are taken over once.
 */
export class SqliteComputerRunStore {
  constructor(root) {
    this.root = root
    this.file = path.join(root, 'computer-runs.db')
    this.queue = Promise.resolve()
    this.opening = null
    /** Desktops kept ready, written down so a restart can shut them down. */
    this.warm = {
      add: async id => { (await this.#db()).prepare('INSERT OR IGNORE INTO warm (sandbox_id) VALUES (?)').run(id) },
      remove: async id => { (await this.#db()).prepare('DELETE FROM warm WHERE sandbox_id = ?').run(id) },
      list: async () => (await this.#db()).prepare('SELECT sandbox_id FROM warm').all().map(row => row.sandbox_id),
    }
  }

  #db() {
    return this.opening ??= this.#open().catch(error => { this.opening = null; throw error })
  }

  async #open() {
    const { DatabaseSync } = await import('node:sqlite')
    await mkdir(this.root, { recursive: true })
    const db = new DatabaseSync(this.file)
    await chmod(this.file, 0o600)
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    db.exec('CREATE TABLE IF NOT EXISTS runs (computer_run_id TEXT PRIMARY KEY, run TEXT NOT NULL)')
    db.exec('CREATE TABLE IF NOT EXISTS warm (sandbox_id TEXT PRIMARY KEY)')
    const old = path.join(this.root, 'computer-runs.json')
    let kept = null
    try { kept = JSON.parse(await readFile(old, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (kept) {
      const insert = db.prepare('INSERT OR IGNORE INTO runs (computer_run_id, run) VALUES (?, ?)')
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const run of kept.runs ?? []) insert.run(run.computer_run_id, JSON.stringify(run))
        db.exec('COMMIT')
      } catch (error) { db.exec('ROLLBACK'); throw error }
      await rename(old, `${old}.imported`)
    }
    return db
  }

  async transaction(callback) {
    const work = this.queue.then(async () => {
      const db = await this.#db()
      db.exec('BEGIN IMMEDIATE')
      try {
        const rows = db.prepare('SELECT run FROM runs ORDER BY rowid').all()
        const runs = rows.map(row => JSON.parse(row.run))
        const result = await callback(runs)
        const save = db.prepare('INSERT INTO runs (computer_run_id, run) VALUES (?, ?) ON CONFLICT (computer_run_id) DO UPDATE SET run = excluded.run')
        runs.forEach((run, index) => {
          const json = JSON.stringify(run)
          if (json !== rows[index]?.run) save.run(run.computer_run_id, json)
        })
        db.exec('COMMIT')
        return clone(result)
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
    this.queue = work.catch(() => {})
    return work
  }

  async list() { return (await this.#db()).prepare('SELECT run FROM runs ORDER BY rowid').all().map(row => JSON.parse(row.run)) }

  async get(computerRunId) {
    const row = (await this.#db()).prepare('SELECT run FROM runs WHERE computer_run_id = ?').get(computerRunId)
    return row ? JSON.parse(row.run) : null
  }

  async close() {
    await this.queue
    if (this.opening) (await this.opening).close()
    this.opening = null
  }
}

export const POSTGRES_COMPUTER_POOL_SCHEMA = `
CREATE TABLE computer_runs (
  computer_run_id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  client_id TEXT NOT NULL,
  client_run_id TEXT,
  agent_run_id TEXT,
  idempotency_key TEXT,
  objective TEXT NOT NULL,
  browser_plan JSONB NOT NULL,
  allowed_domains JSONB NOT NULL,
  limits JSONB NOT NULL,
  status TEXT NOT NULL,
  sandbox_id TEXT,
  lease_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  result JSONB,
  evidence JSONB NOT NULL DEFAULT '[]'::jsonb
);
CREATE TABLE computer_run_events (
  computer_run_id UUID NOT NULL REFERENCES computer_runs(computer_run_id) ON DELETE CASCADE,
  event_id BIGINT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (computer_run_id, event_id)
);
CREATE UNIQUE INDEX computer_runs_org_idempotency_idx
  ON computer_runs (organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX computer_runs_active_lease_idx
  ON computer_runs (status, lease_expires_at)
  WHERE status IN ('queued', 'starting', 'agent', 'human', 'paused');
`
