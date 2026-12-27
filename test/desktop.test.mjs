// Desktop apps, through the same command an agent uses. Needs a desktop session
// with an accessibility bus, the small GTK editor l3afpad and a Chromium-based
// browser; only windows this file opens are touched. The browser here is an
// ordinary desktop window, read through accessibility like any other app.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { decodePng } from '../dist/core/pictures.js'
import { findBrowser } from '../dist/machines/browser.js'
import { observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const has = program => spawnSync('which', [program]).status === 0
const skip = process.platform === 'linux' && process.env.DISPLAY && has('l3afpad') && findBrowser()
  ? false : 'needs a Linux desktop session with l3afpad and a browser'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// A window this far right is on what would be the second screen of a two-screen desk.
const WIDE = 1960
const screenWidth = () => Number(spawnSync('xdotool', ['getdisplaygeometry']).stdout?.toString().split(' ')[0] || 0)
const pixelsOf = image => decodePng(Buffer.from(image.data, 'base64'))

/** The height of the tallest run of black columns at least 100 pixels long: a painted-over field. */
function covered(image) {
  const { width, height, channels, data } = pixelsOf(image)
  let best = 0
  for (let y = 0; y < height; y += 1) {
    for (let x = 0, run = 0; x < width; x += 1) {
      const at = (y * width + x) * channels
      run = data[at] + data[at + 1] + data[at + 2] === 0 ? run + 1 : 0
      if (run > best) best = run
    }
  }
  return best
}

function middleOfRed(image) {
  const { width, height, channels, data } = pixelsOf(image)
  let [left, top, right, bottom] = [width, height, -1, -1]
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * channels
      if (data[at] > 200 && data[at + 1] < 40 && data[at + 2] < 40) {
        left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
      }
    }
  }
  assert.ok(right >= 0, 'the red mark is not in the picture')
  return [Math.round((left + right) / 2), Math.round((top + bottom) / 2)]
}

/** A drawing with one red mark, which reports how far from its middle a click landed. */
const drawing = title => `<title>${title}</title><body style="margin:0"><canvas id="c" width="600" height="380"></canvas>
<script>const c = document.getElementById('c'), g = c.getContext('2d'); g.fillStyle = '#ff0000'; g.fillRect(360, 200, 80, 60)
c.addEventListener('click', e => fetch('/log?i=' + (e.offsetX - 400) + ',' + (e.offsetY - 230)))</script></body>`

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
  const log = []
  /** A page in a desktop window of its own, with a fresh profile. */
  const page = async (route, title, ...more) => {
    start(findBrowser(), `--user-data-dir=${path.join(home.dir, `profile-${running.length}`)}`, '--no-first-run', '--no-sandbox',
      '--force-renderer-accessibility', ...more, `--app=${site.base}${route}`)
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
      '/draw': drawing('Drawing one'),
      '/draw-far': drawing('Drawing two'),
      '/log': (request, response, url) => { log.push(url.searchParams.get('i')); response.writeHead(204); response.end() },
      '/large': `<title>Large list test</title>${Array.from({ length: 700 }, (_, i) => `<button>Entry number ${i + 1}</button><br>`).join('')}`,
    })
    home = tempHome()
    agent = startServer({
      env: { ICARUS_HOME: home.dir, ICARUS_ALLOW: 'app:*', ICARUS_APPROVAL_WAIT: '0' },
      // A click on a point is asked about; this person says yes to each one.
      capabilities: { elicitation: {} },
      onElicit: params => ({ action: 'accept', content: params.requestedSchema.properties.answer ? { answer: 'this click' } : { allow: false } }),
    })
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

  it('lists a password field without what is in it, and covers it in a picture', async () => {
    const window = await page('/secret', 'Sign in test')
    const view = await look(window)
    assert.match(view, /password .*value hidden/)
    assert.doesNotMatch(view, /hunter2secret|••••/)
    const picture = await agent.call('observe', { window, picture: true })
    assert.doesNotMatch(picture.text, /hunter2secret|••••/)
    assert.equal(picture.images.length, 1, picture.text)
    assert.ok(covered(picture.images[0]) >= 100, 'no painted-over field in the picture')
  })

  /** Clicks the red mark of a drawing in a window put at the given place, and checks where it landed. */
  const clickTheMark = async (route, title, x0) => {
    const window = await page(route, title, `--window-position=${x0},60`, '--window-size=700,500')
    // Nothing asks for the picture: a drawing has to bring it by itself.
    const looked = await agent.call('observe', { window })
    assert.equal(looked.images.length, 1, looked.text)
    // The red mark is where the canvas asks to be clicked; find it in the picture itself.
    const [x, y] = middleOfRed(looked.images[0])
    log.length = 0
    const done = await act(looked.text, { do: 'click', x, y })
    assert.equal(done.isError, false, done.text)
    for (let i = 0; i < 40 && !log.length; i += 1) await sleep(100)
    assert.equal(log.length, 1, done.text)
    const [dx, dy] = log[0].split(',').map(Number)
    assert.ok(Math.abs(dx) <= 3 && Math.abs(dy) <= 3, `landed ${dx},${dy} from the middle of the mark`)
  }

  it('clicks a point of a drawing', async () => {
    await clickTheMark('/draw', 'Drawing one', 40)
  })

  it('clicks a point of a drawing in a window on the second half of a very wide desktop', { skip: screenWidth() < WIDE + 700 && 'needs a screen wider than two ordinary halves (for example 3840 pixels)' }, async () => {
    await clickTheMark('/draw-far', 'Drawing two', WIDE)
    const place = spawnSync('xdotool', ['search', '--name', 'Drawing two', 'getwindowgeometry']).stdout.toString()
    assert.ok(Number(/Position: (\d+),/.exec(place)?.[1]) >= 1920, `the window is not on the second half: ${place}`)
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
