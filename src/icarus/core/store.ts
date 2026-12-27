/**
 * The journal: what was about to happen is written before it happens, so a
 * crash can never turn into a silent second attempt. The same file carries
 * approvals, grants and the stop switch, which lets the console and the command
 * line talk to every running server without ports to agree on.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, renameSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { DatabaseSync } from 'node:sqlite'
import { homeFile } from './paths.js'

const require = createRequire(import.meta.url)
export const KEEP_MS = 14 * 24 * 60 * 60 * 1000
const BEAT_MS = 5000
const DEAD_MS = 60_000

export type ActionState = 'intent' | 'done' | 'failed' | 'refused' | 'unknown' | 'settled'
export type ApprovalStatus = 'pending' | 'granted' | 'denied' | 'expired' | 'used' | 'void'

export interface ActionRow {
  id: number; ts: number; owner: string; task: number | null; machine: string; app: string; window: string
  kind: string; target: string; effect: string; state: ActionState; note: string; target_key: string; approval: number | null
}

export interface ApprovalRow {
  id: number; created: number; expires: number; owner: string; task: number | null; kind: 'step' | 'scope' | 'point'
  scope: string; summary: string; fingerprint: string; status: ApprovalStatus; answer: string; decided: number | null
}

export interface TaskRow {
  id: number; owner: string; goal: string; done_when: string; max_steps: number; deadline: number
  steps: number; state: 'open' | 'finished' | 'stopped' | 'over_limit' | 'abandoned'; created: number; ended: number | null; outcome: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS owners (owner TEXT PRIMARY KEY, pid INTEGER NOT NULL, beat INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS actions (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, owner TEXT NOT NULL, task INTEGER,
  machine TEXT NOT NULL, app TEXT NOT NULL, window TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, effect TEXT NOT NULL,
  state TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', target_key TEXT NOT NULL, approval INTEGER);
CREATE INDEX IF NOT EXISTS actions_open ON actions (state, machine, target_key);
CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, expires INTEGER NOT NULL,
  owner TEXT NOT NULL, task INTEGER, kind TEXT NOT NULL, scope TEXT NOT NULL, summary TEXT NOT NULL, fingerprint TEXT NOT NULL,
  status TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '', decided INTEGER);
CREATE INDEX IF NOT EXISTS approvals_print ON approvals (fingerprint, status);
CREATE TABLE IF NOT EXISTS grants (scope TEXT NOT NULL, holder TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (scope, holder));
CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, goal TEXT NOT NULL, done_when TEXT NOT NULL,
  max_steps INTEGER NOT NULL, deadline INTEGER NOT NULL, steps INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
  created INTEGER NOT NULL, ended INTEGER, outcome TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS control (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

function open(file: string): DatabaseSync {
  const { DatabaseSync: Database } = require('node:sqlite') as typeof import('node:sqlite')
  const attempt = (): DatabaseSync => {
    const db = new Database(file)
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
      db.exec(SCHEMA)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  try {
    return attempt()
  } catch (error) {
    // A file that is not a database is set aside, never deleted; anything else (locked, disk full) is real.
    if (!/not a database|malformed/i.test(String(error)) || !existsSync(file)) throw error
    renameSync(file, `${file}.damaged-${Date.now()}`)
    return attempt()
  }
}

export class Store {
  readonly owner = `${process.pid}-${randomBytes(4).toString('hex')}`
  readonly file: string
  private db: DatabaseSync
  private timer: NodeJS.Timeout | undefined

  constructor(file = homeFile('journal.db'), options: { presence?: boolean } = {}) {
    this.file = file
    this.db = open(file)
    for (const name of [file, `${file}-wal`, `${file}-shm`]) {
      try { chmodSync(name, 0o600) } catch { /* not there yet */ }
    }
    this.prune()
    if (options.presence !== false) {
      this.beat()
      this.timer = setInterval(() => { try { this.beat() } catch { /* a busy database: the next beat will do */ } }, BEAT_MS)
      this.timer.unref()
    }
    this.recover()
  }

  close(): void {
    if (this.timer) clearInterval(this.timer)
    try {
      this.run('DELETE FROM owners WHERE owner = ?', this.owner)
      this.run("UPDATE approvals SET status = 'void' WHERE owner = ? AND status = 'pending'", this.owner)
      this.db.close()
    } catch { /* already closed */ }
  }

  private run(sql: string, ...values: Array<string | number | null>) {
    return this.db.prepare(sql).run(...values)
  }

  private all<T>(sql: string, ...values: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...values) as T[]
  }

  private one<T>(sql: string, ...values: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined
  }

  private beat(): void {
    this.run('INSERT INTO owners (owner, pid, beat) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET beat = excluded.beat', this.owner, process.pid, Date.now())
  }

  private prune(): void {
    const before = Date.now() - KEEP_MS
    this.run('DELETE FROM actions WHERE ts < ?', before)
    this.run('DELETE FROM approvals WHERE created < ?', before)
    this.run('DELETE FROM tasks WHERE created < ?', before)
    this.run("DELETE FROM grants WHERE holder != 'always' AND created < ?", before)
  }

  /** Steps a dead process had started: what happened to them is unknown, and they are never sent again. */
  recover(): number {
    const open = this.all<{ owner: string; pid: number | null; beat: number | null }>(
      "SELECT DISTINCT a.owner, o.pid, o.beat FROM actions a LEFT JOIN owners o ON o.owner = a.owner WHERE a.state = 'intent'")
    let count = 0
    for (const row of open) {
      if (row.owner === this.owner) continue
      if (row.pid !== null && row.beat !== null && alive(row.pid) && Date.now() - row.beat < DEAD_MS) continue
      count += Number(this.run("UPDATE actions SET state = 'unknown', note = 'the process stopped before the outcome was recorded' WHERE owner = ? AND state = 'intent'", row.owner).changes)
      this.run('DELETE FROM owners WHERE owner = ?', row.owner)
    }
    return count
  }

  // Actions

  intent(row: { task: number | null; machine: string; app: string; window: string; kind: string; target: string; effect: string; targetKey: string; approval?: number | null }): number {
    return Number(this.run(
      "INSERT INTO actions (ts, owner, task, machine, app, window, kind, target, effect, state, target_key, approval) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?)",
      Date.now(), this.owner, row.task, row.machine, row.app, row.window, row.kind, row.target, row.effect, row.targetKey, row.approval ?? null,
    ).lastInsertRowid)
  }

  outcome(id: number, state: ActionState, note = ''): void {
    this.run('UPDATE actions SET state = ?, note = ? WHERE id = ?', state, note.slice(0, 500), id)
  }

  note(row: { task: number | null; machine: string; app: string; window: string; kind: string; target: string; effect: string; state: ActionState; note: string }): number {
    const id = this.intent({ ...row, targetKey: '' })
    this.outcome(id, row.state, row.note)
    return id
  }

  action(id: number): ActionRow | undefined {
    return this.one<ActionRow>('SELECT * FROM actions WHERE id = ?', id)
  }

  unknownFor(machine: string, targetKey: string): ActionRow | undefined {
    this.recover()
    return this.one<ActionRow>("SELECT * FROM actions WHERE state = 'unknown' AND machine = ? AND target_key = ? ORDER BY id DESC LIMIT 1", machine, targetKey)
  }

  unknown(): ActionRow[] {
    this.recover()
    return this.all<ActionRow>("SELECT * FROM actions WHERE state = 'unknown' ORDER BY id DESC LIMIT 20")
  }

  recent(limit: number, task?: number): ActionRow[] {
    return task === undefined
      ? this.all<ActionRow>('SELECT * FROM actions ORDER BY id DESC LIMIT ?', limit).reverse()
      : this.all<ActionRow>('SELECT * FROM actions WHERE task = ? ORDER BY id DESC LIMIT ?', task, limit).reverse()
  }

  /** Steps being carried out right now, by any server on this machine. */
  running(): ActionRow[] {
    this.recover()
    return this.all<ActionRow>("SELECT * FROM actions WHERE state = 'intent' ORDER BY id")
  }

  // Approvals

  private expire(): void {
    this.run("UPDATE approvals SET status = 'expired' WHERE status IN ('pending', 'granted') AND expires < ?", Date.now())
  }

  createApproval(row: { task: number | null; kind: 'step' | 'scope' | 'point'; scope: string; summary: string; fingerprint: string; ttlMs: number }): number {
    const now = Date.now()
    return Number(this.run(
      "INSERT INTO approvals (created, expires, owner, task, kind, scope, summary, fingerprint, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')",
      now, now + row.ttlMs, this.owner, row.task, row.kind, row.scope, row.summary.slice(0, 500), row.fingerprint,
    ).lastInsertRowid)
  }

  approval(id: number): ApprovalRow | undefined {
    this.expire()
    return this.one<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id)
  }

  /** The latest request of this process for exactly this thing. */
  findApproval(fingerprint: string): ApprovalRow | undefined {
    this.expire()
    return this.one<ApprovalRow>('SELECT * FROM approvals WHERE owner = ? AND fingerprint = ? ORDER BY id DESC LIMIT 1', this.owner, fingerprint)
  }

  pendingApprovals(): ApprovalRow[] {
    this.expire()
    return this.all<ApprovalRow>("SELECT a.* FROM approvals a JOIN owners o ON o.owner = a.owner WHERE a.status = 'pending' ORDER BY a.id")
  }

  decide(id: number, status: 'granted' | 'denied', answer = ''): boolean {
    this.expire()
    return Number(this.run("UPDATE approvals SET status = ?, answer = ?, decided = ? WHERE id = ? AND status = 'pending'", status, answer, Date.now(), id).changes) > 0
  }

  /** A yes is good once. */
  spend(id: number): boolean {
    this.expire()
    return Number(this.run("UPDATE approvals SET status = 'used' WHERE id = ? AND status = 'granted'", id).changes) > 0
  }

  voidOtherSteps(scope: string, keep: string): void {
    this.run("UPDATE approvals SET status = 'void' WHERE owner = ? AND kind IN ('step', 'point') AND scope = ? AND fingerprint != ? AND status IN ('pending', 'granted')", this.owner, scope, keep)
  }

  // Grants

  grant(scope: string, holder: string): void {
    this.run('INSERT INTO grants (scope, holder, created) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', scope, holder, Date.now())
  }

  granted(scope: string, holders: string[]): boolean {
    return holders.some(holder => this.one('SELECT 1 FROM grants WHERE scope = ? AND holder = ?', scope, holder) !== undefined)
  }

  grants(): Array<{ scope: string; holder: string }> {
    return this.all('SELECT scope, holder FROM grants ORDER BY created')
  }

  revoke(scope: string): number {
    return Number(this.run('DELETE FROM grants WHERE scope = ?', scope).changes)
  }

  // Stop switch

  stoppedSince(): number | null {
    const row = this.one<{ v: string }>("SELECT v FROM control WHERE k = 'stopped'")
    return row ? Number(row.v) : null
  }

  stop(): void {
    this.run("INSERT INTO control (k, v) VALUES ('stopped', ?) ON CONFLICT(k) DO NOTHING", String(Date.now()))
    this.run("UPDATE approvals SET status = 'denied', answer = 'stopped', decided = ? WHERE status IN ('pending', 'granted')", Date.now())
    this.run("UPDATE tasks SET state = 'stopped', ended = ? WHERE state = 'open'", Date.now())
    this.run("DELETE FROM grants WHERE scope LIKE 'points:%'")
  }

  resume(): void {
    this.run("DELETE FROM control WHERE k = 'stopped'")
  }

  // Tasks

  beginTask(goal: string, doneWhen: string, maxSteps: number, deadline: number): number {
    this.run("UPDATE tasks SET state = 'abandoned', ended = ? WHERE owner = ? AND state = 'open'", Date.now(), this.owner)
    return Number(this.run("INSERT INTO tasks (owner, goal, done_when, max_steps, deadline, state, created) VALUES (?, ?, ?, ?, ?, 'open', ?)",
      this.owner, goal.slice(0, 1000), doneWhen, maxSteps, deadline, Date.now()).lastInsertRowid)
  }

  task(id: number): TaskRow | undefined {
    return this.one<TaskRow>('SELECT * FROM tasks WHERE id = ?', id)
  }

  /** The task this server is working on, open or just closed by a limit or a stop. */
  currentTask(): TaskRow | undefined {
    return this.one<TaskRow>('SELECT * FROM tasks WHERE owner = ? ORDER BY id DESC LIMIT 1', this.owner)
  }

  openTasks(): TaskRow[] {
    return this.all<TaskRow>("SELECT t.* FROM tasks t JOIN owners o ON o.owner = t.owner WHERE t.state = 'open' ORDER BY t.id")
  }

  countStep(id: number): void {
    this.run('UPDATE tasks SET steps = steps + 1 WHERE id = ?', id)
  }

  endTask(id: number, state: TaskRow['state'], outcome = ''): void {
    this.run('UPDATE tasks SET state = ?, ended = ?, outcome = ? WHERE id = ?', state, Date.now(), outcome.slice(0, 4000), id)
  }
}
