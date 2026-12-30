# Wording glossary

One word per concept across every user-facing string. Internal code names can differ (`board`, `turn`, `devServer`).

## Rules

- **Capitalization:** native menus, menu-bar items, context menus (`Menu.buildFromTemplate`), and native dialog buttons use macOS Title Case (`"Move Tab to New Window"`, `"New Chat"`, `"Restart to Update"`). Everything else in the app UI uses sentence case (`"Close tab"`, `"Get latest"`, `"Archived chats"`). References to a menu command (in Keyboard Shortcuts or `"Settings → Agents"`) keep the menu's casing.
- **Ellipsis (`…`):** means "asks for more input first". Use the single `…` character only on actions that open a dialog, sheet, or picker before acting.
- **Quotation marks:** use curly quotes (`’`, `“`, `”`) in UI prose, menus, and messages. Keep straight quotes in commands, code, and agent-only text.
- **Name what the user sees:** say `"your app"`, `"the preview"`, and `"this chat"`, not underlying mechanisms (`process`, `session`, `PATH`, `ACP`).
- **Plain words over git and dev jargon:** Gui leaves most git to the agent and terminal. Where git terms appear (branch indicator, `Clone…`), use the plain GitHub words below.
- **Labels describe the next action:** say `"Show chat"` or `"Hide chat"`, never `"Toggle chat"`. Status words describe current state; buttons name the next action.
- **Stop vs. Cancel:** **Stop** interrupts running work. **Cancel** closes a dialog without acting and shows no message. Never display `"Cancelled."` as an error.
- **Contractions, no "please":** write `"Couldn't save the recording"`, not `"Could not"` or `"Please try again"`. Errors say what happened and what to do next.
- **Plain errors over codes:** show what happened (`"Nothing is answering at localhost:5173"`) and tuck raw codes (`ERR_CONNECTION_REFUSED`, exit codes) behind Details.

## UI terms

