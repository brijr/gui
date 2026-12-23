// Updates an installed Gui on Windows the way quitting it with an update waiting does, and checks
// what build/installer.nsh promises: the installer shows its window, both shortcuts are there at
// the end although they were deleted meanwhile (Windows offers that when one is opened while
// Gui.exe is away), and Gui stays closed. .github/workflows/windows.yml and release-windows.yml
// run it on the Gui they just installed, with the same setup:
//
//   bun scripts/check-windows-update.ts release/Gui-<version>-x64-setup.exe <the installed Gui.exe>
//
// It never starts Gui.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

/** It takes half a minute on a CI runner, and up to four with Windows' virus scanner on. */
const LIMIT = 10 * 60_000

const [setup, app] = process.argv.slice(2)
if (!setup || !app) {
  console.error('usage: bun scripts/check-windows-update.ts <setup .exe> <installed Gui.exe>')
  process.exit(2)
}
const shortcuts = [
  join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Gui.lnk'),
  join(homedir(), 'Desktop', 'Gui.lnk'),
]

function fail(message: string): never {
  console.error(`check-windows-update: ${message}`)
  process.exit(1)
}

for (const file of [setup, app, ...shortcuts]) {
  if (!existsSync(file)) fail(`${file} isn't there before the update.`)
}

// As electron-updater starts it when Gui quits (BaseUpdater.js: addQuitHandler, spawnLog).
const started = Date.now()
const installer = spawn(resolve(setup), ['--updated', '/S'], { detached: true, stdio: 'ignore' })
const ended = new Promise<string>((done) => {
  // bun cuts Windows' code for a crash, 0xC0000005, down to 5.
  installer.on('exit', (code) => done(`exit code ${code}`))
  installer.on('error', (error) => done(error.message))
})
const limit = setTimeout(() => {
  fail(`the installer was still running after ${LIMIT / 60_000} minutes.`)
}, LIMIT)
/** When Gui.exe went away and came back */
let left = 0
let back = 0
const watch = setInterval(() => {
  if (!left && !existsSync(app)) left = Date.now()
  if (left && !back && existsSync(app)) back = Date.now()
}, 50)

// PowerShell can tell whether a process shows a window. This ends with the installer at the latest.
const look = `while ($p = Get-Process -Id ${installer.pid} -ErrorAction SilentlyContinue) {
  if ($p.MainWindowHandle -ne 0) { $p.MainWindowTitle; break }
  Start-Sleep -Milliseconds 100
}`
const title = (
  await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', look])
).stdout.trim()
const shown = Date.now()
if (title) for (const file of shortcuts) rmSync(file, { force: true })

const how = await ended
clearTimeout(limit)
clearInterval(watch)
const seconds = (from: number, to: number) => `${((to - from) / 1000).toFixed(1)} s`
console.log(
  `check-windows-update: it took ${seconds(started, Date.now())}; Gui.exe was away for ${left && back ? seconds(left, back) : 'an unknown time'}.`,
)
if (how !== 'exit code 0') fail(`the installer ended with ${how}, not exit code 0.`)
if (!title) fail("the installer didn't show its window.")
console.log(`check-windows-update: "${title}" was seen after ${seconds(started, shown)}.`)
for (const file of [app, ...shortcuts]) {
  if (!existsSync(file)) fail(`${file} isn't there after the update.`)
}
// An installer that starts Gui does so as it ends.
await sleep(5000)
const running = execFileSync('tasklist.exe', ['/FI', 'IMAGENAME eq Gui.exe'], { encoding: 'utf8' })
if (running.includes('Gui.exe')) fail('the update started Gui, which had just been quit.')
console.log('check-windows-update: updated, with both shortcuts, and Gui stayed closed.')
