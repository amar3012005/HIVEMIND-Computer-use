/**
 * One agent's connection to the computers. Every step goes the same way:
 * the observation it names is current, the exact element is found again, the
 * risk is judged from what is really there, a person is asked when needed, the
 * intent is written down, the step runs, the outcome is written down, and the
 * window is read again. Anything unexpected stops the series.
 */
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { POINT_TASK, requestApproval, type AskUser } from './approvals.js'
import { errorText, IcarusError } from './errors.js'
import { describe, findAgain, indexOf, RefBook } from './match.js'
import { readRules, scopeName, scopeOf, verdict } from './policy.js'
import { stillShows } from './pictures.js'
import { fence, renderChanges, renderFull, windowHeading, type Observation } from './render.js'
import { judge, textless, type Judgement } from './risk.js'
import { maskSecrets } from './secrets.js'
import type { ActionRow, Store, TaskRow } from './store.js'
import { clip, quote, safeUrl } from './text.js'
import { ACTION_KINDS, type Action, type Element, type Machine, type Picture, type Snapshot, type Under, type WindowInfo } from './types.js'

export const CONSOLE_MARK = 'ICARUS · console'
/** Where the operating system asks for passwords and permissions: never seen, never touched. */
const SYSTEM_PROMPTS = /^(?:securityagent|universalaccessauthwarn|usernotificationcenter|tccd|coreautha|loginwindow|polkit.*|gcr-prompter|pinentry.*)$/i
const SETTLE_MS = 30
const SETTLE_MORE_MS = 100
const MAX_ACTIONS = 20
const OPENS: ReadonlySet<string> = new Set(['click', 'press', 'check', 'uncheck', 'select'])
const KEPT_OBSERVATIONS = 60
const KEPT_PICTURES = 8

export interface Reply {
  text: string
  isError?: boolean
  picture?: Picture
}

export interface CallContext {
  signal?: AbortSignal
  elicit?: AskUser['elicit']
}

export interface Condition {
  machine?: string
  window?: string
  text?: string
  gone?: string
  title?: string
}

export interface TaskInput {
  action: 'begin' | 'finish' | 'state' | 'settle'
  goal?: string
  done_when?: Condition[]
  limits?: { steps?: number; minutes?: number }
  proof?: { observation: string; text: string }
  receipt?: number
  outcome?: 'done' | 'not_done'
}

interface Seen extends Observation {
  windowId: string
  seq: number
  /** The picture the agent got with this observation: what its points refer to. */
  picture?: Picture
}

/** The picture a click by point was chosen from, and whether our own steps have run since. */
interface Shot {
  picture: Picture
  loose: boolean
}

interface Tracked {
  snapshot: Snapshot
  at: number
}

type Step =
  | { ok: true; what: string; notes: string[]; after: Snapshot | null; opened?: boolean }
  | { ok: false; reason: string; after?: Snapshot | null }

type Prepared =
  | { kind: 'done'; step: Step }
  | { kind: 'scope'; window: WindowInfo }
  | { kind: 'approve'; fingerprint: string; summary: string; key: string; points?: string }

class Mutex {
  private tail: Promise<unknown> = Promise.resolve()
  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work)
    this.tail = result.catch(() => {})
    return result
  }
}

