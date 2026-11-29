#!/usr/bin/env bun
/**
 * pi用の日本語ライティングフック。Claude Code用のjapanese-writing-hook.tsと同じ検査をする。
 * pi拡張 ~/.pi/agent/extensions/japanese-writing-hooks.ts が、標準入力にJSONを渡して呼ぶ。
 *
 *   bun pi-writing-hook.ts prompt    # before_agent_start: { session_id } → { policy, pending }
 *   bun pi-writing-hook.ts stop      # agent_settled: { session_id, last_assistant_message, cwd } → 指摘をためる。何も出力しない
 *   bun pi-writing-hook.ts posttool  # tool_result(write|edit): { path, patch?, cwd } → noslopとtextlintの指摘
 *
 * piはNode上で拡張を動かし、textlint/ はBunの機能を使う。そのため拡張から読み込まず、Bunの別プロセスで動かす。
 */

import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	buildNgWordsPolicy,
	buildPromptContext,
	handleStop,
	popPending,
	textlintReport,
} from "./japanese-writing-hook";
import type { ChangedLines } from "./textlint/textlint";

export const PI_PENDING_DIR = join(tmpdir(), "pi-writing-hook");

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
	const sessionId = input.session_id;
	return {
		policy: buildPromptContext(ngWordsPolicy),
		pending: typeof sessionId === "string" && sessionId ? popPending(dir, sessionId) : undefined,
	};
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

	const noslop = spawnSync("noslop", ["hook", "file", path], { cwd: input.cwd, encoding: "utf8", timeout: 10_000 });
	const noslopReport = !noslop.error && noslop.status === 0 ? noslop.stdout.trim() : "";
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
		await handleStop(raw, PI_PENDING_DIR);
	} else if (mode === "posttool") {
		const report = await postToolReport(parse(raw));
		if (report) process.stdout.write(report);
	}
}
