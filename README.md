# Gui

Gui is a Mac, Windows, and Linux app for designing real interfaces with the coding agent you already use. It runs your dev server, shows your app, and lets you point at anything on the page to say what should change.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="www/src/assets/hero-start-dark.png">
  <img alt="Gui showing a website in its preview, with the chat panel open and Claude Code as the agent" src="www/src/assets/hero-start-light.png">
</picture>

[Download](https://usegui.com/download) | [Using Gui](docs/using-gui.md) | [usegui.com](https://usegui.com) (alpha)

## Quick start

1. Install Gui below and open it. A free Gui account is optional; you only need one to connect GitHub.
2. Connect a coding agent on the start screen. Claude Code and Codex can be installed and signed in right inside Gui.
3. Click **Open project…** (⌘O) and approve the dev server command, or click **New canvas** (⌥⌘N) to design from scratch without a project folder.
4. Press ⌘D, click an element or drag around an area, and say what should change. Your agent edits your code and the preview updates live.

## Install

- **macOS** (Apple silicon or Intel, macOS 13+): download from [usegui.com/download](https://usegui.com/download) or run `brew install --cask brijr/gui/gui`
- **Windows** (10/11, x64): download [Gui-x64-setup.exe](https://usegui.com/download/Gui-x64-setup.exe) (installs per-user with no admin prompt). On a Windows 11 PC with an ARM processor: [Gui-arm64-setup.exe](https://usegui.com/download/Gui-arm64-setup.exe)
- **Linux** (x64 and arm64): on Ubuntu, Debian or Linux Mint, install the `.deb` from [usegui.com/download](https://usegui.com/download#linux). Elsewhere, run `curl -fsSL https://usegui.com/install.sh | sh` for the AppImage and launcher entry. No curl? Run `wget -qO- https://usegui.com/install.sh | sh`

Official builds update themselves automatically, except the Linux `.deb`, which tells you when to download a new one. iPhone previews need Apple silicon (macOS 14+); Android previews need Android Studio with an emulator AVD; Voice mode needs macOS 26+, and recordings with your voice need macOS 26+ or Windows.

## What it does

- Open any local web app, also one at an address like `https://myapp.test` or in a virtual machine on your computer, or a plain folder with an `index.html` or a single page (no `package.json` or Node.js needed). Gui finds the start command for JavaScript apps and for Django, Laravel, Rails, and others.
- Point at elements or drag around an area in design mode (⌘D). Your agent gets a screenshot, the HTML and styles, and the source file and line (React, Next.js, Svelte, Preact, Astro, Expo; for Vue and Nuxt the file, and the line when it's certain).
- Click a selected badge to attach an inline note, click the pencil on a selected area to draw directly on it, hold Option/Alt to measure spacing, double-click text to edit it in place, or ask for variations to flip through live code options.
- Run the coding agent already on your computer with your own login and plan. Gui does not include a model.
- Undo any message, or roll back to an earlier one. Gui keeps local copies before and after each change without touching `.git`.
- Preview at Desktop, Laptop, Tablet, Mobile, custom sizes, or a built-in iPhone simulator (macOS) or Android emulator (for web apps in Safari/Chrome and Expo SDK 54+ apps in Expo Go), with snapping rulers and guides (⇧R).
- Let your agent screenshot, inspect, click, type, and watch animations frame by frame in the same preview you see. You can also record the preview (or narrate while pointing, on macOS 26+ and Windows) and attach the clip to chat.
- Start on a freeform canvas without a project folder to compare page designs side by side, or store a canvas folder inside a git repository.
- Turn on Gui's MCP server in **Settings → Connect → Other agents** (locally or over Tailscale) so Claude Code, Codex, Cursor, or T3 Code in your terminal or editor can inspect your preview and read your design-mode selections.

Read [Using Gui](docs/using-gui.md) for the full user guide, agent setup, and keyboard shortcuts.

## Agents

Gui talks to agents over the [Agent Client Protocol](https://agentclientprotocol.com) and reuses your existing login.

Claude Code and Codex use bundled adapters and can be installed and signed in directly from Gui. Gui also works out of the box with OpenCode (1.0.0+), Amp, Pi, Devin, Grok Build, Kiro, Muse Code, Antigravity CLI (Gemini), fx, and jcode, and with Cursor if you have its CLI. You can add any other custom agent that speaks the Agent Client Protocol in **Settings → Agents**.

See [Agents in Using Gui](docs/using-gui.md#agents) for exact CLI versions, commands, and sign-in steps.

## Security and privacy

- Your code, files, chats, and screenshots stay on your computer. Your agent sends prompts to its own provider under your account.
- Your app preview runs isolated from Gui's own UI, with browser permissions denied by default.
- Undo history lives in Gui's app data folder and never modifies your project's `.git` directory.
- By default, **Auto** approves each agent request once without changing your agent's saved settings. Switch to **Ask** (⇧⌘A) to approve commands, external files, and config changes yourself. Commands are not sandboxed.
- External agent access over MCP (and Tailscale) is off by default and protected by a rotatable bearer token.

Read [docs/security.md](docs/security.md) for the full security model, or [SECURITY.md](SECURITY.md) to report a vulnerability.

## Build from source

Source builds do not ask for a Gui account, do not auto-update, and never send crash reports or usage data.

You need [Bun](https://bun.sh) 1.4+, git, and at least one supported agent:

- **macOS:** macOS 13+ (Apple silicon or Intel) and Xcode Command Line Tools. Packaging needs Xcode 26+; iPhone and Expo previews need Apple silicon, macOS 14+, Xcode, and an iOS Simulator runtime.
- **Windows:** Windows 10/11 (x64), or Windows 11 on ARM. `node-pty` uses a bundled prebuild.
- **Linux:** a C++ toolchain (`gcc`, `g++`, `make`, `python3`) to build `node-pty`. On Linux, `bun run dev` and `bun run build` log `build-native: no swiftc here; narrated recordings won't be transcribed.` (expected).

Projects that need Node.js can run on Gui's bundled Node.js without changing your system install.

```bash
git clone https://github.com/brijr/gui.git
cd gui
bun install
bun run dev
```

To package your build:

- **macOS:** `bun run install-app` installs `/Applications/Gui.app` and the `gui` CLI. `bun run dist` packages into `release/`.
- **Windows:** `bun run build && bunx --bun electron-builder --win --x64 --publish never` builds an unsigned installer into `release/` (`--arm64` on ARM).
- **Linux:** `bun run dist:linux` writes an AppImage and a `.deb` to `release/`. Running the AppImage needs FUSE 3 (`fuse3`), and building the `.deb` on Fedora needs `libxcrypt-compat`. Verifying packaged builds (`scripts/check-packaged-app.sh`) needs Node.js and `perl`; headless launch checks (`scripts/check-launch.ts`) need `xvfb` and `xauth`. Install the `gui` command from inside Gui via **Gui → 'gui' Command → Install 'gui' Command…**.

Cloning private repositories through GitHub OAuth requires the account service in `accounts/` (cloning by URL works without it). See [accounts/README.md](accounts/README.md).

## Development

| Command | What it does |
| --- | --- |
| `bun run dev` | Run Gui with hot reload |
| `bun run check` | Run type checks, lint, architecture checks, fast tests, and account tests (run before every PR) |
| `bun run test:e2e` | Run end-to-end tests against real dev servers (`-g <name>` runs one spec; set `GUI_E2E_AGENT=<id>` for live agent turns) |
| `bun run test:fast` | Run lifecycle, IPC, persistence, and chat tests without launching Electron |
| `bun run build` | Build production bundle into `out/` |
| `bun run dist` | Package the macOS app into `release/` (`bun run dist:linux` for Linux; see [docs/releasing.md](docs/releasing.md)) |

Run `bun install` at the repository root before `bun run check` or `bun run lint`; it wires up `.githooks`, installs the pinned `biome` binary, and covers `accounts/`. The first `bun run test:e2e` run installs dependencies for `e2e/fixtures/vite` and `e2e/fixtures/next`; on headless Linux run it under `xvfb-run`, and see `playwright.config.ts` for flags such as `GUI_E2E_HIDDEN=1` and `GUI_E2E_KEEP=1`.

The code has four layers: Electron main (`src/main`), preloads (`src/preload`), UI (`src/renderer`), and shared types (`src/shared`). Supporting folders are `native/` (macOS transcription helper), `www/` (website; install its dependencies with `bun install --cwd www`), and `accounts/` (account service). See [docs/architecture.md](docs/architecture.md) for how each part works and [AGENTS.md](AGENTS.md) for code conventions.

## Not yet

- Quick direct-manipulation style tweaks
- Exact Next.js webpack mapping
- Parallel variations

## Contributing

Issues and pull requests are welcome. Run `bun run check` before opening a PR. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). The Gui name and logo are not covered by the license; please do not use them for a fork. Agent logos belong to their owners.
