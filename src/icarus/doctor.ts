/**
 * What works on this computer and what is missing, with the exact setting that
 * fixes it. It changes nothing and reads no window content.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { canOpen } from './console/server.js'
import { errorText } from './core/errors.js'
import { home, homeFile } from './core/paths.js'
import { readRules, rulesFile } from './core/policy.js'
import { BrowserMachine, findBrowser } from './machines/browser.js'
import { LocalMachine } from './machines/local.js'
import { VERSION } from './version.js'

const run = promisify(execFile)

export interface Check {
  name: string
  ok: boolean
  /** false: nothing stops working without it. */
  needed: boolean
  detail: string
}

export interface Report {
  version: string
  ready: boolean
  checks: Check[]
}

const check = (name: string, ok: boolean, detail: string, needed = true): Check => ({ name, ok, needed, detail })

export function nodeIsNewEnough(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > 22 || (major === 22 && minor >= 13)
}

async function accessibilityBus(): Promise<boolean | null> {
  try {
    await run('dbus-send', ['--session', '--print-reply', '--dest=org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus.GetAddress'], { timeout: 3000 })
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : false
  }
}

export async function diagnose(): Promise<Report> {
  const checks: Check[] = []
  const node = process.versions.node
  checks.push(check('Node.js', nodeIsNewEnough(node), nodeIsNewEnough(node) ? node : `${node} is too old: install Node 22.13 or newer.`))

  try {
    const { Store } = await import('./core/store.js')
    new Store(homeFile('journal.db'), { presence: false }).close()
    checks.push(check('Record of steps', true, `${home()} (readable by you only)`))
  } catch (error) {
    checks.push(check('Record of steps', false, `Cannot write ${home()}: ${errorText(error)}. Set ICARUS_HOME to a folder you own.`))
  }

  const local = new LocalMachine()
  let desktop = false
  try {
    const problem = await local.problem()
    desktop = !problem
    checks.push(check('Desktop apps', desktop, problem ?? 'can be seen and used', false))
    const notice = desktop ? await local.notice() : null
    if (notice) checks.push(check('Screen', false, notice, false))
    const permissions = await local.permissions()
    if (permissions) {
      const where = (setting: string): string => `Open System Settings → Privacy & Security → ${setting}, turn on ${permissions.app}, then quit and reopen it.`
      checks.push(check('Accessibility permission', permissions.accessibility, permissions.accessibility ? `granted to ${permissions.app}` : where('Accessibility'), false))
      checks.push(check('Screen recording permission', permissions.screenRecording, permissions.screenRecording ? `granted to ${permissions.app}` : `Only pictures need it. ${where('Screen & System Audio Recording')}`, false))
    }
    if (process.platform === 'linux' && desktop && await accessibilityBus() === false) {
      desktop = false
      checks.push(check('Accessibility service', false, 'Apps cannot be read without it. Install at-spi2-core (Debian and Ubuntu: sudo apt install at-spi2-core), then log in again.', false))
    }
  } finally {
    await local.close()
  }

  const browser = findBrowser()
  checks.push(check('Browser', !!browser, browser ?? (await new BrowserMachine().problem())!, false))

  checks.push(check('Approvals', true, canOpen()
    ? 'the console opens in your browser when a step needs you'
    : 'no screen to open a window on: run `icarus-computer-use console` here when a step needs you', false))
  const rules = readRules()
  const unreadable = rules.deny.includes('*') && !rules.ask && !rules.allow.length
  checks.push(check('Rules', !unreadable, unreadable ? `${rulesFile()} cannot be read, so everything is refused. Fix or delete it.`
    : rules.allow.length || rules.deny.length ? `${rules.allow.length} allowed, ${rules.deny.length} refused (${rulesFile()})` : 'none yet: the first use of each app or site asks you'))

  const usable = desktop || !!browser
  return { version: VERSION, ready: usable && checks.every(c => c.ok || !c.needed), checks }
}

export function reportText(report: Report): string {
  const width = Math.max(...report.checks.map(c => c.name.length))
  const lines = report.checks.map(c => `${c.ok ? 'ok     ' : 'missing'}  ${c.name.padEnd(width)}  ${c.detail}`)
  const end = !report.ready ? 'Not ready: fix what is marked missing.'
    : report.checks.some(c => !c.ok) ? 'Ready, with the limits marked missing.'
    : 'Ready.'
  return `ICARUS computer-use ${report.version}\n${lines.join('\n')}\n${end}`
}
