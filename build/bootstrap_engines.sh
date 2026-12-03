#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

TAG_PINETS=$(node -p "require('./package.json').config.pinetsTag")
COMMIT_PINETS=$(node -p "require('./package.json').config.pinetsCommit")
TAG_VELA_PINETS=$(node -p "require('./package.json').config.velaPinetsTag")
COMMIT_VELA_PINETS=$(node -p "require('./package.json').config.velaPinetsCommit")

clone_if_missing() {
  local dir="$1" url="$2" tag="$3" commit="$4"
  if [ ! -d "$dir/.git" ]; then
    if [ -e "$dir" ]; then
      echo "ERROR: $dir exists but is not a git checkout" >&2
      exit 1
    fi
    git clone --depth 1 --branch "$tag" "$url" "$dir"
    git -C "$dir" checkout -q "$commit"
  fi
  local actual
  actual=$(git -C "$dir" rev-parse HEAD)
  if [ "$actual" != "$commit" ]; then
    echo "ERROR: $dir is at $actual, expected $commit" >&2
    echo "Resolve the fork state manually before rebuilding." >&2
    exit 1
  fi
  echo "$dir @ $actual"
}

clone_if_missing ../engine/pinets https://github.com/LuxAlgo/PineTS.git "$TAG_PINETS" "$COMMIT_PINETS"
clone_if_missing ../engine/vela-pinets https://github.com/LuxAlgo/Vela-pinets.git "$TAG_VELA_PINETS" "$COMMIT_VELA_PINETS"
