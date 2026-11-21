---
name: x-search
description: X のポストを検索・取得する。特定のユーザーの発言を探す、話題になっているポストを読む、X の URL の中身を読むときに使う。
---

# X の検索と読み取り

T3 Code の内蔵ブラウザと FxTwitter API を使い、X のポストの検索と個別取得を行う。

## 使い分け

- URL が分かっているポスト 1 件: FxTwitter API を使う（ブラウザ起動不要、高速）
- キーワード検索やユーザーの発言調査: T3 Code の内蔵ブラウザ（`preview_*` ツール）を使う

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

## 検索の手順（T3 Code 内蔵ブラウザ）

T3 Code のエージェントは `preview_*` ツールを直接呼び出して検索する。ログイン済みプロファイルを使い、背面のタブで実行する。

### 1. タブを開く

`preview_open` で背面にタブを開く。

- `open`: `false`（背面で開く）
- `url`: `https://x.com/home`
- `profileId`: ログイン済みプロファイル（`preview_status` の `defaultProfileId`。例: `profile-8abd8092-ccaf-4f3b-beeb-be544a748eeb`）

### 2. 検索ページへ移動する

`preview_navigate` で検索 URL を開く。

- 最新タブ: `https://x.com/search?q=<クエリ>&f=live`
- 話題タブ: `https://x.com/search?q=<クエリ>`
- `query` には X の検索構文（`from:`、`since:`、`until:`、`"完全一致"`、`-除外`）をそのまま使える

### 3. ポストを読み取る

`preview_evaluate` を実行し、DOM からポストを抽出する。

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

### 4. タブを閉じる

検索が終わったら、`t3_preview_close` で開いた `tabId` を必ず閉じる。エラーで中断したときも同様に閉じる。

## 使い方の決まり

- 閲覧だけにとどめる。ユーザーのアカウントを使うため、いいね、フォロー、投稿、返信、リポスト、DM などの操作は行わない
- 検索は 1 回の調査で数回（目安 3 回）までとし、同じ条件で繰り返し検索しない
- 調査が終わったら開いたプレビュータブを必ず閉じる
- Nitter は使わない

## エラー時の対処

| 状況 | 原因と対処 |
|---|---|
| ログイン画面に移動した | セッション切れの可能性がある。ユーザーに T3 Code のプレビューでログインしてもらう |
| 検索結果が 0 件 | 検索語や期間の条件を緩めて再検索する |
| 読み込みが終わらない | X の障害やレート制限の可能性がある。繰り返さずユーザーに伝える |
| ポストの URL が読めない | URL に `/status/<id>` が含まれているか確認する |
