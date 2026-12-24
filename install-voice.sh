#!/bin/sh
# Ставит распознавание голосовых: ffmpeg, whisper.cpp и модель (около 550 МБ). Всё работает на этой машине.
set -eu
model="${1:-$HOME/.dsh-agent/whisper.bin}"
command -v ffmpeg >/dev/null || brew install ffmpeg
command -v whisper-cli >/dev/null || brew install whisper-cpp
if [ ! -f "$model" ]; then
  mkdir -p "$(dirname "$model")"
  curl -fL -C - -o "$model.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
  mv "$model.part" "$model"
fi
echo "Готово: пришли боту голосовое."
