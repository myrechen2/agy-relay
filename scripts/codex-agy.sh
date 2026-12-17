#!/usr/bin/env bash
# Switch Codex between agy-relay and your previous Codex configuration (macOS / Linux).
#
#   scripts/codex-agy.sh            menu: 1 = use agy-relay, 9 = restore, 0 = quit
#   scripts/codex-agy.sh use [--model <name>]
#   scripts/codex-agy.sh restore
#   scripts/codex-agy.sh status
#
# "use" runs `agy-relay codex-use` (backs up ~/.codex/config.toml to ~/.codex/backup-agy-relay/, keeps MCP
# servers, trust settings and other providers); "restore" runs `agy-relay codex-restore`. Both run from the
# repository root so the relay reads the same agy-relay.config.json as `node dist/cli.js serve` there.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cli="$repo_root/dist/cli.js"
codex_dir="${CODEX_HOME:-$HOME/.codex}"
config="$codex_dir/config.toml"

fail() { printf '\033[31m[X]\033[0m  %s\n' "$*" >&2; exit 1; }

status() {
  if [[ -f "$config" ]] && grep -Eq '^\s*\[\s*model_providers\.\s*"?agyrelay"?\s*\]' "$config"; then
    local model
    model="$(sed -nE 's/^\s*model\s*=\s*"([^"]*)".*/\1/p' "$config" | head -n1)"
    echo "agy-relay${model:+ (model $model)}"
  else
    echo "default Codex config"
  fi
}

ensure_built() {
  command -v node >/dev/null || fail "Node.js was not found. Install Node.js 22 or newer."
  if [[ -f "$cli" && -f "$repo_root/dist/ops/codex-switch.js" ]] &&
    [[ -z "$(find "$repo_root/src" -type f -newer "$cli" -print -quit)" ]]; then
    return
  fi
  [[ -d "$repo_root/node_modules" ]] || fail "agy-relay is not installed yet. Run in $repo_root: npm ci && npm run build"
  echo "Building agy-relay (npm run build)..."
  (cd "$repo_root" && npm run build) || fail "npm run build failed; see the output above."
}

relay() { (cd "$repo_root" && node "$cli" "$@" --codex-home "$codex_dir"); }

use() {
  [[ -d "$codex_dir" ]] || fail "Codex config directory not found: $codex_dir (start Codex once, or set CODEX_HOME)."
  ensure_built
  relay codex-use "$@"
}

restore() {
  ensure_built
  relay codex-restore
}

case "${1:-}" in
  use) shift; use "$@"; exit ;;
  restore) restore; exit ;;
  status) echo "Codex currently uses: $(status)"; exit ;;
  "") ;;
  *) fail "unknown action: $1 (use | restore | status)" ;;
esac

echo
echo "agy-relay: Codex config switch"
echo "  Codex config:  $config"
echo "  Currently:     $(status)"
echo
echo "  1. Use agy-relay (Gemini through the official agy CLI)"
echo "  9. Restore the previous Codex configuration (remove agy-relay settings)"
echo "  0. Quit"
echo
read -r -p "Choose: " choice
case "$choice" in
  1) use ;;
  9) restore ;;
  *) echo "Nothing changed." ;;
esac
