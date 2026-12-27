// Cloud desktops, without a cloud: the E2B desktop is played by this computer.
// What is checked: cancel while starting, cancel after a restart, the desktop kept
// ready, the run store with many runs, and that no key is ever put into a desktop.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { ComputerPoolManager } from '../src/computer-pool-manager.mjs'
import { createComputerPoolServer } from '../src/computer-pool-server.mjs'
import { FileComputerRunStore, SqliteComputerRunStore } from '../src/computer-run-store.mjs'
import { createE2BOperatorFactories } from '../src/e2b-operator-factory.mjs'
import { createDecisionRelay, createHostDecisionEngine, DECIDE_MARK } from '../src/operator/host-decisions.mjs'
import { findBrowser } from '../dist/machines/browser.js'
import { cloudMachine } from '../dist/remote/cloud.js'
import { CLI, serve, tempHome } from './helpers.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const temp = () => mkdtemp(path.join(os.tmpdir(), 'icarus-cloud-'))
const job = (suffix = '1') => ({
  organization_id: 'org-1', agent_run_id: `agent-${suffix}`, objective: 'Read the public example site.', allowed_domains: ['example.com'],
  browser_plan: { startUrl: 'https://example.com', completion: { kind: 'visible_text', selector: 'h1' } },
})
const gate = () => { let open; const wait = new Promise(resolve => { open = resolve }); return { wait, open } }

/** A stand-in for `@e2b/desktop`: which desktops exist and what was put into them. */
function fakeCloud({ createMs = 0, ready = () => true } = {}) {
  const alive = new Set()
  const given = []
  const closed = []
  let made = 0
  const Sandbox = {
    create: async (template, options) => {
      await sleep(createMs)
      const sandboxId = `sandbox-${++made}`
      alive.add(sandboxId)
      given.push({ template, options })
      return {
        sandboxId,
        files: { write: async (file, content) => { given.push({ file, content }) } },
        commands: { run: async (command, options = {}) => {
          given.push({ command, options: { ...options, onStdout: undefined } })
          return options.background ? { kill: async () => {} } : { exitCode: alive.has(sandboxId) ? 0 : 1, stdout: '' }
        } },
        setTimeout: async () => {},
        waitAndVerify: async () => ready(sandboxId),
        kill: async () => { alive.delete(sandboxId); closed.push(sandboxId) },
      }
    },
    kill: async id => { closed.push(id); return alive.delete(id) },
  }
  return { Sandbox, alive, given, closed, made: () => made }
}

function poolFor(cloud, store, more = {}) {
  const { computerFactory } = createE2BOperatorFactories({ Sandbox: cloud.Sandbox, template: 'template' })
  return new ComputerPoolManager({
    store,
    destroyComputer: id => cloud.Sandbox.kill(id),
    createComputer: async (run, { onSandbox } = {}) => {
      const computer = await computerFactory({ run, onSandbox })
      computer.kill = computer.destroy
      return computer
    },
    ...more,
  })
}

