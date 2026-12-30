#!/usr/bin/env node
/** One command. With no arguments it serves an agent over stdio. */
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

// node:sqlite still announces itself as experimental on Node 22; an agent's log does not need that.
const emit = process.emitWarning.bind(process)
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(warning).includes('SQLite')) return
  ;(emit as (...args: unknown[]) => void)(warning, ...rest)
}) as typeof process.emitWarning

const HELP = `ICARUS computer-use — lets an AI agent see and use this computer, with a person in charge.

  icarus-computer-use              serve an agent over MCP (stdio)
  icarus-computer-use install      add it to the agents found here      [--agent claude,codex,cursor,gemini]
  icarus-computer-use uninstall    take it out again                    [--agent ...]
  icarus-computer-use tools        the tool descriptions for a model    [--format mcp|openai|anthropic|gemini] [--out FILE]
  icarus-computer-use doctor       what works here and what is missing   [--json]
  icarus-computer-use console      see what is being done, approve, stop  [--no-open]
  icarus-computer-use stop         stop everything, now
  icarus-computer-use resume       allow work again
  icarus-computer-use allow NAME   always allow an app or site, e.g. app:textedit or site:example.com
  icarus-computer-use deny NAME    never allow it
  icarus-computer-use add NAME SSH add another computer, e.g. add pi pi@raspberry.local
  icarus-computer-use remove NAME  forget it
  icarus-computer-use computers    the computers added
  icarus-computer-use rules        list what is allowed and refused
  icarus-computer-use receipts     the record of steps                   [--last N]
  icarus-computer-use bench        measure speed and wrong clicks here   [--clicks N] [--desktop] [--out FILE]
  icarus-computer-use bench --tasks  20 jobs done by Claude Code, on your plan  [--model NAME] [--only a,b] [--out FILE]
  icarus-computer-use --version
`

async function serve(): Promise<void> {
  const [{ serveStdio }, { createApp }, { createServer }] = await Promise.all([
    import('@modelcontextprotocol/server/stdio'), import('./app.js'), import('./server.js'),
  ])
  const app = createApp()
  const handle = serveStdio(() => createServer({ session: app.session }), {
    onerror: error => process.stderr.write(`icarus: ${error.message}\n`),
  })
  let ending = false
  const end = (): void => {
    if (ending) return
    ending = true
    // Never hang on a driver that does not answer while shutting down.
    // Long enough for a cloud desktop to be shut down, never a hang.
    setTimeout(() => process.exit(0), 15_000).unref()
    void handle.close().catch(() => {}).then(() => app.close()).catch(() => {}).then(() => process.exit(0))
  }
  process.stdin.on('end', end)
  process.stdin.on('close', end)
  process.on('SIGINT', end)
  process.on('SIGTERM', end)
  if (process.stdin.isTTY) process.stderr.write('ICARUS computer-use is ready and waiting for an agent (Ctrl+C to end). `icarus-computer-use --help` lists the commands.\n')
}

/** The far end, started by another computer over SSH or inside a cloud desktop. */
async function agent(): Promise<void> {
  const [{ serveAgent, findDesktop }, { LocalMachine }, { BrowserMachine }] = await Promise.all([
    import('./remote/agent.js'), import('./machines/local.js'), import('./machines/browser.js'),
  ])
  findDesktop()
  const machines = { local: new LocalMachine(), browser: new BrowserMachine() }
  let ending = false
  const end = (): void => {
    if (ending) return
    ending = true
    setTimeout(() => process.exit(0), 5000).unref()
    void Promise.allSettled([machines.local.close(), machines.browser.close()]).then(() => process.exit(0))
  }
  process.on('SIGINT', end)
  process.on('SIGTERM', end)
  process.on('SIGHUP', end)
  await serveAgent(process.stdin, process.stdout, machines)
  end()
}

async function withStore<T>(work: (store: import('./core/store.js').Store) => T): Promise<T> {
  const { Store } = await import('./core/store.js')
  const store = new Store(undefined, { presence: false })
  try { return work(store) } finally { store.close() }
}

