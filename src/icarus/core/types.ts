/**
 * The vocabulary every machine shares. A machine reads windows into snapshots
 * and performs one action on one element. Everything about trust (finding the
 * exact element again, risk, approval, journal) lives above it, so it holds for
 * every kind of machine.
 */

export type MachineKind = 'local' | 'browser' | 'ssh' | 'cloud'

export interface Rect { x: number; y: number; w: number; h: number }

export interface WindowInfo {
  /** Stable for as long as this server runs, e.g. "w3". */
  id: string
  app: string
  title: string
  url?: string
  bounds?: Rect
}

export interface Element {
  /** Backend handle. Browser handles identify the element across reads; others only within one snapshot. */
  handle: string
  role: string
  name: string
  value?: string
  /** A password or one-time code: the value is never read into the snapshot. */
  secret?: boolean
  /** Lower-case flags such as "disabled", "checked", "selected", "expanded". */
  states: string[]
  /** Can be clicked, typed into, chosen or toggled. */
  actionable: boolean
  /** Index of the parent element in the same snapshot, or -1. */
  parent: number
  frame?: Rect
  href?: string
  /** Browser only: what the element's form would send. */
  form?: { action?: string; submit?: string; hasPassword?: boolean }
}

export interface Snapshot {
  window: WindowInfo
  /** In reading order; a parent always comes before its children. */
  elements: Element[]
  /** Set when the backend stopped early. */
  truncated?: boolean
  /** Things the agent should know, e.g. "a dialog was dismissed". */
  notes: string[]
  /** "stable": handles identify the same element across reads. */
  identity: 'stable' | 'positional'
  /** Whether the text alone does not show what is there; left out, the text is judged. */
  visual?: boolean
}

export const ACTION_KINDS = ['click', 'type', 'press', 'set', 'select', 'check', 'uncheck', 'scroll', 'navigate', 'back', 'upload'] as const
export type ActionKind = (typeof ACTION_KINDS)[number]

export const EFFECTS = ['read', 'navigate', 'edit', 'sign_in', 'credentials', 'send', 'publish', 'delete', 'pay', 'other'] as const
export type Effect = (typeof EFFECTS)[number]

export interface Action {
  do: ActionKind
  ref?: string
  text?: string
  key?: string
  value?: string
  direction?: 'up' | 'down' | 'left' | 'right'
  amount?: number
  url?: string
  path?: string
  submit?: boolean
  double?: boolean
  /** Browser: how to answer a page dialog this step raises. */
  dialog?: 'accept' | 'dismiss'
  /** What the agent says this step does; the stricter of this and what is seen wins. */
  effect?: Effect
  /** Picture pixels, for apps that show no elements. */
  x?: number
  y?: number
}

export interface Picture {
  data: string
  mimeType: string
  width: number
  height: number
  /** Picture pixels per point of the screen, where that is not 1. */
  scale?: number
}

/** What is under a point of a picture, or has the keyboard. Never its value. */
export type Under = Pick<Element, 'role' | 'name' | 'href' | 'form'>

export interface Machine {
  readonly id: string
  readonly kind: MachineKind
  describe(): string
  /** Why it cannot be used right now, or null. */
  problem(): Promise<string | null>
  /** Something that stands in the way for now though the machine itself is set up. */
  notice?(): Promise<string | null>
  windows(): Promise<WindowInfo[]>
  snapshot(windowId: string): Promise<Snapshot>
  /** Do exactly one step on an element of the snapshot just taken. Returns notes for the agent. */
  perform(windowId: string, action: Action, target: Element | undefined, snapshot: Snapshot): Promise<string[]>
  open(what: { url?: string; app?: string; file?: string }): Promise<{ windowId?: string; notes: string[] }>
  closeWindow?(windowId: string): Promise<void>
  /** Read what only matters when this element is about to be used, e.g. what its form sends. */
  inspect?(windowId: string, element: Element, snapshot: Snapshot): Promise<void>
  /** Windows or tabs that opened since last asked: what the step brought up is often not in this window. */
  news?(windowId: string): Promise<string[]>
  picture?(windowId: string): Promise<Picture>
  under?(windowId: string, point: { x: number; y: number } | 'focus'): Promise<Under | undefined>
  close(): Promise<void>
}
