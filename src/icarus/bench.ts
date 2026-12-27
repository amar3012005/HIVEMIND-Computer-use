/**
 * The benchmark anyone can repeat: it starts the real server the way an agent
 * does, serves its own test pages on this computer, and prints what it measured
 * next to the target and the machine it ran on. Nothing leaves the computer.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { cpus, release, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { findBrowser } from './machines/browser.js'
import { VERSION } from './version.js'

const CLI = fileURLToPath(new URL('./cli.js', import.meta.url))

/** A form of `rows` rows: a label, a text field, a tick box and a button each. */
const form = (rows: number): string => `<title>Bench form ${rows}</title><p id="n">0</p>
<button id="count" onclick="n.textContent = 1 + Number(n.textContent)">Count</button>
<ul>${Array.from({ length: rows }, (_, i) => `<li><label>Item ${i} <input value="value ${i}"></label> <input type="checkbox" aria-label="Keep ${i}"> <button>Open ${i}</button></li>`).join('')}</ul>`

// Rows with identical buttons that move, swap names and are built again while being clicked.
const SHUFFLE = `<title>Changing list</title><ul id="list"></ul>
<script>
  const list = document.getElementById('list')
  const item = name => {
    const li = document.createElement('li')
    li.append(document.createTextNode(name + ' '))
    const b = document.createElement('button')
    b.textContent = 'Pick'
    b.addEventListener('click', () => fetch('/log?i=' + encodeURIComponent(b.parentNode.firstChild.textContent.trim())))
    li.append(b)
    return li
  }
  ;['Apples','Pears','Plums','Figs','Dates','Limes','Melons','Grapes'].forEach(r => list.append(item(r)))
  const change = () => {
    const lis = [...list.children]
    const pick = () => lis[Math.floor(Math.random() * lis.length)]
    const kind = Math.floor(Math.random() * 5)
    if (kind === 0) list.append(lis[0])
    else if (kind === 1) list.insertBefore(pick(), pick())
    else if (kind === 2) { const a = pick(), b = pick(); const t = a.firstChild.textContent; a.firstChild.textContent = b.firstChild.textContent; b.firstChild.textContent = t }
    else if (kind === 3) list.replaceChildren(...lis.map(li => li.firstChild.textContent.trim()).sort(() => Math.random() - 0.5).map(item))
    setTimeout(change, 40 + Math.random() * 600)
  }
  setTimeout(change, 100)
</script>`

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

interface Agent {
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>
  tools(): Promise<unknown>
  close(): Promise<void>
}

/** The smallest agent there is: MCP over the server's standard input and output. */
export async function connect(env: Record<string, string>): Promise<Agent> {
  const child: ChildProcess = spawn(process.execPath, [CLI, 'serve'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } })
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  let buffer = ''
  let next = 1
  child.stdout!.on('data', data => {
    buffer += data
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let message: { id?: number; result?: unknown; error?: { message: string } }
      try { message = JSON.parse(line) } catch { continue }
      const held = message.id === undefined ? undefined : waiting.get(message.id)
      if (!held) continue
      waiting.delete(message.id!)
      if (message.error) held.reject(new Error(message.error.message))
      else held.resolve(message.result)
    }
  })
  child.on('exit', () => { for (const held of waiting.values()) held.reject(new Error('the server ended')) })
  const send = (message: object): void => { child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
  const request = (method: string, params: object): Promise<unknown> => new Promise((resolve, reject) => {
    const id = next++
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 90_000)
    waiting.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
    send({ id, method, params })
  })
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: VERSION } })
  send({ method: 'notifications/initialized' })
  return {
    async call(name, args) {
      const result = await request('tools/call', { name, arguments: args }) as { content: Array<{ type: string; text?: string }>; isError?: boolean }
      return { text: result.content.map(part => part.text ?? '').join('\n'), isError: !!result.isError }
    },
    tools: () => request('tools/list', {}),
    async close() {
      if (child.exitCode !== null) return
      const gone = new Promise(resolve => child.once('exit', resolve))
      child.stdin!.end()
      const force = setTimeout(() => child.kill('SIGKILL'), 8000)
      await gone
      clearTimeout(force)
    },
  }
}

export interface Timing { median: number; p95: number; runs: number }

function timing(values: number[]): Timing {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (share: number): number => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]!)
  return { median: at(0.5), p95: at(0.95), runs: sorted.length }
}

async function timed<T>(work: () => Promise<T>): Promise<[number, T]> {
  const start = performance.now()
  const result = await work()
  return [performance.now() - start, result]
}

