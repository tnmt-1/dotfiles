import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import japaneseWritingHooks from "../extensions/japanese-writing-hooks";
import { prefaceEnabled, pushPending } from "../../../.agents/hooks/japanese-writing-hook";
import { addedLinesFromPatch, handleStop, PI_PENDING_DIR, piPromptContext } from "./hook";

// ja-no-redundant-expressionが「する事ができる」を冗長な表現として指摘する
const REDUNDANT = "設定を確認する事ができる。";
const UNCLOSED = "回答の本文です。\n\n```ts\nconst a = 1;\n";

const dirs: string[] = [];
function makeDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-writing-hook-"));
	dirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// 拡張が別プロセスで呼ぶhook.tsも、本番の統計ファイルに書かないようにする
process.env.JAPANESE_WRITING_STATS_PATH = join(makeDir(), "stats.jsonl");
const statsPath = () => join(makeDir(), "stats.jsonl");

// 方針を注入する側のセッションID
function prefaceSessionId(): string {
	let id = `test-${crypto.randomUUID()}`;
	while (!prefaceEnabled(id)) id = `test-${crypto.randomUUID()}`;
	return id;
}

describe("addedLinesFromPatch", () => {
	test("追加した行を新しいファイルの行番号で返す", () => {
		const patch = [
			"Index: a.md",
			"===================================================================",
			"--- a.md",
			"+++ a.md",
			"@@ -1,4 +1,5 @@",
			" 一行目",
			"-古い二行目",
			"+新しい二行目",
			"+追加した三行目",
			" 四行目",
			" 五行目",
			"@@ -10,2 +11,2 @@",
			" 十一行目",
			"-古い十二行目",
			"+新しい十二行目",
			"\\ No newline at end of file",
		].join("\n");
		expect([...addedLinesFromPatch(patch)].sort((a, b) => a - b)).toEqual([2, 3, 12]);
	});
});

describe("piPromptContext", () => {
	test("方針と、ためた指摘を分けて返し、渡した指摘は消す", () => {
		const dir = makeDir();
		pushPending(dir, "s1", "前の指摘");
		expect(piPromptContext({ session_id: "s1" }, dir, "直訳造語の方針")).toEqual({
			policy: expect.stringContaining("直訳造語の方針"),
			pending: "前の指摘",
		});
		expect(piPromptContext({ session_id: "s1" }, dir, undefined).pending).toBeUndefined();
	});

	test("セッションIDがなければ、ためた指摘を取り出さない", () => {
		const dir = makeDir();
		pushPending(dir, "s2", "前の指摘");
		expect(piPromptContext({}, dir, undefined)).toEqual({
			policy: expect.stringContaining("日本語の表記"),
			pending: undefined,
		});
		expect(piPromptContext({ session_id: "s2" }, dir, undefined).pending).toBe("前の指摘");
	});

	test("方針を注入しない側のセッションでは、方針を空にして、ためた指摘だけを渡す", () => {
		const dir = makeDir();
		pushPending(dir, "t1", "前の指摘");
		expect(prefaceEnabled("t1")).toBe(false);
		expect(piPromptContext({ session_id: "t1" }, dir, "直訳造語の方針")).toEqual({ policy: "", pending: "前の指摘" });
	});
});

type Handler = (event: any, ctx: any) => unknown;

function loadExtension() {
	const handlers: Record<string, Handler[]> = {};
	const sendUserMessage = mock(() => {});
	const notify = mock(() => {});
	const pi = {
		on: (name: string, handler: Handler) => {
			handlers[name] ??= [];
			handlers[name].push(handler);
		},
		sendUserMessage,
		sendMessage: mock(() => {}),
	};
	japaneseWritingHooks(pi as any);
	const sessionId = prefaceSessionId();
	const cwd = makeDir();
	const ctx = { cwd, sessionManager: { getSessionId: () => sessionId }, ui: { notify }, signal: undefined };
	const emit = async (name: string, event: any) => {
		let result: unknown;
		for (const handler of handlers[name] ?? []) result = (await handler(event, ctx)) ?? result;
		return result;
	};
	const beforeAgentStart = async () => {
		const event = {
			messageType: "user",
			prompt: "次の質問",
			systemPromptOptions: { sections: {} as Record<string, string> },
		};
		const result = (await emit("before_agent_start", event)) as
			| { message?: { customType: string; content: string; display: boolean } }
			| undefined;
		return { sections: event.systemPromptOptions.sections, message: result?.message };
	};
	const finishRun = async (text: string, aborted = false) => {
		await emit("agent_start", {});
		await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }] } });
		await emit("agent_settled", { aborted });
	};
	return { emit, beforeAgentStart, finishRun, sendUserMessage, notify, cwd, sessionId };
}

