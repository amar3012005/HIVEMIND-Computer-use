/**
 * The console page. One column, in the order a person needs it: what is being
 * done, what waits for them, the Stop button, the record.
 */
const STYLE = `
@font-face{font-family:Inter;font-weight:400;font-display:swap;src:url(/assets/fonts/inter-latin-400-normal.woff2) format('woff2')}
@font-face{font-family:Inter;font-weight:600;font-display:swap;src:url(/assets/fonts/inter-latin-600-normal.woff2) format('woff2')}
@font-face{font-family:'Space Grotesk';font-weight:600;font-display:swap;src:url(/assets/fonts/space-grotesk-latin-600-normal.woff2) format('woff2')}
@font-face{font-family:'JetBrains Mono';font-weight:400;font-display:swap;src:url(/assets/fonts/jetbrains-mono-latin-400-normal.woff2) format('woff2')}
:root{--ground:#05070f;--card:#13151f;--line:rgba(255,255,255,.08);--text:#E7E7ED;--label:#aeb2bd;--accent:#117dff;--on-accent:#0a0a0a;--bad:#ff8a80}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--ground);color:var(--text);font:400 15px/1.55 Inter,system-ui,sans-serif;padding:24px 16px 64px}
main{max-width:760px;margin:0 auto;display:grid;gap:28px}
header{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
header img{width:30px;height:30px}
h1{font:600 20px/1.2 'Space Grotesk',Inter,sans-serif;letter-spacing:.04em}
#live{margin-left:auto;color:var(--label);font:400 12px/1 'JetBrains Mono',monospace}
h2{font:400 12px/1 'JetBrains Mono',monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--label);margin-bottom:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin-bottom:10px;overflow-wrap:anywhere}
.quiet{color:var(--label)}
.mono{font:400 12.5px/1.7 'JetBrains Mono',monospace}
.buttons{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}
button{font:600 14px/1 Inter,system-ui,sans-serif;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--text);padding:12px 18px;min-height:44px;cursor:pointer}
button.yes{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
button.no{border-color:rgba(255,255,255,.28)}
button:focus-visible{outline:2px solid var(--text);outline-offset:3px}
#stop{width:100%;font-size:16px;border:1px solid var(--bad);color:var(--bad)}
#stop.stopped{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
#stopnote{margin-top:8px;font-size:13px}
ul{list-style:none}
li{padding:6px 0;border-top:1px solid var(--line)}
li:first-child{border-top:0}
li.unknown,li.failed,li.refused{color:var(--bad)}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px}
@media (max-width:420px){body{padding:16px 12px 48px}.buttons button{flex:1 1 100%}}
`

