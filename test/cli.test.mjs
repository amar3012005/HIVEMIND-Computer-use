// The command itself: what a person gets from it and what an agent sees first.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { findBrowser } from '../dist/machines/browser.js'
import { CLI, startServer, tempHome } from './helpers.mjs'

const run = promisify(execFile)

async function cli(args, env = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 30_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

describe('one command', () => {
  it('serves six described tools, quickly, with nothing but protocol on stdout', async () => {
    const home = tempHome()
    const started = Date.now()
    const agent = startServer({ env: { ICARUS_HOME: home.dir } })
    try {
      const hello = await agent.start()
      const ready = Date.now() - started
      assert.equal(hello.serverInfo.name, 'icarus-computer-use')
      const { tools } = await agent.request('tools/list', {})
      assert.deepEqual(tools.map(t => t.name).sort(), ['act', 'machines', 'observe', 'receipts', 'task', 'wait_for'])
      for (const tool of tools) assert.ok(tool.description.length > 40, `${tool.name} says what it is for`)
      // The agent pays for these on every run: about four characters to a token.
      const size = JSON.stringify(tools).length
      assert.ok(size / 4 <= 2500, `tool descriptions and inputs are ${size} characters`)
      console.log(`# ready in ${ready} ms, tools ${size} characters`)
      assert.ok(ready < 5000, `ready in ${ready} ms`)
      assert.deepEqual(agent.junk, [])
    } finally {
      await agent.close()
      home.remove()
    }
    assert.equal(agent.child.exitCode, 0, 'ends when the agent hangs up')
  })

  it('keeps its record readable by its owner only', async () => {
    const home = tempHome()
    try {
      const rules = await cli(['allow', 'site:example.com'], { ICARUS_HOME: path.join(home.dir, 'new') })
      assert.equal(rules.code, 0, rules.stderr)
      const listed = await cli(['rules'], { ICARUS_HOME: path.join(home.dir, 'new') })
      assert.match(listed.stdout, /site:example\.com/)
      for (const name of ['', 'journal.db', 'rules.json']) {
        assert.equal(statSync(path.join(home.dir, 'new', name)).mode & 0o077, 0, `${name || 'folder'} is private`)
      }
    } finally { home.remove() }
  })

  it('doctor says what works, what is missing and how to fix it', async () => {
    const home = tempHome()
    try {
      const nothing = await cli(['doctor'], { ICARUS_HOME: home.dir, DISPLAY: '', WAYLAND_DISPLAY: '', ICARUS_BROWSER_PATH: path.join(home.dir, 'no-browser') })
      assert.match(nothing.stdout, /Node\.js/)
      assert.match(nothing.stdout, /Browser/)
      if (process.platform === 'linux') {
        assert.match(nothing.stdout, /DISPLAY is not set/)
        assert.match(nothing.stdout, /ICARUS_BROWSER_PATH|Install/i)
        assert.match(nothing.stdout, /Not ready/)
        assert.equal(nothing.code, 1)
      }
      const json = await cli(['doctor', '--json'], { ICARUS_HOME: home.dir })
      const report = JSON.parse(json.stdout)
      assert.equal(typeof report.ready, 'boolean')
      assert.equal(json.code, report.ready ? 0 : 1)
      for (const check of report.checks) assert.ok(check.detail, `${check.name} has a detail`)
    } finally { home.remove() }
  })

  it('runs the benchmark and says what it measured, on which machine', { skip: findBrowser() ? false : 'no browser installed', timeout: 120_000 }, async () => {
    const home = tempHome()
    const out = path.join(home.dir, 'bench.json')
    try {
      // Timings are not judged here: a loaded test machine says nothing about them.
      const ran = await run(process.execPath, [CLI, 'bench', '--runs', '5', '--clicks', '5', '--out', out], { timeout: 100_000 }).catch(error => error)
      assert.match(ran.stdout, /Machine: .*cores/, ran.stderr)
      const result = JSON.parse(readFileSync(out, 'utf8'))
      assert.equal(result.clicks.tried, 5)
      assert.equal(result.clicks.wrong, 0)
      assert.ok(result.rows.some(row => row.name === 'Look at a page with 600 controls' && row.detail.median > 0))
    } finally { home.remove() }
  })

  it('answers --version and --help, and refuses what it does not know', async () => {
    assert.match((await cli(['--version'])).stdout, /^\d+\.\d+\.\d+/)
    assert.match((await cli(['--help'])).stdout, /doctor/)
    const unknown = await cli(['launch'])
    assert.equal(unknown.code, 2)
    assert.match(unknown.stderr, /Unknown command/)
  })
})