const hash = (...parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

export class Session {
  private readonly machinesById: Map<string, Machine>
  private readonly store: Store
  private readonly notify: AskUser['notify']
  private readonly owners = new Map<string, Machine>()
  private readonly books = new Map<string, RefBook>()
  private readonly observations = new Map<string, Seen>()
  private readonly locks = new Map<string, Mutex>()
  private readonly trueAtStart = new Map<number, boolean[]>()
  private seq = 0
  private lastActionSeq = 0
  private count = 0

  constructor(options: { machines: Machine[]; store: Store; notify: AskUser['notify'] }) {
    this.machinesById = new Map(options.machines.map(machine => [machine.id, machine]))
    this.store = options.store
    this.notify = options.notify
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.machinesById.values()].map(machine => machine.close()))
    this.store.close()
  }

  // Shared pieces

  private lock(machine: Machine): Mutex {
    let lock = this.locks.get(machine.id)
    if (!lock) this.locks.set(machine.id, (lock = new Mutex()))
    return lock
  }

  private machine(id: string): Machine {
    const machine = this.machinesById.get(id)
    if (!machine) throw new IcarusError('no_machine', `There is no machine ${quote(id, 40)}.`, `There is: ${[...this.machinesById.keys()].join(', ')}.`)
    return machine
  }

  private async windowsOf(machine: Machine): Promise<WindowInfo[]> {
    const windows = (await machine.windows()).filter(w => !SYSTEM_PROMPTS.test(w.app) && !w.title.includes(CONSOLE_MARK))
    for (const window of windows) this.owners.set(window.id, machine)
    return windows
  }

  private async allWindows(machineId?: string): Promise<Array<{ machine: Machine; window: WindowInfo }>> {
    const machines = machineId ? [this.machine(machineId)] : [...this.machinesById.values()]
    const out: Array<{ machine: Machine; window: WindowInfo }> = []
    const lists = await Promise.all(machines.map(async machine => {
      if (!machineId && await machine.problem()) return []
      try {
        return (await this.windowsOf(machine)).map(window => ({ machine, window }))
      } catch (error) {
        // Another computer that stopped answering does not hide the windows of the rest.
        if (!machineId && machines.length > 1) return []
        throw error
      }
    }))
    out.push(...lists.flat())
    return out
  }

  private async findWindow(windowId: string, machineId?: string): Promise<{ machine: Machine; window: WindowInfo }> {
    const known = machineId ? this.machine(machineId) : this.owners.get(windowId)
    const list = known ? (await this.windowsOf(known)).map(window => ({ machine: known, window })) : await this.allWindows()
    const found = list.find(entry => entry.window.id === windowId)
    if (!found) {
      // A computer that may not be read lists no windows, which is not the same as the window being closed.
      const problems = known ? [] : (await Promise.all([...this.machinesById.values()].map(machine => machine.problem()))).filter(Boolean)
      if (problems.length) throw new IcarusError('gone', `Window ${quote(windowId, 20)} was not found, and not every computer can be read. ${problems.join(' ')}`)
      throw new IcarusError('gone', `Window ${quote(windowId, 20)} is gone.`, 'List the windows again with machines.')
    }
    return found
  }

  private async look(machine: Machine, windowId: string): Promise<Snapshot> {
    const snapshot = await machine.snapshot(windowId)
    const console_ = snapshot.window.title.includes(CONSOLE_MARK) || snapshot.elements.some(e =>
      (e.role === 'heading' || e.role === 'window' || e.role === 'document') && e.name.includes(CONSOLE_MARK))
    if (console_ || SYSTEM_PROMPTS.test(snapshot.window.app)) {
      throw new IcarusError('off_limits', 'That window is off limits: it is where a person approves steps or gives permissions.')
    }
    return maskSecrets(snapshot)
  }

  private remember(machine: Machine, windowId: string, snapshot: Snapshot): Seen {
    const key = `${machine.id}/${windowId}`
    let book = this.books.get(key)
    if (!book) this.books.set(key, (book = new RefBook()))
    const seen: Seen = { id: `o${++this.count}`, machine: machine.id, windowId, snapshot, refs: book.assign(snapshot), seq: ++this.seq }
    this.observations.set(seen.id, seen)
    while (this.observations.size > KEPT_OBSERVATIONS) this.observations.delete(this.observations.keys().next().value!)
    return seen
  }

  /** Takes a picture and keeps it with the observation, so that a point in it means something later. */
  private async attach(machine: Machine, seen: Seen): Promise<{ note: string; picture?: Picture }> {
    if (!machine.picture) return { note: 'This machine cannot take pictures.' }
    try {
      const picture = await this.lock(machine).run(() => machine.picture!(seen.windowId))
      seen.picture = picture
      const older = [...this.observations.values()].filter(o => o.picture).slice(0, -KEPT_PICTURES)
      for (const old of older) delete old.picture
      return { note: `Picture: ${picture.width}×${picture.height}. To click a point in it, act on ${seen.id} with x and y.`, picture }
    } catch (error) {
      return { note: `No picture: ${errorText(error)}` }
    }
  }

  private openTask(): TaskRow | undefined {
    const task = this.store.currentTask()
    return task?.state === 'open' ? task : undefined
  }

  private allowed(scope: string): boolean | 'denied' {
    const result = verdict(readRules(), scope)
    if (result === 'deny') return 'denied'
    if (result === 'allow') return true
    const task = this.openTask()
    return this.store.granted(scope, ['always', this.store.owner, ...(task ? [`task:${task.id}`] : [])])
  }

  /** Null when the app or site may be used; otherwise what to tell the agent. */
  private async gate(machine: Machine, window: WindowInfo, context: CallContext): Promise<Reply | null> {
    const scope = scopeOf(window, machine.id)
    const state = this.allowed(scope)
    if (state === true) return null
    if (state === 'denied') return { isError: true, text: `The person's rules do not allow ${scopeName(scope)}. Nothing was read or done there.` }
    if (this.store.stoppedSince()) return this.stopped()
    const task = this.openTask()
    const decision = await requestApproval(this.store, {
      task: task?.id ?? null,
      kind: 'scope',
      scope,
      fingerprint: `scope:${scope}:${task ? `task:${task.id}` : this.store.owner}`,
      summary: `Let the agent use ${scopeName(scope)}? It can then see it, click and type there. Sending, deleting, paying and signing in are still asked one at a time.`,
    }, { elicit: context.elicit, notify: this.notify }, context.signal)
    if (decision.state === 'yes') {
      this.store.grant(scope, decision.answer === 'always' ? 'always' : task ? `task:${task.id}` : this.store.owner)
      this.store.spend(decision.id)
      return null
    }
    if (decision.state === 'no') return { isError: true, text: `${decision.why} ${capital(scopeName(scope))} was not read or touched.` }
    return { isError: true, text: `Waiting for a person to allow ${scopeName(scope)} (request #${decision.id}). ${decision.how} Then make the same call again.` }
  }

  private stopped(): Reply {
    return { isError: true, text: 'A person pressed Stop. Nothing more runs until they press Resume in the console (or run `icarus-computer-use resume`). Tell them what you were doing.' }
  }

  private unknownNote(machine: Machine): string {
    const rows = this.store.unknown().filter(row => row.machine === machine.id).slice(0, 3)
    if (!rows.length) return ''
    const list = rows.map(row => `#${row.id} ${row.target} in ${quote(row.app, 40)}`).join('; ')
    return `\nNot known whether these happened: ${list}. Look, then settle each with task settle.`
  }

  // Tools

  async machines(input: { action?: 'list' | 'open' | 'close'; machine?: string; url?: string; app?: string; file?: string; window?: string }, context: CallContext = {}): Promise<Reply> {
    if ((input.action ?? 'list') === 'list') return this.listMachines(input.machine)
    if (this.store.stoppedSince()) return this.stopped()

    if (input.action === 'close') {
      if (!input.window && input.machine && this.machine(input.machine).kind === 'cloud') {
        const cloud = this.machine(input.machine)
        await this.lock(cloud).run(() => cloud.close())
        this.lastActionSeq = ++this.seq
        return { text: `${cloud.id} is shut down. Opening something there starts a new, empty one.` }
      }
      if (!input.window) return { isError: true, text: 'Say which window to close.' }
      const { machine, window } = await this.findWindow(input.window, input.machine)
      if (!machine.closeWindow) return { isError: true, text: 'Windows cannot be closed this way on that machine. Use the app’s own close or quit menu with act.' }
      const refused = await this.gate(machine, window, context)
      if (refused) return refused
      const id = this.store.intent({ task: this.openTask()?.id ?? null, machine: machine.id, app: window.app, window: window.title, kind: 'close', target: 'close the window', effect: 'navigate', targetKey: '' })
      await this.lock(machine).run(() => machine.closeWindow!(window.id))
      this.store.outcome(id, 'done')
      this.lastActionSeq = ++this.seq
      return { text: `Closed ${window.id}.` }
    }

    const machineId = input.machine ?? (input.url ? 'browser' : 'local')
    const machine = this.machine(machineId)
    if (!input.url && !input.app && !input.file) return { isError: true, text: 'Say what to open: a url, an app or a file.' }
    if (input.url) checkUrl(input.url)
    const problem = await machine.problem()
    if (problem) return { isError: true, text: problem }
    const destination: WindowInfo = input.url
      ? { id: '', app: 'browser', title: '', url: input.url }
      : { id: '', app: input.app ?? 'files', title: '' }
    const refused = await this.gate(machine, destination, context)
    if (refused) return refused

    const target = input.url ? `open ${clip(safeUrl(input.url), 200)}` : input.app ? `open the app ${clip(input.app, 60)}` : `open the file ${clip(input.file!, 200)}`
    const task = this.openTask()
    const limit = task && this.overLimit(task)
    if (limit) return limit
    const id = this.store.intent({ task: task?.id ?? null, machine: machine.id, app: input.app ?? 'browser', window: '', kind: 'open', target, effect: 'navigate', targetKey: '' })
    let opened: Awaited<ReturnType<Machine['open']>>
    try {
      opened = await this.lock(machine).run(() => machine.open({ url: input.url, app: input.app, file: input.file }))
    } catch (error) {
      this.store.outcome(id, 'failed', errorText(error))
      throw error
    }
    this.store.outcome(id, 'done')
    if (task) this.store.countStep(task.id)
    this.lastActionSeq = ++this.seq
    const notes = opened.notes.map(note => `\n${note}`).join('')
    if (!opened.windowId) return { text: `${capital(target)}: done. No new window showed yet; list the windows with machines.${notes}` }
    const view = await this.observe({ window: opened.windowId, machine: machine.id }, context)
    return { ...view, text: `${capital(target)}: done.${notes}\n${view.text}` }
  }

  private async listMachines(machineId?: string): Promise<Reply> {
    const out: string[] = []
    const machines = machineId ? [this.machine(machineId)] : [...this.machinesById.values()]
    // Asked at once: one computer that does not answer must not hold up the others.
    const problems = await Promise.all(machines.map(machine => machine.problem()))
    for (const [i, machine] of machines.entries()) {
      const problem = problems[i]!
      const notice = problem ? null : await machine.notice?.()
      out.push(`${machine.id}: ${machine.describe()} — ${problem ? `not usable: ${problem}` : notice ? `not usable right now: ${notice}` : 'ready'}`)
      if (problem) continue
      try {
        const windows = await this.windowsOf(machine)
        const rules = readRules()
        const shown = windows.filter(w => verdict(rules, scopeOf(w, machine.id)) !== 'deny')
        if (!shown.length) out.push(machine.kind === 'browser' ? '  no pages open: machines open {url}' : '  no windows open')
        else out.push(fence(shown.slice(0, 50).map(w => `  ${w.id} ${quote(w.title, 80)} (${clip(w.app, 40)})${w.url ? ` ${clip(w.url, 120)}` : ''}`).join('\n')))
        if (shown.length > 50) out.push(`  and ${shown.length - 50} more`)
      } catch (error) {
        out.push(`  ${errorText(error)}`)
      }
    }
    const stopped = this.store.stoppedSince() ? '\nStopped by a person: nothing can be done until they resume.' : ''
    return { text: `${out.join('\n')}${stopped}` }
  }

  async observe(input: { machine?: string; window?: string; since?: string; find?: string; part?: number; picture?: boolean }, context: CallContext = {}): Promise<Reply> {
    const before = input.since ? this.observations.get(input.since) : undefined
    let windowId = input.window ?? before?.windowId
    let machineId = input.machine ?? before?.machine
    if (!windowId) {
      const all = await this.allWindows(machineId)
      if (all.length !== 1) return this.listMachines(machineId)
      windowId = all[0]!.window.id
      machineId = all[0]!.machine.id
    }
    const { machine, window } = await this.findWindow(windowId, machineId)
    const refused = await this.gate(machine, window, context)
    if (refused) return refused
    const snapshot = await this.lock(machine).run(() => this.look(machine, window.id))
    // The page may have moved to another site between the listing and the read.
    if (scopeOf(snapshot.window, machine.id) !== scopeOf(window, machine.id)) {
      const second = await this.gate(machine, snapshot.window, context)
      if (second) return second
    }
    const seen = this.remember(machine, window.id, snapshot)
    let text = input.since && before && before.windowId === window.id && !input.find && !input.part
      ? renderChanges(before, seen)
      : renderFull(seen, { find: input.find, part: input.part })
    if (input.since && !before) text = `Observation ${input.since} is no longer kept; here is the whole window.\n${text}`
    text += this.unknownNote(machine)

    const little = needsPicture(snapshot)
    if (!input.picture && !little) return { text }
    const { note, picture } = await this.attach(machine, seen)
    if (!input.picture) text += '\nThe text shows little of this window, so a picture comes with it.'
    return { text: `${text}\n${note}`, ...(picture ? { picture } : {}) }
  }

  private overLimit(task: TaskRow): Reply | null {
    const why = task.steps >= task.max_steps ? `its limit of ${task.max_steps} steps` : Date.now() > task.deadline ? 'its time limit' : ''
    if (!why) return null
    this.store.endTask(task.id, 'over_limit', `stopped at ${why}`)
    return { isError: true, text: `Task #${task.id} reached ${why} and is not finished. Nothing was done. Tell the person where it stands.` }
  }

  async act(input: { observation: string; actions: Action[] }, context: CallContext = {}): Promise<Reply> {
    const seen = this.observations.get(input.observation)
    if (!seen) return { isError: true, text: `Observation ${quote(String(input.observation), 20)} is not known. Look at the window with observe and use its observation id.` }
    const actions = input.actions ?? []
    if (!actions.length || actions.length > MAX_ACTIONS) return { isError: true, text: `Give 1 to ${MAX_ACTIONS} actions.` }
    for (const [i, action] of actions.entries()) {
      const wrong = invalid(action, seen)
      if (wrong) return { isError: true, text: `Action ${i + 1}: ${wrong} Nothing was done.` }
    }
    if (this.store.stoppedSince()) return this.stopped()
    const machine = this.machine(seen.machine)
    const last = this.store.currentTask()
    if (last && (last.state === 'over_limit' || last.state === 'stopped')) {
      return { isError: true, text: `Task #${last.id} is over (${last.outcome || last.state}) and not finished. Begin a new task to go on.` }
    }

    const tracked = new Map<string, Tracked>()
    for (const action of actions) if (action.ref) tracked.set(action.ref, { snapshot: seen.snapshot, at: seen.refs.get(action.ref)! })

    const done: string[] = []
    let current: Snapshot | null = null
    let stop = ''
    let ran = 0
    for (const [i, action] of actions.entries()) {
      if (this.store.stoppedSince()) { stop = 'A person pressed Stop.'; break }
      if (context.signal?.aborted) { stop = 'The call was cancelled.'; break }
      const task = this.openTask()
      const limit = task && this.overLimit(task)
      if (limit) { stop = limit.text; break }

      const shot = isPoint(action) ? { picture: seen.picture!, loose: ran > 0 } : undefined
      const step: Step = await this.step(machine, seen.windowId, action, tracked, current, context, shot)
        .catch(error => ({ ok: false as const, reason: errorText(error) }))
      if (!step.ok) { stop = step.reason; if (step.after !== undefined) current = step.after; break }
      ran += 1
      if (task) this.store.countStep(task.id)
      done.push(`${i + 1}. ${step.what}${step.notes.map(note => ` — ${note}`).join('')}`)
      const previous = current
      current = step.after
      if (!current) {
        if (i + 1 < actions.length) stop = 'The window is gone after that step.'
        break
      }
      if (step.opened && i + 1 < actions.length) { stop = 'That step opened another window, so the rest was not run.'; break }
      // Follow the elements still to be used through what our own step changed.
      for (const rest of actions.slice(i + 1)) {
        const held = rest.ref ? tracked.get(rest.ref) : undefined
        if (!held) continue
        const match = findAgain(held.snapshot, held.at, current)
        if (match.ok) tracked.set(rest.ref!, { snapshot: current, at: match.index })
      }
      const next = actions[i + 1]
      if (next && !next.ref && newDialog(previous ?? seen.snapshot, current)) { stop = 'A dialog appeared that was not there before.'; break }
    }

    if (!current && ran === 0) {
      current = await this.lock(machine).run(() => this.look(machine, seen.windowId)).catch(() => null)
    }
    const total = actions.length
    const head = stop
      ? `Stopped at step ${ran + 1} of ${total}: ${stop}${ran ? ` Steps 1–${ran} ran.` : ' Nothing was done.'}`
      : total === 1 ? 'Done.' : `All ${total} steps done.`
    let view = ''
    let picture: Picture | undefined
    if (current) {
      const scope = scopeOf(current.window, machine.id)
      if (this.allowed(scope) !== true) view = `\nThe window now shows ${scopeName(scope)}, which the agent may not read yet. Call observe on ${seen.windowId} to ask the person.`
      else {
        const next = this.remember(machine, seen.windowId, current)
        view = `\n${renderChanges(seen, next)}`
        // After a click by point, or where the text shows little, the result is in the picture.
        if (actions.some(isPoint) || needsPicture(current)) {
          const shot = await this.attach(machine, next)
          view += `\n${shot.note}`
          picture = shot.picture
        }
      }
    } else if (ran) view = `\nWindow ${seen.windowId} is gone. List the windows with machines.`
    return { text: `${head}${done.length ? `\n${done.join('\n')}` : ''}${view}`, ...(stop ? { isError: true } : {}), ...(picture ? { picture } : {}) }
  }

  private async step(machine: Machine, windowId: string, action: Action, tracked: Map<string, Tracked>, current: Snapshot | null, context: CallContext, shot?: Shot): Promise<Step> {
    let approved: { id: number; fingerprint: string } | null = null
    let fresh = current
    for (let round = 0; round < 6; round += 1) {
      const prepared: Prepared = await this.lock(machine).run(() => this.attempt(machine, windowId, action, tracked, fresh, approved, shot))
      if (prepared.kind === 'done') return prepared.step
      fresh = null // a person takes time: read the window again
      if (prepared.kind === 'scope') {
        const refused = await this.gate(machine, prepared.window, context)
        if (refused) return { ok: false, reason: refused.text }
        continue
      }
      const task = this.openTask()
      // An earlier yes for this target that was given for a different picture of the window is over.
      this.store.voidOtherSteps(prepared.key, prepared.fingerprint)
      const decision = await requestApproval(this.store, {
        task: task?.id ?? null, kind: prepared.points ? 'point' : 'step', scope: prepared.key, fingerprint: prepared.fingerprint, summary: prepared.summary,
      }, { elicit: context.elicit, notify: this.notify }, context.signal)
      if (decision.state === 'no') return { ok: false, reason: `${decision.why} That step was not run.` }
      if (decision.state === 'waiting') {
        return { ok: false, reason: `This step needs a person (request #${decision.id}): ${prepared.summary} ${decision.how} When they have answered, call act again with the remaining steps.` }
      }
      approved = { id: decision.id, fingerprint: prepared.fingerprint }
      if (prepared.points && decision.answer === POINT_TASK) this.store.grant(prepared.points, task ? `task:${task.id}` : this.store.owner)
    }
    return { ok: false, reason: 'The window kept changing while waiting. Look again.' }
  }

  /** One locked look-judge-do. Returns early when a person has to be asked. */
  private async attempt(machine: Machine, windowId: string, action: Action, tracked: Map<string, Tracked>,
    given: Snapshot | null, approved: { id: number; fingerprint: string } | null, shot?: Shot): Promise<Prepared> {
    const refuse = (reason: string, after?: Snapshot): Prepared => ({ kind: 'done', step: { ok: false, reason, ...(after ? { after } : {}) } })
    const snapshot = given ?? await this.look(machine, windowId)
    if (this.allowed(scopeOf(snapshot.window, machine.id)) !== true) return { kind: 'scope', window: snapshot.window }

    let at = -1
    let element: Element | undefined
    if (action.ref) {
      const held = tracked.get(action.ref)!
      const match = findAgain(held.snapshot, held.at, snapshot)
      if (!match.ok) return refuse(match.reason, snapshot)
      at = match.index
      element = snapshot.elements[at]!
      try {
        await machine.inspect?.(windowId, element, snapshot)
      } catch (error) {
        return refuse(errorText(error), snapshot)
      }
    }
    // A point only means something on the window as the agent saw it.
    if (shot) {
      const same = await stillShows(shot.picture, () => machine.picture!(windowId), { x: action.x!, y: action.y! }, shot.loose)
      if (!same) return refuse('The window looks different from the picture that point was chosen from, so nothing was clicked. Choose the point again from the new picture.', snapshot)
    }
    let under: Under | undefined
    let readable = true
    if (shot) under = await machine.under?.(windowId, { x: action.x!, y: action.y! }).catch(() => { readable = false; return undefined })
    else if (action.do === 'press' && !action.ref) under = await machine.under?.(windowId, 'focus').catch(() => undefined)
    const judgement = judge(action, element, snapshot, at, under)
    const window = snapshot.window

    // Where the step would take the page must be allowed before it goes there.
    const destination = action.do === 'navigate' ? action.url : action.do === 'click' && element?.href ? resolve(element.href, window.url) : undefined
    if (destination && /^(?:https?|file|data):/i.test(destination)) {
      const next: WindowInfo = { ...window, url: destination }
      if (this.allowed(scopeOf(next, machine.id)) !== true) return { kind: 'scope', window: next }
    }

    const index = indexOf(snapshot)
    const what = wording(action, element)
    const key = hash(machine.id, window.app, window.url?.replace(/[?#].*$/, ''), action.do, action.key, action.url,
      at >= 0 ? index.key(at) : [action.x, action.y], at >= 0 ? index.path(at) : '')

    if (judgement.effect !== 'read' && judgement.effect !== 'navigate') {
      const unknown = this.store.unknownFor(machine.id, key)
      if (unknown) return refuse(`This step may already have happened (receipt #${unknown.id}: the run stopped before the result was recorded). It is not sent again. Look at the window, then settle it with task {action: "settle", receipt: ${unknown.id}, outcome: "done" or "not_done"}.`, snapshot)
    }

    let approval: number | null = null
    // A person may have allowed every click on unknown points here for this task.
    const points = judgement.standing && readable ? `points:${scopeOf(window, machine.id)}` : undefined
    const task = this.openTask()
    const allowedHere = !!points && this.store.granted(points, [this.store.owner, ...(task ? [`task:${task.id}`] : [])])
    if (judgement.risky && (approved || !allowedHere)) {
      const fingerprint = print(machine.id, snapshot, action, at, key)
      if (!approved) return { kind: 'approve', fingerprint, summary: summary(action, element, snapshot, at, judgement), key, ...(points ? { points } : {}) }
      if (approved.fingerprint !== fingerprint) {
        this.store.spend(approved.id)
        return refuse('The window changed after the person said yes, so that yes no longer counts. Nothing was done. Look again.', snapshot)
      }
      if (!this.store.spend(approved.id)) return refuse('That yes has already been used or has run out. Nothing was done.', snapshot)
      approval = approved.id
    }
    if (this.store.stoppedSince()) return refuse('A person pressed Stop.', snapshot)

    const id = this.store.intent({
      task: this.openTask()?.id ?? null, machine: machine.id, app: window.app, window: window.title,
      kind: action.do, target: what, effect: judgement.effect, targetKey: key, approval,
    })
    let notes: string[]
    try {
      notes = await machine.perform(windowId, action, element, snapshot)
    } catch (error) {
      // A machine says so when it is certain nothing was sent; anything else may have gone through.
      const sure = error instanceof IcarusError && error.code !== 'unknown'
      this.store.outcome(id, sure ? 'failed' : 'unknown', errorText(error))
      this.lastActionSeq = ++this.seq
      return refuse(sure ? errorText(error) : `${errorText(error)} It is not known whether the step happened (receipt #${id}). Look, then settle it; do not simply repeat it.`)
    }
    this.store.outcome(id, 'done')
    this.lastActionSeq = ++this.seq

    let after: Snapshot | null = null
    try {
      // The browser has already given the page its moment inside the step.
      if (machine.kind !== 'browser') await sleep(SETTLE_MS)
      after = await this.look(machine, windowId)
      if (indexOf(after).signature() === index.signature() && action.do !== 'scroll') {
        await sleep(SETTLE_MORE_MS)
        after = await this.look(machine, windowId)
      }
    } catch { after = null }
    const opened = OPENS.has(action.do) || action.submit ? await machine.news?.(windowId).catch(() => []) ?? [] : []
    // Things that happened before the step, such as a finished download, are told here or never.
    const earlier = given ? [] : snapshot.notes
    return { kind: 'done', step: { ok: true, what, notes: [...earlier, ...notes, ...opened], after, opened: opened.length > 0 } }
  }

  // Waiting and proving

  private async check(condition: Condition, context: CallContext, ask: boolean): Promise<{ met: boolean; why: string }> {
    const parts: string[] = []
    let windows = await this.allWindows(condition.machine)
    if (condition.window) {
      const wanted = condition.window.toLowerCase()
      const exact = windows.filter(e => e.window.id === condition.window)
      windows = exact.length ? exact : windows.filter(e => e.window.title.toLowerCase().includes(wanted) || e.window.app.toLowerCase() === wanted)
    }
    if (condition.title) {
      const wanted = condition.title.toLowerCase()
      windows = windows.filter(e => e.window.title.toLowerCase().includes(wanted))
      if (!windows.length) return { met: false, why: `no window titled ${quote(condition.title, 80)}` }
    }
    if (!condition.text && !condition.gone) return { met: windows.length > 0, why: windows.length ? '' : `no window ${quote(condition.window ?? '', 40)}` }

    // With no window named, what may be read is read, and nobody is asked to open up the rest.
    const named = condition.window !== undefined || condition.title !== undefined
    let shown = ''
    let read = 0
    for (const { machine, window } of windows) {
      const scope = scopeOf(window, machine.id)
      if (this.allowed(scope) !== true) {
        if (!named) continue
        if (!ask || await this.gate(machine, window, context)) { parts.push(`${scopeName(scope)} may not be read yet`); continue }
      }
      try {
        const snapshot = await this.lock(machine).run(() => this.look(machine, window.id))
        if (this.allowed(scopeOf(snapshot.window, machine.id)) !== true) continue
        read += 1
        shown += `${textOf(snapshot)}\n`
      } catch (error) {
        if (!(error instanceof IcarusError && error.code === 'gone')) parts.push(errorText(error))
      }
    }
    const lower = shown.toLowerCase()
    if (condition.text && !lower.includes(condition.text.toLowerCase())) parts.push(`${quote(condition.text, 80)} is not shown`)
    if (condition.gone) {
      // A window that closed has certainly stopped showing it; one that could not be read proves nothing.
      if (lower.includes(condition.gone.toLowerCase())) parts.push(`${quote(condition.gone, 80)} is still shown`)
      else if ((windows.length || !named) && !read) parts.push('no window could be read')
    }
    if (condition.text && !read && !parts.length) parts.push('no window to read')
    return { met: parts.length === 0, why: parts.join('; ') }
  }

  async waitFor(input: Condition & { timeout_ms?: number }, context: CallContext = {}): Promise<Reply> {
    if (!input.text && !input.gone && !input.title) return { isError: true, text: 'Say what to wait for: text, gone or title.' }
    if ((input.text || input.gone) && !input.window && !input.title) return { isError: true, text: 'Say which window to watch.' }
    const timeout = Math.min(Math.max(input.timeout_ms ?? 10_000, 0), 60_000)
    const started = Date.now()
    let pause = 100
    let why = ''
    for (let round = 0; ; round += 1) {
      const result = await this.check(input, context, round === 0)
      if (result.met) {
        const seconds = ((Date.now() - started) / 1000).toFixed(1)
        const last = input.window && this.owners.has(input.window)
          ? [...this.observations.values()].reverse().find(o => o.windowId === input.window)
          : undefined
        if (!last) return { text: `There it is, after ${seconds} s.` }
        const view = await this.observe({ window: input.window, since: last.id }, context)
        return { ...view, text: `There it is, after ${seconds} s.\n${view.text}` }
      }
      why = result.why
      if (context.signal?.aborted || this.store.stoppedSince() || Date.now() - started >= timeout) break
      await sleep(Math.min(pause, Math.max(10, timeout - (Date.now() - started))))
      pause = Math.min(250, pause + 25)
    }
    return { isError: true, text: `Not after ${((Date.now() - started) / 1000).toFixed(1)} s: ${why}.` }
  }

  async task(input: TaskInput, context: CallContext = {}): Promise<Reply> {
    switch (input.action) {
      case 'begin': {
        if (this.store.stoppedSince()) return this.stopped()
        if (!input.goal) return { isError: true, text: 'Say the goal.' }
        const conditions = (input.done_when ?? []).slice(0, 10)
        if (conditions.some(c => !c.text && !c.gone && !c.title)) return { isError: true, text: 'Every done_when needs text, gone or title.' }
        const steps = Math.min(Math.max(input.limits?.steps ?? 50, 1), 500)
        const minutes = Math.min(Math.max(input.limits?.minutes ?? 15, 0.05), 240)
        const atStart: boolean[] = []
        for (const condition of conditions) atStart.push((await this.check(condition, context, false)).met)
        const id = this.store.beginTask(input.goal, JSON.stringify(conditions), steps, Date.now() + minutes * 60_000)
        this.trueAtStart.set(id, atStart)
        this.lastActionSeq = ++this.seq
        const already = atStart.filter(Boolean).length
        return { text: `Task #${id} started: at most ${steps} steps and ${minutes} minutes.${conditions.length ? ` It is done when: ${conditions.map(say).join('; ')}.` : ' No done_when given: finishing will need a proof (an observation and the text in it).'}${already ? ` ${already} of these ${already === 1 ? 'is' : 'are'} true already and so will prove nothing.` : ''}` }
      }
      case 'finish': return this.finish(input, context)
      case 'settle': return this.settle(input)
      case 'state': {
        const task = this.store.currentTask()
        const unknown = this.store.unknown().map(row => `#${row.id} ${row.target} in ${quote(row.app, 40)}`)
        const lines = [task ? `Task #${task.id} (${task.state}): ${clip(task.goal, 300)}. ${task.steps} of ${task.max_steps} steps.` : 'No task yet.']
        if (this.store.stoppedSince()) lines.push('Stopped by a person.')
        for (const row of this.store.pendingApprovals()) lines.push(`Waiting for a person: #${row.id} ${row.summary}`)
        if (unknown.length) lines.push(`Not known whether these happened: ${unknown.join('; ')}.`)
        return { text: lines.join('\n') }
      }
    }
  }

  private async finish(input: TaskInput, context: CallContext): Promise<Reply> {
    const task = this.store.currentTask()
    if (!task) return { isError: true, text: 'No task was begun.' }
    if (task.state !== 'open') return { isError: true, text: `Task #${task.id} is ${task.state === 'finished' ? 'already finished' : `not finished: ${task.outcome || task.state}`}.` }
    const conditions = JSON.parse(task.done_when) as Condition[]
    const missing: string[] = []
    for (const condition of conditions) {
      const result = await this.check(condition, context, true)
      if (!result.met) missing.push(`${say(condition)} (${result.why})`)
    }

    let proof = ''
    if (input.proof) {
      const seen = this.observations.get(input.proof.observation)
      if (!seen) missing.push(`observation ${quote(input.proof.observation, 20)} is not known`)
      else if (seen.seq < this.lastActionSeq) missing.push(`observation ${seen.id} is out of date: it was taken before the last step, so look again`)
      else if (!input.proof.text || !textOf(seen.snapshot).toLowerCase().includes(input.proof.text.toLowerCase())) {
        missing.push(`observation ${seen.id} does not show ${quote(input.proof.text ?? '', 80)}`)
      } else proof = `${seen.id} of ${windowHeading(seen)} shows ${quote(input.proof.text, 120)}`
    }
    if (!conditions.length && !input.proof) missing.push('a proof: an observation taken after the last step, and the text in it that shows the goal was reached')
    const atStart = this.trueAtStart.get(task.id) ?? []
    if (conditions.length && atStart.length && atStart.every(Boolean) && !proof) {
      missing.push('a proof: everything in done_when was already true before any work, so it proves nothing')
    }
    if (missing.length) return { isError: true, text: `Not finished. Still missing: ${missing.join('; ')}.` }

    const rows = this.store.recent(500, task.id)
    const receipt = [
      `Task #${task.id} finished: ${clip(task.goal, 300)}`,
      ...(conditions.length ? [`Checked now: ${conditions.map(say).join('; ')}`] : []),
      ...(proof ? [`Proof: ${proof}`] : []),
      `${rows.length} steps recorded.`,
    ].join('\n')
    this.store.endTask(task.id, 'finished', receipt)
    return { text: receipt }
  }

  private settle(input: TaskInput): Reply {
    const row = input.receipt === undefined ? undefined : this.store.action(input.receipt)
    if (!row || row.state !== 'unknown') return { isError: true, text: 'Give the receipt number of a step whose result is unknown.' }
    if (input.outcome !== 'done' && input.outcome !== 'not_done') return { isError: true, text: 'Say outcome "done" or "not_done".' }
    const looked = [...this.observations.values()].some(o => o.machine === row.machine && o.snapshot.window.app === row.app)
    if (!looked) return { isError: true, text: `Look at ${quote(row.app, 40)} with observe first, then settle it from what you see.` }
    this.store.outcome(row.id, 'settled', input.outcome === 'done' ? 'seen afterwards: it happened' : 'seen afterwards: it did not happen')
    return { text: `Receipt #${row.id} settled: it ${input.outcome === 'done' ? 'happened' : 'did not happen'}.` }
  }

  receipts(input: { task?: number; last?: number } = {}): Reply {
    const rows = this.store.recent(Math.min(Math.max(input.last ?? 30, 1), 100), input.task)
    const task = input.task === undefined ? this.store.currentTask() : this.store.task(input.task)
    const head = task ? `Task #${task.id} (${task.state}): ${clip(task.goal, 200)}${task.state === 'finished' ? `\n${task.outcome}` : ''}\n` : ''
    if (!rows.length) return { text: `${head}No steps recorded.` }
    return { text: `${head}${fence(rows.map(receiptLine).join('\n'))}` }
  }
}

export function receiptLine(row: ActionRow): string {
  const when = new Date(row.ts).toISOString().slice(11, 19)
  const approved = row.approval ? `, approved by a person (#${row.approval})` : ''
  const note = row.note ? ` — ${clip(row.note, 160)}` : ''
  return `#${row.id} ${when} ${row.machine} ${quote(row.app, 30)}: ${clip(row.target, 120)} [${row.state}${approved}]${note}`
}

function say(c: Condition): string {
  const where = c.window ? ` in ${quote(c.window, 40)}` : ''
  const parts = [c.title ? `a window titled ${quote(c.title, 60)}` : '', c.text ? `${quote(c.text, 60)} shown${where}` : '', c.gone ? `${quote(c.gone, 60)} no longer shown${where}` : '']
  return parts.filter(Boolean).join(' and ')
}

function textOf(snapshot: Snapshot): string {
  return snapshot.elements.map(e => e.secret ? e.name : e.value && e.value !== e.name ? `${e.name}\n${e.value}` : e.name).join('\n')
}

function resolve(href: string, base: string | undefined): string | undefined {
  try { return new URL(href, base).href } catch { return undefined }
}

export function checkUrl(url: string): void {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new IcarusError('bad_url', `${quote(url, 100)} is not a full address.`, 'Include https://.') }
  if (/^(?:127\.\d+\.\d+\.\d+|localhost|\[::1\]|0\.0\.0\.0)$/.test(parsed.hostname) && /^\/k\/[\w-]{20,}\/?$/.test(parsed.pathname)) {
    throw new IcarusError('bad_url', 'That is the console, which only a person uses.')
  }
  if (!['http:', 'https:', 'file:', 'data:', 'about:'].includes(parsed.protocol)) {
    throw new IcarusError('bad_url', `Addresses that start with ${parsed.protocol} are not opened.`)
  }
}

