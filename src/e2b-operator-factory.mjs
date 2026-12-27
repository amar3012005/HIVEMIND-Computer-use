import { createDecisionRelay } from './operator/host-decisions.mjs'
import { createJevDecisionEngine } from './operator/jev-decision.mjs'

/** A desktop is replaced before the service that hosts it would end it. */
const MAX_WARM_MS = 45 * 60_000

/**
 * Runs a worker in the desktop. With a decision engine, the worker's questions are
 * answered from here: the desktop is told only that it may ask, never a key.
 */
export async function runDesktopWorker(desktop, command, { cwd, timeoutMs, envs = {}, engine = null, maxCalls } = {}) {
  if (!engine) return desktop.commands.run(command, { cwd, timeoutMs, envs })
  let pid = null
  let output = ''
  let sending = Promise.resolve()
  const early = []
  const send = line => { sending = sending.then(() => desktop.commands.sendStdin(pid, line)).catch(() => {}) }
  const relay = createDecisionRelay({ engine, maxCalls, write: line => pid === null ? early.push(line) : send(line) })
  const handle = await desktop.commands.run(command, {
    cwd, timeoutMs, envs: { ...envs, HM_DECIDE_HOST: '1' }, background: true, stdin: true,
    onStdout: data => { output += data; relay.feed(data) },
  })
  pid = handle.pid
  early.splice(0).forEach(send)
  const finished = await handle.wait()
  return { exitCode: finished?.exitCode ?? 0, stdout: output || finished?.stdout || '' }
}

/**
 * E2B implementation of the ComputerRunExecutor injection points. The host
 * only leases a disposable desktop and reads one structured worker result;
 * the DOM observe-decide-act loop runs inside the desktop beside Chrome.
 */
export function createE2BOperatorFactories({ Sandbox, template, jevConfig = null, commandTimeoutMs = 15 * 60_000, clock = Date.now, decisionEngine = jevConfig ? createJevDecisionEngine(jevConfig) : null } = {}) {
  if (!Sandbox?.create) throw new TypeError('E2B Sandbox.create is required')
  if (!template) throw new TypeError('E2B template is required')

  const computerFactory = async ({ run, onSandbox }) => {
    const desktop = await Sandbox.create(template, {
      allowInternetAccess: true,
      timeoutMs: commandTimeoutMs,
      requestTimeoutMs: 60_000,
      metadata: { app: 'hivemind', computer_run_id: String(run.computer_run_id ?? run.id) },
    })
    const startedAt = clock()
    let chrome
    try {
      // Written down before anything else happens, so a cancel or a restart can find it.
      await onSandbox?.(desktop.sandboxId)
      chrome = await desktop.commands.run(
        'google-chrome --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --user-data-dir=/home/user/hm-computer-worker/chrome-profile --no-first-run --no-default-browser-check about:blank >/tmp/hm-computer-chrome.log 2>&1',
        { background: true, timeoutMs: 0, envs: { DISPLAY: ':0' } },
      )
      const ready = await desktop.waitAndVerify(
        'curl --connect-timeout 1 --max-time 2 -fsS http://127.0.0.1:9222/json/version >/dev/null',
        result => (result.exitCode ?? result.exit_code) === 0,
        30,
        1,
      )
      if (!ready) throw new Error('computer_chrome_cdp_unavailable')
    } catch (error) {
      await chrome?.kill?.().catch(() => {})
      await desktop.kill().catch(() => {})
      throw error
    }
    return {
      sandboxId: desktop.sandboxId, desktop, chrome,
      // Fails when the desktop could not be shut down, so that it is tried again.
      destroy: async () => {
        await chrome?.kill?.().catch(() => {})
        await desktop.kill()
      },
      /** For a desktop that waits: still usable, and given its full time again. */
      keepAlive: async () => {
        if (clock() - startedAt > MAX_WARM_MS) throw new Error('computer_desktop_too_old')
        await desktop.setTimeout?.(commandTimeoutMs)
        const check = await desktop.commands.run('curl --max-time 2 -fsS http://127.0.0.1:9222/json/version >/dev/null', { timeoutMs: 10_000 })
        if ((check?.exitCode ?? check?.exit_code ?? 0) !== 0) throw new Error('computer_chrome_cdp_unavailable')
      },
    }
  }

  const operatorFactory = async ({ run, computer }) => ({
    run: async () => {
      const requestedTimeoutMs = Number(run.limits?.timeout_ms ?? run.limits?.timeoutMs ?? 120_000)
      const workerTimeoutSecs = Math.min(Math.ceil(requestedTimeoutMs / 1000) + 15, 900)
      const inputPath = '/home/user/hm-computer-worker/run-input.json'
      await computer.desktop.files.write(inputPath, JSON.stringify({
        computer_run_id: String(run.computer_run_id ?? run.id),
        objective: run.objective,
        allowed_domains: run.allowed_domains,
        browser_plan: run.browser_plan,
        limits: { maxSteps: Number(run.limits?.max_steps ?? run.limits?.maxSteps ?? 12), timeoutMs: Number(run.limits?.timeout_ms ?? run.limits?.timeoutMs ?? 120000) },
      }))
      const worker = await runDesktopWorker(
        computer.desktop,
        `set +e; timeout --signal=TERM --kill-after=5s ${workerTimeoutSecs}s node executor.mjs 2>&1 | tee /tmp/hm-computer-worker.log; status=\${PIPESTATUS[0]}; printf "\\n__HM_WORKER_EXIT=%s\\n" "$status"; exit 0`,
        {
          cwd: '/home/user/hm-computer-worker', timeoutMs: Math.min(commandTimeoutMs, (workerTimeoutSecs + 20) * 1000),
          envs: { DISPLAY: ':0', HM_CDP_ENDPOINT: 'http://127.0.0.1:9222', HM_COMPUTER_RUN_INPUT_PATH: inputPath },
          engine: decisionEngine,
          maxCalls: Number(run.limits?.max_steps ?? run.limits?.maxSteps ?? 12),
        },
      )
      const output = String(worker.stdout || '')
      const exitMarker = output.match(/__HM_WORKER_EXIT=(\d+)/)?.[1]
      const exit = Number(exitMarker ?? worker.exitCode ?? worker.exit_code ?? 0)
      const lines = output.trim().split('\n')
      const result = lines.map(line => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(value => value?.status).at(-1)
      if (!result || exit !== 0) {
        const diagnosticLines = output.split('\n').filter(line => /^(?:Error|TypeError|ReferenceError|SyntaxError|Cannot|node:|\s+at |.*ERR_[A-Z_]+)/.test(line))
        const diagnostic = (diagnosticLines.length ? diagnosticLines.slice(0, 5) : output.split('\n').filter(Boolean).slice(-8)).join(' ').slice(0, 300)
        throw new Error(`computer_worker_exit_${Number.isInteger(exit) ? exit : 'unknown'}:${diagnostic || 'no_structured_result'}`)
      }
      return result
    },
  })

  return { computerFactory, operatorFactory }
}
