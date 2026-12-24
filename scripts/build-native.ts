// Builds Gui's native helpers (scripts/build-native.sh) where they can be built: on a Mac.
// On Windows narration is transcribed by native/transcribe-win/gui_transcribe.py (a Python
// helper, set up once with native/transcribe-win/setup.ps1), so there's nothing to build.
// Elsewhere there's nothing to build, and no `sh` to ask on Windows.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

if (process.platform === 'win32') {
  console.error(
    'build-native: on Windows, narration is transcribed by native/transcribe-win/gui_transcribe.py (run native/transcribe-win/setup.ps1 once).',
  )
  process.exit(0)
}
if (process.platform !== 'darwin') {
  console.error("build-native: no swiftc here; narrated recordings won't be transcribed.")
  process.exit(0)
}
const script = join(import.meta.dirname, 'build-native.sh')
const { status } = spawnSync('sh', [script], { stdio: 'inherit' })
process.exit(status ?? 1)
