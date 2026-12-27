/** Everything a way in needs: the machines, the record, the console and one session over them. */
import { consoleNotifier } from './console/server.js'
import { Session } from './core/session.js'
import { Store } from './core/store.js'
import type { Machine } from './core/types.js'
import { BrowserMachine } from './machines/browser.js'
import { LocalMachine } from './machines/local.js'

export interface App {
  session: Session
  store: Store
  close(): Promise<void>
}

export function createApp(options: { machines?: Machine[]; store?: Store } = {}): App {
  const store = options.store ?? new Store()
  const console_ = consoleNotifier(store)
  const session = new Session({ machines: options.machines ?? [new LocalMachine(), new BrowserMachine()], store, notify: console_.notify })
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
