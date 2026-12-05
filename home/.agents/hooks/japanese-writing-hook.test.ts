import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildPromptContext,
	changedLinesFromHookInput,
	formatTextlintIssues,
	handleStop,
	mergePostToolContext,
	prefaceEnabled,
	promptSubmitContext,
	summarizeStats,
	textlintReport,
} from "./japanese-writing-hook";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("changedLinesFromHookInput", () => {
	test("Editは、structuredPatchの追加した行を新しいファイルの行番号で取り出す", () => {
		const input = {
			tool_name: "Edit",
			tool_input: { file_path: "/x/a.md" },
			tool_response: {
				filePath: "/x/a.md",
				structuredPatch: [
					{ oldStart: 3, newStart: 3, lines: [" a", "-b", "+c", "+d", " e"] },
					{ oldStart: 20, newStart: 21, lines: [" f", "+g"] },
				],
			},
		};
		expect(changedLinesFromHookInput(input)).toEqual(new Map([["/x/a.md", new Set([4, 5, 22])]]));
	});

	test("Writeはファイル全体を対象にし、structuredPatchのないEditとほかのツールは対象にしない", () => {
		expect(changedLinesFromHookInput({ tool_name: "Write", tool_input: { file_path: "/x/a.md" } })).toEqual(
			new Map([["/x/a.md", "all"]]),
		);
		expect(changedLinesFromHookInput({ tool_name: "Edit", tool_input: { file_path: "/x/a.md" }, tool_response: {} })).toEqual(
			new Map(),
		);
		expect(changedLinesFromHookInput({ tool_name: "NotebookEdit", tool_input: { notebook_path: "/x/a.ipynb" } })).toEqual(
			new Map(),
		);
	});
});

describe("textlintReport", () => {
	test("書き換えた行の指摘だけを、ファイルと行番号つきで返す", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jwh-claude-"));
		dirs.push(dir);
		const path = join(dir, "a.md");
		writeFileSync(path, "# 見出し\n\n設定を確認する事ができる。\n\n手順を確認する事ができる。\n");

		const report = await textlintReport(new Map([[path, new Set([5])]]), dir);

		expect(report).toStartWith("textlintの指摘（今回書き換えた行）:\n");
		expect(report).toContain(`- ${path}:5 ja-technical-writing/ja-no-redundant-expression:`);
		expect(report).not.toContain(`${path}:3 `);
	});
});

describe("mergePostToolContext", () => {
	const noslop = JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "noslopの指摘" } });

	test("noslopとtextlintの指摘を、1つのadditionalContextにまとめる", () => {
		expect(JSON.parse(mergePostToolContext(noslop, "textlintの指摘") ?? "")).toEqual({
			hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "noslopの指摘\n\ntextlintの指摘" },
		});
	});

	test("片方だけならその指摘を返し、どちらもなければ何も返さない", () => {
		expect(JSON.parse(mergePostToolContext(undefined, "textlintの指摘") ?? "").hookSpecificOutput.additionalContext).toBe(
			"textlintの指摘",
		);
		expect(mergePostToolContext(noslop, undefined)).toBe(noslop);
		expect(mergePostToolContext(" \n", undefined)).toBeUndefined();
	});
});

describe("buildPromptContext", () => {
	test("直訳造語の一覧のあとに、textlintの方針を加える", () => {
		const context = buildPromptContext("## 直訳造語\n");
		expect(context).toStartWith("## 直訳造語\n\n## 日本語の表記(textlintで検査する)");
		expect(buildPromptContext(undefined)).toStartWith("## 日本語の表記(textlintで検査する)");
	});
});

describe("handleStop と promptSubmitContext", () => {
	const tempDir = () => {
		const dir = mkdtempSync(join(tmpdir(), "jwh-carry-"));
		dirs.push(dir);
		return dir;
	};
	const stopInput = (sessionId: string, text: string) =>
		JSON.stringify({ session_id: sessionId, last_assistant_message: text, stop_hook_active: false });

	test("Stopは書き直しを求めず何も出力しない。指摘はセッションごとにため、次の発言で1回だけ渡す", async () => {
		const dir = tempDir();
		expect(await handleStop(stopInput("s1", "設定を確認することができます。生値を使って処理します。"), dir, join(dir, "stats.jsonl"))).toBeUndefined();

		expect(promptSubmitContext(JSON.stringify({ session_id: "s2" }), dir, "## 直訳造語\n")).not.toContain("前の回答");
		const context = promptSubmitContext(JSON.stringify({ session_id: "s1" }), dir, "## 直訳造語\n");
		expect(context).toStartWith("## 直訳造語\n");
		expect(context).toContain("## 前の回答で見つかった日本語の指摘");
		expect(context).toContain("前の回答は書き直さず");
		expect(context).toContain("JA01");
		expect(promptSubmitContext(JSON.stringify({ session_id: "s1" }), dir, undefined)).not.toContain("前の回答");
	});

	test("指摘がない回答、日本語のない回答、制御応答では何もためない", async () => {
		const dir = tempDir();
		for (const text of ["作業を完了しました。変更したファイルはありません。", "Done.", "ROUTINE_OK 朝の点検"]) {
			await handleStop(stopInput("s1", text), dir, join(dir, "stats.jsonl"));
		}
		expect(promptSubmitContext(JSON.stringify({ session_id: "s1" }), dir, undefined)).not.toContain("前の回答");
	});
});

