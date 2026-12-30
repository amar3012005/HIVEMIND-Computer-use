/**
 * A browser of its own: the installed Chrome, Edge, Chromium or Brave, driven by
 * Playwright with a separate profile, so sign-ins made here are remembered and
 * the person's everyday profile is never opened.
 *
 * A click has to land on the element that was seen or not at all. Playwright
 * refuses to click through an overlay; on top of that a guard inside the page
 * blocks the event if the element was rewritten, and the element's name is read
 * once more after the guard is in place.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BrowserContext, ElementHandle, Page } from 'playwright-core'
import { IcarusError } from '../core/errors.js'
import { textless } from '../core/risk.js'
import { indexOf } from '../core/match.js'
import { ensureDir, homeFile } from '../core/paths.js'
import type { Action, Element, Machine, Picture, Snapshot, WindowInfo, Under } from '../core/types.js'

const ACTION_TIMEOUT = 3000
const NAVIGATION_TIMEOUT = 20_000
const SECRET_FIELDS = 'input[type=password], input[autocomplete=one-time-code], input[autocomplete^=cc-], input[autocomplete$=password]'

interface AriaNode {
  role: string
  name?: string
  ref?: string
  text?: string
  url?: string
  cursor?: string
  checked?: boolean | 'mixed'
  disabled?: boolean
  expanded?: boolean
  selected?: boolean
  pressed?: boolean | 'mixed'
  children?: Array<AriaNode | string>
}

export interface FieldFacts {
  secret: boolean
  value: string
  form?: { action?: string; submit?: string; hasPassword?: boolean }
  submits?: boolean
}

const ACTIONABLE = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'option', 'slider', 'spinbutton', 'treeitem', 'clickable', 'listbox', 'grid', 'tree'])
const FIELDS = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

export function findBrowser(): string | null {
  const given = process.env.ICARUS_BROWSER_PATH
  if (given) return existsSync(given) ? given : null
  const places: string[] = []
  if (process.platform === 'darwin') {
    for (const root of ['/Applications', join(homedir(), 'Applications')]) {
      for (const name of ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser']) places.push(`${root}/${name}.app/Contents/MacOS/${name}`)
    }
  } else if (process.platform === 'win32') {
    for (const root of [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (root) places.push(join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Microsoft/Edge/Application/msedge.exe'))
    }
  } else {
    places.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/snap/bin/chromium')
  }
  return places.find(place => existsSync(place)) ?? null
}

/**
 * Reads what the accessibility tree does not say. Runs in the page. Given a
 * field or a button it describes it; given nothing it answers whether this
 * document has any field that holds a secret, which is one quick question
 * instead of one per field.
 */
function probe(node: Node | null | 'mark' | 'unmark'): FieldFacts | boolean {
  const holdsSecret = (field: HTMLInputElement): boolean => {
    if (!(field.tagName === 'INPUT' || field.tagName === 'TEXTAREA' || field.isContentEditable)) return false
    if ((field.getAttribute('type') ?? '').toLowerCase() === 'password') return true
    if (/one-time-code|password|cc-number|cc-csc|cc-exp/.test((field.getAttribute('autocomplete') ?? '').toLowerCase())) return true
    const named = (field.getAttribute('aria-labelledby') ?? '').split(' ').map(id => (field.getRootNode() as Document).getElementById?.(id)?.textContent ?? '')
    const label = [field.getAttribute('name'), field.id, field.getAttribute('aria-label'), field.getAttribute('placeholder'), field.getAttribute('title'),
      ...[...(field.labels ?? [])].map(l => l.textContent), ...named].join(' ')
    return /passw|passcode|one.?time|(^|[^a-z])otp([^a-z]|$)|verification.?code|cvv|cvc|card.?number|api.?key|secret|token/i.test(label)
  }
  // Tags the secret fields for the moment a picture is taken, so that all of them get covered.
  if (node === 'mark' || node === 'unmark') {
    const walk = (root: Document | ShadowRoot): void => {
      for (const at of root.querySelectorAll<HTMLInputElement>('*')) {
        if (node === 'unmark') at.removeAttribute('data-icarus-secret')
        else if (holdsSecret(at)) at.setAttribute('data-icarus-secret', '')
        if (at.shadowRoot) walk(at.shadowRoot)
      }
    }
    walk(document)
    return true
  }
  if (!node) {
    const within = (root: Document | ShadowRoot): boolean => {
      for (const at of root.querySelectorAll<HTMLInputElement>('*')) {
        if (holdsSecret(at) || (at.shadowRoot && within(at.shadowRoot))) return true
      }
      return false
    }
    return within(document)
  }
  const el = node as HTMLInputElement
  const type = (el.getAttribute('type') ?? '').toLowerCase()
  const secret = holdsSecret(el)
  const form = el.form ?? el.closest?.('form') ?? null
  const submits = !!form && ((el.tagName === 'BUTTON' && (type === '' || type === 'submit')) || (el.tagName === 'INPUT' && (type === 'submit' || type === 'image')))
  let about: FieldFacts['form']
  if (form) {
    const button = submits ? el : form.querySelector<HTMLInputElement>('button[type=submit], input[type=submit], button:not([type])')
    about = {
      action: form.getAttribute('action') ?? '',
      submit: (button?.innerText || button?.value || button?.getAttribute('aria-label') || '').trim(),
      hasPassword: !!form.querySelector('input[type=password]'),
    }
  }
  return { secret, value: secret ? String(el.value ?? el.textContent ?? '') : '', ...(about ? { form: about } : {}), submits }
}

