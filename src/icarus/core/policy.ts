/**
 * What the agent may touch at all: apps and sites. The first use of a new one,
 * looking included, needs a person, unless their rules already say.
 */
import { readFileSync } from 'node:fs'
import { homeFile } from './paths.js'
import type { WindowInfo } from './types.js'

export interface Rules {
  allow: string[]
  deny: string[]
  /** false: anything not allowed is refused without asking. */
  ask: boolean
}

export function rulesFile(): string {
  return homeFile('rules.json')
}

export function readRules(): Rules {
  const rules: Rules = { allow: [], deny: [], ask: true }
  try {
    const data = JSON.parse(readFileSync(rulesFile(), 'utf8')) as Partial<Rules>
    if (Array.isArray(data.allow)) rules.allow.push(...data.allow.map(String))
    if (Array.isArray(data.deny)) rules.deny.push(...data.deny.map(String))
    if (data.ask === false) rules.ask = false
  } catch (error) {
    // Rules that cannot be read must not turn into no rules.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { allow: [], deny: ['*'], ask: false }
  }
  for (const entry of (process.env.ICARUS_ALLOW ?? '').split(',')) if (entry.trim()) rules.allow.push(entry.trim())
  if (process.env.ICARUS_ASK === '0') rules.ask = false
  return rules
}

/** "app:textedit" for a program's window, "site:example.com" for a page. */
export function scopeOf(window: WindowInfo, machine: string): string {
  const prefix = machine === 'local' || machine === 'browser' ? '' : `${machine}/`
  if (window.url === undefined) return `${prefix}app:${window.app.toLowerCase()}`
  let url: URL
  try { url = new URL(window.url) } catch { return `${prefix}site:unknown` }
  if (url.protocol === 'http:' || url.protocol === 'https:') return `${prefix}site:${url.hostname.toLowerCase()}`
  if (url.protocol === 'about:') return `${prefix}site:blank`
  return `${prefix}site:${url.protocol.replace(':', '')}-pages`
}

export function scopeName(scope: string): string {
  if (scope.startsWith('points:')) return `point clicks in ${scopeName(scope.slice(7))}`
  const [kind, ...rest] = scope.replace(/^.*\//, '').split(':')
  const name = rest.join(':')
  if (kind === 'app') return `the app ${name}`
  if (name === 'file-pages') return 'files on this computer in the browser'
  if (name === 'data-pages') return 'pages made of data: addresses'
  return `the site ${name}`
}

/** "*", "app:*", "site:example.com" (which covers its subdomains), or a bare app or host name. */
export function matches(pattern: string, scope: string): boolean {
  const wanted = pattern.trim().toLowerCase()
  if (!wanted) return false
  if (wanted === '*' || wanted === scope) return true
  const [kind, ...rest] = scope.split(':')
  const name = rest.join(':')
  const [wantedKind, ...wantedRest] = wanted.includes(':') ? wanted.split(':') : [kind!, wanted]
  const wantedName = wantedRest.join(':')
  if (wantedKind !== kind) return false
  if (wantedName === '*' || wantedName === name) return true
  return kind!.endsWith('site') && name.endsWith(`.${wantedName.replace(/^\*\./, '')}`)
}

export type Verdict = 'allow' | 'deny' | 'ask'

export function verdict(rules: Rules, scope: string): Verdict {
  if (rules.deny.some(pattern => matches(pattern, scope))) return 'deny'
  if (scope === 'site:blank' || rules.allow.some(pattern => matches(pattern, scope))) return 'allow'
  return rules.ask ? 'ask' : 'deny'
}
