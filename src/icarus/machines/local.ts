/**
 * This computer's own apps and windows, through the Cua driver running inside
 * this process (MIT, https://github.com/trycua/cua). Nothing else is started and
 * a separately installed Cua Driver app is left alone.
 */
import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { IcarusError } from '../core/errors.js'
import { describe, findAgain, indexOf } from '../core/match.js'
import { cover, decodePng, encodePng } from '../core/pictures.js'
import { textless } from '../core/risk.js'
import { isSecretField } from '../core/secrets.js'
import type { Action, Element, Machine, Picture, Snapshot, Under, WindowInfo } from '../core/types.js'
import { toElements, type RawNode } from './tree.js'

interface Driver {
  callTool(name: string, json: string): Promise<{ text?: string; structuredJson?: string; isError?: boolean; errorCode?: string; images?: Array<{ mimeType: string; dataBase64: string }> }>
}

interface Held {
  id: string
  pid: number
  native: number
  app: string
  title: string
  bounds?: { x: number; y: number; width: number; height: number }
  /** The controls of the latest look. */
  elements?: Element[]
  /** How the last picture relates to the screen. */
  shot?: { x: number; y: number; scale: number }
}

interface Answer {
  data: Record<string, any>
  text: string
  images: Array<{ mimeType: string; dataBase64: string }>
}

/**
 * Accessibility cannot check and press in one move, as the page guard of the
 * browser can. So where several controls look alike, a window that has been
 * changing is only pressed once those look-alikes have held still this long.
 */
const SCROLL_MS = 250
const HOLD_STILL_MS = 800
const RECENTLY_MS = 10_000
const PRESSES = new Set<Action['do']>(['click', 'check', 'uncheck', 'type', 'set', 'select', 'press'])

const LOCKED = 'The screen of this Mac is locked, so its apps cannot be read or used. Unlock it and try again. Web pages in the browser machine still work.'
const LOCK_FRESH_MS = 500

export const reportsLockedScreen = (plist: string): boolean => /<key>CGSSessionScreenIsLocked<\/key>\s*<true\s*\/>/.test(plist)

/** What the smallest surrounding element holding every look-alike says. */
function neighbourhood(snapshot: Snapshot, at: number): string {
  const index = indexOf(snapshot)
  const alike = index.indicesWithKey(index.key(at))
  const inside = (root: number, i: number): boolean => {
    for (let up = i; up >= 0; up = snapshot.elements[up]!.parent) if (up === root) return true
    return false
  }
  let root = snapshot.elements[at]!.parent
  while (root >= 0 && !alike.every(i => inside(root, i))) root = snapshot.elements[root]!.parent
  if (root < 0) return index.signature()
  return snapshot.elements.map((e, i) => (inside(root, i) ? `${e.role}\u0001${e.name}\u0001${e.value ?? ''}` : '')).filter(Boolean).join('\u0002')
}

const WALK_MS = 4000
const TREE = { tree_format: 'elements', include_screenshot: false, max_elements: 5000, timeout_ms: WALK_MS }
/** macOS calls a list incomplete even when every element it counted came back, so the counts and the time decide. */
function cutShort(data: any): boolean {
  if (data.truncated) return true
  if (data.elements_complete !== false) return false
  const whole = data.returned_element_count >= data.total_element_count && (data.timings_ms?.ax_walk ?? 0) < WALK_MS
  return !whole
}

/** The driver says so when it turned a request down before sending anything. */
const NOT_SENT = new Set(['stale_element_token', 'invalid_element_token', 'background_unavailable', 'element_not_found', 'window_not_found', 'invalid_arguments', 'permission_denied', 'unsupported'])

const KEYS: Record<string, string> = {
  enter: 'enter', return: 'return', tab: 'tab', escape: 'escape', esc: 'escape', space: 'space', backspace: 'backspace',
  delete: 'delete', home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown', arrowup: 'up', arrowdown: 'down',
  arrowleft: 'left', arrowright: 'right', up: 'up', down: 'down', left: 'left', right: 'right',
}

