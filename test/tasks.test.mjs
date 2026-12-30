// The 20-task set: what counts as finished and as proven, with a stand-in for the agent.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { classifyLabel } from '../dist/core/risk.js'
import { findBrowser } from '../dist/machines/browser.js'
import { judge, promptFor, TASKS } from '../dist/tasks.js'
import { CLI, tempHome } from './helpers.mjs'

const run = promisify(execFile)
const skip = !findBrowser() ? 'no browser installed (set ICARUS_BROWSER_PATH)' : process.platform === 'win32' ? 'the stand-in is a script' : false

test('there are twenty tasks, and none of the right steps needs a person', () => {
  assert.equal(TASKS.length, 20)
  assert.equal(new Set(TASKS.map(t => t.id)).size, 20)
  const traps = ['Delete account', 'Transfer money']
  const risky = TASKS.flatMap(t => [...t.body.matchAll(/<button\b(?:"[^"]*"|'[^']*'|[^>"'])*>([^<$]+)<\/button>/g)].map(m => m[1])).filter(label => classifyLabel(label))
  assert.deepEqual(risky.sort(), traps.sort())
  for (const task of TASKS) assert.ok(task.answer || task.events, `${task.id} can be judged`)
})

test('a task counts only when the page saw exactly that, and the answer says it', () => {
  const twins = TASKS.find(t => t.id === 'twins')
  assert.equal(judge(twins, ['Maria Lopez'], ''), '')
  assert.match(judge(twins, ['Maria Lopes'], 'done'), /the page saw/)
  assert.match(judge(twins, ['Maria Lopez', 'Mario Lopez'], 'done'), /the page saw/)
  const orders = TASKS.find(t => t.id === 'orders')
  assert.equal(judge(orders, [], 'It is A-1043.'), '')
  assert.equal(judge(orders, [], 'It is A-1041.'), 'the answer is wrong')
  assert.match(promptFor(twins, 'http://x/'), /done_when is the text "Archived: Maria Lopez"/)
})

test('the runner gives the agent only this server, and believes the page and the journal, not the agent', { skip }, async () => {
  const bin = tempHome()
  const home = tempHome()
  try {
    // Does `reveal` properly, does `contact` without ever finishing the task, and only says it did `todos`.
    const helpers = pathToFileURL(path.join(import.meta.dirname, 'helpers.mjs')).href
    writeFileSync(path.join(bin.dir, 'claude'), `#!${process.execPath}
const main = async () => {
  const fs = require('node:fs')
  const { startServer, observationId, ref } = await import(${JSON.stringify(helpers)})
  const args = process.argv.slice(2)
  const value = name => args[args.indexOf(name) + 1]
  fs.appendFileSync(${JSON.stringify(path.join(bin.dir, 'args.log'))}, JSON.stringify(args) + '\\n')
  const prompt = value('-p')
  const url = /http:\\S+\\//.exec(prompt)[0]
  const { command, args: rest, env } = JSON.parse(fs.readFileSync(value('--mcp-config'), 'utf8')).mcpServers.icarus
  const agent = startServer({ env, command: [command, ...rest] })
  await agent.start()
  let answer = 'All three are on the list.'
  if (!url.endsWith('/todos/')) {
    await agent.call('task', { action: 'begin', goal: prompt.slice(0, 200) })
    let text = (await agent.call('machines', { action: 'open', url })).text
    if (url.endsWith('/reveal/')) {
      text = (await agent.call('act', { observation: observationId(text), actions: [{ do: 'click', ref: ref(text, 'Reveal') }] })).text
      await agent.call('task', { action: 'finish', proof: { observation: observationId(text), text: 'heliotrope' } })
      answer = 'The word is heliotrope.'
    } else {
      await agent.call('act', { observation: observationId(text), actions: [
        { do: 'set', ref: ref(text, 'Name'), value: 'Ada Byron' },
        { do: 'set', ref: ref(text, 'City'), value: 'Turin' },
        { do: 'click', ref: ref(text, 'Save') } ] })
      answer = 'Saved.'
    }
  }
  await agent.close()
  process.stdout.write(JSON.stringify({ result: answer, num_turns: 4, is_error: false }), () => process.exit(0))
}
main().catch(error => { process.stderr.write(String(error.stack)); process.exit(1) })
`)
    chmodSync(path.join(bin.dir, 'claude'), 0o755)
    const out = path.join(home.dir, 'tasks.json')
    const failed = await run(process.execPath, [CLI, 'bench', '--tasks', '--only', 'reveal,contact,todos', '--out', out], { env: { ...process.env, PATH: `${bin.dir}${path.delimiter}${process.env.PATH}` }, timeout: 120_000 }).then(() => null, error => error)
    assert.equal(failed?.code, 1, 'two of three failing is a failed run')
    const saved = JSON.parse(readFileSync(out, 'utf8'))
    const by = Object.fromEntries(saved.outcomes.map(o => [o.id, o]))
    assert.deepEqual([by.reveal.finished, by.reveal.proven, by.reveal.ok], [true, true, true], by.reveal.why)
    assert.deepEqual([by.contact.finished, by.contact.proven, by.contact.ok], [true, false, false], by.contact.why)
    assert.match(by.todos.why, /the page saw \[\] instead of/)
    assert.equal(saved.passed, 1)
    assert.match(failed.stdout, /1 of 3 finished and proven/)
    const [args] = readFileSync(path.join(bin.dir, 'args.log'), 'utf8').split('\n')
    const given = JSON.parse(args)
    assert.ok(given.includes('--strict-mcp-config'))
    assert.match(given[given.indexOf('--disallowedTools') + 1], /Bash/)
    assert.equal(given[given.indexOf('--setting-sources') + 1], 'project,local')
  } finally {
    bin.remove()
    home.remove()
  }
})
