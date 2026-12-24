import { useState } from 'react'
import type { SpeechModelState, SpeechSheetAction } from '../../../shared/types'
import { gui } from '../lib/api'
import { Dialog } from '../lib/dialog'
import { InlineError } from '../lib/field'
import { motionMs, usePresence } from '../lib/motion'
import { Button, Progress } from '../lib/ui'

const megabytes = (bytes: number) => Math.round(bytes / 1e6)

/**
 * Record with Voice, where the system can't turn speech into text (Windows): before the first
 * recording, it offers to download the speech model that does, says what that takes, and shows
 * it come. A modal sheet over the window, open with main's state like Custom Size…. Closed while
 * it downloads, the download goes on; the next Record with Voice shows it again, or records.
 */
export function SpeechSheet({ model }: { model: SpeechModelState | null }) {
  // As it was last, through the Dialog's fade out, which takes --motion-pop.
  const [last, setLast] = useState(model)
  if (model && model !== last) setLast(model)
  const shown = usePresence(model !== null, motionMs('--motion-pop'))
  return shown && last ? <Sheet open={model !== null} model={last} /> : null
}

function Sheet({ open, model }: { open: boolean; model: SpeechModelState }) {
  const act = (action: SpeechSheetAction) => () => gui.speechSheet(action)
  const { status, received, total } = model
  return (
    <Dialog
      open={open}
      onClose={act('close')}
      heading="Record with Voice"
      focusSelf
      footer={
        status === 'downloading' ? (
          <Button variant="ghost" onClick={act('cancel')}>
            Cancel download
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={act('close')}>
              Not now
            </Button>
            {status === 'ready' ? (
              <Button variant="primary" onClick={act('record')}>
                Start recording
              </Button>
            ) : (
              <Button variant="primary" onClick={act('download')}>
                {status === 'failed' ? 'Try again' : `Download ${megabytes(total)} MB`}
              </Button>
            )}
          </>
        )
      }
    >
      <div className="flex flex-col gap-3 text-body text-muted">
        {status === 'missing' && (
          <>
            <p className="text-pretty">
              Talk while you point, and your agent gets your words. To write them down, Gui needs a
              speech model. It’s a {megabytes(total)} MB download, once.
            </p>
            <p className="text-pretty">Your voice stays on this computer.</p>
            {model.unknownLanguage && (
              <p className="text-pretty text-warning">
                It understands English and 24 other European languages, but not{' '}
                {model.unknownLanguage}.
              </p>
            )}
          </>
        )}
        {status === 'downloading' && (
          <>
            <p className="text-pretty">
              Downloading the speech model. You can close this and keep working.
            </p>
            <div className="flex flex-col gap-1">
              <Progress label="Downloading the speech model" value={received / total} />
              <p className="text-caption text-subtle tabular-nums">
                {megabytes(received)} of {megabytes(total)} MB
              </p>
            </div>
          </>
        )}
        {status === 'failed' && <InlineError>{model.error}</InlineError>}
        {status === 'ready' && (
          <p className="text-pretty">
            The speech model is ready. Your voice stays on this computer.
          </p>
        )}
      </div>
    </Dialog>
  )
}
