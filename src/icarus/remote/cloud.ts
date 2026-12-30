/**
 * A desktop in the cloud (E2B). The key stays on this computer: it is used here
 * to create and shut down the desktop and is never written, passed or printed
 * inside it. The desktop only runs the same far end an SSH computer runs.
 */
import { PassThrough, Writable } from 'node:stream'
import { IcarusError } from '../core/errors.js'
import { RemoteMachine, type Connection, type RemoteOptions } from './client.js'
import { MARKER, missing } from './protocol.js'
import { agentScript } from './shell.js'

/** The part of an E2B desktop that is used. A test puts its own in this place. */
export interface CloudSandbox {
  sandboxId: string
  commands: {
    run(command: string, options: {
      background: true; stdin: true; timeoutMs: number; envs: Record<string, string>
      onStdout(data: string): void; onStderr(data: string): void
    }): Promise<{ pid: number; wait(): Promise<unknown> }>
    sendStdin(pid: number, data: string): Promise<void>
  }
  setTimeout(ms: number): Promise<void>
  kill(): Promise<unknown>
}

export type CreateSandbox = (options: { apiKey: string; template?: string; timeoutMs: number }) => Promise<CloudSandbox>

const createE2B: CreateSandbox = async ({ apiKey, template, timeoutMs }) => {
  const { Sandbox } = await import('@e2b/desktop')
  const options = { apiKey, timeoutMs }
  return await (template ? Sandbox.create(template, options) : Sandbox.create(options)) as unknown as CloudSandbox
}

/** Node for a desktop whose image has none that is new enough, checked against its published sum. */
const NODE = { version: '22.24.0', sha256: 'd97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2' }
const ENSURE_NODE = `node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||a===22&&b>=13?0:1)' 2>/dev/null`
  + ` || { d="$HOME/.icarus-node"; [ -x "$d/bin/node" ] || { mkdir -p "$d" && curl -fsSL https://nodejs.org/dist/v${NODE.version}/node-v${NODE.version}-linux-x64.tar.xz -o /tmp/node.tar.xz`
  + ` && echo "${NODE.sha256}  /tmp/node.tar.xz" | sha256sum -c - >/dev/null && tar -xJf /tmp/node.tar.xz -C "$d" --strip-components=1; }; PATH="$d/bin:$PATH"; }`

export interface CloudOptions {
  create?: CreateSandbox
  env?: NodeJS.ProcessEnv
  remote?: Partial<RemoteOptions>
}

export async function connectCloud(create: CreateSandbox, env: NodeJS.ProcessEnv): Promise<Connection> {
  const apiKey = env.E2B_API_KEY
  if (!apiKey) throw new IcarusError('unavailable', 'A cloud desktop needs E2B_API_KEY.')
  const minutes = Math.min(Math.max(Number(env.ICARUS_CLOUD_MINUTES) || 30, 5), 60)
  const timeoutMs = minutes * 60_000
  let sandbox: CloudSandbox
  try {
    sandbox = await create({ apiKey, template: env.ICARUS_E2B_TEMPLATE || undefined, timeoutMs })
  } catch (error) {
    const why = (error instanceof Error ? error.message.split('\n')[0]! : String(error)).replaceAll(apiKey, '•')
    throw new IcarusError('unreachable', `The cloud desktop could not be started: ${why}`)
  }

  const output = new PassThrough()
  let errors = ''
  let ended!: (why: string) => void
  const over = new Promise<string>(done => { ended = done })
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= (async () => {
    ended('the desktop was shut down')
    output.end()
    await sandbox.kill()
  })().catch(error => {
    closing = undefined
    throw error
  })

  try {
    const run = await sandbox.commands.run(agentScript({ command: env.ICARUS_REMOTE_COMMAND, prepare: ENSURE_NODE }), {
      background: true, stdin: true, timeoutMs: 0, envs: { DISPLAY: ':0' },
      onStdout: data => { errors += missing(data, 'the cloud desktop'); output.write(data.replace(`${MARKER}\n`, '')) },
      onStderr: data => { errors = (errors + data).slice(-600) },
    })
    void run.wait().then(() => ended(`the far end stopped. ${errors.trim()}`), () => ended(`the far end stopped. ${errors.trim()}`))

    let used = Date.now()
    let queue: Promise<void> = Promise.resolve()
    const input = new Writable({
      decodeStrings: false,
      write(chunk, _encoding, done) {
        // One after the other: two requests sent at once could arrive mixed.
        queue = queue.then(async () => {
          // The desktop ends by itself when nothing uses it, even if this computer disappears.
          if (Date.now() - used > 60_000) { used = Date.now(); await sandbox.setTimeout(timeoutMs) }
          await sandbox.commands.sendStdin(run.pid, String(chunk))
        }).catch(() => { ended('the cloud desktop stopped answering'); void close().catch(() => {}) })
        done()
      },
    })
    return { input, output, ended: over, close }
  } catch (error) {
    await close().catch(() => {})
    throw new IcarusError('unreachable', `The cloud desktop started but ICARUS could not be run in it: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
  }
}

export function cloudMachine(options: CloudOptions = {}): RemoteMachine {
  const env = options.env ?? process.env
  return new RemoteMachine({
    name: 'cloud',
    kind: 'cloud',
    description: 'a fresh Linux desktop in the cloud (E2B), started when something is opened on it and shut down when this ends',
    startsOnOpen: true,
    check: async () => env.E2B_API_KEY ? null : 'A cloud desktop needs E2B_API_KEY set where ICARUS is started.',
    connect: () => connectCloud(options.create ?? createE2B, env),
    ...options.remote,
  })
}
