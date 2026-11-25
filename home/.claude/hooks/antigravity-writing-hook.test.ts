import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	changedLinesFromAgyInput,
	handleStop,
	injectSystemMessage,
	popPending,
	pushPending,
	readLastAssistantText,
} from "./antigravity-writing-hook";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "agy-hook-test-"));
	dirs.push(dir);
	return dir;
}

describe("changedLinesFromAgyInput", () => {
	test("write_to_fileはファイル全体を対象にする", () => {
		const input = { toolCall: { name: "write_to_file", args: { TargetFile: "/x/a.md", CodeContent: "本文" } } };
		expect(changedLinesFromAgyInput(input)).toEqual(new Map([["/x/a.md", "all"]]));
	});

	test("replace_file_contentは、置き換えた後の文字列がある行を返す", () => {
		const dir = tempDir();
		const path = join(dir, "a.md");
		writeFileSync(path, "一行目\n二行目\n新しい三行目\n新しい四行目\n五行目\n");
		const input = {
			toolCall: {
				name: "replace_file_content",
				args: { TargetFile: path, TargetContent: "古い", ReplacementContent: "新しい三行目\n新しい四行目" },
			},
		};
		expect(changedLinesFromAgyInput(input)).toEqual(new Map([[path, new Set([3, 4])]]));
	});

	test("JSONの文字列として渡された引数も読み、multi_replace_file_contentは各チャンクの行を返す", () => {
		const dir = tempDir();
		const path = join(dir, "b.md");
		writeFileSync(path, "A\nB\nC\nD\n");
		const input = {
			toolCall: {
				name: "multi_replace_file_content",
				args: {
					TargetFile: JSON.stringify(path),
					ReplacementChunks: JSON.stringify([{ ReplacementContent: "B" }, { ReplacementContent: "D" }]),
				},
			},
		};
		expect(changedLinesFromAgyInput(input)).toEqual(new Map([[path, new Set([2, 4])]]));
	});

	test("ファイルを書かないツールは対象にしない", () => {
		expect(changedLinesFromAgyInput({ toolCall: { name: "run_command", args: { CommandLine: "ls" } } })).toEqual(new Map());
	});

	test("write_fileは引数Pathのファイル全体を対象にする", () => {
		const input = { toolCall: { name: "write_file", args: { Path: "/x/cli.md", Content: "本文" } } };
		expect(changedLinesFromAgyInput(input)).toEqual(new Map([["/x/cli.md", "all"]]));
	});

	test("edit_fileは引数PathとReplacementから置き換えた後の行を返す", () => {
		const dir = tempDir();
		const path = join(dir, "cli-edit.md");
		writeFileSync(path, "一行目\n更新した二行目\n更新した三行目\n四行目\n");
		const input = {
			toolCall: {
				name: "edit_file",
				args: { Path: JSON.stringify(path), Target: "古い", Replacement: "更新した二行目\n更新した三行目" },
			},
		};
		expect(changedLinesFromAgyInput(input)).toEqual(new Map([[path, new Set([2, 3])]]));
	});
});

describe("pushPending と popPending", () => {
	test("会話ごとにためた指摘を、取り出すと同時に消す", () => {
		const dir = tempDir();
		pushPending(dir, "conv1", "指摘1");
		pushPending(dir, "conv1", "指摘2");
		pushPending(dir, "conv2", "別の会話");
		expect(popPending(dir, "conv1")).toBe("指摘1\n\n指摘2");
		expect(popPending(dir, "conv1")).toBeUndefined();
		expect(popPending(dir, "conv2")).toBe("別の会話");
	});
});

describe("injectSystemMessage", () => {
	test("Antigravityのシステムメッセージの形で返す", () => {
		expect(injectSystemMessage("本文")).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "本文" } }] });
	});
});

function writeTranscript(dir: string, entries: object[], fileName = "transcript.jsonl"): string {
	const path = join(dir, fileName);
	writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return path;
}

