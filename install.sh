#!/bin/sh
# Ставит плагин в профиль DSH, по умолчанию desktop. После установки DSH нужно перезапустить.
set -eu
exec dsh plugin --profile "${1:-desktop}" add "$(cd "$(dirname "$0")" && pwd)"
