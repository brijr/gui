import { useState } from 'react'
import { YOUR_COMPUTER } from '../../../shared/platform'
import { shortcutText } from '../../../shared/shortcuts'
import { GUI_SOUNDS, type GuiSound } from '../../../shared/sounds'
import {
  customSize,
  type KeepAwakeMode,
  type SettingsState,
  type ViewportPreset,
  type WhileWorking,
} from '../../../shared/types'
import { Button } from '../components/ui/button'
import { SegmentedControl, SegmentedControlItem } from '../components/ui/segmented-control'
import { Switch } from '../components/ui/switch'
import { gui } from '../lib/api'
import { Play } from '../lib/icons'
import { playGuiSound } from '../lib/sounds'
import { List, ListItem } from '../lib/surface'
import { SettingsGroup } from './settings-group'

const NOTIFY_DONE_LABEL = 'Notify me when an agent finishes'
const NOTIFY_WAITING_LABEL = 'Notify me when an agent is waiting for me'
const SOUND_EFFECTS_LABEL = 'Play sounds'

const SOUND_LABELS: Record<GuiSound, string> = {
  done: 'Finished',
  waiting: 'Needs input',
  error: 'Error',
}

const KEEP_AWAKE_SEGMENTS: readonly { value: KeepAwakeMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'working', label: 'While agents work' },
  { value: 'always', label: 'Always' },
]

/** The segments say when; this says what it doesn't do. */
const KEEP_AWAKE_DETAIL = `The screen still turns off, and closing the lid still puts ${YOUR_COMPUTER} to sleep.`

