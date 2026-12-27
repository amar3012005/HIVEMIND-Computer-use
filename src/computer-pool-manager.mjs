import { randomUUID } from 'node:crypto'

const ACTIVE = new Set(['starting', 'agent', 'human', 'paused'])
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'released', 'expired'])
const TRANSITIONS = {
  queued: new Set(['starting', 'cancelled', 'expired']),
  starting: new Set(['agent', 'failed', 'cancelled', 'expired']),
  agent: new Set(['human', 'paused', 'completed', 'failed', 'cancelled', 'expired']),
  human: new Set(['agent', 'paused', 'cancelled', 'expired']),
  paused: new Set(['agent', 'completed', 'failed', 'cancelled', 'expired']),
  completed: new Set(['released']), failed: new Set(['released']), cancelled: new Set(['released']), expired: new Set(['released']), released: new Set(),
}

function iso(clock) { return new Date(clock()).toISOString() }
function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`)
  return value.trim()
}

function optionalIdempotencyKey(value) {
  if (value == null || value === '') return null
  return requireText(value, 'idempotency_key').slice(0, 200)
}

function appendStatusEvent(run, clock) {
  run.events ??= []
  run.events.push({
    event_id: run.events.length + 1,
    type: 'status',
    status: run.status,
    created_at: iso(clock),
  })
}

// What the caller declares the run will do. Both documented places count: the top-level
// `capabilities` of the request and `browser_plan.authority.capabilities`. The first is
// folded into the second, which is what reaches the authority policy in the desktop.
function withDeclaredCapabilities(input) {
  const top = input.capabilities
  const inPlan = input.browser_plan.authority?.capabilities
  for (const list of [top, inPlan]) {
    if (list != null && (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !item.trim()))) throw new TypeError('capabilities must be a string array')
  }
  if (!top?.length) return input.browser_plan
  return { ...input.browser_plan, authority: { ...input.browser_plan.authority, capabilities: [...new Set([...(inPlan ?? []), ...top])] } }
}

export function validateComputerSubgoal(input) {
  if (!input || typeof input !== 'object') throw new TypeError('computer sub-goal must be an object')
  const objective = requireText(input.objective, 'objective')
  const organizationId = requireText(input.organization_id, 'organization_id')
  const clientId = requireText(input.client_id ?? (input.agent_run_id ? 'agentscope' : ''), 'client_id')
  const agentRunId = input.agent_run_id == null ? null : requireText(input.agent_run_id, 'agent_run_id')
  const clientRunId = input.client_run_id == null ? null : requireText(input.client_run_id, 'client_run_id')
  const idempotencyKey = optionalIdempotencyKey(input.idempotency_key)
  if (!input.browser_plan || typeof input.browser_plan !== 'object' || Array.isArray(input.browser_plan)) throw new TypeError('browser_plan is required')
  const completion = input.browser_plan.completion
  if (!requireText(input.browser_plan.startUrl, 'browser_plan.startUrl') || !completion || completion.kind !== 'visible_text' || !requireText(completion.selector, 'browser_plan.completion.selector')) {
    throw new TypeError('browser_plan completion must be visible_text with selector')
  }
  if (!Array.isArray(input.allowed_domains) || !input.allowed_domains.length) throw new TypeError('allowed_domains must be a non-empty array')
  const allowedDomains = [...new Set(input.allowed_domains.map(domain => String(domain).trim().toLowerCase()).filter(Boolean))]
  if (allowedDomains.some(domain => !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(domain))) throw new TypeError('allowed_domains must contain host names only')
  const limits = {
    max_steps: Math.min(Math.max(Number(input.limits?.max_steps ?? 12), 1), 50),
    timeout_ms: Math.min(Math.max(Number(input.limits?.timeout_ms ?? 120_000), 1_000), 15 * 60_000),
  }
  if (!Number.isInteger(limits.max_steps) || !Number.isInteger(limits.timeout_ms)) throw new TypeError('limits must be integers')
  return { objective, organization_id: organizationId, client_id: clientId, client_run_id: clientRunId, agent_run_id: agentRunId, idempotency_key: idempotencyKey, browser_plan: withDeclaredCapabilities(input), allowed_domains: allowedDomains, limits }
}

/**
 * Lease coordinator. It owns capacity, expiry, handoff state and durable IDs;
 * it deliberately does not know any website or business workflow.
 */
export class ComputerPoolManager {
  constructor({ store, createComputer, destroyComputer = null, warm = 0, maxActive = 2, leaseMs = 15 * 60_000, clock = Date.now } = {}) {
    if (!store?.transaction) throw new TypeError('store.transaction is required')
    if (typeof createComputer !== 'function') throw new TypeError('createComputer is required')
    this.store = store; this.createComputer = createComputer; this.maxActive = maxActive; this.leaseMs = leaseMs; this.clock = clock
    // Shuts a desktop down by its number alone: after a restart there is no handle left.
    this.destroyComputer = destroyComputer
    this.warmTarget = Math.max(Number(warm) || 0, 0)
    this.warm = []
    this.warming = new Set()
    this.live = new Map()
    this.provisioning = new Map()
    this.closed = false
  }

  async submit(input, { deferProvision = false } = {}) {
    if (this.closed) throw new Error('computer_pool_closed')
    const job = validateComputerSubgoal(input)
    const created = await this.store.transaction(runs => {
      const idempotencyKey = job.idempotency_key
      if (idempotencyKey) {
        const existing = runs.find(run => run.organization_id === job.organization_id && run.idempotency_key === idempotencyKey)
        if (existing) return { existing: true, run: existing }
      }
      const now = this.clock()
      const active = runs.filter(run => ACTIVE.has(run.status) && Date.parse(run.lease_expires_at) > now).length
      const run = {
        computer_run_id: randomUUID(), ...job, status: active >= this.maxActive ? 'queued' : 'starting', sandbox_id: null,
        lease_expires_at: new Date(now + this.leaseMs).toISOString(), created_at: iso(this.clock), updated_at: iso(this.clock), result: null, evidence: [], events: [],
      }
      appendStatusEvent(run, this.clock)
      runs.push(run); return { existing: false, run }
    })
    if (created.existing) return this.get(created.run.computer_run_id)
    const run = created.run
    if (run.status === 'starting' && !deferProvision) await this.provision(run.computer_run_id)
    return this.get(run.computer_run_id)
  }

  async get(computerRunId) { return this.store.get(computerRunId) }
  async list() { return this.store.list() }

  async provision(computerRunId) {
    if (this.provisioning.has(computerRunId)) return this.provisioning.get(computerRunId)
    const work = this.#provision(computerRunId)
    this.provisioning.set(computerRunId, work)
    try { await work } finally { this.provisioning.delete(computerRunId) }
    return this.get(computerRunId)
  }

  // The HTTP control plane may start the operator after the lease is
  // provisioned. Keep the sandbox handle private to the pool process; never
  // serialize it into the durable run receipt.
  getComputer(computerRunId) { return this.live.get(computerRunId) ?? null }

  async startNext() {
    if (this.closed) return null
    const next = await this.store.transaction(runs => {
      const now = this.clock()
      const active = runs.filter(run => ACTIVE.has(run.status) && Date.parse(run.lease_expires_at) > now).length
      if (active >= this.maxActive) return null
      const run = runs.find(item => item.status === 'queued')
      if (!run) return null
      run.status = 'starting'; run.updated_at = iso(this.clock); run.lease_expires_at = new Date(now + this.leaseMs).toISOString(); appendStatusEvent(run, this.clock); return run
    })
    if (!next) return null
    await this.provision(next.computer_run_id)
    return this.get(next.computer_run_id)
  }

  async transition(computerRunId, status, patch = {}) {
    const updated = await this.store.transaction(runs => {
      const run = runs.find(item => item.computer_run_id === computerRunId)
      if (!run) throw new Error(`unknown computer_run_id: ${computerRunId}`)
      if (!TRANSITIONS[run.status]?.has(status)) throw new Error(`invalid computer run transition: ${run.status} -> ${status}`)
      run.status = status; run.updated_at = iso(this.clock)
      if (patch.result !== undefined) run.result = patch.result
      if (patch.evidence) run.evidence = [...run.evidence, ...patch.evidence]
      appendStatusEvent(run, this.clock)
      return run
    })
    if (TERMINAL.has(status)) await this.#destroy(computerRunId)
    if (status === 'released') await this.startNext()
    return updated
  }

  async requestHumanTakeover(computerRunId) { return this.transition(computerRunId, 'human') }
  async resumeAgent(computerRunId) { return this.transition(computerRunId, 'agent') }
  async complete(computerRunId, result, evidence = []) { return this.transition(computerRunId, 'completed', { result, evidence }) }
  async cancel(computerRunId) {
    // Asked twice, it answers the same: the run is cancelled.
    const run = await this.store.get(computerRunId)
    if (run?.status === 'cancelled') return run
    return this.transition(computerRunId, 'cancelled')
  }

  async reclaimExpired() {
    const expired = await this.store.transaction(runs => {
      const now = this.clock(); const selected = []
      for (const run of runs) if (ACTIVE.has(run.status) && Date.parse(run.lease_expires_at) <= now) {
        run.status = 'expired'; run.updated_at = iso(this.clock); appendStatusEvent(run, this.clock); selected.push({ ...run })
      }
      return selected
    })
    for (const run of expired) await this.#destroy(run.computer_run_id)
    for (const run of expired) await this.transition(run.computer_run_id, 'released')
    return expired
  }

  async shutdown() {
    this.closed = true
    const active = await this.store.transaction(runs => {
      const selected = []
      for (const run of runs) if (ACTIVE.has(run.status)) {
        run.status = 'cancelled'; run.updated_at = iso(this.clock); appendStatusEvent(run, this.clock); selected.push({ ...run })
      }
      return selected
    })
    // A desktop still being started is closed as soon as it says its number.
    await Promise.allSettled([...this.provisioning.values(), ...this.warming])
    for (const run of active) await this.#destroy(run.computer_run_id)
    await Promise.all(this.warm.splice(0).map(computer => this.#closeWarm(computer)))
    return active
  }

  /**
   * Once, when the service starts: ends what a process before this one left half done.
   * Runs that already have a working desktop stay, so they can still be read or cancelled.
   */
  async recover() {
    const interrupted = await this.store.transaction(runs => {
      const selected = []
      for (const run of runs) if (run.status === 'starting') {
        run.status = 'failed'; run.result = { code: 'computer_pool_restarted', message: 'The service restarted while this desktop was starting.' }
        run.updated_at = iso(this.clock); appendStatusEvent(run, this.clock); selected.push(run.computer_run_id)
      }
      return selected
    })
    for (const sandboxId of await this.store.warm?.list?.() ?? []) {
      try {
        await this.destroyComputer?.(sandboxId)
        await this.store.warm.remove(sandboxId)
      } catch { /* It stays written down for the next start; the provider also ends it in time. */ }
    }
    await this.closeLeftovers()
    return interrupted
  }

  /** Tries again for every ended run whose desktop could not be closed. */
  async closeLeftovers() {
    const left = (await this.list()).filter(run => TERMINAL.has(run.status) && run.sandbox_id && !run.desktop_closed_at && !this.provisioning.has(run.computer_run_id))
    for (const run of left) await this.#destroy(run.computer_run_id)
    return left.length
  }

  /** Keeps the asked number of desktops ready, replacing any that stopped working. */
  async fillWarm() {
    for (const computer of [...this.warm]) {
      try { await computer.keepAlive?.() }
      catch {
        const at = this.warm.indexOf(computer)
        if (at >= 0) await this.#closeWarm(...this.warm.splice(at, 1))
      }
    }
    while (!this.closed && this.warm.length + this.warming.size < this.warmTarget) {
      const work = this.createComputer({ computer_run_id: `warm-${randomUUID()}` }, { onSandbox: id => this.store.warm?.add(id) })
        .then(async computer => {
          if (this.closed) await this.#closeWarm(computer)
          else this.warm.push(computer)
        })
        .catch(() => { /* The next round tries again. */ })
        .finally(() => this.warming.delete(work))
      this.warming.add(work)
    }
    await Promise.all(this.warming)
  }

  async #takeWarm() {
    while (this.warm.length) {
      const computer = this.warm.shift()
      try {
        await computer.keepAlive?.()
        return computer
      } catch { await this.#closeWarm(computer) }
    }
    return null
  }

  async #closeWarm(computer) {
    try {
      await computer.kill?.()
      await this.store.warm?.remove(computer.sandboxId)
    } catch { /* Stays written down and is closed at the next start. */ }
  }

  async #provision(computerRunId) {
    const run = await this.get(computerRunId)
    if (run?.status !== 'starting') return
    // The desktop's number is stored as soon as it exists. A run cancelled meanwhile gets none.
    const onSandbox = async sandboxId => {
      const wanted = await this.store.transaction(runs => {
        const item = runs.find(candidate => candidate.computer_run_id === computerRunId)
        item.sandbox_id = sandboxId ?? null
        delete item.desktop_closed_at
        return item.status === 'starting'
      })
      if (!wanted) throw new Error('computer_run_no_longer_starting')
    }
    try {
      let computer = await this.#takeWarm()
      const warm = Boolean(computer)
      computer ??= await this.createComputer(run, { onSandbox })
      this.live.set(computerRunId, computer)
      const started = await this.store.transaction(runs => {
        const item = runs.find(candidate => candidate.computer_run_id === computerRunId)
        item.sandbox_id = computer.sandboxId ?? null; item.updated_at = iso(this.clock)
        delete item.desktop_closed_at
        if (item.status !== 'starting') return false
        item.status = 'agent'
        appendStatusEvent(item, this.clock)
        return true
      })
      // The run now carries the number, so it no longer counts as a spare one.
      if (warm) await this.store.warm?.remove(computer.sandboxId)
      if (!started) await this.#destroy(computerRunId)
      if (warm) void this.fillWarm().catch(() => {})
    } catch (error) {
      await this.store.transaction(runs => {
        const item = runs.find(candidate => candidate.computer_run_id === computerRunId)
        // A run cancelled or expired while its desktop started stays that way.
        if (item.status !== 'starting') return null
        item.status = 'failed'; item.result = { code: 'computer_provision_failed', message: String(error?.message || error).slice(0, 240) }; item.updated_at = iso(this.clock)
        appendStatusEvent(item, this.clock)
        return item
      })
      await this.#destroy(computerRunId)
    }
  }

  async #destroy(computerRunId) {
    const computer = this.live.get(computerRunId)
    this.live.delete(computerRunId)
    const run = await this.get(computerRunId)
    const sandboxId = computer?.sandboxId ?? run?.sandbox_id ?? null
    if (!computer && (!sandboxId || run?.desktop_closed_at || !this.destroyComputer)) return
    try {
      if (computer) await computer.kill?.()
      else await this.destroyComputer(sandboxId)
      await this.store.transaction(runs => {
        const item = runs.find(candidate => candidate.computer_run_id === computerRunId)
        if (item) item.desktop_closed_at = iso(this.clock)
        return null
      })
    } catch { /* Not marked as closed, so closeLeftovers tries again. */ }
  }
}
