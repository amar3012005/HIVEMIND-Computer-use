/** Another computer over SSH, with the keys and settings the person's own `ssh` already has. */
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { IcarusError } from '../core/errors.js'
import type { Computer } from '../core/computers.js'
import { RemoteMachine, type Connection, type RemoteOptions } from './client.js'
import { MARKER, NO_NODE } from './protocol.js'
import { agentScript } from './shell.js'

/** Logging in has to work within this; installing on the other side may take longer. */
const LOGIN_MS = 9_000

export function connectSsh(computer: Computer, loginMs = LOGIN_MS): Promise<Connection> {
  const ssh = process.env.ICARUS_SSH_BIN || 'ssh'
  const command = computer.command ?? process.env.ICARUS_REMOTE_COMMAND
  const child = spawn(ssh, [
    '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
    '--', computer.ssh, agentScript({ command }),
  ], { stdio: ['pipe', 'pipe', 'pipe'] })

  const output = new PassThrough()
  let errors = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000) })
  child.stdin.on('error', () => {})
  // "Broken pipe" only says that ssh had already given up when something was written to it.
  const reason = (): string => errors.split('\n').map(line => line.trim()).filter(line => line && !/^(?:Warning: Permanently added|client_loop: send disconnect)/.test(line)).slice(-2).join(' ').slice(0, 300).replace(/\.$/, '')
  const unreachable = (why: string): IcarusError => new IcarusError('unreachable', `No access to ${computer.name} (ssh ${computer.ssh}): ${why}.`,
    `Check that \`ssh ${computer.ssh}\` works from a terminal without asking for a password.`)

  return new Promise((resolve, reject) => {
    let early = ''
    let connected = false
    let ended!: (why: string) => void
    const over = new Promise<string>(done => { ended = done })
    const stop = (): void => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 2000).unref() }
    const timer = setTimeout(() => {
      stop()
      reject(unreachable(`no login within ${Math.round(loginMs / 1000)} s`))
    }, loginMs)

    child.on('error', error => { clearTimeout(timer); ended(error.message); reject(unreachable(error.message)) })
    child.on('close', code => {
      clearTimeout(timer)
      const why = reason() || `ssh ended with ${code ?? 'a signal'}`
      ended(why)
      output.end()
      if (!connected) reject(unreachable(why))
    })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (connected) {
        if (chunk.includes(NO_NODE)) errors += `\nNode.js 22.13 or newer is needed on ${computer.name}`
        output.write(chunk)
        return
      }
      early = (early + chunk).slice(-4000)
      const at = early.indexOf(`${MARKER}\n`)
      if (at < 0) return
      connected = true
      clearTimeout(timer)
      const rest = early.slice(at + MARKER.length + 1)
      if (rest.includes(NO_NODE)) errors += `\nNode.js 22.13 or newer is needed on ${computer.name}`
      if (rest) output.write(rest)
      resolve({
        input: child.stdin,
        output,
        ended: over,
        close: async () => { child.stdin.end(); stop(); await over },
      })
    })
  })
}

export function sshMachine(computer: Computer, options: Partial<RemoteOptions> = {}): RemoteMachine {
  return new RemoteMachine({
    name: computer.name,
    kind: 'ssh',
    description: `the computer ${computer.name}, reached over SSH (${computer.ssh}): its desktop and a browser there`,
    connect: () => connectSsh(computer),
    ...options,
  })
}
