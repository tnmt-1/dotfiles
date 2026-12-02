---
name: md-to-html-doc
description: Markdownの文書をそのままHTMLに置き換えるのではなく、内容を理解したうえで読みやすいHTML資料に作り直し、ブラウザで表示を確認し、文章を推敲して公開する。「このmdをHTMLにして」「ビジュアル化して」「HTML資料にして」「読みやすいページにして」「artifactにして」と、Markdownや記録のページを渡されたときに使う。自分用の説明資料・自分用のスライドはself-deckを使う。
---

# Markdown の文書を HTML 資料に作り直す

元の文書の見出し順に HTML の部品を並べただけでは完成ではない。読み手が最初の画面で目的と結論をつかめ、情報の種類に合った図表で理解できる資料に仕上げる。

## 手順

1. Markdown 全体を読み、次の3点を決める。決めた内容は HTML を書く前に作業メモへ書き出す。
   - 資料の目的: 読み手がこの資料を読んで何を判断し、何をするか
   - 読み手: 誰がどこまで読むか（複数いる場合はそれぞれの読む範囲）
   - 情報の仕分け: 主要な結論、重要事項、詳細、補足
2. `zukai` スキルを読み、「ユーザーの決まり」と手順 1・2・4・5 に従う（決まりの読み直し、`frontend-design` と `unslop-design` の確認、見た目の方向、トークン）。ユーザーやプロジェクトの指定デザインシステムがあれば、トークンはそれに合わせる。
3. [情報設計の基準](references/information-design.md)に沿って構成案を作る。構成案は、節ごとに「載せる情報」「選ぶ表現」「元の文書の節」を並べた表にする。表現は [情報と表現の対応](references/representations.md) から選ぶ。
4. 構成案が [情報設計の基準](references/information-design.md) の「元の文書の順のまま」に該当しないか確かめる。該当する場合は手順 3 に戻る。
5. HTML と CSS を書く。`zukai` の手順 6 と [HTMLを書くときの注意](references/html-pitfalls.md) に従う。
6. `scripts/render.sh <HTML> <出力先>` で幅 1280px と幅 375px のスクリーンショットを撮り、はみ出しを調べる。すべてのスクリーンショットを目視して崩れを直し、`zukai` の手順 7 のとおり `max-width` とダークモード指定が決まりに反していないかも確認する。修正したらもう一度撮影する。
7. [文章の推敲](references/wording.md)に沿って文章を推敲する。
   1. `scripts/diff-from-source.py <HTML> <元のMarkdown>` を実行し、画面上の文のうち元の文書にない文を一覧にする。一覧の文を「書かない型」と照らし合わせ、該当する文を直す。
   2. 文を直したら 1 を再実行する。
8. [完成条件](references/review-checklist.md)と `zukai` の手順 9（`unslop-design` の Checklist とユーザーの決まり）を 1 つずつ確認する。満たさない項目があれば該当する手順に戻る。
9. 公開する。置き場所と `<head>` の書き方は `zukai` の決まり 4 に従う。
10. 次の 4 点を報告する。
    - 手順 2 で決めた見た目の方向（`unslop-design` の 5 行）
    - 情報ごとに選んだ表現
    - 元の文書にない表現を補った箇所とその根拠
    - 表示を確認した幅と、未確認の幅

## 守ること

- `zukai` の「ユーザーの決まり」はこのスキルの指示より優先する
- 既定の書体はGoogle FontsのMurecho（400と700）にする。書体については`zukai`の決まりよりこの指定を優先する。`<head>`に`<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Murecho:wght@400;700&display=swap" rel="stylesheet">`を書き、`body`の`font-family`を`"Murecho","Hiragino Kaku Gothic ProN","Yu Gothic",sans-serif`にする
- 元の文書にない事実、仕様、数値、分岐を足さない。元の文書から導いた文を足した場合は手順 10 で報告する
- 条件、例外、注意、未確認の事項、コード、設定値を省かない
- ユーザーから構成や表現の指摘を受けたら、指摘箇所だけを直すのではなく手順 1 からやり直す
