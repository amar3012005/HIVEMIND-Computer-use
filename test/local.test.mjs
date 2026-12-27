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
