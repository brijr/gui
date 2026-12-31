import { afterAll, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { BoardFrame } from '../src/shared/types'

// The DOM over the canvas board. Its modules reach for `window.gui` as they load.
const realWindow = globalThis.window
globalThis.window = {
  gui: { getSymbols: () => Promise.resolve({}) },
} as unknown as Window & typeof globalThis
afterAll(() => {
  globalThis.window = realWindow
})
const { BoardOverlay } = await import('../src/renderer/src/board/overlay')

const frame = (i: number, more: Partial<BoardFrame> = {}): BoardFrame => ({
  ...{ id: `f${i}`, name: `F${i}`, x: (i % 40) * 1520, y: Math.floor(i / 40) * 980 },
  ...{ width: 1440, height: 900, version: 1, captured: true, rendering: false, ...more },
})

/** Each frame's tile, as its opening tag and what's in it. */
function tiles(frames: BoardFrame[], zoom: number) {
  const html = renderToStaticMarkup(
    <BoardOverlay
      layer={{ current: null }}
      camera={{ x: 0, y: 0, zoom }}
      size={{ width: 1400, height: 900 }}
      hand={false}
      frames={frames}
      sections={[]}
      selected={new Set(frames.map(({ id }) => id))}
      single={null}
      picked={[]}
      renaming={null}
      renamingSection={null}
      active={null}
      tiles="t"
      labels={{
        selectFrame: () => {},
        renameFrame: () => {},
        renamedFrame: () => {},
        renamedSection: () => {},
      }}
      announcement=""
    />,
  )
  return [...html.matchAll(/<div id="[^"]*" data-frame="[^>]*>(?:<div[^>]*>[^<]*)*/g)].map(
    ([tile]) => tile,
  )
}

test('a frame’s tile isn’t a positioned box, which the browser would go through at every step', () => {
  const POSITIONED = /\b(absolute|relative|fixed|sticky)\b|overflow-|transform/
  const many = Array.from({ length: 1000 }, (_, i) => frame(i))
  const drawn = tiles(many, 0.02)
  expect(drawn).toHaveLength(1000)
  expect(drawn.filter((tile) => POSITIONED.test(tile))).toEqual([])
  expect(drawn[41]).toContain('margin-left:1520px;margin-top:980px;width:1440px;height:900px')
  // Nor while their thumbnails are made, this far out: "Rendering…" would be cut short on it.
  const waiting = many.map((each) => ({ ...each, captured: false }))
  expect(tiles(waiting, 0.02).filter((tile) => POSITIONED.test(tile))).toEqual([])
  // Close enough to read, it's said.
  const said = tiles([frame(0, { captured: false }), frame(1, { rendering: true })], 0.5)
  expect(said).toHaveLength(2)
  for (const tile of said) {
    expect(tile).toContain('Rendering…')
    // By a box in the tile that lets presses through. A positioned tile lies above every later
    // one, so a press where two overlap would pick the lower.
    const [own, box] = tile.split('><')
    expect(own).not.toMatch(POSITIONED)
    expect(box).toMatch(/pointer-events-none absolute overflow-hidden/)
  }
})
