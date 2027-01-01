# Security model

How Gui isolates your app preview, handles permissions, and protects your files and agents. To report a security issue privately, see [SECURITY.md](../SECURITY.md).

## Preview isolation

The preview runs your app along with any third-party scripts it loads, so Gui treats it as semi-trusted.

- The preview never receives the preload used by Gui's own UI (`src/preload/index.ts`).
- Gui's own IPC messages are accepted only from the window or tab page that sent them, never from a preview view.
- The preview session denies browser permission requests (camera, clipboard reads, devices, external protocols) by default.
- Element picking works only on local origins: `localhost`, loopback addresses, `*.localhost`, and an address you said is your own app ([below](#apps-at-a-name-of-their-own)).

## Apps over https on this computer

Dev servers can serve an app over https with a certificate they made themselves (Vite's `basic-ssl`, Next.js's `--experimental-https`, Angular, ASP.NET), which no system trusts. The preview takes such a certificate, without asking, at this computer's own addresses, and nowhere else (`src/main/local-certificate.ts`).

- **Which addresses.** `localhost`, names that end in `.localhost`, `127.0.0.0/8` and `::1`. Chromium turns the names into loopback addresses itself, before it looks at what it remembers, the hosts file or DNS, so none of those can lead them elsewhere. Not `0.0.0.0`, an address on your network, or a name that's only mapped to this computer, such as `myapp.test`: that one can lead somewhere else tomorrow, and its certificate must be one your system trusts, unless your app is in a virtual machine ([below](#apps-in-a-virtual-machine)).
- **What's given up.** A certificate shows that the computer that answers is the one you meant. Here that's your own, where any program can answer at a free port, over https as over http. So the preview treats an app over https like one over http: it isn't told that the certificate isn't trusted, and the page can do what a page over trusted https can, such as start a service worker. The error isn't looked at: a certificate for another name, or one that has run out, is taken too.
- **Which pages.** Everything the preview loads from there, a canvas's live frames included: pages, scripts, frames, web sockets and service workers. That includes what other sites' scripts in your app ask of these addresses. The tabs that show a remote preview do the same, as an agent outside Gui can hand over `https://localhost:5173` too, and only after you agreed to open it; what's at the other end of a tunnel you made there is up to you. Not the views agents open websites in, the pictures made of canvases, or anything Gui itself asks for over the network.
- **Everything else stays Chromium's to judge.** A certificate your system trusts, and any certificate of any other host, get Chromium's own answer, unchanged. Gui is asked once for each certificate and host, not for each request.
- **Behind a proxy.** A proxy on another computer would look up `localhost` there. Chromium leaves these addresses out of every proxy unless your settings say not to (`<-loopback>` on Windows). When they do, Gui takes no such certificate. It asks about the address without its port, so it can't see a rule for a single port. And Chromium remembers an answer until Gui is closed: if you set up such a proxy while Gui runs, a certificate it already took for `localhost` is still taken when that very one comes through the proxy. Another one isn't.
- **Two reads of Gui's own.** To find the app, Gui looks at what answers on its ports, with no cookies and without checking the certificate; it reads the status and headers, and at most the first 200 characters to tell a page from an API's greeting. Scripts and source maps, which name your source files, are read through the preview's own session, by the rules above.

## In-place text edits and rulers

The preview uses a small preload of its own (`src/preload/preview.ts`) for editing text in place and keeping rulers synced with page scroll. It runs in an isolated world and exposes nothing to the page: no `contextBridge` API and no globals, so page scripts cannot call it or read what it sends.

It sends only four messages to the main process:

1. The text of an element double-clicked in design mode, and whether it holds more than text (an icon, a link), when an edit is never written directly; or that there's nothing to edit. Main sends the coordinates first; a page's own double-clicks never start an edit.
2. How that edit ended (the new text, or nothing).
3. How far the page is scrolled, so ruler guides stay aligned with content.
4. `⇧R` pressed outside any text input, to show or hide rulers (only on real `isTrusted` key presses, not script-dispatched events).

Main accepts these messages only from the top frame of a view owned by a tab as its preview, and validates every argument (finite numbers, and text up to 4,000 characters).

An edit starts only from main after a double-click in design mode's overlay (Gui's own view over the page, which page scripts cannot reach). It runs only in an open project or canvas frame on a local address, at the point main asked about, one edit at a time, and its end message must carry the ID main issued.

Main locates the element itself through the Chrome DevTools Protocol. Everything else (old text, new text, and which file rendered the element from the debug data of React, Vue, Svelte, or Preact, or Astro source attributes) comes from the page, so main trusts none of it:

- Every direct rewrite is its own turn in chat, checkpointed before and after like an agent's turn, so **Undo** restores the file.
- Gui rewrites a file directly only when swapping plain text for plain text: the file must be JSX, Vue, Svelte, Astro, or HTML; the old text must be all that single element holds between its opening and closing tags (never inside `<script>` or `<style>`, nor in a tag that says how its content is read or what replaces it, such as `v-html`, `v-pre`, `set:html` or `is:raw`), and that element has to be the one that was clicked; and neither text may contain characters that are not literal in markup (`<`, `>`, braces, backslashes, character references, percent escapes, a comment's end, control characters, or a quote that could close a surrounding string or attribute).
- For a page of a plain HTML project, Gui's own static server says which file it sent and when that was last saved. Gui rewrites it only if it's an HTML file really inside the project (after links are followed, and never one with a second name), not saved since, and at most 2 MB, and only between the tags of the element that Chromium's own parser, given the file, puts where the page has the clicked one. The page's scripts can't reach the notes this goes by. The page learns the path and the time of its own file from it, nothing else.
- What Svelte or Preact drew, and what Astro's toolbar took off the page and Gui noted, names a file and a place too. Gui opens that file only if it's really inside the project (after links are followed), not in `node_modules` for Svelte and Preact, and at most 2 MB. The place counts only while the element and those near it are still written there.
- String literals, attribute values, matching code, and other files in the project are left untouched.
- A line in the file counts only when Gui could check it (`approximate: false`); what only the name of a Next.js hot update says is never written to.
- For what a Next.js server component drew, the page names a built file. Gui asks the app's own server, and no other, which source that was, waits a second at most, and reads the answer off the main process. It never opens a map or file the answer or the page points to, except to compare: a JSX or TypeScript file really inside the project (after links are followed), not in `node_modules`, at most 2 MB. The place counts only if that file is still word for word what was built and has the element's tag there, with the id, classes and text React drew. Of an edited text, only what stands between the tags of that very element may be rewritten. Websites and remote tabs get none of this.
- Any edit that does not meet those rules goes to the agent with Gui's fixed message (`"Change this text."`). The old and new text travel in a fenced `<text_edit_…>` block, one line each, marked as untrusted like selected-element context, and stay separate from any queued message text even if you edit it.

## Windows your app opens

Your app can open a window of its own beside the preview (`src/main/pop-ups.ts`), because two everyday things don't work without one: a sign-in in a pop-up, which has to answer the page that opened it, and a file the app made itself (a PDF, a report), which would otherwise take the app's place.

**When one opens.** All of these must be true. Anything else goes on as a link does: to the preview at your app's own address, to your browser elsewhere right after your click or key, or nowhere.

- The page in the preview is your own app: not a website you browsed to, a remote preview, a canvas or one of its frames, or a website an agent opened. A frame of another site inside your app (a provider's own sign-in button) may ask for one too, as it may open your browser.
- It's a web address your app asks for as a pop-up (`window.open` with a size, and not `noopener`), an empty page your app fills itself (`window.open('')`), or a `blob:` file of your app's own address. An ordinary link to a web address, `target="_blank"` or not, and `window.open` with only an address, never get one.
- You clicked or pressed a key in the preview in the last five seconds. Each click counts once, for a window or a browser tab, and at most three in ten seconds. A click or key of an agent's doesn't count, nor does yours from before it.
- Fewer than three of the project's windows are open.

**What a page in one can do.** What it could do in the preview, or less:

- It has none of Gui's code: no preload at all, no Node.js, sandboxed, in its own isolated context. Gui's messages aren't accepted from it.
- It shares the preview's session, so it has the app's cookies and the same rules: the same permissions refused, downloads as in the preview, and names such as `myapp.test` looked up before each request ([below](#apps-at-a-name-of-their-own)). When you say a name is your app, or take that back, the windows that showed it close.
- It opens no further windows or browser tabs, and goes only to web addresses, an empty page, and `blob:` files; never to a file on your disk or another app (`mailto:`, `zoommtg:`).
- Your app and the page can reach each other as in any browser (`window.opener`, `postMessage`), within the browser's own rules for different sites.

**What you see.** The title bar shows the address of the page that's really there, set by Gui: `accounts.google.com`, or with `http://` in front when it isn't encrypted. The page's own title is never shown, as it could name any site. A name too long for the bar loses its front, not its end, which says who it belongs to. A page can't choose the window's title bar, its place, or a size too small for the address, can't resize or move it later, and can't fill the screen. Look at the address before you type a password: what's below the title bar is drawn by the page, a second address bar included. Some Linux window managers draw no title bar, and there the address isn't shown.

**When it closes.** With its project, tab, or Gui window, and when Gui quits, whatever the page wants. Reloading your app leaves it open, as browsers do. It's hidden while another tab is in front.

## Starting a project

Nothing of a project runs until you agree on its card, which lists under **What runs** the scripts its own package.json files have the package manager run: the `dev` script and those before and after it (`predev`, `postdev`), and for an install the install scripts of the root, the app, and every other package of the workspace (those with the same script share a line, and past a few lines the card says how many are left). Gui keeps what you agreed to and asks again when any of it changes, whoever changed it.

- A message sent to the agent before you agreed waits, and starts nothing. It goes out when you agree on the card, unless you did something else in the chat since, stopped it, or more than ten minutes passed; never by itself after Gui was closed.
- When Gui can't look through a whole workspace (a package outside the project's folder, a file it can't read, tens of thousands of folders), the card says that more install scripts may run. It says so too when what you opened, or the folder your app is in, belongs to a workspace from further up: a package manager then installs that one, with its scripts.
- The card doesn't list what the packages you depend on run as they install, what a package manager's own project settings run (`.pnpmfile.cjs`, Yarn plugins), or the other scripts and tasks a listed script starts.
- A start command you set in Gui is yours: Gui doesn't ask about it again.
- A project whose folder you rename or move keeps Ask, but its card is shown again: what you agreed to doesn't go along, nor does an app address you said is yours. A start command you set goes along only where the card is shown before it runs.

## Canvases

A canvas from someone else can have links in it. When its `frames` or `assets` folder is a link that leads out of the canvas, Gui adds, changes, and deletes nothing there and says so, and a page that is such a link is neither copied nor exported. A canvas folder that is itself behind a link works as usual.

## Terminals

Terminals run your own login shell at the project root and start only when you open one. Nothing defined by the project runs on its own, though your shell's startup files run as they do in Terminal (so hooks like `direnv` react to the folder as usual). Only the window's own UI can send keystrokes to a terminal.

## Stopping an app Gui didn't start

When your app already runs outside Gui, **Stop it and start here** can end it (`src/main/running-app.ts`). Nothing is stopped without that click, which only the window's own chrome can send.

- The address comes from what the start command printed, so main trusts none of it: it must be a loopback address, and main looks up which processes listen on that port itself. A process id in the output is ignored.
- Every one of those processes must belong to the project's folder: it works in that folder (macOS, Linux), or was started from a path inside it (Windows). When one can't be told, the button isn't there. A project that is your home folder, or above it, never counts.
- Main checks again right before it asks the processes to stop, and again before it ends one that didn't within 5 seconds. Windows has no way to ask, so there it ends them at once.

## Apps at a name of their own

Laravel Herd, Valet, DDEV, Lando, and your own hosts entries give a project an address such as `https://myapp.test`, served on this computer by a proxy Gui didn't start, or in a [virtual machine](#apps-in-a-virtual-machine) on it. Gui treats it as your app only once you say so, on a card of its own that takes the page's place (`src/main/own-names.ts`, `name-answers.ts`, `project-names.ts`, `name-guard.ts`).

- **Only you can say yes.** The answer is taken from the window's own chrome alone, never the chat panel or a page, and only for the question on screen and the name it shows. A question can come up, or give way to the next, just as you click somewhere, so an answer counts only once the card has been there for half a second. The card keeps that time and so does Gui's main process, so a click made too early doesn't count however late Gui gets to it; the time starts again when the window comes to the front. A question that's up stays until you answer it, unless you type another address or the project's own changes. An agent, a printed address, `gui --url`, or a start command can lead to the question, never answer it, and Auto doesn't either. The one other way to a yes is typing the address yourself, on the card behind **Enter address** ([below](#an-app-you-start-yourself)). The answers are in Gui's data folder (`own-names.json`), next to the list of trusted projects, so a project can't bring any.
- **One name, one project.** A yes counts for exactly that host name, not for a subdomain or an ending like `.test`, and only in the project it was given in, by its real path; a linked worktree asks for itself. It covers http and https on any port: a name leads to a computer, not to a port, every other port here is local already as `localhost`, and these tools switch between the two (`valet secure`, Vite at `https://myapp.test:5173`). It means nothing in a remote preview, a canvas, or the views agents open websites in.
- **Only while it leads to this computer.** Gui asks only if every address the name has is loopback (`127.0.0.0/8` or `::1`), or every one is a virtual machine's on this computer; the card says which, and your yes is only to that. Before each request the preview makes to a name you approved, it is looked up anew, past Chromium's own memory of it (what Gui finds is good for a second), and refused if any address is something else. The browser then forgets what it found itself, so it looks the name up anew too. It may still use a connection it has, though, and so end up where the name led before. That's why the address each answer really came from is checked too, before the page sees any of it. After one from another computer nothing goes to the name for five seconds, and the browser forgets where it led and doesn't use the connections it had again. An answer that doesn't say where it came from is refused, and the browser's cache is left out for these names, as with a hard reload.
- **Nothing from before your yes runs as your app.** Until then anyone could have answered for the name. So your yes ends the process of the page in that project's preview, whatever page it is, and of every page and frame at the name in other tabs; those open again. It empties the preview's cache, removes all its service workers, and clears the scripts stored for the name (`CacheStorage`, at its usual http and https addresses and at the one you were asked about). No connection from before your yes is used again. Data that isn't code stays, so you stay signed in: cookies, `localStorage` and `IndexedDB`. If the name led somewhere else before, your app can find values that a stranger put there.
- **Pages that bring their address along.** A server can hand out another site's page in a signed exchange (`application/signed-exchange`), and the browser then shows that site's address without asking it for anything. The preview refuses these as long as any name is approved.
- **What that leaves.** If a name moves, what a page sends within a second of the last look-up, and before the first answer from there, still goes out, with the name's cookies; the answers are thrown away. A web socket says nothing about where it connected, so it has only the look-up. WebTransport passes by Gui altogether, so nothing checks where that goes. Neither does anything check what a server's early hints have the browser fetch ahead, but it's never used: it lands in the cache that these names leave out. The check of the answer uses a value Electron passes on but doesn't document (`ip`); if it goes missing, the names stop working, and a window test fails. Leaving old connections behind concerns every page in the preview, as they share them: what's under way goes on, hot reload too, but over HTTP/2 a page that's loading at that very moment can miss scripts that were waiting their turn, until it's reloaded. It happens at a yes, and at most once in five seconds for each name.
- **Behind a proxy.** If your network settings send the name through a proxy, Gui can't tell where it leads, so it refuses and says so. Each kind of address (http, https and web sockets) is looked up as itself, as each can have its own proxy.
- **Certificates.** The page is loaded with the certificates your system trusts, and Gui never waves one through for a name on this computer itself. If the tool's own authority isn't trusted, you get a message instead of the page. Before that, Gui itself looks whether anything answers at the address, with no cookies. Node.js may not know that authority, so this look doesn't check the certificate; it reads only the status and headers, and shows nothing of them. Scripts and source maps, which name your source files, are read through the preview's own checked connection.
- **No port to check.** The proxy isn't your project's process, so Gui can't tell by the port whose app it is. Your yes to the exact name takes the place of that check, which also keeps two projects behind the same proxy apart.
- **Taking it back.** **Settings → Projects → App addresses** lists every answer. Taking one back closes the page and asks again; so does setting the address again after a no. Removing trust in a project forgets its answers.
- **On a phone.** The iPhone simulator finds the address itself, past all of the above. Gui looks the name up, as above, each time before it opens your app there, and doesn't open one that leads elsewhere. What the page does from then on isn't checked: if the name moves while it's open, its next requests go where it leads.

## An app you start yourself

**Enter address**, next to Start on a project's first card, asks where your app is running. **Connect** there is your answer to two questions Gui would ask next: may your agent work in this folder, and is this address your own app (`connectApp` in `src/main/tab.ts`).

- **Only you can press it.** Like the two cards it stands for, it's taken from the window's own chrome alone, never the chat panel or a page. An agent that wants another address asks in a dialog of its own, and that answers neither question.
- **You typed the address.** The field starts empty, and Connect does nothing until something is in it. Nothing from the project is filled in; for Laravel the grey example is the folder's name.
- **The card says what you agree to.** It always says that your agent can see and use the app, as the question about an address does. For a folder you haven't agreed to yet, it also says what a project's own settings can do. If that isn't on the card, Connect doesn't trust the folder, and Gui asks as usual.
- **Refused means nothing happened.** The address is checked first, by the rules on this page. If it leads anywhere Gui doesn't allow, the card says why, and nothing is trusted, saved or started.
- **No more than the two cards.** Your agent may work in the folder; none of the project's scripts is agreed to, so Gui still shows them if you have it start the app one day. The address counts as your app by its exact name, in this project, and only for what it leads to at that moment: this computer itself, or a virtual machine on it.

## Apps in a virtual machine

An app can run in a virtual machine or container on this computer: Parallels, VMware, VirtualBox, UTM, Multipass, Lima, OrbStack, Docker on Linux, WSL. Its address is then another one than `localhost`, by name (`https://myapp.test`) or by number (`http://192.168.64.3:3000`). Gui asks about it and holds you to the answer as for any name above, with these rules on top (`src/main/vm-network.ts`).

- **Only on a network inside this computer.** These tools make a network of their own that no other computer is on. An address counts when all three hold: it's in a range they use (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, OrbStack's `198.19.192.0/18`, `fc00::/7`), it's on a network of this computer that such a tool made (by the name the system gives it, such as `bridge100` on macOS), and the system says it would go there through that network right now. Never a public address, a link-local one, or Tailscale's `100.64.0.0/10`.
- **Not this computer's own address there.** This computer has an address on such a network too, `192.168.64.1` say. What answers at it runs on this computer itself, as at `127.0.0.1`, so neither that nor any other address this computer has counts as a machine's, for a look-up or for an answer. A machine could otherwise lead its own name there, and the page would read what listens here. Gui refuses such an address and says to use `localhost`.
- **Not other computers near you.** A machine that shares your real network ("bridged") and any other computer on it are refused. Nothing tells `192.168.1.20` at home from `192.168.1.20` in a café, so a yes given in one place would count in the other. With the machine off, its address leads out to the real network, and a café's router can claim it as well; the third check is there for both.
- **What your yes is good for.** The exact name or number, in a virtual machine on this computer. The machine may get a new address there without Gui asking again. If a name you approved on this computer itself later leads to a machine, or the other way round, Gui refuses it until you take the answer back and give another: a machine could otherwise lead a name of its own to `127.0.0.1`, and read what listens there.
- **Certificates.** A tool in the machine usually makes its own, which your system doesn't trust. When Chromium doesn't trust the one it gets, Gui asks the machine itself, over that same network, which certificate it has for this name, and takes only the very same one. Whoever else sends it can't use it without its key. Gui keeps none, so a new one from the machine works too. Chromium remembers an answer for up to half an hour, or until Gui is closed. One it accepted stays accepted that long, also after you take your answer back. One it refused before your yes makes the page fail, and Gui then asks the machine the same question again; until Gui is opened again, that page can't start a service worker. This goes for the preview only, and only for an address you said is your app in a virtual machine.
- **What the page can reach.** Nothing it couldn't as a website. Your yes lets you and your agent work on that page; other addresses in the machine's network, or on yours, stay outside websites.
- **What that leaves.** Whatever runs on that same virtual network can answer in your app's place, as any program here can at a free port of `localhost`: another machine or container of yours. So can a device that joins this Mac's own Internet Sharing, as macOS makes that network just like a virtual machine's. The network is known by its name, so one from a tool Gui doesn't know is refused.
- **macOS asks too.** To macOS a virtual machine is on your local network, so it asks once whether Gui may find devices there. If you said no, Gui tells you where to allow it. Gui makes sure that an address is on a machine's network before it brings that question up. The same question can come from what Gui runs for you, as macOS puts that down to Gui: your dev server, your agent, or a command in the terminal that connects to a device on your network. Your answer goes for all of them.

## Agent preview tools and websites

Agents access Gui's preview tools over a loopback MCP server that requires a token generated for each project opening and rejects unrecognized `Host` headers.

- Page tools act on your app at its local address (or at an address you said is your app), or on a public website the agent opens (`preview_open_website`, or `canvas_screenshot_url` in a canvas), which asks first in **Ask** mode.
- Agents whose own settings control what they ask (Amp, fx, Kiro, OpenCode, and Pi) are offered neither of those two, because Gui cannot force them to ask first.
- Public websites load in a view with no preload, inside a separate signed-out in-memory session that is wiped when closed. Only public addresses are allowed, with no permissions, downloads, or form posts.
- Everything returned from a page or dev server (element data, console output, logs) is fenced and marked as untrusted, the same as selected-element context.
- Claude's preview tools are pre-allowed by exact name, except the two website-opening tools (which carry a Claude `ask` rule so **Ask** mode leaves them to you). Nothing is auto-approved by matching a tool's title.
- Codex decides by the marks each tool carries. In Gui's own chats it is told, for the six tools that act on the page (`preview_click`, `preview_hover`, `preview_type`, `preview_press`, `preview_scroll`, `preview_motion`; `PAGE_ACTIONS` in `src/main/mcp-server.ts`), that they stay in the preview, so its reviewer (Auto) and you (Ask) aren't asked about each one, as with Claude. In return those six work on your app at its local address only. On a website, on a phone, or for a click or key into another site's frame inside your app, they do nothing and name a second tool (`preview_click_ask_first` and so on), which carries the marks and so is asked about each time. The same goes in your app for a button, link or form that looks like it deletes, pays, buys, sends, publishes, invites or signs out (by its words in nine languages, its icon's name, or the form's address), and for anything in a dialog that asks to confirm something. Not covered: hovering and scrolling over such a frame, and a frame hidden in a closed shadow root. That check is a guess, not a wall: a button called "Continue" or "Submit", in another language, or an icon with no name isn't caught, and in an app connected to live data it does what it does with nobody asked first, as with Claude. Opening a website, deleting canvas frames, and changing canvas sections still ask. Other agents, and Codex outside Gui, get the tools marked as able to destroy and to reach outside.
- Chat history is stored owner-only (`0600`), without URL query strings. So is the message typed and not sent, beside it; it's removed as soon as it's sent or the box is emptied, and clearing chat history removes it for projects that aren't open.

## Outside agents (MCP and Tailscale)

External agent access (**Settings → Connect → Other agents**) is off by default. When turned on, Gui runs a separate loopback MCP server on `127.0.0.1:29417` behind a rotatable owner-only (`0600`) bearer token and rejects unrecognized `Host` headers.

- Turning on **Allow over Tailscale** proxies that loopback server over HTTPS to your tailnet through Tailscale Serve, with optional same-account trust. Turning on **Trust my Tailscale account** also lets any app or user on your computer use Gui without a token. Running `gui mcp` prints setup URLs and commands without printing tokens.
- The external server exposes an explicit allow-list of preview, remote-tab, canvas, and selection tools. It omits shell-command, dev-server-control, website-opening, and chat tools.
- Opening a project folder Gui has not opened before asks you in Gui first. A canvas opens without asking, but no agent of Gui's starts in one Gui did not create until you agree in a dialog, which outside agents cannot answer.

## Phone previews and Expo Go

The iPhone simulator's screen and touch helper runs in an isolated utility process that communicates over a parent port rather than opening a network port.

The Android emulator driver streams H.264 over `adb exec-out`, tunnels loopback dev servers with `adb reverse`, single-quotes `adb shell` arguments, types with Android's own `input`, and sends touches over the emulator's authenticated local console (`127.0.0.1`) using the user's `~/.emulator_console_auth_token`. A dev server that listens on `::1` only is reached through a relay on a free `127.0.0.1` port while the preview is open. The emulator runs with `-read-only`: nothing done in it is kept in the user's virtual phone.

Expo Go downloads come only from a strict HTTPS allow-list of Expo's release hosts, with no user or project data sent, and are verified for size and format (archive entries and bundle ID on iOS, ZIP header on Android) before installing.

## The browser sandbox on Linux

The preview's pages run in Chromium's sandbox, with one exception: on Ubuntu 24.04 and later, AppArmor keeps an AppImage from setting it up, so the AppImage starts with `--no-sandbox`. The `.deb` installs an AppArmor profile and keeps the sandbox, so the site offers it first on Ubuntu.

## Permissions: Auto and Ask

Each project keeps its own permission setting, switched with the Auto/Ask button in the chat or `⇧⌘A`. Commands are not sandboxed in either mode.

- **Auto** (default) answers every permission request from the agent with a one-time approval, never "always allow", so Gui makes no lasting grants in the agent's own settings. This covers commands, network fetches, file reads and edits anywhere, sensitive files, opening websites, and anything the agent flags. It still leaves to you the agent's own questions, Claude Code's plan approvals (`switch_mode`), requests with no one-time approval option, and Gui's own prompts before changing how your app starts (`set_start_command`) or running changed start scripts. Allowing Claude's plan has Claude go on in its own Auto, whose safety check looks at each action, where the account has one. Where that check can't run, Claude's chats in the project ask before each command, and say why, until Auto is picked again or Gui quits.
- **Ask** approves edits to ordinary source files inside the project and asks you in chat about everything else: commands, files outside the project, sensitive files (build, tool, and deploy configs, dotfiles, dependency manifests and lockfiles, scripts, Dockerfiles, git hooks, and the instructions agents go by, such as `AGENTS.md`, `CLAUDE.md`, and `SKILL.md`), opening websites, and anything the agent flags. A chat that starts in Ask has Claude ask while it plans, too; one switched to Ask later keeps Claude's own safety check deciding then.
