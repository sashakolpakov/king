#!/bin/bash
# Build a local test application from the installed Electron and sealed PHP/King
# runtime. No publishing, DMG creation, or download of packaging tools.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -s)" != Darwin ]]; then
  echo "Local Mac packaging requires macOS." >&2
  exit 1
fi
arch=$(node -p 'process.arch')
case "$arch" in
  arm64) folder=mac-arm64 ;;
  x64) folder=mac ;;
  *) echo "Unsupported Mac architecture: $arch" >&2; exit 1 ;;
esac
version=$(node -p "require('./package.json').version")
archive="KingRT-$version-mac-$arch.zip"
node node_modules/electron-builder/cli.js --config desktop/electron-builder.cjs \
  --config.electronDist=node_modules/electron/dist --config.directories.output=release \
  --mac dir "--$arch" --publish never

(
  cd release
  codesign --verify --deep --strict "$folder/KingRT.app"
  work=$(mktemp -d .package.XXXXXXXX)
  trap 'rm -rf "$work"' EXIT
  ditto -c -k --keepParent "$folder/KingRT.app" "$work/$archive"
  ditto -x -k "$work/$archive" "$work/unpacked"
  codesign --verify --deep --strict "$work/unpacked/KingRT.app"
  mv "$work/$archive" "$archive"
  shasum -a 256 "$archive" >SHA256SUMS.txt
)
KINGRT_AUDIT_DIR=release node desktop/verify-installers.cjs
