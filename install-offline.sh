#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VERSION="0.0.5"
TARGET=${1:-"$HOME/.local/share/opencode/stayAlive-v$VERSION"}

mkdir -p "$TARGET"
for item in src docs test README.md CHANGELOG.md LICENSE package.json opencode.jsonc install-offline.sh; do
  if [ -e "$ROOT/$item" ]; then
    rm -rf "$TARGET/$item"
    cp -R "$ROOT/$item" "$TARGET/$item"
  fi
done

# Keep executable bit if the extraction tool dropped it.
if [ -f "$TARGET/install-offline.sh" ]; then
  chmod +x "$TARGET/install-offline.sh"
fi

printf '%s\n' \
  "stayAlive v$VERSION installed offline to:" \
  "  $TARGET" \
  "" \
  "Add this plugin entry to your opencode.jsonc (use an absolute path):" \
  "{" \
  "  \"\$schema\": \"https://opencode.ai/config.json\"," \
  "  \"plugins\": [" \
  "    {" \
  "      \"package\": \"$TARGET\"," \
  "      \"options\": {}" \
  "    }" \
  "  ]" \
  "}" \
  "" \
  "No npm install or network access is required at runtime; OpenCode/Bun loads src/index.ts directly."
