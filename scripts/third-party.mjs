// Writes THIRD_PARTY.md from the lockfile: every package an install can bring in.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)

export function render() {
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'))
  const rows = Object.entries(lock.packages)
    .filter(([key, entry]) => key && !entry.dev && !entry.devOptional)
    .map(([key, entry]) => ({ name: key.slice(key.lastIndexOf('node_modules/') + 13), version: entry.version, license: entry.license }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.version.localeCompare(b.version))
  const unknown = rows.filter(row => !row.license)
  if (unknown.length) throw new Error(`No licence named for: ${unknown.map(row => row.name).join(', ')}`)
  const copyleft = rows.filter(row => /\b(A?GPL|SSPL)\b|(?<![L])GPL-|AGPL-/.test(row.license) && !/ OR /.test(row.license))
  if (copyleft.length) throw new Error(`Licence this project does not ship: ${copyleft.map(row => `${row.name} (${row.license})`).join(', ')}`)
  return [
    '# Third-party packages',
    '',
    'The packages installed with ICARUS computer-use. None of them is copied into this repository.',
    'Platform builds are installed only on the system they are for.',
    'Source code for the packages under MPL-2.0 is available from the address on each row.',
    '',
    'Written by `npm run third-party`; do not edit by hand.',
    '',
    '| Package | Version | Licence |',
    '| --- | --- | --- |',
    ...rows.map(row => `| [${row.name}](https://www.npmjs.com/package/${row.name}/v/${row.version}) | ${row.version} | ${row.license} |`),
    '',
  ].join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(new URL('THIRD_PARTY.md', root), render())
