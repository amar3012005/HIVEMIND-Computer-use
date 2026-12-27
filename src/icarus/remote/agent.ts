/**
 * The far end: serves the desktop and the browser of the computer it runs on to
 * the computer that started it. It takes requests from that one pipe only and
 * opens no port.
 */
import { existsSync, readdirSync } from 'node:fs'
import { hostname } from 'node:os'
import type { Readable, Writable } from 'node:stream'
import { errorText, IcarusError } from '../core/errors.js'
import { maskSecrets } from '../core/secrets.js'
import type { Action, Machine, Snapshot, WindowInfo } from '../core/types.js'
import { VERSION } from '../version.js'
import { onLines, send, type Request } from './protocol.js'

/** Snapshots a step may still be based on. */
const KEPT = 64

/** An SSH login has no desktop of its own: point at the one of the person logged in there. */
export function findDesktop(env: NodeJS.ProcessEnv = process.env): void {
  if (process.platform !== 'linux') return
  const uid = process.getuid?.()
  const runtime = `/run/user/${uid}`
  if (!env.XDG_RUNTIME_DIR && existsSync(runtime)) env.XDG_RUNTIME_DIR = runtime
  if (!env.DBUS_SESSION_BUS_ADDRESS && existsSync(`${runtime}/bus`)) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtime}/bus`
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    try {
      const socket = readdirSync('/tmp/.X11-unix').map(name => /^X(\d+)$/.exec(name)?.[1]).filter(Boolean).sort((a, b) => Number(a) - Number(b))[0]
      if (socket !== undefined) env.DISPLAY = `:${socket}`
    } catch { /* no X server */ }
  }
}

export function serveAgent(input: Readable, output: Writable, machines: { local: Machine; browser: Machine }): Promise<void> {
  const both = [machines.local, machines.browser]
  const owners = new Map<string, Machine>()
  const taken = new Map<number, { real: Snapshot; windowId: string }>()
  let token = 0

  const owner = async (windowId: string): Promise<Machine> => {
    let machine = owners.get(windowId)
    if (!machine) {
      await list()
      machine = owners.get(windowId)
    }
    if (!machine) throw new IcarusError('gone', `Window ${JSON.stringify(windowId.slice(0, 20))} is gone.`, 'List the windows again with machines.')
    return machine
  }

  const list = async (): Promise<WindowInfo[]> => {
    const out: WindowInfo[] = []
    const failures: unknown[] = []
    let usable = 0
    for (const machine of both) {
      try {
        if (await machine.problem()) continue
        for (const window of await machine.windows()) { owners.set(window.id, machine); out.push(window) }
        usable += 1
      } catch (error) { failures.push(error) }
    }
    if (!usable && failures.length) throw failures[0]
    return out
  }

  const held = (params: Record<string, unknown>): { real: Snapshot; windowId: string } => {
    const found = taken.get(params.token as number)
    if (!found || found.windowId !== params.window) throw new IcarusError('changed', 'That look at the window is too old. Nothing was done.', 'Look at the window again.')
    return found
  }
  const element = (snapshot: Snapshot, index: unknown) => {
    if (typeof index !== 'number' || index < 0) return undefined
    const found = snapshot.elements[index]
    if (!found) throw new IcarusError('changed', 'That element is not there any more. Nothing was done.', 'Look at the window again.')
    return found
  }

  const handle = async ({ method, params }: Request): Promise<unknown> => {
    const windowId = String(params.window ?? '')
    switch (method) {
      case 'hello': return { version: VERSION, platform: process.platform, host: hostname() }
      case 'notice': {
        // Only when neither works is the computer as a whole out of use.
        const reasons = await Promise.all(both.map(async machine => await machine.problem() ?? await machine.notice?.() ?? null))
        return reasons.every(Boolean) ? reasons.join(' ') : null
      }
      case 'windows': return list()
      case 'snapshot': {
        const machine = await owner(windowId)
        const real = await machine.snapshot(windowId)
        taken.set(++token, { real, windowId })
        while (taken.size > KEPT) taken.delete(taken.keys().next().value!)
        // The copy that leaves this computer carries no secret.
        return { token, snapshot: maskSecrets(structuredClone(real)) }
      }
      case 'perform': {
        const { real } = held(params)
        const machine = await owner(windowId)
        return machine.perform(windowId, params.action as Action, element(real, params.index), real)
      }
      case 'inspect': {
        const { real } = held(params)
        const machine = await owner(windowId)
        const target = element(real, params.index)
        if (!target || !machine.inspect) return null
        await machine.inspect(windowId, target, real)
        const copy = maskSecrets(structuredClone({ ...real, elements: [target] })).elements[0]!
        return { secret: copy.secret, role: copy.role, value: copy.value, form: copy.form }
      }
      case 'open': {
        const what = params as { url?: string; app?: string; file?: string }
        const machine = what.url ? machines.browser : machines.local
        const problem = await machine.problem()
        if (problem) throw new IcarusError('unavailable', problem)
        const opened = await machine.open({ url: what.url, app: what.app, file: what.file })
        if (opened.windowId) owners.set(opened.windowId, machine)
        return opened
      }
      case 'closeWindow': {
        const machine = await owner(windowId)
        if (!machine.closeWindow) throw new IcarusError('unsupported', 'Windows cannot be closed this way there. Use the app’s own close or quit menu with act.')
        await machine.closeWindow(windowId)
        return null
      }
      case 'news': {
        const machine = owners.get(windowId)
        return await machine?.news?.(windowId) ?? []
      }
      case 'picture': {
        const machine = await owner(windowId)
        if (!machine.picture) throw new IcarusError('unsupported', 'This machine cannot take pictures.')
        return machine.picture(windowId)
      }
      case 'under': {
        const machine = await owner(windowId)
        return await machine.under?.(windowId, params.point as { x: number; y: number } | 'focus') ?? null
      }
      default: throw new IcarusError('unsupported', `The other computer does not know ${JSON.stringify(String(method))}. Both ends should run the same version.`)
    }
  }

  return new Promise(resolve => {
    onLines(input, text => {
      let request: Request
      try { request = JSON.parse(text) as Request } catch { return }
      if (typeof request?.id !== 'number' || !request.params) return
      void handle(request).then(
        result => send(output, { id: request.id, result: result ?? null }),
        (error: unknown) => send(output, {
          id: request.id,
          // Only a refusal made on purpose says that nothing was done.
          error: error instanceof IcarusError
            ? { code: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) }
            : { code: 'unknown', message: errorText(error) },
        }),
      )
    }, () => input.destroy())
    input.on('end', () => resolve())
    input.on('close', () => resolve())
    output.on('error', () => resolve())
  })
}
