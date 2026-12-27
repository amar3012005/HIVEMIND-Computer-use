// The browser adapter of the cloud desktop worker, on a real browser.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { chromium } from 'playwright-core'
import { findBrowser } from '../dist/machines/browser.js'
import { PlaywrightDriver } from '../src/operator/playwright-driver.mjs'

const skip = findBrowser() ? false : 'no browser installed (set ICARUS_BROWSER_PATH)'

describe('cloud desktop browser adapter', { skip }, () => {
  it('clicks the element it read, not the one with the same number, and nothing once it is gone', async () => {
    const browser = await chromium.launch({ executablePath: findBrowser() })
    try {
      const page = await browser.newPage()
      await page.setContent(`
        <button style="display:none" onclick="window.pressed='Delete account'">Delete account</button>
        <button onclick="window.pressed='Cancel'">Cancel</button>
        <button onclick="window.pressed='Help'">Help</button>`)
      page.setDefaultTimeout(2000)
      const driver = new PlaywrightDriver({ browser, page })
      const { candidates } = await driver.observe()
      assert.deepEqual(candidates.map(c => c.name), ['Cancel', 'Help'])
      assert.deepEqual(candidates.map(c => c.id), ['dom-0', 'dom-1'])
      await driver.click(candidates[0])
      assert.equal(await page.evaluate(() => window.pressed), 'Cancel')

      await page.evaluate(() => { window.pressed = null; document.body.innerHTML = '<button onclick="window.pressed=\'Pay\'">Pay</button>' })
      await assert.rejects(() => driver.click(candidates[0]))
      assert.equal(await page.evaluate(() => window.pressed), null)
    } finally { await browser.close() }
  })
})
