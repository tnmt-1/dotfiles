---
name: reddit-search
description: Redditの投稿を検索し、投稿とコメントを読む。キーワードで話題の投稿を探す、特定のサブレディットに絞って調べる、RedditのURLの中身やコメント欄を読むときに使う。
---

# Redditの検索と読み取り

ADEの組み込みブラウザでログインしたRedditのセッションを使い、投稿を検索して読む。ブラウザの選び方とログインの扱いは`ade-browser`スキルにそろえている。

## 前提

- Redditはログインしていないアクセスを拒否する。curlやfetchで直接読むと、403の「blocked by network security」になる
- そのため、スクリプトはADEの組み込みブラウザに`www.reddit.com`のタブを背面で開き、ページの中の`fetch`で読む。ログインのクッキーはブラウザの中だけにあり、ファイルや環境変数には置かない
- ログインしていても`search.json`やサブレディットの一覧の`.json`は拒否される。検索は検索ページのHTMLを読み、投稿1件は`/comments/<id>.json`を読む。検索結果には本文がないため、本文は`read-post`で読む
- 公式APIは新規アプリの受け付けを終えているため使わない
- 使うブラウザは、動いているADEから選ぶ（OrcaならOrcaの組み込みブラウザ、MuxyならMuxy、ADEの外ではagent-browserの専用プロファイル）。`--browser`か環境変数`ADE_BROWSER`で変えられる。値は`reddit-search.ts help`で確かめる
- T3 Codeの組み込みブラウザはスクリプトから動かせない。T3 Codeでは、agent-browserの専用プロファイルにログインして使う

## 使い方

```bash
S=~/.agents/skills/reddit-search/scripts/reddit-search.ts

# キーワード検索（Reddit 全体）
bun run $S search "claude code" --limit 10 --text

# サブレディットを絞った検索
bun run $S search skills --subreddit ClaudeAI --sort new --time week --text

# 投稿 1 件とコメントを読む
bun run $S read-post "https://www.reddit.com/r/ClaudeAI/comments/<id>/..." --comments 50 --depth 3 --text
```

- `--sort`: `relevance`（既定）、`hot`、`top`、`new`、`comments`
- `--time`: `hour`、`day`、`week`、`month`、`year`、`all`（既定）
- `--limit`: 検索の件数。既定10、最大100
- `--comments`、`--depth`: 読むコメントの件数（既定100）と返信の深さ（既定5）。省いたコメントの件数は最後に表示する
- `--text`を付けないとJSONで返す。検索結果は`{ id, subreddit, title, author, time, score, comments, url }`の配列。`read-post`は`{ post, comments, more }`で、`post`には本文の`text`とリンク先の`link`も入る
- `read-post`は投稿のURL、`redd.it`の短縮URL、IDのどれでも受け付ける

## ログイン

ログインしていないと、スクリプトは「Redditに拒否されました」と表示して止まる。そのときは次の手順でユーザーにログインしてもらう。

1. `bun run $S login`を実行する。使うブラウザにログインページが開き、どのタブかが表示される
2. どのタブでログインすればよいか（Orcaならワークスペースとタブのタイトル「Reddit」）をユーザーに伝え、ログインを頼む。パスワードはエージェントが入力しない
3. ログインが終わったら、もう一度検索する。ログイン状態はそのブラウザに残るため、次回からは不要。ADEを変えたときは、そのADEのブラウザで改めてログインが要る

## 使い方の決まり

- 閲覧だけにとどめる。ユーザーのアカウントを使うため、投票、投稿、コメント、参加、メッセージなどの操作は行わない
- 検索は1回の調査で数回（目安3回）までとし、同じ条件で繰り返さない
- スクリプトは開いたタブを自分で閉じる。`login`で開いたタブはユーザーがログインに使うため残る

## エラー時の対処

| 表示 | 原因と対処 |
|---|---|
| Redditに拒否されました | ログインしていない、またはログインが切れた。上の「ログイン」の手順で再ログインしてもらう |
| レート制限に達しました | 繰り返さず、時間をおくようユーザーに伝える |
| 見つかりません | 投稿が削除されたか、サブレディット名が違う。URLやサブレディット名を確かめる |
| orcaの出力を読めませんでした、muxy …が失敗しました | 選んだADEが動いていない。`--browser`で今のADEかagent-browser（`profile`）を選び直す |
