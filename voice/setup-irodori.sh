#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source voice/download.sh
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

# Each model includes both 48 kHz decoders. Keep the other model for bots sharing this host.
case "${1:-pdd2}" in
  pdd2)
    steps=2
    revision=e74afc94f947742e59ffbbcd85f5ce6c851b72a5
    sha=de80a83609274d9808ea59ddcafdf5ec6208b5e7c73aa273493a7b4250f59976 ;;
  pdd4)
    steps=4
    revision=555e378bc9b97d75ea17888bfc2c03dcd256d479
    sha=33b87bec3b9bcc7d777b7ecdaebd2b987584883098e119949f9aaf40cb3ad25d ;;
  *) echo "Usage: bash voice/setup-irodori.sh [pdd2|pdd4]" >&2; exit 1 ;;
esac
model=https://huggingface.co/sakasegawa/Irodori-TTS-v5-Small-PDD-${steps}step-GGUF/resolve/$revision
file=Irodori-TTS-1.3B-PDD-${steps}step-v5-Q8_0.gguf
download "$model/$file" "$file" "$sha"

# The optional Vulkan CLI uses the same GGUF as the CPU worker.
setup_vulkan() {
  local version=0.20.3
  local zip=speech-$version-linux-x64-vulkan.zip
  mkdir -p vulkan || return 1
  download "https://github.com/nyosegawa/speech.cpp/releases/download/v$version/$zip" \
    "$zip" 92a9fc634d4c8f45828c72e543c120dea6a6f520e882c7c68c8a7a719da95ba1 || return 1
  download "https://raw.githubusercontent.com/nyosegawa/speech.cpp/v$version/LICENSE" \
    vulkan/LICENSE 688f8aca0abe167966d277ed00bd594a5a51b028a4fbc1516ff9de7ef05c521a || return 1
  python3 -I -S - "$zip" <<'PY'
import os
import sys
import tempfile
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive, tempfile.TemporaryDirectory(dir="vulkan") as stage:
    binary = archive.extract("speech", stage)
    os.chmod(binary, 0o700)
    os.replace(binary, "vulkan/speech")
PY
}

if [[ $arch == x64 ]] && ! setup_vulkan; then
  echo "警告　speech.cpp の Vulkan 版を準備できませんでした。CPU 版は利用できます。" >&2
fi

if [[ $arch == arm64 && -r /proc/device-tree/compatible ]] && grep -aq 'nvidia,tegra234' /proc/device-tree/compatible; then
  if ! bash ../../voice/setup-jetson.sh; then
    echo "警告　Jetson Orin 用の CUDA 版を準備できませんでした。CPU 版は利用できます。" >&2
  fi
fi
