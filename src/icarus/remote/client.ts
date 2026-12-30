/**
 * Another computer as one of the machines. Window ids carry its name, so they
 * never meet the ids of this computer. When the connection breaks during a
 * step, nobody knows whether it happened: that is what is reported, and it is
 * never sent a second time.
 */
import type { Readable, Writable } from 'node:stream'
import { IcarusError } from '../core/errors.js'
import type { Action, Element, Machine, MachineKind, Picture, Snapshot, WindowInfo, Under } from '../core/types.js'
import { onLines, send, type Method, type Response } from './protocol.js'

export interface Connection {
  /** To the other computer. */
  input: Writable
  /** From it: protocol lines only. */
  output: Readable
  /** Resolves when the connection is over, with what is known about why. */
  ended: Promise<string>
  /** Ends it; for a cloud desktop also shuts the desktop down. */
  close(): Promise<void>
}

export interface RemoteOptions {
  name: string
  kind: MachineKind
  description: string
  connect(): Promise<Connection>
  /** Set up well enough to try? Answers without connecting. */
  check?(): Promise<string | null>
  /** Only `open` may start it: a cloud desktop costs money from its first second. */
  startsOnOpen?: boolean
  /** How long a failed connection is remembered before it is tried again. */
  retryAfterMs?: number
  timeouts?: Partial<Record<Method, number>>
}

const TIMEOUTS: Record<Method, number> = {
  hello: 120_000, windows: 20_000, snapshot: 30_000, perform: 90_000, inspect: 15_000,
  open: 90_000, closeWindow: 15_000, news: 10_000, picture: 30_000, under: 15_000, notice: 15_000,
}

interface Waiting { resolve(value: unknown): void; reject(error: IcarusError): void; method: Method }

interface Link {
  connection: Connection
  pending: Map<number, Waiting>
  epoch: number
  over: boolean
}

export class RemoteMachine implements Machine {
  readonly id: string
  readonly kind: MachineKind
  private link: Promise<Link> | undefined
  private live: Link | undefined
  private failure: { error: IcarusError; at: number } | undefined
  private epochs = 0
  private requests = 0
  private readonly tokens = new WeakMap<Snapshot, { token: number; epoch: number }>()

  constructor(private readonly options: RemoteOptions) {
    this.id = options.name
    this.kind = options.kind
  }

  describe(): string {
    return this.options.description
  }

  async problem(): Promise<string | null> {
    const unready = await this.options.check?.() ?? null
    if (unready || this.options.startsOnOpen) return unready
    try {
      await this.connected()
      return null
    } catch (error) {
      return error instanceof Error ? (error as IcarusError).toText() : String(error)
    }
  }

  async notice(): Promise<string | null> {
    return this.live ? await this.call('notice') as string | null : null
  }

  async windows(): Promise<WindowInfo[]> {
    if (this.options.startsOnOpen && !this.link) return []
    const { result, epoch } = await this.ask('windows')
    return (result as WindowInfo[]).map(window => this.outward(window, epoch))
  }

  async snapshot(windowId: string): Promise<Snapshot> {
    const { result, epoch } = await this.ask('snapshot', { window: this.inward(windowId) })
    const { token, snapshot } = result as { token: number; snapshot: Snapshot }
    snapshot.window = this.outward(snapshot.window, epoch)
    this.tokens.set(snapshot, { token, epoch })
    return snapshot
  }

  async perform(windowId: string, action: Action, target: Element | undefined, snapshot: Snapshot): Promise<string[]> {
    return await this.call('perform', { window: this.inward(windowId), action, token: this.token(snapshot), index: target ? snapshot.elements.indexOf(target) : -1 }) as string[]
  }

  async inspect(windowId: string, element: Element, snapshot: Snapshot): Promise<void> {
    const found = await this.call('inspect', { window: this.inward(windowId), token: this.token(snapshot), index: snapshot.elements.indexOf(element) }) as Partial<Element> | null
    if (!found) return
    if (found.secret) { element.secret = true; element.role = found.role ?? element.role; element.value = found.value ?? '' }
    if (found.form) element.form = found.form
  }

  async open(what: { url?: string; app?: string; file?: string }): Promise<{ windowId?: string; notes: string[] }> {
    const { result, epoch } = await this.ask('open', what)
    const opened = result as { windowId?: string; notes: string[] }
    return { ...opened, windowId: opened.windowId ? this.windowId(opened.windowId, epoch) : undefined }
  }

  async closeWindow(windowId: string): Promise<void> {
    await this.call('closeWindow', { window: this.inward(windowId) })
  }

  async news(windowId: string): Promise<string[]> {
    const notes = await this.call('news', { window: this.inward(windowId) }) as string[]
    const prefix = this.windowId('', this.live?.epoch ?? this.epochs)
    return notes.map(note => note.replace(/^(A new tab opened: )/, `$1${prefix}`))
  }

  async picture(windowId: string): Promise<Picture> {
    return await this.call('picture', { window: this.inward(windowId) }) as Picture
  }

