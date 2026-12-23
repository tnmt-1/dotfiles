# Better ls
#alias ls='eza --icons'

# Detailed listing
#alias ll='eza -lh --icons --git --time-style=long-iso'

# Detailed listing including hidden files
#alias la='eza -lah --icons --git --time-style=long-iso'

# Tree view
#alias tree='eza --tree --icons'

# Reuse ls completions for eza (avoids defining a separate completion function)
#compdef eza=ls

# Plain ls (BSD ls: -G enables color)
alias ls='ls -G'
alias ll='ls -lhL'
alias la='ls -lAhL'
alias l='ls -CF'

# Better cat
alias cat='bat'

# =========================================================
# Core utilities
# =========================================================

#alias grep='rg --color=auto'
alias diff='diff --color=auto'
alias df='df -h'

# =========================================================
# Navigation
# =========================================================

alias -- -='cd -'  # -- prevents - being parsed as a flag; cd - jumps to previous directory

# =========================================================
# Editor
# =========================================================

alias vi="nvim"
alias vim='nvim'

# =========================================================
# git
# =========================================================

alias glog='PAGER="less -F -X" git log'                              # -F quit if one screen, -X no clear on exit
alias gadog='PAGER="less -F -X" git log --all --decorate --oneline --graph'

# =========================================================
# Custom
# =========================================================

alias history="history -Di"
alias reload="exec $SHELL -l"
alias mdfixclip='pbpaste > /tmp/clipboard.md && markdownlint --fix --config ~/.config/markdownlint/.markdownlint.jsonc /tmp/clipboard.md && pbcopy < /tmp/clipboard.md'
alias zl="zellij"

# Claude Codeに、祖先のディレクトリの .claude/skills を --add-dir で渡す。
# --add-dir は後ろの引数も値として取り込むので、= でつなぐ。サブコマンドのときは渡さない。
claude() {
  case "$1" in
    agents|attach|auth|auto-mode|doctor|gateway|import|install|logs|mcp|plugin|plugins|purge|respawn|rm|setup-token|stop|kill|ultrareview|update|upgrade)
      command claude "$@"
      return
      ;;
  esac
  local dir
  local -a opts
  dir=$(command bun "$HOME/.claude/bin/ancestor-skills.ts" "$PWD" 2>/dev/null)
  [[ -n "$dir" ]] && opts=(--add-dir="$dir")
  # Ternは複数行の関数をチャットの起動に置き換えないので、ここでTernのチャットとして起動する。
  # ターミナルの画面で開くときは TERN_TSP=0 claude とする。
  if [[ -n "$TERN_ACP" && -x "$TERN_ACP" && "$TERN_TSP" != 0 ]]; then
    command "$TERN_ACP" acp --typed=claude "${opts[@]}" "$@"
  else
    command claude "${opts[@]}" "$@"
  fi
}

# piから開いたシェルには、piが設定したPI_CODING_AGENT_DIRなどが残る。
# ompはPI_CODING_AGENT_DIRを自分の設定の場所とみなし、~/.pi/agentのsettings.jsonをconfig.ymlへ移してpiの設定を壊す。
# そこでPI_で始まる変数を外して起動する。.zshenvで設定し、ompも同じ意味で読むPI_NO_TITLEとPI_CACHE_RETENTIONは残す。
omp() {
  local -a unset_args
  local name
  for name in ${(k)parameters[(I)PI_*]}; do
    case $name in
      PI_NO_TITLE|PI_CACHE_RETENTION) ;;
      *) unset_args+=(-u "$name") ;;
    esac
  done
  env "${unset_args[@]}" omp "$@"
}

# --- .aliases の読み込み ---
if [ -f "$ZDOTDIR/aliases.local.zsh" ]; then
  source "$ZDOTDIR/aliases.local.zsh"
fi
