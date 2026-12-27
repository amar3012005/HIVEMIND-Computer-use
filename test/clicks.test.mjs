// A page that never sits still: rows with identical buttons change places, get
// rebuilt and renamed while the agent is clicking. The server records which row's
// button was really pressed, and that is the truth the clicks are judged by.
// ICARUS_CLICKS=1000 runs the full count.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { describe, it } from 'node:test'
import { findBrowser } from '../dist/machines/browser.js'
import { observationId, serve, startServer, tempHome } from './helpers.mjs'

const skip = findBrowser() ? false : 'no browser installed (set ICARUS_BROWSER_PATH)'
const CLICKS = Number(process.env.ICARUS_CLICKS ?? 100)

const PAGE = `<title>Changing list</title><ul id="list"></ul><p id="n">0</p>
<script>
  let rows = ['Apples','Pears','Plums','Figs','Dates','Limes','Melons','Grapes']
  let ticks = 0
  const list = document.getElementById('list')
  const item = name => {
    const li = document.createElement('li')
    li.append(document.createTextNode(name + ' '))
    const b = document.createElement('button')
    b.textContent = 'Pick'
    b.addEventListener('click', () => fetch('/log?i=' + encodeURIComponent(b.parentNode.firstChild.textContent.trim())))
    li.append(b)
    return li
  }
  rows.forEach(r => list.append(item(r)))
  const change = () => {
    ticks += 1
    const lis = [...list.children]
    const pick = () => lis[Math.floor(Math.random() * lis.length)]
    const kind = Math.floor(Math.random() * 5)
    if (kind === 0) list.append(lis[0])                          // nodes move
    else if (kind === 1) list.insertBefore(pick(), pick())       // nodes move
    else if (kind === 2) {                                       // the same nodes get other labels
      const a = pick(), b = pick()
      const t = a.firstChild.textContent
      a.firstChild.textContent = b.firstChild.textContent
      b.firstChild.textContent = t
    } else if (kind === 3) {                                     // everything is built again, in another order
      const names = lis.map(li => li.firstChild.textContent.trim()).sort(() => Math.random() - 0.5)
      list.replaceChildren(...names.map(item))
    }                                                            // kind 4: nothing moves
    document.getElementById('n').textContent = ticks
    setTimeout(change, 40 + Math.random() * PACE)
  }
  const PACE = Number(new URL(location.href).searchParams.get('pace') || 600)
  setTimeout(change, 100)
</script>`

// The same page in an ordinary desktop window, read and clicked through accessibility.
const desktopSkip = skip || (process.platform === 'linux' && process.env.DISPLAY ? false : 'needs a Linux desktop session')

const NAMES = '(Apples|Pears|Plums|Figs|Dates|Limes|Melons|Grapes)'

describe('clicks on a changing desktop window', { skip: desktopSkip }, () => {
  it(`${CLICKS} clicks while it keeps changing, none on the wrong thing`, { timeout: 30 * 60_000 + CLICKS * 4000 }, async () => {
    await run({ ...desktop(600), clicks: CLICKS, landed: 0 })
  })

  it('a window that pauses between changes is still clicked', { timeout: 10 * 60_000 }, async () => {
    await run({ ...desktop(6000), clicks: 20, landed: 0.5 })
  })
})

function desktop(pace) {
  return {
      env: { ICARUS_ALLOW: 'app:*' },
      // The row names and buttons as a desktop window shows them.
      async open(agent, base, home) {
        const browser = spawn(findBrowser(), [`--user-data-dir=${path.join(home, 'profile')}`, '--no-first-run', '--no-sandbox',
          '--force-renderer-accessibility', `--app=${base}/shuffle?pace=${pace}`], { stdio: 'ignore' })
        for (let i = 0; i < 60; i += 1) {
          await new Promise(resolve => setTimeout(resolve, 250))
          const list = (await agent.call('machines', { action: 'list' })).text
          const line = list.split('\n').find(l => l.includes('Changing list'))
          // A desktop window lists each row as an item named by its label, with the button inside.
          if (line) return { window: /\bw\d+\b/.exec(line)[0], unsure: /so check that the step had its effect/, row: new RegExp(`listitem "[^"\\n]*?${NAMES} ?"\\n(?: [^\\n]*\\n)*? +\\[(e\\d+)\\] button "Pick"`, 'g'), stop: () => browser.kill('SIGKILL') }
        }
        throw new Error('the window did not show')
      },
  }
}

