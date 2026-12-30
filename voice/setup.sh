#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# -gt 1 || ( $# -eq 1 && $1 != --asr-only ) ]]; then
  echo "Usage: npm run voice:setup [-- --asr-only]" >&2
  exit 1
fi
umask 077
python3 -m venv .voice/venv
.voice/venv/bin/python -m pip install --disable-pip-version-check --no-cache-dir -r voice/requirements.txt
bash voice/setup-asr.sh
if [[ ${1:-} == --asr-only ]]; then
  npm run voice:check -- --asr-only
else
  bash voice/setup-irodori.sh
  npm run voice:check
fi
