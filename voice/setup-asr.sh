#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
source voice/download.sh
mkdir -p .voice/{Haas-ASR,Haas-ja-v1.5-int8}
cd .voice

revision=e8764a8b01a3db66b1260eb43b424c3a3536828a
download "https://codeload.github.com/third-intelligence/Haas-ASR/tar.gz/$revision" \
  Haas-ASR.tar.gz 4a19b324c49e8eff792527393f080bd55a2b5cfa171e88b0ea602a178c8f0dc4
tar -xzf Haas-ASR.tar.gz -C Haas-ASR --strip-components=1 \
  "Haas-ASR-$revision"/{LICENSE,ondevice/common,ondevice/onnx}

# Offline and streaming encoders share the INT8 weights and native decoder.
cd Haas-ja-v1.5-int8
revision=c456bae7792f550169e40c6141ce311f112795c7
model=https://huggingface.co/third-intelligence/Haas-ja-v1.5-ONNX/resolve/$revision/Haas-ja-v1.5-int8
download "$model/config.json" config.json e3ccbbed7eb0e69088bfe80bf33a5daa1784875af8fda99095614c22bcd5c7b9
download "$model/mel_window.f32" mel_window.f32 6a66c2c694505b41b8987c4885a618e1a32612b43a4935a208a3c9c956b22d02
download "$model/mel_filterbank.f32" mel_filterbank.f32 eb5cf9eb93b8038062ebc849b14ec85098abe1c915bc22262be8ad336bcf563a
download "$model/vocab.json" vocab.json 156c91933e9297a962ace483cf6a82af744e973c68ed6087b9b283ea0ed5c0d0
download "$model/decoder.bin" decoder.bin 204b6001f3b2e7b7bd0e1092f74b2ce65eac72ba6fb7016ea93a9c59aa74a02a
download "$model/encoder.onnx" encoder.onnx b273cdd8d185dfcac1814fde5bf7065af3f0f98fd699ddc6eb796c31fbbd80a1
download "$model/encoder_stream.onnx" encoder_stream.onnx c76fd66c482db3a0b612392afd820ec56e1ce2657628872b518f3244cb2850ac
download "$model/encoder_stream_fast.onnx" encoder_stream_fast.onnx 139f3e70d413c17cc99a3b0c088ba4cb3c14f0c18a03145a770a27677938db97
download "$model/encoder_weights.bin" encoder_weights.bin 5bdc29727071800d5164282b04024703d8bda5e4eeae5b8d5db9a57f3fc9072d
