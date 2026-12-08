#!/usr/bin/env bash
# Usage: collect.sh <fly-app> <raw-dir> [--backfill-from <UTC timestamp>]
set -eu
exec /usr/bin/python3 "$(dirname -- "${BASH_SOURCE[0]}")/collect.py" "$@"