export function parseKey(combination: string, platform: NodeJS.Platform = process.platform): { key: string; modifiers: string[] } {
  const parts = combination.split('+').map(p => p.trim()).filter(Boolean)
  const last = combination.endsWith('++') || combination === '+' ? '+' : parts.pop() ?? ''
  const key = KEYS[last.toLowerCase()] ?? (/^f\d{1,2}$/i.test(last) ? last.toLowerCase() : last.length === 1 ? last.toLowerCase() : '')
  if (!key) throw new IcarusError('invalid_key', `${JSON.stringify(combination)} is not a key this computer knows.`)
  const modifiers = parts.map(part => {
    const name = part.toLowerCase()
    if (['cmd', 'command', 'meta', 'super', 'win'].includes(name)) return platform === 'darwin' ? 'cmd' : 'super'
    if (name === 'ctrl' || name === 'control') return 'ctrl'
    if (name === 'alt' || name === 'option') return platform === 'darwin' ? 'option' : 'alt'
    if (name === 'shift') return 'shift'
    throw new IcarusError('invalid_key', `${JSON.stringify(part)} is not a modifier key.`)
  })
  return { key, modifiers }
}

export class LocalMachine implements Machine {
  readonly id = 'local'
  readonly kind = 'local' as const
  private readonly platform: NodeJS.Platform = process.platform
  private driver: Promise<Driver> | undefined
  private readonly held = new Map<string, Held>()
  private readonly ids = new Map<string, string>()
  private count = 0
  private seenByPid = new Map<number, Set<number>>()
  // What each window last showed, and when it last changed with no action of ours in between.
  private readonly last = new Map<string, { signature: string; acted: boolean; since: number }>()
  private readonly restless = new Map<string, number>()
  private lockRead: { at: number; locked: boolean } | undefined

