/**
 * Renders frames in turn, each saved (what `render` gives) while the next one renders. One is
 * saved at a time and at most one more waits, as a rendered frame can take hundreds of
 * megabytes. When one fails, those before it are still saved whole.
 */
export async function renderAndSave<T>(
  frames: readonly T[],
  render: (frame: T, index: number) => Promise<() => Promise<void>>,
): Promise<void> {
  let saving = Promise.resolve()
  try {
    for (const [index, frame] of frames.entries()) {
      const save = await render(frame, index)
      await saving
      saving = save()
      saving.catch(() => undefined) // Thrown below, once the next frame is rendered.
    }
  } finally {
    await saving
  }
}
