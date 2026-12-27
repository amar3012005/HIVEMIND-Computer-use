import { CREDENTIAL_FIELD } from './risk.js'
import type { Element, Snapshot } from './types.js'

const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton'])

export function isSecretField(element: Element): boolean {
  return !!element.secret || element.role === 'password' || (FIELD_ROLES.has(element.role) && CREDENTIAL_FIELD.test(element.name))
}

/** Whatever a machine read, a secret's value goes no further than this. Changes the snapshot it is given. */
export function maskSecrets(snapshot: Snapshot): Snapshot {
  const secrets: string[] = []
  for (const element of snapshot.elements) {
    if (!isSecretField(element)) continue
    element.secret = true
    if (element.value && element.value !== '•') { secrets.push(element.value); element.value = '•' }
  }
  for (const secret of secrets.filter(s => s.length >= 4)) {
    for (const element of snapshot.elements) {
      if (element.name.includes(secret)) element.name = element.name.replaceAll(secret, '•')
      if (element.value?.includes(secret)) element.value = element.value.replaceAll(secret, '•')
    }
  }
  return snapshot
}
