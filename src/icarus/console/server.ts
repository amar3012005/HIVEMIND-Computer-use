/**
 * The console: where a person sees what is being done, says yes or no, and stops
 * it. It listens on this computer only, and everything it shows or changes needs
 * a key that is never given to an agent.
 */
import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { receiptLine } from '../core/session.js'
import { POINT_ONCE, POINT_TASK } from '../core/approvals.js'
import { scopeName } from '../core/policy.js'
import type { Store } from '../core/store.js'
import { page, refusedPage } from './page.js'

const ASSETS = new URL('../../assets/', import.meta.url)
const FILES: Record<string, string> = {
  'mark.svg': 'image/svg+xml',
  'fonts/inter-latin-400-normal.woff2': 'font/woff2',
  'fonts/inter-latin-600-normal.woff2': 'font/woff2',
  'fonts/space-grotesk-latin-600-normal.woff2': 'font/woff2',
  'fonts/jetbrains-mono-latin-400-normal.woff2': 'font/woff2',
}

export interface Console {
  /** Contains the key: show it to a person, never to an agent. */
  url: string
  /** When an open console page last asked for news. */
  seenAt(): number
  close(): Promise<void>
}

/** What the page shows. Text that came from a screen is only ever put on the page as text. */
export function state(store: Store) {
  const rules = store.grants()
  return {
    stopped: store.stoppedSince(),
    tasks: store.openTasks().map(task => ({ id: task.id, goal: task.goal, steps: task.steps, max: task.max_steps, deadline: task.deadline })),
    running: store.running().map(receiptLine),
    waiting: store.pendingApprovals().map(row => ({ id: row.id, kind: row.kind, summary: row.summary, expires: row.expires })),
    unknown: store.unknown().map(receiptLine),
    receipts: store.recent(40).reverse().map(row => ({ line: receiptLine(row), state: row.state })),
    allowed: [...new Set(rules.map(grant => grant.scope))].map(scope => ({ scope, name: scopeName(scope) })),
  }
}

export async function startConsole(store: Store, options: { port?: number } = {}): Promise<Console> {
  const key = randomBytes(24).toString('base64url')
  let port = 0
  let seen = 0

  const same = (given: string): boolean => given.length === key.length && timingSafeEqual(Buffer.from(given), Buffer.from(key))

  const send = (response: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void => {
    response.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      ...extra,
    })
    response.end(body)
  }
  const json = (response: ServerResponse, status: number, value: unknown): void => send(response, status, 'application/json', JSON.stringify(value))

  const read = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
    let body = ''
    for await (const chunk of request) {
      body += chunk
      if (body.length > 4096) throw new Error('too long')
    }
    return JSON.parse(body || '{}') as Record<string, unknown>
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // A web page that points its own name at this computer must not reach the console.
    const host = request.headers.host ?? ''
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(response, 403, 'text/plain', 'Refused.')
    const origin = request.headers.origin
    if (origin && origin !== `http://${host}`) return send(response, 403, 'text/plain', 'Refused.')
    const path = new URL(request.url ?? '/', `http://${host}`).pathname

    if (request.method === 'GET' && path.startsWith('/assets/')) {
      const name = path.slice('/assets/'.length)
      const type = FILES[name]
      if (!type) return send(response, 404, 'text/plain', 'Not found.')
      return send(response, 200, type, readFileSync(new URL(name, ASSETS)), { 'cache-control': 'max-age=3600' })
    }

    const nonce = randomBytes(16).toString('base64')
    const csp = { 'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` }
    if (request.method === 'GET' && !path.startsWith('/api/')) {
      const given = /^\/k\/([\w-]+)$/.exec(path)?.[1]
      if (given && same(given)) return send(response, 200, 'text/html; charset=utf-8', page(nonce), csp)
      return send(response, 401, 'text/html; charset=utf-8', refusedPage(nonce), csp)
    }

    const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''
    if (!same(given)) return json(response, 401, { error: 'This console needs its key.' })

    if (request.method === 'GET' && path === '/api/state') {
      seen = Date.now()
      return json(response, 200, state(store))
    }
    if (request.method !== 'POST') return json(response, 404, { error: 'Not found.' })
    const body = await read(request)
    if (path === '/api/decide') {
      const row = store.approval(Number(body.id))
      const yes = body.yes === true
      const answer = !yes ? ''
        : row?.kind === 'scope' ? (body.choice === 'always' ? 'always' : 'this task')
        : row?.kind === 'point' ? (body.choice === 'task' ? POINT_TASK : POINT_ONCE)
        : ''
      const done = !!row && store.decide(row.id, yes ? 'granted' : 'denied', answer)
      return json(response, done ? 200 : 409, done ? { ok: true } : { error: 'That request is no longer waiting.' })
    }
    if (path === '/api/stop') { store.stop(); return json(response, 200, { ok: true }) }
    if (path === '/api/resume') { store.resume(); return json(response, 200, { ok: true }) }
    if (path === '/api/revoke') { store.revoke(String(body.scope ?? '')); return json(response, 200, { ok: true }) }
    return json(response, 404, { error: 'Not found.' })
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() => { if (!response.headersSent) json(response, 400, { error: 'Bad request.' }); else response.end() })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  port = typeof address === 'object' && address ? address.port : 0

  return {
    url: `http://127.0.0.1:${port}/k/${key}`,
    seenAt: () => seen,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}

/** True when a page can be opened on a screen the person is looking at. */
export function canOpen(): boolean {
  if (process.env.ICARUS_CONSOLE_OPEN === '0') return false
  if (process.platform === 'darwin' || process.platform === 'win32') return !process.env.SSH_CONNECTION
  return !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

export function openInBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : ['xdg-open', [url]]
  try {
    const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
    child.on('error', () => { /* no opener: the person can run the console command */ })
    child.unref()
  } catch { /* the same */ }
}

/** The `notify` a server uses: starts its console when first needed and shows it to the person. */
export function consoleNotifier(store: Store): { notify: () => Promise<string>; close: () => Promise<void> } {
  let console_: Promise<Console> | undefined
  let opened = 0
  return {
    async notify() {
      const command = 'run `icarus-computer-use console` in a terminal on this computer'
      if (!canOpen()) return `They can answer there: ${command}.`
      console_ ??= startConsole(store)
      const running = await console_
      const now = Date.now()
      // Show it again only when no page is open any more.
      if (now - running.seenAt() > 10_000 && now - opened > 30_000) {
        opened = now
        openInBrowser(running.url)
      }
      return `The ICARUS console was opened on their screen; if they do not see it, they can ${command}.`
    },
    async close() {
      if (console_) await (await console_).close()
    },
  }
}