const isPoint = (action: Action): boolean => action.do === 'click' && !action.ref

/** A machine that can tell says so itself; otherwise the text is judged. */
const needsPicture = (snapshot: Snapshot): boolean => snapshot.visual ?? textless(snapshot)

function invalid(action: Action, seen: Seen): string | null {
  if (!action || !ACTION_KINDS.includes(action.do)) return `"do" must be one of ${ACTION_KINDS.join(', ')}.`
  if (action.ref !== undefined && !seen.refs.has(action.ref)) return `${quote(String(action.ref), 20)} is not in observation ${seen.id}.`
  const point = Number.isFinite(action.x) && Number.isFinite(action.y)
  if (isPoint(action)) {
    if (!point) return 'click needs a ref, or x and y in a picture.'
    if (!seen.picture) return `x and y are points of a picture, and observation ${seen.id} has none. Call observe with picture: true first.`
    const { width, height } = seen.picture
    if (action.x! < 0 || action.y! < 0 || action.x! >= width || action.y! >= height) return `${action.x}, ${action.y} is outside the picture (${width}×${height}).`
  }
  if (['type', 'set', 'select', 'check', 'uncheck', 'upload'].includes(action.do) && !action.ref) return `${action.do} needs a ref.`
  if (action.do === 'type' && typeof action.text !== 'string') return 'type needs text.'
  if ((action.do === 'set' || action.do === 'select') && typeof action.value !== 'string') return `${action.do} needs a value.`
  if (action.do === 'press' && !action.key) return 'press needs a key, for example "Enter" or "ctrl+s".'
  if (action.do === 'upload' && !action.path) return 'upload needs the path of the file.'
  if (action.do === 'navigate') {
    if (!action.url) return 'navigate needs a url.'
    try { checkUrl(action.url) } catch (error) { return errorText(error) }
  }
  return null
}

