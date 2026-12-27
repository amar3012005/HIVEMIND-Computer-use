/**
 * Finding the exact element again. An observation is what the agent saw; by the
 * time it acts, the window may have moved on. An action only runs when the
 * element it named can be found again beyond doubt, otherwise it is refused.
 */
import { createHash } from 'node:crypto'
import type { Element, Snapshot } from './types.js'
import { clip } from './text.js'

const DIALOG_ROLES = new Set(['dialog', 'alertdialog', 'alert', 'sheet'])
/** Their names follow the page or document title, which changes on its own. */
const TITLED_ROLES = new Set(['window', 'document'])

export interface Index {
  snapshot: Snapshot
  children: number[][]
  key(i: number): string
  path(i: number): string
  context(i: number): string
  indicesWithKey(key: string): number[]
  dialogOf(i: number): number
  textUnder(i: number, skip?: number): string
  signature(): string
}

const indexes = new WeakMap<Snapshot, Index>()

export function indexOf(snapshot: Snapshot): Index {
  let found = indexes.get(snapshot)
  if (!found) indexes.set(snapshot, (found = build(snapshot)))
  return found
}

export function keyOf(element: Element): string {
  return `${element.role}\u0000${element.name}\u0000${element.secret ? 1 : 0}`
}

function build(snapshot: Snapshot): Index {
  const { elements } = snapshot
  const children: number[][] = elements.map(() => [])
  const roots: number[] = []
  elements.forEach((element, i) => {
    if (element.parent >= 0 && element.parent < i) children[element.parent]!.push(i)
    else roots.push(i)
  })

  const keys = elements.map(keyOf)
  let byKey: Map<string, number[]> | undefined
  const paths = new Map<number, string>()
  const contexts = new Map<number, string>()

  const pathOf = (i: number): string => {
    let cached = paths.get(i)
    if (cached !== undefined) return cached
    const parent = elements[i]!.parent
    if (parent < 0 || parent >= i) cached = ''
    else {
      const up = elements[parent]!
      cached = `${pathOf(parent)}/${up.role}${TITLED_ROLES.has(up.role) ? '' : `:${up.name}`}`
    }
    paths.set(i, cached)
    return cached
  }

  const textUnder = (i: number, skip = -1): string => {
    const parts: string[] = []
    let length = 0
    const stack = [...children[i]!].reverse()
    while (stack.length && length < 600) {
      const at = stack.pop()!
      if (at === skip) continue
      const element = elements[at]!
      for (const part of [element.name, element.value]) {
        if (!part) continue
        parts.push(part)
        length += part.length
      }
      for (let c = children[at]!.length - 1; c >= 0; c -= 1) stack.push(children[at]![c]!)
    }
    return clip(parts.join(' | '), 600)
  }

  /** The text of the smallest surrounding element that says something besides this one. */
  const contextOf = (i: number): string => {
    let cached = contexts.get(i)
    if (cached !== undefined) return cached
    cached = ''
    let below = i
    let parent = elements[i]!.parent
    while (parent >= 0 && parent < below && !cached) {
      cached = textUnder(parent, i)
      below = parent
      parent = elements[parent]!.parent
    }
    if (!cached && elements[i]!.parent < 0) {
      const at = roots.indexOf(i)
      cached = [roots[at - 1], roots[at + 1]].map(j => (j === undefined ? '' : elements[j]!.name)).join(' | ')
    }
    contexts.set(i, cached)
    return cached
  }

  let signature: string | undefined

  return {
    snapshot,
    children,
    key: i => keys[i]!,
    path: pathOf,
    context: contextOf,
    textUnder,
    indicesWithKey(key) {
      if (!byKey) {
        byKey = new Map()
        keys.forEach((k, i) => {
          const list = byKey!.get(k)
          if (list) list.push(i)
          else byKey!.set(k, [i])
        })
      }
      return byKey.get(key) ?? []
    },
    dialogOf(i) {
      let below = i
      let at = elements[i]!.parent
      while (at >= 0 && at < below) {
        if (DIALOG_ROLES.has(elements[at]!.role)) return at
        below = at
        at = elements[at]!.parent
      }
      return -1
    },
    signature() {
      if (signature === undefined) {
        const hash = createHash('sha256')
        for (const e of elements) {
          hash.update(`${e.role}\u0001${e.name}\u0001${e.value ?? ''}\u0001${e.parent}\u0001${e.frame ? `${e.frame.x},${e.frame.y},${e.frame.w},${e.frame.h}` : ''}\u0002`)
        }
        signature = hash.digest('hex')
      }
      return signature
    },
  }
}

export type Match =
  | { ok: true; index: number }
  | { ok: false; code: 'gone' | 'ambiguous' | 'changed' | 'disabled'; reason: string }

