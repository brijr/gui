#!/bin/bash
# Makes a GitHub Mac runner the kind of Mac Gui's window tests are written for: a screen with room
# for Gui's own window size (theirs is 1024 × 768), nothing of it behind the Dock, and motion on.
# Only for CI: it changes the settings of the Mac it runs on.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "Only for GitHub's runners" >&2; exit 1; }

defaults write com.apple.universalaccess reduceMotion -bool false
defaults write -g AppleShowScrollBars -string WhenScrolling
defaults write com.apple.dock autohide -bool true
killall Dock

# For the whole session: `CGDisplaySetDisplayMode` alone ends with the program that called it.
screen=$(mktemp -d)/screen.swift
cat > "$screen" <<'SWIFT'
import CoreGraphics
let id = CGMainDisplayID()
let modes = (CGDisplayCopyAllDisplayModes(id, nil) as? [CGDisplayMode]) ?? []
let area = { (mode: CGDisplayMode) in mode.width * mode.height }
let roomy = modes.filter { $0.width >= 1440 && $0.height >= 1000 }.min { area($0) < area($1) }
guard let mode = roomy else { fatalError("No display mode with room for Gui's window") }
var config: CGDisplayConfigRef?
CGBeginDisplayConfiguration(&config)
CGConfigureDisplayWithDisplayMode(config, id, mode, nil)
let result = CGCompleteDisplayConfiguration(config, .forSession)
guard result == .success else { fatalError("The display kept its mode: \(result.rawValue)") }
SWIFT
swift "$screen"
# Asked from a program of its own: it shows whether the change outlived the one that made it.
osascript -l JavaScript -e 'ObjC.import("AppKit"); const { width, height } = $.NSScreen.mainScreen.frame.size; if (width < 1440) throw new Error(`The screen is ${width} × ${height}`); `The screen is ${width} × ${height}`'
