import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const css = readFileSync('src/renderer/src/styles.css', 'utf8')

/** The at-rules and selectors around each place `name` is set, outermost first. */
function settings(name: string): string[][] {
  const found: string[][] = []
  const around: string[] = []
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const [, text = '', mark] of plain.matchAll(/([^{};]*)([{};])/g)) {
    if (mark === '{') around.push(text.trim())
    else {
      if (text.trim().startsWith(`${name}:`)) found.push([...around])
      if (mark === '}') around.pop()
    }
  }
  return found
}

test('with more contrast on, a segmented control’s chosen segment has an outline', () => {
  const places = settings('--elevation-control')
  expect(places.length).toBeGreaterThan(1)
  // The last one set wins, in light and in dark.
  expect(places.at(-1)?.[0]).toContain('prefers-contrast: more')
})
