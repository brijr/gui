import { FILE_LINK } from './file-links'

/**
 * How a sent message names its Nth image: the composer writes each image piece this way,
 * numbered in the order the message names them, and main labels the images to match.
 */
export const imageRef = (n: number) => `[Image ${n}]`

/**
 * What a message sent without words asks for, by how many images and recordings it has: Gui's
 * own words, which the transcript and history show. Empty when it has neither.
 */
export function wordlessPrompt(images: number, recordings: number) {
  if (images > 0) return `Use the attached ${images === 1 ? 'image' : 'images'} as a reference.`
  if (recordings > 0) return 'Inspect the attached preview recording, especially its animations.'
  return ''
}

/**
 * The message without its labels for images 1 to `images` and selections 1 to `picks`, when
 * those attachments aren't carried along (for instance restoring a stopped prompt's text).
 */
export function withoutMessageRefs(text: string, counts: { images?: number; picks?: number }) {
  const images = counts.images ?? 0
  const picks = counts.picks ?? 0
  if (images < 1 && picks < 1) return text.trim()
  return text
    .replace(
      new RegExp(`${FILE_LINK}|([ \\t]*)\\[(Image|Selection) (\\d+)\\]([ \\t]*)`, 'g'),
      (ref, _name, path, before: string, kind: string, digits, after: string, at: number) => {
        // A file's path stays whole, whatever it's called.
        if (path) return ref
        const limit = kind === 'Image' ? images : picks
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

const REFS = new RegExp(`${FILE_LINK}|\\[(Image|Selection) (\\d+)\\]`, 'g')

/** A label in a sent message: the Nth image or pick. */
export interface MessageRef {
  kind: 'image' | 'pick'
  n: number
}

/** A file or folder linked in a sent message (file-links.ts). */
export interface FileRef {
  kind: 'file'
  path: string
}

/** A sent message as text, labels and files, to show each as what it names. */
export function messageRefParts(text: string): (string | MessageRef | FileRef)[] {
  const parts: (string | MessageRef | FileRef)[] = []
  let cursor = 0
  for (const match of text.matchAll(REFS)) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index))
    const [, , path, label, digits] = match
    if (path) parts.push({ kind: 'file', path })
    else parts.push({ kind: label === 'Image' ? 'image' : 'pick', n: Number(digits) })
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}