/**
 * Watches one step from inside the page. The events of the step are stopped when
 * the element was rewritten, when what surrounds it changed (rows that swap their
 * labels keep identical buttons), when a click lands on something else because
 * the element moved, and when typing would land in another field. Runs in the page.
 */
function guard(node: Node, options: { pointer: boolean; surroundings: boolean }): void {
  const el = node as HTMLElement
  const editable = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
  const above = (at: HTMLElement): HTMLElement | null => at.parentElement ?? ((at.getRootNode() as ShadowRoot).host as HTMLElement | undefined) ?? null
  /** What the smallest surrounding element says besides this one. */
  const around = (): string => {
    if (!options.surroundings) return ''
    const own = (el.innerText ?? el.textContent ?? '').trim()
    for (let at = above(el); at; at = above(at)) {
      const text = (at.innerText ?? '').trim()
      const fields = [...at.querySelectorAll<HTMLInputElement>('input:not([type=password]), select, textarea')].filter(f => f !== el).map(f => f.value).join('\u0002')
      if (text !== own || fields) return `${text}\u0002${fields}`
    }
    return ''
  }
  const signature = (): string => [
    editable ? '' : el.innerText ?? el.textContent,
    el.getAttribute('aria-label'), el.getAttribute('aria-labelledby'), el.getAttribute('title'), el.getAttribute('href'),
    el.getAttribute('type'), el.tagName === 'INPUT' && /button|submit|reset/.test((el as HTMLInputElement).type) ? (el as HTMLInputElement).value : '',
    el.closest('form')?.getAttribute('action'),
  ].join('\u0001')
  const first = signature()
  const surroundings = around()
  const state = { received: false, blocked: '' }
  const same = (): boolean => el.isConnected && signature() === first && around() === surroundings
  const within = (event: Event): boolean => {
    const target = event.composedPath()[0] as HTMLInputElement
    if (event.composedPath().includes(el)) return true
    // A label and its field are one thing to click.
    return (el as HTMLLabelElement).control === target || [...(target?.labels ?? [])].includes(el as HTMLLabelElement) ||
      [...((el as HTMLInputElement).labels ?? [])].some(label => event.composedPath().includes(label))
  }
  const stop = (event: Event, why: string): void => {
    state.blocked ||= why
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const onPointer = (event: Event): void => {
    if (!event.isTrusted) return
    if (state.blocked) return stop(event, state.blocked)
    if (!within(event)) {
      if (options.pointer) stop(event, 'it moved and something else was in its place')
      return
    }
    // After the click itself the page is free to change what it likes.
    if (!state.received && !same()) return stop(event, 'changed')
    if (event.type === 'click') state.received = true
  }
  const onInput = (event: Event): void => {
    if (!event.isTrusted) return
    if (state.blocked) return stop(event, state.blocked)
    const target = event.composedPath()[0] as HTMLElement
    const field = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable
    if (field && !within(event) && !target.contains(el)) return stop(event, 'focus moved to another field')
    if (!options.pointer && !state.received && !same()) return stop(event, 'changed')
    if (event.type === 'beforeinput') state.received = true
  }
  const pointer = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const input = ['keydown', 'beforeinput']
  for (const type of pointer) window.addEventListener(type, onPointer, true)
  for (const type of input) window.addEventListener(type, onInput, true)
  ;(window as any).__icarusGuard = {
    state,
    same,
    end(): { received: boolean; blocked: string } {
      for (const type of pointer) window.removeEventListener(type, onPointer, true)
      for (const type of input) window.removeEventListener(type, onInput, true)
      return state
    },
  }
}

const endGuard = (): { received: boolean; blocked: string } | null => (window as any).__icarusGuard?.end() ?? null
const stillSame = (): boolean => (window as any).__icarusGuard?.same() ?? false

const playwrightKey = (combination: string): string => {
  const names: Record<string, string> = {
    ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', super: 'Meta', win: 'Meta', alt: 'Alt', option: 'Alt', shift: 'Shift',
    enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', space: 'Space', backspace: 'Backspace', delete: 'Delete',
    home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
    arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  }
  const parts = combination === '+' ? ['+'] : combination.split('+').map(p => p.trim()).filter(Boolean)
  return parts.map(part => names[part.toLowerCase()] ?? (/^f\d{1,2}$/i.test(part) ? part.toUpperCase() : part)).join('+')
}

/** The page's accessibility tree as the shared list of elements. */
/** How much of the view is drawings and video, and how much is any graphic. Runs in the page. */
function graphics(): { drawn: number; any: number } {
  const view = Math.max(1, innerWidth * innerHeight)
  const share = (selector: string): number => {
    let area = 0
    for (const el of document.querySelectorAll(selector)) {
      const box = el.getBoundingClientRect()
      area += Math.max(0, Math.min(box.right, innerWidth) - Math.max(box.left, 0)) * Math.max(0, Math.min(box.bottom, innerHeight) - Math.max(box.top, 0))
    }
    return area / view
  }
  return { drawn: share('canvas, video, embed, object'), any: share('canvas, video, embed, object, img, svg, iframe') }
}

/** The element at a point of the view, or the one with the keyboard. Runs in the page. */
function at(point: { x: number; y: number } | null): globalThis.Element | null {
  let root: Document | ShadowRoot = document
  let found: globalThis.Element | null = null
  for (;;) {
    const next: globalThis.Element | null = point ? root.elementFromPoint(point.x, point.y) : root.activeElement
    if (!next || next === found) return found
    found = next
    if (!found.shadowRoot) return found
    root = found.shadowRoot
  }
}

/** What the thing at that place is and says, without ever reading a value that was typed. Runs in the page. */
function about(node: Node): Under | null {
  const start = node as HTMLElement
  const el = start.closest<HTMLElement>('button, a[href], input, select, textarea, summary, label, [role=button], [role=link], [role=menuitem], [onclick]') ?? start
  if (['HTML', 'BODY', 'CANVAS', 'VIDEO'].includes(el.tagName)) return null
  const input = el as HTMLInputElement
  const type = (el.getAttribute('type') ?? '').toLowerCase()
  const presses = el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && /^(?:button|submit|reset|image)$/.test(type))
  const writes = !presses && (el.tagName === 'TEXTAREA' || el.isContentEditable || (el.tagName === 'INPUT' && !/^(?:checkbox|radio|range|color|file)$/.test(type)))
  const role = presses ? 'button' : el.tagName === 'A' ? 'link' : type === 'password' ? 'password' : writes ? 'textbox' : el.tagName === 'SELECT' ? 'combobox' : el.getAttribute('role') ?? 'generic'
  const said = writes
    ? [...(input.labels ?? [])].map(l => l.textContent).join(' ') || el.getAttribute('placeholder') || el.getAttribute('name')
    : (el.innerText ?? '').trim().slice(0, 80) || (presses ? input.value : '')
  const name = (el.getAttribute('aria-label') || said || el.getAttribute('title') || el.getAttribute('alt') || '').trim().slice(0, 120)
  const form = input.form ?? el.closest('form')
  let sends: Under['form']
  if (form) {
    const submits = el.tagName === 'BUTTON' ? type === '' || type === 'submit' : type === 'submit' || type === 'image'
    const button = submits ? input : form.querySelector<HTMLInputElement>('button[type=submit], input[type=submit], button:not([type])')
    const submit = submits ? name : (button?.innerText || button?.value || '').trim()
    sends = { action: form.getAttribute('action') ?? '', hasPassword: !!form.querySelector('input[type=password]'), ...(submits || writes ? { submit } : {}) }
  }
  return { role, name, ...(el.tagName === 'A' ? { href: (el as HTMLAnchorElement).href } : {}), ...(sends ? { form: sends } : {}) }
}

