#!/bin/sh
# Install the language data used by Formal AI's attachment extraction.
set -eu

if languages=$(tesseract --list-langs 2>/dev/null) &&
  printf '%s\n' "$languages" | grep -Fxq eng &&
  printf '%s\n' "$languages" | grep -Fxq rus; then
  if [ "$#" -eq 0 ]; then exit 0; fi
else
  set -- "$@" tesseract-ocr tesseract-ocr-eng tesseract-ocr-rus
fi

# Runtime images can include extra packages in the same signed Ubuntu transaction.
sh "$(dirname "$0")/install-image-ubuntu.sh" "$@"
rm -rf /var/lib/apt/lists/*
