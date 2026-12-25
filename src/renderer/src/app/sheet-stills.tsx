import { useEffect, useRef, useSyncExternalStore } from 'react'
import { SHEET_STILLS_PORT } from '../../../shared/ipc'
import type { SheetStill, SheetStillsAnswer, SheetStillsMessage } from '../../../shared/types'
import { animateFade, motionMs } from '../lib/motion'

/**
 * Pictures of the tab's views under a sheet (main/sheet-stills.ts), each where its view is, at
 * the screen's resolution: over the rest of this page, as the views are, and under the
 * sheet's scrim, which dims them. Main hides the views and opens the sheet once they're on
 * screen here, so under it the window stays as it was; once it has closed and the views are
 * back over them, they go. The window resizing or its appearance changing fades them out, as
 * they'd no longer match it (main does the same when anything else moves a view).
 */
export function SheetStills() {
  const layer = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = layer.current
    if (!root) return
    // Each sheet's pictures come through a port of their own, which the preload hands on.
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.data?.type !== SHEET_STILLS_PORT) return
      const port = event.ports[0]
      if (port) drawStills(root, port)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  return (
    <div
      ref={layer}
      data-sheet-stills=""
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-popover"
    />
  )
}

/** How many sheets' pictures are on screen: one, or two for a moment as one replaces another */
let shownCount = 0
const shownWatchers = new Set<() => void>()

function countShown(change: 1 | -1) {
  shownCount += change
  for (const watch of shownWatchers) watch()
}

/**
 * The views are pictured under a sheet now: what this page draws around one (the preview's
 * device frame) stays with its picture.
 */
export function useStillsShown() {
  return useSyncExternalStore(
    (watch) => {
      shownWatchers.add(watch)
      return () => shownWatchers.delete(watch)
    },
    () => shownCount > 0,
  )
}

/** One sheet's pictures, from its port: drawn, said to be on screen, then let go. */
function drawStills(root: HTMLElement, port: MessagePort) {
  const group = document.createElement('div')
  let phase: 'coming' | 'shown' | 'gone' = 'coming'
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  const stale = () => go(true)
  window.addEventListener('resize', stale)
  scheme.addEventListener('change', stale)

  function go(fade: boolean) {
    if (phase === 'gone') return
    const shown = phase === 'shown'
    phase = 'gone'
    window.removeEventListener('resize', stale)
    scheme.removeEventListener('change', stale)
    port.close()
    const release = () => {
      for (const canvas of group.querySelectorAll('canvas'))
        canvas.getContext('bitmaprenderer')?.transferFromImageBitmap(null)
      group.remove()
      if (shown) countShown(-1)
    }
    if (!fade || !shown) return release()
    animateFade(1, 0, motionMs('--motion-fade'), {
      update: (opacity) => {
        group.style.opacity = String(opacity)
      },
      rest: release,
    })
  }

  async function show(stills: SheetStill[]) {
    const decoded = await Promise.allSettled(
      stills.map(({ data, type }) =>
        createImageBitmap(new Blob([data as Uint8Array<ArrayBuffer>], { type })),
      ),
    )
    const bitmaps = decoded.flatMap((each) => (each.status === 'fulfilled' ? [each.value] : []))
    if (phase !== 'coming' || bitmaps.length !== stills.length) {
      for (const bitmap of bitmaps) bitmap.close()
      if (phase === 'coming') {
        port.postMessage({ type: 'failed' } satisfies SheetStillsAnswer)
        go(false)
      }
      return
    }
    stills.forEach((still, index) => {
      const bitmap = bitmaps[index]
      if (bitmap) group.append(stillCanvas(still, bitmap))
    })
    root.append(group)
    // On screen once a frame has been drawn with them in it, and one more has begun: theirs
    // can reach the screen a frame late (the pictures are large), and the views mustn't hide
    // before it has.
    await framesBegun(3)
    if (phase !== 'coming') return
    phase = 'shown'
    countShown(1)
    port.postMessage({ type: 'painted' } satisfies SheetStillsAnswer)
  }

  port.onmessage = ({ data }: MessageEvent<SheetStillsMessage>) => {
    if (data.type === 'drop') go(data.fade)
    else if (phase === 'coming') void show(data.stills)
  }
}

/** Resolves as the `count`th frame from now begins. */
function framesBegun(count: number) {
  return new Promise<void>((resolve) => {
    let left = count
    const step = () => {
      left -= 1
      if (left > 0) requestAnimationFrame(step)
      else resolve()
    }
    requestAnimationFrame(step)
  })
}

/** A view's picture as the view was: its rect in CSS pixels, its pixels the screen's. */
function stillCanvas({ rect }: SheetStill, bitmap: ImageBitmap) {
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.className = 'absolute'
  canvas.style.left = `${rect.x}px`
  canvas.style.top = `${rect.y}px`
  canvas.style.width = `${rect.width}px`
  canvas.style.height = `${rect.height}px`
  canvas.getContext('bitmaprenderer')?.transferFromImageBitmap(bitmap)
  return canvas
}
