# Variations

Select an element (`⌘D`) and ask for options, such as `"show me 15 ways to make this better"`. Your agent writes each version as real code in your project behind a small switch controlled by Gui, and a row appears right above the message box (`‹ ›`, **3 of 15 · Tighter hierarchy**, **Use this**, `×`). Because every version renders inside your running app, your real CSS, design system, hover states, and interactions apply.

Key files: `src/main/variations.ts` (set state), `VariationsRow` in `src/renderer/src/chat/composer.tsx` and `src/renderer/src/chat/variations-keys.ts` (UI and keyboard handling), and `preview_variations` in `src/main/mcp-preview-tools.ts`.

## Row placement and focus

The row sits above the message box alongside queued messages and app errors, so it never covers the page:

- **Floating chat:** the open panel keeps its size and shrinks the transcript slightly to fit the row; when collapsed to the composer, the panel grows by one row. Clicking in the page does not fold the chat to its bubble while a set is open (unless entering design mode), and opening a set expands a collapsed bubble.
- **Docked or popped-out chat:** the row sits directly above the message box.
- **Hidden (`⌘B`) or Focus mode (`⌘\`):** the set waits in the row; `←` and `→` remain the page's keys until chat is visible again.

Clicking the version label or `‹ ›` gives the row focus so `←` and `→` flip versions and `Esc` closes the row. **Use this**, `×`, and `Esc` return focus to the message box. Long version names truncate with a full tooltip.

When a set first opens and after each flip (`‹ ›`, arrow keys, or the agent's `show`), Gui waits briefly for render and smoothly scrolls the element into view (centered, or top-aligned if taller than the viewport, skipped if already fully visible or filling the viewport). Scrolling respects `prefers-reduced-motion` and never steals focus.

## The switch contract

Gui controls the active version and the agent's switch reads it. For a set `<set>`:

- **Storage:** Gui sets `localStorage['gui:variation:<set>'] = '<variant id>'` in the preview page. Missing or unknown values fall back to `original`, so the app renders unchanged outside Gui.
- **Event:** Gui dispatches `new CustomEvent('gui:variation', { detail: { set, variant } })` on `window` to trigger a re-render.
- **Root element:** whichever version renders must put `data-gui-variation="<set>"` and `data-gui-variant="<variant id>"` on its root element. Gui uses the first to scroll it into view and checks the second to confirm the switch succeeded.
- **IDs:** lowercase letters, digits, and hyphens, up to 40 characters. `original` is always included first so `‹ ›` compare against your starting code.

Gui updates storage and dispatches the event in the page's main world via CDP (`Runtime.evaluate`) after validating IDs. Storage keeps your chosen version across hot reloads and full reloads.

In React, the switch is one hook:

```tsx
const key = 'gui:variation:hero'
const subscribe = (changed: () => void) => {
  addEventListener('gui:variation', changed)
  return () => removeEventListener('gui:variation', changed)
}
const variant = useSyncExternalStore(subscribe, () => localStorage.getItem(key) ?? 'original', () => 'original')
```

## The `preview_variations` tool

Called once the versions are written and building:

| Field | Type | Description |
| --- | --- | --- |
| `set` | `string` | Set ID, such as `hero` |
| `variants` | `{ id, name }[]` (1 to 15) | New versions in order, excluding `original`. `name` is short (up to 40 chars, e.g. `"Tighter hierarchy"`) |
| `show` | `string` (optional) | Version to display; defaults to the first |

Gui switches the page to `show`, waits up to 3 seconds for `[data-gui-variation="<set>"]` to report that variant, and only then shows the row in chat and scrolls the element into view. The tool returns after scrolling finishes so a follow-up `preview_screenshot` sees the settled page. If nothing matches or another variant renders, the tool reports why so the agent can fix it. The tool description encourages keeping variants in as few files as possible for easy cleanup.

A set belongs to the project opening and the message that first created it. Re-calling with the same `set` ID in a later turn keeps the original turn; once closed, showing it again attaches to the newer turn.

## Keeping, closing, and undoing

- **Use this:** sends a normal chat message asking the agent to keep the visible version and remove the other variants and switch (with before/after previews and Undo). The row closes while the page keeps showing the chosen version.
- **`×` or `Esc` (with row focus):** closes the row without changing code or storage; the page stays on the current version and the agent can re-open the set later.
- **Undo** on the message that created the set reverts the code, closes the row, and clears stored choice. **Redo** restores the code, not the row.

Starting a new chat, closing the project, or opening another project also clears the row.

## Failure and edge cases

- **Broken variant breaks the build:** dev server errors appear above the composer and in `preview_console`; `preview_variations` times out so the agent fixes the build and retries, and Undo still reverts everything.
- **Missing attributes or broken switch:** the row never appears and the tool tells the agent what failed; the user sees the page as-is with Undo available.
- **Element disappears** (route change or empty render): the row stays up, and flips skip scrolling.
- **Switching tabs:** each set belongs to its tab, moving with it while background turns continue.

## Planned improvements

- Side-by-side grid view to compare all versions at once.
- Persisting active sets across app restarts (today the code and Undo persist, while the row resets on restart).
