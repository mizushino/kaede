#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if ! [[ $# -eq 0 || ( $# -eq 1 && $1 == --asr-only ) ||
        ( $# -eq 2 && $1 == --model && ( $2 == pdd2 || $2 == pdd4 ) ) ]]; then
  echo "Usage: npm run voice:setup [-- --asr-only | -- --model pdd2 | -- --model pdd4]" >&2
  exit 1
fi
if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))'; then
  echo "音声セットアップには Python 3.10 以上と venv が必要です。python3 --version で確認してください。" >&2
  exit 1
fi
# Exercise the same policy as the workers before downloading any model files.
if ! /usr/bin/python3 -I -S scripts/restrict-writes.py '{"roots":[],"read":[]}' /usr/bin/true; then
  echo "音声処理の隔離を開始できません。Linux で Landlock ABI 3 以上が有効か確認してください。" >&2
  exit 1
fi
umask 077
python3 -m venv .voice/venv
.voice/venv/bin/python -m pip install --disable-pip-version-check --no-cache-dir -r voice/requirements.txt

install_voice_ffmpeg() {
  .voice/venv/bin/python -m pip install --no-deps --disable-pip-version-check --no-cache-dir \
    --only-binary=:all: imageio-ffmpeg==0.6.0 || return 1
  # Only link the wheel's own executable, ignoring IMAGEIO_FFMPEG_EXE and system paths.
  local bins=(.voice/venv/lib/python*/site-packages/imageio_ffmpeg/binaries/ffmpeg-linux-*)
  [[ ${#bins[@]} == 1 && -f ${bins[0]} && -x ${bins[0]} && $(realpath "${bins[0]}") == "$PWD/${bins[0]}" ]] &&
    [[ ! -e .voice/venv/bin/ffmpeg ]] && ln -srfT "${bins[0]}" .voice/venv/bin/ffmpeg
}

if [[ ${1:-} != --asr-only ]]; then
  mkdir -p .voice/references
  if ! command -v ffmpeg >/dev/null && [[ ! -x .voice/venv/bin/ffmpeg ]] && ! install_voice_ffmpeg; then
    echo "警告　FFmpeg を準備できませんでした。WAV 以外の参照音声を使うには ffmpeg をインストールしてください。" >&2
  fi
fi

# Share per-host download preferences across both stages, keeping their
# working directory and shell variables out of the final check.
(
  root=$PWD
  source "$root/voice/setup-asr.sh"
  if [[ ${1:-} != --asr-only ]]; then
    source "$root/voice/setup-irodori.sh" "${2:-pdd2}"
  fi
)
npm run voice:check -- "$@"
