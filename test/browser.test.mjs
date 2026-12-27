import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Store } from '../dist/core/store.js'
import { findBrowser } from '../dist/machines/browser.js'
import { observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const skip = findBrowser() ? false : 'no browser installed (set ICARUS_BROWSER_PATH)'
const env = home => ({ ICARUS_HOME: home, ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1', ICARUS_APPROVAL_WAIT: '0' })

const log = []
const pages = {
  '/form': `<h1>Order form</h1><form action="/done">
    <label>Name <input name="n"></label>
    <label>Size <select name="s"><option>Small</option><option>Large</option></select></label>
    <label><input type="checkbox" name="t" value="yes"> Terms</label>
    <label>Date <input type="date" name="d"></label>
    <button>Check order</button></form>
    <a href="/other" target="_blank">Open new tab</a>
    <iframe srcdoc="<button onclick=&quot;this.textContent='framed clicked'&quot;>In frame</button>"></iframe>`,
  '/done': (request, response, url) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<p>Got ${[...url.searchParams].map(([k, v]) => `${k}=${v}`).join(' ')}</p>`)
  },
  '/other': `<p>Other page</p><button onclick="this.textContent='other clicked'">Other button</button>`,
  '/hidden': `<div style="display:none"><button onclick="fetch('/log?i=hidden-delete')">Delete account</button></div>
    <button style="visibility:hidden" onclick="fetch('/log?i=invisible-delete')">Delete account</button>
    <button onclick="fetch('/log?i=cancel')">Cancel</button>`,
  '/vanish': `<button id="a" onclick="fetch('/log?i=go')">Proceed</button><p>Ready</p>
    <script>setTimeout(() => { document.getElementById('a').remove(); document.querySelector('p').textContent = 'Removed' }, 1500)</script>`,
  '/swap': `<ul><li>Apples <button onclick="fetch('/log?i=apples-'+this.parentNode.firstChild.textContent.trim())">Pick</button></li>
    <li>Pears <button onclick="fetch('/log?i=pears-'+this.parentNode.firstChild.textContent.trim())">Pick</button></li></ul><p id="s">Before</p>
    <script>setTimeout(() => { const [a, b] = document.querySelectorAll('li'); const t = a.firstChild.textContent; a.firstChild.textContent = b.firstChild.textContent; b.firstChild.textContent = t; document.getElementById('s').textContent = 'Swapped' }, 1500)</script>`,
  '/keys': `<label>Note <input id="n"></label><p id="out">none</p>
    <div role="listbox" aria-label="Rows" tabindex="0" style="height:100px;overflow:auto">${Array.from({ length: 60 }, (_, i) => `<div role="option">Row ${i}</div>`).join('')}</div>
    <p id="pos">top</p>
    <script>
    document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); document.getElementById('out').textContent = 'shortcut seen' } })
    const list = document.querySelector('[role=listbox]'); list.addEventListener('scroll', () => { document.getElementById('pos').textContent = list.scrollTop > 20 ? 'scrolled down' : 'top' })
    </script>`,
  '/login': (request, response) => {
    const signed = /session=alive/.test(request.headers.cookie ?? '')
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(signed ? '<p>Welcome back</p>' : `<p>Signed out</p><button onclick="document.cookie='session=alive; Max-Age=3600; path=/'; location.reload()">Remember me</button>`)
  },
  '/files': `<a href="/report" download>Get report</a>
    <label>Attach <input type="file" id="f"></label><p id="got">nothing attached</p>
    <script>document.getElementById('f').onchange = async e => { const f = e.target.files[0]; document.getElementById('got').textContent = 'attached ' + f.name + ' saying ' + await f.text() }</script>`,
  '/report': (request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' })
    response.end('quarterly numbers')
  },
  '/log': (request, response, url) => { log.push(url.searchParams.get('i')); response.writeHead(204); response.end() },
  '/opener': (request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<p>Opener ready</p><button onclick="window.open('http://localhost:${request.socket.localPort}/other', 'o', 'width=300,height=200')">Open elsewhere</button>`)
  },
  '/plain-secret': `<label>Password <input type="password" value="alpha-hidden-1"></label><label>Name <input value="shown-name"></label>`,
  '/shadow-secret': `<p>Settings</p><div id="host"></div>
    <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<label>API key <input value="bravo-hidden-2"></label>'</script>`,
  '/framed-secret': `<p>Checkout</p><iframe srcdoc="<label>Card number <input value=&quot;charlie-hidden-3&quot;></label>"></iframe>`,
  '/turns-secret': `<button onclick="f.type = 'password'">Hide it</button><label>Phrase <input id="f" value="delta-shown-4"></label>`,
  '/remove': `<form action="/log"><label>Folder <input name="i" value="keep"></label><button>Delete everything</button></form>`,
}

