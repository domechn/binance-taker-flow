#!/usr/bin/env bash
# Packages the extension into dist/binance-taker-flow-<version>.zip (for the Chrome Web Store or sharing).
set -euo pipefail
cd "$(dirname "$0")"
timeout 120 node --test test/*.test.js
version=$(node -p "require('./manifest.json').version")
out="dist/binance-taker-flow-$version.zip"
mkdir -p dist && rm -f "$out"
files=(manifest.json src icons README.md LICENSE)
if command -v zip >/dev/null; then zip -qr "$out" "${files[@]}"; else python3 -m zipfile -c "$out" "${files[@]}"; fi
echo "built $out"