function parse(tree: AriaNode[], raw?: Map<string, { role: string; name: string }>): Element[] {
  const elements: Element[] = []

  const visit = (node: AriaNode | string, parent: number): void => {
    if (typeof node === 'string') {
      const text = node.trim()
      if (text && elements[parent]?.name !== text) elements.push({ handle: '', role: 'text', name: text, states: [], actionable: false, parent })
      return
    }
    let role = node.role
    let name = node.name ?? ''
    let value: string | undefined
    let children = node.children ?? []
    const text = node.text?.trim()
    if (role === 'generic' && node.cursor === 'pointer' && !hasActionable(node)) role = 'clickable'
    if (FIELDS.has(role)) {
      if (role === 'combobox') {
        const chosen = children.filter((c): c is AriaNode => typeof c !== 'string' && c.role === 'option' && !!c.selected).map(c => c.name ?? '')
        value = chosen.length ? chosen.join(', ') : text ?? ''
        if (children.some(c => typeof c !== 'string' && c.role === 'option' && !c.ref)) children = []
      } else value = text ?? children.filter((c): c is string => typeof c === 'string').join(' ')
      children = children.filter(c => typeof c !== 'string')
    } else if (text) {
      if (!name && (ACTIONABLE.has(role) || ['heading', 'cell', 'listitem', 'status', 'alert'].includes(role))) name = text
      else if (text !== name) children = [text, ...children]
    }
    if (role === 'clickable' && !name) {
      name = plain(node).slice(0, 120)
      if (name) children = []
    }
    if (!name && (role === 'generic' || role === 'group' || role === 'paragraph' || role === 'rowgroup' || role === 'none') ) {
      for (const child of children) visit(child, parent)
      return
    }
    const states: string[] = []
    if (node.disabled) states.push('disabled')
    if (node.checked) states.push(node.checked === 'mixed' ? 'partly checked' : 'checked')
    if (node.pressed) states.push('pressed')
    if (node.selected) states.push('selected')
    if (node.expanded) states.push('expanded')
    const element: Element = {
      handle: node.ref ?? '',
      role: role === 'img' ? 'image' : role,
      name,
      states,
      actionable: !!node.ref && ACTIONABLE.has(role),
      parent,
      ...(value !== undefined ? { value } : {}),
      ...(node.url ? { href: node.url } : {}),
    }
    if (node.ref) raw?.set(node.ref, { role: node.role, name: node.name ?? node.text ?? '' })
    const at = elements.push(element) - 1
    for (const child of children) visit(child, at)
  }
  for (const node of tree) visit(node, -1)

  return elements
}

