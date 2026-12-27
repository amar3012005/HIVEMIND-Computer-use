// A very small MCP client over stdio, so the tests talk to the real command.
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

// The tests choose every setting that changes what is allowed or asked. One
// left in the terminal they are started from must not change what they see.
for (const name of ['HOME', 'ALLOW', 'ASK', 'APPROVAL_TTL', 'APPROVAL_WAIT', 'CONSOLE_OPEN', 'CLOUD_MINUTES', 'REMOTE_COMMAND', 'SSH_BIN']) delete process.env[`ICARUS_${name}`]

export function tempHome() {
  const dir = mkdtempSync(path.join(tmpdir(), 'icarus-test-'))
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

export function startServer({ env = {}, capabilities = {}, onElicit, command = [process.execPath, CLI] } = {}) {
  const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ICARUS_CONSOLE_OPEN: '0', ...env } })
  let buffer = ''
  let next = 1
  const waiting = new Map()
  let stderr = ''
  const junk = []
  child.stderr.on('data', data => { stderr += data })
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`)
  child.stdout.on('data', data => {
    buffer += data
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let message
      try { message = JSON.parse(line) } catch { junk.push(line); continue }
      if (message.method === 'elicitation/create') {
        Promise.resolve(onElicit?.(message.params)).then(result => send({ jsonrpc: '2.0', id: message.id, result: result ?? { action: 'cancel' } }))
      } else if (waiting.has(message.id)) {
        waiting.get(message.id)(message)
        waiting.delete(message.id)
      }
    }
  })
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = next++
    const timer = setTimeout(() => reject(new Error(`no answer to ${method}\n${stderr}`)), 90_000)
    waiting.set(id, message => {
      clearTimeout(timer)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    })
    timer.unref()
    send({ jsonrpc: '2.0', id, method, params })
  })
  return {
    child,
    junk,
    stderr: () => stderr,
    request,
    async start() {
      const result = await request('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'test', version: '1' } })
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      return result
    },
    async call(name, args = {}) {
      const result = await request('tools/call', { name, arguments: args })
      const text = result.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
      return { text, isError: !!result.isError, images: result.content.filter(c => c.type === 'image') }
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return
      const gone = new Promise(resolve => child.once('exit', resolve))
      child.stdin.end()
      const force = setTimeout(() => child.kill('SIGKILL'), 8000)
      await gone
      clearTimeout(force)
    },
  }
}

export async function serve(pages) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://x')
    const page = pages[url.pathname]
    if (page === undefined) { response.writeHead(404); return response.end('no') }
    if (typeof page === 'function') return page(request, response, url)
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><html><head><meta charset="utf-8"></head><body>${page}</body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }) }
}

/** The element name, e.g. "e7", on the first line of an observation that contains all of the words. */
export function ref(text, ...words) {
  const line = text.split('\n').find(l => words.every(w => l.includes(w)) && /\[e\d+\]/.test(l))
  if (!line) throw new Error(`no element with ${words.join(' + ')} in:\n${text}`)
  return /\[(e\d+)\]/.exec(line)[1]
}

export const observationId = text => /observation (o\d+)/.exec(text)?.[1]
