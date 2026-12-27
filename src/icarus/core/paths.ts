import { chmodSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** Everything Icarus keeps on this machine lives here, readable by its user only. */
export function home(): string {
  return process.env.ICARUS_HOME || path.join(homedir(), '.icarus-computer-use')
}

export function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch { /* a filesystem without modes */ }
  return dir
}

export function homeFile(name: string): string {
  return path.join(ensureDir(home()), name)
}
