// Desktop apps, through the same command an agent uses. Needs a desktop session
// with an accessibility bus, the small GTK editor l3afpad and a Chromium-based
// browser; only windows this file opens are touched. The browser here is an
// ordinary desktop window, read through accessibility like any other app.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { findBrowser } from '../dist/machines/browser.js'
import { observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const has = program => spawnSync('which', [program]).status === 0
const skip = process.platform === 'linux' && process.env.DISPLAY && has('l3afpad') && findBrowser()
  ? false : 'needs a Linux desktop session with l3afpad and a browser'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

describe('desktop apps', { skip, concurrency: false }, () => {
  let home
  let agent
  const running = []

  const start = (program, ...args) => {
    const child = spawn(program, args, { stdio: 'ignore' })
    running.push(child)
    return child
  }
  let site
  /** A page in a desktop window of its own, with a fresh profile. */
  const page = async (route, title) => {
    start(findBrowser(), `--user-data-dir=${path.join(home.dir, `profile-${running.length}`)}`, '--no-first-run', '--no-sandbox',
      '--force-renderer-accessibility', `--app=${site.base}${route}`)
    return window_(title)
  }
  const windows = async () => (await agent.call('machines', { action: 'list' })).text
  /** The id of the window whose line has all the words, once it shows. */
  const window_ = async (...words) => {
    let text = ''
    for (let i = 0; i < 60; i += 1) {
      text = await windows()
      const line = text.split('\n').find(l => /\bw\d+\b/.test(l) && words.every(w => l.toLowerCase().includes(w.toLowerCase())))
      if (line) return /\bw\d+\b/.exec(line)[0]
      await sleep(200)
    }
    throw new Error(`no window with ${words.join(' + ')} in:\n${text}`)
  }
  const look = async (window, extra = {}) => {
    const reply = await agent.call('observe', { window, ...extra })
    assert.equal(reply.isError, false, reply.text)
    return reply.text
  }
  const act = (text, ...actions) => agent.call('act', { observation: observationId(text), actions })

  before(async () => {
    site = await serve({
      '/secret': '<title>Sign in test</title><label>Secret word <input type="password" value="hunter2secret"></label><button>Go</button>',
      '/large': `<title>Large list test</title>${Array.from({ length: 700 }, (_, i) => `<button>Entry number ${i + 1}</button><br>`).join('')}`,
    })
    home = tempHome()
    agent = startServer({ env: { ICARUS_HOME: home.dir, ICARUS_ALLOW: 'app:*', ICARUS_APPROVAL_WAIT: '0' } })
    await agent.start()
  })
  after(async () => {
    for (const child of running) child.kill('SIGKILL')
    await agent?.close()
    await site?.close()
    await sleep(500)
    home?.remove()
  })

  it('sees an editor and its file dialog, types, and reports a closed window as gone', async () => {
    const note = path.join(home.dir, 'note.txt')
    writeFileSync(note, 'first line\n')
    start('l3afpad', note)
    const editor = await window_('note.txt', 'l3afpad')
    const view = await look(editor)
    assert.match(view, /textbox/)
    const typed = await act(view, { do: 'type', ref: ref(view, 'textbox'), text: 'added by the agent ✓ ' })
    assert.equal(typed.isError, false, typed.text)
    assert.match(await look(editor), /added by the agent ✓/)

    const opened = await act(await look(editor), { do: 'press', key: 'ctrl+o' })
    assert.equal(opened.isError, false, opened.text)
    // The editor asks about the unsaved text first, in a window of its own.
    const asked = /A new window opened: (w\d+)/.exec(opened.text)?.[1]
    assert.ok(asked, opened.text)
    const question = await look(asked)
    assert.match(question, /Save changes/)
    const answered = await act(question, { do: 'click', ref: ref(question, 'button', '"No"') })
    assert.equal(answered.isError, false, answered.text)
    const dialog = await window_('Open', 'l3afpad')
    const list = await windows()
    assert.match(list, /note\.txt/i)
    const inside = await look(dialog)
    assert.match(inside, /button "(Open|_Open)"/)
    assert.match(inside, /button "(Cancel|_Cancel)"/)
    const closed = await act(inside, { do: 'click', ref: ref(inside, 'button', 'Cancel') })
    assert.equal(closed.isError, false, closed.text)
    await sleep(400)
    const gone = await agent.call('observe', { window: dialog })
    assert.equal(gone.isError, true, gone.text)
    assert.match(gone.text, /gone/)
  })

  it('lists a password field without what is in it', async () => {
    const window = await page('/secret', 'Sign in test')
    const view = await look(window)
    assert.match(view, /password .*value hidden/)
    assert.doesNotMatch(view, /hunter2secret|••••/)
    const picture = await agent.call('observe', { window, picture: true })
    assert.equal(picture.images.length, 0)
    assert.doesNotMatch(picture.text, /hunter2secret/)
  })

  it('keeps a very large window within the limit and says how to see the rest', async () => {
    const window = await page('/large', 'Large list test')
    const view = await look(window)
    assert.ok(view.length < 11_000, `the view is ${view.length} characters`)
    assert.match(view, /part 2|use find/)
    const found = await look(window, { find: 'Entry number 690' })
    assert.match(found, /Entry number 690/)
    assert.ok(found.length < 3000)
  })
})