| Use | Avoid | Where | Notes |
| --- | --- | --- | --- |
| canvas | board, design board | canvas list, menus, aria labels, start screen, agent prompt | Internal `board` code names stay |
| frame | artboard | canvas | |
| project | app (as the thing you open), folder, repo | start screen, File and Project menus (`"Open Project…"`, `"Switch Project…"` in `tab.ts`), Settings → Projects | Use **folder** only for a location on disk |
| app | site, server | preview, empty states | What the project builds and the preview renders |
| preview | page, browser view | toolbar, shortcuts | **page** is one route inside the preview; **browser** is the user's own browser (`"Open in Browser"`) |
| website | site, external page, off-site page | address bar, agent prompt, tool results | A public site opened in the preview in a separate signed-out session (`**Back to your app**` returns) |
| dev server | server, start command, `"Start app"` | drawer, View menu, setup cards | User-facing state says `"your app"` (`"Your app stopped"`). Input: `"Dev server command"`; button: `"Start dev server"` (`"Start Dev Server"` in menus/dialogs) |
| Trust project / Trusted projects | Allow, approve | setup card (one OK for dev server and agent), a canvas's first message, Settings → Projects | Removing trust in Settings stops the app and shows the setup card again; a canvas asks again at the next message |
| App addresses | Trusted domains, hosts, allowlist | Settings → Projects; the card asks `"Is myapp.test your own app?"` | Names such as `myapp.test`, or a virtual machine's number, the user was asked about or typed as their app's (**Enter address**), for one project |
| dependencies | packages | setup cards, address bar status | `"Installing dependencies…"`, `"Gui will install its dependencies and start it"` |
| Design mode | Select element, selection mode, picking | toolbar tooltip, View menu (`"Design Mode"`), chat bubble, empty chat, agent prompt | The `⌘D` mode. Internal names (`selectElement`, `selecting`) stay |
| select | pick, picked | composer and message lists (`"Selected"`, `"2 selected"`) | Internal names (`Picked`, `pick/`) stay |
| Show as sidebar / Show as floating panel | Float panel, Dock | chat header (`chat-panel.tsx`) | Menu: `"Chat as Sidebar"`. Settings: `"Chat position"` (Floating, Left, Right) |
| Clone… | Clone by URL, Open from GitHub | start screen, File and Project menus (`⇧⌘O`) | Single form: URL field followed by connected GitHub repositories or Connect GitHub |
| Undo / Undo to here | — | message result (`turn-view.tsx`) | `"Undo to here"` undoes later messages too and asks first. `⌘Z` undoes the agent's change only while chat is visible |
| Stop / Stopped | Cancel, Cancelled (as a status) | composer, turn view (`turn-view.tsx`), dev server (`server-status.ts`) | Interrupted questions read `"Stopped"`; timed-out ones read `"Expired"` |
| Restart | Start again | dev server, terminal (`canvas.tsx`, `drawer.tsx`) | Use `"Start"` if never started; `"Try again"` for failed one-off steps (install, sign-in, load) |
| Send to terminal | Send feedback, submit picks | composer (`composer.tsx`) | Shown while an agent outside Gui waits for the user: sends it the message and the selection. `"Sent to the terminal. Look for the reply there."` |
| Enter address | I run it myself, Connect to a server | setup cards, next to Start (`ENTER_ADDRESS` in `canvas.tsx`) | Leads to `"Where is {project} running?"`, whose button is `"Connect"` |
| Connect / Disconnect, Already running | Attach, Detach, external server, loopback | setup form, drawer, dev server menus, `gui --url` | A dev server the user runs themselves. Internal names (`attach`, `attached`) stay |
| Show chat / Hide chat | Toggle chat | toolbar tooltip (`toolbar.tsx`) | Menu: `"Show Chat"` / `"Hide Chat"`; Shortcuts: `"Show or Hide Chat"`. Same pattern for Terminal |
| logs | output | dev server and install errors (`LogsToggle` in `canvas.tsx`, `drawer.tsx`) | `"Show logs"` / `"Hide logs"` |
| chat | conversation, thread, session | chat UI, errors (`chat/store.ts`) | Menus: `"New Chat"`, `"Archived Chats"` |
| message | turn | Undo tooltip (`turn-view.tsx`), Settings clear dialog (`settings.ts`) | `"Undo what this message changed"`, `"Undo what this message and later ones changed"` |
| undo history | checkpoint, snapshot, version | Settings → Storage (`storage-section.tsx`, `settings.ts`) | `"Undo history · Saved states that power Undo"`, `"Clear undo history?"` |
| Ready | Installed (as status) | start screen, Settings (`agent-status.tsx`) | Unchecked installed agents read **Not checked** with **Check now** |
| Not installed | not on your PATH | start screen, Settings, Agent menu sublabel | Button: `"Install {name}"` (in Settings: `"Install"` with accessible name). Hint uses `THIS_COMPUTER` |
| Antigravity CLI, with **Gemini** beside it | Gemini CLI, Google | start screen, Settings → Agents, agent search (`also-known.tsx`) | The agent's own name, then the word people know it by. Where people choose what they pay for (`"Continue with Gemini"`), Gemini comes first |
| Turn on / Off | Enable, Enabled | agent card (`agent-card.tsx`), Settings switch (`agent-row.tsx`) | Status `"Off"`; switch label is the agent's name |
| Update needed | Unavailable, outdated | agent status (a version older than Gui runs) | Button: `"Update {name}"`, or `"Copy command"` on Windows |
| Unavailable | error, failed | agent status | Button: `"Try again"` |
| Sign in | Log in, Login | everywhere | Consistent across app and site |
| custom agent | ACP agent | Settings → Agents (`agents-section.tsx`) | `"For agents that use the Agent Client Protocol."` Spell out once; avoid the acronym |
| Install {agent} for Gui | Install Gui's copy | Settings → Agents (when the user's install is an unsupported version) | Leaves their install untouched; button reads `"Install for Gui"` with accessible name |
| `THIS_COMPUTER` / `YOUR_COMPUTER` | hardcoded `"this Mac"` / `"your Mac"` | everywhere (`src/shared/platform.ts`) | Renders `"this Mac"` on macOS and `"this computer"` on Windows/Linux (enforced by `scripts/check-architecture.ts`) |
| the Gui team | WIP | crash reports (`account-section.tsx`) | `"…sends the error and the Gui and {SYSTEM_NAME} versions to the Gui team."` |

## Git terms

| Use | Avoid | Notes |
| --- | --- | --- |
| branch | ref, HEAD | Shown read-only in the toolbar (`"Detached HEAD"` renders as `"No branch"`) |
| repository | repo | In prose and labels (`"GitHub repository"`). Placeholders like `owner/repo` are fine |
| Get 2 commits | pull, 2 behind | The toolbar's button for new commits on the branch's remote (`pull-button.tsx`). In the "…" menu: `"Get 2 Commits"`. Once they're in: `"Got 2 commits"` |
