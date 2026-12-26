# GitHub projects and accounts

Gui works without a Gui account, but connecting GitHub needs one, made on WorkOS AuthKit with Google, GitHub or email (see [the account service](../accounts/README.md)). GitHub is also a connection on that account, used only to pick a repository to clone. Local projects, and cloning by address, need neither.

The project owner has created the GitHub App and D1 database. Worker code, database binding, rate limiter, public GitHub identifiers, and encrypted server secrets are deployed at `https://accounts.usegui.com` (and `https://gui-accounts.brijr.workers.dev` for earlier builds). Gui defaults to `accounts.usegui.com`. Live device authorization, attempt storage, cancellation, sign-in from the installed Gui app, and connected repository listing have been verified; live private cloning remains unverified.

## User journey

1. Sign in to Gui from the start screen, or choose **Continue without signing in** there and sign in later from **Settings → Account**. Only connecting GitHub (steps 2 to 4) needs the account.
2. To browse GitHub repositories, click **Connect GitHub** in the start screen's **Clone…** form or in **Settings → Connect → GitHub**, then authorize Gui in your browser. Cancelling or denying leaves local projects working.
3. Gui displays the connected GitHub name and handle. Product-update email preferences live in **Settings → Account**.
4. Click **Choose on GitHub** to install the GitHub App on selected repositories. The **Clone…** list refreshes when Gui regains focus.
5. Clone any connected repository from **Clone…**, or clone any repository by URL using your local git credentials.
6. After cloning, Gui does one thing with a project's git: when the branch's remote has new commits, a button in the toolbar brings them in (see [Using Gui](using-gui.md#dev-server-logs-and-terminal)). It signs in with your own git credentials, not with the GitHub connection. Gui never commits, pushes, switches branches, or opens pull requests for projects: ask your agent or use the terminal drawer.
7. Disconnecting GitHub removes GitHub tokens while keeping you signed in to Gui. **Settings → Account → Sign out** ends the device session. Full account deletion is exposed via the authenticated service endpoint.

## Component ownership

- **`accounts/` Cloudflare Worker:** owns sign-in (WorkOS AuthKit and legacy device flow), identities, sessions, token refresh, contact preferences, and per-clone repository credentials. D1 stores encrypted provider tokens and pending device codes alongside hashed Gui session and attempt tokens. Server secrets stay in Cloudflare.
- **Electron main process:** stores the device session in secure storage, validates canonical repository names, requests a fresh credential per clone, and passes git credentials via a temporary askpass script. Failed clones delete only the newly created destination folder, never an existing folder or remote repository.
- **Renderer and previews:** the renderer receives display state and triggers project actions. Untrusted previews cannot invoke account IPC.

## Permissions and contact data

- Repository access is the intersection of the user's access and the GitHub App installation's access, rechecked against the connected repository ID when issuing credentials.
- The GitHub App requests read-only permissions only: **Repository contents**, **Repository metadata**, and **Account email addresses**.
- GitHub name, handle, and verified primary email refresh whenever GitHub is connected or used to sign in.
- Product-update emails start off for new accounts until opted in via **Settings → Account** (**Email me about new Gui features**), surviving repeat sign-ins. Email campaigns require a separate provider and authorization. Authorized Cloudflare operators can query opted-in contact fields directly; there is no public export endpoint.

## Setup and verification status

See [accounts/README.md](../accounts/README.md) for secrets, deployment, desktop build flags, and checks. Automated tests use GitHub, keychain, and git stand-ins where noted and do not prove live private cloning, token refresh, or production behavior. Organization creation, account merging, and email delivery are out of scope.
