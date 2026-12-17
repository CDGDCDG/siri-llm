#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This build script must be run on macOS with Xcode 27." >&2
  exit 1
fi

for cmd in node xcodegen xcodebuild; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "Missing required tool: $cmd" >&2
    exit 1
  }
done

export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
mkdir -p .local/AppResources

if [[ ! -d ../node_modules ]]; then
  (cd .. && npm ci --no-audit --no-fund --registry=https://registry.npmmirror.com)
fi

if [[ ! -f .local/bridge.json ]]; then
  (
    umask 077
    printf '{"port":17840,"token":"%s"}\n' "$(openssl rand -hex 32)" > .local/bridge.json
  )
fi

cp .local/bridge.json Sources/Extension/bridge.json
cp .local/bridge.json .local/AppResources/bridge.json

node build-bridge.mjs
./scripts/build-discovery-override.sh
cp .local/DiscoveryOverride.dylib .local/AppResources/
cp scripts/discovery-control.sh .local/AppResources/

xcodegen generate
xcodebuild -project SiriLLMMac.xcodeproj -scheme SiriLLM -configuration Debug -derivedDataPath .build build