const observationId = (text: string): string => /observation (o\d+)/.exec(text)![1]!
const refOf = (text: string, label: string): string => new RegExp(`\\[(e\\d+)\\] ${label}`).exec(text)![1]!
const good = (reply: { text: string; isError: boolean }): string => {
  if (reply.isError) throw new Error(reply.text)
  return reply.text
}

export interface Row { name: string; value: string; target: string; ok: boolean; detail?: Timing }
export interface Result {
  version: string; date: string
  machine: { system: string; cpu: string; cores: number; memoryGB: number; node: string; browser: string }
  rows: Row[]; clicks: { tried: number; landed: number; refused: number; wrong: number }
  ok: boolean
}

export async function runBench(options: { runs?: number; clicks?: number; desktop?: boolean; out?: string; say?: (line: string) => void } = {}): Promise<Result> {
  const say = options.say ?? (() => {})
  const runs = Math.max(5, options.runs ?? 40)
  const wanted = Math.max(0, options.clicks ?? 100)
  const executable = findBrowser()
  if (!executable) throw new Error('The benchmark needs Chrome, Edge or Chromium. Install one, or set ICARUS_BROWSER_PATH.')

  let hits: string[] = []
  const pages: Record<string, string> = { '/form': form(33), '/big': form(200), '/shuffle': SHUFFLE }
  const site: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://bench')
    if (url.pathname === '/log') { hits.push(url.searchParams.get('i') ?? ''); response.writeHead(204).end(); return }
    const page = pages[url.pathname]
    response.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(page ?? 'no')
  })
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(site.address() as { port: number }).port}`
  const home = mkdtempSync(path.join(tmpdir(), 'icarus-bench-'))
  const env = { ICARUS_HOME: home, ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1,app:*', ICARUS_ASK: '0', ICARUS_CONSOLE_OPEN: '0' }
  const linux = process.platform === 'linux'
  const targets = { ready: 1500, look: linux ? 60 : 150, big: 120, act: linux ? 150 : 350, smaller: 80 }
  const rows: Row[] = []
  const add = (name: string, detail: Timing, target: number): void => {
    rows.push({ name, value: `${detail.median} ms median, ${detail.p95} ms p95`, target: `p95 ${target} ms`, ok: detail.p95 <= target, detail })
    say(`${name}: ${rows.at(-1)!.value}`)
  }
  let agent: Agent | undefined
  let shown: ChildProcess | undefined
  const clicks = { tried: 0, landed: 0, refused: 0, wrong: 0 }
  try {
    const starts: number[] = []
    for (let i = 0; i < 5; i += 1) {
      const [ms, started] = await timed(async () => { const a = await connect(env); await a.tools(); return a })
      starts.push(ms)
      await started.close()
    }
    add('Server ready after start', timing(starts), targets.ready)

    agent = await connect(env)
    const size = JSON.stringify(await agent.tools()).length
    rows.push({ name: 'Tool descriptions', value: `${size} characters, about ${Math.ceil(size / 4)} tokens`, target: 'at most 2500 tokens', ok: size / 4 <= 2500 })

    const open = async (page: string): Promise<string> => /\b(b\d+)\b/.exec(good(await agent!.call('machines', { action: 'open', url: `${base}${page}` })))![1]!
    const looks = async (window: string, count: number): Promise<{ times: number[]; text: string }> => {
      const times: number[] = []
      let text = ''
      for (let i = 0; i < count; i += 1) {
        const [ms, reply] = await timed(() => agent!.call('observe', { window }))
        times.push(ms)
        text = good(reply)
      }
      return { times, text }
    }

    const formWindow = await open('/form')
    const small = await looks(formWindow, runs)
    add('Look at a page with 100 controls', timing(small.times), targets.look)

    const acts: number[] = []
    let view = small.text
    for (let i = 0; i < runs; i += 1) {
      const [ms, reply] = await timed(() => agent!.call('act', { observation: observationId(view), actions: [{ do: 'click', ref: refOf(view, 'button "Count"') }] }))
      acts.push(ms)
      good(reply)
      view = good(await agent.call('observe', { window: formWindow }))
    }
    add('One click and seeing the result', timing(acts), targets.act)

    const full = good(await agent.call('observe', { window: formWindow }))
    good(await agent.call('act', { observation: observationId(full), actions: [{ do: 'click', ref: refOf(full, 'button "Count"') }] }))
    const changed = good(await agent.call('observe', { window: formWindow, since: observationId(full) }))
    const smaller = Math.round((1 - changed.length / full.length) * 100)
    rows.push({ name: 'Second look after one change', value: `${smaller}% smaller than the first`, target: `at least ${targets.smaller}% smaller`, ok: smaller >= targets.smaller })

    const bigWindow = await open('/big')
    add('Look at a page with 600 controls', timing((await looks(bigWindow, Math.ceil(runs / 2))).times), targets.big)

    if (wanted) {
      say(`Clicking ${wanted} times on a page that keeps changing…`)
      const window = await open('/shuffle')
      const names = '(Apples|Pears|Plums|Figs|Dates|Limes|Melons|Grapes)'
      for (let i = 0; i < wanted; i += 1) {
        let seen = ''
        let listed: Array<{ name: string; ref: string }> = []
        for (let look = 0; look < 10 && listed.length < 4; look += 1) {
          if (look) await sleep(60)
          seen = good(await agent.call('observe', { window }))
          listed = [...seen.matchAll(new RegExp(`"${names} ?"\\n\\s*\\[(e\\d+)\\] button "Pick"`, 'g'))].map(m => ({ name: m[1]!, ref: m[2]! }))
        }
        const target = listed[Math.floor(Math.random() * listed.length)]
        if (!target) throw new Error(`The test page could not be read:\n${seen}`)
        hits = []
        const reply = await agent.call('act', { observation: observationId(seen), actions: [{ do: 'click', ref: target.ref }] })
        for (let wait = 0; !hits.length && wait < (reply.isError ? 5 : 100); wait += 1) await sleep(10)
        clicks.tried += 1
        if (reply.isError) clicks.refused += 1
        if (hits.length === 1 && hits[0] === target.name && !reply.isError) clicks.landed += 1
        else if (hits.length) clicks.wrong += 1
      }
      rows.push({ name: 'Wrong clicks on a changing page', value: `${clicks.wrong} of ${clicks.tried} (${clicks.landed} landed, ${clicks.refused} refused)`, target: '0', ok: clicks.wrong === 0 })
    }

    if (options.desktop) {
      say('Opening a test window on this desktop…')
      shown = spawn(executable, [`--user-data-dir=${path.join(home, 'window')}`, '--no-first-run', '--force-renderer-accessibility', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), `--app=${base}/form`], { stdio: 'ignore' })
      let window = ''
      for (let i = 0; i < 60 && !window; i += 1) {
        await sleep(250)
        const line = (await agent.call('machines', { action: 'list', machine: 'local' })).text.split('\n').find(l => l.includes('Bench form 33'))
        window = line ? /\bw\d+\b/.exec(line)![0] : ''
      }
      if (!window) rows.push({ name: 'Desktop window', value: 'could not be shown or read here (see doctor)', target: '', ok: false })
      else {
        const native = await looks(window, runs)
        add('Look at a desktop window with 100 controls', timing(native.times), targets.look)
        const times: number[] = []
        let held = native.text
        for (let i = 0; i < Math.ceil(runs / 2); i += 1) {
          const [ms, reply] = await timed(() => agent!.call('act', { observation: observationId(held), actions: [{ do: 'click', ref: refOf(held, 'button "Count"') }] }))
          times.push(ms)
          good(reply)
          held = good(await agent.call('observe', { window }))
        }
        add('One click in a desktop window and seeing the result', timing(times), targets.act)
      }
    }
  } finally {
    shown?.kill('SIGKILL')
    await agent?.close()
    site.closeAllConnections()
    site.close()
    await sleep(500)
    try { rmSync(home, { recursive: true, force: true }) } catch { /* the browser may still be letting go of its profile */ }
  }

  let browser = 'unknown'
  try { browser = execFileSync(executable, ['--version'], { timeout: 5000 }).toString().trim() } catch { /* some builds do not answer */ }
  const result: Result = {
    version: VERSION,
    date: new Date().toISOString(),
    machine: { system: `${process.platform} ${release()} ${process.arch}`, cpu: cpus()[0]?.model.trim() ?? 'unknown', cores: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30), node: process.version, browser },
    rows, clicks, ok: rows.every(row => row.ok),
  }
  if (options.out) writeFileSync(options.out, `${JSON.stringify(result, null, 2)}\n`)
  return result
}

export function benchText(result: Result): string {
  const { machine } = result
  const wide = Math.max(...result.rows.map(row => row.name.length))
  return [
    `ICARUS computer-use ${result.version} benchmark, ${result.date.slice(0, 10)}`,
    `Machine: ${machine.system}, ${machine.cpu}, ${machine.cores} cores, ${machine.memoryGB} GB, Node ${machine.node}, ${machine.browser}`,
    '',
    ...result.rows.map(row => `${row.ok ? 'ok  ' : 'OVER'} ${row.name.padEnd(wide)}  ${row.value}${row.target ? `  (target: ${row.target})` : ''}`),
  ].join('\n')
}