describe("pi拡張", () => {
	test("発言のたびにtextlintの方針をシステムプロンプトのsectionsへ入れる", async () => {
		const ext = loadExtension();
		const { sections, message } = await ext.beforeAgentStart();
		expect(sections["japanese-writing"]).toContain("日本語の表記(textlintで検査する)");
		expect(message).toBeUndefined();
	});

	test("最終回答の指摘は書き直させず、次の発言でモデルにだけ渡す", async () => {
		const ext = loadExtension();
		await ext.finishRun(UNCLOSED);
		expect(ext.sendUserMessage).not.toHaveBeenCalled();
		expect(ext.notify).not.toHaveBeenCalled();

		const { message } = await ext.beforeAgentStart();
		expect(message?.display).toBe(false);
		expect(message?.content).toContain("前の回答で見つかった日本語の指摘");
		expect(message?.content).toContain("コードフェンスが閉じていない");

		expect((await ext.beforeAgentStart()).message).toBeUndefined();
	});

	test("制御用の返答と中断した回答は検査しない", async () => {
		const ext = loadExtension();
		await ext.finishRun("NO_REPLY");
		await ext.finishRun(UNCLOSED, true);
		expect((await ext.beforeAgentStart()).message).toBeUndefined();
	});

	test("writeはファイル全体をtextlintで検査し、指摘をツール結果に添える", async () => {
		const ext = loadExtension();
		writeFileSync(join(ext.cwd, "a.md"), `${REDUNDANT}\n`);
		const result = (await ext.emit("tool_result", {
			toolName: "write",
			input: { path: "a.md" },
			content: [{ type: "text", text: "Successfully wrote" }],
			isError: false,
		})) as { content: { type: string; text: string }[] };
		expect(result.content[0].text).toBe("Successfully wrote");
		expect(result.content.at(-1)?.text).toContain("textlintの指摘（今回書き換えた行）");
		expect(result.content.at(-1)?.text).toContain("ja-no-redundant-expression");
	});

	test("editは書き換えた行だけをtextlintで検査する", async () => {
		const ext = loadExtension();
		writeFileSync(join(ext.cwd, "b.md"), `${REDUNDANT}\n\n書き換えた行です。\n`);
		const patch =
			"--- b.md\n+++ b.md\n@@ -1,3 +1,3 @@\n 設定を確認する事ができる。\n \n-古い行です。\n+書き換えた行です。\n";
		const result = await ext.emit("tool_result", {
			toolName: "edit",
			input: { path: "b.md" },
			content: [{ type: "text", text: "Successfully replaced" }],
			details: { patch },
			isError: false,
		});
		expect(result).toBeUndefined();
	});
});

test("ためる場所はClaude Code用と分ける", () => {
	expect(PI_PENDING_DIR).toBe(join(tmpdir(), "pi-writing-hook"));
});

describe("handleStop と piPromptContext", () => {
	const stopInput = (sessionId: string, text: string) =>
		JSON.stringify({ session_id: sessionId, last_assistant_message: text });

	test("Stopは書き直しを求めず何も出力しない。指摘はセッションごとにため、次の発言で1回だけ渡す", async () => {
		const dir = makeDir();
		expect(
			await handleStop(stopInput("s1", "設定を確認することができます。生値を使って処理します。"), dir, statsPath()),
		).toBeUndefined();

		expect(piPromptContext({ session_id: "s2" }, dir, undefined).pending).toBeUndefined();
		const pending = piPromptContext({ session_id: "s1" }, dir, undefined).pending;
		expect(pending).toContain("## 前の回答で見つかった日本語の指摘");
		expect(pending).toContain("前の回答は書き直さず");
		expect(pending).toContain("JA01");
		expect(piPromptContext({ session_id: "s1" }, dir, undefined).pending).toBeUndefined();
	});

	test("指摘がない回答、日本語のない回答、制御応答では何もためない", async () => {
		const dir = makeDir();
		for (const text of ["作業を完了しました。変更したファイルはありません。", "Done.", "ROUTINE_OK 朝の点検"]) {
			await handleStop(stopInput("s1", text), dir, statsPath());
		}
		expect(piPromptContext({ session_id: "s1" }, dir, undefined).pending).toBeUndefined();
	});
});

// 全角と半角の間のスペース、「思います」、100字を超える1文を含む返答
const LONG_SENTENCE = `${"設定の確認と手順の見直しを進め".repeat(7)}ました。`;
const REPLY_WITH_TEXTLINT_ISSUES = `確認の結果を報告します。\n\n設定は test 環境で確かめました。これで問題ないと思います。\n\n${LONG_SENTENCE}\n`;

describe("返答のtextlint検査", () => {
	test("Stopは返答をtextlintでも検査し、指摘をルールごとにまとめて次の発言で渡す", async () => {
		const dir = makeDir();
		await handleStop(JSON.stringify({ session_id: "t1", last_assistant_message: REPLY_WITH_TEXTLINT_ISSUES }), dir, statsPath());

		const pending = piPromptContext({ session_id: "t1" }, dir, undefined).pending ?? "";
		expect(pending).toContain("## 前の回答で見つかった日本語の指摘");
		expect(pending).toContain("textlint jtf-style/3.1.1.全角文字と半角文字の間（2件");
		expect(pending).not.toContain("ja-no-weak-phrase");
		expect(pending).toContain("textlint ja-technical-writing/sentence-length（1件");
		expect(pending.match(/全角文字と半角文字の間にスペースを入れません/gu)).toHaveLength(1);
	});

	test("拡張は最終回答の確定後にstopを呼び、textlintの指摘を次の発言で渡す", async () => {
		const ext = loadExtension();
		await ext.finishRun(REPLY_WITH_TEXTLINT_ISSUES);
		const { message } = await ext.beforeAgentStart();
		expect(message?.display).toBe(false);
		expect(message?.content).toContain("sentence-length");
	});
});
