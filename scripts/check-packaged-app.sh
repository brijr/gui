#!/bin/sh
# Checks that a packaged Gui has every module it loads from node_modules: a dependency that
# didn't reach the package, or a file that `files` in electron-builder.yml left out, stops here
# and not in an agent or the updater on someone's computer. It also checks that app.asar holds
# nothing from the repo beyond out/, node_modules/ and package.json, and on macOS checks that
# per-architecture native binaries match the packaged app's architecture. scripts/release.sh
# runs it on both built Mac apps before it uploads anything, and .github/workflows/release-linux.yml
# on each Linux build.
#
#   sh scripts/check-packaged-app.sh release/mac-arm64/Gui.app
#   sh scripts/check-packaged-app.sh release/mac/Gui.app
#   sh scripts/check-packaged-app.sh release/linux-unpacked      (linux-arm64-unpacked on arm64)
#
# Each module is imported with the system's node, never the app's own binary (except cross-arch
# native addons like node-pty on macOS x64 tested from an Apple Silicon Mac under Rosetta 2),
# from a copy of the package's node_modules in a temporary folder. Node looks for a module in
# every node_modules above the file that imports it; from release/ that reaches the repo's own,
# where everything is installed and nothing would ever be missing.
set -eu
app=${1:?usage: check-packaged-app.sh <Gui.app or linux-unpacked folder>}
app_abs=$(cd "$app" && pwd -P)
# A Mac app keeps its resources in Contents/Resources; a Linux build, in resources.
resources="$app_abs/Contents/Resources"
is_mac=1
if [ ! -d "$resources" ]; then
  resources="$app_abs/resources"
  is_mac=0
fi
packaged="$resources/app.asar.unpacked/node_modules"
[ -d "$packaged" ] || { echo "$packaged isn't there." >&2; exit 1; }

# A `files` list in electron-builder.yml can take the whole repo into app.asar by mistake (src/,
# e2e/, tests/, www/…), as a platform one of exclusions alone once did.
asar_cli="$(cd "$(dirname "$0")/.." && pwd)/node_modules/@electron/asar/bin/asar.js"
entries=$(node "$asar_cli" list "$resources/app.asar") || { echo "Couldn't list $resources/app.asar." >&2; exit 1; }
stray=$(printf '%s\n' "$entries" | grep -Ev '^/(out|node_modules)(/|$)|^/package\.json$' || true)
if [ -n "$stray" ]; then
  echo "app.asar has $(printf '%s\n' "$stray" | grep -c '') entries from outside out/, node_modules/ and package.json:" >&2
  printf '%s\n' "$stray" | head -10 | sed 's/^/  /' >&2
  exit 1
fi

# The .deb installs these files for every account on the computer, with the permissions they have
# here (scripts/after-pack.cjs).
if [ "$is_mac" = 0 ]; then
  open_files=$(find "$app_abs" ! -type l \( -perm -020 -o -perm -002 \))
  if [ -n "$open_files" ]; then
    echo "Other accounts could change $(printf '%s\n' "$open_files" | grep -c '') of the packaged app's files:" >&2
    printf '%s\n' "$open_files" | head -10 | sed 's/^/  /' >&2
    exit 1
  fi
fi

mac_slice=""
mac_app_bin=""
cross_arch_mac=0
if [ "$is_mac" = 1 ]; then
  mac_app_bin="$app_abs/Contents/MacOS/Gui"
  [ -x "$mac_app_bin" ] || { echo "$mac_app_bin isn't executable." >&2; exit 1; }
  mac_slice=$(lipo -archs "$mac_app_bin" 2>/dev/null || true)
  case "$mac_slice" in
    arm64)
      pty_dir=darwin-arm64
      other_pty_dir=darwin-x64
      ;;
    x86_64)
      pty_dir=darwin-x64
      other_pty_dir=darwin-arm64
      ;;
    *)
      echo "Unexpected macOS binary architecture for $mac_app_bin: $mac_slice" >&2
      exit 1
      ;;
  esac

  prebuilds="$packaged/node-pty/prebuilds"
  for f in pty.node spawn-helper; do
    target="$prebuilds/$pty_dir/$f"
    [ -f "$target" ] || { echo "Missing node-pty prebuild: $target" >&2; exit 1; }
    got=$(lipo -archs "$target" 2>/dev/null || true)
    case " $got " in
      *" $mac_slice "*) ;;
      *) echo "$target has arch '$got', expected $mac_slice." >&2; exit 1 ;;
    esac
  done
  [ -x "$prebuilds/$pty_dir/spawn-helper" ] || { echo "$prebuilds/$pty_dir/spawn-helper isn't executable." >&2; exit 1; }
  if [ -e "$prebuilds/$other_pty_dir" ] || [ -e "$prebuilds/win32-x64" ] || [ -e "$prebuilds/win32-arm64" ]; then
    echo "Unexpected node-pty prebuilds in $prebuilds for $mac_slice: $(ls "$prebuilds")" >&2
    exit 1
  fi

  transcriber="$resources/bin/gui-transcribe"
  [ -x "$transcriber" ] || { echo "$transcriber is missing or not executable." >&2; exit 1; }
  transcriber_arches=$(lipo -archs "$transcriber" 2>/dev/null || true)
  case " $transcriber_arches " in
    *" $mac_slice "*) ;;
    *) echo "$transcriber has arch '$transcriber_arches', missing $mac_slice." >&2; exit 1 ;;
  esac

  serve_sim="$packaged/@expo/serve-sim"
  if [ "$mac_slice" = arm64 ]; then
    [ -f "$serve_sim/dist/native/serve-sim-native.node" ] || { echo "arm64 app is missing @expo/serve-sim native addon." >&2; exit 1; }
  else
    [ ! -e "$serve_sim" ] || { echo "x64 app shouldn't bundle arm64-only @expo/serve-sim." >&2; exit 1; }
  fi

  node_slice=$(lipo -archs "$(command -v node)" 2>/dev/null || uname -m)
  case " $node_slice " in
    *" $mac_slice "*) ;;
    *) cross_arch_mac=1 ;;
  esac
