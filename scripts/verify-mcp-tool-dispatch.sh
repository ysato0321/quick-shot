#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/verification/mcp-tool-names"
exec env -u CARGO_TARGET_DIR cargo run --quiet --locked -- "$@"
