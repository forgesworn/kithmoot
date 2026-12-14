import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from '@playwright/test'
import { letInReplacement } from './mixed-invitation-let-in.mjs'

test('only the expected replacement in the current room receives the actual click', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const digest = value => createHash('sha256').update(value).digest('hex')
  const removed = 'a'.repeat(64), fresh = 'b'.repeat(64), other = 'c'.repeat(64)
  const card = (id, away = false) => `<div class="approvalCard knock" data-request="known:${id}" data-away="${away}">
    <button class="primary" onclick="document.title=this.parentNode.dataset.request;this.parentNode.remove()">Let in</button></div>`
  const render = html => page.setContent(`<main id="roomArea"><span id="roomTitle">B4</span><div id="approvals">${html}</div></main>`)
  const approve = () => letInReplacement(page, digest(fresh), digest(removed), digest('B4'), 1500)
  for (const html of [card(removed), card(other), card(other) + card(fresh), card(fresh).replace('Let in', 'Accept')]) {
    await render(html)
    await assert.rejects(approve)
    assert.equal(await page.title(), '')
  }
  await render(card(fresh))
  await assert.rejects(letInReplacement(page, digest(fresh), digest(fresh), digest('B4')))
  await assert.rejects(letInReplacement(page, digest(fresh), digest(removed), digest('different room')))
  assert.equal(await page.title(), '')
  await render(card(other, true) + card(fresh))
  assert.deepEqual(await approve(), { letInClicked: true, participantSha256: digest(fresh), roomTitleSha256: digest('B4') })
  assert.equal(await page.title(), 'known:' + fresh)
})
