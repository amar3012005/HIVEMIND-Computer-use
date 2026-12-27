/** What the other computer's shell is asked to run to start the far end. */
import { VERSION } from '../version.js'
import { MARKER, NO_NODE } from './protocol.js'

export const quoteSh = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

export function agentScript(options: { command?: string; prepare?: string } = {}): string {
  const steps = [
    `echo ${MARKER}`,
    // A login without a terminal often misses the places Node is installed in.
    '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1',
    'PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"',
    ...(options.prepare ? [options.prepare] : []),
    ...(options.command
      ? [`exec ${options.command}`]
      : [`command -v npx >/dev/null 2>&1 || { echo ${NO_NODE}; exit 127; }`, `exec npx -y icarus-computer-use@${VERSION} agent`]),
  ]
  return `sh -lc ${quoteSh(steps.join('; '))}`
}
