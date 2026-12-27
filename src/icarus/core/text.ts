/** One line, at most `max` characters: screen text never breaks the layout around it. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${[...flat].slice(0, max - 1).join('')}…`
}

export function quote(text: string, max: number): string {
  return JSON.stringify(clip(text, max))
}

const SECRET_PARAM = /token|key|secret|passw|pwd|auth|code|sig|session|otp|credential|jwt/i

/** An address as it may be written down: no sign-in, no secret-looking values, no fragment with one. */
export function safeUrl(url: string): string {
  let parsed: URL
  try { parsed = new URL(url) } catch { return url }
  if (!/^https?:$/.test(parsed.protocol)) return url
  if (parsed.username || parsed.password) { parsed.username = ''; parsed.password = '' }
  for (const name of [...parsed.searchParams.keys()]) if (SECRET_PARAM.test(name)) parsed.searchParams.set(name, '…')
  if (SECRET_PARAM.test(parsed.hash)) parsed.hash = ''
  return parsed.href.replaceAll('%E2%80%A6', '…')
}
