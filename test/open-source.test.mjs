import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { render } from '../scripts/third-party.mjs'

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const json = name => JSON.parse(read(name))

test('the list of used packages matches the lockfile', () => {
  assert.equal(read('THIRD_PARTY.md'), render(), 'run `npm run third-party` and commit the result')
})

test('the licence files travel with the package', () => {
  const { files, license } = json('package.json')
  assert.equal(license, 'Apache-2.0')
  for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY.md', 'SECURITY.md']) {
    assert.ok(read(name).length > 100, `${name} is there`)
    assert.ok(files.includes(name), `${name} is named in files`)
  }
})

test('the plugin starts the version this repository builds', () => {
  const { version } = json('package.json')
  assert.equal(json('plugin/.claude-plugin/plugin.json').version, version)
  assert.deepEqual(json('plugin/.mcp.json').mcpServers['icarus-computer-use'].args, ['-y', `icarus-computer-use@${version}`])
})
