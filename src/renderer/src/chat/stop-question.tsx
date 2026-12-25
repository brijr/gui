import type { RefObject } from 'react'
import { type StopTarget, stopQuestion } from '../../../shared/stop-question'
import type { ChatMeta } from '../../../shared/types'
import { Button } from '../lib/ui'

/**
 * The question before a new chat stops one whose reply is running (`replyRunning`): the model
 * picker's, for another agent's model, and New chat's. What it's about, what stopping costs,
 * then Cancel (focused, `cancel`) and the yes, 16px in on every side.
 */
export function StopQuestion({
  id,
  meta,
  next,
  cancel,
  onCancel,
  onConfirm,
}: {
  id: string
  meta: ChatMeta
  /** The picker's other agent and model; null for New chat on this one */
  next: StopTarget | null
  cancel: RefObject<HTMLButtonElement | null>
  onCancel: () => void
  onConfirm: () => void
}) {
  const { title, detail, confirm } = stopQuestion(meta, next)
  return (
    <section aria-labelledby={id} className="flex min-h-0 flex-col gap-1 overflow-y-auto p-4">
      <p id={id} className="text-body font-medium text-pretty">
        {unbroken(title)}
      </p>
      <p className="text-small text-pretty text-muted">{detail}</p>
      <div className="mt-3 flex justify-end gap-2">
        <Button ref={cancel} variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" onClick={onConfirm}>
          {confirm}
        </Button>
      </div>
    </section>
  )
}

/**
 * Keeps each hyphenated word whole, so a model's name wraps before it rather than after its
 * hyphen ("GPT-" at the end of one line, "5.1 Codex Max" on the next). One longer than the
 * line still breaks, on a line of its own.
 */
function unbroken(text: string) {
  let at = 0
  return text.split(/(\S+-\S+)/).map((part, index) => {
    const key = at
    at += part.length
    // The split's odd parts are the hyphenated words.
    return index % 2 ? (
      <span key={key} className="inline-block">
        {part}
      </span>
    ) : (
      part
    )
  })
}