async function listen(pool) {
  const server = createComputerPoolServer({ pool, authorize: async () => ({ organization_id: 'org-1' }), executeRun: async () => {} })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/v1/computer-runs`
  return {
    call: async (url = '', method = 'GET', body) => (await fetch(`${base}${url}`, { method, body: body && JSON.stringify(body), headers: { 'content-type': 'application/json' } })).json(),
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}

async function until(check, what) {
  // Long enough for a browser to start on a busy computer; it returns as soon as the thing has happened.
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    if (await check()) return
    await sleep(10)
  }
  assert.fail(`never happened: ${what}`)
}

for (const [moment, createMs] of [['before the desktop has a number', 150], ['while the desktop is being set up', 0]]) {
  test(`cancel ${moment}: the desktop is shut down and the run stays cancelled`, async t => {
    const setup = gate()
    const cloud = fakeCloud({ createMs, ready: () => setup.wait.then(() => true) })
    const pool = poolFor(cloud, new SqliteComputerRunStore(await temp()))
    const api = await listen(pool)
    t.after(() => api.close())
    const submitted = await api.call('', 'POST', job())
    if (!createMs) await until(async () => (await pool.get(submitted.computer_run_id)).sandbox_id, 'the desktop number is stored')
    const cancelled = await api.call(`/${submitted.computer_run_id}/cancel`, 'POST', {})
    assert.equal(cancelled.status, 'cancelled')
    setup.open()
    await until(async () => cloud.made() === 1 && !cloud.alive.size && !pool.provisioning.size, 'the desktop is gone')
    const run = await pool.get(submitted.computer_run_id)
    assert.equal(run.status, 'cancelled')
    assert.ok(run.desktop_closed_at)
    assert.equal(pool.getComputer(submitted.computer_run_id), null)
  })
}

test('the service restarts during a run; cancelling then still shuts the desktop down', async t => {
  const dir = await temp()
  const cloud = fakeCloud()
  const before = poolFor(cloud, new SqliteComputerRunStore(dir))
  const run = await before.submit(job())
  assert.equal(run.status, 'agent')
  assert.equal(cloud.alive.size, 1)

  const after = poolFor(cloud, new SqliteComputerRunStore(dir))
  await after.recover()
  const api = await listen(after)
  t.after(() => api.close())
  assert.equal((await api.call(`/${run.computer_run_id}`)).status, 'agent')
  assert.equal((await api.call(`/${run.computer_run_id}/cancel`, 'POST', {})).status, 'cancelled')
  assert.equal(cloud.alive.size, 0)
})

test('a run that was starting when the service stopped is marked failed and its desktop shut down', async () => {
  const dir = await temp()
  const cloud = fakeCloud({ ready: () => new Promise(() => {}) })
  const before = poolFor(cloud, new SqliteComputerRunStore(dir))
  void before.submit(job()).catch(() => {})
  await until(async () => (await before.list())[0]?.sandbox_id, 'the desktop number is stored')

  const after = poolFor(cloud, new SqliteComputerRunStore(dir))
  const interrupted = await after.recover()
  assert.equal(interrupted.length, 1)
  const run = await after.get(interrupted[0])
  assert.equal(run.status, 'failed')
  assert.equal(run.result.code, 'computer_pool_restarted')
  assert.equal(cloud.alive.size, 0)
})

test('a desktop that could not be shut down is tried again', async () => {
  const cloud = fakeCloud()
  let refuse = true
  const kill = cloud.Sandbox.kill
  const pool = new ComputerPoolManager({
    store: new SqliteComputerRunStore(await temp()),
    destroyComputer: id => kill(id),
    createComputer: async (run, { onSandbox }) => {
      const desktop = await cloud.Sandbox.create('template', {})
      await onSandbox(desktop.sandboxId)
      return { sandboxId: desktop.sandboxId, kill: async () => { if (refuse) throw new Error('not now'); await desktop.kill() } }
    },
  })
  const run = await pool.submit(job())
  await pool.cancel(run.computer_run_id)
  assert.equal(cloud.alive.size, 1)
  refuse = false
  assert.equal(await pool.closeLeftovers(), 1)
  assert.equal(cloud.alive.size, 0)
  assert.equal(await pool.closeLeftovers(), 0)
})

test('one desktop kept warm: a run gets it in under two seconds, and another is prepared', async () => {
  const dir = await temp()
  const cloud = fakeCloud({ createMs: 2200 })
  const store = new SqliteComputerRunStore(dir)
  const pool = poolFor(cloud, store, { warm: 1 })
  await pool.fillWarm()
  assert.deepEqual(await store.warm.list(), ['sandbox-1'])
  const from = Date.now()
  const run = await pool.submit(job())
  const took = Date.now() - from
  assert.ok(took < 2000, `ready after ${took} ms`)
  assert.equal(run.status, 'agent')
  assert.equal(run.sandbox_id, 'sandbox-1')
  await until(async () => pool.warming.size === 1, 'the next one is being prepared')
  await pool.shutdown()
  assert.equal(cloud.made(), 2)
  assert.equal(cloud.alive.size, 0, 'the run\'s desktop and the spare one are both shut down')
  assert.deepEqual(await store.warm.list(), [])
})

test('a warm desktop left by a stopped service is shut down at the next start', async () => {
  const dir = await temp()
  const cloud = fakeCloud()
  await poolFor(cloud, new SqliteComputerRunStore(dir), { warm: 1 }).fillWarm()
  assert.equal(cloud.alive.size, 1)
  await poolFor(cloud, new SqliteComputerRunStore(dir)).recover()
  assert.equal(cloud.alive.size, 0)
})

test('with 2,000 stored runs, reading one takes under 5 ms', async t => {
  const dir = await temp()
  // The runs a service kept in the older file are taken over.
  const old = new FileComputerRunStore(dir)
  await old.transaction(runs => {
    for (let i = 0; i < 2000; i += 1) runs.push({
      computer_run_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, organization_id: 'org-1', status: 'released',
      objective: 'Read a public page. '.repeat(20), events: [{ event_id: 1, type: 'status', status: 'released' }], evidence: [{ kind: 'dom', value: 'x'.repeat(500) }],
    })
  })
  const store = new SqliteComputerRunStore(dir)
  t.after(() => store.close())
  assert.equal((await store.list()).length, 2000)
  assert.ok(!existsSync(path.join(dir, 'computer-runs.json')) && existsSync(path.join(dir, 'computer-runs.json.imported')))
  if (process.platform !== 'win32') assert.equal((await stat(store.file)).mode & 0o777, 0o600)
  const id = '00000000-0000-4000-8000-000000001999'
  const median = async read => {
    const times = []
    for (let i = 0; i < 100; i += 1) {
      const from = performance.now()
      const run = await read()
      times.push(performance.now() - from)
      assert.equal(run.computer_run_id, id)
    }
    return times.sort((a, b) => a - b)[50]
  }
  const direct = await median(() => store.get(id))
  const api = await listen(poolFor(fakeCloud(), store))
  t.after(() => api.close())
  const http = await median(() => api.call(`/${id}`))
  t.diagnostic(`store ${direct.toFixed(2)} ms, HTTP ${http.toFixed(2)} ms (medians of 100)`)
  assert.ok(direct < 5, `store: ${direct} ms`)
  assert.ok(http < 5, `HTTP: ${http} ms`)
})

/** A desktop whose commands run here, the way E2B runs them: with a line in and lines out. */
function localDesktop(seen, { cwd, env }) {
  const children = new Map()
  return {
    commands: {
      run: async (command, options) => {
        seen.push({ command, envs: options.envs, cwd: options.cwd })
        // The E2B path of the worker is this computer's copy of it.
        const child = spawn('bash', ['-c', command], { cwd, env: { ...env, ...options.envs }, stdio: ['pipe', 'pipe', 'pipe'] })
        let stdout = ''
        child.stdout.on('data', data => { stdout += data; options.onStdout?.(String(data)) })
        child.stderr.on('data', data => { stdout += data })
        const finished = new Promise(resolve => child.on('close', exitCode => resolve({ exitCode, stdout })))
        if (!options.background) return finished
        children.set(child.pid, child)
        return { pid: child.pid, wait: () => finished }
      },
      sendStdin: async (pid, data) => { seen.push({ stdin: data }); children.get(pid).stdin.write(data) },
    },
  }
}

const chrome = findBrowser()
test('the desktop worker asks the host to choose, and no key ever reaches it', { skip: (!chrome && 'no browser installed') || (process.platform === 'win32' && 'the desktop is Linux') }, async t => {
  const site = await serve({
    '/': '<h1>Profile</h1><a href="/following">243 Following</a> <a href="/followers">18,402 Followers</a>',
    '/followers': '<h1>Followers</h1><p id="count">18,402</p>',
    '/following': '<h1>Following</h1>',
  })
  const dir = await temp()
  await cp(path.join(root, 'template/worker'), dir, { recursive: true })
  await cp(path.join(root, 'src/operator'), path.join(dir, 'operator'), { recursive: true })
  await symlink(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir')
  const profile = await temp()
  const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-sandbox', '--use-mock-keychain', '--password-store=basic', 'about:blank'], { stdio: 'ignore' })
  const secrets = ['gateway-SECRET-token', 'e2b_SECRET_key']
  const realFetch = globalThis.fetch
  const asked = []
  t.after(async () => {
    globalThis.fetch = realFetch
    const gone = new Promise(resolve => browser.once('exit', resolve))
    browser.kill()
    await gone
    await site.close()
    for (const made of [dir, profile]) await rm(made, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  let port
  await until(async () => (port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]), 'the browser listens')

  globalThis.fetch = async (url, options) => {
    if (!String(url).startsWith('https://gateway.example/')) return realFetch(url, options)
    asked.push(options)
    const { criteria } = JSON.parse(options.body).questions.target
    const choice = Object.keys(criteria).find(id => criteria[id].includes('Followers'))
    return Response.json({ answers: { target: { choice, probabilities: { [choice]: 0.97 } } } })
  }
  // The desktop is Linux. Where this computer has no `timeout`, one that just runs the command stands in.
  await mkdir(path.join(dir, 'bin'))
  if (process.platform === 'darwin') {
    await writeFile(path.join(dir, 'bin/timeout'), '#!/bin/sh\nwhile [ "${1#--}" != "$1" ]; do shift; done\nshift\nexec "$@"\n')
    await chmod(path.join(dir, 'bin/timeout'), 0o755)
  }
  const seen = []
  const desktop = localDesktop(seen, { cwd: dir, env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, HOME: profile } })
  desktop.files = { write: async (file, content) => { seen.push({ file, content }); await writeFile(path.join(dir, path.basename(file)), content) } }
  const { operatorFactory } = createE2BOperatorFactories({
    Sandbox: { create: async () => desktop }, template: 'template',
    jevConfig: { decisionsUrl: 'https://gateway.example/decisions', gatewayToken: secrets[0], byokAlias: 'default' },
  })
  // The paths of the desktop and of its browser are this computer's.
  const real = desktop.commands.run
  desktop.commands.run = (command, options) => real(command.replaceAll('/tmp/hm-computer-worker.log', path.join(dir, 'worker.log')), {
    ...options, envs: { ...options.envs, HM_CDP_ENDPOINT: `http://127.0.0.1:${port}`, HM_COMPUTER_RUN_INPUT_PATH: path.join(dir, 'run-input.json') },
  })
  const run = {
    computer_run_id: 'run-1', objective: 'Open the followers.', allowed_domains: ['127.0.0.1'], limits: { max_steps: 4, timeout_ms: 30_000 },
    browser_plan: { startUrl: `${site.base}/`, decisionInstruction: 'Open the Followers entry, not Following.', completion: { kind: 'visible_text', selector: '#count', expected_text: '18,402' } },
  }
  const result = await (await operatorFactory({ run, computer: { desktop } })).run()
  assert.equal(result.status, 'completed', JSON.stringify(result))
  assert.equal(result.result.decision_calls, 1)
  assert.equal(asked.length, 1)
  assert.match(asked[0].headers['cf-aig-authorization'], /gateway-SECRET-token/)
  assert.ok(seen.some(item => item.stdin), 'the answer went back to the worker')
  const inside = JSON.stringify(seen)
  for (const secret of secrets) assert.ok(!inside.includes(secret), 'a key was put into the desktop')
  assert.doesNotMatch(inside, /HM_JEV|GATEWAY|API_KEY/)
})