fi

work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
cp -R "$packaged" "$work/node_modules"
cd "$work"
above=$work
while [ "$above" != / ]; do
  above=$(dirname "$above")
  [ ! -d "$above/node_modules" ] || { echo "$above/node_modules would hide a missing module. Set TMPDIR somewhere else." >&2; exit 1; }
done

# Imports one module the way Gui starts an adapter (src/main/agent.ts), with nobody on stdin.
# An adapter then exits or waits; one still running after a few seconds has loaded. Exit 70
# is ours: the import itself failed.
loads() {
  out=$(env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS -u NODE_PATH \
    perl -e 'alarm 6; exec @ARGV' node --input-type=module \
    -e 'import(process.argv[1]).catch((error) => { console.error(error); process.exit(70) })' \
    "$1" </dev/null 2>&1) && code=0 || code=$?
  [ "$code" != 70 ] && ! echo "$out" | grep -q "ERR_MODULE_NOT_FOUND\|Cannot find module\|Cannot find package"
}

loads_cross_arch_pty() {
  if [ ! -f /Library/Apple/usr/share/rosetta/rosetta ]; then
    echo "Note: skipping x86_64 node-pty dlopen check (Rosetta 2 isn't installed on this Mac); prebuild presence and Mach-O slice were verified." >&2
    return 0
  fi
  # First execution of a freshly built x86_64 Electron Framework under Rosetta 2 triggers an
  # AOT translation that can take ~15-30s before JS starts.
  out=$(env -u NODE_OPTIONS -u NODE_PATH ELECTRON_RUN_AS_NODE=1 \
    perl -e 'alarm 60; exec @ARGV' "$mac_app_bin" \
    -e 'const pty = require(require("node:path").resolve("./node_modules/node-pty")); if (typeof pty.spawn !== "function") process.exit(70)' \
    </dev/null 2>&1) && code=0 || code=$?
  [ "$code" = 0 ]
}

status=0
# The agent adapters (src/main/agents.ts), then what the main process imports itself (the
# packages out/main leaves as imports). electron-updater only needs Electron once it's used.
for module in \
  ./node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js \
  ./node_modules/@agentclientprotocol/codex-acp/dist/index.js \
  ./node_modules/pi-acp/dist/index.js \
  ./node_modules/amp-acp/dist/index.js \
  electron-updater node-pty zod @agentclientprotocol/sdk source-map-js \
  @modelcontextprotocol/sdk/server/mcp.js @modelcontextprotocol/sdk/server/streamableHttp.js; do
  if [ "$module" = node-pty ] && [ "$cross_arch_mac" = 1 ]; then
    if ! loads_cross_arch_pty; then
      echo "The packaged $mac_slice app can't load node-pty under Rosetta:" >&2
      echo "$out" | grep -v '^ *at ' | head -4 | sed 's/^/  /' >&2
      status=1
    fi
    continue
  fi
  if ! loads "$module"; then
    echo "The packaged app can't load ${module#./node_modules/}:" >&2
    echo "$out" | grep -v '^ *at ' | head -4 | sed 's/^/  /' >&2
    status=1
  fi
done
if [ "$status" = 0 ]; then
  echo "The packaged app loads its agent adapters and the main process's modules."
fi
exit "$status"