async function changeRules(list: 'allow' | 'deny', name: string | undefined): Promise<void> {
  if (!name || !/^(?:(?:app|site):)?[^:]+$/i.test(name)) throw new Error(`Say what to ${list}, for example app:textedit or site:example.com.`)
  const { rulesFile } = await import('./core/policy.js')
  let data: { allow?: string[]; deny?: string[] } & Record<string, unknown> = {}
  try {
    data = JSON.parse(readFileSync(rulesFile(), 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${rulesFile()} cannot be read. Fix or delete it first.`)
  }
  const entry = name.toLowerCase()
  const other = list === 'allow' ? 'deny' : 'allow'
  data[list] = [...new Set([...(data[list] ?? []), entry])]
  data[other] = (data[other] ?? []).filter(value => value !== entry)
  writeFileSync(rulesFile(), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  console.log(`${list === 'allow' ? 'Always allowed' : 'Never allowed'}: ${entry}`)
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, json: { type: 'boolean' }, 'no-open': { type: 'boolean' }, port: { type: 'string' }, last: { type: 'string' }, clicks: { type: 'string' }, runs: { type: 'string' }, desktop: { type: 'boolean' }, out: { type: 'string' }, command: { type: 'string' }, agent: { type: 'string' }, format: { type: 'string' }, tasks: { type: 'boolean' }, model: { type: 'string' }, only: { type: 'string' } },
  })
  const [command = 'serve', name, host] = positionals
  if (values.help || command === 'help') { console.log(HELP); return 0 }
  if (values.version) { console.log((await import('./version.js')).VERSION); return 0 }

  switch (command) {
    case 'serve':
      await serve()
      return -1
    case 'agent':
      await agent()
      return -1
    case 'install':
    case 'uninstall': {
      const { AGENTS, entry, install, uninstall, found, outcomeText } = await import('./install.js')
      const named = values.agent?.split(',').map(a => a.trim().toLowerCase()).filter(Boolean)
      const unknown = named?.find(a => !(AGENTS as readonly string[]).includes(a))
      if (unknown) throw new Error(`Unknown agent "${unknown}". Choose from: ${AGENTS.join(', ')}.`)
      const agents = named as import('./install.js').AgentName[] | undefined
      if (command === 'install' && !(agents ?? found()).length) {
        console.log('No agent found here (Claude Code, Codex, Cursor or Gemini CLI). Any other MCP client can start it with:', [entry().command, ...entry().args].join(' '))
        return 1
      }
      const outcomes = command === 'install' ? install(agents) : uninstall(agents)
      console.log(outcomeText(outcomes))
      if (command === 'install' && outcomes.some(o => o.state === 'added' || o.state === 'updated')) console.log('Start the agent again to use it. `icarus-computer-use doctor` says what this computer still needs.')
      return outcomes.some(o => o.state === 'failed') ? 1 : 0
    }
    case 'tools': {
      const { FORMATS, listTools, exportTools } = await import('./export.js')
      const format = (values.format ?? 'mcp').toLowerCase()
      if (!(FORMATS as readonly string[]).includes(format)) throw new Error(`Unknown format "${format}". Choose from: ${FORMATS.join(', ')}.`)
      const text = `${JSON.stringify(exportTools(await listTools(), format as import('./export.js').Format), null, 2)}\n`
      if (values.out) writeFileSync(values.out, text)
      else process.stdout.write(text)
      return 0
    }
    case 'add': {
      const { addComputer } = await import('./core/computers.js')
      addComputer({ name: name ?? '', ssh: host ?? '', ...(values.command ? { command: values.command } : {}) })
      const { sshMachine } = await import('./remote/ssh.js')
      const { readComputers } = await import('./core/computers.js')
      const machine = sshMachine(readComputers().find(c => c.name === name)!)
      const problem = await machine.problem()
      console.log(problem
        ? `${problem}\nAdded ${name} all the same, so that a computer which is only asleep or away is kept. If the address was wrong, run: icarus-computer-use remove ${name}`
        : `Added ${name}. It answers, and agents started from now on see it as a machine.`)
      await machine.close()
      return problem ? 1 : 0
    }
    case 'remove': {
      const { removeComputer } = await import('./core/computers.js')
      if (!removeComputer(name ?? '')) throw new Error(`There is no computer "${name ?? ''}".`)
      console.log(`Removed ${name}.`)
      return 0
    }
    case 'computers': {
      const { readComputers } = await import('./core/computers.js')
      console.log(readComputers().map(c => `${c.name}  ssh ${c.ssh}`).join('\n') || 'No computers added. Add one with: icarus-computer-use add NAME user@host')
      return 0
    }
    case 'bench': {
      if (values.tasks) {
        const { runTasks, tasksText } = await import('./tasks.js')
        const result = await runTasks({ model: values.model, only: values.only?.split(',').map(id => id.trim()).filter(Boolean), out: values.out, say: line => process.stderr.write(`${line}\n`) })
        console.log(values.json ? JSON.stringify(result, null, 2) : tasksText(result))
        return result.ok ? 0 : 1
      }
      const { runBench, benchText } = await import('./bench.js')
      const count = (text: string | undefined): number | undefined => text === undefined ? undefined : Number.parseInt(text, 10) || 0
      const result = await runBench({ runs: count(values.runs), clicks: count(values.clicks), desktop: values.desktop, out: values.out, say: line => process.stderr.write(`${line}\n`) })
      console.log(values.json ? JSON.stringify(result, null, 2) : benchText(result))
      return result.ok ? 0 : 1
    }
    case 'doctor': {
      const { diagnose, reportText } = await import('./doctor.js')
      const report = await diagnose()
      console.log(values.json ? JSON.stringify(report, null, 2) : reportText(report))
      return report.ready ? 0 : 1
    }
    case 'console': {
      const [{ Store }, { startConsole, canOpen, openInBrowser }] = await Promise.all([import('./core/store.js'), import('./console/server.js')])
      const store = new Store(undefined, { presence: false })
      const running = await startConsole(store, { port: values.port ? Number(values.port) : 0 })
      console.log(`ICARUS console: ${running.url}\nThe address contains its key; do not share it. Ctrl+C closes the console.`)
      if (!values['no-open'] && canOpen()) openInBrowser(running.url)
      return -1
    }
    case 'stop':
      await withStore(store => store.stop())
      console.log('Stopped. Nothing more runs until `icarus-computer-use resume`.')
      return 0
    case 'resume':
      await withStore(store => store.resume())
      console.log('Resumed.')
      return 0
    case 'allow':
    case 'deny':
      await changeRules(command, name)
      return 0
    case 'rules': {
      const { readRules, rulesFile } = await import('./core/policy.js')
      const rules = readRules()
      const granted = await withStore(store => store.grants().filter(g => g.holder === 'always').map(g => g.scope))
      console.log(`Allowed: ${[...new Set([...rules.allow, ...granted])].join(', ') || 'nothing yet'}\nRefused: ${rules.deny.join(', ') || 'nothing'}\nAnything else: ${rules.ask ? 'asks you' : 'is refused'}\nFile: ${rulesFile()}`)
      return 0
    }
    case 'receipts': {
      const { receiptLine } = await import('./core/session.js')
      const last = Math.min(Math.max(Number(values.last) || 30, 1), 1000)
      const rows = await withStore(store => store.recent(last))
      console.log(rows.map(receiptLine).join('\n') || 'No steps recorded.')
      return 0
    }
    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`)
      return 2
  }
}

try {
  const code = await main(process.argv.slice(2))
  // A server and the console keep running; a command ends even if a driver left something open.
  if (code >= 0) {
    process.exitCode = code
    setTimeout(() => process.exit(code), 2000).unref()
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