// 全角と半角の間のスペース、「思います」、100字を超える1文を含む返答
const LONG_SENTENCE = `${"設定の確認と手順の見直しを進め".repeat(7)}ました。`;
const REPLY_WITH_TEXTLINT_ISSUES = `確認の結果を報告します。\n\n設定は test 環境で確かめました。これで問題ないと思います。\n\n${LONG_SENTENCE}\n`;

describe("返答のtextlint検査", () => {
	test("Stopは返答をtextlintでも検査し、指摘をルールごとにまとめて次の発言で渡す", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jwh-carry-"));
		dirs.push(dir);
		await handleStop(JSON.stringify({ session_id: "t1", last_assistant_message: REPLY_WITH_TEXTLINT_ISSUES }), dir, join(dir, "stats.jsonl"));

		const context = promptSubmitContext(JSON.stringify({ session_id: "t1" }), dir, undefined);
		expect(context).toContain("## 前の回答で見つかった日本語の指摘");
		expect(context).toContain("textlint jtf-style/3.1.1.全角文字と半角文字の間（2件");
		expect(context).not.toContain("ja-no-weak-phrase");
		expect(context).toContain("textlint ja-technical-writing/sentence-length（1件");
		expect(context.match(/全角文字と半角文字の間にスペースを入れません/gu)).toHaveLength(1);
	});

	test("同じルールの指摘は1行にまとめ、行番号とメッセージは重複を除いて上限までに要約する", () => {
		const issues = [
			...Array.from({ length: 7 }, (_, index) => ({ line: index + 1, ruleId: "r/a", message: `違う指摘${index + 1}` })),
			{ line: 2, ruleId: "r/b", message: "同じ指摘" },
			{ line: 2, ruleId: "r/b", message: "同じ指摘" },
		];
		expect(formatTextlintIssues(issues)).toEqual([
			"textlint r/a（7件、行 1, 2, 3, 4, 5 ほか）: 違う指摘1 / 違う指摘2 / 違う指摘3 ほか4種類",
			"textlint r/b（2件、行 2）: 同じ指摘",
		]);
	});

	test("ルールが多いときは件数の多い順に上限まで載せ、残りは件数だけを書く", () => {
		const issues = Array.from({ length: 12 }, (_, index) =>
			Array.from({ length: index + 1 }, () => ({ line: 1, ruleId: `r/${index + 1}`, message: "指摘" })),
		).flat();
		const lines = formatTextlintIssues(issues);
		expect(lines).toHaveLength(9);
		expect(lines[0]).toStartWith("textlint r/12（12件");
		expect(lines.at(-1)).toBe("textlint ほか4ルール（10件）。");
	});
});

describe("textlintの方針", () => {
	test("全角と半角の間のスペースと1文の長さを方針に入れ、弱い表現は入れない", () => {
		const context = buildPromptContext(undefined);
		expect(context).toContain("全角文字と半角文字の間にスペースを入れない");
		expect(context).not.toContain("弱い表現");
		expect(context).toContain("1文を100字以内にする");
		expect(context).toContain("見出し代わりの行の末尾にはコロンを付けない");
	});
});

describe("方針の注入の比較", () => {
	test("注入するかどうかはセッションIDで決まり、しないセッションでもためた指摘は渡す", async () => {
		expect(prefaceEnabled("s1")).toBe(true);
		expect(prefaceEnabled("t1")).toBe(false);
		const dir = mkdtempSync(join(tmpdir(), "jwh-ab-"));
		dirs.push(dir);
		expect(promptSubmitContext(JSON.stringify({ session_id: "t1" }), dir, "## 直訳造語\n")).toBe("");
		expect(promptSubmitContext(JSON.stringify({ session_id: "s1" }), dir, "## 直訳造語\n")).toContain("## 直訳造語");
	});

	test("Stopは回答ごとの指摘件数を記録し、statsは注入ありとなしを並べる", async () => {
		const dir = mkdtempSync(join(tmpdir(), "jwh-stats-"));
		dirs.push(dir);
		const statsPath = join(dir, "stats.jsonl");
		await handleStop(JSON.stringify({ session_id: "t1", last_assistant_message: REPLY_WITH_TEXTLINT_ISSUES }), dir, statsPath);
		const records = readFileSync(statsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ session: "t1", preface: false, textlint: 3 });
		const summary = summarizeStats(records);
		expect(summary).toContain("注入あり\t0\t0\t-\t-");
		expect(summary).toMatch(/注入なし\t1\t1\t/u);
	});
});
