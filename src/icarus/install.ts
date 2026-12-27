/**
 * Puts the server into the agents on this computer, and takes it out again.
 * Only our own entry is touched: every other byte of a settings file stays as it
 * was. Claude Code is changed through its own command where it is there.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { home } from './core/paths.js'
import { VERSION } from './version.js'

export const NAME = 'icarus-computer-use'
export const AGENTS = ['claude', 'codex', 'cursor', 'gemini'] as const
export type AgentName = typeof AGENTS[number]

const TITLES: Record<AgentName, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini CLI' }

export interface Entry { command: string; args: string[] }
export interface Outcome { agent: AgentName; state: 'added' | 'updated' | 'unchanged' | 'removed' | 'absent' | 'failed'; detail: string }

/** From the published package an agent starts it through npx; from a checkout it starts these very files. */
export function entry(): Entry {
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
  return cli.split(path.sep).includes('node_modules') ? { command: 'npx', args: ['-y', `${NAME}@${VERSION}`] } : { command: process.execPath, args: [cli] }
}

const userHome = (): string => process.env.HOME || homedir()

function files(): Record<AgentName, { file: string; folder: string }> {
  const at = userHome()
  const claude = process.env.CLAUDE_CONFIG_DIR
  const codex = process.env.CODEX_HOME || path.join(at, '.codex')
  return {
    claude: claude ? { file: path.join(claude, '.claude.json'), folder: claude } : { file: path.join(at, '.claude.json'), folder: path.join(at, '.claude') },
    codex: { file: path.join(codex, 'config.toml'), folder: codex },
    cursor: { file: path.join(at, '.cursor', 'mcp.json'), folder: path.join(at, '.cursor') },
    gemini: { file: path.join(at, '.gemini', 'settings.json'), folder: path.join(at, '.gemini') },
  }
}

function onPath(program: string): string | null {
  for (const folder of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!folder) continue
    const candidate = path.join(folder, program)
    try { if (statSync(candidate).isFile()) return candidate } catch { /* not here */ }
  }
  return null
}

/** The agents that have left something on this computer. */
export function found(): AgentName[] {
  const known = files()
  return AGENTS.filter(agent => existsSync(known[agent].folder) || existsSync(known[agent].file) || (agent === 'claude' || agent === 'codex') && !!onPath(agent))
}

