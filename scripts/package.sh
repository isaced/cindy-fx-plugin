#!/usr/bin/env bash
# Package fx-<version>.cindy (a zip) into release/, version taken from ghost.json.
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="$(python3 -c "import json; print(json.load(open('ghost.json'))['version'])")"
OUT="release/fx-${VERSION}.cindy"
mkdir -p release

python3 - "$OUT" <<'PY'
import sys, zipfile

files = [
    'ghost.json',
    'main.js',
    'fx-acp.cjs',
    'fx-acp-lib.cjs',
    'settings.html',
    'settings.js',
    'node/worker.cjs',
    'node/worker-lib.cjs',
    'README.md',
    'README.zh-CN.md',
    'LICENSE',
    'icon.png',
    'locales/en.json',
    'locales/zh-CN.json',
    'locales/ja.json',
    'locales/ko.json',
]
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name in files:
        z.write(name)
PY

echo "wrote $OUT"
