---
name: zellij
description: zellij のペインで別のエージェント（omp、Claude Code）を起動し、1行を送って状態と画面を確認し、閉じる。jj の workspace で作業用の worktree を作成・削除する。zellij 内で動くエージェントがほかのペインを操作するときに使う。
---

# zellij のペインを操作する

zellij 内で動くエージェントが、別ペインのエージェントを操作するための手順。
ペインの起動、送信、状態確認、終了には `~/.local/bin` の `zj-dispatch`、`zj-say`、`zj-pane` を使う。
worktree は `~/.local/bin/jj-worktree` を使い、jj の workspace として作成する。

## ペインの ID

- ペインは `<zellijのセッション名>.<ペインID>` で指定する（例: `loyal-accordion.3`）
- 自分の ID は `echo "$ZELLIJ_SESSION_NAME.$ZELLIJ_PANE_ID"` で得られる
- ID は推測せず、`zj-dispatch` が返した値を使う
- zellij コマンドへ直接渡すときは、セッション名を `--session <セッション名>`、ペインを `--pane-id terminal_<ペインID>` とする

## エージェントを起動する

```bash
ID=$(zj-dispatch --name <タブ名> <作業ディレクトリ> '<起動コマンド>' ["<最初の1行>"])
```

- 現在の zellij セッションに新しいタブを作り、起動コマンドをログインシェル（`$SHELL -lic`）で実行する。操作中の画面は切り替えない
- 入力欄が出るまで最長 60 秒待つ。最初の 1 行を渡した場合は `zj-say` と同じ方法で送り、受け付けを確認する
- 標準出力には新しいペインの ID だけが出る。起動後に失敗した場合も ID は出力される
- 終了コードは `2` が引数の誤り、`3` がタブ作成失敗、`4` が入力欄未表示（画面末尾の行が標準エラーに出る）。それ以外は `zj-say` の終了コードが返る
- タブは zellij セッションにクライアントが接続していないと作れない（`zellij action new-tab` は ID を返すが、タブ自体は作成されない）
- 日本語のタブ名やペインタイトルで zellij は落ちないため、omp の `--no-title` は不要
- 起動コマンドが終わるとペインは閉じずに終了表示を残し、`zj-pane status` は `Ended` になる

## 1 行を送る

```bash
zj-say "$ID" "<1行>"
```

- 入力欄が空になるまで 3 秒おきに最長 10 分待ってから送る。bash ツールのタイムアウトは 700 秒以上にする
- 送信後、入力欄が空になったことで受け付けを確認する。補完メニューで文字が残ったときは Enter を押し直す
- 改行を含む文は送れない。長い内容はファイルに書き出し、そのパスを送る
- 終了コードは `0` が受付完了、`2` が引数の誤り、`3` がペイン停止中、`4` が 10 分待っても入力欄が空にならない、`5` が受け付けを確認できない

## 状態と画面を見る

```bash
zj-pane status "$ID"      # Live（稼働中）か Ended（終了、または見つからない）
zj-pane screen "$ID" 40   # 画面の末尾 40 行
```

- エージェントの状態（作業中、入力待ち、承認待ち）は、`zellij --session <セッション名> action list-panes --all --json` の `program_status` に入る。エージェントが OSC 7501 で zellij に通知した値
- omp は設定 `terminal.programStatus`（既定で有効）で状態を通知する
- Claude Code は環境変数 `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` が付いていると状態を通知せず、`program_status` が空になる
- 作業の完了は相手からの通知で受け取り、画面や状態をポーリングして待たない。画面を見るのは、待っている通知が長く届かないときだけにする

## 閉じる

```bash
zj-pane end "$ID"
```

- ペインを閉じる。タブにほかのペインがなければタブも閉じる
- 自分が起動したペインだけを閉じる。ユーザーが操作中のペインまで閉じてしまうため

## worktree を作る・消す

```bash
WT=$(jj-worktree add <親リポジトリ> <名前> [-r <分岐元>] [--hooks])
jj-worktree remove <親リポジトリ> <名前> [--hooks]
```

- workspace は `<親リポジトリ>/.worktrees/<名前>` に作られ、jj の workspace 名も `<名前>` になる。標準出力には作成した workspace の絶対パスだけが出る
- `-r` には分岐元のリビジョン、または続きを積む既存のブックマークを渡す。省略すると親リポジトリの作業コピーと同じ親になる
- 親リポジトリが git と同居していれば git の worktree も作られ、workspace 内でも `git` と `gh` を使える
- workspace は親リポジトリと同じ jj リポジトリを共有するため、workspace で作ったコミットは親リポジトリの `jj log` にも現れる
- `--hooks` を付けると、親リポジトリの `.jj-worktree/hooks.json` にある setup（`add`）または teardown（`remove`）のコマンドを workspace 内で実行する。`hooks.json` がない場合、`add` は workspace を作らずエラーで止まり、`remove` は teardown を飛ばして workspace を消す。使う前にユーザーへ確認する（スキルや作業指示で確認を省いてよいとしている場合は除く）
- `remove` は作業コピーに未コミットの変更があると止まる。`jj workspace forget` を実行したあとでディレクトリを削除する

## zellij のコマンドを直接使うとき

- 使い方は `zellij --help` や `zellij action <コマンド> --help` で確認する
- 存在しないセッションに対して `zellij --session <名前> action list-panes --json` を実行しても、終了コードは `0` で JSON の代わりにセッション一覧が出る。セッションが稼働中かどうかは `zellij list-sessions --no-formatting` で確認する（終了済みセッションの行には `(EXITED` が付く）
- `send-keys` のキー名は `Enter`、`Esc`、`Down`、`"Ctrl u"` のように書く。`Escape` は受け付けない
