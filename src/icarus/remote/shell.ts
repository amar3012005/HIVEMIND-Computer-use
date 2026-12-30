/** What the other computer's shell is asked to run to start the far end. */
import { FROM_PACKAGE, VERSION } from '../version.js'
import { MARKER, NO_NODE, NOT_INSTALLED } from './protocol.js'

export const quoteSh = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

export function agentScript(options: { command?: string; prepare?: string; fromPackage?: boolean } = {}): string {
  // Only a copy that came as a package may fetch one: from the repository, the name on npm may be anyone's.
  const start = options.fromPackage ?? FROM_PACKAGE
    ? [`command -v npx >/dev/null 2>&1 || { echo ${NO_NODE}; exit 127; }`, `exec npx -y icarus-computer-use@${VERSION} agent`]
    : [`command -v icarus-computer-use >/dev/null 2>&1 || { echo ${NOT_INSTALLED}; exit 127; }`, 'exec icarus-computer-use agent']
  const steps = [
    `echo ${MARKER}`,
    // A login without a terminal often misses the places Node is installed in.
    '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1',
    'PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"',
    ...(options.prepare ? [options.prepare] : []),
    ...(options.command ? [`exec ${options.command}`] : start),
  ]
  return `sh -lc ${quoteSh(steps.join('; '))}`
}
