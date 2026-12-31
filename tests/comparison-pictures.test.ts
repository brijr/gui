import { expect, mock, test } from 'bun:test'
import type { ProjectTab as Tab } from '../src/main/tab'
import type { ComparisonView, Picked, Turn } from '../src/shared/types'
import { ELECTRON_EXPORTS } from './electron-stand-in'

// What the view over the window gets of a change's before and after (tab.ts `captureAfter`,
// `openComparison`); how a large picture is made is thumbnail.test.ts's.

/** Any image is 1600 by 800; its thumbnail's URL has its size in it, and so has a larger one's. */
const image = (width = 1600, height = 800): object => ({
  isEmpty: () => false,
  getSize: () => ({ width, height }),
  resize: (size: { width: number; height: number }) => image(size.width, size.height),
  toDataURL: () => `png ${width}`,
  toJPEG: () => Buffer.from(`${width}`),
  toBitmap: () => Buffer.from([0, 0, 0, 255]),
})
const nativeImage = {
  createFromDataURL: (url: string) => image(url.startsWith('png ') ? Number(url.slice(4)) : 1600),
  createFromBitmap: (_: Buffer, { width, height }: { width: number; height: number }) =>
    image(width, height),
}
mock.module('electron', () => ({ ...ELECTRON_EXPORTS, nativeImage }))
const { ProjectTab } = await import('../src/main/tab')

const wide = (src: string | null | undefined) =>
  src ? Number(Buffer.from(src.split(',')[1], 'base64').toString()) : null

test('the view over the window gets large pictures, and the chat keeps its small ones', async () => {
  const turn = { id: 'turn', preview: { before: 'small before', after: null } } as unknown as Turn
  let opened: Omit<ComparisonView, 'id'> | null = null
  const chat = {
    previewOf: () => turn.preview,
    setPreviewAfter(_: string, after: string | null) {
      if (after) turn.preview = { before: 'small before', after, size: { width: 320, height: 160 } }
    },
  }
  let picture: object | null = null
  const tab: Tab = Object.assign(Object.create(ProjectTab.prototype), {
    largeShots: new WeakMap(),
    state: { preview: { visible: true } },
    host: {
      isActive: () => true,
      openComparison: (view: Omit<ComparisonView, 'id'>) => {
        opened = view
      },
    },
    resources: { chat, previewTools: { picture: async () => ({ picture, area: {} }) } },
  })
  Object.defineProperty(tab, 'showsPhone', { value: false })
  const capture = Reflect.get(tab, 'captureAfter') as (...args: unknown[]) => Promise<void>
  const shown = { kind: 'element', selector: 'h1' } as unknown as Picked
  const open = () => {
    tab.openComparison('turn', 'after')
    return opened
  }

  // No picture could be taken: nothing to show, large or small.
  await capture.call(tab, chat, 'turn', shown, 'data:before')
  expect(open()).toBeNull()

  picture = image()
  await capture.call(tab, chat, 'turn', shown, 'data:before')
  // Opened before the large ones are there, it shows the small ones.
  expect(open()).toMatchObject({ before: 'small before', size: { width: 320 } })
  expect(wide(open()?.after)).toBe(320)
  while (wide(open()?.after) === 320) await new Promise((resolve) => setTimeout(resolve, 5))
  expect(wide(open()?.after)).toBe(1200)
  expect(wide(open()?.before)).toBe(1200)
  expect(open()?.size).toEqual({ width: 1200, height: 600 })
  expect(turn.preview?.before).toBe('small before')
  expect(wide(turn.preview?.after)).toBe(320)
})
