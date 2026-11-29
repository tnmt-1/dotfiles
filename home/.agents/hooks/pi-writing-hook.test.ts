import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import japaneseWritingHooks from "../../.pi/agent/extensions/japanese-writing-hooks";
import { pushPending } from "./japanese-writing-hook";
import { addedLinesFromPatch, PI_PENDING_DIR, piPromptContext } from "./pi-writing-hook";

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
	const sessionId = `test-${crypto.randomUUID()}`;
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