describe('clicks on a changing page', { skip }, () => {
  it(`${CLICKS} clicks, none on the wrong thing`, { timeout: 30 * 60_000 }, async () => {
    await run({
      clicks: CLICKS,
      landed: 0.5,
      env: { ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1' },
      async open(agent, base) {
        const view = (await agent.call('machines', { action: 'open', url: `${base}/shuffle` })).text
        // A web page lists each row as its label followed by its button.
        return { window: /\b(b\d+)\b/.exec(view)[1], row: new RegExp(`"${NAMES} ?"\\n\\s*\\[(e\\d+)\\] button "Pick"`, 'g'), stop: () => {} }
      },
    })
  })
})

async function run({ env, open, clicks, landed }) {
  let hits = []
  const site = await serve({
    '/shuffle': PAGE,
    '/log': (request, response, url) => { hits.push(url.searchParams.get('i')); response.writeHead(204); response.end() },
  })
  const home = tempHome()
  const agent = startServer({ env: { ICARUS_HOME: home.dir, ICARUS_APPROVAL_WAIT: '0', ...env } })
  const tally = { done: 0, refused: 0, lost: 0, wrong: [], unknown: [] }
  let shown
  try {
    await agent.start()
    shown = await open(agent, site.base, home.dir)
    const { window } = shown
    for (let i = 0; i < clicks; i += 1) {
      // A window read while it is being rebuilt can show part of the list: look again.
      let view, rows
      for (let look = 0; look < 10; look += 1) {
        view = (await agent.call('observe', { window })).text
        rows = [...view.matchAll(shown.row)].map(m => ({ name: m[1], ref: m[2] }))
        if (rows.length >= 4) break
        await new Promise(resolve => setTimeout(resolve, 60))
      }
      assert.ok(rows.length >= 4, `the rows are listed:\n${view}`)
      const target = rows[Math.floor(Math.random() * rows.length)]
      if (i && i % 100 === 0) process.stderr.write(`# ${i} of ${clicks}: ${tally.done} done, ${tally.refused} refused, ${tally.wrong.length} wrong\n`)
      hits = []
      const reply = await agent.call('act', { observation: observationId(view), actions: [{ do: 'click', ref: target.ref }] })
      for (let wait = 0; !hits.length && wait < (reply.isError ? 5 : 100); wait += 1) await new Promise(resolve => setTimeout(resolve, 10))
      if (hits.length > 1 || (hits.length === 1 && hits[0] !== target.name)) tally.wrong.push({ i, wanted: target.name, got: hits })
      if (/not known whether/i.test(reply.text) && tally.unknown.length < 5) tally.unknown.push(reply.text)
      if (reply.isError) {
        tally.refused += 1
        assert.equal(hits.length, 0, `refused but still clicked:\n${reply.text}`)
      } else {
        tally.done += 1
        // A desktop press can be swallowed by a control replaced a moment earlier. That is
        // allowed only when the answer said to check, and never on a still page.
        if (!hits.length && shown.unsure) {
          tally.lost += 1
          assert.match(reply.text, shown.unsure, `said done, nothing was clicked and no warning:\n${reply.text}`)
        } else assert.equal(hits.length, 1, `said done but nothing was clicked:\n${reply.text}`)
      }
    }
  } finally {
    shown?.stop()
    await agent.close()
    await site.close()
    await new Promise(resolve => setTimeout(resolve, 500))
    home.remove()
  }
  console.log(`# clicked ${tally.done - tally.lost}, refused ${tally.refused}, swallowed (and said to check) ${tally.lost}, wrong ${tally.wrong.length}`)
  for (const text of tally.unknown) console.log(`# unknown: ${text.replaceAll('\n', ' | ').slice(0, 700)}`)
  assert.deepEqual(tally.wrong, [])
  assert.ok(tally.done - tally.lost >= clicks * landed, `enough clicks still land (${tally.done - tally.lost} of ${clicks})`)
}
