#!/usr/bin/env bash
# スライドのHTMLを、1枚ずつ 1600×900 で撮り、はみ出しの検査結果を出す。
#
# 使い方: shoot.sh deck.html outdir
# 出力:
#   outdir/slide-NN.png  ?static（すべての要素を表示）で撮った各枚
#   outdir/check.tsv     ?check=1 の結果。列は 枚 / 中身の下端 / 出典の上端 / 40px未満の文字の数 / 下端の要素
#   標準出力             check.tsv の中身と、はみ出した枚の判定
#
# 中身の下端が出典の上端（出典がなければ 870）を超えた枚を「はみ出し」とする。
set -euo pipefail

src=${1:?usage: shoot.sh deck.html outdir}
out=${2:?usage: shoot.sh deck.html outdir}
mkdir -p "$out"
src_abs=$(cd "$(dirname "$src")" && pwd)/$(basename "$src")
out_abs=$(cd "$out" && pwd)

chrome=""
for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" google-chrome chromium chromium-browser; do
  if command -v "$c" >/dev/null 2>&1 || [ -x "$c" ]; then chrome=$c; break; fi
done
[ -n "$chrome" ] || { echo "Chrome が見つからない" >&2; exit 1; }

run() { "$chrome" --headless=new --disable-gpu --hide-scrollbars --allow-file-access-from-files --virtual-time-budget=5000 "$@" 2>/dev/null; }

# ?check=1 の結果は <pre id="checkout"> に書き出される。?static を付けて、順に出す要素も最初から表示した状態で測る
run --window-size=1600,900 --dump-dom "file://$src_abs?static&check=1" \
  | python3 -I -c '
import sys, re, html
m = re.search(r"<pre id=\"checkout\">(.*?)</pre>", sys.stdin.read(), re.S)
rows = []
# 下端の要素の文字に改行が入ることがあるため、枚番号で始まらない行は前の行につなぐ
for line in html.unescape(m.group(1)).split("\n") if m else []:
    if re.match(r"\d+\t", line) or not rows:
        rows.append(line)
    else:
        rows[-1] += " " + line
print("\n".join(rows))' \
  > "$out_abs/check.tsv"
[ -s "$out_abs/check.tsv" ] || { echo "検査の結果を読めなかった" >&2; exit 1; }

rm -f "$out_abs"/slide-*.png
n=$(grep -c . "$out_abs/check.tsv")
for i in $(seq 1 "$n"); do
  run --window-size=1600,900 --screenshot="$out_abs/$(printf 'slide-%02d.png' "$i")" "file://$src_abs?static#$i"
done

cat "$out_abs/check.tsv"; echo
awk -F'\t' '{ if ($2 > $3) { print $1 "枚目: はみ出し（下端 " $2 " > " $3 "）"; bad=1 } if ($4 > 0) print $1 "枚目: 40px未満の文字が " $4 " か所" } END { if (!bad) print "はみ出しなし" }' "$out_abs/check.tsv"
ls "$out_abs"