interface PageState {
  id: string
  page: Page
  raw: Map<string, { role: string; name: string }>
}

export class BrowserMachine implements Machine {
  readonly id = 'browser'
  readonly kind = 'browser' as const
  private context: Promise<BrowserContext> | undefined
  private readonly pages = new Map<string, PageState>()
  private readonly byPage = new Map<Page, PageState>()
  private count = 0
  private opened: string[] = []
  private downloads: Array<Promise<void>> = []
  private dialogAnswer: 'accept' | 'dismiss' = 'dismiss'
  private events: string[] = []
  /** The element examined last, still held, for the step that follows. */
  private ready: { element: Element; node: ElementHandle<Node> } | undefined

  describe(): string {
    return 'a browser of its own (separate profile, remembers its own sign-ins)'
  }

  async problem(): Promise<string | null> {
    if (findBrowser()) return null
    return process.env.ICARUS_BROWSER_PATH
      ? `ICARUS_BROWSER_PATH points to ${process.env.ICARUS_BROWSER_PATH}, which does not exist.`
      : 'No browser found. Install Google Chrome, Microsoft Edge or Chromium, or set ICARUS_BROWSER_PATH to one.'
  }

  private start(): Promise<BrowserContext> {
    this.context ??= this.launch().catch(error => {
      this.context = undefined
      throw error
    })
    return this.context
  }

  private async launch(): Promise<BrowserContext> {
    const executablePath = findBrowser()
    if (!executablePath) throw new IcarusError('not_ready', (await this.problem())!)
    const { chromium } = await import('playwright-core')
    const headless = process.env.ICARUS_HEADLESS === '1' || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
    let sandbox = true
    let last: unknown
    // A second agent on the same computer gets its own profile: one profile cannot be open twice.
    for (const name of ['browser-profile', 'browser-profile-2', 'browser-profile-3', 'browser-profile-4']) {
      for (;;) {
        try {
          const context = await chromium.launchPersistentContext(ensureDir(homeFile(name)), {
            executablePath, headless, chromiumSandbox: sandbox, acceptDownloads: true, viewport: headless ? { width: 1280, height: 800 } : null,
          })
          if (name !== 'browser-profile') this.events.push('The browser’s usual profile is in use by another agent, so this one is separate and has no sign-ins.')
          if (!sandbox) this.events.push('The browser runs without its own sandbox on this computer.')
          this.wire(context)
          return context
        } catch (error) {
          last = error
          const message = error instanceof Error ? error.message : String(error)
          if (sandbox && /sandbox|zygote|namespace/i.test(message)) { sandbox = false; continue }
          if (!/ProcessSingleton|already in use|SingletonLock|profile/i.test(message)) throw new IcarusError('not_ready', `The browser did not start: ${message.split('\n')[0]}`)
          break
        }
      }
    }
    throw new IcarusError('not_ready', `The browser did not start: ${last instanceof Error ? last.message.split('\n')[0] : String(last)}`)
  }