const sameFrame = (a: Element, b: Element): boolean =>
  !!a.frame && !!b.frame && a.frame.x === b.frame.x && a.frame.y === b.frame.y && a.frame.w === b.frame.w && a.frame.h === b.frame.h

/** The address without an in-page anchor; "#/" and "#!" routes are pages of their own. */
function pageOf(url: string): string {
  const hash = url.indexOf('#')
  if (hash < 0 || url[hash + 1] === '/' || url[hash + 1] === '!') return url
  return url.slice(0, hash)
}

export function describe(element: Element): string {
  return element.name ? `${element.role} ${JSON.stringify(clip(element.name, 60))}` : `unnamed ${element.role}`
}

/** Where the element the agent saw (`observed.elements[at]`) is now, or why nothing may be done. */
export function findAgain(observed: Snapshot, at: number, fresh: Snapshot): Match {
  const seen = indexOf(observed)
  const now = indexOf(fresh)
  const element = observed.elements[at]!
  const key = seen.key(at)
  const path = seen.path(at)
  const unique = () => seen.indicesWithKey(key).length === 1 && now.indicesWithKey(key).length === 1
  const what = describe(element)
  const look = 'Look at the window again.'
  if (observed.window.url !== undefined && fresh.window.url !== undefined && pageOf(observed.window.url) !== pageOf(fresh.window.url)) {
    return { ok: false, code: 'changed', reason: `The window shows another page now, so the ${what} you saw is not on it. ${look}` }
  }

  let found = -1
  const handled = observed.identity === 'stable' && fresh.identity === 'stable'
    ? fresh.elements.findIndex(e => e.handle === element.handle)
    : -1

  if (handled >= 0) {
    if (now.key(handled) !== key) return { ok: false, code: 'changed', reason: `The ${what} is now ${describe(fresh.elements[handled]!)}. ${look}` }
    const samePlace = now.path(handled) === path && now.context(handled) === seen.context(at)
    if (samePlace || (unique() && now.path(handled) === path)) found = handled
    else return { ok: false, code: 'changed', reason: `The ${what} now belongs to something else on the page. ${look}` }
  } else {
    const context = seen.context(at)
    const twins = seen.indicesWithKey(key).filter(i => seen.path(i) === path && seen.context(i) === context)
    const matches = now.indicesWithKey(key).filter(i => now.path(i) === path && now.context(i) === context)
    if (twins.length === 1 && matches.length === 1) found = matches[0]!
    else if (matches.length === twins.length && matches.length > 0 && seen.signature() === now.signature()) found = matches[twins.indexOf(at)] ?? -1
    else if (unique()) {
      const only = now.indicesWithKey(key)[0]!
      if (now.path(only) === path && sameFrame(element, fresh.elements[only]!)) found = only
    }
    if (found < 0) {
      const left = now.indicesWithKey(key).length
      if (left === 0) return { ok: false, code: 'gone', reason: `The ${what} is no longer there. ${look}` }
      if (left > 1) return { ok: false, code: 'ambiguous', reason: `There are ${left} of ${what} and the one you saw cannot be told apart now. ${look}` }
      return { ok: false, code: 'changed', reason: `What surrounds the ${what} has changed. ${look}` }
    }
  }

  const dialog = seen.dialogOf(at)
  if (dialog >= 0) {
    const current = now.dialogOf(found)
    if (current < 0 || seen.textUnder(dialog) !== now.textUnder(current) || observed.elements[dialog]!.name !== fresh.elements[current]!.name) {
      return { ok: false, code: 'changed', reason: `The dialog around the ${what} now says something else. ${look}` }
    }
  }
  if (fresh.elements[found]!.states.includes('disabled')) return { ok: false, code: 'disabled', reason: `The ${what} is disabled.` }
  return { ok: true, index: found }
}

/**
 * Short names ("e7") for the elements of an observation. An element keeps its
 * name from one look to the next when it is evidently the same one.
 */
export class RefBook {
  private next = 1
  private previous = new Map<string, string>()

  assign(snapshot: Snapshot): Map<string, number> {
    const index = indexOf(snapshot)
    const refs = new Map<string, number>()
    const kept = new Map<string, string>()
    const seen = new Map<string, number>()
    snapshot.elements.forEach((element, i) => {
      if (!element.actionable) return
      const base = snapshot.identity === 'stable'
        ? `h\u0000${element.handle}\u0000${index.key(i)}`
        : `p\u0000${index.key(i)}\u0000${index.path(i)}\u0000${index.context(i)}`
      const ordinal = seen.get(base) ?? 0
      seen.set(base, ordinal + 1)
      const identity = `${base}\u0000${ordinal}`
      let ref = this.previous.get(identity)
      if (!ref || refs.has(ref)) ref = `e${this.next++}`
      refs.set(ref, i)
      kept.set(identity, ref)
    })
    this.previous = kept
    return refs
  }
}
