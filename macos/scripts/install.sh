#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."

case "${1:-}" in
  '') ./scripts/build.sh ;;
  --skip-build) ;;
  *) echo 'Usage: scripts/install.sh [--skip-build]' >&2; exit 2 ;;
esac

product="$PWD/.build/Build/Products/Debug/SiriLLM.app"
target="$HOME/Applications/SiriLLM.app"
backup_dir="$PWD/.local/install-backups/$(date +%Y%m%d-%H%M%S)"

[[ -d "$product" ]] || { echo "Build SiriLLM.app first." >&2; exit 1; }
codesign --verify --deep --strict "$product"

if [[ -e "$target" ]]; then
  identifier=$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$target/Contents/Info.plist")
  [[ "$identifier" == com.sirillm.macos ]] || {
    echo "Refusing to replace a different app at $target ($identifier)" >&2
    exit 1
  }
fi

mkdir -p "$backup_dir" "$HOME/Applications"
chmod 700 "$backup_dir"

if [[ -d "$target" ]]; then
  ditto -c -k --sequesterRsrc --keepParent "$target" "$backup_dir/SiriLLM.app.zip"
fi

while read -r pid executable; do
  if [[ "$executable" == "$target/Contents/MacOS/SiriLLM" ]]; then
    kill -TERM "$pid" 2>/dev/null || true
    for ((attempt=0; attempt<30; attempt++)); do
      if ! kill -0 "$pid" 2>/dev/null; then break; fi
      sleep 0.1
    done
    if kill -0 "$pid" 2>/dev/null; then
      echo "Existing SiriLLM.app is still quitting. Try installation again." >&2
      exit 1
    fi
  fi
done < <(ps -ax -o pid=,comm=)

if [[ -d "$target" ]]; then
  rm -rf "$target"
fi

ditto "$product" "$target"
codesign --verify --deep --strict "$target"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$target"
open -n "$target"
echo "Installed $target. Open Siri LLM from the menu bar to configure models and enable Spotlight discovery."
