#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/download.sh"
cd "$(dirname "$0")/.."
mkdir -p .voice/tts/qwentts.cpp/ggml
cd .voice/tts

# Keep qwen.h in sync with the ABI used by tts.py and its exact ggml submodule.
source_base=https://codeload.github.com/ServeurpersoCom
download "$source_base/qwentts.cpp/tar.gz/f7e9ad57e01b2fb6a3f55785d683e09a19cc0153" \
  qwen.tar.gz cafacf085110450f7d1699a79048d9b94da8281e9591645e43237f67e99de649
download "$source_base/ggml/tar.gz/9b044a1dabb929ba14444fab3fdff5ddebe067ee" \
  ggml.tar.gz e3f86f7a395835691648aa660bf9c3cb4b79f14d4a9cb978c3911d521be5fb60
tar -xzf qwen.tar.gz -C qwentts.cpp --strip-components=1
tar -xzf ggml.tar.gz -C qwentts.cpp/ggml --strip-components=1
export GIT_CEILING_DIRECTORIES="$PWD"
../venv/bin/cmake -S qwentts.cpp -B build -DCMAKE_BUILD_TYPE=Release \
  -DQWEN_SHARED=ON -DGGML_NATIVE=ON -DCMAKE_BUILD_RPATH_USE_ORIGIN=ON
../venv/bin/cmake --build build --target qwen --parallel 3

model=https://huggingface.co/Serveurperso/Qwen3-TTS-GGUF/resolve/b7ee2e8c7459c3bea99da23e3d178125a7d1713c
talker=qwen-talker-1.7b-voicedesign-Q4_K_M.gguf
codec=qwen-tokenizer-12hz-Q8_0.gguf
download "$model/$talker" "$talker" 7605ed0cc5e72059f27468c27f70c070e05d1cc0c7b1c76bfb9cba717a59eee3
download "$model/$codec" "$codec" 1883beeed99348fc35e23dd225e9082f93f6f8c109330a33d935baa8acdbfd94
