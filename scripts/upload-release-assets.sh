#!/usr/bin/env bash
exec bash "$(dirname "$0")/../src/lib/github/automation/release/upload-assets.sh" "$@"
