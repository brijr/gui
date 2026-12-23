/**
 * A file or folder attached to a message: a Markdown link in its text,
 * `[@brief.pdf](</Users/me/brief.pdf>)`, so the path goes wherever the text goes (the queue,
 * the history, a follow-up) and any agent can read it. A folder's path ends with a separator.
 */
const LINK = /\[@([^[\]\n]*)\]\(<((?:[A-Za-z]:)?[\\/][^<>\r\n]*)>\)/

/** The link's pattern, for others to look for along with their own (image-refs.ts). */
export const FILE_LINK = LINK.source

export const isFolder = (path: string) => /[\\/]$/.test(path)

/** The path of a folder, as its link has it. */
export const folderPath = (path: string) =>
  isFolder(path) ? path : `${path}${path.startsWith('/') ? '/' : '\\'}`

export const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

/** The link for `path`; null when a link can't hold it (`<`, `>` or a line break in it). */
export function fileLink(path: string) {
  const label = fileName(path).replaceAll('[', '(').replaceAll(']', ')')
  const link = `[@${label}](<${path}>)`
  return link.match(LINK)?.[0] === link ? link : null
}

/** A message's text as its words and the files linked in it. */
export function fileLinkParts(text: string): (string | { path: string })[] {
  // Split on a pattern with two groups: words, label, path, words…
  return text
    .split(LINK)
    .flatMap((part, i) => (i % 3 === 1 || !part ? [] : [i % 3 === 2 ? { path: part } : part]))
}

/** The text to show where it's plain text: each file by its name. */
export const withFileNames = (text: string) =>
  fileLinkParts(text)
    .map((part) => (typeof part === 'string' ? part : fileName(part.path)))
    .join('')

/** The text to edit as plain text: each file as `[@name]`, as an image is `[Image 1]`. */
export const shortFileLinks = (text: string) => text.replace(new RegExp(LINK, 'g'), '[@$1]')

/** `edited` with the links of the `original` it was shortened from, each once. */
export function fullFileLinks(edited: string, original: string) {
  const links = [...original.matchAll(new RegExp(LINK, 'g'))]
  return edited.replace(/\[@([^[\]\n]*)\](?!\(<)/g, (short, label) => {
    const at = links.findIndex((link) => link[1] === label)
    return at === -1 ? short : links.splice(at, 1)[0][0]
  })
}
