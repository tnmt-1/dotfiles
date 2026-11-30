#!/usr/bin/env bash
# ~/.codex/AGENTS.mdを~/.agents/AGENTS.mdから組み立てる。
# CodexはAGENTS.mdの`@~/...`行を読み込まないため、その行を参照先の中身に置き換えて書き出す。
set -euo pipefail

src="$HOME/.agents/AGENTS.md"
dst="$HOME/.codex/AGENTS.md"
tmp="$(mktemp "${dst}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
chmod 644 "$tmp"

{
  echo "<!-- yuiのcodex-agentsフックが~/.agents/AGENTS.mdから生成する。直接編集しない。 -->"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^@~/([^[:space:]]+)$ ]]; then
      cat "$HOME/${BASH_REMATCH[1]}"
    else
      printf '%s\n' "$line"
    fi
  done <"$src"
} >"$tmp"

mv -f "$tmp" "$dst"
trap - EXIT
