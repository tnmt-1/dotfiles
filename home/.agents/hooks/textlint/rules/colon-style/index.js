// コロンの書き方を検査する
// - 全角のコロンは使わず、半角のコロンと空白で書く
// - 見出しと、見出し代わりの行の末尾にコロンを付けない
//   見出し代わりの行は太字だけの行とする。すぐ後に箇条書きが続く段落も含める
const ENDS_WITH_COLON = /[:：]\s*$/u;
const COLON_ONLY = /^[:：]?\s*$/u;

function lastStr(node) {
	if (node.type === "Str") return node;
	for (let i = (node.children ?? []).length - 1; i >= 0; i--) {
		const found = lastStr(node.children[i]);
		if (found) return found;
	}
	return undefined;
}

function isBoldOnly(paragraph) {
	const children = paragraph.children.filter((child) => !(child.type === "Str" && COLON_ONLY.test(child.value)));
	return children.length === 1 && children[0].type === "Strong";
}

function nextSibling(node) {
	const siblings = node.parent?.children ?? [];
	return siblings[siblings.indexOf(node) + 1];
}

export default function colonStyle(context) {
	const { Syntax, RuleError, report, locator } = context;
	const trailingColons = new Set();

	function reportTrailingColon(node, message) {
		const str = lastStr(node);
		if (!str || !ENDS_WITH_COLON.test(str.value)) return;
		const index = str.value.trimEnd().length - 1;
		trailingColons.add(str.range[0] + index);
		report(str, new RuleError(message, { padding: locator.at(index) }));
	}

	return {
		[Syntax.Header](node) {
			reportTrailingColon(node, "見出しの末尾にコロンを付けません。");
		},
		[Syntax.Paragraph](node) {
			if (isBoldOnly(node) || nextSibling(node)?.type === Syntax.List) {
				reportTrailingColon(node, "見出し代わりの行の末尾にコロンを付けません。文として書くか、見出しにします。");
			}
		},
		[Syntax.Str](node) {
			for (const match of node.value.matchAll(/：/gu)) {
				if (trailingColons.has(node.range[0] + match.index)) continue;
				report(node, new RuleError("全角のコロンは使わず、半角のコロンと空白で書きます。", { padding: locator.at(match.index) }));
			}
		},
	};
}
