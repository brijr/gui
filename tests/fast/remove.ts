import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * Removes a file or folder of the test's. Windows holds a folder a process worked in for a moment
 * after that has ended, and Bun's `rm` tries only once, whatever its `maxRetries`.
 */
export async function remove(path: string) {
  for (let i = 0; ; i++) {
    try {
      return await rm(path, { recursive: true, force: true })
    } catch (error) {
      const { code = '' } = error as NodeJS.ErrnoException
      if (i === 50 || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(code)) throw error
      await sleep(100)
    }
  }
}
