import { useLayoutEffect, useRef, useState } from 'react'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Ellipsis } from '../lib/icons'
import { menuPoint } from '../lib/menu-point'
import { PathText } from '../lib/path-text'
import { GroupLabel } from '../lib/surface'
import { Button, IconButton, PRESS, TIGHT_HIT_AREA } from '../lib/ui'
import type { Recent } from './recents'

/** Three rows of three: more are a press away. */
const SOME = 9

/**
 * The start screen's projects and canvases as pictures, the last one used first. As many across
 * as fit, three at most. One taken off the list leaves the keyboard on its neighbor, and the last
 * one to `onEmptied`.
 */
export function RecentTiles({ items, onEmptied }: { items: Recent[]; onEmptied: () => void }) {
  const [all, setAll] = useState(false)
  const shown = all ? items : items.slice(0, SOME)
  const list = useRef<HTMLUListElement>(null)
  // The tile that has the keyboard: when it goes, so would the user's place.
  const place = useRef<{ id: string; index: number } | null>(null)
  const focusTile = (index: number) =>
    list.current?.children[index]?.querySelector('button')?.focus({ preventScroll: true })

  useLayoutEffect(() => {
    const last = place.current
    if (!last || shown.some((item) => item.id === last.id)) return
    place.current = null
    if (shown.length > 0) focusTile(Math.min(last.index, shown.length - 1))
    else onEmptied()
  })

  if (items.length === 0) return null
  return (
    <section aria-labelledby="recent" className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <GroupLabel id="recent" as="h2">
          Recent
        </GroupLabel>
        {shown.length < items.length && (
          <Button
            variant="ghost"
            size="sm"
            bleed="end"
            className="-my-1.5"
            onClick={() => {
              setAll(true)
              // The button goes: the keyboard is on the first of the ones it brought.
              requestAnimationFrame(() => focusTile(SOME))
            }}
          >
            Show all
          </Button>
        )}
      </div>
      {/* Pulled out by the tiles' inset, as StartRows is: only the pointer's fill reaches past. */}
      <ul
        ref={list}
        className="-m-2 grid grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))] gap-y-1"
      >
        {shown.map((item, index) => (
          <li
            key={item.id}
            className="group/tile relative min-w-0"
            onFocus={() => {
              place.current = { id: item.id, index }
            }}
            onBlur={({ target }) => {
              // Not when it's the window that lost the keyboard, to the tile's own menu say.
              if (document.activeElement !== target) place.current = null
            }}
          >
            <Tile item={item} />
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * One project or canvas: its picture, its name and when it was last used. Its menu is the "more"
 * button's, or a right-click's.
 */
function Tile({ item }: { item: Recent }) {
  const { id, canvas, name, when, said, folder, missing } = item
  const open = () => (canvas ? gui.openBoard(id) : void gui.openRecent(id))
  const showMenu = canvas ? gui.showRecentBoardMenu : gui.showRecentProjectMenu
  return (
    <>
      <button
        type="button"
        title={[name, folder, said].filter(Boolean).join('\n')}
        // What a screen reader says after the name and the time, instead of the title.
        aria-description={said ?? folder ?? undefined}
        onClick={open}
        onContextMenu={(event) => {
          event.preventDefault()
          // From the keyboard it has no point of its own.
          const { clientX: x, clientY: y } = event
          showMenu(id, x || y ? { x, y } : menuPoint(event.currentTarget))
        }}
        className={cn(
          'flex w-full flex-col gap-2 rounded-xl p-2 text-left transition-opacity group-hover/tile:bg-hover focus-visible:-outline-offset-2',
          PRESS,
        )}
      >
        <Picture item={item} />
        <span className="flex w-full min-w-0 flex-col">
          <span className={cn('own-direction truncate', missing ? 'text-muted' : 'text-fg')}>
            {name}
          </span>
          {/* Room for the button beside it, which only covers this line. */}
          <span className="truncate pr-7 text-caption text-subtle tabular-nums group-hover/tile:text-muted">
            {when}
          </span>
        </span>
      </button>
      <div className="absolute right-1.5 bottom-1.5 flex opacity-0 group-hover/tile:opacity-100 group-hover/tile:transition-opacity group-hover/tile:duration-(--motion-pop) group-has-[:focus-visible]/tile:opacity-100 [@media(hover:none)]:opacity-100">
        <IconButton
          label={`More for ${name}`}
          icon={Ellipsis}
          size="sm"
          aria-haspopup="menu"
          className={TIGHT_HIT_AREA}
          onClick={(event) => showMenu(id, menuPoint(event.currentTarget))}
        />
      </div>
    </>
  )
}

/**
 * The app as it was left, from its top (a phone's screen whole), or a canvas's first frames on the
 * canvas's own ground. Without one, what tells it apart instead: its last message, or else only
 * where it is. The tile is as large before its picture is there.
 */
function Picture({ item }: { item: Recent }) {
  const [tall, setTall] = useState(false)
  const [drawn, setDrawn] = useState(false)
  // Damaged, or gone since: as if there were none.
  const [broken, setBroken] = useState<readonly string[]>([])
  const pictures = item.pictures.filter((picture) => !broken.includes(picture))
  const whole = item.canvas || tall
  return (
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none relative block aspect-8/5 w-full overflow-hidden rounded-lg',
        // Words alone are on paper; the canvas's ground would make a wall of gray of them.
        pictures.length > 0 ? 'bg-fill' : 'bg-surface',
      )}
    >
      {pictures.length > 0 ? (
        <span
          className={cn(
            'absolute inset-0 transition-opacity duration-(--motion-fade)',
            !drawn && 'opacity-0',
            whole && 'flex flex-wrap place-content-center items-center gap-1.5 p-3',
          )}
        >
          {pictures.map((picture, index) => (
            <img
              // The next picture of the same app takes this one's place once it's loaded.
              key={item.canvas ? picture : index}
              src={picture}
              alt=""
              draggable={false}
              onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
                setTall(naturalHeight > naturalWidth)
                setDrawn(true)
              }}
              onError={() => setBroken((sources) => [...sources, picture])}
              className={cn(
                item.canvas
                  ? 'max-h-2/5 max-w-3/10 rounded-sm object-contain'
                  : tall
                    ? 'h-full rounded-sm object-contain'
                    : 'size-full object-cover object-top',
              )}
            />
          ))}
        </span>
      ) : item.said ? (
        <span className="absolute inset-0 p-3">
          <span className="own-direction line-clamp-4 text-small text-muted">{item.said}</span>
        </span>
      ) : (
        <span className="absolute inset-0 flex p-3 text-caption text-subtle">
          {item.folder ? <PathText path={item.folder} /> : 'Canvas'}
        </span>
      )}
      {/* Over the picture, whose own edge may be the window's color. */}
      <span className="absolute inset-0 rounded-lg border border-line" />
    </span>
  )
}
