import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import {
  CUSTOM_VIEWPORT_SIDE,
  type CustomViewport,
  customSize,
  customViewportOf,
  MAX_PRESET_NAME,
  type Viewport,
  type ViewportPreset,
  type ViewportPresetScope,
  viewportCategoryForSize,
  viewportPreset,
  viewportSpec,
} from '../../../shared/types'
import { searchPopularViewports } from '../../../shared/viewport-catalog'
import { gui } from '../lib/api'
import { cn } from '../lib/cn'
import { Dialog } from '../lib/dialog'
import { Field, Input } from '../lib/field'
import { Check, Laptop, Monitor, Plus, Search, Smartphone, Tablet, Trash2 } from '../lib/icons'
import { motionMs, usePresence } from '../lib/motion'
import { Button, IconButton, SegmentedControl } from '../lib/ui'

/** What the sheet starts on when the preview has no size of its own (Desktop, a phone). */
const START = { width: 1280, height: 800 }
const RANGE = `${CUSTOM_VIEWPORT_SIDE.min}–${CUSTOM_VIEWPORT_SIDE.max} px`

const CATEGORY_ICONS = {
  mobile: Smartphone,
  tablet: Tablet,
  laptop: Laptop,
  desktop: Monitor,
} as const

type SheetTab = 'presets' | 'custom'

interface QuickPreset {
  key: string
  name: string
  label: string
  width: number
  height: number
  savedViewport?: CustomViewport
}

/** Only digits, as many as the largest side has. */
const sideDigits = (value: string) =>
  value.replace(/\D/g, '').slice(0, String(CUSTOM_VIEWPORT_SIDE.max).length)

const sideFits = (value: string) =>
  customViewportOf(Number(value), CUSTOM_VIEWPORT_SIDE.min) !== null

const matchesQuery = (preset: QuickPreset, query: string) => {
  if (!query) return true
  const size = `${preset.width}x${preset.height}`
  const sizeLabel = `${preset.width} × ${preset.height}`
  return (
    preset.label.toLowerCase().includes(query) ||
    preset.name.toLowerCase().includes(query) ||
    size.includes(query) ||
    sizeLabel.toLowerCase().includes(query)
  )
}

/**
 * Custom Size…, from the viewport menu or a canvas's Frame menu.
 * Two dedicated workflows:
 * - Presets: browse, filter, add/remove multiple presets immediately, or click one to apply.
 * - Custom: add a named width × height size (saved to menus and shown/framed on submit).
 */
export function ViewportSheet({
  open,
  viewport,
  presets = [],
  forFrame,
  canScopeProject = false,
}: {
  open: boolean
  viewport: Viewport
  presets?: readonly ViewportPreset[]
  forFrame: boolean
  canScopeProject?: boolean
}) {
  // Mounted on through the Dialog's fade out, which takes --motion-pop.
  const shown = usePresence(open, motionMs('--motion-pop'))
  if (!shown) return null
  const start = forFrame ? START : (viewportSpec(viewport).size ?? START)
  return (
    <Sheet
      open={open}
      activeViewport={viewport}
      start={start}
      presets={presets}
      forFrame={forFrame}
      canScopeProject={canScopeProject && !forFrame}
    />
  )
}

