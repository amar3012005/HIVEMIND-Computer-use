// The decision model is called from outside the desktop, so no key ever enters it.
// Inside: the worker prints one question line and waits for the answer on its input.
// Outside: the host that leased the desktop reads the line, asks the model and writes back.
import { createInterface } from 'node:readline'

export const DECIDE_MARK = '__HM_DECIDE__'

const text = (value, limit) => String(value ?? '').slice(0, limit)

/** Only what choosing a control needs: never the value typed into a field. */
function question({ plan, candidates }) {
  return {
    plan: { objective: text(plan?.objective, 500), decisionInstruction: text(plan?.decisionInstruction, 500) },
    candidates: (candidates ?? []).slice(0, 100).map(c => ({
      id: c.id, role: text(c.role, 80), name: text(c.name, 180), text: text(c.text, 180), href: text(c.href, 300), disabled: c.disabled === true,
    })),
  }
}

/** Runs in the desktop. */
export function createHostDecisionEngine({ input = process.stdin, output = process.stdout, timeoutMs = 20_000 } = {}) {
  const waiting = new Map()
  let asked = 0
  let lines
  const listen = () => {
    lines ??= createInterface({ input })
    if (lines.listenerCount('line')) return
    lines.on('line', line => {
      let answer
      try { answer = JSON.parse(line) } catch { return }
      waiting.get(answer?.id)?.(answer.result ?? null)
    })
  }
  return {
    async choose(request) {
      listen()
      const id = ++asked
      return new Promise(resolve => {
        const done = result => { clearTimeout(timer); waiting.delete(id); resolve(result) }
        const timer = setTimeout(() => done(null), timeoutMs)
        waiting.set(id, done)
        output.write(`${DECIDE_MARK}${JSON.stringify({ id, ...question(request) })}\n`)
      })
    },
    close() { lines?.close() },
  }
}

/**
 * Runs on the host. `write` sends a line to the worker. What comes from the desktop
 * is not trusted: it is cut to size, and it can only ask a set number of times.
 */
export function createDecisionRelay({ engine, write, maxCalls = 12 }) {
  let rest = ''
  let calls = 0
  const answer = async body => {
    let result = null
    try {
      const request = JSON.parse(body)
      if (!Number.isInteger(request.id) || !Array.isArray(request.candidates)) return
      if (calls < maxCalls) {
        calls += 1
        result = await engine.choose(question(request)).catch(() => null)
      }
      await write(`${JSON.stringify({ id: request.id, result })}\n`)
    } catch { /* A worker that gets no answer goes on without one. */ }
  }
  return {
    get calls() { return calls },
    feed(chunk) {
      rest += chunk
      let end
      while ((end = rest.indexOf('\n')) >= 0) {
        const line = rest.slice(0, end)
        rest = rest.slice(end + 1)
        if (line.startsWith(DECIDE_MARK)) void answer(line.slice(DECIDE_MARK.length))
      }
      if (rest.length > 256 * 1024) rest = ''
    },
  }
}
