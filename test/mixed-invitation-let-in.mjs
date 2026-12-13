import { createHash } from 'node:crypto'

const digest = value => createHash('sha256').update(value).digest('hex')
const hex = /^[0-9a-f]{64}$/

// A member request is bound to the participant by the real room session.
// Never select an invitation, an away-room card or a display name.
export async function letInReplacement(page, expected, removed, roomTitle, timeout = 45_000) {
  if (![expected, removed, roomTitle].every(value => typeof value === 'string' && hex.test(value)) || expected === removed) {
    throw new Error('Distinct replacement, removed participant and room digests required')
  }
  const cards = page.locator('#approvals .approvalCard.knock[data-away="false"][data-request^="known:"]')
  await cards.first().waitFor({ state: 'visible', timeout })
  if (await cards.count() !== 1) throw new Error('Ambiguous member requests')
  // Hold the exact element. A locator that re-resolves after a re-render
  // could approve a different participant in the same position.
  const card = await cards.elementHandle({ timeout })
  const participant = /^known:([0-9a-f]{64})$/.exec(await card.getAttribute('data-request'))?.[1]
  if (!participant || digest(participant) !== expected) throw new Error('Wrong pending member')
  const button = await card.$('button.primary')
  if (!button || (await button.textContent())?.trim() !== 'Let in' || !await button.isEnabled() ||
      !await page.locator('#roomArea').isVisible() || digest(await page.locator('#roomTitle').textContent()) !== roomTitle ||
      !await card.evaluate(el => el.isConnected && el.dataset.away === 'false' && !!el.closest('#approvals'))) {
    throw new Error('Member approval state changed')
  }
  await button.click({ timeout })
  await card.waitForElementState('hidden', { timeout })
  return { letInClicked: true, participantSha256: digest(participant), roomTitleSha256: roomTitle }
}
