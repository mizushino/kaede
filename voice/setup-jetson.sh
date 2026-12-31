#!/usr/bin/env bash
# speech.cpp v0.20.3 has no Linux ARM64 release. Build only the Orin (sm_87) CLI.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
if [[ $(uname -sm) != "Linux aarch64" ]] || ! grep -aq 'nvidia,tegra234' /proc/device-tree/compatible; then
  echo "このビルドは Jetson Orin 専用です。" >&2
  exit 1
fi
source voice/download.sh
mkdir -p .voice/irodori/cuda
cd .voice/irodori/cuda
if [[ -f speech && -x speech && ! -L speech && -f version && $(<version) == 0.20.3 ]]; then
  echo "Jetson Orin 用の CUDA 版を再利用します。"
  exit 0
fi
nvcc=$(command -v nvcc || echo /usr/local/cuda/bin/nvcc)
if [[ ! -x $nvcc ]] || ! command -v cmake >/dev/null || ! command -v c++ >/dev/null; then
  echo "Jetson Orin で GPU を使うには JetPack 対応の CUDA Toolkit（nvcc と cuBLAS 開発ファイル）、CMake、C++ コンパイラーが必要です。" >&2
  exit 1
fi
echo "Jetson Orin 用の speech.cpp をビルドします。初回は時間がかかります。"
cuda_root=$(dirname "$(dirname "$(readlink -f "$nvcc")")")
stage=$(mktemp -d "$PWD/build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$stage"
# Pin the release and its ggml gitlink together, including archive checksums.
download https://codeload.github.com/nyosegawa/speech.cpp/tar.gz/5397d2bc8bd61063ac279468cf1a88ce381746e6 \
  speech.tar.gz 9a41804a563ab21b6a98f0aaa24ec1ce274fb6054c305c1ec030a75e498299b8
download https://codeload.github.com/nyosegawa/ggml/tar.gz/2e0321200c448d94b3528ff69e432125967a8430 \
  ggml.tar.gz a3f6c98374cc0a2ccb006998fb07e1ad905d955f860c7355d897c43fc0e1ee14
tar -xzf speech.tar.gz --strip-components=1
tar -xzf ggml.tar.gz --strip-components=1 -C ggml
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DGGML_CUDA_NCCL=OFF \
  -DCMAKE_CUDA_COMPILER="$nvcc" -DCUDAToolkit_ROOT="$cuda_root" \
  -DCMAKE_CUDA_ARCHITECTURES=87 -DGGML_CUDA_NO_VMM=ON
# Orin Nano shares RAM with the GPU. Avoid running several nvcc instances at once.
cmake --build build --target speech-cli --parallel "${CMAKE_BUILD_PARALLEL_LEVEL:-1}"
if ! build/speech devices | grep -E '^CUDA[0-9]+[[:space:]]'; then
  echo "CUDA デバイスを検出できません。JetPack のドライバーと GPU のアクセス権を確認してください。" >&2
  exit 1
fi
cp LICENSE ../LICENSE
cp ggml/LICENSE ../LICENSE.ggml
mv build/speech ../speech
mv VERSION ../version
