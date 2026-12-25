#!/bin/sh
# Builds Gui's native helpers into native/.build/. Packaged as Contents/Resources/bin/ by
# electron-builder (extraResources) and signed with the app.
#   gui-transcribe: on-device speech transcription for narrated recordings (src/main/transcribe.ts)
set -e
cd "$(dirname "$0")/.."
out=native/.build
src=native/transcribe/main.swift
script=scripts/build-native.sh
bin=$out/gui-transcribe
if [ "$(uname)" != "Darwin" ] || ! command -v swiftc >/dev/null 2>&1; then
  echo "build-native: no swiftc here; narrated recordings won't be transcribed." >&2
  exit 0
fi
has_universal_arches() {
  arches=$(lipo -archs "$1" 2>/dev/null) || return 1
  case " $arches " in
    *" arm64 "*" x86_64 "*|*" x86_64 "*" arm64 "*) return 0 ;;
    *) return 1 ;;
  esac
}
mkdir -p "$out"
# Up to date: nothing to do (dev runs this on every start). Also rebuild if an older
# single-arch binary is on disk or this script changed.
if [ -x "$bin" ] && [ "$bin" -nt "$src" ] && [ "$bin" -nt "$script" ] && has_universal_arches "$bin"; then
  exit 0
fi
# Universal Mach-O (arm64 + x86_64) targeting macOS 13 (Gui's minimum); at runtime it reports
# that transcription needs macOS 26 on older macOS or unsupported hardware.
tmp=$(mktemp -d "$out/.gui-transcribe.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
swiftc -O -parse-as-library -target arm64-apple-macos13.0 "$src" -o "$tmp/arm64"
swiftc -O -parse-as-library -target x86_64-apple-macos13.0 "$src" -o "$tmp/x86_64"
lipo -create "$tmp/arm64" "$tmp/x86_64" -output "$tmp/gui-transcribe"
mv "$tmp/gui-transcribe" "$bin"
