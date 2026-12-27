/** The other computers a person has added. Only the command line writes this list. */
import { readFileSync, writeFileSync } from 'node:fs'
import { homeFile } from './paths.js'

export interface Computer {
  name: string
  /** What is given to `ssh`: a host, user@host or a name from the SSH config. */
  ssh: string
  /** Runs instead of the published package, e.g. a checkout on that computer. */
  command?: string
}

const NAME = /^[a-z][a-z0-9-]{0,30}$/
const HOST = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,252}$/
const TAKEN = new Set(['local', 'browser', 'cloud'])

const file = (): string => homeFile('machines.json')

function valid(entry: unknown): entry is Computer {
  const c = entry as Computer
  return !!c && typeof c.name === 'string' && NAME.test(c.name) && !TAKEN.has(c.name) && typeof c.ssh === 'string' && HOST.test(c.ssh)
    && (c.command === undefined || typeof c.command === 'string')
}

export function readComputers(): Computer[] {
  let text: string
  try { text = readFileSync(file(), 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { throw new Error(`${file()} cannot be read. Fix or delete it.`) }
  return Array.isArray(parsed) ? parsed.filter(valid) : []
}

export function addComputer(computer: Computer): void {
  if (!NAME.test(computer.name) || TAKEN.has(computer.name)) throw new Error(`Give it a short name of small letters, digits and dashes, not local, browser or cloud. Got "${computer.name}".`)
  if (!HOST.test(computer.ssh)) throw new Error(`Give what you would type after ssh, such as user@host. Got "${computer.ssh}".`)
  write([...readComputers().filter(c => c.name !== computer.name), computer])
}

export function removeComputer(name: string): boolean {
  const all = readComputers()
  const left = all.filter(c => c.name !== name)
  if (left.length === all.length) return false
  write(left)
  return true
}

function write(computers: Computer[]): void {
  writeFileSync(file(), `${JSON.stringify(computers, null, 2)}\n`, { mode: 0o600 })
}
