import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'
import { execFile, readLimit } from './process'
import { wslFolder } from './wsl'

/**
 * Folders on a mapped network drive (Y:). Gui knows a project by its real path, there the
 * share's own address (\\server\share\app). cmd.exe can't work in such a folder: it quietly
 * takes C:\Windows instead, and npm runs every script through it. So what runs a project's
 * commands starts under the drive's letter, as it would from the user's own terminal.
 *
 * Only a letter the user mapped is used, never one of Gui's own (`pushd` takes a free one, and
 * keeps it when the app is stopped): a share without a letter stays as it is.
 */

const SHARE = /^\\\\[^\\?.][^\\]*\\[^\\]+/
/** Windows answers from its own list, without asking the servers: some 50 ms. */
const LIST_MS = 3000
/** The share is where the project is, so it answers, unless it was lost just now. */
const CHECK_MS = 3000
/** `net` writes in the console's old alphabet: from the first of these on, a name can't be read. */
const UNREADABLE = /[^ -~]/

/** Letters found so far, each with the folder it stands for: what the app calls its files. */
const found = new Map<string, string>()

/**
 * The letters `net use` lists that could lead to `folder`, the nearest first: each with what it
 * may stand for. The rest of a line is in the user's language, and may follow after one space.
 */
export function lettersFor(folder: string, list: string): { letter: string; share: string }[] {
  const wanted = folder.toLowerCase()
  const letters: { letter: string; share: string }[] = []
  for (const line of list.split(/\r?\n/)) {
    const [, letter, rest] = /(?:^|\s)([A-Z]:)\s+(\\\\.*)$/i.exec(line) ?? []
    if (!letter || !rest) continue
    const row = rest.toLowerCase()
    for (let end = folder.length; end > 0; end = folder.lastIndexOf('\\', end - 1)) {
      const share = folder.slice(0, end)
      if (!SHARE.test(share)) break
      const readable = share.search(UNREADABLE)
      if (!row.startsWith(wanted.slice(0, readable < 0 ? end : readable))) continue
      if (readable < 0 && !/^(?:\s|$)/.test(row.slice(end))) continue
      letters.push({ letter: letter.toUpperCase(), share })
    }
  }
  return letters.sort((a, b) => b.share.length - a.share.length)
}

const under = (letter: string, share: string, path: string) =>
  `${letter}\\${path.slice(share.length).replace(/^\\+/, '')}`

/** `folder` under its mapped drive's letter; as it is when it's on none, or that isn't certain. */
export async function onMappedDrive(folder: string): Promise<string> {
  if (!IS_WINDOWS || !SHARE.test(folder) || wslFolder(folder)) return folder
  const net = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'net.exe')
  const list = await new Promise<string>((resolve) => {
    execFile(net, ['use'], { ...readLimit(LIST_MS), windowsHide: true }, (error, stdout) =>
      resolve(error ? '' : stdout),
    )
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(resolve, CHECK_MS, folder)
  })
  return Promise.race([firstThatLeadsTo(folder, list), late]).finally(() => clearTimeout(timer))
}

/** The command must never run in another folder than the project's, so each is looked at. */
async function firstThatLeadsTo(folder: string, list: string) {
  const real = await realpath(folder).catch(() => folder)
  for (const { letter, share } of lettersFor(folder, list)) {
    const path = under(letter, share, folder)
    const leads = await realpath(path).catch(() => null)
    if (leads?.toLowerCase() !== real.toLowerCase()) continue
    found.set(share, letter)
    return path
  }
  return folder
}

/** What an app that was started under a letter calls `folder`: null when none was. */
export function mappedName(folder: string): string | null {
  for (const [share, letter] of found) {
    const rest = folder.slice(share.length)
    if (folder.toLowerCase().startsWith(share.toLowerCase()) && /^(?:\\|$)/.test(rest))
      return under(letter, share, folder)
  }
  return null
}
