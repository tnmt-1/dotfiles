import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handle, readLinesBackward, shouldInject, type TranscriptEntry } from "./claude-metacog-hook";

const PROMPT = readFileSync(join(import.meta.dir, "metacog-prompt.md"), "utf8").trimEnd();
const dir = mkdtempSync(join(tmpdir(), "claude-metacog-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const injected: TranscriptEntry = {
	type: "attachment",
	attachment: { type: "hook_additional_context", content: ["別のフックの文", PROMPT] },
};
const boundary: TranscriptEntry = { type: "system", subtype: "compact_boundary" };
const user: TranscriptEntry = { type: "user", message: { content: "依頼" } };
const reply = (chars: number): TranscriptEntry => ({
	type: "assistant",
	message: { content: [{ type: "text", text: "あ".repeat(chars) }] },
});

function decide(entries: TranscriptEntry[]): boolean {
	return shouldInject(entries.map((entry) => JSON.stringify(entry)).reverse(), PROMPT, 100);
}

function transcript(name: string, entries: TranscriptEntry[]): string {
	const path = join(dir, name);
	writeFileSync(path, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	return path;
}

describe("shouldInject", () => {
	test("注入した文がなければ注入する", () => {
		expect(decide([user])).toBe(true);
	});

	test("前回の注入からの量が基準に届いたら入れ直す", () => {
		expect(decide([injected, reply(396)])).toBe(false);
		expect(decide([injected, reply(400)])).toBe(true);
	});

	test("コンパクションで消えたら入れ直す", () => {
		expect(decide([injected, boundary, user])).toBe(true);
		expect(decide([boundary, injected, user])).toBe(false);
	});

	test("ツールの入力と結果も数える", () => {
		const call: TranscriptEntry = {
			type: "assistant",
			message: { content: [{ type: "tool_use", input: { command: "x".repeat(200) } }] },
		};
		const result: TranscriptEntry = {
			type: "user",
			message: { content: [{ type: "tool_result", content: [{ type: "text", text: "x".repeat(200) }] }] },
		};
		expect(decide([injected, call])).toBe(false);
		expect(decide([injected, call, result])).toBe(true);
	});

	test("サブエージェントの発言は数えない", () => {
		expect(decide([injected, { ...reply(4000), isSidechain: true }])).toBe(false);
	});
});

test("readLinesBackwardは、チャンクの境目が文字や行の途中でも元の行を返す", () => {
	const path = join(dir, "lines.txt");
	writeFileSync(path, "いちばん\n\n二番目の行\nabc\n");
	for (const size of [1, 2, 5, 7, 1000]) {
		expect([...readLinesBackward(path, size)]).toEqual(["", "abc", "二番目の行", "", "いちばん"]);
	}
});

describe("handle", () => {
	const run = (input: object) => handle(JSON.stringify(input));

	test("イベント名を添えて文を返す", () => {
		for (const event of ["UserPromptSubmit", "PostToolBatch"]) {
			expect(run({ hook_event_name: event, transcript_path: transcript("new.jsonl", [user]) })).toEqual({
				systemMessage: "🦉 metacog",
				hookSpecificOutput: { hookEventName: event, additionalContext: PROMPT },
			});
		}
	});

	test("注入済みなら何も返さない", () => {
		const path = transcript("injected.jsonl", [injected, user]);
		expect(run({ hook_event_name: "PostToolBatch", transcript_path: path })).toEqual({});
	});

	test("サブエージェントでは何も返さない", () => {
		const path = transcript("sub.jsonl", [user]);
		expect(run({ hook_event_name: "PostToolBatch", transcript_path: path, agent_id: "a1" })).toEqual({});
	});

	test("会話記録が読めないときは、発言の前だけ注入する", () => {
		const path = join(dir, "none.jsonl");
		expect(run({ hook_event_name: "UserPromptSubmit", transcript_path: path })).toHaveProperty("hookSpecificOutput");
		expect(run({ hook_event_name: "PostToolBatch", transcript_path: path })).toEqual({});
	});
});