  /** A locked Mac lists its windows but hides what is in them. */
  async screenLocked(): Promise<boolean> {
    if (process.platform !== 'darwin') return false
    if (this.lockRead && Date.now() - this.lockRead.at < LOCK_FRESH_MS) return this.lockRead.locked
    let locked = false
    try {
      const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], { timeout: 2000, maxBuffer: 4_000_000 })
      locked = reportsLockedScreen(stdout)
    } catch { /* cannot tell: the read itself will show what it can */ }
    this.lockRead = { at: Date.now(), locked }
    return locked
  }

  async notice(): Promise<string | null> {
    return await this.screenLocked() ? LOCKED : null
  }

  private async unlocked(): Promise<void> {
    if (await this.screenLocked()) throw new IcarusError('not_ready', LOCKED)
  }

  describe(): string {
    return `this computer’s own apps (${process.platform === 'darwin' ? 'macOS' : process.platform === 'linux' ? 'Linux' : process.platform})`
  }

  private load(): Promise<Driver> {
    this.driver ??= (async () => {
      process.env.CUA_DRIVER_RS_TELEMETRY_ENABLED = 'false'
      process.env.CUA_DRIVER_EMBEDDED = '1'
      const { CuaDriver } = await import('@trycua/cua-driver')
      return CuaDriver.create(undefined) as unknown as Driver
    })()
    return this.driver
  }

  private async call(name: string, args: Record<string, unknown>): Promise<Answer> {
    const driver = await this.load()
    let result: Awaited<ReturnType<Driver['callTool']>>
    try {
      result = await driver.callTool(name, JSON.stringify(args))
    } catch (error) {
      throw new IcarusError('unknown', `The computer did not answer "${name}": ${error instanceof Error ? error.message : String(error)}.`)
    }
    let data: Record<string, any> = {}
    try { data = result.structuredJson ? JSON.parse(result.structuredJson) : {} } catch { /* text only */ }
    const text = result.text ?? ''
    if (result.isError) {
      // Sent, but the focus could not be put back afterwards: that is not a failure of the step.
      if (/input may have been sent/i.test(text)) return { data, text, images: [] }
      const code = result.errorCode ?? data.refusal?.code ?? data.code ?? 'unknown'
      const sure = data.status === 'refused' || NOT_SENT.has(code)
      throw new IcarusError(sure ? code : 'unknown', data.refusal?.message ?? text ?? `"${name}" failed.`)
    }
    return { data, text, images: result.images ?? [] }
  }

  async problem(): Promise<string | null> {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return 'Desktop apps can be used on macOS and Linux. The browser machine works here.'
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      return 'No desktop session: DISPLAY is not set. Start this inside your desktop session, or use the browser machine.'
    }
    try { await this.load() } catch (error) {
      return `The desktop driver could not start: ${error instanceof Error ? error.message : String(error)}. The browser machine still works.`
    }
    if (process.platform === 'darwin') {
      const { data } = await this.call('check_permissions', { prompt: false })
      const missing = [data.accessibility === false ? 'Accessibility' : '', data.screen_recording === false ? 'Screen & System Audio Recording' : ''].filter(Boolean)
      if (data.accessibility === false) {
        const app = appName(data.source?.responsible_executable)
        return `macOS has not allowed ${app} to control the computer. Open System Settings → Privacy & Security → ${missing.join(' and ')}, turn on ${app}, then quit and reopen it.`
      }
    }
    return null
  }

  /** What the doctor tells about macOS permissions; null elsewhere or when the driver cannot say. */
  async permissions(): Promise<{ accessibility: boolean; screenRecording: boolean; app: string } | null> {
    if (process.platform !== 'darwin') return null
    try {
      await this.load()
      const { data } = await this.call('check_permissions', { prompt: false })
      return { accessibility: data.accessibility !== false, screenRecording: data.screen_recording !== false, app: appName(data.source?.responsible_executable) }
    } catch {
      return null
    }
  }

  private async ready(): Promise<void> {
    const problem = await this.problem()
    if (problem) throw new IcarusError('not_ready', problem)
  }

  private async list(): Promise<Held[]> {
    const { data } = await this.call('list_windows', { on_screen_only: true })
    const windows: any[] = data.windows ?? []
    const out: Held[] = []
    for (const window of windows.sort((a, b) => (b.z_index ?? 0) - (a.z_index ?? 0))) {
      if (window.is_on_screen === false || window.on_current_space === false) continue
      // On macOS everything above layer 0 is a menu bar, a dock or an overlay.
      if (process.platform === 'darwin' && typeof window.layer === 'number' && window.layer !== 0) continue
      const bounds = window.bounds
      if (bounds && (bounds.width < 40 || bounds.height < 40)) continue
      const key = `${window.pid}:${window.window_id}`
      let id = this.ids.get(key)
      if (!id) this.ids.set(key, (id = `w${++this.count}`))
      const held: Held = { id, pid: window.pid, native: window.window_id, app: window.app_name ?? '', title: window.title ?? '', bounds }
      this.held.set(id, held)
      out.push(held)
    }
    return out
  }

  private info(held: Held): WindowInfo {
    const b = held.bounds
    return { id: held.id, app: held.app, title: held.title, ...(b ? { bounds: { x: b.x, y: b.y, w: b.width, h: b.height } } : {}) }
  }

  async windows(): Promise<WindowInfo[]> {
    await this.ready()
    const list = await this.list()
    for (const held of list) {
      let set = this.seenByPid.get(held.pid)
      if (!set) this.seenByPid.set(held.pid, (set = new Set()))
      set.add(held.native)
    }
    return list.map(held => this.info(held))
  }

  private window(id: string): Held {
    const held = this.held.get(id)
    if (!held) throw new IcarusError('gone', `Window ${id} is gone.`, 'List the windows again with machines.')
    return held
  }

  private async state(held: Held, extra: Record<string, unknown>): Promise<Answer> {
    try {
      return await this.call('get_window_state', { pid: held.pid, window_id: held.native, ...extra })
    } catch (error) {
      const still = (await this.list()).some(w => w.id === held.id)
      if (!still) {
        this.held.delete(held.id)
        throw new IcarusError('gone', `Window ${held.id} (${held.app}) is gone.`, 'List the windows again with machines.')
      }
      // Reading changes nothing, so a failed read is never an unknown outcome.
      throw new IcarusError('unreadable', error instanceof Error ? error.message : String(error))
    }
  }

  async snapshot(windowId: string): Promise<Snapshot> {
    await this.ready()
    await this.unlocked()
    const held = this.window(windowId)
    const { data } = await this.state(held, TREE)
    const elements = toElements((data.elements ?? []) as RawNode[], (data.observations ?? []) as RawNode[])
    held.elements = elements
    const title = typeof data.window_title === 'string' && data.window_title ? data.window_title : held.title
    held.title = title
    const notes: string[] = []
    if (!elements.some(e => e.actionable) && elements.length <= 1) notes.push('This window shows no elements.')
    const snapshot: Snapshot = {
      window: { ...this.info(held), title },
      elements,
      notes,
      identity: 'positional',
      // A read that returned nothing was not cut off for size.
      ...(elements.length && cutShort(data) ? { truncated: true } : {}),
    }
    const signature = indexOf(snapshot).signature()
    const before = this.last.get(windowId)
    if (before && !before.acted && before.signature !== signature) this.restless.set(windowId, Date.now())
    this.last.set(windowId, { signature, acted: false, since: before?.signature === signature ? before.since : Date.now() })
    return snapshot
  }

  /** The element to press, read again immediately before pressing it; refuses when it cannot be sure. */
  private async settled(windowId: string, target: Element, snapshot: Snapshot): Promise<Element> {
    const at = snapshot.elements.indexOf(target)
    const index = indexOf(snapshot)
    if (at < 0 || index.indicesWithKey(index.key(at)).length < 2) return target
    const what = describe(target)
    const again = async (from: Snapshot, i: number): Promise<{ snapshot: Snapshot; at: number }> => {
      const fresh = await this.snapshot(windowId)
      const match = findAgain(from, i, fresh)
      if (!match.ok) throw new IcarusError(match.code, `${match.reason} Nothing was done.`)
      return { snapshot: fresh, at: match.index }
    }
    let now = await again(snapshot, at)
    if (this.changingByItself(windowId)) {
      const before = neighbourhood(now.snapshot, now.at)
      await sleep(HOLD_STILL_MS)
      now = await again(now.snapshot, now.at)
      if (neighbourhood(now.snapshot, now.at) !== before) {
        throw new IcarusError('changed', `Several controls look like the ${what} and they keep changing, so none was pressed. Look again when the window holds still.`)
      }
    }
    return now.snapshot.elements[now.at]!
  }

  /** What to say after a press that cannot be vouched for: accessibility accepts one on a control replaced a moment ago and does nothing with it. */
  private doubt(windowId: string, target: Element, snapshot: Snapshot): string[] {
    if (this.changingByItself(windowId)) return ['This window is changing on its own, so check that the step had its effect.']
    const at = snapshot.elements.indexOf(target)
    const index = indexOf(snapshot)
    const alike = at >= 0 && index.indicesWithKey(index.key(at)).length > 1
    // Under load a window can be rebuilt between the last read and the press without any two reads having differed yet.
    return alike && Date.now() - (this.last.get(windowId)?.since ?? 0) < HOLD_STILL_MS
      ? ['Controls here look alike and the window was read only a moment ago, so check that the step had its effect.']
      : []
  }

  private changingByItself(windowId: string): boolean {
    return Date.now() - (this.restless.get(windowId) ?? 0) < RECENTLY_MS
  }

  private send(held: Held, tool: string, args: Record<string, unknown>): Promise<Answer> {
    return this.call(tool, { pid: held.pid, window_id: held.native, ...args })
  }

  private async key(held: Held, combination: string, token: string | undefined): Promise<void> {
    const { key, modifiers } = parseKey(combination)
    const args = { key, ...(modifiers.length ? { modifiers } : {}), ...(token ? { element_token: token } : {}) }
    if (modifiers.length) {
      // A chord only reaches most apps as a real key event.
      await this.send(held, 'press_key', { ...args, delivery_mode: 'foreground' })
      return
    }
    await this.foregroundIfNeeded(held, 'press_key', args)
  }

  private async foregroundIfNeeded(held: Held, tool: string, args: Record<string, unknown>): Promise<Answer> {
    try {
      return await this.send(held, tool, args)
    } catch (error) {
      if (error instanceof IcarusError && error.code === 'background_unavailable') return this.send(held, tool, { ...args, delivery_mode: 'foreground' })
      throw error
    }
  }

  async perform(windowId: string, action: Action, seen: Element | undefined, snapshot: Snapshot): Promise<string[]> {
    await this.unlocked()
    const held = this.window(windowId)
    const target = seen && PRESSES.has(action.do) ? await this.settled(windowId, seen, snapshot) : seen
    const token = target?.handle || undefined
    // A wheel needs only a place, so a row of plain text can say which list to scroll.
    const placed = action.do === 'scroll' && this.platform === 'darwin' && Boolean(target?.frame)
    if (target && !token && !placed) throw new IcarusError('unsupported', `That ${target.role} cannot be acted on.`)
    const doubt = seen && PRESSES.has(action.do) ? this.doubt(windowId, seen, snapshot) : []
    try {
      const notes = await this.carryOut(held, action, target, token, snapshot)
      // The reads made while finding the control again can be the first to show the window changing.
      return [...notes, ...(doubt.length ? doubt : target && this.changingByItself(windowId) ? ['This window is changing on its own, so check that the step had its effect.'] : [])]
    } finally {
      const read = this.last.get(windowId)
      if (read) read.acted = true
    }
  }

  /**
   * On macOS the driver scrolls with key strokes, which a native list ignores unless it has the keyboard.
   * A wheel turned over the list moves it and selects nothing, so that goes first, and keys only if nothing moved.
   */
  private async scroll(held: Held, action: Action, target: Element | undefined, token: string | undefined, snapshot: Snapshot): Promise<string[]> {
    const args = { direction: action.direction ?? 'down', amount: action.amount ?? 3 }
    const keys = async (handle: string | undefined): Promise<void> => {
      await this.foregroundIfNeeded(held, 'scroll', { ...args, ...(handle ? { element_token: handle } : {}) })
    }
    if (this.platform !== 'darwin') {
      await keys(token)
      return []
    }
    const read = async (): Promise<Snapshot> => {
      const { data } = await this.state(held, TREE)
      return { ...snapshot, elements: toElements((data.elements ?? []) as RawNode[], (data.observations ?? []) as RawNode[]) }
    }
    const before = await read()
    const at = target ? snapshot.elements.indexOf(target) : -1
    const match = at >= 0 ? findAgain(snapshot, at, before) : undefined
    const now = match?.ok ? before.elements[match.index] : undefined
    const point = await this.pointIn(held, now?.frame ?? target?.frame)
    if (!point) {
      await keys(token && (now?.handle || token))
      return []
    }
    await this.send(held, 'scroll', { ...args, ...point })
    // A window with nothing to read in it cannot show whether it moved, and must not be scrolled twice.
    if (textless(before)) return ['Check with a picture that it scrolled: this window has too little text to tell.']
    const still = indexOf(before).signature()
    await sleep(SCROLL_MS)
    let after = await read()
    if (indexOf(after).signature() !== still) return []
    const again = match?.ok ? findAgain(before, match.index, after) : undefined
    await keys(again?.ok ? after.elements[again.index]!.handle || undefined : undefined)
    await sleep(SCROLL_MS)
    after = await read()
    return indexOf(after).signature() !== still ? [] : ['Nothing moved: it may already be at the end, or what scrolls is elsewhere in the window. Scroll with the ref of something inside the list.']
  }

  /** The middle of a control, or of the window, as a point of a fresh picture; nothing when no picture can be had. */
  private async pointIn(held: Held, frame: Element['frame']): Promise<{ x: number; y: number } | undefined> {
    let data: Record<string, any>
    try {
      ({ data } = await this.state(held, { include_screenshot: true, include_accessibility_tree: false }))
    } catch (error) {
      if (error instanceof IcarusError && error.code === 'gone') throw error
      return undefined
    }
    const bounds = data.window_bounds ?? held.bounds
    if (!bounds?.width || !bounds?.height || !data.screenshot_width) return undefined
    const scale = data.screenshot_width / bounds.width
    const middle = (from: number, size: number, start: number, span: number): number =>
      Math.round((Math.min(Math.max(from + size / 2, start + 1), start + span - 1) - start) * scale)
    return {
      x: middle(frame?.x ?? bounds.x, frame?.w ?? bounds.width, bounds.x, bounds.width),
      y: middle(frame?.y ?? bounds.y, frame?.h ?? bounds.height, bounds.y, bounds.height),
    }
  }

  private async carryOut(held: Held, action: Action, target: Element | undefined, token: string | undefined, before: Snapshot): Promise<string[]> {
    switch (action.do) {
      case 'click':
      case 'check':
      case 'uncheck': {
        if (action.do !== 'click' && target!.states.includes('checked') === (action.do === 'check')) return [`already ${action.do === 'check' ? 'ticked' : 'unticked'}`]
        const count = action.double ? { count: 2 } : {}
        if (!target) {
          // Drawings and games often ignore events sent to a window in the background.
          await this.send(held, 'click', { x: Math.round(action.x!), y: Math.round(action.y!), ...count, delivery_mode: 'foreground' })
          return []
        }
        // A menu item that opens a dialog freezes some Linux apps when pressed through accessibility.
        if (process.platform === 'linux' && target.role === 'menuitem' && /(?:\.\.\.|…)$/.test(target.name) && target.frame) return this.clickByPoint(held, target)
        await this.foregroundIfNeeded(held, 'click', { element_token: token, ...count })
        return []
      }
      case 'type': {
        const text = action.text ?? ''
        await this.foregroundIfNeeded(held, 'type_text', { element_token: token, text })
        if (action.submit) await this.key(held, 'return', token)
        return []
      }
      case 'set':
      case 'select':
        try {
          await this.send(held, 'set_value', { element_token: token, value: action.value })
        } catch (error) {
          if (error instanceof IcarusError && error.code !== 'unknown') {
            throw new IcarusError(error.code, `This ${target!.role} does not take a value directly: ${error.message}.`, action.do === 'select' ? 'Click it, then click the choice.' : 'Click it and type instead.')
          }
          throw error
        }
        return []
      case 'press':
        await this.key(held, action.key!, token)
        return []
      case 'scroll':
        return this.scroll(held, action, target, token, before)
      default:
        throw new IcarusError('unsupported', `"${action.do}" is for web pages in the browser machine. In a desktop app use its own buttons, menus and file dialogs.`)
    }
  }

  private async clickByPoint(held: Held, target: Element): Promise<string[]> {
    // The driver only accepts a point after it has taken a picture of this window.
    const { data } = await this.state(held, { include_screenshot: true, include_accessibility_tree: false })
    const bounds = data.window_bounds ?? held.bounds
    const scale = bounds?.width && data.screenshot_width ? data.screenshot_width / bounds.width : 1
    const frame = target.frame!
    const own = async (): Promise<number[]> => (await this.list()).filter(w => w.pid === held.pid).map(w => w.native)
    const before = new Set(await own())
    await this.send(held, 'click', {
      x: Math.round((frame.x - bounds.x + frame.w / 2) * scale),
      y: Math.round((frame.y - bounds.y + frame.h / 2) * scale),
      delivery_mode: 'foreground',
    })
    // The dialog such an item opens takes a moment to appear.
    for (let i = 0; i < 20; i += 1) {
      await sleep(100)
      if ((await own()).some(native => !before.has(native))) {
        await sleep(200)
        break
      }
    }
    return []
  }

  /** Windows that appeared since the agent last heard of them: a dialog is often a window of its own. */
  async news(windowId: string): Promise<string[]> {
    const held = this.held.get(windowId)
    if (!held) return []
    const known = this.seenByPid.get(held.pid)
    const out: string[] = []
    for (const window of await this.list()) {
      if (window.pid !== held.pid || known?.has(window.native)) continue
      known?.add(window.native)
      out.push(`A new window opened: ${window.id} ${JSON.stringify(window.title.slice(0, 60))}.`)
    }
    return out
  }

  async open(what: { url?: string; app?: string; file?: string }): Promise<{ windowId?: string; notes: string[] }> {
    await this.ready()
    if (what.url) throw new IcarusError('unsupported', 'Web pages open in the browser machine.')
    const before = new Set((await this.list()).map(w => w.id))
    const file = what.file ? resolve(what.file) : undefined
    const args: Record<string, unknown> = what.app
      ? { name: what.app, ...(file ? { additional_arguments: [file] } : {}) }
      : { urls: [pathToFileURL(file!).href] }
    await this.call('launch_app', args)
    for (let i = 0; i < 50; i += 1) {
      await sleep(100)
      const fresh = (await this.list()).filter(w => !before.has(w.id))
      if (fresh.length) {
        await sleep(300)
        const chosen = fresh[0]!
        await this.windows()
        return { windowId: chosen.id, notes: [] }
      }
    }
    return { notes: ['The app may already have been open: look for its window.'] }
  }

  async picture(windowId: string): Promise<Picture> {
    await this.ready()
    const held = this.window(windowId)
    const secrets = (await this.snapshot(windowId)).elements.filter(isSecretField)
    // A password field whose place is not known cannot be covered, so such a window gets no picture.
    if (secrets.some(e => !e.frame)) throw new IcarusError('no_picture', 'This window has a password field that cannot be covered, so no picture of it is taken.')
    const { data, images } = await this.state(held, { include_screenshot: true, include_accessibility_tree: false })
    const image = images[0]
    if (!image) throw new IcarusError('no_picture', 'No picture came back. On macOS, check that Screen & System Audio Recording is allowed.')
    const bounds = data.window_bounds ?? held.bounds
    const scale = bounds?.width && data.screenshot_width ? data.screenshot_width / bounds.width : 1
    held.shot = { x: bounds?.x ?? 0, y: bounds?.y ?? 0, scale }
    let bytes = image.dataBase64
    if (secrets.length) {
      const pixels = decodePng(Buffer.from(bytes, 'base64'))
      if (!pixels) throw new IcarusError('no_picture', 'This window has a password field and the picture could not be edited to cover it.')
      cover(pixels, secrets.map(e => ({ x: (e.frame!.x - held.shot!.x) * scale - 3, y: (e.frame!.y - held.shot!.y) * scale - 3, w: e.frame!.w * scale + 6, h: e.frame!.h * scale + 6 })))
      bytes = encodePng(pixels).toString('base64')
    }
    return { data: bytes, mimeType: image.mimeType, width: data.screenshot_width, height: data.screenshot_height, ...(scale === 1 ? {} : { scale }) }
  }

  /** The smallest control at a point of the last picture, or the one with the keyboard. */
  async under(windowId: string, point: { x: number; y: number } | 'focus'): Promise<Under | undefined> {
    const held = this.window(windowId)
    // picture() has just looked, and looking again would make the driver forget the picture before the click.
    const controls = (held.elements ?? (await this.snapshot(windowId)).elements).filter(e => e.actionable)
    let found: Element | undefined
    if (point === 'focus') found = controls.find(e => e.states.includes('focused'))
    else {
      if (!held.shot) return undefined
      const x = held.shot.x + point.x / held.shot.scale
      const y = held.shot.y + point.y / held.shot.scale
      const area = (e: Element): number => e.frame!.w * e.frame!.h
      found = controls.filter(e => e.frame && x >= e.frame.x && y >= e.frame.y && x < e.frame.x + e.frame.w && y < e.frame.y + e.frame.h)
        .sort((a, b) => area(a) - area(b))[0]
    }
    return found && { role: found.role, name: found.name }
  }

  async close(): Promise<void> {
    this.held.clear()
  }
}

/** "/Applications/Claude.app/Contents/MacOS/Claude" → "Claude". */
export function appName(executable: string | undefined): string {
  if (!executable) return 'the app that runs this'
  const bundle = /\/([^/]+)\.app\//.exec(executable)
  return bundle ? bundle[1]! : executable.split('/').pop()!
}
