import { type ComponentProps, type ReactNode, useId } from 'react'
import { SectionHeader } from '../lib/surface'
import { Button } from '../lib/ui'

/*
 * The one recipe for every Settings section:
 * - a group is a SettingsGroup: its heading (an action at the end of the line, a GroupAction),
 *   at most one line about it, then one List of rows. Groups are 32px apart (SettingsApp), a
 *   heading 8px over its block.
 * - what's in the block is a row (ListItem), never a card: who's signed in, a form, a problem
 *   (an InlineError in the row it's about) and a question, which takes over its row, Cancel and
 *   the red button where the row's controls were.
 * - buttons in rows are md (the Button default): the row's main action soft, the rest ghosts,
 *   and a ghost that ends its row is pulled out by its padding (bleed="end"). A group's own
 *   action is a GroupAction, a small ghost at the end of its heading's line.
 */

interface SettingsGroupProps {
  /** The group's label, sentence case */
  heading: ReactNode
  /** A GroupAction at the end of the label's line */
  action?: ReactNode
  /** A line about the group, under its label */
  description?: ReactNode
  children?: ReactNode
}

/**
 * A group with a heading. A block that names itself in its row (Default agent, who's signed in)
 * goes without one: a List on its own.
 */
export function SettingsGroup({ heading, action, description, children }: SettingsGroupProps) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <SectionHeader id={headingId} action={action}>
        {heading}
      </SectionHeader>
      {description && <p className="text-pretty text-small text-muted">{description}</p>}
      {children}
    </section>
  )
}

/**
 * A group's own action, at the end of its label's line: "Check again", "Edit agents.json". A
 * small ghost button pulled out by its padding, so its label ends on the column's edge.
 */
export function GroupAction(props: Omit<ComponentProps<typeof Button>, 'variant' | 'size'>) {
  return <Button variant="ghost" size="sm" bleed="end" {...props} />
}

/**
 * An error's message without its closing "Try again.", for a row whose Try again button says
 * it already. "Try again later." and the like say more, so they stay.
 */
export function withoutTryAgain(message: string) {
  return message.replace(/\s*Try again\.$/, '') || message
}
