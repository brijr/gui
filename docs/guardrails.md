# Guardrails

Checks for mistakes Gui has already shipped once. A fix brings the check that goes red with the old bug put back. Use the first of these that can see it:

1. **A type.** `execFile` won't compile without a `timeout` (`src/main/process.ts`), page and view points are different types (`src/shared/coords.ts`).
2. **A rule.** Biome's first (`biome.json`), then `scripts/check-architecture.ts` for who may import what, then `scripts/guardrails.ts`.
3. **A unit test** in `tests/`. Code that needs Electron or the page runs too: with a stand-in (`tests/electron-stand-in.ts`), or after the part that decides moves to a file of its own, as `src/main/openings.ts` did.
4. **A window test** in `e2e/`, for what only the real app shows. Add a line to a test that is already there before adding a file: each launch costs seconds.

## Adding a rule

A rule in `scripts/guardrails.ts` names the commits it comes from and says what to write instead. It has code it must report (`bad`) and code it must leave (`good`), and `tests/guardrails.test.ts` runs both, so a rule can't quietly stop working. Look for the shape of the mistake, not the name of the file it was in.

`used-outside-tests` is the one that sees every file at once: something exported that nothing but tests uses fails. A tested fix that is no longer called would otherwise stay green.

Where a rule is wrong about a line, say why above it:

```ts
// guard-ok whole-writes: a new file in a folder nobody reads until it’s renamed
```

One without a reason fails, and so does one nothing needs any more.

## What runs when

| | |
| --- | --- |
| `bun run check` | Types, Biome, architecture, guardrails, unit tests, the accounts worker |
| A pull request | The same on macOS, Linux and Windows, the window tests, the site, a release dry run, and the Windows installer if its files changed |
| Every night | All of that on `main`, and `scripts/check-security.ts`: known holes in what Gui ships |

Pushes to `main` carry `[skip ci]`, so the nightly run is what checks them.

The window tests run on Macs in four parts, since they were written for one. The few that are about Linux run there. `scripts/ci-mac-screen.sh` gives those Macs a screen with room for Gui's window. A test that can't run on GitHub is skipped with its reason in the test.