test('a desktop cannot ask the model more often than allowed, and gets no answer for nonsense', async () => {
  let calls = 0
  const written = []
  const relay = createDecisionRelay({ engine: { choose: async () => { calls += 1; return { candidateId: 'a', confidence: 1 } } }, maxCalls: 2, write: line => written.push(JSON.parse(line)) })
  for (let id = 1; id <= 5; id += 1) relay.feed(`${DECIDE_MARK}${JSON.stringify({ id, candidates: [{ id: 'a', value: 'typed text' }] })}\n`)
  relay.feed(`${DECIDE_MARK}not json\nplain output\n`)
  await until(() => written.length === 5, 'all are answered')
  assert.equal(calls, 2)
  assert.equal(written.filter(answer => answer.result).length, 2)

  const toHost = new PassThrough()
  const toDesktop = new PassThrough()
  let asked
  const back = createDecisionRelay({ engine: { choose: async request => { asked = request; return { candidateId: 'a', confidence: 0.9 } } }, write: line => toDesktop.write(line) })
  toHost.on('data', data => back.feed(String(data)))
  const engine = createHostDecisionEngine({ input: toDesktop, output: toHost })
  assert.deepEqual(await engine.choose({ plan: { objective: 'x' }, candidates: [{ id: 'a', role: 'button', name: 'Go', value: 'typed text' }] }), { candidateId: 'a', confidence: 0.9 })
  assert.doesNotMatch(JSON.stringify(asked), /typed text/)
  engine.close()
  const unanswered = createHostDecisionEngine({ input: new PassThrough(), output: new PassThrough(), timeoutMs: 20 })
  assert.equal(await unanswered.choose({ plan: {}, candidates: [] }), null)
  unanswered.close()
})

