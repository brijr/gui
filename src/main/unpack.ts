import { basename, dirname, relative } from 'node:path'
import { tarPath } from './os'
import { execFile, UNPACK_MS } from './process'

/**
 * Unpacks `archive`, of `what`, into the folder `to` beside it. tar starts in the folder both are
 * in and is given their names alone: Windows' puts a path in the system's code page, and can't
 * open one with letters that page lacks, as the user's own folder may have (`C:\Users\Łukasz`).
 */
export function unpack(archive: string, to: string, what: string, flags: [string, ...string[]]) {
  const cwd = dirname(archive)
  const [read, ...more] = flags
  const args = [read, basename(archive), '-C', relative(cwd, to), ...more]
  return new Promise<void>((resolve, reject) => {
    execFile(tarPath(), args, { cwd, timeout: UNPACK_MS }, (error) =>
      error ? reject(new Error(`Couldn’t unpack ${what}: ${error.message}`)) : resolve(),
    )
  })
}