const CHAT_POSITIONS = [
  { value: 'floating', label: 'Floating' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
] as const

const WHILE_WORKING_OPTIONS: readonly { value: WhileWorking; label: string }[] = [
  { value: 'queue', label: 'Queue' },
  { value: 'steer', label: 'Steer' },
]

/** Settings → General: app-wide chat layout, message queuing, notifications, sounds, preview sizes, and power behavior. */
export function GeneralSection({ settings }: { settings: SettingsState }) {
  const position = settings.chatSidebar ? settings.chatSidebarSide : 'floating'
  const [previewIndex, setPreviewIndex] = useState(0)

  const previewSound = () => {
    const sound = GUI_SOUNDS[previewIndex % GUI_SOUNDS.length] ?? 'done'
    playGuiSound(sound, { force: true })
    setPreviewIndex((i) => (i + 1) % GUI_SOUNDS.length)
  }

  return (
    <>
      <SettingsGroup heading="Chat">
        <List>
          <ListItem
            heading="Chat position"
            trailing={
              <SegmentedControl
                aria-label="Chat position"
                value={position}
                onValueChange={(next) => {
                  if (!next) return
                  if (next === 'floating') gui.setChatDocked(false)
                  else {
                    gui.setChatSidebarSide(next)
                    gui.setChatDocked(true)
                  }
                }}
              >
                {CHAT_POSITIONS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
          <ListItem
            heading="Sending while the agent works"
            detail={`Queue waits until the agent finishes. Steer adds to the reply under way. ${shortcutText('sendOther')} does the other for one message.`}
            trailing={
              <SegmentedControl
                aria-label="Sending while the agent works"
                value={settings.whileWorking}
                onValueChange={(next) => {
                  if (next) gui.setWhileWorking(next)
                }}
              >
                {WHILE_WORKING_OPTIONS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
        </List>
      </SettingsGroup>

      {/* Both kinds come only while nobody's looking at that agent's chat (waiting-notice.ts). */}
      <SettingsGroup
        heading="Notifications"
        description="Notifications come when you’re not looking at the agent’s chat."
      >
        <List>
          <ListItem
            heading={<label htmlFor="notify-when-done">{NOTIFY_DONE_LABEL}</label>}
            trailing={
              <Switch
                id="notify-when-done"
                aria-label={NOTIFY_DONE_LABEL}
                checked={settings.notifyWhenDone}
                onCheckedChange={(on) => gui.setNotifyWhenDone(on)}
              />
            }
          />
          <ListItem
            heading={<label htmlFor="notify-when-waiting">{NOTIFY_WAITING_LABEL}</label>}
            trailing={
              <Switch
                id="notify-when-waiting"
                aria-label={NOTIFY_WAITING_LABEL}
                checked={settings.notifyWhenWaiting}
                onCheckedChange={(on) => gui.setNotifyWhenWaiting(on)}
              />
            }
          />
          <ListItem
            heading={<label htmlFor="sound-effects">{SOUND_EFFECTS_LABEL}</label>}
            detail="When an agent finishes, asks for input, or hits an error."
            trailing={
              <>
                <Button
                  variant="ghost"
                  icon={Play}
                  title={`Preview sound (${SOUND_LABELS[GUI_SOUNDS[previewIndex % GUI_SOUNDS.length] ?? 'done']})`}
                  onClick={previewSound}
                >
                  Preview
                </Button>
                <Switch
                  id="sound-effects"
                  aria-label={SOUND_EFFECTS_LABEL}
                  checked={settings.soundEffects}
                  onCheckedChange={(on) => {
                    gui.setSoundEffects(on)
                    if (on) playGuiSound('done', { force: true })
                  }}
                />
              </>
            }
          />
        </List>
      </SettingsGroup>

      {(() => {
        const projectEntries = Object.entries(settings.projectViewportPresets ?? {}).filter(
          ([, presets]) => presets.length > 0,
        )
        if (settings.viewportPresets.length === 0 && projectEntries.length === 0) return null
        const folderOf = (root: string) => root.split(/[/\\]/).filter(Boolean).at(-1) ?? root
        const counts = new Map<string, number>()
        for (const [root] of projectEntries) {
          const folder = folderOf(root)
          counts.set(folder, (counts.get(folder) ?? 0) + 1)
        }
        const labelOf = (root: string) => {
          const parts = root.split(/[/\\]/).filter(Boolean)
          const folder = parts.at(-1) ?? root
          return (counts.get(folder) ?? 0) > 1 && parts.length >= 2
            ? `${parts.at(-2)}/${folder}`
            : folder
        }
        return (
          <SettingsGroup
            heading="Preview sizes"
            description="Sizes you added with Custom Size… in the viewport menu or from chat."
          >
            {settings.viewportPresets.length > 0 && (
              <List>
                {settings.viewportPresets.map((preset) => (
                  <ViewportPresetRow
                    key={preset.viewport}
                    preset={preset}
                    scopeLabel="All projects"
                  />
                ))}
              </List>
            )}
            {projectEntries.map(([root, presets]) => (
              <List key={root}>
                {presets.map((preset) => (
                  <ViewportPresetRow
                    key={`${root}:${preset.viewport}`}
                    preset={preset}
                    projectRoot={root}
                    scopeLabel={labelOf(root)}
                  />
                ))}
              </List>
            ))}
          </SettingsGroup>
        )
      })()}

      <SettingsGroup heading="Power">
        <List>
          <ListItem
            heading="Keep awake"
            detail={KEEP_AWAKE_DETAIL}
            trailing={
              <SegmentedControl
                aria-label="Keep awake"
                value={settings.keepAwakeMode}
                onValueChange={(next) => {
                  if (next) gui.setKeepAwakeMode(next)
                }}
              >
                {KEEP_AWAKE_SEGMENTS.map((item) => (
                  <SegmentedControlItem key={item.value} value={item.value}>
                    {item.label}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
        </List>
      </SettingsGroup>
    </>
  )
}

/** A size the user or agent added: its name, scope, size, and Delete. */
function ViewportPresetRow({
  preset,
  projectRoot,
  scopeLabel,
}: {
  preset: ViewportPreset
  projectRoot?: string
  scopeLabel: string
}) {
  const size = customSize(preset.viewport)
  const dimensions = size ? `${size.width} × ${size.height}` : preset.viewport
  const name = preset.name || dimensions
  const detail = preset.name ? `${dimensions} · ${scopeLabel}` : scopeLabel
  return (
    <ListItem
      heading={
        <span className="truncate" title={name}>
          {name}
        </span>
      }
      detail={
        <span className="tabular-nums" title={projectRoot ?? 'All projects'}>
          {detail}
        </span>
      }
      trailing={
        <Button
          variant="ghost"
          bleed="end"
          aria-label={`Delete ${name}`}
          onClick={() => gui.deleteViewportPreset(preset.viewport, projectRoot ?? null)}
        >
          Delete
        </Button>
      }
    />
  )
}
