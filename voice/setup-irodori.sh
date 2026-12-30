#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/download.sh"
cd "$(dirname "$0")/.."
umask 077

case "$(uname -sm)" in
  "Linux x86_64")
    arch=x64
    sha=536ce2c9130ad984146b5cc87dc073e5e08a3a456c22694e6a162f185af539fd ;;
  "Linux aarch64")
    arch=arm64
    sha=384765a6e2239fef7cea77ccb06482d5eabf71c202d251df463befee52913160 ;;
  *)
    echo "irodori-cpu requires Linux x86_64 or aarch64 with glibc 2.34+" >&2
    exit 1 ;;
esac

mkdir -p .voice/irodori
cd .voice/irodori
version=0.2.1
archive=irodori-cpu-$version-linux-$arch
download "https://github.com/nyosegawa/irodori-cpu/releases/download/v$version/$archive.tar.gz" \
  "$archive.tar.gz" "$sha"
tar -xzf "$archive.tar.gz" --strip-components=1 "$archive/irodori-cpu" "$archive/LICENSE"

# PDD4 keeps voice captions and includes the 48 kHz decoder in the same GGUF.
model=https://huggingface.co/sakasegawa/Irodori-TTS-v5-Small-PDD-4step-GGUF/resolve/555e378bc9b97d75ea17888bfc2c03dcd256d479
file=Irodori-TTS-1.3B-PDD-4step-v5-Q8_0.gguf
download "$model/$file" "$file" 33b87bec3b9bcc7d777b7ecdaebd2b987584883098e119949f9aaf40cb3ad25d
