// The server is killed while it works. The page counts what really happened, and
// that count is what the record is judged against after a restart.
// ICARUS_KILLS sets how many random moments are tried.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import { findBrowser } from '../dist/machines/browser.js'
import { observationId, ref, serve, startServer, tempHome } from './helpers.mjs'

const skip = findBrowser() ? false : 'no browser installed (set ICARUS_BROWSER_PATH)'
const KILLS = Number(process.env.ICARUS_KILLS ?? 20)

// The click holds the page until the server answers, so a kill in that time
// falls between "about to click" and "clicked".
const SLOW = `<title>Counter</title><button id="add">Add one</button>
<script>
  add.addEventListener('click', () => {
    const request = new XMLHttpRequest()
    request.open('GET', '/add?slow=1', false)
    request.send()
  })
</script>`

const FIVE = `<title>Counters</title>
<p><button>Add to A</button> <button>Add to B</button> <button>Add to C</button> <button>Add to D</button> <button>Add to E</button></p>
<label>Password <input type="password" id="pw"></label>
<script>
  for (const button of document.querySelectorAll('button'))
    button.addEventListener('click', () => fetch('/add?name=' + button.textContent.slice(-1)))
</script>`

const env = dir => ({ ICARUS_HOME: dir, ICARUS_HEADLESS: '1', ICARUS_ALLOW: 'site:127.0.0.1', ICARUS_APPROVAL_WAIT: '0' })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function kill(agent) {
  if (agent.child.exitCode !== null || agent.child.signalCode !== null) return
  const gone = new Promise(resolve => agent.child.once('exit', resolve))
  agent.child.kill('SIGKILL')
  await gone
}

async function openPage(agent, url) {
  const view = (await agent.call('machines', { action: 'open', url })).text
  return /\b(b\d+)\b/.exec(view)[1]
}

function bytes(dir) {
  return readdirSync(dir).filter(name => name.startsWith('journal.db'))
    .map(name => readFileSync(path.join(dir, name)).toString('latin1')).join('')
}

describe('a crash never repeats a step', { skip }, () => {
  it('a click cut off in the middle is unknown, is not sent again, and can be settled', { timeout: 120_000 }, async () => {
    let count = 0
    const site = await serve({
      '/counter': SLOW,
      '/add': (request, response) => { count += 1; setTimeout(() => { response.writeHead(204); response.end() }, 1500) },
    })
    const home = tempHome()
    let agent = startServer({ env: env(home.dir) })
    try {
      await agent.start()
      let window = await openPage(agent, `${site.base}/counter`)
      let view = (await agent.call('observe', { window })).text
      await agent.call('task', { action: 'begin', goal: 'Add one to the counter' })
      agent.call('act', { observation: observationId(view), actions: [{ do: 'click', ref: ref(view, 'button', '"Add one"') }] }).catch(() => {})
      for (let i = 0; !count && i < 500; i += 1) await sleep(10)
      assert.equal(count, 1, 'the click reached the page')
      await kill(agent)

      agent = startServer({ env: env(home.dir) })
      await agent.start()
      const receipts = (await agent.call('receipts')).text
      assert.match(receipts, /Add one.*\[unknown\]/, receipts)
      await sleep(500)
      assert.equal(count, 1, 'nothing was repeated by itself')

      window = await openPage(agent, `${site.base}/counter`)
      view = (await agent.call('observe', { window })).text
      const id = Number(/#(\d+) [^\n]*\[unknown\]/.exec(receipts)[1])
      const again = { observation: observationId(view), actions: [{ do: 'click', ref: ref(view, 'button', '"Add one"') }] }
      const refused = await agent.call('act', again)
      assert.ok(refused.isError, refused.text)
      assert.match(refused.text, new RegExp(`may already have happened \\(receipt #${id}`))
      assert.equal(count, 1)

      const settled = await agent.call('task', { action: 'settle', receipt: id, outcome: 'done' })
      assert.ok(!settled.isError, settled.text)
      view = (await agent.call('observe', { window })).text
      const next = await agent.call('act', { observation: observationId(view), actions: [{ do: 'click', ref: ref(view, 'button', '"Add one"') }] })
      assert.ok(!next.isError, next.text)
      assert.equal(count, 2, 'after settling, the work goes on')
    } finally {
      await agent.close()
      await site.close()
      await sleep(300)
      home.remove()
    }
  })

  it(`${KILLS} kills at random moments: nothing repeats, the record opens every time, no password in it`, { timeout: 10 * 60_000 }, async () => {
    let hits = []
    const site = await serve({
      '/counters': FIVE,
      '/add': (request, response, url) => { hits.push(url.searchParams.get('name')); response.writeHead(204); response.end() },
    })
    const home = tempHome()
    const secret = 'correct-horse-9314'
    const approve = { capabilities: { elicitation: {} }, onElicit: () => ({ action: 'accept', content: { allow: true } }) }
    const names = ['A', 'B', 'C', 'D', 'E']
    const tally = { unknown: 0, done: 0 }
    let agent
    try {
      let span = 1500
      for (let round = 0; round <= KILLS; round += 1) {
        agent = startServer({ env: env(home.dir), ...approve })
        await agent.start()
        const receipts = await agent.call('receipts', { last: 100 })
        assert.ok(!receipts.isError, receipts.text)
        assert.ok(!receipts.text.includes(secret), 'no password in the receipts')
        if (round === KILLS) break
        const state = await agent.call('task', { action: 'state' })
        // Whatever the last round left open is looked at and settled, as an agent would.
        const open = [...state.text.matchAll(/#(\d+) [^;\n]+? in "/g)].map(m => Number(m[1]))
        const window = await openPage(agent, `${site.base}/counters`)
        let view = (await agent.call('observe', { window })).text
        for (const id of open) {
          const settled = await agent.call('task', { action: 'settle', receipt: id, outcome: 'done' })
          assert.ok(!settled.isError, settled.text)
          tally.unknown += 1
        }
        hits = []
        await agent.call('task', { action: 'begin', goal: `Round ${round}` })
        const actions = [
          { do: 'type', ref: ref(view, 'password'), text: secret },
          ...names.map(name => ({ do: 'click', ref: ref(view, 'button', `"Add to ${name}"`) })),
        ]
        const started = Date.now()
        let answered = false
        const running = agent.call('act', { observation: observationId(view), actions })
          .then(reply => { answered = true; span = Date.now() - started; return reply }).catch(() => null)
        // The first round runs to the end, to learn how long a full run takes.
        if (round === 0) {
          const reply = await running
          assert.ok(reply && !reply.isError, reply?.text)
        } else {
          await Promise.race([running, sleep(Math.random() * span)])
        }
        if (answered) tally.done += 1
        await kill(agent)
        await sleep(250)
        const counts = names.map(name => hits.filter(hit => hit === name).length)
        assert.ok(counts.every(n => n <= 1), `no click twice: ${counts}`)
        // Order: a later button is never pressed without the ones before it (a lost
        // request at the very end is possible, a hole in the middle is not).
        assert.ok(hits.join('') === names.slice(0, hits.length).join(''), `in order: ${hits}`)
      }
      assert.ok(!bytes(home.dir).includes(secret), 'no password in the journal file')
      console.log(`# ${KILLS} rounds: ${tally.done} ran to the end, ${tally.unknown} steps left unknown and settled`)
    } finally {
      if (agent) await agent.close()
      await site.close()
      await sleep(300)
      home.remove()
    }
  })
})
