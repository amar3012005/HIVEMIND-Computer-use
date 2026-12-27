// Installing into agents, taking it out again, the plugin files and the tool files.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'
import { CLI, tempHome } from './helpers.mjs'

const NAME = 'icarus-computer-use'
const root = path.dirname(import.meta.dirname)
const json = file => JSON.parse(readFileSync(file, 'utf8'))

const made = []
after(() => made.forEach(folder => folder.remove()))
const folder = () => (made.push(tempHome()), made.at(-1).dir)

/** A computer of its own: its home folder, what Icarus keeps, and nothing on the PATH. */
function computer({ agents = true } = {}) {
  const at = folder()
  const icarus = folder()
  const bin = folder()
  const env = { ...process.env, HOME: at, ICARUS_HOME: icarus, PATH: bin, CODEX_HOME: '', CLAUDE_CONFIG_DIR: '' }
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' })
  const file = name => path.join(at, name)
  const put = (name, text) => { mkdirSync(path.dirname(file(name)), { recursive: true }); writeFileSync(file(name), text) }
  if (agents) {
    put('.codex/config.toml', '# mine\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n\n# about the profile\n[profiles.a]\nmodel = "o3"\n')
    put('.cursor/mcp.json', '{\n    "mcpServers": {\n        "other": {"command": "x", "env": {"K": "}{\\"key"}}\n    },\n    "theme": "dark"\n}\n')
    put('.gemini/settings.json', '{}')
    put('.claude.json', '{"numStartups": 3, "projects": {"/a": {"mcpServers": {}}}}\n')
    mkdirSync(file('.claude'))
  }
  return { at, icarus, bin, env, run, file, put }
}

/** Every file under a folder with its content, to see that nothing else changed. */
function snapshot(folder, base = folder) {
  return Object.fromEntries(readdirSync(folder, { withFileTypes: true }).flatMap(item => {
    const full = path.join(folder, item.name)
    if (item.isDirectory()) return Object.entries(snapshot(full, base))
    return [[path.relative(base, full), readFileSync(full, 'utf8')]]
  }).sort(([a], [b]) => a.localeCompare(b)))
}

const entries = pc => ({
  claude: json(pc.file('.claude.json')).mcpServers?.[NAME],
  cursor: json(pc.file('.cursor/mcp.json')).mcpServers?.[NAME],
  gemini: json(pc.file('.gemini/settings.json')).mcpServers?.[NAME],
  codex: readFileSync(pc.file('.codex/config.toml'), 'utf8').split(`[mcp_servers.${NAME}]`).length - 1,
})

test('install adds one entry to each agent, and uninstall leaves every byte as it was', () => {
  const pc = computer()
  const before = snapshot(pc.at)
  const first = pc.run('install')
  assert.equal(first.status, 0, first.stdout + first.stderr)
  for (const title of ['Claude Code', 'Codex', 'Cursor', 'Gemini CLI']) assert.match(first.stdout, new RegExp(`${title}: added`))
  const wanted = { command: process.execPath, args: [CLI] }
  assert.deepEqual(entries(pc), { claude: wanted, cursor: wanted, gemini: wanted, codex: 1 })
  assert.equal(json(pc.file('.cursor/mcp.json')).mcpServers.other.env.K, '}{"key')
  assert.equal(json(pc.file('.claude.json')).numStartups, 3)

  const installed = snapshot(pc.at)
  const second = pc.run('install')
  assert.equal(second.status, 0)
  assert.equal(second.stdout.match(/already there/g)?.length, 4, second.stdout)
  assert.deepEqual(snapshot(pc.at), installed)

  const gone = pc.run('uninstall')
  assert.equal(gone.status, 0, gone.stdout + gone.stderr)
  assert.deepEqual(snapshot(pc.at), before)
  assert.match(pc.run('uninstall').stdout, /Codex: was not there/)
  assert.deepEqual(snapshot(pc.at), before)
})

test('files that were not there are gone again after uninstall', () => {
  const pc = computer({ agents: false })
  for (const folder of ['.codex', '.cursor', '.gemini', '.claude']) mkdirSync(pc.file(folder))
  assert.equal(pc.run('install').status, 0)
  assert.ok(existsSync(pc.file('.codex/config.toml')) && existsSync(pc.file('.claude.json')))
  assert.equal(pc.run('uninstall').status, 0)
  assert.deepEqual(snapshot(pc.at), {})
  assert.equal(existsSync(path.join(pc.icarus, 'installed.json')), false, 'nothing left to remember')
})

test('only the agents named, or found, are touched', () => {
  const pc = computer({ agents: false })
  const none = pc.run('install')
  assert.equal(none.status, 1)
  assert.match(none.stdout, /No agent found/)
  assert.deepEqual(snapshot(pc.at), {})
  assert.equal(pc.run('install', '--agent', 'codex').status, 0)
  assert.deepEqual(Object.keys(snapshot(pc.at)), [path.join('.codex', 'config.toml')])
  assert.match(pc.run('install', '--agent', 'emacs').stderr, /Unknown agent "emacs"/)
})

