/**
 * How a sent message names its Nth image: the composer writes each image piece this way,
 * numbered in the order the message names them, and main labels the images to match.
 */
export const imageRef = (n: number) => `[Image ${n}]`

/**
 * How a sent message names its Nth attached file, folder, or audio path: the composer writes
 * each path piece this way, numbered in the order the message names them, and main expands
 * each label to the formatted local path for the agent while the transcript renders a chip.
 */
export const fileRef = (n: number) => `[File ${n}]`

/**
 * What a message sent without words asks for, by how many images, recordings, and files it
 * has: Gui's own words, which the transcript and history show. Empty when it has none.
 */
export function wordlessPrompt(images: number, recordings: number, files = 0) {
  if (images > 0 && files > 0) {
    const img = images === 1 ? 'image' : 'images'
    const file = files === 1 ? 'file' : 'files'
    return `Use the attached ${img} and ${file} as a reference.`
  }
  if (images > 0) return `Use the attached ${images === 1 ? 'image' : 'images'} as a reference.`
  if (recordings > 0) return 'Inspect the attached preview recording, especially its animations.'
  if (files > 0) return `Use the attached ${files === 1 ? 'file' : 'files'} as a reference.`
  return ''
}

/**
 * The message without its labels for images 1 to `images`, selections 1 to `picks`, and files
 * 1 to `files`, when those attachments aren't carried along (for instance restoring a stopped
 * prompt's text).
 */
export function withoutMessageRefs(
  text: string,
  counts: { images?: number; picks?: number; files?: number },
) {
  const images = counts.images ?? 0
  const picks = counts.picks ?? 0
  const files = counts.files ?? 0
  if (images < 1 && picks < 1 && files < 1) return text.trim()
  return text
    .replace(
      /([ \t]*)\[(Image|Selection|File) (\d+)\]([ \t]*)/g,
      (ref, before: string, kind: string, digits: string, after: string, at: number) => {
        const limit = kind === 'Image' ? images : kind === 'Selection' ? picks : files
        if (Number(digits) < 1 || Number(digits) > limit) return ref
        const startsLine = at === 0 || text[at - 1] === '\n'
        return before && after && !startsLine ? ' ' : ''
      },
    )
    .trim()
}

/**
 * The message without its labels for images 1 to `count`, for an agent that can't see them.
 * Only the space around a label goes with it: the rest of the message, indentation
 * included, stays as written.
 */
export function withoutImageRefs(text: string, count: number) {
  if (count < 1) return text
  return withoutMessageRefs(text, { images: count })
}

/**
 * How a sent message names its Nth pick (an element or area picked in the preview): the
 * composer writes each marker this way, numbered in the order the message names them, and
 * main lists the picks in that order under the same labels (`buildPrompt`).
 */
export const pickRef = (n: number) => `[Selection ${n}]`

const REFS = /\[(Image|Selection|File) (\d+)\]/g

/** A label in a sent message: the Nth image, pick, or attached file/folder/audio path. */
export interface MessageRef {
  kind: 'image' | 'pick' | 'file'
  n: number
}

/** A sent message as text and labels, to show each label as what it names. */
export function messageRefParts(text: string): (string | MessageRef)[] {
  const parts: (string | MessageRef)[] = []
  let cursor = 0
  for (const match of text.matchAll(REFS)) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index))
    const kind: MessageRef['kind'] =
      match[1] === 'Image' ? 'image' : match[1] === 'Selection' ? 'pick' : 'file'
    parts.push({ kind, n: Number(match[2]) })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}
