/**
 * A person's yes. It is asked for through the agent's own app when it can show a
 * question to the person, and always through the local console. A yes covers one
 * exact step once; no answer is a no.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import type { ApprovalRow, Store } from './store.js'

export type ScopeAnswer = 'this task' | 'always'

export const POINT_ONCE = 'this click'
export const POINT_TASK = 'every point click here for this task'

export interface Request {
  task: number | null
  kind: 'step' | 'scope' | 'point'
  scope: string
  summary: string
  fingerprint: string
}

export interface AskUser {
  /** Ask in the agent's own app. Resolves null when that app cannot ask. */
  elicit?: (message: string, choices: string[] | null) => Promise<{ yes: boolean; choice?: string } | null>
  /** Show the console to the person, once. Returns how to reach it, without any secret. */
  notify: () => Promise<string>
}

export type Decision =
  | { state: 'yes'; id: number; answer: string }
  | { state: 'no'; id: number; why: string }
  | { state: 'waiting'; id: number; how: string }

const seconds = (name: string, fallback: number): number => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 && process.env[name] !== '' && process.env[name] !== undefined ? value : fallback
}

export const waitMs = (): number => seconds('ICARUS_APPROVAL_WAIT', 45) * 1000
export const ttlMs = (): number => seconds('ICARUS_APPROVAL_TTL', 600) * 1000

function settled(store: Store, row: ApprovalRow): Decision | null {
  if (row.status === 'granted') {
    // A grant for a step is spent by the step itself, after the window was checked again.
    return { state: 'yes', id: row.id, answer: row.answer }
  }
  if (row.status === 'denied') return { state: 'no', id: row.id, why: row.answer === 'stopped' ? 'A person pressed Stop.' : 'A person said no.' }
  if (row.status === 'expired') return { state: 'no', id: row.id, why: 'Nobody answered in time, which counts as no.' }
  if (row.status === 'used' || row.status === 'void') return { state: 'no', id: row.id, why: 'That yes is no longer valid.' }
  return null
}

export async function requestApproval(store: Store, request: Request, ask: AskUser, signal?: AbortSignal): Promise<Decision> {
  const earlier = store.findApproval(request.fingerprint)
  if (earlier?.status === 'granted') return { state: 'yes', id: earlier.id, answer: earlier.answer }
  // Asking again right after a no would only be nagging.
  if (earlier?.status === 'denied' && earlier.answer !== 'stopped' && Date.now() - (earlier.decided ?? 0) < ttlMs()) {
    return { state: 'no', id: earlier.id, why: 'A person already said no to this.' }
  }
  const id = earlier?.status === 'pending' ? earlier.id : store.createApproval({ ...request, ttlMs: ttlMs() })

  let elicited: Promise<void> | undefined
  let asked = false
  if (ask.elicit) {
    const choices = request.kind === 'scope' ? ['this task', 'always'] : request.kind === 'point' ? [POINT_ONCE, POINT_TASK] : null
    elicited = ask.elicit(request.summary, choices)
      .then(answer => {
        if (!answer) return
        asked = true
        store.decide(id, answer.yes ? 'granted' : 'denied', answer.yes ? answer.choice ?? '' : '')
      })
      .catch(() => { /* the app could not ask: the console still can */ })
  }

  let how = ''
  const openConsole = async (): Promise<void> => { how ||= await ask.notify().catch(() => 'Run `icarus-computer-use console`.') }
  const started = Date.now()
  const limit = waitMs()
  // Give the agent's app a moment to show its own question before opening a window as well.
  if (elicited) await Promise.race([elicited, sleep(300)])
  else await openConsole()

  for (;;) {
    const row = store.approval(id)
    if (!row) return { state: 'no', id, why: 'The request is gone.' }
    const decision = settled(store, row)
    if (decision) return decision
    if (elicited && !asked && !how && Date.now() - started > 1500) await openConsole()
    if (Date.now() - started >= limit || signal?.aborted) break
    await sleep(Math.min(200, Math.max(10, limit - (Date.now() - started))))
  }
  await openConsole()
  return { state: 'waiting', id, how }
}
