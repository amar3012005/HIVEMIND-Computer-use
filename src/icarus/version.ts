import { createRequire } from 'node:module'

export const VERSION: string = (createRequire(import.meta.url)('../package.json') as { version: string }).version

/** True when these files were installed as a package, not run from a copy of the repository. */
export const FROM_PACKAGE = new URL(import.meta.url).pathname.split('/').includes('node_modules')
