// Pictures and clicks by point, through the same command an agent uses.
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createApp } from '../dist/app.js'
import { cover, decodePng, encodePng } from '../dist/core/pictures.js'
import { textless } from '../dist/core/risk.js'
import { BrowserMachine, findBrowser } from '../dist/machines/browser.js'
import { observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const skip = findBrowser() ? false : 'no browser installed (set ICARUS_BROWSER_PATH)'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const log = []
/** A drawing surface with no text at all, which reports where it is clicked. */
const canvas = (more = '') => `<title>Drawing</title><body style="margin:0"><canvas id="c" width="900" height="500" style="display:block"></canvas>
<script>
const c = document.getElementById('c'), g = c.getContext('2d')
g.fillStyle = '#2255cc'; g.fillRect(100, 100, 200, 120)
c.addEventListener('click', e => { fetch('/log?i=' + e.clientX + ',' + e.clientY); g.fillStyle = '#cc2222'; g.fillRect(e.offsetX - 3, e.offsetY - 3, 6, 6) })
</script>${more}</body>`

const pages = {
  '/draw': canvas(),
  '/changes': canvas(`<script>setTimeout(() => { g.fillStyle = '#119944'; g.fillRect(380, 130, 120, 90) }, 2500)</script>`),
  '/game': `<title>Game</title><body style="margin:0"><canvas width="900" height="500" style="display:block"></canvas>
    <div style="position:absolute;left:100px;top:100px;width:200px;height:60px"><button style="width:100%;height:100%" onclick="fetch('/log?i=deleted')">Delete save</button></div></body>`,
  '/secret': `<title>Sign in</title><body style="margin:0"><canvas width="900" height="300" style="display:block"></canvas>
    <label style="position:absolute;left:40px;top:40px">Password <input id="p" type="password" value="hunter2secret" style="position:absolute;left:100px;top:0;width:220px;height:30px"></label>
    <label style="position:absolute;left:40px;top:100px">API key <input id="k" value="sk-live-aaaaaaaa" style="position:absolute;left:100px;top:0;width:220px;height:30px"></label>
    <div id="host" style="position:absolute;left:40px;top:160px;width:400px;height:40px"></div>
    <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<label>Card number <input value="4111111111111111" style="position:absolute;left:100px;top:0;width:220px;height:30px"></label>'</script></body>`,
  '/plain': `<title>Plain</title><h1>Settings</h1><p>This page says everything it has to say in words, so no picture is needed.</p><button>Save</button>`,
  '/signin': `<title>Sign in here</title><h1>Welcome to your account, please sign in below</h1><form action="/log"><input name="i" type="password" aria-label="Password" value="x" autofocus><button>Sign in</button></form>`,
  '/log': (request, response, url) => { log.push(url.searchParams.get('i')); response.writeHead(204); response.end() },
}

const black = (pixels, x, y) => {
  const at = (y * pixels.width + x) * pixels.channels
  return pixels.data[at] === 0 && pixels.data[at + 1] === 0 && pixels.data[at + 2] === 0
}
const decoded = image => decodePng(Buffer.from(image.data, 'base64'))
const pictureOf = text => /o\d+/.exec(text)[0]

describe('picture files', () => {
  it('reads back what it writes and paints over a part', () => {
    const data = Buffer.alloc(40 * 30 * 4, 200)
    const pixels = { width: 40, height: 30, channels: 4, data }
    cover(pixels, [{ x: -5, y: 10, w: 20, h: 5 }])
    const back = decodePng(encodePng(pixels))
    assert.equal(back.width, 40)
    assert.ok(back.data.equals(data))
    assert.ok(black(back, 0, 12))
    assert.ok(!black(back, 20, 12))
    assert.equal(decodePng(Buffer.from('not a picture')), null)
  })
})

describe('pictures and points in the browser', { skip, concurrency: false }, () => {
  let home
  let agent
  let site

  before(async () => {
    site = await serve(pages)
    home = tempHome()
    agent = startServer({ env: { ICARUS_HOME: home.dir, ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1', ICARUS_APPROVAL_WAIT: '0' } })
    await agent.start()
  })
  after(async () => {
    await agent?.close()
    await site?.close()
    await sleep(300)
    for (let i = 0; i < 20; i += 1) {
      try { home?.remove(); break } catch { await sleep(200) }
    }
  })

  const open = async route => {
    const reply = await agent.call('machines', { action: 'open', machine: 'browser', url: `${site.base}${route}` })
    assert.equal(reply.isError, false, reply.text)
    return reply
  }
  const act = (text, ...actions) => agent.call('act', { observation: observationId(text), actions })

  it('sends a picture by itself for a drawing with no text, and not for a page of text', async () => {
    const drawing = await open('/draw')
    assert.equal(drawing.images.length, 1, drawing.text)
    assert.match(drawing.text, /Picture: \d+×\d+/)
    assert.equal(drawing.images[0].mimeType, 'image/png')
    const words = await open('/plain')
    assert.equal(words.images.length, 0, words.text)
    assert.doesNotMatch(words.text, /Picture:/)
  })

  it('asks a person before a click on an unknown point, and refuses a point without a picture', async () => {
    const words = await open('/plain')
    const none = await act(words.text, { do: 'click', x: 10, y: 10 })
    assert.equal(none.isError, true)
    assert.match(none.text, /has none/)
    const drawing = await open('/draw')
    log.length = 0
    const outside = await act(drawing.text, { do: 'click', x: 5000, y: 10 })
    assert.match(outside.text, /outside the picture/)
    const asked = await act(drawing.text, { do: 'click', x: 150, y: 150 })
    assert.equal(asked.isError, true, asked.text)
    assert.match(asked.text, /point/)
    await sleep(200)
    assert.deepEqual(log, [])
  })

  it('never takes the word of what is under a point to lower the risk', async () => {
    const game = await open('/game')
    log.length = 0
    const asked = await act(game.text, { do: 'click', x: 200, y: 130 })
    assert.equal(asked.isError, true, asked.text)
    assert.match(asked.text, /delete/i)
    await sleep(200)
    assert.deepEqual(log, [])
  })

  it('does not let Enter without a named element sign in unasked', async () => {
    const page = await open('/signin')
    log.length = 0
    const asked = await act(page.text, { do: 'press', key: 'enter' })
    assert.equal(asked.isError, true, asked.text)
    assert.match(asked.text, /sign|log ?in/i)
    await sleep(200)
    assert.deepEqual(log, [])
  })

  it('covers password, key and card fields in the picture, also in a shadow tree', async () => {
    const page = await open('/secret')
    const looked = await agent.call('observe', { window: /\bb\d+\b/.exec(page.text)[0], picture: true })
    const image = looked.images[0]
    assert.ok(image, looked.text)
    const pixels = decoded(image)
    // The middle and the ends of each field, at the places the page puts them.
    for (const top of [40, 100, 160]) {
      for (const x of [146, 250, 355]) assert.ok(black(pixels, x, top + 15), `the field at ${top} shows at ${x}`)
    }
    assert.doesNotMatch(page.text + looked.text, /hunter2secret|sk-live|4111111111111111/)
  })
})

/** A browser machine in this process, with every click on a point already answered yes. */
function direct({ scale = 1 } = {}) {
  const kept = { ...process.env }
  const home = tempHome()
  Object.assign(process.env, { ICARUS_HOME: home.dir, ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1', ICARUS_APPROVAL_WAIT: '0', ICARUS_ASK: '0', ICARUS_CONSOLE_OPEN: '0' })
  const machine = new BrowserMachine()
  const app = createApp({ machines: [machine] })
  const asked = []
  const context = {
    elicit: async (message, choices) => {
      asked.push({ message, choices })
      return { yes: true, choice: choices?.at(-1) }
    },
  }
  return {
    app, machine, asked, context,
    async close() {
      await app.close()
      for (const key of Object.keys(process.env)) if (!(key in kept)) delete process.env[key]
      Object.assign(process.env, kept)
      for (let i = 0; i < 20; i += 1) {
        try { home.remove(); break } catch { await sleep(200) }
      }
    },
  }
}

describe('clicking a point of the picture', { skip, concurrency: false }, () => {
  let site
  let run
  before(async () => {
    site = await serve(pages)
    run = direct()
  })
  after(async () => {
    await run?.close()
    await site?.close()
  })

  const session = () => run.app.session
  const open = async route => {
    const reply = await session().machines({ action: 'open', machine: 'browser', url: `${site.base}${route}` }, run.context)
    assert.ok(!reply.isError, reply.text)
    return reply
  }
  const click = (text, x, y) => session().act({ observation: observationId(text), actions: [{ do: 'click', x, y }] }, run.context)
  const landed = async () => {
    for (let i = 0; i < 30 && !log.length; i += 1) await sleep(50)
    return log.splice(0)
  }

  it('lands where it was aimed, and a yes for every point here is asked only once', async () => {
    log.length = 0
    const first = await open('/draw')
    assert.ok(first.picture, first.text)
    assert.deepEqual([first.picture.width, first.picture.height], [1280, 800])
    const one = await click(first.text, 150, 160)
    assert.ok(!one.isError, one.text)
    assert.ok(one.picture, 'the result of a click by point comes with a new picture')
    assert.deepEqual(await landed(), ['150,160'])
    assert.equal(run.asked.length, 1)
    assert.ok(run.asked[0].choices.length === 2)
    const two = await click(one.text, 700, 400)
    assert.ok(!two.isError, two.text)
    assert.deepEqual(await landed(), ['700,400'])
    assert.equal(run.asked.length, 1, 'the yes for this task covers the next point')
  })

  it('lands where it was aimed on a high-resolution screen', async () => {
    log.length = 0
    const opened = await open('/draw')
    const context = await run.machine.context
    const page = context.pages().findLast(p => p.url().endsWith('/draw'))
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false })
    assert.equal(await page.evaluate(() => devicePixelRatio), 2)
    const looked = await session().observe({ window: /\bb\d+\b/.exec(opened.text)[0], picture: true }, run.context)
    assert.deepEqual([looked.picture.width, looked.picture.height], [1280, 800])
    const done = await click(looked.text, 640, 333)
    assert.ok(!done.isError, done.text)
    assert.deepEqual(await landed(), ['640,333'])
    await cdp.detach()
  })

  it('refuses a point chosen from a picture the window no longer looks like', async () => {
    log.length = 0
    const old = await open('/changes')
    await sleep(3000)
    const refused = await click(old.text, 430, 170)
    assert.equal(refused.isError, true, refused.text)
    assert.match(refused.text, /looks different/)
    assert.ok(refused.picture, 'the refusal carries what is there now')
    await sleep(200)
    assert.deepEqual(log, [])
    const again = await click(refused.text, 430, 170)
    assert.ok(!again.isError, again.text)
    assert.deepEqual(await landed(), ['430,170'])
  })
})

it('judges a window by its page, not by the address bar and notices around it', () => {
  const element = (role, name, parent, actionable = false) => ({ handle: '', role, name, parent, actionable, states: [] })
  const around = [element('window', 'Drawing', -1), element('textbox', 'Address and search bar', 0, true), element('document', 'Drawing', 0), element('link', 'Download Chrome', 0, true)]
  assert.equal(textless({ window: {}, elements: [...around, element('canvas', '', 2)], notes: [] }), true)
  assert.equal(textless({ window: {}, elements: [...around, element('button', 'Save', 2, true)], notes: [] }), false)
})

it('judges a window by what it shows, not by the menus of its app', () => {
  const element = (role, name, parent, actionable = false) => ({ handle: '', role, name, parent, actionable, states: [] })
  const drawing = [element('window', 'Drawing', -1), element('button', 'close window', 0, true), element('menubar', '', -1), element('menuitem', 'Apple', 2, true), element('menuitem', 'File', 2, true)]
  assert.equal(textless({ window: {}, elements: drawing, notes: [] }), true)
  assert.equal(textless({ window: {}, elements: [...drawing, element('button', 'Save', 0, true)], notes: [] }), false)
  // A menu bar that a page draws is part of what the page shows.
  const page = [element('window', 'Editor', -1), element('document', 'Editor', 0), element('menubar', '', 1), element('menuitem', 'Format', 2, true)]
  assert.equal(textless({ window: {}, elements: page, notes: [] }), false)
})
