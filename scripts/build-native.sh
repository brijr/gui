#!/bin/sh
# Builds Gui's native helpers into native/.build/. Packaged as Contents/Resources/bin/ by
# electron-builder (extraResources) and signed with the app.
#   gui-transcribe: on-device speech transcription for narrated recordings (src/main/transcribe.ts)
set -e
cd "$(dirname "$0")/.."
out=native/.build
src=native/transcribe/main.swift
bin=$out/gui-transcribe
if [ "$(uname)" != "Darwin" ] || ! command -v swiftc >/dev/null 2>&1; then
  echo "build-native: no swiftc here; narrated recordings won't be transcribed." >&2
  exit 0
fi
# The helper must match the Mac Gui was built for: x86_64 on Intel, arm64 on Apple silicon.
case "$(uname -m)" in
  x86_64) swift_target="x86_64-apple-macos13.0" ;;
  arm64) swift_target="arm64-apple-macos13.0" ;;
  *) echo "build-native: unsupported architecture; narrated recordings won't be transcribed." >&2; exit 0 ;;
esac
mkdir -p "$out"
# Up to date: nothing to do (dev runs this on every start).
if [ -x "$bin" ] && [ "$bin" -nt "$src" ]; then exit 0; fi
# The helper uses Apple's SpeechAnalyzer, which needs the macOS 26 SDK (Xcode 26+). Without it
# the compile fails, so check first: an older SDK means narration is simply unavailable, as when
# there's no swiftc at all. Packaging on a machine with Xcode 26 builds it (scripts/release.sh
# runs the same script there).
if ! printf 'import Speech\nlet _ = SpeechAnalyzer.self\n' | swiftc -typecheck -target "$swift_target" - >/dev/null 2>&1; then
  echo "build-native: the macOS 26 Speech API isn't in this SDK; narrated recordings won't be transcribed." >&2
  exit 0
fi
# Runs on macOS 13 (Gui's minimum) and reports there that it needs macOS 26.
swiftc -O -parse-as-library -target "$swift_target" "$src" -o "$bin"
