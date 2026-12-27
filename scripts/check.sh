#!/usr/bin/env bash
# PR を出す前に通す検査。Stop フックと CI も、このスクリプトを呼ぶ。
#
#   ./scripts/check.sh            フロントエンド + main から変更した範囲の Rust
#   ./scripts/check.sh all        すべて
#   ./scripts/check.sh frontend   フロントエンドだけ
#   ./scripts/check.sh rust       Rust と MCP ツール名の検証だけ
#
# cargo audit は cargo-audit の導入が要るので、CI だけで実行する。
set -euo pipefail

cd "$(dirname "$0")/.."
# エディタが一時ディレクトリを指していても、成果物を src-tauri/target に出す
unset CARGO_TARGET_DIR

manifest="src-tauri/Cargo.toml"

step() {
  printf '\n==> %s\n' "$*"
  "$@"
}

# main から分岐したあとの変更と、未コミットの変更。比較元が無ければ失敗する
changed_files() {
  local base
  base="$(git merge-base origin/main HEAD 2>/dev/null)" || return 1
  git diff --name-only "$base" || return 1
  git ls-files --others --exclude-standard
}

check_frontend() {
  if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
    step npm ci
  fi
  step npm test
  step npm run build
  step npm run check:dist
}

check_tauri() {
  step cargo fmt --check --manifest-path "$manifest"
  step cargo clippy --manifest-path "$manifest" --all-targets -- -D warnings
  step cargo test --manifest-path "$manifest"
}

check_mcp_names() {
  step ./scripts/verify-mcp-tool-dispatch.sh
}

can_build_tauri() {
  command -v cargo >/dev/null || return 1
  [ "$(uname -s)" != "Linux" ] || pkg-config --exists webkit2gtk-4.1 2>/dev/null
}

check_changed_rust() {
  local files
  if ! files="$(changed_files)"; then
    echo "origin/main と比較できないため、Rust もすべて検査します"
    files="src-tauri/"
  fi
  if ! grep -qE '^(src-tauri|verification)/|^scripts/(check|verify-mcp-tool-dispatch)\.sh$' <<<"$files"; then
    printf '\n==> Rust 関連の変更なし（検査を省略）\n'
    return
  fi
  if can_build_tauri; then
    check_tauri
  else
    printf '\n==> SKIP: Rust か WebKitGTK が無いため src-tauri を検査できません。CI の結果を確認してください\n'
  fi
  if command -v cargo >/dev/null; then
    check_mcp_names
  fi
}

case "${1:-changed}" in
  changed)
    check_frontend
    check_changed_rust
    ;;
  all)
    check_frontend
    check_tauri
    check_mcp_names
    ;;
  frontend) check_frontend ;;
  rust)
    check_tauri
    check_mcp_names
    ;;
  *)
    echo "使い方: $0 [changed|all|frontend|rust]" >&2
    exit 64
    ;;
esac

printf '\n検査はすべて通りました\n'