const SCRIPT = `
const key = location.pathname.split('/').pop()
const $ = id => document.getElementById(id)
const el = (tag, props, ...children) => { const node = Object.assign(document.createElement(tag), props || {}); node.append(...children); return node }
const quiet = text => el('div', { className: 'card quiet' }, text)
let last = ''
let stopped = false

async function call(path, body) {
  const response = await fetch(path, { method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  if (!response.ok && response.status !== 409) throw new Error(String(response.status))
  return response.json()
}

const act = (path, body) => call(path, body).then(() => { last = ''; return refresh() }).catch(() => { $('live').textContent = 'That did not go through. Try again.' })

const button = (label, className, run, id) => el('button', { type: 'button', className, textContent: label, id, onclick: event => { event.target.disabled = true; run() } })

function draw(s) {
  stopped = !!s.stopped
  const doing = s.tasks.map(t => el('div', { className: 'card' }, el('div', null, 'Task #' + t.id + ': ' + t.goal), el('div', { className: 'quiet' }, t.steps + ' of ' + t.max + ' steps, until ' + new Date(t.deadline).toLocaleTimeString())))
  for (const line of s.running) doing.push(el('div', { className: 'card mono' }, line))
  for (const line of s.unknown) doing.push(el('div', { className: 'card' }, el('div', null, 'Not known whether this happened:'), el('div', { className: 'mono' }, line)))
  $('doing').replaceChildren(...(doing.length ? doing : [quiet(s.stopped ? 'Stopped. Nothing runs.' : 'Nothing is running.')]))

  const waiting = s.waiting.map(w => {
    const buttons = w.kind === 'scope'
      ? [button('Allow for this task', 'yes', () => act('/api/decide', { id: w.id, yes: true, choice: 'this task' }), 'yes-' + w.id), button('Always allow', 'no', () => act('/api/decide', { id: w.id, yes: true, choice: 'always' }), 'always-' + w.id)]
      : w.kind === 'point'
      ? [button('Yes, this click', 'yes', () => act('/api/decide', { id: w.id, yes: true }), 'yes-' + w.id), button('Allow every point click here for this task', 'no', () => act('/api/decide', { id: w.id, yes: true, choice: 'task' }), 'task-' + w.id)]
      : [button('Yes, do this step', 'yes', () => act('/api/decide', { id: w.id, yes: true }), 'yes-' + w.id)]
    buttons.push(button('No', 'no', () => act('/api/decide', { id: w.id, yes: false }), 'no-' + w.id))
    return el('div', { className: 'card' }, el('div', null, w.summary), el('div', { className: 'quiet' }, 'No answer by ' + new Date(w.expires).toLocaleTimeString() + ' counts as no.'), el('div', { className: 'buttons' }, ...buttons))
  })
  $('waiting').replaceChildren(...(waiting.length ? waiting : [quiet('Nothing is waiting for you.')]))
  document.title = (s.waiting.length ? '(' + s.waiting.length + ') ' : '') + 'ICARUS · console'

  const stop = $('stop')
  stop.disabled = false
  stop.textContent = s.stopped ? 'Resume' : 'Stop everything'
  stop.className = s.stopped ? 'stopped' : ''
  $('stopnote').textContent = s.stopped ? 'Stopped at ' + new Date(s.stopped).toLocaleTimeString() + '. Nothing runs until you resume.' : 'Ends every task and refuses every waiting step. A step already being carried out finishes.'

  $('allowed').replaceChildren(...(s.allowed.length ? [el('ul', { className: 'card' }, ...s.allowed.map(a => el('li', { className: 'row' }, el('span', null, a.name), button('Forget', 'no', () => act('/api/revoke', { scope: a.scope }), 'forget-' + a.scope))))] : [quiet('No app or site has been allowed.')]))
  $('receipts').replaceChildren(s.receipts.length ? el('ul', { className: 'card mono' }, ...s.receipts.map(r => el('li', { className: r.state }, r.line))) : quiet('No steps yet.'))
}

async function refresh() {
  try {
    const s = await call('/api/state')
    const next = JSON.stringify(s)
    $('live').textContent = 'connected'
    // Redraw only on news, so keyboard focus stays where it is.
    if (next !== last) { last = next; const focused = document.activeElement && document.activeElement.id; draw(s); if (focused && $(focused)) $(focused).focus() }
  } catch (error) {
    $('live').textContent = error.message === '401' ? 'this key no longer works' : 'not connected: the agent’s server may have ended'
  }
}

$('stop').onclick = () => {
  const stop = $('stop')
  const held = document.activeElement === stop
  stop.disabled = true
  // A disabled button drops the keyboard's place: give it back once the page is redrawn.
  act(stopped ? '/api/resume' : '/api/stop', {}).then(() => { if (held) stop.focus() })
}
const loop = async () => { await refresh(); setTimeout(loop, 700) }
loop()
`

const shell = (nonce: string, body: string, script = ''): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>ICARUS · console</title>
<link rel="icon" href="/assets/mark.svg">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<header><img src="/assets/mark.svg" alt=""><h1>ICARUS · console</h1><span id="live" role="status"></span></header>
${body}
</main>
${script ? `<script nonce="${nonce}">${script}</script>` : ''}
</body>
</html>`

export const page = (nonce: string): string => shell(nonce, `
<section aria-labelledby="h-doing"><h2 id="h-doing">Doing now</h2><div id="doing"></div></section>
<section aria-labelledby="h-waiting"><h2 id="h-waiting">Waiting for you</h2><div id="waiting" aria-live="polite"></div></section>
<section><button type="button" id="stop">Stop everything</button><p id="stopnote" class="quiet"></p></section>
<section aria-labelledby="h-receipts"><h2 id="h-receipts">Receipts</h2><div id="receipts"></div></section>
<section aria-labelledby="h-allowed"><h2 id="h-allowed">Allowed without asking</h2><div id="allowed"></div></section>`, SCRIPT)

export const refusedPage = (nonce: string): string => shell(nonce, `
<div class="card">Refused: this console needs its key. Run <span class="mono">icarus-computer-use console</span> in a terminal on this computer to open it.</div>`)