function Sheet({
  open,
  activeViewport,
  start,
  presets,
  forFrame,
  canScopeProject,
}: {
  open: boolean
  activeViewport: Viewport
  start: { width: number; height: number }
  presets: readonly ViewportPreset[]
  forFrame: boolean
  canScopeProject: boolean
}) {
  const id = useId()
  const searchField = useRef<HTMLInputElement>(null)
  const nameField = useRef<HTMLInputElement>(null)
  const [tab, setTab] = useState<SheetTab>('presets')
  const [name, setName] = useState('')
  const [width, setWidth] = useState(String(start.width))
  const [height, setHeight] = useState(String(start.height))
  const [scope, setScope] = useState<ViewportPresetScope>('global')
  const [query, setQuery] = useState('')
  const effectiveScope: ViewportPresetScope = canScopeProject ? scope : 'global'
  const preset = viewportPreset(name, Number(width), Number(height))
  const close = () => gui.setViewportSheetOpen(false)

  useEffect(() => {
    if (!open || !canScopeProject) setScope('global')
  }, [open, canScopeProject])

  // After the dialog opens (which would focus Close) or when switching tabs.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (tab === 'presets') searchField.current?.focus()
      else nameField.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [tab])

  const savePreset = (
    pickedName: string,
    pickedWidth: number,
    pickedHeight: number,
    select: boolean,
  ) => {
    const next = viewportPreset(pickedName, pickedWidth, pickedHeight)
    if (!next) return
    if (forFrame && select) {
      gui.boardAddCustomFrame(next.name, pickedWidth, pickedHeight)
      close()
      return
    }
    gui.addViewportPreset(next.name, pickedWidth, pickedHeight, effectiveScope, select)
    if (select) close()
  }

  const pickPreset = (item: QuickPreset) => {
    if (!forFrame && item.savedViewport) {
      gui.setViewport(item.savedViewport)
      close()
      return
    }
    savePreset(item.name, item.width, item.height, true)
  }

  const submitCustom = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!preset) return
    savePreset(preset.name, Number(width), Number(height), true)
  }

  const trimmedQuery = query.trim().toLowerCase()
  const savedViewports = new Set(presets.map((entry) => entry.viewport))
  const savedItems: QuickPreset[] = presets
    .flatMap((entry) => {
      const size = customSize(entry.viewport)
      if (!size) return []
      return [
        {
          key: `saved:${entry.viewport}`,
          name: entry.name,
          label: entry.name || `${size.width} × ${size.height}`,
          width: size.width,
          height: size.height,
          savedViewport: entry.viewport,
        },
      ]
    })
    .filter((item) => matchesQuery(item, trimmedQuery))

  const popularItems: QuickPreset[] = searchPopularViewports(query)
    .map((entry) => ({
      key: `popular:${entry.width}x${entry.height}:${entry.name}`,
      name: entry.name,
      label: entry.name,
      width: entry.width,
      height: entry.height,
    }))
    .filter((item) => Boolean(trimmedQuery) || !savedViewports.has(`${item.width}x${item.height}`))

  const renderPresetRow = (item: QuickPreset) => {
    const Icon = CATEGORY_ICONS[viewportCategoryForSize(item.width, item.height)]
    const isActive = !forFrame && item.savedViewport === activeViewport
    return (
      <div
        key={item.key}
        className={cn(
          'flex items-center gap-1 pr-1.5 transition-colors hover:bg-hover focus-within:bg-hover',
          isActive && 'bg-hover',
        )}
      >
        <button
          type="button"
          onClick={() => pickPreset(item)}
          className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-1 pl-3 text-left outline-none"
        >
          <Icon className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-small text-fg">{item.label}</span>
          <span className="shrink-0 text-caption text-subtle tabular-nums">
            {item.width} × {item.height}
          </span>
          {isActive && <Check className="size-3.5 shrink-0 text-accent" aria-hidden="true" />}
        </button>
        {item.savedViewport ? (
          <IconButton
            size="sm"
            label={`Remove ${item.label}`}
            title={`Remove ${item.label}`}
            icon={Trash2}
            onClick={() => gui.removeViewportPreset(item.savedViewport as CustomViewport)}
          />
        ) : (
          <IconButton
            size="sm"
            label={`Add ${item.label}`}
            title={`Add ${item.label} to saved presets`}
            icon={Plus}
            onClick={() => savePreset(item.name, item.width, item.height, false)}
          />
        )}
      </div>
    )
  }

  const side = (label: string, value: string, set: (value: string) => void) => (
    <div className="min-w-0 flex-1">
      <Field
        label={label}
        htmlFor={`${id}-${label}`}
        hint={RANGE}
        error={sideFits(value) ? undefined : `Must be ${RANGE}`}
      >
        <Input
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => set(sideDigits(event.target.value))}
          className="tabular-nums"
        />
      </Field>
    </div>
  )

  return (
    <Dialog
      open={open}
      onClose={close}
      heading="Custom size"
      footer={
        tab === 'presets' ? (
          <Button variant="primary" onClick={close}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form={`${id}-form`} disabled={!preset}>
              {forFrame ? 'Add frame' : 'Add size'}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl<SheetTab>
            label="Viewport mode"
            value={tab}
            onChange={setTab}
            segments={[
              { value: 'presets', label: 'Presets' },
              { value: 'custom', label: 'Custom' },
            ]}
          />
          {canScopeProject && (
            <SegmentedControl<ViewportPresetScope>
              label="Preset scope"
              value={effectiveScope}
              onChange={setScope}
              segments={[
                { value: 'global', label: 'All projects' },
                { value: 'project', label: 'This project' },
              ]}
            />
          )}
        </div>
        {tab === 'presets' ? (
          <div className="flex flex-col gap-2">
            <Input
              ref={searchField}
              aria-label="Filter presets"
              placeholder="Filter presets…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                const first = savedItems[0] ?? popularItems[0]
                if (first) pickPreset(first)
              }}
              leading={<Search className="ml-2 size-3.5 text-subtle" aria-hidden="true" />}
            />
            <div className="flex max-h-72 flex-col overflow-y-auto rounded-md border-hairline border-line">
              {savedItems.length === 0 && popularItems.length === 0 ? (
                <p className="px-3 py-4 text-center text-small text-subtle">No matching presets.</p>
              ) : (
                <>
                  {savedItems.length > 0 && (
                    <div className="flex flex-col divide-y divide-line">
                      <div className="bg-surface px-3 py-1 text-caption font-medium text-subtle">
                        Saved
                      </div>
                      {savedItems.map(renderPresetRow)}
                    </div>
                  )}
                  {popularItems.length > 0 && (
                    <div
                      className={cn(
                        'flex flex-col divide-y divide-line',
                        savedItems.length > 0 && 'border-t border-line',
                      )}
                    >
                      <div className="bg-surface px-3 py-1 text-caption font-medium text-subtle">
                        Popular
                      </div>
                      {popularItems.map(renderPresetRow)}
                    </div>
                  )}
                </>
              )}
            </div>
            <p className="text-caption text-subtle">
              {forFrame
                ? 'Click a preset to add a frame, or use + and Trash to manage saved presets.'
                : 'Click a preset to switch, or use + and Trash to add and remove multiple.'}
            </p>
          </div>
        ) : (
          <form id={`${id}-form`} onSubmit={submitCustom} className="flex flex-col gap-3">
            <Field
              label="Name"
              htmlFor={`${id}-name`}
              hint={
                forFrame
                  ? 'Optional. The frame, and the Frame and viewport menus, go by this name.'
                  : 'Optional. The viewport menu lists it by this name.'
              }
            >
              <Input
                ref={nameField}
                autoComplete="off"
                maxLength={MAX_PRESET_NAME}
                placeholder={`${width || '…'} × ${height || '…'}`}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <div className="flex items-start gap-3">
              {side('Width', width, setWidth)}
              {side('Height', height, setHeight)}
            </div>
          </form>
        )}
      </div>
    </Dialog>
  )
}
