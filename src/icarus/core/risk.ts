/**
 * What a step would do, judged from the element, the app and the address that
 * are really there, together with what the agent says it does. The stricter
 * wins: an agent can make a step need a person, never the other way round.
 */
import { indexOf } from './match.js'
import type { Action, Effect, Element, Snapshot } from './types.js'

/** Effects only a person can allow, one step at a time. */
export const RISKY: ReadonlySet<Effect> = new Set<Effect>(['sign_in', 'credentials', 'send', 'publish', 'delete', 'pay', 'other'])

export interface Judgement {
  effect: Effect
  risky: boolean
  why: string
}

const words = (...list: string[]): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join('|')})(?![\\p{L}\\p{N}])`, 'iu')

/** Checked in this order: the graver reading of a label wins. */
const LABELS: Array<[Effect, RegExp]> = [
  ['pay', words('pay', 'pay now', 'buy', 'buy now', 'purchase', 'place (?:the |your )?order', 'order now', 'checkout', 'check out', 'subscribe', 'upgrade plan', 'donate', 'transfer(?: money| funds)?', 'send money', 'withdraw', 'top up', 'confirm payment', 'bezahlen', 'kaufen', 'payer', 'acheter', 'pagar', 'comprar')],
  ['delete', words('delete', 'remove', 'erase', 'destroy', 'discard', 'trash', 'move to (?:trash|bin)', 'empty (?:the )?(?:trash|bin)', 'wipe', 'revoke', 'deactivate', 'close (?:my |your |the )?account', 'terminate', 'unsubscribe', 'reset', 'format', 'uninstall', "don'?t save", 'löschen', 'entfernen', 'supprimer', 'eliminar', 'borrar')],
  ['publish', words('publish', 'post', 'tweet', 'repost', 'share', 'deploy', 'release', 'go live', 'make (?:it )?public', 'merge', 'push', 'veröffentlichen', 'publier', 'publicar')],
  ['send', words('send', 'submit', 'reply', 'reply all', 'forward', 'invite', 'email', 'apply', 'book', 'reserve', 'rsvp', 'agree', 'i agree', 'accept', 'approve', 'authori[sz]e', 'grant', 'allow', 'install', 'sign (?:document|contract)', 'senden', 'absenden', 'envoyer', 'enviar')],
  ['sign_in', words('sign ?in', 'log ?in', 'sign ?up', 'register', 'create (?:an )?account', 'continue with \\p{L}+', 'sign in with \\p{L}+', 'anmelden', 'connexion', 'se connecter', 'iniciar sesión')],
]

export const CREDENTIAL_FIELD = words('password', 'passcode', 'passphrase', 'one[- ]time (?:code|password)', 'otp', 'verification code', 'security code', 'authentication code', '2fa', 'mfa', 'cvv', 'cvc', 'card number', 'iban', 'api key', 'secret(?: key)?', 'access token', 'recovery (?:code|phrase)', 'seed phrase', 'pin')
const CONFIRMING = words('ok', 'okay', 'yes', 'confirm', 'continue', 'proceed', 'done', 'apply', 'i understand', 'ja', 'oui', 'sí')
const MESSAGE_FIELD = words('message', 'reply', 'comment', 'post', 'tweet', 'chat', 'compose', 'what\'s happening', 'write something', 'nachricht')
const MESSAGING = /(?:^|\.)(?:slack|discord|whatsapp|telegram|messenger|teams\.microsoft|chat\.google|mail\.google|outlook\.(?:live|office)|x|twitter|linkedin|facebook|instagram)(?:\.com|\.org)?$|^(?:messages|mail|slack|discord|whatsapp|telegram|signal|microsoft teams|outlook|thunderbird|imessage|messenger|zoom)$/i
const FILE_MANAGERS = /^(?:finder|nautilus|files|thunar|dolphin|nemo|explorer|file explorer|pcmanfm)$/i
const PRESSABLE = new Set(['button', 'link', 'menuitem', 'checkbox', 'switch', 'radio', 'tab', 'option', 'treeitem', 'listitem', 'row', 'cell', 'image', 'group'])

export function classifyLabel(label: string): Effect | undefined {
  for (const [effect, pattern] of LABELS) if (pattern.test(label)) return effect
  return undefined
}

function host(url: string | undefined): string {
  if (!url) return ''
  try { return new URL(url).hostname } catch { return '' }
}

export function isMessaging(snapshot: Snapshot): boolean {
  const { app, url } = snapshot.window
  const domain = host(url).replace(/^(?:www|app|web)\./, '')
  return domain ? MESSAGING.test(domain) : MESSAGING.test(app)
}

function seenLabel(element: Element): Effect | undefined {
  const own = classifyLabel(element.name)
  if (own) return own
  if (element.href) {
    try {
      const where = new URL(element.href, 'http://relative.invalid')
      return classifyLabel(decodeURIComponent(where.pathname).replace(/[/_\-.]+/g, ' ').replace(/\b(?:post|posts|share|release)s?\b/gi, ' '))
    } catch { return undefined }
  }
  return undefined
}

/** What pressing this element does, as far as can be seen. */
function pressing(element: Element, snapshot: Snapshot, at: number): [Effect, string] {
  const label = seenLabel(element)
  if (label) return [label, `it is labelled ${JSON.stringify(element.name.slice(0, 60))}`]

  const submits = element.form?.submit !== undefined && element.form.submit === element.name && element.role === 'button'
  if (submits) {
    if (element.form!.hasPassword) return ['sign_in', 'it submits a form with a password']
    const action = classifyLabel((element.form!.action ?? '').replace(/[/_\-.?=&]+/g, ' '))
    if (action) return [action, `it submits to ${element.form!.action!.slice(0, 80)}`]
  }

  const index = indexOf(snapshot)
  const dialog = at >= 0 ? index.dialogOf(at) : -1
  if (dialog >= 0 && CONFIRMING.test(element.name)) {
    const said = `${snapshot.elements[dialog]!.name} ${index.textUnder(dialog, at).replace(/\bcancel\b/gi, ' ')}`
    const meant = classifyLabel(said)
    if (meant) return [meant, 'of what the dialog says']
  }

  if (!element.name && (element.role === 'button' || element.role === 'menuitem')) return ['other', 'it has no label, so what it does is unknown']
  if (element.role === 'link') return ['navigate', 'it is a link']
  return ['edit', 'it changes what is on screen']
}

/** Enter in a field: what would leave the window when it is pressed. */
function entering(element: Element | undefined, snapshot: Snapshot): [Effect, string] {
  if (element?.form) {
    if (element.form.hasPassword) return ['sign_in', 'it submits a form with a password']
    const meant = classifyLabel(element.form.submit ?? '') ?? classifyLabel((element.form.action ?? '').replace(/[/_\-.?=&]+/g, ' '))
    if (meant) return [meant, `it submits the form ${JSON.stringify((element.form.submit ?? element.form.action ?? '').slice(0, 60))}`]
  }
  if (element?.role === 'password') return ['sign_in', 'it submits a password']
  if (isMessaging(snapshot)) return ['send', 'Enter sends a message in this app']
  if (element && MESSAGE_FIELD.test(element.name)) return ['send', `Enter in ${JSON.stringify(element.name.slice(0, 40))} likely sends it`]
  return ['edit', 'it types into a field']
}

const TEXT_ROLES = new Set(['textbox', 'password', 'combobox', 'searchbox', 'spinbutton'])

export function judge(action: Action, element: Element | undefined, snapshot: Snapshot, at: number): Judgement {
  const [seen, why] = see(action, element, snapshot, at)
  const declared = action.effect
  if (declared && RISKY.has(declared) && !RISKY.has(seen)) return { effect: declared, risky: true, why: 'the agent says so' }
  return { effect: seen, risky: RISKY.has(seen), why }
}

function see(action: Action, element: Element | undefined, snapshot: Snapshot, at: number): [Effect, string] {
  const typesInto = element !== undefined && TEXT_ROLES.has(element.role)
  switch (action.do) {
    case 'scroll':
      return ['read', 'scrolling only moves the view']
    case 'navigate':
    case 'back':
      return ['navigate', 'it opens a page']
    case 'upload':
      return ['send', 'uploading gives a file to the other side']
    case 'type':
    case 'set':
    case 'select': {
      if (element && (element.secret || CREDENTIAL_FIELD.test(element.name))) return ['credentials', 'it fills in a secret']
      if (action.do === 'type' && (action.submit || /[\r\n]$/.test(action.text ?? '') && element?.role !== 'textbox')) return entering(element, snapshot)
      if (action.do === 'type' && /[\r\n]/.test(action.text ?? '') && isMessaging(snapshot)) return ['send', 'a new line sends a message in this app']
      return ['edit', 'it fills in a field']
    }
    case 'check':
    case 'uncheck':
      return element ? pressing(element, snapshot, at) : ['other', 'there is no element to judge']
    case 'click': {
      if (!element) return ['other', 'a point in a picture, so what it does is unknown']
      return pressing(element, snapshot, at)
    }
    case 'press': {
      const parts = (action.key ?? '').toLowerCase().split('+')
      const key = parts.pop()!
      const held = new Set(parts)
      const enter = key === 'enter' || key === 'return'
      const command = held.has('cmd') || held.has('command') || held.has('meta') || held.has('super') || held.has('ctrl') || held.has('control')
      if (enter && command) return ['send', 'this shortcut usually sends']
      if ((key === 'delete' || key === 'backspace') && !typesInto && (command || held.has('shift') || FILE_MANAGERS.test(snapshot.window.app))) return ['delete', 'this key removes what is selected']
      if ((enter || key === 'space') && element && !typesInto && PRESSABLE.has(element.role)) return pressing(element, snapshot, at)
      if (enter) {
        if (typesInto) return held.has('shift') ? ['edit', 'a new line'] : entering(element, snapshot)
        if (isMessaging(snapshot)) return ['send', 'Enter sends a message in this app']
        const dialog = snapshot.elements.findIndex(e => e.role === 'dialog' || e.role === 'alert' || e.role === 'alertdialog' || e.role === 'sheet')
        if (dialog >= 0) {
          const meant = classifyLabel(`${snapshot.elements[dialog]!.name} ${indexOf(snapshot).textUnder(dialog).replace(/\bcancel\b/gi, ' ')}`)
          if (meant) return [meant, 'Enter confirms a dialog that says so']
        }
      }
      return ['edit', 'it presses a key']
    }
  }
}