test('a cloud desktop is opened and used like this computer, and never sees the E2B key', { skip: !chrome && 'no browser installed' }, async t => {
  const site = await serve({ '/': '<h1>Orders</h1><button onclick="this.textContent=\'saved\'">Save</button>' })
  const home = tempHome()
  const key = 'e2b_SECRET_key_123'
  const seen = []
  let child
  let shutDown = 0
  const machine = cloudMachine({
    env: { E2B_API_KEY: key, ICARUS_REMOTE_COMMAND: `env ICARUS_HOME='${home.dir}' ICARUS_HEADLESS=1 ${chrome ? `ICARUS_BROWSER_PATH='${chrome}'` : ''} '${process.execPath}' '${CLI}' agent` },
    create: async options => {
      assert.equal(options.apiKey, key)
      return {
        sandboxId: 'cloud-1',
        commands: {
          run: async (command, { envs, onStdout, onStderr }) => {
            seen.push({ command, envs })
            child = spawn('sh', ['-c', command], { env: { PATH: process.env.PATH, HOME: home.dir }, stdio: ['pipe', 'pipe', 'pipe'] })
            child.stdout.on('data', data => onStdout(String(data)))
            child.stderr.on('data', data => onStderr(String(data)))
            child.on('close', (code, signal) => { if (!shutDown) t.diagnostic(`the far end closed early: ${code} ${signal}`) })
            return { pid: child.pid, wait: () => new Promise(resolve => child.on('close', resolve)) }
          },
          sendStdin: async (pid, data) => { seen.push({ data }); child.stdin.write(data) },
        },
        setTimeout: async () => {},
        kill: async () => { shutDown += 1; child.stdin.end() },
      }
    },
  })
  t.after(async () => {
    await site.close()
    for (let left = 50; ; left -= 1) {
      try { return home.remove() } catch (error) { if (!left) throw error }
      await sleep(200)
    }
  })
  assert.equal(await machine.problem(), null)
  assert.deepEqual(await machine.windows(), [], 'looking does not start a desktop that costs money')
  assert.equal(seen.length, 0)
  const opened = await machine.open({ url: `${site.base}/` })
  assert.match(opened.windowId, /^cloud\./)
  const snapshot = await machine.snapshot(opened.windowId)
  const save = snapshot.elements.find(element => element.name === 'Save' && element.actionable)
  await machine.perform(opened.windowId, { do: 'click', ref: 'e1' }, save, snapshot)
  const after = await machine.snapshot(opened.windowId)
  assert.ok(after.elements.some(element => element.name === 'saved'))
  assert.ok(!JSON.stringify(seen).includes(key), 'the key was sent into the desktop')
  await machine.close()
  assert.equal(shutDown, 1)
})