describe("readLastAssistantText", () => {
	test("transcript.jsonlから直前のPLANNER_RESPONSEの本文を取り出す", () => {
		const dir = tempDir();
		const path = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "確認して" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] },
			{ step_index: 2, source: "MODEL", type: "GENERIC", content: "ファイル内容" },
			{ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "作業を完了しました。" },
		]);
		expect(readLastAssistantText(path)).toBe("作業を完了しました。");
	});

	test("contentが切り詰められているときは同じディレクトリのtranscript_full.jsonlから全文を読む", () => {
		const dir = tempDir();
		const path = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "書いて" },
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				content: "冒頭\n<truncated 100 bytes>\n末尾",
				truncated_fields: ["content"],
			},
		]);
		writeTranscript(
			dir,
			[
				{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "書いて" },
				{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "冒頭\n本文の全文です。\n末尾" },
			],
			"transcript_full.jsonl",
		);
		expect(readLastAssistantText(path)).toBe("冒頭\n本文の全文です。\n末尾");
	});

	test("直近のUSER_INPUTより前の応答は返さない", () => {
		const dir = tempDir();
		const path = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "最初の依頼" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "前のターンの回答" },
			{ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "次の依頼" },
			{ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] },
		]);
		expect(readLastAssistantText(path)).toBe("");
	});

	test("ファイルが存在しない場合は空文字を返す", () => {
		expect(readLastAssistantText(join(tempDir(), "missing.jsonl"))).toBe("");
	});
});

describe("handleStop", () => {
	test("textlintとnoslopの指摘があればcontinueと指摘内容を返す", async () => {
		const dir = tempDir();
		const transcriptPath = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "教えて" },
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				content: "設定を確認することができます。生値を使って処理します。",
			},
		]);
		const result = await handleStop(
			JSON.stringify({ transcriptPath, continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: dir }),
		);
		expect(result).toMatchObject({ decision: "continue" });
		const reason = (result as { reason?: string }).reason ?? "";
		expect(reason).toContain("ja-no-redundant-expression");
		expect(reason).toContain("JA01");
	});

	test("textlintの指摘だけでもcontinueを返す", async () => {
		const dir = tempDir();
		const transcriptPath = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "教えて" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "手順を確認することができます。" },
		]);
		const result = await handleStop(
			JSON.stringify({ transcriptPath, continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: dir }),
		);
		expect(result).toMatchObject({ decision: "continue" });
		expect((result as { reason?: string }).reason).toContain("ja-no-redundant-expression");
	});

	test("指摘がない自然な日本語なら空オブジェクトを返す", async () => {
		const dir = tempDir();
		const transcriptPath = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "教えて" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "作業を完了しました。変更したファイルはありません。" },
		]);
		const result = await handleStop(
			JSON.stringify({ transcriptPath, continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: dir }),
		);
		expect(result).toEqual({});
	});

	test("continuationActiveがtrueなら指摘があっても空オブジェクトを返す", async () => {
		const dir = tempDir();
		const transcriptPath = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "教えて" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "手順を確認することができます。生値です。" },
		]);
		const result = await handleStop(
			JSON.stringify({ transcriptPath, continuationActive: true, terminationReason: "NO_TOOL_CALL", cwd: dir }),
		);
		expect(result).toEqual({});
	});

	test("terminationReasonがNO_TOOL_CALL以外なら空オブジェクトを返す", async () => {
		const dir = tempDir();
		const transcriptPath = writeTranscript(dir, [
			{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "教えて" },
			{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "手順を確認することができます。" },
		]);
		for (const terminationReason of ["ERROR", "USER_CANCELED", "MAX_INVOCATIONS"]) {
			const result = await handleStop(
				JSON.stringify({ transcriptPath, continuationActive: false, terminationReason, cwd: dir }),
			);
			expect(result).toEqual({});
		}
	});

	test("制御応答のみ・日本語なし・transcriptPathなしの場合は空オブジェクトを返す", async () => {
		const dir = tempDir();
		for (const content of ["NO_REPLY", "HEARTBEAT_OK", "ROUTINE_OK blog-watch", "ROUTINE_OK 朝の点検", "Done."]) {
			const transcriptPath = writeTranscript(dir, [
				{ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "確認" },
				{ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content },
			]);
			const result = await handleStop(
				JSON.stringify({ transcriptPath, continuationActive: false, terminationReason: "NO_TOOL_CALL", cwd: dir }),
			);
			expect(result).toEqual({});
		}

		expect(await handleStop(JSON.stringify({ continuationActive: false, terminationReason: "NO_TOOL_CALL" }))).toEqual({});
		expect(
			await handleStop(
				JSON.stringify({ transcriptPath: join(dir, "not-found.jsonl"), continuationActive: false, terminationReason: "NO_TOOL_CALL" }),
			),
		).toEqual({});
	});
});
