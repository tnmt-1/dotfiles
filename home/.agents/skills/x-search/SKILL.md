---
name: x-search
description: X のポストを検索・取得する。特定のユーザーの発言を探す、話題になっているポストを読む、X の URL の中身を読むときに使う。
---

# X の検索と読み取り

ADE の組み込みブラウザと FxTwitter API を使い、X のポストを検索し、1 件ずつ読む。ブラウザの選び方とログインの扱いは `ade-browser` スキルにそろえている。

## 使い分け

- URL が分かっているポスト 1 件: FxTwitter API を使う（ブラウザ不要、高速）
- キーワード検索やユーザーの発言調査: スクリプトの `search` を使う。ADE の組み込みブラウザで X の検索ページを開いて読む

## ポスト 1 件の読み取り（FxTwitter）

FxTwitter API（`https://api.fxtwitter.com/2/status/<id>`）でポスト 1 件を取得する。ログインは不要。

```bash
# curl で取得する場合
curl -s "https://api.fxtwitter.com/2/status/<ID>"

# スクリプトを使う場合
bun run ~/.agents/skills/x-search/scripts/x-search.ts read-post "<ポストURLまたはID>" --text
```

- 返り値は `{ user, handle, time, url, text, media, quote }` の形式
- 削除や非公開で読めない場合は `{ url, unavailable: 理由 }` が返る

## 検索（スクリプト）

```bash
S=~/.agents/skills/x-search/scripts/x-search.ts

# 最新タブで検索する
bun run $S search "from:NASA moon" --limit 10 --text

# 話題タブで検索する
bun run $S search "claude code" --top --text
```

- クエリには X の検索構文（`from:`、`since:`、`until:`、`"完全一致"`、`-除外`）をそのまま使える
- 使うブラウザは、動いている ADE から選ぶ（Orca なら Orca の組み込みブラウザ、Muxy なら Muxy、ADE の外では agent-browser の専用プロファイル）。`--browser` か環境変数 `ADE_BROWSER` で変えられる。値は `bun run $S help` で確かめる
- スクリプトは開いたタブを自分で閉じる

## ログイン

X の検索はログインが要る。「Xにログインしていません」と表示されたら、次の手順でユーザーにログインしてもらう。

1. `bun run $S login` を実行する。使うブラウザにログインページが開く
2. 表示されたタブ（またはブラウザ）でログインするようユーザーに頼む。パスワードはエージェントが入力しない
3. ログインが終わったら、もう一度検索する

## 検索の手順（エージェントのブラウザツール）

スクリプトから動かせないブラウザ（T3 Code の `preview_*` ツールなど）を使うときは、`ade-browser` スキルの「エージェントのツールで動かす」に従い、次のページ用スクリプトを手で実行する。

1. ログイン済みのブラウザで、背面にタブを開く
2. 検索 URL を開く。最新タブは `https://x.com/search?q=<クエリ>&f=live`、話題タブは `https://x.com/search?q=<クエリ>`
3. 下のスクリプトをページの中で評価する
4. 終わったら、エラーで止まったときも含めてタブを閉じる

### ページ用スクリプト

DOM からポストを抽出する。

```js
(() => {
  const textOf = (root) => {
    const clone = root.cloneNode(true);
    for (const img of clone.querySelectorAll("img")) img.replaceWith(img.alt);
    for (const a of clone.querySelectorAll("a")) {
      const shown = a.textContent ?? "";
      if (!/^https?:\/\//.test(shown)) continue;
      a.replaceWith(shown.endsWith("…") ? a.href : shown);
    }
    return clone.textContent ?? "";
  };
  const outsideQuote = (el) => !el.closest('div[role="link"]');
  const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
  return articles.map((article) => {
    const name = [...article.querySelectorAll('[data-testid="User-Name"]')].find(outsideQuote);
    const time = [...article.querySelectorAll("time[datetime]")].find(outsideQuote);
    const text = [...article.querySelectorAll('[data-testid="tweetText"]')].find(outsideQuote);
    const href = time?.closest("a")?.getAttribute("href");
    return {
      user: name ? textOf(name).trim() : "",
      time: time?.getAttribute("datetime") ?? null,
      url: href ? "https://x.com" + href : null,
      text: text ? textOf(text).trim() : "",
    };
  });
})()
```

- 件数が足りない場合は `window.scrollBy(0, window.innerHeight * 2)` でスクロールして再取得する
- 検索結果が空かどうかは `[data-testid="emptyState"]` の有無で判定する

## 使い方の決まり

- 閲覧だけにとどめる。ユーザーのアカウントを使うため、いいね、フォロー、投稿、返信、リポスト、DM などの操作は行わない
- 検索は 1 回の調査で数回（目安 3 回）までとし、同じ条件で繰り返し検索しない
- 手で開いたタブは、調査が終わったら必ず閉じる
- Nitter は使わない

## エラー時の対処

| 状況 | 原因と対処 |
|---|---|
| Xにログインしていません | ログインしていない、またはセッションが切れた。上の「ログイン」の手順でログインしてもらう |
| 検索結果が 0 件 | 検索語や期間の条件を緩めて再検索する |
| 読み込みが終わらない | X の障害やレート制限の可能性がある。繰り返さずユーザーに伝える |
| ポストの URL が読めない | URL に `/status/<id>` が含まれているか確認する |
