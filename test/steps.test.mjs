// Several steps in one call, a second look that says only what changed, waiting, and proof of being done.
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { findBrowser } from '../dist/machines/browser.js'
import { observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const skip = findBrowser() ? false : 'no browser installed (set ICARUS_BROWSER_PATH)'

const filler = Array.from({ length: 40 }, (_, i) => `<p>Line ${i + 1} of the terms that never change.</p>`).join('')
const PAGES = {
  '/form': `<h1>Order</h1><form action="/done">
    <label>Name <input name="name"></label><label>City <input name="city"></label>
    <label>Size <select name="size"><option>Small</option><option>Large</option></select></label>
    <label><input type="checkbox" name="gift"> Gift</label><button>Show summary</button></form>`,
  '/done': (request, response, url) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(`<p>Received ${[...url.searchParams].map(([k, v]) => `${k}=${v}`).join(' ')}</p>`)
  },
  '/counter': `<button onclick="n.textContent=1+Number(n.textContent)">Add one</button><p id="n">0</p>${filler}`,
  '/late': `<p id="s">Working</p><script>setTimeout(() => { s.textContent = 'Report ready' }, 2000)</script>`,
  '/save': `<label>Note <input id="note"></label><button onclick="out.textContent='Saved: '+note.value">Save</button><p id="out">Nothing saved</p>`,
}

describe('fast steps and proof', { skip }, () => {
  let site, home, agent

  before(async () => {
    site = await serve(PAGES)
    home = tempHome()
    agent = startServer({ env: { ICARUS_HOME: home.dir, ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1', ICARUS_APPROVAL_WAIT: '0' } })
    await agent.start()
  })

  after(async () => {
    await agent?.close()
    await site?.close()
    await sleep(500)
    home?.remove()
  })

  const open = async page => {
    const view = (await agent.call('machines', { action: 'open', url: `${site.base}${page}` })).text
    return { view, window: /\b(b\d+)\b/.exec(view)[1] }
  }
  const act = (view, actions) => agent.call('act', { observation: observationId(view), actions })
  const task = args => agent.call('task', args)

  it('fills a form in five steps with one request and one answer', async () => {
    const { view } = await open('/form')
    const reply = await act(view, [
      { do: 'type', ref: ref(view, 'textbox', '"Name"'), text: 'Ada' },
      { do: 'type', ref: ref(view, 'textbox', '"City"'), text: 'Berlin' },
      { do: 'select', ref: ref(view, 'combobox'), value: 'Large' },
      { do: 'check', ref: ref(view, 'checkbox') },
      { do: 'click', ref: ref(view, '"Show summary"') },
    ])
    assert.equal(reply.isError, false, reply.text)
    assert.match(reply.text, /All 5 steps done/)
    assert.match(reply.text, /name=Ada city=Berlin size=Large gift=on/)
  })

  it('stops at an impossible third step, says so, and runs nothing after it', async () => {
    const { view, window } = await open('/form')
    const reply = await act(view, [
      { do: 'type', ref: ref(view, 'textbox', '"Name"'), text: 'Ada' },
      { do: 'type', ref: ref(view, 'textbox', '"City"'), text: 'Berlin' },
      { do: 'select', ref: ref(view, 'combobox'), value: 'Enormous' },
      { do: 'check', ref: ref(view, 'checkbox') },
      { do: 'click', ref: ref(view, '"Show summary"') },
    ])
    assert.equal(reply.isError, true, reply.text)
    assert.match(reply.text, /Stopped at step 3 of 5/)
    assert.match(reply.text, /Steps 1–2 ran/)
    const now = (await agent.call('observe', { window })).text
    assert.match(now, /Order/)
    assert.match(now, /"Name".*Ada/)
    assert.doesNotMatch(now, /checkbox[^\n]*\bchecked\b/)
  })

  it('answers a second look with only the change, at least 80% shorter', async () => {
    const { view, window } = await open('/counter')
    await act(view, [{ do: 'click', ref: ref(view, '"Add one"') }])
    const full = (await agent.call('observe', { window })).text
    await act(full, [{ do: 'click', ref: ref(full, '"Add one"') }])
    const changes = (await agent.call('observe', { window, since: observationId(full) })).text
    assert.match(changes, /2/)
    assert.ok(changes.length <= full.length * 0.2, `${changes.length} of ${full.length} characters:\n${changes}`)
  })

  it('returns from a wait soon after the text appears', async () => {
    const { window } = await open('/late')
    const started = Date.now()
    const reply = await agent.call('wait_for', { window, text: 'Report ready', timeout_ms: 15_000 })
    const took = Date.now() - started
    assert.equal(reply.isError, false, reply.text)
    assert.ok(took >= 1000 && took < 3500, `${took} ms for a text that appears after 2000 ms`)
  })

  it('refuses to finish a task that was not done, then accepts the proof', async () => {
    const { view, window } = await open('/save')
    const begun = await task({ action: 'begin', goal: 'Save the note "milk"', done_when: [{ window, text: 'Saved: milk' }] })
    assert.equal(begun.isError, false, begun.text)
    const early = await task({ action: 'finish' })
    assert.equal(early.isError, true)
    assert.match(early.text, /Saved: milk/)
    await act(view, [{ do: 'type', ref: ref(view, 'textbox', '"Note"'), text: 'milk' }, { do: 'click', ref: ref(view, '"Save"') }])
    const done = await task({ action: 'finish' })
    assert.equal(done.isError, false, done.text)
    assert.match(done.text, /finished/)
    assert.match((await agent.call('receipts')).text, /Saved: milk/)
  })

  it('refuses a proof taken before the last step', async () => {
    const { window } = await open('/save')
    await task({ action: 'begin', goal: 'Save another note' })
    const before = (await agent.call('observe', { window })).text
    await act(before, [{ do: 'click', ref: ref(before, '"Save"') }])
    const stale = await task({ action: 'finish', proof: { observation: observationId(before), text: 'Nothing saved' } })
    assert.equal(stale.isError, true, stale.text)
    assert.match(stale.text, /out of date/)
  })

  it('ends a task at its step limit as not finished', async () => {
    const { view, window } = await open('/counter')
    await task({ action: 'begin', goal: 'Count to five', done_when: [{ window, text: 'never there' }], limits: { steps: 2 } })
    const button = ref(view, '"Add one"')
    const reply = await act(view, Array.from({ length: 5 }, () => ({ do: 'click', ref: button })))
    assert.equal(reply.isError, true, reply.text)
    assert.match(reply.text, /not finished/)
    const finish = await task({ action: 'finish' })
    assert.equal(finish.isError, true)
  })

  it('ends a task at its time limit as not finished', async () => {
    const { view, window } = await open('/counter')
    await task({ action: 'begin', goal: 'Too slow', done_when: [{ window, text: 'never there' }], limits: { minutes: 0.05 } })
    await sleep(3300)
    const reply = await act(view, [{ do: 'click', ref: ref(view, '"Add one"') }])
    assert.equal(reply.isError, true, reply.text)
    assert.match(reply.text, /time|minutes|not finished/)
  })
})