test('a settings file that is a link stays a link', () => {
  const pc = computer({ agents: false })
  pc.put('dotfiles/mcp.json', '{"mcpServers": {}}\n')
  mkdirSync(pc.file('.cursor'))
  symlinkSync(pc.file('dotfiles/mcp.json'), pc.file('.cursor/mcp.json'))
  assert.equal(pc.run('install', '--agent', 'cursor').status, 0)
  assert.ok(lstatSync(pc.file('.cursor/mcp.json')).isSymbolicLink())
  assert.ok(json(pc.file('dotfiles/mcp.json')).mcpServers[NAME])
})

test('a file it cannot read safely is left alone, and the others are still done', () => {
  const pc = computer()
  const broken = '{\n  // my note\n  "mcpServers": {},\n}\n'
  pc.put('.gemini/settings.json', broken)
  const inline = 'mcp_servers = { other = { command = "x" } }\n'
  pc.put('.codex/config.toml', inline)
  const out = pc.run('install')
  assert.equal(out.status, 1)
  assert.match(out.stdout, /Gemini CLI: failed\. .*not plain JSON.*mcpServers/)
  assert.match(out.stdout, /Codex: failed\. /)
  assert.match(out.stdout, /Cursor: added/)
  assert.equal(readFileSync(pc.file('.gemini/settings.json'), 'utf8'), broken)
  assert.equal(readFileSync(pc.file('.codex/config.toml'), 'utf8'), inline)
})

test('an older entry is brought up to date and keeps what a person added', () => {
  const pc = computer()
  pc.put('.cursor/mcp.json', JSON.stringify({ mcpServers: { [NAME]: { command: 'npx', args: ['-y', `${NAME}@0.0.1`], env: { ICARUS_ASK: '1' } } } }, null, 2))
  pc.put('.codex/config.toml', `[mcp_servers.${NAME}]\ncommand = "npx"\nargs = ["-y", "${NAME}@0.0.1"]\nstartup_timeout_sec = 90\n\n[mcp_servers.${NAME}.env]\nICARUS_ASK = "1"\n`)
  const out = pc.run('install', '--agent', 'codex,cursor')
  assert.equal(out.stdout.match(/updated/g)?.length, 2, out.stdout)
  assert.deepEqual(json(pc.file('.cursor/mcp.json')).mcpServers[NAME], { command: process.execPath, args: [CLI], env: { ICARUS_ASK: '1' } })
  const toml = readFileSync(pc.file('.codex/config.toml'), 'utf8')
  assert.ok(toml.includes(`args = [${JSON.stringify(CLI)}]`), toml)
  assert.match(toml, /startup_timeout_sec = 90/)
  assert.match(toml, /ICARUS_ASK = "1"/)
  assert.equal(pc.run('uninstall', '--agent', 'codex').status, 0)
  assert.doesNotMatch(readFileSync(pc.file('.codex/config.toml'), 'utf8'), /icarus/)
})

test('Claude Code is asked through its own command', () => {
  const pc = computer()
  const log = path.join(pc.bin, 'calls')
  writeFileSync(path.join(pc.bin, 'claude'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\n`)
  chmodSync(path.join(pc.bin, 'claude'), 0o755)
  const out = pc.run('install', '--agent', 'claude')
  assert.equal(out.status, 0, out.stdout + out.stderr)
  assert.equal(readFileSync(log, 'utf8').trim(), `mcp add --scope user ${NAME} -- ${process.execPath} ${CLI}`)
})

test('the tools are written the way each service takes them', () => {
  const pc = computer({ agents: false })
  const names = ['machines', 'observe', 'act', 'task', 'wait_for', 'receipts']
  const read = format => {
    const out = path.join(pc.at, `${format}.json`)
    const run = pc.run('tools', '--format', format, '--out', out)
    assert.equal(run.status, 0, run.stderr)
    return json(out)
  }
  const openai = read('openai')
  assert.deepEqual(openai.map(t => t.function.name), names)
  assert.ok(openai.every(t => t.type === 'function' && t.function.description && t.function.parameters.type === 'object' && !t.function.parameters.$schema))
  const anthropic = read('anthropic')
  assert.deepEqual(anthropic.map(t => t.name), names)
  assert.ok(anthropic.every(t => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name) && t.input_schema.type === 'object'))
  const [gemini] = read('gemini')
  assert.deepEqual(gemini.functionDeclarations.map(t => t.name), names)
  assert.doesNotMatch(JSON.stringify(gemini), /\$schema|additionalProperties|9007199254740991/)
  assert.deepEqual(read('mcp').map(t => t.name), names)
  assert.match(pc.run('tools', '--format', 'xml').stderr, /Unknown format/)
})

test('the plugin in the repository names this very version', () => {
  const { version, name } = json(path.join(root, 'package.json'))
  const [plugin] = json(path.join(root, '.claude-plugin', 'marketplace.json')).plugins
  const folder = path.join(root, plugin.source)
  const manifest = json(path.join(folder, '.claude-plugin', 'plugin.json'))
  assert.equal(manifest.name, plugin.name)
  assert.equal(manifest.version, version)
  assert.deepEqual(json(path.join(folder, '.mcp.json')).mcpServers[name], { command: 'npx', args: ['-y', `${name}@${version}`] })
  assert.match(readFileSync(path.join(folder, 'skills', 'computer-use', 'SKILL.md'), 'utf8'), /^---\nname: computer-use\ndescription: /)
})