  private wire(context: BrowserContext): void {
    context.setDefaultTimeout(ACTION_TIMEOUT)
    context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT)
    for (const page of context.pages()) this.register(page)
    context.on('page', page => {
      const state = this.register(page)
      this.opened.push(state.id)
    })
    context.on('close', () => {
      this.context = undefined
      this.pages.clear()
      this.byPage.clear()
    })
  }

  private register(page: Page): PageState {
    let state = this.byPage.get(page)
    if (state) return state
    state = { id: `b${++this.count}`, page, raw: new Map() }
    this.pages.set(state.id, state)
    this.byPage.set(page, state)
    page.on('close', () => {
      this.pages.delete(state.id)
      this.byPage.delete(page)
    })
    page.on('dialog', dialog => {
      const answer = this.dialogAnswer
      this.events.push(`The page asked (${dialog.type()}) ${JSON.stringify(dialog.message().slice(0, 200))}: ${answer === 'accept' ? 'accepted' : 'dismissed'}${answer === 'dismiss' && dialog.type() !== 'alert' ? '. To accept it, repeat the step with dialog: "accept"' : ''}.`)
      void (answer === 'accept' ? dialog.accept() : dialog.dismiss()).catch(() => {})
    })
    page.on('download', download => {
      this.downloads.push((async () => {
        const folder = ensureDir(homeFile('downloads'))
        const suggested = basename(download.suggestedFilename()) || 'download'
        const extension = extname(suggested)
        let target = join(folder, suggested)
        for (let i = 2; existsSync(target); i += 1) target = join(folder, `${suggested.slice(0, suggested.length - extension.length)}-${i}${extension}`)
        try {
          await download.saveAs(target)
          this.events.push(`A file was downloaded to ${target}`)
        } catch (error) {
          this.events.push(`A download failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
        }
      })())
    })
    return state
  }

  private state(windowId: string): PageState {
    const state = this.pages.get(windowId)
    if (!state || state.page.isClosed()) throw new IcarusError('gone', `Window ${windowId} is gone.`, 'List the windows again with machines.')
    return state
  }

  /** Whether any part of the page holds a secret. A part that cannot say counts as one that does. */
  private async holdsSecrets(page: Page): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<boolean>(done => { timer = setTimeout(done, 1000, true) })
    const asked = Promise.all(page.frames().map(frame => frame.evaluate(probe, null).then(Boolean, () => !frame.isDetached())))
    try {
      return await Promise.race([asked.then(answers => answers.includes(true)), late])
    } finally {
      clearTimeout(timer)
    }
  }

  private async info(state: PageState): Promise<WindowInfo> {
    const title = await Promise.race([state.page.title().catch(() => ''), sleep(1000).then(() => '')])
    return { id: state.id, app: 'browser', title, url: state.page.url() }
  }

  async windows(): Promise<WindowInfo[]> {
    if (!this.context) return []
    await this.context
    const states = [...this.pages.values()].filter(s => !s.page.isClosed() && s.page.url() !== 'about:blank')
    return Promise.all(states.map(state => this.info(state)))
  }

  private async tree(state: PageState): Promise<AriaNode[]> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const tree = await state.page.ariaSnapshotJSON({ mode: 'ai', timeout: 8000 }) as AriaNode | AriaNode[]
        return Array.isArray(tree) ? tree : [tree]
      } catch (error) {
        if (state.page.isClosed()) throw new IcarusError('gone', `Window ${state.id} is gone.`, 'List the windows again with machines.')
        if (attempt >= 2) throw new IcarusError('unreadable', `The page could not be read: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
        await state.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {})
        await sleep(100)
      }
    }
  }

  async snapshot(windowId: string): Promise<Snapshot> {
    const state = this.state(windowId)
    // Asked before and after reading: a field that turns into a password field in between still counts.
    const before = await this.holdsSecrets(state.page)
    const tree = await this.tree(state)
    state.raw = new Map()
    const elements = parse(tree, state.raw)

    // Only a page with a secret on it needs each field examined, which costs about a millisecond a field.
    // What a form sends is read when a step is about to be taken, in inspect.
    const secretive = await this.holdsSecrets(state.page) || before
    const secrets: string[] = []
    await Promise.all(elements.filter(e => secretive && e.handle && FIELDS.has(e.role)).map(async element => {
      const found = await this.facts(state, element)
      if (found?.form) element.form = found.form
      // A field that could not be examined is treated as secret.
      if (!found || found.secret) {
        element.secret = true
        element.role = 'password'
        const value = found?.value || element.value || ''
        if (value) secrets.push(value)
        element.value = value ? '•' : ''
      }
    }))
    for (const secret of secrets.filter(s => s.length >= 4)) {
      for (const element of elements) {
        if (element.name.includes(secret)) element.name = element.name.replaceAll(secret, '•')
        if (element.value?.includes(secret)) element.value = element.value.replaceAll(secret, '•')
      }
    }

    const [info, shown] = await Promise.all([
      this.info(state),
      Promise.race([state.page.evaluate(graphics).catch(() => null), sleep(1000, null, { ref: false })]),
    ])
    const snapshot: Snapshot = { window: info, elements, notes: this.events.splice(0), identity: 'stable' }
    if (shown) snapshot.visual = shown.drawn >= 0.3 || (textless(snapshot) && (shown.any >= 0.1 || !elements.some(e => e.name || e.value)))
    return snapshot
  }

  async inspect(windowId: string, element: Element): Promise<void> {
    const state = this.state(windowId)
    if (!element.handle || element.form) return
    // The element is taken hold of here and kept for the step itself, so that it is looked up once.
    await this.ready?.node.dispose().catch(() => {})
    this.ready = undefined
    const node = await state.page.locator(`aria-ref=${element.handle}`).elementHandle({ timeout: ACTION_TIMEOUT }).catch(() => null) as ElementHandle<Node> | null
    if (node) this.ready = { element, node }
    const found = node ? await node.evaluate(probe).then(f => f as unknown as FieldFacts | null, () => null) : null
    if (!found) throw new IcarusError('changed', `The ${element.role} ${JSON.stringify(element.name.slice(0, 60))} could not be examined. Nothing was done.`, 'Look at the window again.')
    // A field that has turned secret since it was looked at is judged as one.
    if (found.secret) { element.secret = true; element.role = 'password'; element.value = element.value ? '•' : '' }
    if (found.form) element.form = { ...found.form, ...(found.submits ? { submit: element.name } : {}) }
  }

  private async facts(state: PageState, element: Element): Promise<FieldFacts | null> {
    const found = await state.page.locator(`aria-ref=${element.handle}`).evaluate(probe, undefined, { timeout: 1000 }).catch(() => null)
    return found as FieldFacts | null
  }

  private async hold(state: PageState, element: Element): Promise<ElementHandle<Node>> {
    const ready = this.ready
    if (ready?.element === element) {
      this.ready = undefined
      return ready.node
    }
    const handle = await state.page.locator(`aria-ref=${element.handle}`).elementHandle({ timeout: ACTION_TIMEOUT }).catch(() => null)
    if (!handle) throw new IcarusError('gone', `The ${element.role} ${JSON.stringify(element.name.slice(0, 60))} is no longer there.`, 'Look at the window again.')
    return handle as ElementHandle<Node>
  }

  /** Guard the element, make sure it is still what was seen, then run the step on it. */
  private async guarded(state: PageState, element: Element, snapshot: Snapshot, pointer: boolean, run: (handle: ElementHandle<Node>) => Promise<void>): Promise<void> {
    const before = indexOf(snapshot)
    const at = snapshot.elements.indexOf(element)
    const unique = before.indicesWithKey(before.key(at)).length === 1
    const handle = await this.hold(state, element)
    try {
      // An element that can be told apart by its name alone does not depend on what stands around it.
      // Nothing has been sent yet, so a page that went away here means the step did not happen.
      await handle.evaluate(guard, { pointer, surroundings: !unique }).catch(() => {
        throw new IcarusError('changed', `The ${element.role} ${JSON.stringify(element.name.slice(0, 60))} changed just now. Nothing was done.`, 'Look at the window again.')
      })
      const elements = parse(await this.tree(state))
      // Secrets are not read again: their place holds what the first look showed.
      const shown = new Map(snapshot.elements.filter(e => e.secret).map(e => [e.handle, e]))
      for (const e of elements) {
        const known = shown.get(e.handle)
        if (known) Object.assign(e, { role: known.role, secret: true, value: known.value })
      }
      const fresh: Snapshot = { ...snapshot, elements }
      const after = indexOf(fresh)
      const now = elements.findIndex(e => e.handle === element.handle)
      const same = now >= 0 && after.key(now) === before.key(at) && after.path(now) === before.path(at) &&
        (unique && after.indicesWithKey(after.key(now)).length === 1 || after.context(now) === before.context(at)) &&
        await handle.evaluate(stillSame).catch(() => false)
      if (!same) {
        await handle.evaluate(endGuard).catch(() => null)
        throw new IcarusError('changed', `The ${element.role} ${JSON.stringify(element.name.slice(0, 60))} changed just now. Nothing was done.`, 'Look at the window again.')
      }
      let failure: unknown
      try {
        await run(handle)
      } catch (error) {
        failure = error
      }
      const result = await handle.evaluate(endGuard).catch(() => null)
      if (result?.blocked) throw new IcarusError('changed', `The step was blocked: ${result.blocked === 'changed' ? 'the element or what stands around it changed under it' : result.blocked}.`, 'Look at the window again.')
      if (failure !== undefined) {
        if (failure instanceof IcarusError) throw failure
        const message = failure instanceof Error ? failure.message : String(failure)
        const first = message.split('\n')[0]!
        // Nothing arrived at the element and it is still here to say so: the step was not sent.
        if (result && !result.received) {
          const why = /intercepts pointer events/.test(message) ? 'something else covers it'
            : /not visible/.test(message) ? 'it is not visible'
              : /not enabled|disabled/.test(message) ? 'it is disabled' : /not stable/.test(message) ? 'it keeps moving' : first
          throw new IcarusError('not_clickable', `The ${element.role} ${JSON.stringify(element.name.slice(0, 60))} could not be used: ${why}.`, 'Look at the window again.')
        }
        throw new IcarusError('unknown', first)
      }
    } finally {
      await handle.dispose().catch(() => {})
    }
  }

  async perform(windowId: string, action: Action, target: Element | undefined, snapshot: Snapshot): Promise<string[]> {
    const state = this.state(windowId)
    const { page } = state
    this.dialogAnswer = action.dialog ?? 'dismiss'
    try {
      await this.run(state, action, target, snapshot)
      // Give a download or a new tab the moment it needs to begin.
      await sleep(10)
      if (this.downloads.length) {
        await Promise.race([Promise.allSettled(this.downloads.splice(0)), sleep(15_000)])
      }
      if (!page.isClosed()) await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {})
      return this.events.splice(0)
    } finally {
      this.dialogAnswer = 'dismiss'
    }
  }

  private async run(state: PageState, action: Action, target: Element | undefined, snapshot: Snapshot): Promise<void> {
    const { page } = state
    switch (action.do) {
      case 'click':
        if (!target) {
          await page.mouse.click(action.x!, action.y!, { clickCount: action.double ? 2 : 1 })
          return
        }
        await this.guarded(state, target, snapshot, true, handle => action.double ? handle.dblclick({ timeout: ACTION_TIMEOUT }) : handle.click({ timeout: ACTION_TIMEOUT }))
        return
      case 'check':
      case 'uncheck':
        await this.guarded(state, target!, snapshot, true, handle => handle.setChecked(action.do === 'check', { timeout: ACTION_TIMEOUT }))
        return
      case 'type':
        await this.guarded(state, target!, snapshot, false, async handle => {
          const focused = await handle.evaluate(node => {
            const el = node as HTMLInputElement
            el.focus()
            if (typeof el.selectionStart === 'number') {
              if (el.selectionStart === 0 && el.selectionEnd === 0) el.setSelectionRange(el.value.length, el.value.length)
            } else if (el.isContentEditable) {
              const selection = getSelection()!
              if (!el.contains(selection.anchorNode)) { selection.selectAllChildren(el); selection.collapseToEnd() }
            }
            return (el.getRootNode() as Document).activeElement === el
          })
          if (!focused) throw new IcarusError('not_clickable', 'That field does not take the keyboard.', 'Click it first, then type.')
          const text = action.text ?? ''
          if (text.length <= 200) await page.keyboard.type(text)
          else await page.keyboard.insertText(text)
          if (action.submit) await page.keyboard.press('Enter')
        })
        return
      case 'set':
        await this.guarded(state, target!, snapshot, false, async handle => {
          await handle.fill(action.value!, { timeout: ACTION_TIMEOUT })
          if (action.submit) await handle.press('Enter', { timeout: ACTION_TIMEOUT })
        })
        return
      case 'select':
        await this.guarded(state, target!, snapshot, false, async handle => {
          const isList = await handle.evaluate(node => (node as Element_).tagName === 'SELECT')
          if (!isList) throw new IcarusError('unsupported', 'This is not a plain drop-down list.', 'Click it, then click the choice.')
          const choice = await handle.evaluate((node, wanted) => {
            const options = [...(node as HTMLSelectElement).options]
            const found = options.find(o => o.label.trim() === wanted) ?? options.find(o => o.value === wanted)
            return found ? found.index : options.map(o => o.label.trim()).slice(0, 20)
          }, action.value!)
          if (typeof choice !== 'number') throw new IcarusError('no_choice', `There is no choice ${JSON.stringify(action.value)}. There is: ${choice.join(', ')}.`)
          await handle.selectOption({ index: choice }, { timeout: ACTION_TIMEOUT })
        })
        return
      case 'press': {
        const key = playwrightKey(action.key!)
        try {
          if (target) await this.guarded(state, target, snapshot, false, handle => handle.press(key, { timeout: ACTION_TIMEOUT }))
          else await page.keyboard.press(key)
        } catch (error) {
          if (error instanceof Error && /Unknown key/.test(error.message)) throw new IcarusError('invalid_key', `${JSON.stringify(action.key)} is not a key the browser knows.`)
          throw error
        }
        return
      }
      case 'scroll': {
        const amount = action.amount ?? 3
        const direction = action.direction ?? 'down'
        const sign = direction === 'up' || direction === 'left' ? -1 : 1
        const horizontal = direction === 'left' || direction === 'right'
        const by = { x: horizontal ? sign * amount * 250 : 0, y: horizontal ? 0 : sign * amount * 250 }
        const move = (node: Node | null, delta: { x: number; y: number }): void => {
          let el = node as HTMLElement | null
          while (el && !(el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) && !(el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX))) el = el.parentElement
          if (el && el !== document.body && el !== document.documentElement) el.scrollBy(delta.x, delta.y)
          else window.scrollBy(delta.x, delta.y)
        }
        if (target) {
          const handle = await this.hold(state, target)
          await handle.evaluate(move, by)
          await handle.dispose()
        } else await page.evaluate(([delta]) => window.scrollBy(delta!.x, delta!.y), [by])
        return
      }
      case 'navigate':
        await this.go(page, action.url!)
        return
      case 'back':
        await page.goBack({ waitUntil: 'domcontentloaded' })
        return
      case 'upload': {
        const file = resolve(action.path!)
        if (!existsSync(file)) throw new IcarusError('no_file', `There is no file at ${file}.`)
        await this.guarded(state, target!, snapshot, false, async handle => {
          const direct = await handle.evaluate(node => (node as HTMLInputElement).tagName === 'INPUT' && (node as HTMLInputElement).type === 'file')
          if (direct) {
            await handle.setInputFiles(file, { timeout: ACTION_TIMEOUT })
            return
          }
          const chooser = page.waitForEvent('filechooser', { timeout: ACTION_TIMEOUT })
          chooser.catch(() => {})
          await handle.click({ timeout: ACTION_TIMEOUT })
          await (await chooser).setFiles(file)
        })
        return
      }
    }
  }

  private async go(page: Page, url: string): Promise<void> {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded' })
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0]! : String(error)
      // A file that downloads instead of showing is not a failed visit.
      if (/Download is starting/.test(message)) return
      throw new IcarusError('navigation_failed', `The page did not open: ${message.replace(/^page\.goto: /, '')}`)
    }
  }

  async news(): Promise<string[]> {
    const out: string[] = []
    for (const id of this.opened.splice(0)) {
      const state = this.pages.get(id)
      if (!state) continue
      await state.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {})
      const info = await this.info(state)
      out.push(`A new tab opened: ${id} ${JSON.stringify(info.title.slice(0, 60))}.`)
    }
    return out
  }

  async open(what: { url?: string; app?: string; file?: string }): Promise<{ windowId?: string; notes: string[] }> {
    if (what.app) throw new IcarusError('unsupported', 'Apps open on the local machine; the browser opens addresses.')
    const context = await this.start()
    const url = what.url ?? (await import('node:url')).pathToFileURL(resolve(what.file!)).href
    const blank = [...this.pages.values()].find(s => !s.page.isClosed() && s.page.url() === 'about:blank')
    const page = blank?.page ?? await context.newPage()
    const state = this.register(page)
    this.opened = this.opened.filter(id => id !== state.id)
    try {
      await this.go(page, url)
    } catch (error) {
      if (!blank) await page.close().catch(() => {})
      throw error
    }
    await sleep(30)
    if (this.downloads.length) await Promise.race([Promise.allSettled(this.downloads.splice(0)), sleep(15_000)])
    return { windowId: page.url() === 'about:blank' ? undefined : state.id, notes: this.events.splice(0) }
  }

  async closeWindow(windowId: string): Promise<void> {
    await this.state(windowId).page.close()
  }

  async picture(windowId: string): Promise<Picture> {
    const { page } = this.state(windowId)
    const frames = page.frames()
    const inAll = (what: 'mark' | 'unmark'): Promise<boolean> => Promise.race([
      Promise.all(frames.map(frame => frame.evaluate(probe, what).then(Boolean, () => frame.isDetached()))).then(done => done.every(Boolean)),
      sleep(2000, false, { ref: false }),
    ])
    try {
      if (!await inAll('mark')) throw new IcarusError('no_picture', 'A part of this page did not say where its password fields are, so no picture of it is taken.')
      const mask = frames.map(frame => frame.locator(`${SECRET_FIELDS}, [data-icarus-secret]`))
      const image = await page.screenshot({ type: 'png', scale: 'css', mask, maskColor: '#000000', timeout: 8000 })
      return { data: image.toString('base64'), mimeType: 'image/png', width: image.readUInt32BE(16), height: image.readUInt32BE(20) }
    } finally {
      await inAll('unmark').catch(() => {})
    }
  }

  async under(windowId: string, point: { x: number; y: number } | 'focus'): Promise<Under | undefined> {
    let frame = this.state(windowId).page.mainFrame()
    let inside = point === 'focus' ? null : point
    // Frames are followed to what they hold, whichever site it comes from.
    for (let depth = 0; depth < 6; depth += 1) {
      const element = (await frame.evaluateHandle(at, inside)).asElement()
      if (!element) return undefined
      const inner = await element.contentFrame()
      if (!inner) return await element.evaluate(about) ?? undefined
      if (point !== 'focus') {
        const box = await element.boundingBox()
        if (!box) break
        inside = { x: point.x - box.x, y: point.y - box.y }
      }
      frame = inner
    }
    throw new IcarusError('unreadable', 'What is at that place could not be read.')
  }

  async close(): Promise<void> {
    const context = this.context
    this.context = undefined
    if (context) await context.then(c => c.close()).catch(() => {})
  }
}

type Element_ = globalThis.Element

function hasActionable(node: AriaNode): boolean {
  return (node.children ?? []).some(c => typeof c !== 'string' && (ACTIONABLE.has(c.role) || c.cursor === 'pointer' && c.role !== 'generic' || hasActionable(c)))
}

function plain(node: AriaNode): string {
  const parts = [node.text ?? '']
  for (const child of node.children ?? []) parts.push(typeof child === 'string' ? child : child.name ?? plain(child))
  return parts.filter(Boolean).join(' ').trim()
}

function findNode(nodes: Array<AriaNode | string>, ref: string): AriaNode | undefined {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (node.ref === ref) return node
    const found = findNode(node.children ?? [], ref)
    if (found) return found
  }
  return undefined
}
