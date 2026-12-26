import type { AppUpdater } from 'electron-updater'
import { updateChannel } from './deb-updates'

/**
 * Gives a copy for Windows on ARM updates for ARM. electron-updater has one feed for all of
 * Windows, <channel>.yml, and every installed copy for x64 reads it, so that one stays for x64
 * only. ARM's is <channel>-arm64.yml (release-windows-arm.yml, scripts/publish-windows.sh).
 */
export function followArmFeed(updater: AppUpdater, version: string) {
  updater.channel = `${updateChannel(version)}-arm64`
  // Setting a channel turns this on, and an older version in the feed would then be installed.
  updater.allowDowngrade = false
  // An x64 installer works on ARM too, and would make this the slow Gui for good.
  const supported = updater.isUpdateSupported
  updater.isUpdateSupported = async (info) =>
    info.files.every((file) => file.url.endsWith('-arm64-setup.exe')) && (await supported(info))
}