function wording(action: Action, element: Element | undefined): string {
  const on = element ? describe(element) : ''
  switch (action.do) {
    case 'click': return element ? `${action.double ? 'double-click' : 'click'} ${on}` : `click the point ${action.x}, ${action.y}`
    case 'type': return `type ${[...(action.text ?? '')].length} characters into ${on}${action.submit ? ' and submit' : ''}`
    case 'press': return `press ${clip(action.key ?? '', 30)}${element ? ` on ${on}` : ''}`
    case 'set': return `set ${on}`
    case 'select': return `choose in ${on}`
    case 'check': return `tick ${on}`
    case 'uncheck': return `untick ${on}`
    case 'scroll': return `scroll ${action.direction ?? 'down'}${element ? ` in ${on}` : ''}`
    case 'navigate': return `open ${clip(safeUrl(action.url ?? ''), 200)}`
    case 'back': return 'go back'
    case 'upload': return `upload ${clip(action.path ?? '', 200)} to ${on}`
  }
}

/** What the person reads before saying yes: the step, where, what would leave with it, and why they are asked. */
function summary(action: Action, element: Element | undefined, snapshot: Snapshot, at: number, judgement: Judgement): string {
  const { window } = snapshot
  const parts = [`${capital(wording(action, element))} in ${clip(window.app, 40)}${window.title ? `, window ${quote(window.title, 80)}` : ''}${window.url ? `, ${clip(safeUrl(window.url), 120)}` : ''}.`]
  const secret = element?.secret || judgement.effect === 'credentials'
  if (action.text !== undefined) parts.push(secret ? 'The text is secret and not shown.' : `Text: ${quote(action.text, 300)}.`)
  if (action.value !== undefined) parts.push(secret ? 'The value is secret and not shown.' : `Value: ${quote(action.value, 200)}.`)
  const filled = snapshot.elements.filter(e => e !== element && e.role === 'textbox' && !e.secret && e.value).slice(0, 5)
  if (filled.length) parts.push(`Filled in: ${filled.map(e => `${clip(e.name || 'field', 30)} = ${quote(e.value!, 100)}`).join(', ')}.`)
  const dialog = at >= 0 ? indexOf(snapshot).dialogOf(at) : -1
  if (dialog >= 0) parts.push(`The dialog says: ${quote(indexOf(snapshot).textUnder(dialog, at), 200)}.`)
  parts.push(`Asked because ${judgement.why}${judgement.effect === 'other' ? '' : ` (${judgement.effect.replace('_', ' ')})`}.`)
  return parts.join(' ')
}

/** Everything a yes depends on. If any of it differs afterwards, the yes is void. */
function print(machine: string, snapshot: Snapshot, action: Action, at: number, key: string): string {
  const index = indexOf(snapshot)
  const dialog = at >= 0 ? index.dialogOf(at) : -1
  return hash(machine, snapshot.window.app, snapshot.window.title, snapshot.window.url, key,
    [action.do, action.text, action.value, action.key, action.url, action.path, action.x, action.y, action.submit, action.dialog],
    at >= 0 ? index.context(at) : '', dialog >= 0 ? index.textUnder(dialog) : '',
    snapshot.elements.filter(e => e.role === 'textbox' || e.role === 'combobox' || e.role === 'checkbox' || e.role === 'heading').map(e => [e.name, e.value, e.states]))
}

function newDialog(before: Snapshot, after: Snapshot): boolean {
  const dialogs = (snapshot: Snapshot) => snapshot.elements.filter(e => e.role === 'dialog' || e.role === 'alertdialog' || e.role === 'sheet' || e.role === 'alert').length
  return dialogs(after) > dialogs(before)
}
