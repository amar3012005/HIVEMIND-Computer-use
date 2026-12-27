// The desktop machine with a stand-in for the driver, so these run on any system.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createApp } from '../dist/app.js'
import { LocalMachine, reportsLockedScreen } from '../dist/machines/local.js'
import { tempHome } from './helpers.mjs'

/** One window that the driver could read nothing from, and says so as if it had been cut off. */
function empty({ locked }) {
  const machine = new LocalMachine()
  machine.problem = async () => null
  machine.screenLocked = async () => locked
  machine.driver = Promise.resolve({
    callTool: async name => ({
      structuredJson: JSON.stringify(name === 'list_windows'
        ? { windows: [{ pid: 7, window_id: 9, app_name: 'TextEdit', title: 'note.txt', bounds: { x: 0, y: 0, width: 400, height: 300 } }] }
        : { elements: [], observations: [], elements_complete: false }),
    }),
  })
  return machine
}

describe('desktop machine', () => {
  it('knows a locked Mac from what the system reports', () => {
    assert.ok(reportsLockedScreen('<key>CGSSessionScreenIsLocked</key>\n\t\t\t<true/>'))
    assert.ok(!reportsLockedScreen('<key>CGSSessionScreenIsLocked</key>\n\t\t\t<false/>'))
    assert.ok(!reportsLockedScreen('<key>kCGSSessionOnConsoleKey</key>\n\t\t\t<true/>'))
  })

  it('says the screen is locked instead of showing an empty window, and presses nothing', async () => {
    const machine = empty({ locked: true })
    const [window] = await machine.windows()
    await assert.rejects(machine.snapshot(window.id), /screen of this Mac is locked/)
    await assert.rejects(machine.perform(window.id, { do: 'press', key: 'return' }, undefined, undefined), /screen of this Mac is locked/)
    assert.match(await machine.notice(), /Unlock it/)
  })

  it('does not call an empty read a window that was too large', async () => {
    const machine = empty({ locked: false })
    const [window] = await machine.windows()
    const snapshot = await machine.snapshot(window.id)
    assert.equal(snapshot.truncated, undefined)
    assert.match(snapshot.notes.join(' '), /shows no elements/)
  })
})

/** A desktop machine whose driver answers from `reply`, noting what it was asked. */
function driven(reply) {
  const machine = new LocalMachine()
  const asked = []
  machine.problem = async () => null
  machine.screenLocked = async () => false
  machine.platform = 'darwin'
  machine.driver = Promise.resolve({
    callTool: async (name, args) => {
      const sent = typeof args === 'string' ? JSON.parse(args) : args
      asked.push({ name, ...sent })
      return { structuredJson: JSON.stringify(name === 'list_windows'
        ? { windows: [{ pid: 7, window_id: 9, app_name: 'Lists', title: 'Rows', bounds: { x: 100, y: 100, width: 260, height: 250 } }] }
        : reply(name, sent)) }
    },
  })
  return { machine, asked }
}

const bounds = { x: 100, y: 100, width: 260, height: 250 }
/** A list of rows that moves only for the kind of scrolling named. */
function list({ moves }) {
  let top = 130
  return driven((name, args) => {
    if (name === 'scroll') {
      if (moves === (args.x === undefined ? 'keys' : 'wheel')) top -= 60
      return {}
    }
    if (args.include_screenshot) return { window_bounds: bounds, screenshot_width: 520, screenshot_height: 500 }
    return {
      elements: [{ role: 'AXWindow', label: 'Rows', element_index: 0, frame: { x: 100, y: 100, w: 260, h: 250 } }],
      observations: [1, 2, 3, 4].map(n => ({ role: 'AXStaticText', label: `Row number ${n} of the list`, value: `Row number ${n} of the list`, parent_index: 0, frame: { x: 105, y: top + n * 22, w: 198, h: 22 } })),
    }
  })
}

async function scrolled(made) {
  const [window] = await made.machine.windows()
  const snapshot = await made.machine.snapshot(window.id)
  const notes = await made.machine.perform(window.id, { do: 'scroll', direction: 'down', amount: 3 }, undefined, snapshot)
  return { notes, sent: made.asked.filter(call => call.name === 'scroll') }
}

describe('scrolling on a Mac', () => {
  it('turns the wheel over the middle of the window, and sends no keys when that moved it', async () => {
    const { notes, sent } = await scrolled(list({ moves: 'wheel' }))
    assert.deepEqual(notes, [])
    assert.equal(sent.length, 1)
    assert.deepEqual([sent[0].x, sent[0].y], [260, 250])
  })

  it('tries keys when the wheel moved nothing', async () => {
    const { notes, sent } = await scrolled(list({ moves: 'keys' }))
    assert.deepEqual(notes, [])
    assert.deepEqual(sent.map(call => call.x === undefined), [false, true])
  })

  it('takes a row of plain text to say which list to scroll', async () => {
    const made = list({ moves: 'wheel' })
    const [window] = await made.machine.windows()
    const snapshot = await made.machine.snapshot(window.id)
    const row = snapshot.elements.find(e => /^Row number 2 /.test(e.name))
    await made.machine.perform(window.id, { do: 'scroll' }, row, snapshot)
    const [turned] = made.asked.filter(call => call.name === 'scroll')
    assert.deepEqual([turned.x, turned.y], [208, 170])
  })

  it('says that nothing moved', async () => {
    const { notes } = await scrolled(list({ moves: 'neither' }))
    assert.match(notes.join(' '), /Nothing moved/)
  })
})

describe('a read that is whole', () => {
  const answer = (extra) => () => ({ elements: [{ role: 'AXWindow', label: 'Rows', element_index: 0 }], observations: [], ...extra })
  const read = async (extra) => {
    const { machine } = driven(answer(extra))
    const [window] = await machine.windows()
    return (await machine.snapshot(window.id)).truncated
  }

  it('is not called cut off when every counted element came back', async () => {
    assert.equal(await read({ elements_complete: false, truncated: false, total_element_count: 1, returned_element_count: 1 }), undefined)
  })

  it('is called cut off when elements are missing', async () => {
    assert.equal(await read({ elements_complete: false, truncated: false, total_element_count: 9, returned_element_count: 1 }), true)
    assert.equal(await read({ truncated: true }), true)
  })
})

describe('rules on the desktop', () => {
  it('reads the one app that was allowed and refuses every other', async () => {
    const home = tempHome()
    const kept = { ...process.env }
    Object.assign(process.env, { ICARUS_HOME: home.dir, ICARUS_ALLOW: 'app:textedit', ICARUS_ASK: '0' })
    const machine = empty({ locked: false })
    machine.driver = Promise.resolve({
      callTool: async name => ({
        structuredJson: JSON.stringify(name === 'list_windows'
          ? { windows: [{ pid: 7, window_id: 9, app_name: 'TextEdit', title: 'note.txt' }, { pid: 8, window_id: 10, app_name: 'Mail', title: 'Inbox' }] }
          : { elements: [], observations: [], elements_complete: false }),
      }),
    })
    const app = createApp({ machines: [machine] })
    try {
      const [editor, mail] = await machine.windows()
      const allowed = await app.session.observe({ window: editor.id })
      assert.ok(!allowed.isError, allowed.text)
      const refused = await app.session.observe({ window: mail.id })
      assert.equal(refused.isError, true, refused.text)
      assert.match(refused.text, /app mail/i)
    } finally {
      await app.close()
      for (const key of ['ICARUS_HOME', 'ICARUS_ALLOW', 'ICARUS_ASK']) if (key in kept) process.env[key] = kept[key]; else delete process.env[key]
      home.remove()
    }
  })
})
