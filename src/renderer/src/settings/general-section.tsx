import { useState } from 'react'
import { YOUR_COMPUTER_SENTENCE } from '../../../shared/platform'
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

const KEEP_AWAKE_DETAIL = `${YOUR_COMPUTER_SENTENCE} stays on while agents work, or the whole time Gui is open. The screen still turns off, and closing the lid still sleeps it.`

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
            detail={`Queue holds your message until the agent finishes. Steer adds it to the reply under way. ${shortcutText('sendOther')} does the other for one message.`}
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

      <SettingsGroup heading="Notifications">
        <List>
          <ListItem
            heading={<label htmlFor="notify-when-done">{NOTIFY_DONE_LABEL}</label>}
            detail="When you’re not looking at its chat."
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
            detail="When you’re not looking at its chat."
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
            detail="Soft chimes when an agent finishes, asks for input, or hits an error."
            trailing={
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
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
              </div>
            }
          />
        </List>
      </SettingsGroup>

      <SettingsGroup heading="Preview sizes">
        <p className="text-pretty text-small text-muted">
          Sizes you add with Custom Size… in the viewport menu, listed there after the devices.
        </p>
        {settings.viewportPresets.length > 0 ? (
          <List>
            {settings.viewportPresets.map((preset) => (
              <ViewportPresetRow key={preset.viewport} preset={preset} />
            ))}
          </List>
        ) : (
          <p className="text-pretty text-small text-muted">Sizes you add show here.</p>
        )}
      </SettingsGroup>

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

/** A size the user added: its name and size, and Delete, which takes it out of the menu. */
function ViewportPresetRow({ preset }: { preset: ViewportPreset }) {
  const size = customSize(preset.viewport)
  const dimensions = size ? `${size.width} × ${size.height}` : preset.viewport
  const name = preset.name || dimensions
  return (
    <ListItem
      heading={
        <span className="truncate" title={name}>
          {name}
        </span>
      }
      detail={preset.name ? <span className="tabular-nums">{dimensions}</span> : undefined}
      trailing={
        <Button
          aria-label={`Delete ${name}`}
          onClick={() => gui.deleteViewportPreset(preset.viewport)}
        >
          Delete
        </Button>
      }
    />
  )
}
