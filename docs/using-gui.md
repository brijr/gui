# Using Gui

How to use Gui day to day: setting up an agent, opening projects, editing in design mode, previewing devices, designing on canvases, and connecting external agents. For installation and source builds, see the [README](../README.md).

## Contents

- [Getting started](#getting-started)
- [Agents](#agents)
- [Opening projects](#opening-projects)
- [Design mode](#design-mode)
- [The chat](#the-chat)
- [Screen sizes, zoom, and iPhone](#screen-sizes-zoom-and-iphone)
- [Rulers and guides](#rulers-and-guides)
- [Screenshots and recordings](#screenshots-and-recordings)
- [Dev server, logs, and terminal](#dev-server-logs-and-terminal)
- [Canvases](#canvases)
- [Connecting other agents](#connecting-other-agents)
- [GitHub cloning](#github-cloning)
- [Data and Linux sign-in](#data-and-linux-sign-in)
- [Keyboard shortcuts](#keyboard-shortcuts)

## Getting started

1. Open Gui and pick the coding agent you use on the start screen. Claude Code and Codex can be installed and signed in right inside Gui.
2. Click **Open project…** (⌘O) and choose a project folder, or click **New canvas** (⌥⌘N) to design without a project.
3. Press ⌘D to enter design mode, click an element or drag around an area, and say what should change.

The preview updates as your agent edits your code. Click **Undo** on any message to revert its changes.

## Agents

Gui speaks the [Agent Client Protocol](https://agentclientprotocol.com) and runs the agent on your computer using your own login and plan.

The first time you open Gui, it asks **Which agent do you use?** and lists Claude Code, Codex, Antigravity CLI (Google's agent for Gemini), and any other agent it finds on your computer. What you pick is your **Default agent**, for every new project; change it any time in **Settings → Agents**. You don't have to answer: opening a project uses the agent with the tick. With exactly one agent installed, Gui picks that one without asking. With none, Gui helps you get one: it sets up Claude Code or Codex itself, and for Gemini it opens Google's page, where you install Antigravity CLI.

From then on, the start screen shows your current agent and its next step:

- **Install** downloads Claude Code or Codex for Gui, or opens the install page for other agents. After an update of Gui that needs a newer one, Gui fetches it by itself, and the one you have works meanwhile.
- **Sign in** signs you in directly for Claude Code and Codex, or runs the login command in a terminal for other agents.
- **Update** runs the update command in a terminal for an agent that is too old for Gui. On Windows, copy the command and run it yourself.
- **Change** opens **Settings → Agents** (⌘,), where you can switch off agents you do not use or add custom ones.

If you install or sign in to an agent in a terminal, Gui notices when you come back. A message that failed because the agent wasn't installed or signed in then goes out by itself, for up to 10 minutes and unless you did something else in the chat.

### Supported agents

| Agent | How Gui runs it | Sign in |
| --- | --- | --- |
| Claude Code | Bundled adapter. Uses your `claude` (2.1.296+), or installs the version it needs | From Gui |
| Codex | Bundled adapter. Uses your `codex` (0.164.0+), or installs the version it needs | From Gui |
| Grok Build | `grok agent stdio` | `grok login` |
| Kiro | `kiro-cli acp` | `kiro-cli login` |
| OpenCode | `opencode acp` (OpenCode 1.0.0+) | `opencode auth login` |
| Pi | Your `pi` 0.81+, through the bundled [`pi-acp`](https://github.com/svkozak/pi-acp) adapter | `pi`, then `/login` |
| Muse Code | `muse acp --trust-workspace` (Muse 1.4.23+) | `muse login` |
| Amp | Your `amp`, through the bundled [`amp-acp`](https://github.com/tao12345666333/amp-acp) adapter | `amp login` |
| Devin | `devin acp` | `devin auth login` |
| Cursor | `cursor-agent acp --trust` (2026.02.13+), or `agent` when that command belongs to Cursor | `cursor-agent login` |
| fx | `fx acp` | `fx login` |
| jcode | `jcode acp` | `jcode` (runs first-time setup) |
| Antigravity CLI (Gemini) | `agy acp --process-per-session` (agy 1.5.0+) | `agy acp --login` |

Gui works with Cursor if you have its CLI, and lists it only then. The others are listed either way, with how to install them.

### Custom agents

Add any other agent that uses the Agent Client Protocol in **Settings → Agents**, or edit `agents.json` in Gui's app data folder. The format matches Zed's `agent_servers` (pasting a full `{ "agent_servers": { … } }` block works too). `command` can be a name on your PATH or an absolute or `~/` path:

```json
{ "My Agent": { "command": "my-agent", "args": ["--acp"], "env": {} } }
```

## Opening projects

Press ⌘O or click **Open project…** to choose a folder. Gui detects your package manager and `dev` script automatically.

Nothing runs until you approve it. The first time you open a project, Gui shows a trust card with **What runs** listing the project's own scripts: the `dev` script, any that run before or after it (`predev`, `postdev`), and, when it installs, the install scripts of every package in a workspace. Clicking **Start dev server** (or **Install and start**) approves running the project and letting your agent edit files in it. The card comes back whenever one of them changes, including when an agent edits it, and agent-requested restarts ask for your confirmation.

- For a fresh clone, Gui offers to install missing dependencies and create `.env.local` from `.env.example`. It also installs when packages are missing from `node_modules` or were installed on another system, and in a folder your start script goes into (`cd client && npm run dev`).
- What Gui installs and starts can't wait for a typed answer, so Gui answers these questions for it: no usage data for Nuxt or Angular, yes to Corepack downloading your package manager, and yes to another port when the usual one is taken (Create React App, Angular, Storybook, Docusaurus, Gatsby). If you set `NUXT_TELEMETRY_DISABLED`, `NG_CLI_ANALYTICS`, or `COREPACK_ENABLE_DOWNLOAD_PROMPT` yourself, your value stays. Your own terminals still ask.
- Plain HTML folders (`index.html` at the root with no `package.json` dev script) are served by Gui's built-in static server and reload automatically as files change, without needing Node.js. Without an `index.html`, Gui shows `public/index.html` or the folder's only page, when nothing else there looks like an app; not in your home folder, Desktop, Documents, or Downloads.
- If your app needs a newer Node.js than yours (its framework, `engines`, `.nvmrc`, or `.node-version` says so), Gui runs that app on its own copy of Node.js and leaves yours as it is.
- If a project has no lockfile and names no package manager, Gui uses npm, or Bun if your computer has Bun and no Node.js.
- In a monorepo, Gui asks which app to preview (or selects it automatically if you open an app subfolder like `shape/website`).
- If a project has nothing to start itself but holds a web app in a folder of its own, like `frontend/` next to a Python `backend/`, Gui runs that app there. With several, it asks which one. It only offers what looks like something else: an app in `docs/`, `examples/`, or a folder with a cloned Git repository. An app you make in a new folder from a terminal shows once its packages are installed; until then Gui offers to install and start it.
- A linked git worktree starts with its main checkout's start command, monorepo app, Ask/Auto mode, preview target (web or iPhone), ruler guides, and, until it has a chat of its own, agent. Changes you make there stay in that worktree, and Gui still asks before running a new worktree's scripts.
- Click **New project…** (⇧⌘N) to start from Website, Dashboard, Mobile app (Expo on macOS), or Blank.
- Apps without a `package.json` don't start by themselves. Where Gui is sure of the command (Django, Flask, FastAPI, Streamlit, Gradio, Laravel, Hugo, or an ASP.NET app at the root of the folder; Rails and Jekyll on macOS and Linux), it shows it and **Start dev server** runs it. Gui installs nothing for these. For anything else, click **Set** and type the command.
- Already run your app yourself (Docker, a virtual machine, Laravel Herd, Rails)? Click **Enter address** next to **Start dev server**, type where it's running, and click **Connect**. That also tells Gui that you trust the project and that the address is your own app, so it asks nothing more, and next time it just connects. Gui shows your app and reconnects when your server restarts, but never starts or stops it.
- To change that later, or to say it once Gui has started your app, click **Change** or **Set** next to **Dev server command** and choose **Already running**. If Gui is running your app, stop it first to see the card. There you can also add your server's log file to see its output in Gui.
- If your app has an address of its own, such as `https://myapp.test` from Laravel Herd, Valet, or DDEV, enter that the same way. It then works like any local app: design mode, screenshots, and your agent. Given any other way, such as in the address bar, under **Change**, or with your start command, Gui first asks **Is myapp.test your own app?** Gui remembers the answer for that project; change it in **Settings → Projects → App addresses**. The address has to lead to your own computer or to a virtual machine on it.
- If your app runs in a virtual machine or container on your computer (Parallels, VMware, VirtualBox, UTM, Multipass, Lima, OrbStack's `*.orb.local`), enter its address the same way, by name or by number, such as `http://192.168.64.3:3000`. Start the machine first, and set its network to **Shared** or **NAT**: one set to **Bridged** is a separate computer on your network, which Gui doesn't take for your app. The app has to listen on all addresses in there (`--host 0.0.0.0` for Vite). A certificate the machine made itself is fine.
- If your app is already running outside Gui (Next.js, Astro, and Vite then refuse to start it twice, and on macOS and Linux also when an app that only runs on one port finds it taken), Gui says so. **Show it** connects to it for now. **Stop it and start here** ends it and starts your app in Gui; you only see it when Gui can tell that the app runs from this project's folder. In a project Gui has nothing to start for, **Show it** is offered on macOS and Linux for the one web page a program started in that folder serves.
- On Windows, Gui can open a project inside WSL, but can't start it there yet. Run the command Gui shows in your WSL terminal, then click **Connect** and enter the address it prints. Install your agent on Windows.
- If your dev server restarts while the page is loading, Gui waits and loads the page once your app answers.
- Any app on a local dev server works. For React, Next.js, Svelte, SvelteKit, Preact, Astro, and Expo, Gui also maps each element back to its source file and line. For Vue and Nuxt it finds the file, and the line when that's certain.

### Recent projects and canvases

The start screen shows your projects and canvases, the last one you used first. A project shows its app as you left it: Gui keeps one small picture of each in its app data folder on your computer. Until there is one, the tile shows the last message in its chat. **More** on a tile, or a right-click, archives the chat, shows the folder, or removes the project from the list, and its picture with it.

### Tabs and notifications

Each project opens in its own tab (⌘T for a new tab, ⌘1 to ⌘8 by position, ⌘9 for the last tab, ⌘N for a new window). Background tabs keep running their dev server and agent, and the tab strip shows when an agent is working, waiting for you, or failed.

When an agent finishes or waits for your answer while you are not looking at its chat, Gui can show a system notification. Configure notifications and sounds in **Settings → General**.

Opening a project that is already open via the `gui` command, the Dock, or **File → Open Recent** switches to its existing tab. Using ⌘O or recent projects on the start screen opens it in a second tab, so you can run two apps from a monorepo side by side.

### Opening from the terminal

Install the `gui` command from **Gui → 'gui' Command → Install 'gui' Command…** (or **Settings → Connect → Command line**). This also adds the `open-in-gui` skill for your agents in `~/.agents/skills` and `~/.claude/skills`; **Remove Agent Skill…** removes it.

- `gui` opens the current folder and starts its dev server.
- `gui path/to/app` opens another folder.
- `gui --url http://localhost:3000` opens the project you're in and connects to a dev server you already run. An address like `https://myapp.test` or a virtual machine's works too; Gui asks once whether it's your app. Add `--log-file log/development.log` to see its output in Gui.
- From a source checkout, `GUI_OPEN=/path/to/project bun run dev` opens a folder on launch.

## Design mode

Press ⌘D (or click the pointer button in the toolbar) to enter design mode. Hovering outlines each element with its tag, component name, and dimensions.

### Selecting elements and areas

- Click an element to select it. Keep clicking to select more, or click a selected element again to remove it.
- Drag across the page to capture a region screenshot, along with its surrounding element and source.
- Scroll with the wheel while design mode stays active. It also stays on after you send a message, so you can pick or type the next one. Press Esc when you are done.

Each selection adds a numbered marker to your message at the cursor (`1 Heading`, `2 Button`), matching its badge on the page. You can write around them in one message: `"1 Heading make this shorter, 2 Button make it blue"`.

Hover a marker to highlight its element and see its source file. Backspace removes a marker and its selection (⌘Z brings both back), cut and paste reorders selections and updates their numbers, and Esc in the message box clears all selections.

### Inline notes, drawing, measuring, and editing text

- Click any selected badge on the page to attach an inline note that travels with that selection.
- Click the pencil button on any selected area to draw on it in red. ⌘Z undoes a stroke, and Done, Return or Esc finishes. Your agent gets the area's screenshot with the drawing on it.
- Hold Option (Alt on Windows and Linux) while hovering another element to measure pixel spacing to the last selected element, or to its container.
- Double-click text while in design mode to edit it in place. Press Return or click away to keep the change, or Esc to revert. In text beside an icon, or with a link or bold words in it, only the part you double-clicked is typed over, and your agent makes the edit. Double-clicking anything else just selects it. When the words are written right there in the element's own JSX, HTML, Vue, Svelte or Astro markup, a plain HTML folder included, Gui changes them directly, as a line in chat you can undo. Anything else, such as text from a prop, a list, or another file, goes to your agent. Outside design mode, double-clicking selects text in your app as usual.

### Voice mode (macOS 26+)

Press ⌥⌘V (or click the microphone button next to Design mode) to turn on voice mode. Click what you want changed and speak. Words appear live as you talk and send after a pause. Press Esc to exit. Audio is transcribed on your Mac and never saved.

### Variations

Select an element and ask for options, such as `"show me 10 ways to make this better"`. Your agent writes each version as real code behind a small switch, and a row appears above the message box (for example, **3 of 10 · Tighter hierarchy**).

- Use ‹ and › (or ← and → once the row has focus) to flip through versions, including the original. The page scrolls to the element automatically.
- Click **Use this** to keep the visible version and remove the other versions and the switch.
- Click × (or press Esc in the row) to close the row without removing the code. Undo the message that created them to revert everything.

See [variations.md](variations.md) for how the switch works under the hood.

## The chat

The chat panel floats over your preview. Drag it by its header to move it to any corner (or flick it across the window), and drag any edge or corner to resize it.

Drag the panel to the left or right edge of the window, or press ⇧⌘D, to show it as a sidebar. Pull the sidebar header back out to float it again. Press ⌥⌘L to move the chat into its own window, or ⌘B to hide and show it.

### Agents, models, and slash commands

- Click the agent name in the chat header to switch agents or start a new chat (⇧⌘K).
- Click the model button (or press ⇧⌘M) to search models and set effort levels. With Codex, on models that offer it, you can also turn on Fast mode there: 1.5x speed, but it uses more of your plan.
- Type `/` at the start of a message to use your agent's slash commands and skills.

### Images and files

Paste an image or drop it anywhere on the chat to use it as a reference (`"make the header look like this"`). Images sit inline in your message where your cursor was. Backspace takes an image out of the text while keeping it attached; click **×** in the attachment row to remove it completely.

Any other file or folder goes along the same way: paste it, drop it, or choose files with the paperclip. It sits in your message by name, and the agent gets its path. Backspace removes it.

### Undo and redo

Each finished turn folds the agent's steps into a single summary line (`6 steps · 12s`). When files change, Gui shows before-and-after previews of selected elements, the changed files, and an **Undo** button.

- **Undo** restores the files from that change.
- **Undo to here** on an older message reverts that change and every change after it (Gui asks first).
- ⌘Z undoes the latest change while the chat is showing, and **Redo** brings it back until you send a new message.
- While an agent works in another tab on the same folder, Undo and Redo ask you to wait for it.

Undo relies on local copies inside Gui's app data folder. Undo never commits, pushes, or touches your project's `.git` directory.

### Queuing and steering messages

Messages sent while an agent is working wait in a queue above the message box and run in order. You can edit, reorder, remove, or click **Send next** on queued messages. Clicking **Stop** (⌘.) stops the agent and pauses the queue. A message stays Working until the subagents it started are done.

When Claude Code goes on by itself, for example because a command it left running has ended, its reply shows with no message above it. You can stop it like any other, and undo it unless the reply says it can't be undone.

With Claude Code and Codex, you can also steer an active reply mid-turn:

- Press ⌘↩ (or click **Send now** on a queued message) to send the message into the current reply so the agent reads it on its next step.
- Change what ↩ does while the agent works between **Queue** (default) and **Steer** in **Settings → General → Sending while the agent works**.

Other agents always queue, even when Steer is chosen.

### Permissions: Auto and Ask

Use the Auto/Ask button in the composer (or press ⇧⌘A) to switch how Gui handles agent permission requests. Each project keeps its own setting.

- **Auto** (default) approves each agent request once, never "always allow", covering edits, commands, reads, and opening websites. Your agent still asks its own questions, Claude Code still asks for plan approval, and Gui asks before changing start scripts. Once you allow Claude's plan, Claude's own safety check looks at what it does, if your account has it. Where that check can't run, for example behind a company gateway, the chat asks before each command and says why, until you pick Auto again.
- **Ask** approves edits to ordinary source files in your project and asks you in chat before running commands, touching files outside the project, editing sensitive config, lockfile, or script files or the instructions agents go by (such as `AGENTS.md`), or opening websites. Press ⌘↩ to allow or ⌘⌫ to deny. A chat with Claude that starts in Ask asks before commands while Claude plans, too. After answering two requests in one turn, the next card offers **Turn on Auto**.

In both modes, Claude Code and Codex click, type, and scroll in your app without asking. Codex still has a click checked when it looks like it deletes, pays, sends, or publishes something, which Gui can only guess from names and icons.

Amp, fx, Kiro, OpenCode, and Pi use their own settings to decide when to ask, so the composer shows their name instead of Auto/Ask. When they do ask, Auto approves and Ask prompts you.

### Keep awake

In **Settings → General → Keep awake**, choose **Off** (default), **While agents work**, or **Always** to stop your computer from sleeping on its own while Gui runs. Your display still turns off, and closing the lid still sleeps a laptop.

## Screen sizes, zoom, and iPhone

Switch viewport sizes from the toolbar menu or with shortcuts:

- **Desktop** (⌃1) fills the window.
- **Laptop** (⌃2) is 1440 × 900.
- **Tablet** (⌃3) is 820 × 1180.
- **Mobile** (⌃4) is 390 × 844.
- **Devices** lists current phones and tablets, such as iPhone 18 Pro Max, Galaxy S26, and iPad mini.

Choose **Rotate** (⌃5) to turn a phone, a tablet, or a size of your own on its side, and again to turn it back. The page is told which way up the device is. On a canvas, each frame keeps its own direction while the canvas is open.

Choose **Custom Size…** in the viewport menu to add your own width and height (100 to 4000 CSS px) with an optional name. Custom sizes appear in every window's viewport menu and in a canvas's **Frame** menu; delete them in **Settings → General → Preview sizes**.

When a device frame is larger than your window, Gui scales it down to fit while keeping the page laid out at the full device size. Your agent always knows which viewport you are looking at.

Use ⌘+ and ⌘− to zoom the preview from 5% to 200%, or Ctrl/⌘+scroll (or a trackpad pinch) to zoom around the pointer. Drag with the middle mouse button to pan around (including in Design mode). Press ⌘0 for 100%, or click the zoom pill in the address bar to fit the viewport again. The page keeps its layout size (Desktop at the canvas size, device frames at their own), and selection and screenshots work at any zoom level. Press ⌘\ for Focus mode to hide everything except the preview, and ⌘\ or Esc to exit.

### iPhone, Android, and Expo

- **iPhone (macOS):** On an Apple silicon Mac running macOS 14+ with Xcode and an iOS Simulator runtime installed (from Xcode's **Settings → Components**), choose **iPhone** in the viewport menu to open your web app in a headless iPhone simulator's Safari.
- **Android (macOS, Linux, Windows):** With Android Studio's emulator, `adb`, and at least one phone AVD installed, choose **Android** in the viewport menu to open your web app in a headless Android emulator's Chrome (`adb reverse` forwards your local dev server). It starts as you last left the phone in Android Studio, and nothing done in Gui is kept in it. Close it in Android Studio first: only one can have it open.

Click to tap, drag to swipe, scroll, and type directly on the phone.

Expo projects (SDK 54+) open on an iPhone automatically, and on Android once you choose it. Gui starts the server, downloads Expo Go once per SDK version, and lets you click native views in design mode to jump to their component and source line. Projects with custom native code need a development build, which Gui does not build.

Agents can switch to iPhone or Android, see its screen, tap, swipe, and type. Rulers and video recording work on web previews only.

## Rulers and guides

Press ⇧R (outside text fields) or click the ruler button in the toolbar to show CSS-pixel rulers along the top and left edges of a project preview.

- Drag out of the top ruler for a horizontal guide, or the left ruler for a vertical guide.
- Drag a guide to move it, or drag it back onto its ruler to delete it.
- Click a guide to select it, then press Delete or ⌫ to delete it, or right-click it and choose **Delete Guide**. Esc or a click elsewhere deselects it.
- Guides snap to the nearest edge or center of the element under your pointer, scroll with your page, and save per project (up to 50).

Guides are drawn over the preview, so they never show up in your DOM, screenshots, or recordings. While rulers are visible, your agent sees your guides with every message, can flag elements within 8 px of a guide, and can add or remove guides for you. Canvases, and websites the agent opens in the preview, do not have rulers.

## Screenshots and recordings

Click the camera button (or press ⇧⌘S) to copy or save a full-resolution screenshot of the visible area or the full page, or attach it to chat. The toolbar tells you when only part of a page was copied: a very long one is cut at the bottom, and one that scrolls inside a panel comes out as you see it.

Click **Record** (or press ⌥⌘R) to film only the preview pane, never your desktop or other windows:

- **Record** captures up to 60 seconds at up to 30 fps. On a website your agent opened, form fields turn black and pages embedded in it are hidden until you stop, for you too.
- **Record with Voice** (macOS 26+ and Windows) lets you talk and point for up to 3 minutes at up to 10 fps. What you say is turned into text on your own computer and paired with your pointer position.

On Windows, Gui asks the first time you pick **Record with Voice** whether to download a speech model: 672 MB, once. If you say no, **Record** still works. The model understands English and 24 other European languages, and needs about 2 GB of free memory while it turns a clip into text. Delete it in **Settings → Storage**. It is [Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) by NVIDIA (CC BY 4.0), run by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx); see [NOTICE](../NOTICE).

Stopping attaches a playable clip to your next message. Your agent gets timestamped frames, a timeline of page events (clicks, scrolls, animations, layout shifts, slow frames), and any narration, and can inspect exact frames on demand. Agents can also trigger and film an animation themselves, including slowed down or with reduced motion, to verify motion work.

## Dev server, logs, and terminal

The status dot at the left of the address bar shows your dev server's state. Click it to restart or stop the server, view logs, or open your app in a regular browser. If the server stops or crashes, the preview dims behind a card so a stale page never looks live, and console or build errors appear above the message box with a **Fix** button. An app that a mistake stopped starts again when you save the fix; on Linux, Gui only notices files right in the project's and the app's own folder.

When you click something in your app that opens a sign-in in a pop-up, or a file the app made, such as a PDF, it opens in a small window over Gui. Its title bar shows the address of the page in it: check that before you type a password. Some providers refuse to sign you in inside another app; then use **Open in Browser** from the status dot. Ordinary links still open in the preview or in your browser. A pop-up closes with its tab, and an agent's clicks don't open any.

Press ⌘J to open the bottom drawer with dev server logs and built-in terminals:

- Each terminal runs your own login shell at the project root.
- Click **+** to add another terminal, press ⌘K to clear, and press ⌘⌫ to clear the current line.
- Closing a terminal with **×** ends the shell and its child processes. Terminals keep running in background tabs.
- Drag the top edge of the drawer to resize it, or double-click to reset its height.

The toolbar displays your project's current git branch. Use your agent or the terminal for git commands other than a simple pull. If the repository has more than one worktree, click the branch name to open another one in its own tab, or go to its tab if it's already open.

When the branch's remote has new commits, a small button with a down arrow and their number shows after the branch name. Point at it to read **Get 3 commits**, and click it to bring them into your project. Gui only moves the branch forward: it never commits, merges diverged work, stashes or pushes. If the branch has commits of its own or your own changes are in the way, it leaves your files alone and says why. If git stops partway, because a file is locked or the disk is full, Gui doesn't touch your files either: it names the ones that changed, for your agent to put right. The button waits while your agent is working. With an agent at work in another tab on the same files, a click changes nothing and says so.

A click runs none of the repository's git hooks but `post-merge`, once your files are in. Gui doesn't wait for it, and stops it after ten minutes.

In projects you trust, Gui looks for new commits by itself when you open the project, come back to the window, or your agent finishes: at most every five minutes for a repository, and only while you're online and using that window. It does so only where nothing can ask you for a password, a key or your fingerprint. It runs no git hook, and never changes a saved sign-in, even one that no longer works:

- **Public repositories** with an `https://` address, except on your local network.
- **Private repositories on GitHub, GitLab and Bitbucket over `https://`**, when git has your sign-in from the GitHub CLI (`gh auth setup-git`), the Keychain (with Apple's git), Git Credential Manager (GitHub only), Windows' own store, or git's `store` or `cache`.
- **The same three over SSH** on macOS and Linux, with a key file that opens without a question, or on a Mac one its own SSH agent has. Not with 1Password's or another app's agent, a security key, or a proxy.

Everywhere else, and behind a proxy on your local network, the button counts what git last fetched, by you or your agent. The same goes for a project whose own git config names a proxy or certificates, and where git is told not to check certificates: your own settings for all projects are fine. A click always looks for newer commits first, signing in with your own git credentials.

A click stops in one case, and says so: the branch is on GitHub, GitLab or Bitbucket over HTTPS, and the project's own git config changes how certificates are checked (`http.sslVerify`, `http.sslCAInfo` and the like). In such a project, git also gets none of the sign-ins your credential helpers have for those three. A proxy in the project's config is fine, and so is anything in your own settings.

## Canvases

A canvas is a freeform workspace for designing pages without a project folder or dev server. Click **New canvas** (⌥⌘N) on the start screen and ask your agent for a page or several versions of one. Each frame is a single HTML file that you can move, resize, rename, and compare side by side. A canvas holds up to 500 frames.

### Navigating and arranging

- Scroll to pan, and pinch or ⌘-scroll to zoom. Press H for the Hand tool (or hold Space), V for Move, and hold Z to zoom (click to zoom in, Option/Alt-click out, or drag an area). Press ⇧1 or ⌘0 to fit everything, ⇧2 to fit the selection, and ⇧0 for 100%.
- Click or drag across empty space (or Shift-click) to select frames. Your next chat message applies to what is selected. Use ⌘D to duplicate, ⌘C / ⌘X / ⌘V to copy or move frames (even across canvases), arrow keys to nudge (Shift for 10 px), Delete to remove, and ⌘Z / ⇧⌘Z to undo and redo your own changes and, while the chat is showing, your agent's.
- Click **+ Frame** for Desktop, Tablet, or Mobile frames. Press ⌥⌘G (or right-click → Add Section) to group selected frames in a named section that moves and resizes with them. Click a section's name to select it, and Shift-click more names to move several sections together. Delete removes the sections and keeps their frames.

### Live preview and website references

Double-click a frame (or press Return) to open it live in the preview at its exact size, where design mode (⌘D), viewports, screenshots, and agent preview tools work just like in a project. Click **Canvas** or press Esc to go back.

You can also ask the agent to screenshot a public website as a reference (`"make it feel like linear.app"`). Gui captures it in a hidden, signed-out window and can save it into the canvas's `assets/` folder. Amp, fx, Kiro, OpenCode, and Pi can't do this, because Gui can't make them ask you first.

### Exporting, git, and turning into a project

- Press ⇧⌘E (or right-click a frame) to export as PNG (1×, 2×, or 3×), PDF, or HTML. **Export All Frames…** exports the entire canvas, grouped into folders by section.
- Right-click any frame and choose **Turn into Project…** to create a standalone Vite project from it and open it in a new tab.
- A canvas made outside Gui, cloned, or moved to another folder opens without asking. Your first message asks before your agent works in it, and **Settings → Projects** can revoke that.
- The project menu (the project's name in the toolbar) lists the canvases in the project's folder, including ones that arrive with a `git pull`. For one kept anywhere else, choose **Open Existing Canvas…** there or in a canvas's own menu and pick its `canvas.json`; the project menu lists it from then on. Opening a `canvas.json` with Gui from your file manager works too.
- If a `git pull` leaves a conflict in `canvas.json`, open the canvas in Gui: it keeps the frames from both versions and saves a clean file. Where both changed the same frame, it keeps the place and name that come first in the file (yours, unless you pull with rebase).
- You can store a canvas in any folder inside a git repository. When a turn changes that folder, Gui offers **Commit to git** (and an optional **Commit After Each Turn** menu option) that stages and commits only the canvas folder.

## Connecting other agents

Claude Code, Codex, Cursor, or T3 Code running outside Gui (in your terminal or editor) can use Gui's preview, canvas, and design-mode selections over MCP.

1. Open **Settings → Connect → Other agents** and turn on **Let other agents use Gui** (off by default).
2. Copy the setup snippet for your agent. For Claude Code it is a `claude mcp add` command; Codex, Cursor, and T3 Code get config lines. Click **New token** anytime to rotate the bearer token.
3. Optional: turn on **Allow over Tailscale** to connect from other devices on your tailnet via Tailscale Serve, and optionally **Trust my Tailscale account** to skip tokens for devices signed into your own tailnet account. With that on, any app or user on your computer can use Gui without a token too.

External agents act on Gui's front window while Gui is open and signed in:

- Select elements in design mode in Gui, and your external agent reads them via `gui_selection`.
- While an agent waits for you (`gui_wait_for_feedback`), select an element, write a message, and click **Send to terminal** by the message box. The agent gets both and replies in the terminal. It can't take pictures, recordings, or files, and it's off while several agents wait.
- Agents can list and open recent projects or canvases (`gui_list`, `gui_open`, `gui_status`). Opening a project folder Gui has never seen asks you in Gui first, and projects still ask before starting a dev server.
- Tabs opened by an external agent keep Gui's own chat and agent paused until you open chat (⌘B).
- Shell commands, dev server restart and start-command changes, website opening, and variations stay exclusive to Gui's built-in agent.

## GitHub cloning

Click **Clone…** (⇧⌘O) on the start screen to clone any repository by URL, or connect GitHub in **Settings → Connect → GitHub** to browse and clone your repositories, including private ones. **Cancel** or Escape stops a clone and removes the folder it was making. Gui uses the GitHub connection only for cloning.

If you are building Gui from source and want GitHub OAuth cloning, you need to run the account service in `accounts/`. Cloning by URL works without it. See [accounts/README.md](../accounts/README.md).

## Data and Linux sign-in

Your projects stay on your computer. Gui stores chats, undo history, recordings, and local canvases in:

- **macOS:** `~/Library/Application Support/Gui`
- **Windows:** `%APPDATA%\Gui`
- **Linux:** `~/.config/Gui`

Official builds send anonymous crash reports and basic usage counts, never your code, files, or chats. Turn either off in **Settings → Account**.

### Signing in on Linux

Official Linux builds store your session in your desktop keyring and never write it unencrypted to disk. Without a keyring, sign-in still works for as long as Gui stays open.

To stay signed in across restarts:

- **GNOME, Cinnamon, XFCE, Hyprland, Sway, and similar:** install `gnome-keyring` and `libsecret` (or turn on Secret Service in KeePassXC) and make sure the keyring unlocks when you log in.
- **KDE Plasma:** turn on KWallet in System Settings.

Restart Gui after setting up your keyring.

## Keyboard shortcuts

Press ⌘/ (**Help → Keyboard Shortcuts**) anytime to see every shortcut inside Gui. Toolbar and chat tooltips also show their shortcuts. On Windows and Linux, `Ctrl` replaces `⌘`, `Alt` replaces `⌥`, `Alt+1` to `Alt+4` switch viewports, and `Alt+5` rotates one. Shortcuts live in `src/shared/shortcuts.ts`.

### App

| Action | Shortcut |
| --- | --- |
| Open Settings | ⌘, |
| Open a new window | ⌘N |
| Open a project folder | ⌘O |
| Start a project in a new folder | ⇧⌘N |
| Open a new canvas | ⌥⌘N |
| Clone a GitHub repository | ⇧⌘O |
| Close the window and its tabs | ⇧⌘W |
| Undo typing, or the agent's last change (when chat is visible) | ⌘Z |
| Redo typing, or the undone agent change | ⇧⌘Z |
| Find in the preview or active terminal | ⌘F |
| Next / previous find match | ⌘G / ⇧⌘G |
| Close the find bar | Esc |
| Show keyboard shortcuts | ⌘/ |
| Focus next / previous pane (toolbar, preview, chat) | F6 / ⇧F6 |
| Inspect Gui's own window | ⌥⌘J |

### Preview

| Action | Shortcut |
| --- | --- |
| Focus address bar | ⇧⌘L |
| Reload / hard reload preview | ⌘R / ⇧⌘R |
| Go back / forward | ⌘[ / ⌘] |
| Desktop, Laptop, Tablet, Mobile viewport | ⌃1 to ⌃4 |
| Rotate the viewport | ⌃5 |
| Zoom in / out / reset | ⌘+ (or ⌘=) / ⌘− / ⌘0 |
| Design mode (Esc when done) | ⌘D or ⇧⌘C |
| Voice mode (Esc when done, macOS 26+) | ⌥⌘V |
| Show or hide rulers (outside text fields) | ⇧R |
| Delete the selected guide | ⌫ or ⌦ |
| Copy, save, or attach a screenshot | ⇧⌘S |
| Start or stop recording the preview | ⌥⌘R |
| Focus mode: preview only (Esc exits) | ⌘\ |
| Inspect your app's page | ⌥⌘I |

### Chat and agent

| Action | Shortcut |
| --- | --- |
| Show or hide chat | ⌘B |
| Focus message box | ⌘L |
| Send message (queue or steer while agent works, per Settings) | ↩ |
| Send the other way while agent works (steer if ↩ queues, or vice versa) | ⌘↩ |
| Insert a new line in the message box | ⇧↩ |
| Show chat as a sidebar, or float it over the preview | ⇧⌘D |
| Move chat into its own window (or back) | ⌥⌘L |
| Choose agent model and effort | ⇧⌘M |
| Start a new chat | ⇧⌘K |
| Stop the agent | ⌘. |
| Switch Auto / Ask permission mode | ⇧⌘A |
| Allow / don't allow a waiting permission card | ⌘↩ / ⌘⌫ |

### Canvas

| Action | Shortcut |
| --- | --- |
| Hand tool (pan) / Move tool | H / V |
| Zoom tool (hold: click in, ⌥-click out, drag area) | Z |
| Zoom in / out | + (or =, ⌘+) / − (or ⌘−) |
| Zoom to 100% / fit all / fit selection | ⇧0 / ⇧1 (or ⌘0) / ⇧2 |
| Select next / previous frame or section | ⇥ / ⇧⇥ |
| Open selected frame live | ↩ |
| Rename selected frame or section | F2 |
| Show frame or section menu | ⇧F10 |
| Nudge selected frames 1 px / 10 px | ← → ↑ ↓ / ⇧ + arrows |
| Select all frames | ⌘A |
| Group selected frames into a section | ⌥⌘G |
| Duplicate selected frames | ⌘D |
| Copy / cut / paste frames (works across canvases) | ⌘C / ⌘X / ⌘V |
| Export selected frames as PNG | ⇧⌘E |
| Delete selected frames or section | ⌫ or ⌦ |

### Terminal and tabs

| Action | Shortcut |
| --- | --- |
| Show or hide terminal and dev server logs | ⌘J |
| Clear terminal (macOS / Windows & Linux) | ⌘K / Ctrl+Shift+K |
| Delete typed line in terminal (macOS / Windows & Linux) | ⌘⌫ / Ctrl+Shift+Backspace |
| Open a new tab | ⌘T |
| Close tab (stops its agent and dev server) | ⌘W |
| Reopen last closed tab | ⇧⌘T |
| Previous / next tab | ⌃⇧⇥ (or ⇧⌘[) / ⌃⇥ (or ⇧⌘]) |
| Switch to tab 1 to 8, or last tab | ⌘1 to ⌘8 / ⌘9 |