const read = (file: string): string | null => {
  try { return readFileSync(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Written beside the file and moved into place, so that an interrupted write
 * loses nothing. A settings file that is a link stays a link.
 */
function write(name: string, text: string): void {
  let file = name
  try { file = realpathSync(name) } catch { /* a new file */ }
  mkdirSync(path.dirname(file), { recursive: true })
  let mode = 0o600
  try { mode = statSync(file).mode & 0o777 } catch { /* a new file */ }
  const beside = `${file}.${process.pid}.icarus`
  writeFileSync(beside, text, { mode })
  renameSync(beside, file)
}

// What did not exist before we added our entry, so that taking it out leaves no trace.
interface Made { file?: boolean; section?: boolean }
const notes = (): string => path.join(home(), 'installed.json')
function made(): Record<string, Made> {
  try { return JSON.parse(readFileSync(notes(), 'utf8')) } catch { return {} }
}
function remember(file: string, what: Made | null): void {
  const all = made()
  if (what) all[file] = { ...what, ...all[file] }
  else delete all[file]
  if (Object.keys(all).length) write(notes(), `${JSON.stringify(all, null, 2)}\n`)
  else rmSync(notes(), { force: true })
}

// JSON, edited in place

interface Member { key: string; start: number; valueStart: number; end: number }

/** The members of the object whose `{` is at `open`, with where each stands in the text. */
function members(text: string, open: number): { list: Member[]; close: number } {
  const list: Member[] = []
  const space = (i: number): number => { while (/\s/.test(text[i] ?? '')) i += 1; return i }
  const string = (i: number): number => {
    for (i += 1; i < text.length; i += 1) {
      if (text[i] === '\\') i += 1
      else if (text[i] === '"') return i + 1
    }
    throw new Error('unreadable')
  }
  const value = (i: number): number => {
    if (text[i] === '"') return string(i)
    if (text[i] !== '{' && text[i] !== '[') { while (i < text.length && !/[\s,}\]]/.test(text[i]!)) i += 1; return i }
    for (let depth = 0; i < text.length; i += 1) {
      const c = text[i]
      if (c === '"') { i = string(i) - 1; continue }
      if (c === '{' || c === '[') depth += 1
      else if (c === '}' || c === ']') { depth -= 1; if (!depth) return i + 1 }
    }
    throw new Error('unreadable')
  }
  let i = space(open + 1)
  while (text[i] !== '}') {
    if (text[i] !== '"') throw new Error('unreadable')
    const start = i
    const afterKey = string(i)
    const colon = space(afterKey)
    const valueStart = space(colon + 1)
    const end = value(valueStart)
    list.push({ key: JSON.parse(text.slice(start, afterKey)) as string, start, valueStart, end })
    i = space(end)
    if (text[i] === ',') i = space(i + 1)
  }
  return { list, close: i }
}

const indentOf = (text: string): string => /\n([ \t]+)"/.exec(text)?.[1] ?? '  '

/** Adds or replaces one member of the object at `open`; `depth` is how deep that object stands. */
function setMember(text: string, open: number, key: string, value: unknown, depth: number): string {
  const unit = indentOf(text)
  const here = unit.repeat(depth + 1)
  const body = JSON.stringify(value, null, unit).replaceAll('\n', `\n${here}`)
  const { list, close } = members(text, open)
  const held = list.find(member => member.key === key)
  if (held) return text.slice(0, held.valueStart) + body + text.slice(held.end)
  const added = `\n${here}${JSON.stringify(key)}: ${body}`
  if (list.length) return `${text.slice(0, open + 1)}${added},${text.slice(open + 1)}`
  return `${text.slice(0, open + 1)}${added}\n${unit.repeat(depth)}${text.slice(close)}`
}

function dropMember(text: string, open: number, key: string): string {
  const { list, close } = members(text, open)
  const at = list.findIndex(member => member.key === key)
  if (at < 0) return text
  const member = list[at]!
  const next = list[at + 1]
  // With a neighbour after it, go from the end of what stands before up to the end of its comma.
  if (next) {
    const before = at ? text.indexOf(',', list[at - 1]!.end) + 1 : open + 1
    return text.slice(0, before) + text.slice(text.indexOf(',', member.end) + 1)
  }
  if (at) return text.slice(0, list[at - 1]!.end) + text.slice(member.end)
  return text.slice(0, open + 1) + text.slice(close)
}

const rootOf = (text: string): number => text.indexOf('{')

function parsed(file: string, text: string): Record<string, unknown> {
  try {
    const data = JSON.parse(text) as unknown
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>
  } catch { /* said below */ }
  throw new Error(`${file} is not plain JSON, so it was left alone. Add this yourself under "mcpServers": ${JSON.stringify({ [NAME]: entry() })}`)
}

const same = (held: unknown, wanted: Entry): boolean => {
  const value = held as Partial<Entry> | undefined
  return !!value && value.command === wanted.command && JSON.stringify(value.args ?? []) === JSON.stringify(wanted.args)
}

function jsonInstall(file: string, wanted: Entry): Outcome['state'] {
  const text = read(file)
  if (text === null || !text.trim()) {
    write(file, `${JSON.stringify({ mcpServers: { [NAME]: wanted } }, null, 2)}\n`)
    remember(file, { file: text === null, section: true })
    return 'added'
  }
  const servers = parsed(file, text).mcpServers as Record<string, unknown> | undefined
  if (servers !== undefined && (!servers || typeof servers !== 'object' || Array.isArray(servers))) {
    throw new Error(`"mcpServers" in ${file} is not a list of servers, so the file was left alone.`)
  }
  if (same(servers?.[NAME], wanted)) return 'unchanged'
  const root = rootOf(text)
  let next: string
  if (servers === undefined) next = setMember(text, root, 'mcpServers', { [NAME]: wanted }, 0)
  else {
    const section = members(text, root).list.find(member => member.key === 'mcpServers')!
    // What a person added to our entry, such as variables, stays.
    next = setMember(text, section.valueStart, NAME, { ...(servers[NAME] as object | undefined), ...wanted }, 1)
  }
  parsed(file, next)
  write(file, next)
  if (servers === undefined) remember(file, { section: true })
  return servers?.[NAME] ? 'updated' : 'added'
}

function jsonUninstall(file: string): boolean {
  const text = read(file)
  if (text === null || !text.trim()) return false
  const servers = parsed(file, text).mcpServers as Record<string, unknown> | undefined
  if (!servers || !(NAME in servers)) return false
  const root = rootOf(text)
  const section = members(text, root).list.find(member => member.key === 'mcpServers')!
  let next = dropMember(text, section.valueStart, NAME)
  const ours = made()[file]
  const left = parsed(file, next)
  if (ours?.section && !Object.keys(left.mcpServers as object).length) next = dropMember(next, rootOf(next), 'mcpServers')
  if (ours?.file && !Object.keys(parsed(file, next)).length) rmSync(file)
  else write(file, next)
  remember(file, null)
  return true
}

// TOML, edited by table

const HEADER = /^[ \t]*\[\[?[ \t]*(?:[A-Za-z0-9_-]+|"[^"\n]*"|'[^'\n]*')(?:[ \t]*\.[ \t]*(?:[A-Za-z0-9_-]+|"[^"\n]*"|'[^'\n]*'))*[ \t]*\]\]?[ \t]*(?:#.*)?$/
const OURS = new RegExp(`^[ \\t]*\\[[ \\t]*mcp_servers[ \\t]*\\.[ \\t]*(?:${NAME}|"${NAME}"|'${NAME}')[ \\t]*(?:\\.[^\\]]*)?\\]`)

/** Splits a config into what is ours and everything else. */
function splitToml(text: string): { rest: string; at: number; ours: string } {
  const lines = text.split(/(?<=\n)/)
  const kept: string[] = []
  const ours: string[] = []
  let inside = false
  let at = -1
  for (const line of lines) {
    const bare = line.replace(/\r?\n$/, '')
    if (HEADER.test(bare)) {
      inside = OURS.test(bare)
      if (inside && at < 0) at = kept.length
    }
    // Comments and blank lines just above the next table belong to it, not to us.
    if (inside) ours.push(line)
    else kept.push(line)
  }
  while (ours.length > 1 && /^[ \t]*(?:#.*)?\r?\n?$/.test(ours.at(-1)!)) {
    const line = ours.pop()!
    kept.splice(at, 0, line)
  }
  return { rest: kept.join(''), at: at < 0 ? -1 : kept.slice(0, at).join('').length, ours: ours.join('') }
}

const commandLine = (wanted: Entry): string => `command = ${JSON.stringify(wanted.command)}`
const argsLine = (wanted: Entry): string => `args = [${wanted.args.map(arg => JSON.stringify(arg)).join(', ')}]`
const tomlBlock = (wanted: Entry): string =>
  `[mcp_servers.${NAME}]\n${commandLine(wanted)}\n${argsLine(wanted)}\n# The first start may have to download the package.\nstartup_timeout_sec = 60\n`

const COMMAND = /^[ \t]*command[ \t]*=.*$/m
const ARGS = /^[ \t]*args[ \t]*=[ \t]*\[[^\]]*\].*$/m

function tomlInstall(file: string, wanted: Entry): Outcome['state'] {
  const text = read(file)
  const block = tomlBlock(wanted)
  const { rest, at, ours } = splitToml(text ?? '')
  if (at >= 0) {
    const has = (line: string): boolean => ours.split(/\r?\n/).includes(line)
    if (has(commandLine(wanted)) && has(argsLine(wanted))) return 'unchanged'
    // Only the two lines that start it change; what a person added stays.
    const next = COMMAND.test(ours) && ARGS.test(ours)
      ? ours.replace(COMMAND, () => commandLine(wanted)).replace(ARGS, () => argsLine(wanted))
      : block
    write(file, rest.slice(0, at) + next + rest.slice(at))
    return 'updated'
  }
  if (new RegExp(`^[ \\t]*(?:mcp_servers[ \\t]*=|["']?${NAME}["']?[ \\t]*=)`, 'm').test(rest)) {
    throw new Error(`${file} lists its servers in a form this command does not edit, so it was left alone. Add this yourself:\n${block}`)
  }
  const gap = !text ? '' : text.endsWith('\n') ? '\n' : '\n\n'
  write(file, `${text ?? ''}${gap}${block}`)
  if (text === null) remember(file, { file: true })
  return 'added'
}

function tomlUninstall(file: string): boolean {
  const text = read(file)
  if (text === null) return false
  const { rest, at } = splitToml(text)
  if (at < 0) return false
  // The blank line we put before our table goes with it.
  const before = rest.slice(0, at)
  const after = rest.slice(at)
  const next = (!after && before.endsWith('\n\n') ? before.slice(0, -1) : before) + after
  if (made()[file]?.file && !next.trim()) rmSync(file)
  else write(file, next)
  remember(file, null)
  return true
}

// Claude Code, through its own command

/** What Claude Code holds under our name, read from its settings without starting anything. */
function claudeHeld(): unknown {
  const text = read(files().claude.file)
  if (!text?.trim()) return undefined
  try { return (JSON.parse(text) as { mcpServers?: Record<string, unknown> }).mcpServers?.[NAME] } catch { return undefined }
}

const claude = (program: string, args: string[]): void => {
  execFileSync(program, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
}

function claudeInstall(wanted: Entry): Outcome['state'] {
  const program = onPath('claude')
  const held = claudeHeld()
  if (same(held, wanted)) return 'unchanged'
  // An entry that is there is changed in place, which keeps what a person added to it.
  if (!program || held) return jsonInstall(files().claude.file, wanted)
  claude(program, ['mcp', 'add', '--scope', 'user', NAME, '--', wanted.command, ...wanted.args])
  return 'added'
}

function claudeUninstall(): boolean {
  const program = onPath('claude')
  if (!program) return jsonUninstall(files().claude.file)
  if (!claudeHeld()) return false
  claude(program, ['mcp', 'remove', '--scope', 'user', NAME])
  return true
}

const said = (error: unknown): string => {
  const output = (error as { stderr?: Buffer }).stderr?.toString().trim()
  return output || (error instanceof Error ? error.message : String(error))
}

function each(agents: AgentName[], work: (agent: AgentName, file: string) => Outcome): Outcome[] {
  const known = files()
  return agents.map(agent => {
    try {
      return work(agent, known[agent].file)
    } catch (error) {
      return { agent, state: 'failed', detail: said(error) }
    }
  })
}

export function install(agents: AgentName[] = found(), wanted: Entry = entry()): Outcome[] {
  return each(agents, (agent, file) => {
    const state = agent === 'claude' ? claudeInstall(wanted) : agent === 'codex' ? tomlInstall(file, wanted) : jsonInstall(file, wanted)
    return { agent, state, detail: file }
  })
}

export function uninstall(agents: AgentName[] = [...AGENTS]): Outcome[] {
  return each(agents, (agent, file) => {
    const removed = agent === 'claude' ? claudeUninstall() : agent === 'codex' ? tomlUninstall(file) : jsonUninstall(file)
    return { agent, state: removed ? 'removed' : 'absent', detail: file }
  })
}

export function outcomeText(outcomes: Outcome[]): string {
  const words: Record<Outcome['state'], string> = { added: 'added', updated: 'updated', unchanged: 'already there', removed: 'removed', absent: 'was not there', failed: 'failed' }
  return outcomes.map(o => `${TITLES[o.agent]}: ${words[o.state]}${o.state === 'failed' ? `. ${o.detail}` : o.state === 'absent' ? '' : ` (${o.detail})`}`).join('\n')
}
