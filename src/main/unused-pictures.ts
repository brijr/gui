/** Pictures made, in bytes of pixels, before those no longer used are freed */
export const PICTURE_BYTES = 128 * 1024 * 1024

/** Enough small objects to fill the space V8 makes new ones in, a few at a time */
const ROUNDS = 8
const OBJECTS = 50_000

/**
 * Has V8 look for new objects that are no longer used, as it does whenever it has made this many.
 * Pictures are among them and free their pixels then, but to V8 each is only a few bytes, and
 * Gui's main process makes little else: hundreds of them waited, gigabytes of pixels. It takes a
 * few milliseconds, with room for other work in between.
 */
export async function freeUnusedPictures() {
  let recent: unknown[] = []
  for (let round = 0; round < ROUNDS; round++) {
    for (let i = 0; i < OBJECTS; i++) {
      recent.push({ i, of: [round] })
      if (recent.length > 1000) recent = []
    }
    await new Promise<void>((done) => setImmediate(done))
  }
}