  async under(windowId: string, point: { x: number; y: number } | 'focus'): Promise<Under | undefined> {
    return await this.call('under', { window: this.inward(windowId), point }) as Under | null ?? undefined
  }

  async close(): Promise<void> {
    const link = this.link
    this.link = undefined
    this.failure = undefined
    if (link) await link.then(l => { this.drop(l, 'closed here'); return l.connection.close() }).catch(() => {})
  }

  // Window ids: "name.w1", after a reconnection "name.2.w1", so that an id from before never names a new window.

  private windowId(remote: string, epoch: number): string {
    return `${this.id}.${epoch > 1 ? `${epoch}.` : ''}${remote}`
  }

  private outward(window: WindowInfo, epoch: number): WindowInfo {
    return { ...window, id: this.windowId(window.id, epoch) }
  }

  private inward(windowId: string): string {
    const prefix = this.windowId('', this.live?.epoch ?? 0)
    const rest = this.live && windowId.startsWith(prefix) ? windowId.slice(prefix.length) : ''
    if (!rest || rest.includes('.')) throw new IcarusError('gone', `Window ${JSON.stringify(windowId.slice(0, 40))} is gone: ${this.id} is not connected the way it was.`, 'List the windows again with machines.')
    return rest
  }

  private token(snapshot: Snapshot): number {
    const found = this.tokens.get(snapshot)
    if (!found || found.epoch !== this.live?.epoch) throw new IcarusError('changed', `The connection to ${this.id} was renewed since that look. Nothing was done.`, 'Look at the window again.')
    return found.token
  }

  // The connection

  private connected(): Promise<Link> {
    if (this.failure && Date.now() - this.failure.at < (this.options.retryAfterMs ?? 15_000)) return Promise.reject(this.failure.error)
    this.link ??= this.connect().then(link => {
      this.failure = undefined
      return link
    }, (error: unknown) => {
      this.link = undefined
      const known = error instanceof IcarusError ? error : new IcarusError('unreachable', `${this.id} cannot be reached: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}.`)
      this.failure = { error: known, at: Date.now() }
      throw known
    })
    return this.link
  }

  private async connect(): Promise<Link> {
    const connection = await this.options.connect()
    const link: Link = { connection, pending: new Map(), epoch: this.epochs + 1, over: false }
    onLines(connection.output, text => {
      let response: Response
      try { response = JSON.parse(text) as Response } catch { return }
      const waiting = link.pending.get(response?.id)
      if (!waiting) return
      link.pending.delete(response.id)
      if (response.error) waiting.reject(new IcarusError(response.error.code, response.error.message, response.error.fix))
      else waiting.resolve(response.result)
    }, () => this.drop(link, 'it sent more than can be read'))
    // Writing to a far end that has just exited fails before it says why: give the reason a moment to arrive.
    connection.input.on('error', () => setTimeout(() => this.drop(link, 'the connection broke'), 1000).unref())
    void connection.ended.then(why => this.drop(link, why))
    try {
      await this.request(link, 'hello', {})
    } catch (error) {
      await connection.close().catch(() => {})
      throw new IcarusError('unreachable', `${this.id} did not start ICARUS: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.epochs = link.epoch
    this.live = link
    return link
  }

  private drop(link: Link, why: string): void {
    if (link.over) return
    link.over = true
    if (this.live === link) { this.live = undefined; this.link = undefined }
    for (const waiting of link.pending.values()) waiting.reject(this.lost(waiting.method, why))
    link.pending.clear()
  }

  /** A step that was sent may have happened; anything else certainly did nothing that matters. */
  private lost(method: Method, why: string): IcarusError {
    return method === 'perform' || method === 'open' || method === 'closeWindow'
      ? new IcarusError('unknown', `The connection to ${this.id} was lost during the step (${why}).`)
      : new IcarusError('unreachable', `The connection to ${this.id} was lost (${why}).`, 'Try again; it reconnects.')
  }

  private request(link: Link, method: Method, params: Record<string, unknown>): Promise<unknown> {
    if (link.over) return Promise.reject(new IcarusError('unreachable', `The connection to ${this.id} is closed. Nothing was done.`, 'Try again; it reconnects.'))
    return new Promise((resolve, reject) => {
      const id = ++this.requests
      const wait = this.options.timeouts?.[method] ?? TIMEOUTS[method]
      const timer = setTimeout(() => {
        // An answer this late means the connection cannot be relied on any more.
        this.drop(link, `no answer within ${Math.round(wait / 1000)} s`)
        void link.connection.close().catch(() => {})
      }, wait)
      link.pending.set(id, {
        method,
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      send(link.connection.input, { id, method, params })
    })
  }

  private async ask(method: Method, params: object = {}): Promise<{ result: unknown; epoch: number }> {
    const link = await this.connected()
    return { result: await this.request(link, method, params as Record<string, unknown>), epoch: link.epoch }
  }

  private async call(method: Method, params: object = {}): Promise<unknown> {
    return (await this.ask(method, params)).result
  }
}
