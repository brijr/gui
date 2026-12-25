import { useState } from 'react'
import { IS_WINDOWS } from '../../../shared/platform'
import type { SettingsState } from '../../../shared/types'
import { Button } from '../components/ui/button'
import { gui } from '../lib/api'
import { InlineError } from '../lib/field'
import { List, ListItem } from '../lib/surface'
import { Code } from '../lib/ui'
import { SettingsGroup } from './settings-group'
import { useAction } from './use-action'

function formatPath(path: string, home: string) {
  if (!home) return path
  const prefix = home.endsWith('/') ? home : `${home}/`
  return path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path
}

/**
 * Settings → Connect: installs the `gui` shell command and the `open-in-gui` agent skill so
 * coding agents (and the user in Terminal) can open any project folder straight into Gui.
 * Install is the row's soft action; once it's there, Reinstall and Uninstall are ghosts.
 */
export function CliSection({ settings }: { settings: SettingsState }) {
  const { cli, home } = settings
  const install = useAction()
  const removeSkill = useAction()
  // What the last install or removal said; on the command's row, which stays either way.
  const [status, setStatus] = useState<string | null>(null)

  if (IS_WINDOWS) return null

  return (
    <SettingsGroup heading="Command line">
      <List>
        <ListItem
          heading={
            <span>
              <Code>gui</Code> command
            </span>
          }
          detail={
            !cli.supported ? (
              'Install a packaged build of Gui, such as the AppImage, to use the gui command.'
            ) : cli.installed ? (
              <>
                Run <Code>gui</Code> in a project folder to open it here and start its dev server.
                Installed at <Code>{formatPath(cli.path, home)}</Code>.
              </>
            ) : (
              <>
                Run <Code>gui</Code> in a project folder to open it here and start its dev server.
                Also gives your agents an <Code>open-in-gui</Code> skill.
              </>
            )
          }
          trailing={
            <Button
              variant={cli.installed ? 'ghost' : 'secondary'}
              bleed={cli.installed ? 'end' : undefined}
              disabled={!cli.supported || removeSkill.pending}
              loading={install.pending}
              onClick={() =>
                void install.run(async () => {
                  setStatus(null)
                  const result = await gui.installCli()
                  if (!result.cancelled && result.message) setStatus(result.message)
                })
              }
            >
              {cli.installed ? 'Reinstall' : 'Install'}
            </Button>
          }
        >
          {install.error && <InlineError>{install.error}</InlineError>}
          {status && (
            <p role="status" className="whitespace-pre-line text-pretty text-small text-muted">
              {status}
            </p>
          )}
        </ListItem>
        {cli.skillInstalled && (
          <ListItem
            heading="Agent skill"
            detail="Teaches Claude Code, Codex, and other agents to open projects in Gui when you ask."
            trailing={
              <Button
                variant="ghost"
                bleed="end"
                disabled={install.pending}
                loading={removeSkill.pending}
                onClick={() =>
                  void removeSkill.run(async () => {
                    setStatus(null)
                    const result = await gui.removeAgentSkill()
                    if (result.message) setStatus(result.message)
                  })
                }
              >
                Uninstall
              </Button>
            }
          >
            {removeSkill.error && <InlineError>{removeSkill.error}</InlineError>}
          </ListItem>
        )}
      </List>
    </SettingsGroup>
  )
}
