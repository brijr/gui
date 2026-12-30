import { expect, type Locator } from '@playwright/test'
import { ANSWER_AFTER_MS } from '../../src/shared/types'
import { sleep } from './env'

/**
 * Waits until a click on a waiting card's button counts: only once it has been on screen for a
 * moment, or it may have been meant for what was there before (renderer/src/chat/aim.ts). Twice
 * that long, as a busy machine is late to draw it.
 */
export async function untilSeen(button: Locator) {
  await expect(button).toBeVisible()
  await sleep(ANSWER_AFTER_MS * 2)
}

/** Clicks a waiting card's button, as someone who has read the card does. */
export async function clickAnswer(button: Locator) {
  await untilSeen(button)
  await button.click()
}
