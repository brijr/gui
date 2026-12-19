import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import {
  CUSTOM_VIEWPORT_SIDE,
  customViewportOf,
  MAX_PRESET_NAME,
  type Viewport,
  viewportPreset,
  viewportSpec,
} from '../../../shared/types'
import { gui } from '../lib/api'
import { Dialog } from '../lib/dialog'
import { Field, Input } from '../lib/field'
import { motionMs, usePresence } from '../lib/motion'
import { Button } from '../lib/ui'

/** What the sheet starts on when the preview has no size of its own (Desktop, a phone). */
const START = { width: 1280, height: 800 }
const RANGE = `${CUSTOM_VIEWPORT_SIDE.min}–${CUSTOM_VIEWPORT_SIDE.max} px`

/** Only digits, as many as the largest side has. */
const sideDigits = (value: string) =>
  value.replace(/\D/g, '').slice(0, String(CUSTOM_VIEWPORT_SIDE.max).length)

const sideFits = (value: string) =>
  customViewportOf(Number(value), CUSTOM_VIEWPORT_SIDE.min) !== null

/**
 * Custom Size…, from the viewport menu or a canvas's Frame menu: a name and a size, added to
 * every window's viewport and Frame menus (deleted in Settings), then shown in the preview at
 * once, or, on a canvas's board (`forFrame`), made a new frame. A modal sheet over the window,
 * open with main's state like the shortcuts sheet: main hides the preview and the chat while
 * it's open, since they're views on top of this page. It starts on the size the preview shows.
 */
export function ViewportSheet({
  open,
  viewport,
  forFrame,
}: {
  open: boolean
  viewport: Viewport
  forFrame: boolean
}) {
  // Mounted on through the Dialog's fade out, which takes --motion-pop.
  const shown = usePresence(open, motionMs('--motion-pop'))
  if (!shown) return null
  const start = forFrame ? START : (viewportSpec(viewport).size ?? START)
  return <Sheet open={open} start={start} forFrame={forFrame} />
}

function Sheet({
  open,
  start,
  forFrame,
}: {
  open: boolean
  start: { width: number; height: number }
  forFrame: boolean
}) {
  const id = useId()
  const nameField = useRef<HTMLInputElement>(null)
  const [name, setName] = useState('')
  const [width, setWidth] = useState(String(start.width))
  const [height, setHeight] = useState(String(start.height))
  const preset = viewportPreset(name, Number(width), Number(height))
  const close = () => gui.setViewportSheetOpen(false)

  // After the dialog opens, which would focus its first control (Close).
  useEffect(() => {
    const frame = requestAnimationFrame(() => nameField.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [])

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!preset) return
    if (forFrame) gui.boardAddCustomFrame(preset.name, Number(width), Number(height))
    else gui.addViewportPreset(preset.name, Number(width), Number(height))
    close()
  }

  const side = (label: string, value: string, set: (value: string) => void) => (
    <div className="min-w-0 flex-1">
      <Field
        label={label}
        htmlFor={`${id}-${label}`}
        hint={RANGE}
        error={sideFits(value) ? undefined : `Between ${RANGE}`}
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
      className="px-4 py-3"
      footer={
        <>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form={`${id}-form`} disabled={!preset}>
            {forFrame ? 'Add frame' : 'Add size'}
          </Button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="flex flex-col gap-3">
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
    </Dialog>
  )
}
