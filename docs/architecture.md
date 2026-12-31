# How Gui works

The architecture, one subsystem at a time, with the files to read for each. See the [README](../README.md) for the overview and [security.md](security.md) for the security model.

```
BrowserWindow (window.ts)
├─ app chrome (React)         tab strip, toolbar, canvas states, drawer (logs, terminals)
└─ active tab (tab.ts)        one project; other tabs' views are out of the window, still running
   ├─ WebContentsView: preview   your app at localhost, sandboxed, with a small preload of its own
   └─ WebContentsView: chat      floating, transparent, draggable panel (React)
```

## Views and visibility

The preview is a native `WebContentsView`, so HTML cannot overlay it. The chat panel is a separate transparent `WebContentsView` stacked on top and repositioned by the main process as you drag it.

Each tab owns its own views, dev server, agent, and preview tools. Switching tabs swaps which tab's views sit in the window and whose state the chrome renders. Because Chromium keeps painting views that are hidden or offscreen, main tells a chat view when nobody can see it (`syncSeen` in `src/main/tab-chat-panel.ts`: background tab, hidden chat, or minimized/hidden window). The chat keeps accepting updates, but pauses spinners and its Working count until visible, and draws streamed text once a second (`receiveTurnUpdate` in `src/renderer/src/chat/store.ts`). The preview stays active because background agents still need its frames.

A window that gets much smaller at once (un-maximized, tiled, snapped) leaves the floating chat, or a sidebar on the right, outside it until Gui has placed it again, and Windows and Linux take the keyboard from a view that isn't in the window. Electron tells only afterwards, so `src/main/resized-keyboard.ts` gives it back once the resizes are over: only to the chat, only if that's how it lost it, and only while Gui is in front and nobody else has it.

A page stuck in an endless loop never leaves its process to the next one. So once the user, the agent or Gui asks the preview for a page (`ask` in `src/main/tab.ts`), `src/main/stuck-page.ts` asks the one that's there whether it answers. If it has computed for 9 seconds (of its process's CPU time, so a page waiting on a dialog, a breakpoint or a server never counts) and nothing has come, Gui ends its process and asks for the page again, once. A canvas has its own check (`checkFrame`).

A page with unsaved work can have a browser ask "Leave site?" (`beforeunload`). Nothing asks in the preview: Reload, links, the app's own reload, Back, the agent and closing all go ahead, as on a page without such a guard (`will-prevent-unload` in `src/main/tab.ts`).

The preview never receives Gui's UI preload (`src/preload/index.ts`). Its own preload (`src/preload/preview.ts`) runs in an isolated world and exposes nothing to the page: no `contextBridge` API and no globals. It listens to page events and sends main messages (`src/shared/preview-text.ts`, `preview-guides.ts`, `preview-view.ts`) for **Text edit**, **Rulers and guides**, and the preview camera below. Main (`src/main/index.ts`, `previewTab`) accepts them only from the top frame of a view a tab owns as its preview (`ProjectTab.ownsPreview`), and validates every argument (finite numbers, and text of at most 4,000 characters). [security.md](security.md) has the rest.

## Dev server

`src/main/dev-server.ts` runs the project's dev script in a PTY through your login shell, detects the printed URL, and marks it ready only once a listener in its own process group owns the port. `docker compose up` has none, since Docker itself listens there, so Docker is asked whether the port is that of a container from this project's folder (`src/main/containers.ts`). When neither says so, an address that answers is opened after 20 seconds. If another project shadows `localhost` on the other address family, the preview pins to `127.0.0.1` or `[::1]`. An address that takes a while to answer that first look is asked for by the preview at the same time (`src/main/early-page.ts`): its answer is held back before anything of it shows or runs, until the look says it's the app. From then on it's a load like any other: nothing is held, and an error shows, except one that may be about the two requests at once (it came before the look was done, or the look got a page), which is asked for once more first.

`src/main/start-watch.ts` watches what the app starts from (package.json, lockfiles, and the config and env files its dev server doesn't reload itself) and restarts it when that changes, at most three times a minute. A package.json edited after Gui read it, such as during an install, counts too: the app starts, then restarts for the edit, installing again if it asks for other packages. What an install writes itself (the lockfile, another order, Corepack's `packageManager`) doesn't.

When the app Gui started stops by itself with an error, `src/main/fix-watch.ts` watches the project for the save that mends it and starts it again by the same path as Restart, so a start command that needs your yes still asks. It waits for an agent's turn to end, and its error stays on screen until the app runs. An app that writes files of its own at every start gets at most two starts for those. On Linux only the project's root and the app's folder are watched.

