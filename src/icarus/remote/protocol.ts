/**
 * How this computer talks to another one: one JSON object per line, over the
 * pipe of an SSH session or of a command inside a cloud desktop. The other side
 * only reads windows and performs single steps. Rules, approvals and the record
 * stay here, on the computer of the person.
 */
import type { Readable, Writable } from 'node:stream'

export interface Request { id: number; method: Method; params: Record<string, unknown> }
export interface Response { id: number; result?: unknown; error?: { code: string; message: string; fix?: string } }

export type Method = 'hello' | 'windows' | 'snapshot' | 'perform' | 'inspect' | 'open' | 'closeWindow' | 'news' | 'picture' | 'under' | 'notice'

/** Printed by the shell of the other computer as soon as the login worked. */
export const MARKER = 'ICARUS-CONNECTED'
export const NO_NODE = 'ICARUS-NO-NODE'
export const NOT_INSTALLED = 'ICARUS-NOT-INSTALLED'

/** What the other computer said it lacks, in words for the person. */
export function missing(output: string, name: string): string {
  if (output.includes(NO_NODE)) return `\nNode.js 22.13 or newer is needed on ${name}`
  if (output.includes(NOT_INSTALLED)) return `\nICARUS is not installed on ${name}: run \`npm link\` in a copy of it there, or set ICARUS_REMOTE_COMMAND`
  return ''
}

const MAX_LINE = 32 * 1024 * 1024

export function send(output: Writable, message: Request | Response): void {
  output.write(`${JSON.stringify(message)}\n`)
}

/** Every complete line, also the ones that are not JSON: a login often prints greetings. */
export function onLines(input: Readable, line: (text: string) => void, tooLong: () => void = () => {}): void {
  let buffer = ''
  input.setEncoding('utf8')
  input.on('data', (chunk: string) => {
    buffer += chunk
    let start = 0
    for (let end; (end = buffer.indexOf('\n', start)) >= 0; start = end + 1) line(buffer.slice(start, end).replace(/\r$/, ''))
    buffer = buffer.slice(start)
    if (buffer.length > MAX_LINE) { buffer = ''; tooLong() }
  })
}
