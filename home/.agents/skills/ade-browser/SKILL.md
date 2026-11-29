---
name: ade-browser
description: ADE（Orca、Muxy、T3 Codeなど、エージェント向けの開発環境）の組み込みブラウザを、スクリプトから同じ形で動かす共通の部品と、その使い方。ログインの要るサイトを読むスキル（x-search、reddit-searchなど）を作る・直すとき、どのADEのブラウザで動かすかを選ぶとき、ADEの外（agent-browser）で動かすときに使う。
---

# ADEの組み込みブラウザ

ADEの組み込みブラウザを、スクリプトから同じ操作で動かすための部品です。`scripts/ade-browser.ts`を、各スキルのスクリプトが相対パス（`../../ade-browser/scripts/ade-browser.ts`）で読み込みます。

## 操作の形

ブラウザの操作は、タブを開く、ページで評価する、タブを閉じるの3つにそろえています。

- `browser.open(url)`: タブを背面で開き、読み込みを待つ
- `tab.eval(expression)`: JavaScriptの式をページの中で評価し、値を返す。Promiseは待ってから返す。値はJSONにできるものに限る
- `tab.close()`: タブを閉じる

`withTab(browser, url, work)`を使うと、途中で失敗してもタブを閉じます。ログインページは`browser.openForLogin(url)`で前面に開き、閉じずに残します。

## どのブラウザを使うか

次の順に選びます。

1. スクリプトの`--browser`
2. 環境変数`ADE_BROWSER`
3. 動いているADE。`ORCA_CLI_COMMAND`か`ORCA_TERMINAL_HANDLE`があればOrca、`MUXY_SESSION_ID`があればMuxy
4. どれもなければagent-browserの専用プロファイル（`~/.agent-browser/profiles/<スキル名>`）

| 値 | 使うブラウザ |
|---|---|
| `orca` | Orcaの組み込みブラウザ（`orca tab create`、`orca eval`） |
| `muxy` | Muxyの組み込みブラウザ（`muxy browser open`、`muxy browser eval`） |
| `profile`、`profile:<dir>` | agent-browserで起動するChrome。専用プロファイルを使い、終わったらブラウザごと閉じる |
| `auto`、`cdp:<port\|url>` | agent-browserで、起動中のChromeに接続する。開いたタブだけを閉じる |

T3 Codeの組み込みブラウザは、スクリプトから動かすCLIがありません。T3 Codeでは、スクリプトはagent-browserの専用プロファイルで動きます。T3 Codeのブラウザのログインを使いたいときは、下の「エージェントのツールで動かす」の手順に従います。

## ログインの要るサイト

- ユーザーが、使うブラウザでサイトにログインする。ログイン状態はブラウザの中だけに置き、パスワードやクッキーをファイルや環境変数に置かない
- エージェントはパスワードを入力しない。各スキルの`login`コマンドでログインページを開き、どのタブでログインするかをユーザーに伝える
- ADEごとにログインは別々に要る。OrcaでログインしてもMuxyやagent-browserのプロファイルには引き継がれない

## エージェントのツールで動かす

ADEがエージェント用のブラウザツールだけを持つ場合（T3 Codeの`preview_*`ツールなど）は、スクリプトを使わずに同じ3つの操作を手で行います。

1. ブラウザツールでタブを背面で開く（T3 Codeでは`preview_open`に`open: false`とログイン済みのプロファイルを渡す）
2. 各スキルの「ページで実行するスクリプト」を、ページの中で評価する（T3 Codeでは`preview_evaluate`）
3. 終わったら、エラーで止まったときも含めてタブを閉じる（T3 Codeでは`preview_close`）

## 新しいADEに対応するとき

`scripts/ade-browser.ts`に、`Browser`を返す関数を1つ加えます。`detectAde`と`parseBrowser`と`browserFor`にそのADEを加え、`scripts/ade-browser.test.ts`にテストを書きます。テストは`bun test`で実行します。
