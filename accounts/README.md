# Gui accounts

Gui asks for an account before it opens a project, but people can continue without one; only connecting GitHub needs it. They sign in on WorkOS AuthKit's hosted page, which offers Google, GitHub or email; which of these appear, and the page's look, are set in the WorkOS dashboard. The worker turns the WorkOS user into a Gui account, so a verified email that matches an existing account joins it (that's how GitHub users from before keep their accounts). GitHub can also be connected to an account for cloning; that's Gui's own GitHub App, separate from signing in with GitHub. The service stores the name, the email, and a product-update choice that starts on for new accounts with an email, as the terms say.

## Sign-in flow

1. Gui listens on a loopback port and calls `POST /auth/start` with it. The worker returns a secret attempt token (kept in Gui) and a public ID.
2. Gui opens `/signin/workos?a=ID` in the browser, which redirects to AuthKit with a single-use state.
3. AuthKit returns to `/callback/workos`. The worker exchanges the code for the WorkOS user, ends the WorkOS session (Gui manages its own session, so signing in again prompts again), finds or creates the Gui account, and redirects to `http://127.0.0.1:PORT/callback?code=…`.
4. Gui exchanges that one-time code and its attempt token for a session at `POST /auth/token`.

Opening someone else's sign-in link cannot sign in their Gui: the browser redirects back to localhost on the opener's machine, and only the originating Gui holds the attempt token.

Connecting GitHub in Settings follows the same flow using the active session via `/signin/github` and `/callback/github`. It attaches GitHub to the signed-in account without creating a new session, so browser GitHub auth cannot initiate sign-in. Signing in with a code typed on GitHub is gone: no released version used it. Sessions made that way before still work.

## Setup

Sign-in stays disabled (with an explanatory page) until WorkOS is configured. Replace `SERVICE` below with the account worker's origin.

- **WorkOS:** add `https://SERVICE/callback/workos` as a redirect URI in production, set `WORKOS_CLIENT_ID` (var) and `WORKOS_API_KEY` (secret), and enable sign-in methods under Authentication. WorkOS's built-in Google and GitHub credentials work in staging only; production needs your own OAuth apps with WorkOS's redirect URI. Magic Auth (email codes) needs no extra setup.
- **GitHub cloning app:** add `https://SERVICE/callback/github` as a callback URL on the `Gui Projects` GitHub App, then set `GITHUB_APP_ID` (var) and `GITHUB_APP_PRIVATE_KEY` (secret, raw `.pem` contents). This lets Gui issue 1-hour single-repository installation tokens instead of broad user tokens. Without these, GitHub cloning in Gui is unavailable.

### Database migrations

Apply D1 migrations in order before deploying:

- `0002_gui_accounts.sql`: migrates GitHub users into Gui accounts while preserving sessions and existing product-update choices.
- `0003_workos.sql`: switches sign-in to WorkOS, keeps device-flow GitHub identities, and clears in-progress sign-ins.
- `0004_pending_connection.sql`: stores encrypted pending GitHub connections until the initiating Gui exchanges its one-time code (apply before deploying the worker that uses it).

The `login_attempts` table from `0001_accounts.sql` is no longer used.

A worker cron sweeps expired sign-ins every 10 minutes.

## Local development

1. Install root dependencies, then run `bun install` in `accounts/`.
2. Register a development GitHub App with `http://127.0.0.1:8787/callback/github` as a callback URL, device flow off, expiring user access tokens enabled, and read-only permissions for:
   - Account email addresses
   - Repository contents (Gui only clones)
   - Repository metadata
3. Put the client ID, app slug, and `GITHUB_APP_ID` in local Wrangler config or `.dev.vars`. Add `GITHUB_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY` (64 hex chars from 32 cryptographically random bytes), and `GITHUB_APP_PRIVATE_KEY` to `.dev.vars`. Keep `.dev.vars` out of git, and do not rotate `TOKEN_ENCRYPTION_KEY` without migrating encrypted records.
4. Start the local worker from `accounts/`:

```sh
bun run migrate:local
bun run dev
```

5. Start Gui from the repo root:

```sh
GUI_ACCOUNTS_URL=http://127.0.0.1:8787 bun run dev
```

Unpackaged builds started with `GUI_ACCOUNT_REQUIRED=0` skip sign-in (used by e2e tests other than `e2e/account.spec.ts`). Users authorize in the browser and install the app on chosen repositories; organization approval or SSO can delay listing until refreshed. Gui lists only repositories accessible to both the user and the app.

## Production deployment

- The `Gui Projects` GitHub App (`brijr`), `gui-accounts` D1 database (WIP Cloudflare account), and public identifiers in `wrangler.jsonc` are already provisioned.
- The worker is deployed at `https://accounts.usegui.com` (and `https://gui-accounts.brijr.workers.dev` for older builds). Migrations `0001` and `0002_gui_accounts.sql` were applied on 2026-10-08 with an off-repo backup. Live WorkOS sign-in, browser GitHub callback URL, and live private cloning still need end-to-end verification before activating for all users.
- Desktop builds default to `https://accounts.usegui.com` and embed the origin at build time (`GUI_ACCOUNTS_URL=https://YOUR-ACCOUNT-SERVICE bun run build`); packaged apps ignore runtime overrides. Builds without an embedded origin skip sign-in, disable GitHub OAuth cloning, and keep URL cloning.
- Keep remote migrations and production deploys authorized separately from local code changes. Automated tests use provider/keychain stand-ins and do not verify live GitHub credentials, macOS Keychain, or production behavior.

## Contact data and security

- **Contact export:** there is no public export endpoint. Authorized operators can query opted-in recipients directly: `SELECT name, email, preference_changed_at FROM accounts WHERE updates = 1 AND email IS NOT NULL`. Never export provider tokens or Gui sessions.
- **Profile and sessions:** new accounts start with updates off until opted in via **Settings → Account** (preserved across sign-ins). First saved name and email are kept unless missing. Sessions last 180 days (extended on active use). Signing out ends that device's session; disconnecting GitHub removes GitHub tokens; `DELETE /account` deletes the account, identities, GitHub connection, and all sessions (GitHub authorization must be revoked on GitHub separately).
- **Credential handling:** provider tokens and pending GitHub connections are AES-GCM encrypted in D1; Gui session and attempt tokens are hashed. Only the Electron main process sees clone credentials, passing them to git via a temporary askpass script with credential helpers disabled, no token in arguments or script body, git stderr stripped from errors, and the script deleted right after. Failed clones delete only the new destination folder.

## Checks

From the repository root:

```sh
bun test accounts/worker.test.ts
bun node_modules/typescript/bin/tsc --noEmit -p accounts/tsconfig.json
bun run typecheck
bun run build
bunx playwright test e2e/github.spec.ts
```