An app can also be at a name of its own, such as `https://myapp.test` from Laravel Herd, Valet or DDEV, or in a virtual machine on this computer, there also at a number. `ProjectNames` (`src/main/project-names.ts`, one per opening of a project) holds the names you said are this project's app and the question about one you haven't been asked about; `nameQuestion` in the state is the card on the canvas. It comes up for the address set with the start command, one typed in the address bar, one an outside agent hands over (`gui_open_url`), and one the command prints (Laravel's Vite plugin prints `APP_URL`), the last only when the app has shown no page of its own within a few seconds, and a Next.js app none at its `basePath` either (`src/main/next-base-path.ts`); a name opens at that path too. An address typed behind **Enter address** is a yes already, with no question (`ProjectTab.connectApp`, `ProjectNames.enter`). `NameGuard` (`src/main/name-guard.ts`) holds approved names to this computer, or to its virtual machines (`src/main/vm-network.ts`), for every request of the preview's session, and is the one listener for that session's `onBeforeRequest`, `onBeforeSendHeaders` and `onHeadersReceived`, with the preview's own handed to it (`GuardedPages`). At a yes, `ProjectTab.leaveName` ends the processes of the pages that must go. Code that asks whether an address is the app's takes the names as an argument; `isLoopback` itself knows nothing of them. [security.md](security.md#apps-at-a-name-of-their-own) has the rules.

For plain HTML folders (`index.html` at the root with no `package.json` dev script), `src/main/static-server.ts` serves contained non-hidden files over loopback (`127.0.0.1`, strict `Host` check, streaming byte-range support) and watches for edits (`site-watch.ts`, not in hidden folders or `node_modules`) so the preview reloads in place without needing Node.js. A file whose size and time are what they were when the page got it isn't an edit: OneDrive and the like mark each file once it's uploaded. With no index.html, no package.json and nothing else that could be the app, the root's only page does as well, or `public/index.html` (`otherPage` in `src/main/project.ts`). Gui goes on watching then (`app-watch.ts`), and shows the real app once there is one.

## Terminals

`src/main/terminals.ts`, `src/main/output.ts`, `src/renderer/src/app/drawer.tsx`

- Each terminal runs your login shell (`$SHELL -l`) in a PTY at the project root with your login-shell environment, started only when opened.
- Keystrokes come only from the window's own chrome (never the chat panel, which renders agent output) and only for the visible project's terminals.
- Main keeps the last 512 KB of each terminal's output so the drawer can redraw it after tab switches.
- Terminal and dev-server output streams only to the drawer tab currently on screen, at most one message per frame or per 256 KB (`src/main/output.ts`). The drawer acknowledges what it drew; faster output pauses `node-pty` reads (typing and `⌃C` still get through). Out of sight, shells and dev servers run unheld and catch up from main's buffer when shown.
- Closing a terminal, tab, or window, or quitting, sends SIGHUP to the shell and every process group on or started from its terminal, then kills anything left after 500 ms.
- When a terminal prints, main reads the branch again from Git's `HEAD` file, at most every 400 ms, so a checkout typed there shows in the toolbar (`followBranch` in `src/main/branch.ts`). It runs git only once `HEAD` names another branch, and fetches nothing. A checkout outside Gui shows when the window gets focus, an agent's when its turn ends.
- Agents never see terminal output.

## Device frames

`src/main/viewport.ts` uses Chromium's device emulation (`Emulation.setDeviceMetricsOverride` over the inspector debugger session) to lay out the page at the frame's CSS size and scale it into the view, matching DevTools device mode.

- Tablet and Mobile emulate mobile devices (`<meta name=viewport>`, overlay scrollbars, touch media queries) while keeping mouse events as mouse events so selection and hover keep working.
- A canvas frame whose width does not match a device opens at its own size (`frameViewport` in `src/shared/types.ts`, such as `1080x1080`), without touch emulation.
- Selection, floating chat positioning, crops, and screenshots convert page coordinates explicitly through the scale. Screenshots capture the page at its CSS size in display pixels.
- **Preview camera (`src/shared/camera.ts`, `src/preload/preview.ts`):** Ctrl/⌘+wheel (or a trackpad pinch) zooms from 5% to 200% around the pointer, middle-drag pans (including through Design mode's overlay), the View menu zooms and resets to 100%, and a quiet zoom pill in the address bar appears when zoomed away from fit (click to fit again). Desktop lays out at the canvas size and device frames at their own; the camera magnifies that layout without reflowing it, and a clip `View` keeps a zoomed-in preview out of the chrome. Chromium on Linux doesn't see that clip and takes the chrome for covered, so the chrome is kept drawing meanwhile (`setPageOverChrome`). The preview preload lets the page handle wheel, middle-button `mousedown`/`auxclick`, and `pointerdown` pointer capture first (including `window` bubble listeners), applies the grabbing cursor during a drag with `webFrame.insertCSS` (no DOM mutation), updates `ViewportEdge` over `Events.previewFrame` without pushing full `WindowState` every frame, and turns Chromium's own Ctrl+wheel zoom off (`setZoomMode('manual')`).

## Recent projects and canvases

`src/main/recent.ts`, `src/main/last-used.ts`, `src/main/app-picture.ts`, `src/main/recent-pictures.ts`, `src/renderer/src/app/recent-tiles.tsx`

- What's open comes first, then what was left last. `inUse` marks a project's folder or a canvas's id for as long as its `ProjectResources` live, and disposing them notes the time in `last-used.json`; quitting writes it at once, and every five minutes it's noted for what's open, for a crash. A canvas's last edit counts too.
- `AppPicture` pictures the preview 1.5 s after the page last changed or was used, at most every ten seconds, and as its tab goes out of sight, never in the background. Nothing waits for it. `showsApp` says which pages: only the project's own app, never a website, another address, an error, or a page on its way. With no new picture, the last one stays.
- Pictures are at most 640 × 400 JPEGs in `project-pictures/`, named by a hash of the folder and loaded over `gui-thumb:`. Every change to the list deletes the pictures and times of what's off it.

## Motion

`src/shared/motion.ts` drives dragged and thrown UI on exact analytic springs (Apple's damping-ratio and response model), started from current position and velocity so any animation can be caught or redirected mid-flight. Springs are critically damped by default; a throw overshoots slightly, projecting its landing spot from release velocity like a scroll view.

- **Floating chat (`src/main/panel-flight.ts`):** Because it is a native view, main steps its springs at the display refresh rate. The panel, pill, and bubble morph inside the chat view, which tells main when to shrink the view. Chat state transitions (sending, starting from queue, answering a permission) use view transitions.
- **Preview layout (`src/main/preview-morph.ts`, `src/renderer/src/app/layout-morph.ts`):** Changing viewport, zoom, drawer height, docking, or focus mode springs the view bounds and emulated viewport together per frame, so your app reflows live while the chrome draws the device frame around it. Mid-motion changes continue from current position and velocity.
- **Toolbar and drawer:** Slide on the same spring. Active toolbar toggles (Design mode, Rulers, Voice mode; `src/renderer/src/app/tool-toggle.tsx`, `toolbar-fit.ts`) spring open to show their icon and label, and Record to its timer; toolbar fit reads target width so labels collapse before tools spill into the `…` menu.
- **Conversation (`src/renderer/src/chat/end-glide.ts`):** What comes and goes in one piece moves the conversation's end, and it glides there on the same spring: a sent message, a step, a question and its answer, and what shows above the message box (a notice, errors, queued messages), which takes its room at once because main sizes the floating chat to it. Text streaming in and a new line of typing move it at once. A frame of the glide only scrolls: nothing is rendered or painted again for it, not even the fade at the bottom, a strip that scales with the scrolling (`scroll-veil` in `styles.css`).
- **Docking (`src/main/dock-morph.ts`, `src/main/dock-target.ts`):** Docking and undocking (⇧⌘D, dragging to an edge, pulling the sidebar header) morph the chat's bounds, corners, and shadow on the preview's spring so both move as one. An offset spring absorbs release speed and endpoint jumps; `ChatShape` is sent keyed to each frame's size so view and page never disagree. Showing a docked sidebar with ⌘B slides in over the page. While dragging, `dock-target.ts` renders a preview outline under the chat; held, the floating panel tracks the pointer in window coordinates.
- **Reduce motion:** Nothing moves or scales; positions jump immediately and short cross-fades stand in for enter/exit motion.

## Selection

`src/main/picker.ts`, `src/main/inspector.ts`, `src/renderer/src/pick/`

While design mode is active, a transparent overlay view draws outlines, labels, and dragged areas without injecting anything into your page's DOM.

- The overlay is a process of its own, so it's made on first use: a pick, an agent's step, or the pointer coming to Design mode's button (`Picker.load`). An empty view holds its place in the window until then. Once it's needed it lies over the page before its own page has loaded, so an early click never reaches your app, and Esc in that moment is main's. Its page loading never takes the keyboard (`focusOnNavigation: false`): only turning Design mode on does. When picking ends with the keyboard still in the overlay, who had it before (the chat, the page, the chrome) has it back (`returnKeyboard` in `tab.ts`); gone elsewhere meanwhile, it stays there.
- On Windows and Linux a shortcut works only while one of the window's views has the keyboard, and Electron gives it to any view a page loads in, seen or not. So every view says whether it may (`focusOnNavigation`, checked by `scripts/guardrails.ts`): the app's page and a website, which hand it back to whoever was typing (`keepKeyboard`), and no other. When the app's page goes out of sight with the keyboard in it (its app stopped or crashed), the window's own page takes it (`leaveKeyboard`), unless Gui isn't in front. And whatever sends the keyboard to the page (focus mode, the drawer hidden, F6) asks `pageKeyboard` who that is: with no page on screen it's the window's own, since a page out of sight gets no keys, though its view still counts as visible inside the hidden clip. On a Mac shortcuts are the menu bar's, and Gui's own views take it as they always have.
- Where the pointer already is, for the first outline, a recording and a guide's menu, comes from `src/main/pointer-place.ts`: from the system, or on Wayland, where nobody may ask, from the last mouse event one of the window's pages got.
- Pointer positions go to main, which resolves the element via Chrome DevTools Protocol (`DOM.getNodeForLocation`) and measures it (`DOM.getBoxModel`).
- Main selects the topmost painted element, even with `pointer-events: none` (such as a disabled button or icon), unless that layer paints nothing (such as an empty full-viewport toast overlay or faded backdrop). In that case it looks underneath for the topmost drawn element (`paintsNothing` and `topmostDrawn` in `inspector.ts`).
- Wheel events forward to the page as precise scroll deltas.
- HTML, attributes, computed styles, and geometry come from CDP commands that page scripts cannot spoof. Only the React owner chain, hover component name, and `pointer-events: none` paint checks query the page, and all are validated (CDP checks the picked box contains the pointer). Areas capture the page and name the smallest enclosing element. Freehand area sketches live in main as bounded normalized `[0, 1]` strokes (`src/shared/sketch.ts`) and composite over the clean base screenshot (`src/main/region-sketch.ts`) so undo stays lossless without touching the page DOM. While drawing, the overlay's own strokes win over the copy main sends back. All selection context is marked untrusted.
- Selections stay in main (`meta.selection`) paired 1:1 with `pick` draft pieces (`src/renderer/src/chat/draft.ts`) via `syncPicks` (`src/renderer/src/chat/store.ts`). Adding a pick inserts a marker at the caret, dropping a pick removes its marker, deleting a marker drops its pick, and undo or paste restores recently dropped picks (`arrangeSelection` in `src/main/tab.ts`).
- Numbers follow marker order in the message; prompts send them as `[Selection N]` listed in order by `buildPrompt`. After a pick, focus moves to the message box (`TabChatPanel.focusAfterPick`), expanding a collapsed floating bubble to its composer.

## Source mapping

`src/main/source-resolver.ts` resolves elements back to `file:line`:

- React 19 records creation sites in `_debugStack`, which Gui resolves through the dev server's source maps (exact for Vite and Next.js Turbopack; approximate for Next.js webpack).
- Drawing an element again in place, React can keep the line of its first drawing, and a save moves lines. So Gui takes the place from the element its parent holds now, or finds the one tag in the file that can have written it (`written-tag.ts`), and calls it exact only if the page runs the file as last saved: it was loaded well after the save, or the component's code in the page is in the script the dev server now makes of that very file (`react-place.ts`). Otherwise the line is approximate, and a text edit doesn't go by it.
- React 18 names lines itself, off by 19 or 3 with Vite's React plugin 4.4 to 4.7; the file shows by how many.
- Vue names only the file. The line is the one tag in its template that can have written the element, exact under the same rule; when more than one can, it's the file alone, approximate. An element in a slot is of the file that fills the slot, and a package's component stands for the file that uses it.
- An element a Next.js server component drew names a file built for the server. Gui asks the app's own server for the map of the code that ran (`/__nextjs_source-map`, as React's own tools do) and names the source only if it is still the one that was built and the element's own tag is right there (`resolveServed`). Otherwise the pick says what the page itself gave: the built file, or webpack's rough line. Such a source is marked `atTag`.
- Astro pages resolve through `data-astro-source-file` and `data-astro-source-loc` attributes emitted by Astro's dev server.
- Svelte (5 and 4) and Preact elements resolve through what their dev builds keep in the page: `__svelte_meta` on the element, `__source` in the tree below Preact's container (`framework-source.ts`). A page can hold old places (Svelte sends no update when an edit only moved lines), so a line counts as exact only if the file on disk still has the element's tag right there, the tags of the elements near it where the page says, and the words the page shows (`stillThere` in `source-place.ts`). Svelte 5 also gives its places to the wrong elements after a component or `{@html}` on a page a server drew; `WRITTEN` sees that by the elements left without one, and says it's only near. Otherwise it's approximate. What a package drew is named by where the app uses it.
- Server-rendered pages wait for hydration before reading fibers.
- Source-map fetching, parsing, and lookup run in a bounded background worker so large maps do not block main.
- From Astro 5 on, Astro's dev toolbar takes its attributes off the page as it loads, so in Astro projects a script in a JavaScript world of Gui's own, which page scripts can't reach, notes them as they go (`noted-source.ts`); nothing more is asked of the server. A line counts as exact only for the picked element itself, and only if the file on disk still has its tag there, the tags of the elements near it, and the words the page shows (`source-place.ts`). With `devToolbar` turned off Astro writes no attributes, and there's no source.

## Text edit

`src/preload/preview.ts`, `src/main/text-edit.ts`, `startTextEdit` and `endTextEdit` in `src/main/tab.ts`

Double-clicking text in design mode edits it in place on local apps and open canvas frames, one edit at a time. (Outside design mode, double-clicks belong to the page.)

1. The first click selects as usual. A second click on the same spot within the OS double-click interval (overridable via `GUI_E2E_DOUBLE_CLICK_MS` in unpackaged builds for `pick.spec`) asks the preview preload for text at that point (`editTextAt`, `PreviewText.begin`). When there is some, design mode ends and the prior selection and markers come back; when there's none (an image, a field), design mode goes on, what the first click picked stays, and the message box gets the keyboard.
2. The preload makes the element editable and reports the original text (in an element that also holds an icon, a link or bold words it selects only the clicked text, and says so: that edit always goes to the agent, with all the element says before and after) while main resolves the element via CDP before typing shifts layout.
3. Both texts and the reported source file come from the page, so main trusts none of them ([security.md](security.md) has the reasoning).
4. On commit (`Return` or blur; `Esc` reverts), `ChatController.writeTextEdit` rewrites the file directly as a checkpointed chat turn (`editedFile`, single line with Undo) only when `replaceText` proves a plain-text swap in JSX, Vue, Svelte, Astro, or HTML: the old text is the entire content between one element's tags, and neither string contains non-literal markup characters. In a project only the clicked element's own tags count (`writtenAt`, `ownTag`): its source has to be exact, with a tag at that place (or, for React 18, which names the line, the only one of the line) that can be the element's. The same words elsewhere are never changed; text from a prop, a list or a database goes to the agent. A component's text counts unless one of its attributes says the same. A canvas frame has no such place, but it's a page of its own: there the words have to be in the file once.
5. In a plain HTML project nothing names a source, so `served-text.ts` finds the place. The static server says in each page's `Server-Timing` header which file of the project it is, its version (size and time, as `site-watch.ts` tells an edit from an upload's mark), and the folder it's served from if that isn't the project's own (`public`), and a script in Gui's world (`NOTE_TEXTS`, put in by `Inspector.takeNotes`) notes every text the page takes away or changes. A new tab's first page can come before that script is in place, so it's held until it is, for half a second at most (`pageAnswered` in `tab.ts`). The words' place is sure when the page shows as many texts with them as the file has, as Chromium parses it, and none of those was ever taken away or changed (put back in place counts as never): the first on the page is then the first in the file. Not for a file saved since it was served, or words that a script or JSON file of the page has as a string. That place then goes through step 4 like any other.
6. Edits inside string literals, attributes, complex markup, text whose line breaks or spacing show (`<pre>`), a file saved since, or while a turn is running go to the agent via `sendTextEdit` (kept apart from user selections) using Gui's fixed `TEXT_EDIT_PROMPT` (`"Change this text."`). Old and new text ride as `textEdit` on the turn and queued message and reach the agent in a fenced `<text_edit_…>` block (`describeTextEdit` in `src/main/prompt.ts`).

## Rulers and guides

`src/main/guides.ts`, `src/main/guide-alignment.ts`, `src/renderer/src/app/rulers.tsx`, `src/renderer/src/guides-main.ts`

- `⇧R`, the toolbar button, or **View → Rulers** shows CSS-pixel rulers along a project preview's top and left edges (canvases have none).
- Dragging from a ruler creates a guide; dragging it back removes it. Pressing a guide selects it and gives its view the keyboard, so Delete removes it; a right-click shows a menu that does the same. Dragged guides snap within 5 px to the nearest edge or center of the element under the pointer.
- Main stores up to 50 guides per project in page pixels in prefs, updates them as the preview preload reports scroll, and pushes ruler updates only when values change (newly mounted rulers query initial state).
- Each guide is its own thin overlay view so nothing enters the DOM, screenshots, or recordings.
- When rulers are visible, prompts include guide positions, and `preview_guides` lists element edges within 8 px of a guide without sitting on it and lets the agent add or remove guides.

## Agents

`src/main/agents.ts`, `src/main/agent.ts`, `src/main/agent-status.ts`, `src/main/agent-binaries.ts`, `src/main/chat.ts`

### Launch and discovery

Agents communicate over the [Agent Client Protocol](https://agentclientprotocol.com).

- **Bundled adapters** (`@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`, `pi-acp`, `amp-acp`) run on Electron's Node.
- **Claude Code and Codex binaries (`src/main/agent-binaries.ts`):** Gui does not ship their CLIs. It uses your install when its version matches the adapter; otherwise **Install** downloads the exact version from npm (directly, or through the system's proxy and with the certificates it trusts where that doesn't get it, and asking for the rest when the connection breaks partway), verifies its `bun.lock` hash, and stores it in Gui's data folder without touching your install. A copy it installed before an update of Gui goes on working under the same rule as your install, after which it's tried, and is removed once the newer one is in and nothing can be running on it. Whoever runs on such a copy gets the newer one without pressing anything (`AgentHealthStore.keepCurrent`, `fetchNewer`): a minute after launch, one download at a time, nothing shown, only with room on the disk, and it has to start before it takes over. A download that breaks goes on where it was an hour later or at the next launch; one that came whole and was no good isn't fetched again for a week. Nobody else gets one: not with an install of their own in use, and never as a first install.
- **Native ACP CLIs** (Grok Build, Kiro, OpenCode, Devin, Cursor, fx, jcode, Muse Code, Antigravity CLI) and the `pi` / `amp` CLIs are resolved from your login-shell `PATH`.
- **First start:** `agentId` in `prefs.json` is the default agent, and `agentChosen` says whether the user has settled it, by picking one or by starting a chat (`src/main/first-agent.ts`). A file without `agentChosen` counts as settled, so nobody who already used Gui is asked. Until then, once the first look at the `PATH` is done, one installed agent is taken without asking and several make the start screen ask.
- On launch, Gui checks bundled agents and the selected agent by starting (not prompting) a session. **Check again** in **Settings → Agents** checks every installed agent. Each agent's own config (`CLAUDE.md`, hooks, Codex/OpenCode/Pi settings) applies as usual.
- Quitting asks every agent to stop, as closing its chat does, and doesn't wait: only the agent can end the commands it runs, which are in process groups of their own, and Claude Code may need 2 seconds. A small shell outlives Gui for at most 5 seconds and kills an agent that's still there (`killLeftoverProcesses` in `src/main/process.ts`). A server the agent detached goes on, as it does when the agent quits in a terminal. On Windows `taskkill` has already ended the agent's whole tree.
- Claude Code, Codex and Pi start with the first words typed in the message box (`ChatController.draftTyped`), so Send doesn't wait for them; none saves a conversation before a first message (`startsEarly` in `src/main/agents.ts`). Nothing is sent to the agent, it starts only where Send would start it (trusted folder, agent ready), and not in a background tab or while the app is starting. Gui has one such agent at most: it stops 2 minutes after the typing does, or 10 seconds after the message is emptied. Its session counts as the chat's only once a message goes to it, a failure before Send stays quiet, and a message sent while it starts takes that start's result as its own.
- **Too old:** a native CLI below its `minVersion` (`src/main/agents.ts`) reads **Update needed** and holds the chat's messages. Its button runs the update in the user's terminal (`src/main/terminal.ts`; on Windows it copies the command). Each time the user comes back, Gui reads the version again and checks the agent once it changed. Before each start, `requireVersion` (`src/main/agent.ts`) refuses an older one; a self-contained program found new enough isn't asked again until its file changes or the user presses **Check again**, while launchers (scripts, version managers' shims, anything on Windows) are asked every time.

### Agent-specific rules

- **Claude Code:** its adapter doesn't start a session on a settings file with a mistake in it (yours, the project's or your company's), whichever Claude Code you use, since your rules and hooks in that file wouldn't apply. The chat names the file and what's wrong in it (`brokenSettings` in `src/main/agent-protocol.ts`), and goes on where it was once that's fixed. A single rule that's wrong is left out, with a warning in the chat.
- **Muse Code:** runs `muse acp --trust-workspace` (minimum 1.4.23, checked via `muse --version`, since older builds treat `acp` as a prompt). The flag trusts the workspace for that run only so Muse passes MCP servers and loads project skills/rules/hooks without changing Muse's own trust list (Gui only starts sessions in Gui-trusted folders). Saved `muse-model:…` IDs migrate to plain IDs.
- **Antigravity CLI:** runs `agy acp --process-per-session` (minimum 1.5.0), required for `agy` to advertise HTTP MCP support. Replaces retired Gemini CLI: saved Gemini selections map to Antigravity CLI and resume in a new session (`currentAgentId` in `src/shared/types.ts`).
- **OpenCode:** runs `opencode acp` (minimum 1.0.0). 0.15.0 and older have no `acp` command and take the word as a folder to open.
- **Cursor:** runs `cursor-agent`, or `agent` only when its resolved path belongs to Cursor (`src/main/executables.ts`). Plan approvals appear in chat; custom question forms are skipped with a prompt to ask in normal chat.
- **Amp:** chats resume across restarts (`amp-acp` 0.12). Runs tools without prompts by default unless Amp's own permissions are configured.
- **Codex:** `codex-acp` is patched (`patches/`) so that Stop ends the commands of the turn it stops, as Claude Code does. Codex leaves them running. Stop waits a second for that at most. What an earlier turn left running goes on. On Linux a command in Codex's own sandbox does too: Codex ends only what's around it (https://github.com/openai/codex/issues/61647). It is also patched so that a turn Codex's servers failed for good ends with their error. It answered as done, with the error as the reply: no Retry, and queued messages went into the same failure.
- **Pi:** `pi-acp` is patched (`patches/`) to leave out its greeting, which Gui drops: to write it, the adapter asked npm for the latest Pi before it answered a new session.
- **Pi and jcode:** do not receive Gui's preview tools (`pi-acp` does not forward MCP servers; `jcode` uses only MCP servers from its own config). `jcode` has no login; until running `jcode` in a terminal creates `~/.jcode/config.json`, sessions fail, so Gui offers that setup as sign-in.

### Permission modes and auto-approval

`src/main/permission-modes.ts`, `src/main/auto-approve.ts`

Switching a project between **Ask** and **Auto** sets the agent's own permission mode on session start, resume, and switch (only choosing modes the session offers, and leaving manual changes alone until the next switch):

- **Claude Code:** Manual (`default`) or Auto (`auto`, falling back to `acceptEdits`).
- **Codex:** Read-only (`read-only`) or Auto review (`agent`).
- **jcode:** Ask for approval (`approval`) or Auto (`auto`, LLM safety reviewer).
- **Antigravity CLI:** Default (`default`) or Auto (`auto`, falling back to `default`, never `acceptEdits`).
- **Muse Code:** `promptUnmatched` (else `onRequest`) or `onRequest`, never Allow all.
- **Grok Build:** no ACP modes; passes session `_meta` (`yoloMode`/`autoMode` off for Ask, `autoMode: true` for Auto) and resumes on switch.
- **Own settings (`ownPermissions`):** fx, Amp, OpenCode, Pi, and Kiro cannot be switched to an ask-first mode by Gui, so the chat shows `"<agent>'s own setting"`. Any session lacking the Ask mode falls back the same way. Devin, Cursor, and custom agents declare no modes.

When an agent requests approval (`src/main/auto-approve.ts`):

- **Auto** grants one-time approval for commands, fetches, reads/edits anywhere, sensitive files, websites, and agent-flagged checks. It never picks "always allow", and still leaves to you agent questions, Claude plan approvals (mode switches), and requests with only an "always allow" option. Commands are not sandboxed. Each agent's Auto mode preserves its own safety reviewer/sandbox (never Claude Bypass permissions, Codex/jcode Full access, or Muse Allow all).
- **Claude without its safety check:** Claude's Auto has a check of its own look at each action. Where that check can't run (behind a gateway that drops its verdict, with Claude's usage data off), Claude refuses what needs it and says so in a `permission_denied` message with a code of its own (`NO_CHECK` in `src/main/agent.ts`). The chat then goes to Ask within the same reply, one line says why, and every question reaches the user. Claude Code's own warning, marked `auto_mode_no_server_check`, says that nobody can be asked. It comes right before the refusal, so it's held back until then, and shown only where that line isn't. This holds for Claude's chats in that project until Auto is picked again or Gui quits; the project's setting and its other agents stay in Auto. The first refused action isn't asked about: Claude Code can't ask about it anymore. While Claude plans, its mode stays, because leaving it would drop the plan. Chats that start there later ask while Claude plans too, also once Auto is picked again. In the chat that met the missing check, commands are refused to the end of that reply; the next message resumes the session with the setting, still planning. That ends commands Claude left running, so a chat that isn't planning is never resumed for it.
- **"Allow" on Claude's plan:** in Auto, Claude hears its own "use auto mode" (`exit-plan-auto`) rather than "manually approve edits", so its safety check looks at each action from the first one on (`answerInAuto`). Where Claude has no auto mode (turned off in its settings, or not for the account), it goes on asking, and Gui answers as in any chat in Auto there. In Ask, Claude asks before each command.
- **Claude while it plans:** its safety check decides then, whatever its mode. Chats that start in Ask turn that off (`useAutoModeDuringPlan: false`), so the user is asked. Claude only takes this as it starts: a chat switched between Ask and Auto after its first message keeps what it started with.
- **Ask** approves edits to ordinary project source files and prompts in chat for everything else: commands, files outside the project, sensitive files (build/tool/deploy configs, dotfiles, manifests/lockfiles, scripts, Dockerfiles, git hooks, agent instructions such as `AGENTS.md`), and anything the agent flags.

## Skills and slash commands

`src/shared/commands.ts`, `src/main/skills.ts`, `src/renderer/src/chat/command-menu.tsx`

Typing `/` at the start of the message box lists commands reported via ACP `available_commands_update`. Session commands (`/clear`, `/model`, `/compact`, etc.) send alone without selections or images; all others carry message context.

Claude Code, Codex, Grok Build, Muse Code, and Pi report their own skills. For OpenCode and fx, Gui scans project and home skill folders and formats selections as `"Use the … skill"` (OpenCode) or `$name` (fx, or in words when the name contains spaces).

## Preview tools for the agent

`src/main/mcp-server.ts`, `mcp-preview-tools.ts`, `mcp-app-tools.ts`, `preview-tools.ts`, `preview-interactions.ts`, `preview-motion.ts`, `input-pace.ts`, `app-wait.ts`, `page-arrival.ts`, `unseen-parts.ts`

Each tab runs a loopback MCP server (random port, bearer token) passed to every agent session that supports HTTP MCP.

- **Inspection:** `preview_screenshot` (element, full page, or viewport width such as 390; its text also gives the app's current errors, the first three cut short and fenced as `preview_console`'s are, so a look needs no second step; for a full page, the user's too, `unseen-parts.ts` first brings in sections that wait to be scrolled to and lazy images, for 1.5 s at most), `preview_inspect` (computed styles, box in page px, source file, optional `states` for hover/focus/press), `preview_snapshot` (main-document text and controls with unique CSS selectors; excludes iframes and shadow roots), `preview_console`, `preview_wait` (up to 15 s), and `chat_turns` (read-only turn history and changed files).
- **Navigation and app control (projects only):** `preview_navigate` and `preview_reload` (both wait through server restarts via `app-wait.ts`; neither, nor a screenshot, waits longer than 5 s for a part that never answers once the page's HTML and its own scripts are in and it draws, `page-arrival.ts`, and the result says so), `preview_back`, `preview_device` (switch between web, iPhone simulator, and Android emulator, or report UDID/serial), `preview_open_website` (asks first in Ask mode; omitted for `ownPermissions` agents: Amp, fx, Kiro, OpenCode, Pi), `dev_server_logs`, `dev_server_restart` (installs missing dependencies, waits up to 1 min), and `set_start_command` (requires user approval).
- **Interaction:** `preview_click`, `preview_hover`, `preview_type`, `preview_press`, and `preview_scroll` send real Chromium input (supporting React handlers and nested scroll containers) and reject ambiguous, hidden, covered, or disabled targets. `preview_point` moves a visible pointer with outline and caption; input tools move that same pointer first, or while the page scrolls. While visible, `input-pace.ts` glides the pointer, eases scrolling, types across up to 0.45 s, decelerates wheel input, and shows key presses (instant with Reduce motion or when hidden).
- **Design and motion:** `preview_variations` drives live code variants above the message box ([Variations](variations.md)); `preview_motion` (`preview-motion.ts`) runs an interaction, animation replay, or reload and returns a contact sheet (up to 12 frames over 5 s) plus traced CSS/Web Animations, supporting `Animation.setPlaybackRate` slowdown and `prefers-reduced-motion` emulation (JS-driven motion appears in frames only); `preview_guides` reads alignment misses within 8 px and adds/removes guides (projects only). Recording tools are under **Recordings**.

Claude Code gets MCP tools by name only and looks one up, a whole step, before its first call. The few tools nearly every chat uses carry `_meta: {"anthropic/alwaysLoad": true}` (`LOADED_FIRST` in `mcp-server.ts`: screenshot, snapshot, inspect, and console; on a canvas, create frame and frame screenshot), so they're there from the start, at about 800 tokens a chat. Other agents ignore the mark, and Gui's server for outside agents leaves it off.

Claude Code runs calls marked read-only side by side, and the others one at a time, in order. `preview_wait` only reads but isn't marked so, or the look an agent asks for right after it, in the same step, would come before the wait is over. In Claude's plan mode, which refuses unmarked tools, it's refused with the clicks.

Codex asks about a tool, or has its reviewer (a second model request) judge it, when it's marked destructive or open-world. Its sessions are served at an address of their own (`/mcp/codex`), where the page actions (`PAGE_ACTIONS` in `mcp-server.ts`) go without those marks. Codex reads the marks once, when it lists the tools, so they can't follow what the preview shows; instead those tools act on the user's own app only (`ownAppOnly`, checked on the page object the input goes to, and, for another site's frame or what looks like it can't be taken back, between the pointer's move and the press by `TO_ASK_ABOUT` in `preview-interactions.ts`), and otherwise name their twin (the same name ending in `ASK_FIRST`), which has the marks. `tests/own-app-only.test.ts` covers that, and `tests/tool-marks.test.ts` holds every tool's marks by name. Codex's own per-tool setting can't be used: `codex-acp` replaces `mcp_servers` with the session's, and settings sent by dotted name are applied in no fixed order.

Agents are instructed to edit, view, exercise, and recheck before replying; resumed sessions receive updated instructions once when guidance changes.

## Websites in the preview

`src/main/website.ts`, `web-session.ts`, `public-address.ts`, `public-proxy.ts`, `web-capture.ts`

- `preview_open_website` opens a public website in a separate view with no preload, inside an in-memory session wiped before and after use (no user sign-ins, no permissions, no downloads, no form posts).
- Every request routes through a loopback SOCKS5 proxy that resolves DNS itself and connects only to verified public IPs, blocking local and LAN addresses.
- Typing refuses password, one-time code, and payment fields; inspect hides field values.
- User pointer and keyboard input are blocked during the agent turn. The address bar shows the website URL, and **Back to your app** or the next message closes it.
- Canvases do not open interactive websites; `canvas_screenshot_url` captures them in a hidden window with the same lockdown.

## Canvases

`src/main/board.ts`, `board-session.ts`, `canvas-folders.ts`, `canvas-git.ts`, `mcp-board-tools.ts`, `src/renderer/src/board/`

### Folder layout and git

- A canvas folder holds `canvas.json` (frame names, positions, sizes), `frames/<id>.html`, and `assets/` for shared images, and nothing else of Gui's.
- **New Canvas** defaults to Gui's data folder (`canvases/<id>/`) or the last folder used. Any folder containing `canvas.json` opens as a canvas via **File → Open**, `gui`, or `gui_open`, and so does the file itself via **Open Existing Canvas…**, macOS `open-file`, or an argument on Windows and Linux (`open-args.ts`).
- The project menu looks for canvases in the project's folder each time it opens (`project-canvases.ts`, bounded by folders, depth, and time) and adds those opened from it that live elsewhere (`projectCanvases` in prefs).
- A `canvas.json` with git conflict markers still counts as a canvas (`canvas-conflict.ts`): opening it merges both versions' frames and sections and saves the result. Any other unreadable one beside its frames opens too, is kept as `canvas.json.broken-<time>`, and is rebuilt from the pages.
- User folders map to internal IDs by path in Gui's data (`canvas-folders.ts`, never written into the folder, so two clones are distinct canvases) for thumbnails, frame origins, and recent entries. Moved or deleted folders stay listed and report their state when opened.
- Camera state lives in `canvas.json` for Gui-managed canvases and in `canvas-views/<id>.json` for user folders so panning never dirties shared files.
- Inside a git work tree (`canvas-git.ts`, trusted canvases only), turns that change the canvas show an editable commit message and **Commit to git**, running `git add --all -- <folder>` and `git commit --only -- <folder>` without touching other staged/changed files. It never pushes, branches, amends, skips hooks, or runs `git init`; merges/rebases block it, detached HEAD is allowed, and git output surfaces inline. Menus also expose **Commit After Each Turn** and manual **Commit to Git**.
- Manifests stay in sync with disk edits (250 ms settle window), including direct agent writes, deletes, and undo. Open frames reload on rewrite only once committed so Chromium never reverts to `about:blank` or the prior frame.

### Serving frames and WebGL2 board

- Frames serve from a per-canvas loopback server at `http://<canvas id>.localhost:<port>` (random port, token path, confined to the folder, symlinks outside and hidden files/manifest refused, strict `Host` check). Giving each canvas its own `.localhost` origin isolates cookies from `localhost`/`127.0.0.1` apps.
- The page server notes which files each page asks for while it's captured (`BoardCaptures.served`), so a changed shared file redraws only the thumbnails of pages that may use it; when that can't be known, every change does.
- Offscreen captures write thumbnails loaded via `gui-thumb:` (inaccessible to previews; CORS-enabled for WebGL texture `fetch`).
- A frame exported as a picture becomes a PNG on a worker thread (`png.ts`, `png-worker.ts`), as Electron's `toPNG` would hold up main; it still makes what the thread can't. Exporting several, one is made and saved while the next renders (`board-export.ts`). A copied one is still `toPNG`'s: `clipboard.write` holds up main anyway, and a copy that lands later could replace a newer one.
- The board (`src/renderer/src/board/`) pairs a WebGL2 canvas with a DOM overlay ([webgl-board/README.md](webgl-board/README.md)):
  - `surface.tsx` draws on demand (at most once per frame); `scene.ts` emits quads and overlay culling/name-fit state; `gl/renderer.ts` renders via `backend.ts`; `draw-plan.ts`, `textures.ts`, and `sharp-textures.ts` manage per-width textures (decoded from a 360 px copy for small widths, under a byte budget, swapped 120 ms after zoom rests, never blank); `theme.ts` reads CSS variables. Missing WebGL2 or a context lost for >5 s shows an unavailable message (no DOM fallback).
  - `board.tsx` coordinates `use-camera.ts` and gestures through pure modules (`camera.ts` using `src/shared/coords.ts`, `gestures.ts`, `keys.ts`, `scene.ts`), `intents.ts` (sole `window.gui` caller), `view.ts` (toolbar zoom/tool sync), and `overlay.tsx` (DOM names, rename fields, live region, transparent `[data-frame]` `option` tiles with `data-thumb` and `aria-activedescendant`, resize grip).
- Agents receive a canvas preamble, frame summary block, and tools: `canvas_list_frames`, `canvas_create_frame`, `canvas_duplicate_frames`, `canvas_arrange_frames`, `canvas_delete_frames`, `canvas_screenshot`, `canvas_section`, `canvas_screenshot_url` (asks first in Ask mode; omitted for `ownPermissions` agents), and `canvas_open_frame`.

## Errors

`src/main/problems.ts` collects console errors since the last navigation and dev-server build errors since the last successful rebuild, displays them above the composer with a **Fix** button, and attaches them to prompts as untrusted context.

## Recordings and narration

`src/main/recordings.ts`, `recording-trace.ts`, `recording-narration.ts`, `recording-cursor.ts`, `recording-prompt.ts`, `transcribe.ts`, `speech.ts`, `speech-model.ts`, `speech-worker.ts`, `speech-engine.ts`, `speech-words.ts`, `website-cover.ts`, `src/renderer/src/app/record-button.tsx`, `covered-picture.ts`, `recording-voice.ts`, `speech-sheet.tsx`, `native/transcribe/main.swift`

- The toolbar captures a display-media stream of the preview frame alone (never a screen or window). `MediaRecorder` writes WebM video while decoded frames save as JPEGs with media timestamps.
- A website the agent opened can be recorded too. `website-cover.ts` keeps one browser-level style rule on it that turns fields black and hides embedded pages, for the user as well, since the capture takes what the page draws. A frame counts only if main names the same covered page before and after it was captured (`covered-picture.ts`), so none counts from the start of a page change until the next page has drawn with the rule on. Its addresses are kept without a sign-in, `?` or `#` part (`recordedAddress`).
- Limits live in `src/shared/bounded.ts`: 60 s at up to 30 fps for silent clips; 3 min at up to 10 fps for narrated clips. A clip's stills have 128 MB, half of it spread over its length: past its share, the video goes on with fewer stills. Backpressure gaps are recorded in frame timing.
- Clips live under the project's recordings folder in Gui's app data. Unsent clips delete on removal or project close; sent clips persist across restarts and clear with closed projects' chat history.
- Agent tools: `recording_frames` (time range or zero-based indices, up to 12 images per call), `recording_timeline` (clip metadata, timing, clicks/keys/scrolls/animations/layout shifts/slow frames), and `recording_narration` (transcript paired with pointer positions).
- **Record with Voice** (`⌥⌘R` repeats the last mode): main requests macOS microphone permission and arms one audio capture for Gui's window only (never the preview). Voice muxes into playback with captions and transcribes on-device via Apple's SpeechAnalyzer (macOS 26+) in `gui-transcribe`; temporary audio deletes after transcription. Main tracks pointer positions, dwells, and target elements, attaching paired sentences and up to 8 frames chosen at pointing words (`"this"`, `"here"`), dwells, clicks, and sentence midpoints.
- **On Windows** the system has no transcriber, so `startRecording` first checks for Gui's own speech model (`speech-model.ts`: NVIDIA Parakeet TDT 0.6B v3 int8, 672 MB). Without it, nothing records: main opens the sheet that offers the download (`WindowState.speechSheet`) and the mode falls back to plain Record. The download is pinned to one revision with a SHA-256 for each file, allows only Hugging Face's hosts over HTTPS, follows the system proxy, goes on from where it stopped, and gives a file its name only once it's checked. It lives in `speech/` in Gui's app data and is listed in Settings → Storage.
- Each clip is transcribed in a utility process of its own (`speech.ts` starts `speech-worker.ts`), one at a time, and the process is killed as soon as it answers, is cancelled or takes too long: the model needs about 2 GB of memory while loaded, and a crash in its native code can't take Gui down. The process starts with the recording when 4 GB of memory is free and no other clip is being written down (`prepareSpeech`), so the model is loaded by the time the person stops; it ends with the recording if no clip comes, and a new one takes the clip if it can't. The native code is `sherpa-onnx-win-x64` or `sherpa-onnx-win-arm64`, optional dependencies that only Windows on that processor installs.
- `speech-words.ts` cuts a long clip in pauses into pieces of up to 20 s (whole, 3 minutes needs 5 GB), or, where nobody pauses, into pieces that overlap and are joined at a word both have. The model stamps the first word after a pause up to 0.4 s early, so a word stamped in silence is moved to where the sound starts; pointing words depend on it. `GUI_SPEECH_MODEL=<folder> GUI_SPEECH_ENGINE=<sherpa-onnx.node> bun test tests/speech.test.ts` also runs the real model; `scripts/check-windows-speech.ts` proves an installed Windows build.

## History

`src/main/history.ts` persists each project's transcript, checkpoints, and agent session so chats, Undo, and agent memory survive restarts (resuming via ACP `session/resume`, falling back to `session/load`).

Transcripts store display state rather than agent memory: tool steps keep only their title and paths (never output, diffs, or raw input). Caps live in `src/shared/bounded.ts`: titles past 16 KB keep start and end with an omission line, and steps keep the first 100 paths plus a count of the rest (older saved chats cap on load). User messages, agent replies, and thinking stay whole.

While a reply streams in a chat of 1 MB or more, a save writes only the running turn's items, to `<chat>.tail.json` beside the chat's file. `HistoryWriter` compares the chat with its last whole save: if anything else differs, or anything goes wrong, it writes the whole file, as it does for smaller chats. The tail holds the hash of the one chat file it goes with, so one left by a crash is never merged into another version of the chat. The whole file is still written when a turn starts and ends, every 15 seconds in between, and on close and quit: that's what an older Gui opens.

The message typed and not sent is in `<chat>.draft.json` beside the chat's file (`src/main/unsent-file.ts`), so quitting, updating or a crash doesn't lose it. The chat page sends the box to main after a pause in typing and at least once a second (`keepUnsent`), and main writes it at most once a second. It belongs to the message box, as in an open project: New chat keeps it. Its words and files come back; images, picks and clips don't, and their markers go. Sending removes the file in the same step as main takes the message, and an emptied box removes it too. What's in it is never logged.

A project's chats, undo points, and recordings are filed under its folder's real path. When the folder is renamed or moved on its disk, they stay where they are: `project-folders.json` in Gui's data says which folder (file number and creation time) was last seen at each path, and that the new path's things are filed under the old one (`src/main/filed-under.ts`). `src/main/renamed-project.ts` decides, before a project opens, whether its folder is one Gui knows. It copies settings, the start command, and what's installed to the new path, and Ask first of all. With any doubt (a copy, two matches, the old path open in a tab or on a disk that isn't there, chats already at the new path, a disk without both numbers) the project is new, but Ask still goes along. Nothing is moved or deleted, so a launch that ends in the middle is made up for by the next.

## Settings

`src/main/settings.ts`, `src/renderer/src/settings/`

A separate window (`⌘,`) with six sections:

- **General:** chat position (floating, left, right), sending while the agent works (Queue or Steer), notifications and sounds, deleting custom preview sizes, and keep awake.
- **Agents:** default agent, enabling/disabling agents, installing, signing in, and custom agents (unchecked agents check when opened).
- **Connect:** outside agents over MCP/Tailscale, the `gui` CLI and agent skill, and GitHub cloning connection.
- **Projects:** revoking trusted projects/addresses, taking back answers about app addresses, resetting dev server commands, and clearing recents.
- **Storage:** clearing chat history, undo history (checkpoints), and preview site data (open tabs keep their chat history and checkpoints).
- **Account:** signed-in account, product-update emails, signing out, crash reports, and usage data.

## Accounts

`src/main/account.ts`, `account-ipc.ts`, `github.ts`, `clone.ts`, `half-copy.ts`, `official-build.ts`, `accounts/`

Official releases ask for a Gui account before a project opens, until the user signs in or chooses **Continue without signing in** (kept as `withoutAccount` in `prefs.json`); a build from source doesn't ask. Both can sign in from Settings. Sign-in happens in your browser against the account service (the Cloudflare Worker in `accounts/`, see its [README](../accounts/README.md)) and comes back to a loopback port Gui listens on. Main keeps the session in Gui's data folder, encrypted with the system keychain or keyring (on Linux with no keyring, the session stays in main-process memory for that run only and is never written to disk). Connecting GitHub to the account is only for cloning: Gui lists the repositories you chose, and each clone asks the service for a fresh token for that one repository (`RepoToken`). Account requests are taken from Gui's own UI only (the Settings window and a window's chrome), never the chat panel or a preview. [GitHub projects and accounts](github-accounts.md) has the journey.

## Checkpoints

`src/main/checkpoints.ts` snapshots the working tree before and after every turn into a shadow git repository inside Gui's app data folder, never touching your `.git`.

- **Undo** restores files changed by that turn (and any later turns for **Undo to here**), leaving files you edited manually untouched.
- A project's first snapshot takes longest, so most of what it stores is stored early: as the first message is typed (beside the agent's early start), or else while the agent starts (`storeEarly`). That adds file contents and folder lists to the store and nothing else: no index and no ref. The message's snapshot still reads every file and decides what it records.
- A turn lasts until the agent is through: until the subagents it started have finished and, with Claude Code, until Claude itself says it's idle (`AgentSession.working`), however long that takes. A Claude Code newer than Gui's own may one day no longer say it, which nothing tells from work: once the user has had to stop one that hasn't said it since Gui started, its turns end with their answer (`stopIgnored` in `agent.ts`). When Claude goes on by itself between messages, because a command it left running ended, say, that's a turn of its own with no message (`startOwnTurn` in `chat.ts`), and the command itself holds nothing up. It begins as Claude asks its model, which it doesn't when its adapter compacts a long chat between messages: that's no turn. Its first snapshot is taken as it begins. If Claude may have changed a file by then, or another chat's turn is using the folder, there's no version to go back to, and the reply says so.
- When Claude has begun again by the time a turn's last snapshot is there, that's part of the turn too, unless a message waits. The message goes out then, to a Claude at work, so it never waits for longer than one stretch of work (`passOn` in `chat.ts`). That snapshot is also the first of the message's turn, which keeps the folder from other chats' turns as well: whatever Claude does is in one of the two turns, and Undo takes it back. The message's turn lasts until Claude is idle, since the adapter can take the end of Claude's own work for the answer.
- Undo asks before it replaces changes made outside Gui to one of those files: what differs between the end of one undone turn and the start of the next, or since the last (`ownEdits` in `checkpoints.ts`). Changes during a turn count as the turn's. If Gui can't work out whether to ask, nothing is undone and the message shows the error.
- Undo and redo hold the folder as a turn does (`turnSlot`), or the turn of an agent in another tab would count what they change as its own. While one works there, they say to wait for it.
- **Redo** reverses an undo until the next message, direct text edit, or reply the agent began itself that changed files clears it. `⌘Z` and `⇧⌘Z` operate on the latest turn while chat is visible.
- Nested git repositories inside a project are recorded only as commit links, left untouched on undo and redo, and noted on the message.
- Files Gui can't read (no permission, or held open by another program) and files over the size limit are left out of a snapshot; the rest of the project is still recorded. With an ignore file it can't read there is no snapshot, since it could hold what the project ignores.
- When the project is a folder in a repository, Undo and Redo leave what is there of the files that the ignore files above the project ignore, such as a local database or uploads, and the message says so. Snapshots record them like any other, because git reads only the ignore files in the project; `theirs` asks the repository's own git (`check-ignore`, which only reads) before anything is written or deleted. It only ever takes files off the list. A repository that would ignore any new file in the project (a home folder kept in git) isn't taken for the project's.
- When 100 or more files are new or changed (a project's first snapshot, a formatter run), their contents go into the shadow repository as one pack before `git add` records them, because `git add` alone makes a file for each, which is slow on Windows. `git add` still decides what is recorded.
- Undo and redo never overwrite or delete what no snapshot holds: a file that was left out, one that git ignored before the turn, or a folder standing in a file's place once something was added to it. It stays as it is, and the message says so.
- On Windows a file that another program has open often can't be removed or replaced (a database the app uses, say). Undo and redo wait a second in all for such files, then leave them, do the rest and name them on the message. A folder that a terminal stands in stays, empty.
