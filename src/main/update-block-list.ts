import { rm } from 'node:fs/promises'
import { join } from 'node:path'

/** What electron-updater finds its folder with; not in its types. */
interface Updater {
  getOrCreateDownloadHelper?(): Promise<{ cacheDir: string }>
}

/**
 * Windows only: deletes the list of blocks electron-updater keeps for the installer it has, so
 * the next partial download fetches the list of the version that's running.
 *
 * It takes from `installer.exe`, which the installer puts there as it installs a version, the
 * blocks a new version still has. But it replaces the list after each download, installed or
 * not. With a newer release out before Gui restarts, the list no longer fits the installer: the
 * update put together from the two isn't the new version, and all of it is downloaded again.
 *
 * On a Mac both are replaced after a download, and an AppImage has its list inside.
 */
export async function forgetBlockList(updater: object) {
  try {
    const helper = await (updater as Updater).getOrCreateDownloadHelper?.()
    if (helper) await rm(join(helper.cacheDir, 'current.blockmap'), { force: true })
  } catch (error) {
    // It stays then, and at worst the whole installer is downloaded.
    console.error('[gui] could not delete the update’s block list:', error)
  }
}
