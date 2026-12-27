/** Everything a way in needs: the machines, the record, the console and one session over them. */
import { consoleNotifier } from './console/server.js'
import { readComputers } from './core/computers.js'
import { Session } from './core/session.js'
import { Store } from './core/store.js'
import type { Machine } from './core/types.js'
import { BrowserMachine } from './machines/browser.js'
import { LocalMachine } from './machines/local.js'
import { cloudMachine } from './remote/cloud.js'
import { sshMachine } from './remote/ssh.js'

export interface App {
  session: Session
  store: Store
  close(): Promise<void>
}

/** This computer, its browser, the computers the person added and a cloud desktop. */
export function allMachines(): Machine[] {
  return [new LocalMachine(), new BrowserMachine(), ...readComputers().map(computer => sshMachine(computer)), cloudMachine()]
}

export function createApp(options: { machines?: Machine[]; store?: Store } = {}): App {
  const store = options.store ?? new Store()
  const console_ = consoleNotifier(store)
  const session = new Session({ machines: options.machines ?? allMachines(), store, notify: console_.notify })
  let closing: Promise<void> | undefined
  return {
    session,
    store,
    close: () => closing ??= (async () => {
      await console_.close().catch(() => {})
      await session.close()
    })(),
  }
}
