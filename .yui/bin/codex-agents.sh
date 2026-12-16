#!/usr/bin/env bash
# ~/.codex/AGENTS.mdを~/.agents/base.mdへのシンボリックリンクにする。
set -euo pipefail

src="$HOME/.agents/base.md"
dst="$HOME/.codex/AGENTS.md"

mkdir -p "$(dirname "$dst")"
ln -sfn "$src" "$dst"
