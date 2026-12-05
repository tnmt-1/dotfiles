#!/usr/bin/env bun
/**
 * pi用の日本語ライティングフック。検査の処理はClaude Code用の`~/.agents/hooks/japanese-writing-hook.ts`を読み込んで使い、
 * ここはpiの入出力への読み替えだけを持つ。
 * pi拡張`~/.pi/agent/extensions/japanese-writing-hooks.ts`が、標準入力にJSONを渡して呼ぶ。
 *
 *   bun hook.ts prompt    # before_agent_start: { session_id } → { policy, pending }
 *   bun hook.ts stop      # agent_settled: { session_id, last_assistant_message, cwd } → 指摘をためる。何も出力しない
 *   bun hook.ts posttool  # tool_result(write|edit): { path, patch?, cwd } → noslopとtextlintの指摘
 *
 * piはNode上で拡張を動かし、textlintはBunの機能を使う。そのため拡張から読み込まず、Bunの別プロセスで動かす。
 * 方針の注入はClaude Codeと同じく、セッションIDで半分のセッションだけに行い、効果を比べる。
 */

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	buildNgWordsPolicy,
	buildPromptContext,
	handleStop as handleSharedStop,
	popPending,
	prefaceEnabled,
	runNoslop,
	textlintReport,
} from "../../../.agents/hooks/japanese-writing-hook";
import type { ChangedLines } from "../../../.agents/hooks/textlint/textlint";

export const PI_PENDING_DIR = join(tmpdir(), "pi-writing-hook");

interface PromptOutput {
	policy: string;
	pending: string | undefined;
}

// 方針はシステムプロンプトへ、ためた指摘は次の発言に添えるため、分けて返す。渡した指摘は消す
export function piPromptContext(
	input: { session_id?: unknown },
	dir: string,
	ngWordsPolicy: string | undefined,
): PromptOutput {
	const sessionId = typeof input.session_id === "string" && input.session_id ? input.session_id : undefined;
	return {
		policy: !sessionId || prefaceEnabled(sessionId) ? buildPromptContext(ngWordsPolicy) : "",
		pending: sessionId ? popPending(dir, sessionId) : undefined,
	};
}

// 最終回答を検査し、指摘をセッションごとにためる。入力の形はClaude CodeのStopと同じ
export function handleStop(raw: string, dir: string = PI_PENDING_DIR, statsPath?: string): Promise<void> {
	return handleSharedStop(raw, dir, statsPath);
}

// unified patch(editの結果のdetails.patch)から、追加した行の番号を新しいファイルの行番号で返す
export function addedLinesFromPatch(patch: string): Set<number> {
	const lines = new Set<number>();
	let line: number | undefined;
	for (const patchLine of patch.split("\n")) {
		const hunk = patchLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u);
		if (hunk) {
			line = Number(hunk[1]);
			continue;
		}
		if (line === undefined || patchLine.startsWith("\\")) continue;
		if (patchLine.startsWith("-")) continue;
		if (patchLine.startsWith("+")) lines.add(line);
		line++;
	}
	return lines;
}

interface PostToolInput {
	path?: unknown;
	patch?: unknown;
	cwd?: unknown;
}

// 書き込んだファイルをnoslopで、書き換えた行をtextlintで検査する。patchがなければファイル全体を検査する
async function postToolReport(input: PostToolInput): Promise<string | undefined> {
	if (typeof input.path !== "string" || typeof input.cwd !== "string") return undefined;
	const path = resolve(input.cwd, input.path);
	const changed: ChangedLines = typeof input.patch === "string" ? addedLinesFromPatch(input.patch) : "all";

	const noslopReport = runNoslop(["hook", "file", path], input.cwd)?.trim();
	const textlint = await textlintReport(new Map([[path, changed]]), input.cwd);
	return [noslopReport, textlint].filter(Boolean).join("\n\n") || undefined;
}

function parse<T>(raw: string): T {
	try {
		return JSON.parse(raw) as T;
	} catch {
		return {} as T;
	}
}

if (import.meta.main) {
	const mode = process.argv[2];
	const raw = await Bun.stdin.text();
	if (mode === "prompt") {
		console.log(JSON.stringify(piPromptContext(parse(raw), PI_PENDING_DIR, await buildNgWordsPolicy())));
	} else if (mode === "stop") {
		await handleStop(raw);
	} else if (mode === "posttool") {
		const report = await postToolReport(parse(raw));
		if (report) process.stdout.write(report);
	}
}
