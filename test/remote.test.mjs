// Another computer: the far end runs as its own process and is reached the way SSH reaches it.
// By default a small script stands in for `ssh`. With ICARUS_TEST_SSH set to a command that
// really logs in (and ICARUS_TEST_SSH_TARGET to user@host), the same checks run over real SSH.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { findBrowser } from '../dist/machines/browser.js'
import { CLI, observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const page = `<h1>Orders</h1><label>Name <input id="n"></label><button onclick="document.getElementById('o').textContent='saved '+document.getElementById('n').value">Save</button>
<label>Password <input type="password" value="hunter2secret"></label><p id="o">nothing yet</p>
<button onclick="fetch('/hit',{method:'POST'});const t=Date.now();while(Date.now()-t<1500){}">Slow</button>`

const real = process.env.ICARUS_TEST_SSH
const target = real ? process.env.ICARUS_TEST_SSH_TARGET : 'me@pi.example'
// What a login on the other side does not have on its own.
const farEnv = ['ICARUS_BROWSER_PATH', 'DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_DATA_DIRS', 'CUA_DRIVER_EMBEDDED', 'CUA_DRIVER_RS_TELEMETRY_ENABLED']
  .filter(name => real && process.env[name]).map(name => `${name}='${process.env[name]}'`).join(' ')

// The far end is started by a path only this file uses, so that cutting it here never
// cuts an agent another test file started at the same time.
const FAR_CLI = `${path.dirname(CLI)}/./cli.js`

const drawing = `<title>Drawing</title><body style="margin:0"><canvas width="900" height="500" style="display:block" onclick="fetch('/drawn',{method:'POST'})"></canvas>
<div style="position:absolute;left:0;top:0"><button style="width:120px;height:60px">Delete board</button></div></body>`

let site
let drawn = 0
let hits = 0
let home
let log

/** Stands in for `ssh`: runs the last argument in a shell here and writes down how it was called. */
function fakeSsh(dir) {
  const file = path.join(dir, 'ssh')
  writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$*" >> "${path.join(dir, 'ssh.log')}"
case "$*" in *" nowhere "*) echo "ssh: Could not resolve hostname nowhere: Name or service not known" >&2; exit 255;; esac
case "$*" in *" silent "*) exec sleep 60;; esac
for last; do :; done
exec sh -c "$last"
`)
  chmodSync(file, 0o755)
  return file
}

before(async () => {
  site = await serve({ '/': page, '/hit': (request, response) => { hits += 1; response.end('ok') }, '/draw': drawing, '/drawn': (request, response) => { drawn += 1; response.end('ok') } })
  home = tempHome()
  log = path.join(home.dir, 'ssh.log')
  writeFileSync(path.join(home.dir, 'rules.json'), JSON.stringify({ allow: ['pi/site:127.0.0.1', 'pi/app:l3afpad'] }))
  const far = path.join(home.dir, 'far')
  writeFileSync(path.join(home.dir, 'machines.json'), JSON.stringify([
    // The far end keeps its own state, as a second computer would.
    { name: 'pi', ssh: target, command: `env ICARUS_HOME='${far}' ${real ? `HOME='${home.dir}'` : ''} ICARUS_HEADLESS=1 ${farEnv} '${process.execPath}' '${FAR_CLI}' agent` },
    { name: 'gone', ssh: 'nowhere' },
    { name: 'mute', ssh: 'silent' },
  ]))
})
after(async () => {
  await site.close()
  // The far end closes its browser on its own once the line is gone, and writes until it has.
  for (let left = 50; ; left -= 1) {
    try { return home.remove() } catch (error) { if (!left) throw error }
    await sleep(200)
  }
})

const start = async (more = {}) => {
  const server = startServer({ ...more, env: { ICARUS_HOME: home.dir, ICARUS_SSH_BIN: real ?? fakeSsh(home.dir), ICARUS_APPROVAL_WAIT: '0' } })
  await server.start()
  return server
}

const noBrowser = !findBrowser() && 'no browser installed'

test('a page on another computer is opened, read and filled in like one here', { skip: noBrowser }, async t => {
  const server = await start()
  t.after(() => server.close())
  const opened = await server.call('machines', { action: 'open', machine: 'pi', url: `${site.base}/` })
  assert.equal(opened.isError, false, opened.text)
  assert.match(opened.text, /pi\.b1/)
  assert.doesNotMatch(opened.text, /hunter2/)
  const done = await server.call('act', { observation: observationId(opened.text), actions: [
    { do: 'type', ref: ref(opened.text, 'textbox', 'Name'), text: 'Ada' },
    { do: 'click', ref: ref(opened.text, 'button', 'Save') },
  ] })
  assert.equal(done.isError, false, done.text)
  assert.match(done.text, /saved Ada/)
  const listed = await server.call('machines', { machine: 'pi' })
  assert.match(listed.text, /pi\.b1/)
  const receipts = await server.call('receipts', {})
  assert.match(receipts.text, / pi /)
  if (!real) assert.match(readFileSync(log, 'utf8'), /-o BatchMode=yes .* -- me@pi\.example sh -lc /)
})

test('a picture of a drawing on another computer comes here, and a click on a point lands there after a yes', { skip: noBrowser }, async t => {
  const asked = []
  // This person says no to anything that deletes and yes to the rest.
  const server = await start({
    capabilities: { elicitation: {} },
    onElicit: params => {
      asked.push(params.message)
      const no = /delete/i.test(params.message)
      return { action: 'accept', content: params.requestedSchema.properties.answer ? { answer: no ? 'no' : 'this click' } : { allow: false } }
    },
  })
  t.after(() => server.close())
  const opened = await server.call('machines', { action: 'open', machine: 'pi', url: `${site.base}/draw` })
  assert.equal(opened.isError, false, opened.text)
  assert.equal(opened.images.length, 1, opened.text)
  const refused = await server.call('act', { observation: observationId(opened.text), actions: [{ do: 'click', x: 60, y: 30 }] })
  assert.equal(refused.isError, true, refused.text)
  assert.match(asked[0], /delete/i)
  assert.equal(drawn, 0)
  const done = await server.call('act', { observation: observationId(refused.text), actions: [{ do: 'click', x: 400, y: 300 }] })
  assert.equal(done.isError, false, done.text)
  for (let i = 0; i < 40 && !drawn; i += 1) await sleep(50)
  assert.equal(drawn, 1)
})

const desktop = process.platform === 'linux' && process.env.DISPLAY && spawnSync('which', ['l3afpad']).status === 0
test('the windows of another computer are listed, and typing and clicking happen there', { skip: !desktop && 'needs a Linux desktop session with l3afpad' }, async t => {
  const note = path.join(home.dir, 'there.txt')
  writeFileSync(note, 'first line\n')
  const editor = spawn('l3afpad', [note], { stdio: 'ignore' })
  const server = await start()
  t.after(async () => { editor.kill('SIGKILL'); await server.close() })
  let window
  for (let i = 0; i < 50 && !window; i += 1) {
    const listed = await server.call('machines', { machine: 'pi' })
    window = /\b(pi\.w\d+)\b.*there\.txt/.exec(listed.text)?.[1]
    if (!window) await sleep(200)
  }
  assert.ok(window, 'the editor is listed as a window of pi')
  const view = await server.call('observe', { window })
  assert.equal(view.isError, false, view.text)
  const typed = await server.call('act', { observation: observationId(view.text), actions: [
    { do: 'type', ref: ref(view.text, 'textbox'), text: 'written from here ' },
    { do: 'press', key: 'ctrl+s' },
  ] })
  assert.equal(typed.isError, false, typed.text)
  for (let i = 0; i < 25 && !readFileSync(note, 'utf8').includes('written from here'); i += 1) await sleep(200)
  assert.match(readFileSync(note, 'utf8'), /written from here/, 'the file on that computer holds what was typed')
})

test('a connection cut during a step: unknown, and not sent again', { skip: noBrowser }, async t => {
  const server = await start()
  t.after(() => server.close())
  const opened = await server.call('machines', { action: 'open', machine: 'pi', url: `${site.base}/` })
  const before = hits
  const running = server.call('act', { observation: observationId(opened.text), actions: [{ do: 'click', ref: ref(opened.text, 'button', 'Slow') }] })
  while (hits === before) await sleep(20)
  // The line goes dead while the far end is still at it.
  // With real SSH, the session is killed on the far side; otherwise the far end itself.
  execFileSync('pkill', ['-KILL', '-f', real ? `^sshd: ${target.split('@')[0]}(@| |$)` : `${FAR_CLI} agent`])
  const cut = await running
  assert.equal(cut.isError, true)
  assert.match(cut.text, /not known whether the step happened/)

  const again = await server.call('machines', { action: 'open', machine: 'pi', url: `${site.base}/` })
  assert.match(again.text, /pi\.2\.b1/, 'ids after reconnecting are new')
  assert.match(again.text, /Not known whether these happened/)
  const stale = await server.call('observe', { window: 'pi.b1' })
  assert.match(stale.text, /gone/)
  const repeat = await server.call('act', { observation: observationId(again.text), actions: [{ do: 'click', ref: ref(again.text, 'button', 'Slow') }] })
  assert.equal(repeat.isError, true)
  assert.match(repeat.text, /may already have happened/)
  assert.equal(hits, before + 1, 'the step was carried out once')
})

test('no access is said within ten seconds', { skip: real && 'uses the stand-in for ssh' }, async t => {
  const server = await start()
  t.after(() => server.close())
  for (const [name, why] of [['gone', /Could not resolve hostname/], ['mute', /no login within 9 s/]]) {
    const from = Date.now()
    const listed = await server.call('machines', { machine: name })
    assert.ok(Date.now() - from < 10_000, `${name} took ${Date.now() - from} ms`)
    assert.match(listed.text, /not usable: No access to/)
    assert.match(listed.text, why)
  }
})

test('the command line adds and removes a computer', { skip: real && 'uses the stand-in for ssh' }, async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = async (...args) => promisify(execFile)(process.execPath, [CLI, ...args], { env: { ...process.env, ICARUS_HOME: home.dir, ICARUS_SSH_BIN: fakeSsh(home.dir) } })
    .then(done => ({ code: 0, out: done.stdout + done.stderr }), error => ({ code: error.code, out: error.stdout + error.stderr }))
  const bad = await run('add', 'x', '-oProxyCommand=id')
  assert.notEqual(bad.code, 0)
  assert.equal((await run('add', 'local', 'a@b')).code, 1)
  const added = await run('add', 'box', 'nowhere')
  assert.match(added.out, /No access to box[^]*Added box all the same[^]*icarus-computer-use remove box/)
  assert.match((await run('computers')).out, /box {2}ssh nowhere/)
  assert.match((await run('remove', 'box')).out, /Removed box/)
  assert.doesNotMatch((await run('computers')).out, /box/)
})

// Where the script looks besides the PATH it is given.
const installedHere = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'].some(folder => existsSync(path.join(folder, 'icarus-computer-use')))

test('a computer without ICARUS is said to be without it', { skip: (real && 'uses the stand-in for ssh') || (installedHere && 'ICARUS is installed on this computer') }, async () => {
  const bare = tempHome()
  const env = { ...process.env, HOME: bare.dir, PATH: '/usr/bin:/bin', ICARUS_HOME: bare.dir, ICARUS_SSH_BIN: fakeSsh(bare.dir) }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const said = spawnSync(process.execPath, [CLI, 'add', `bare${attempt}`, 'me@bare.example'], { env, encoding: 'utf8', timeout: 30_000 })
    assert.match(said.stdout + said.stderr, /ICARUS is not installed on bare\d/)
  }
})
