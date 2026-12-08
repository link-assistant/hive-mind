#!/bin/sh
# Install the language data used by Formal AI's attachment extraction.
set -eu

if languages=$(tesseract --list-langs 2>/dev/null) &&
  printf '%s\n' "$languages" | grep -Fxq eng &&
  printf '%s\n' "$languages" | grep -Fxq rus; then
  exit 0
fi

apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng tesseract-ocr-rus
rm -rf /var/lib/apt/lists/*