describe('browser', { skip, concurrency: false }, () => {
  let site
  let home
  let agent

  const open = async page => {
    const reply = await agent.call('machines', { action: 'open', url: site.base + page })
    assert.equal(reply.isError, false, reply.text)
    return reply.text
  }
  const window_ = text => /\b(b\d+)\b/.exec(text)[1]
  const act = (text, ...actions) => agent.call('act', { observation: observationId(text), actions })

  before(async () => {
    site = await serve(pages)
    home = tempHome()
    agent = startServer({ env: env(home.dir) })
    await agent.start()
  })
  after(async () => {
    await agent?.close()
    await site?.close()
    home?.remove()
  })

  it('reads a page as text and submits a form with a list, a tick box and a date', async () => {
    const view = await open('/form')
    assert.match(view, /heading "Order form"/)
    const filled = await act(view,
      { do: 'type', ref: ref(view, 'textbox', 'Name'), text: 'Zoë 🎉' },
      { do: 'select', ref: ref(view, 'combobox', 'Size'), value: 'Large' },
      { do: 'check', ref: ref(view, 'checkbox', 'Terms') },
      { do: 'set', ref: ref(view, 'textbox', 'Date'), value: '2027-03-09' })
    assert.equal(filled.isError, false, filled.text)
    const sent = await act(filled.text, { do: 'click', ref: ref(view, 'button', 'Check order'), effect: 'navigate' })
    assert.equal(sent.isError, false, sent.text)
    await agent.call('wait_for', { window: window_(view), text: 'Got' })
    const shown = await agent.call('observe', { window: window_(view) })
    assert.match(shown.text, /n=Zoë 🎉 s=Large t=yes d=2027-03-09/)
  })

  it('works inside an embedded frame and in a new tab', async () => {
    const view = await open('/form')
    const framed = await act(view, { do: 'click', ref: ref(view, 'In frame') })
    assert.match(framed.text, /framed clicked/)
    const tab = await act(framed.text, { do: 'click', ref: ref(view, 'Open new tab') })
    assert.match(tab.text, /A new tab opened: (b\d+)/, tab.text)
    const id = /A new tab opened: (b\d+)/.exec(tab.text)[1]
    const other = await agent.call('observe', { window: id })
    const clicked = await act(other.text, { do: 'click', ref: ref(other.text, 'Other button') })
    assert.match(clicked.text, /other clicked/)
  })

  it('clicks Cancel, not the hidden Delete account buttons before it', async () => {
    log.length = 0
    const view = await open('/hidden')
    assert.doesNotMatch(view, /Delete account/)
    const reply = await act(view, { do: 'click', ref: ref(view, 'Cancel') })
    assert.equal(reply.isError, false, reply.text)
    await agent.call('wait_for', { window: window_(view), text: 'Cancel' })
    assert.deepEqual(log, ['cancel'])
  })

  it('refuses a stale click on a button that is gone, and says why', async () => {
    log.length = 0
    const view = await open('/vanish')
    const button = ref(view, 'Proceed')
    await agent.call('wait_for', { window: window_(view), text: 'Removed' })
    const reply = await act(view, { do: 'click', ref: button })
    assert.equal(reply.isError, true, reply.text)
    assert.match(reply.text, /no longer there/)
    assert.deepEqual(log, [])
  })

  it('refuses when two same-named buttons changed places', async () => {
    log.length = 0
    const view = await open('/swap')
    const first = ref(view, 'Pick')
    await agent.call('wait_for', { window: window_(view), text: 'Swapped' })
    const reply = await act(view, { do: 'click', ref: first })
    assert.doesNotMatch(reply.text, /needs a person/)
    // Either nothing happens, or the button that now belongs to apples is the one clicked.
    if (reply.isError) assert.deepEqual(log, [])
    else {
      await agent.call('wait_for', { window: window_(view), text: 'Swapped' })
      assert.equal(log.length, 1)
      assert.match(log[0], /-Apples$/)
    }
  })

  it('types accents and emoji, presses a shortcut and scrolls a list', async () => {
    const view = await open('/keys')
    const reply = await act(view,
      { do: 'type', ref: ref(view, 'textbox', 'Note'), text: 'déjà vu ✨ 漢字' },
      { do: 'press', key: process.platform === 'darwin' ? 'cmd+k' : 'ctrl+k' },
      { do: 'scroll', ref: ref(view, 'listbox', 'Rows'), direction: 'down', amount: 5 })
    assert.equal(reply.isError, false, reply.text)
    assert.match(reply.text, /déjà vu ✨ 漢字/)
    const after_ = await agent.call('wait_for', { window: window_(view), text: 'scrolled down' })
    assert.equal(after_.isError, false, after_.text)
    const all = await agent.call('observe', { window: window_(view) })
    assert.match(all.text, /shortcut seen/)
  })

  it('downloads a file and uploads a file', async () => {
    const view = await open('/files')
    const got = await act(view, { do: 'click', ref: ref(view, 'Get report') })
    let text = got.text
    for (let i = 0; i < 20 && !/report\.txt/.test(text.split('observation')[0]); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      text = (await agent.call('observe', { window: window_(view) })).text
    }
    const saved = /(\S*downloads\S*report[^\s,;]*\.txt)/.exec(text)?.[1]
    assert.ok(saved, `the saved path is told:\n${text}`)
    assert.equal(readFileSync(saved, 'utf8'), 'quarterly numbers')

    const source = path.join(home.dir, 'mine.txt')
    writeFileSync(source, 'hello upload')
    const fresh = await agent.call('observe', { window: window_(view) })
    const upload = { do: 'upload', ref: ref(fresh.text, 'Attach'), path: source }
    const asked = await act(fresh.text, upload)
    assert.equal(asked.isError, true)
    assert.match(asked.text, /needs a person \(request #(\d+)\)/)
    assert.match(asked.text, /gives a file to the other side/)
    const store = new Store(path.join(home.dir, 'journal.db'))
    assert.ok(store.decide(Number(/request #(\d+)/.exec(asked.text)[1]), 'granted'))
    store.close()
    const again = await agent.call('observe', { window: window_(view) })
    const sent = await act(again.text, { ...upload, ref: ref(again.text, 'Attach') })
    assert.equal(sent.isError, false, sent.text)
    const shown = await agent.call('wait_for', { window: window_(view), text: 'attached mine.txt saying hello upload' })
    assert.equal(shown.isError, false, shown.text)
  })

  it('never shows what a secret field holds: on the page, in a shadow root, in a frame', async () => {
    for (const [page, secret] of [['/plain-secret', 'alpha-hidden-1'], ['/shadow-secret', 'bravo-hidden-2'], ['/framed-secret', 'charlie-hidden-3']]) {
      const view = await open(page)
      assert.match(view, /password .*value hidden/, view)
      assert.ok(!view.includes(secret), view)
    }
    const before_ = await open('/turns-secret')
    assert.match(before_, /delta-shown-4/)
    const after_ = await act(before_, { do: 'click', ref: ref(before_, 'Hide it') })
    const shown = await agent.call('observe', { window: window_(before_) })
    assert.match(shown.text, /password "Phrase".*value hidden/, shown.text)
    assert.ok(!shown.text.includes("delta-shown-4"), shown.text)
  })

  it('asks a person before Enter sends a form that deletes, though the look did not read the form', async () => {
    log.length = 0
    const view = await open('/remove')
    const reply = await act(view, { do: 'press', ref: ref(view, 'textbox', 'Folder'), key: 'Enter' })
    assert.equal(reply.isError, true, reply.text)
    assert.match(reply.text, /needs a person/)
    assert.deepEqual(log, [])
  })

  it('remembers its own sign-ins after a restart, in its own profile', async () => {
    const view = await open('/login')
    const done = await act(view, { do: 'click', ref: ref(view, 'Remember me') })
    assert.equal(done.isError, false, done.text)
    await agent.call('wait_for', { window: window_(view), text: 'Welcome back' })
    await agent.close()
    agent = startServer({ env: env(home.dir) })
    await agent.start()
    assert.match(await open('/login'), /Welcome back/)
  })

  it('finishes a task whatever else is open, and reads nothing it was not allowed to', async () => {
    const text = await open('/opener')
    const acted = await act(text, { do: 'click', ref: ref(text, 'Open elsewhere') })
    assert.equal(acted.isError, false, acted.text)
    assert.match((await agent.call('machines', {})).text, /localhost/, 'a window of a site nobody allowed is open')
    await agent.call('task', { action: 'begin', goal: 'see the opener', done_when: [{ text: 'Opener ready' }, { gone: 'Other page' }] })
    const look = await agent.call('observe', { window: window_(text) })
    const done = await agent.call('task', { action: 'finish', proof: { observation: observationId(look.text), text: 'Opener ready' } })
    assert.equal(done.isError, false, done.text)
    // Named, it is asked about like any look, and without a yes it proves nothing.
    await agent.call('task', { action: 'begin', goal: 'see the other site', done_when: [{ window: 'localhost', text: 'Other page' }] })
    const refused = await agent.call('task', { action: 'finish' })
    assert.equal(refused.isError, true, refused.text)
  })
})
