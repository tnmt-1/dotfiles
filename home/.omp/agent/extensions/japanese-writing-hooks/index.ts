/**
 * omp用の日本語ライティングフック。Claude Code用の~/.agents/hooks/japanese-writing-hook.tsの関数を読み込んで使い、
 * ここはompの入出力への読み替えだけを持つ。piの~/.pi/agent/japanese-writing/hook.tsと同じ形。
 * ompはBunで拡張を動かすので、piと違って別プロセスにせず直接読み込む。
 *
 * - before_agent_start: 直訳造語の一覧とtextlintの方針をシステムプロンプトへ加える。
 *   Claude Code・piと同じく、セッションIDで半分のセッションだけに加え、効果を比べる。
 *   前の回答でためた指摘は、表示しないメッセージでモデルにだけ渡す
 * - session_stop: 最終回答をnoslopとtextlintで検査し、指摘をためる。書き直しは求めない
 * - tool_result(write|edit): 書き込んだファイルのnoslopの指摘と、書き換えた行のtextlintの指摘を渡す
 */

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	buildNgWordsPolicy,
	buildPromptContext,
	handleStop,
	popPending,
	prefaceEnabled,
	runNoslop,
	textlintReport,
} from "../../../../.agents/hooks/japanese-writing-hook";
import type { ChangedLines } from "../../../../.agents/hooks/textlint/textlint";

const PENDING_DIR = join(tmpdir(), "omp-writing-hook");
const CARRY_OVER_TYPE = "japanese-writing-carry-over";
const WRITE_TOOLS: Record<string, true> = { write: true, edit: true };
const ADDED_LINE = /^\+(\d+)\|/u;

function addedLines(diff: unknown): Set<number> {
	const lines = new Set<number>();
	if (typeof diff !== "string") return lines;
	for (const diffLine of diff.split("\n")) {
		const match = diffLine.match(ADDED_LINE);
		if (match) lines.add(Number(match[1]));
	}
	return lines;
}

interface EditFileResult {
	path?: unknown;
	diff?: unknown;
}

// write/editの結果から、書き換えたファイルと行を取り出す。editの入力にはpathがないので結果から取る。writeはファイル全体を対象にする
export function changedLinesFromToolResult(
	toolName: string,
	details: unknown,
	input: unknown,
	cwd: string,
): Map<string, ChangedLines> {
	const changed = new Map<string, ChangedLines>();
	const detail = (details ?? {}) as EditFileResult & { perFileResults?: EditFileResult[]; resolvedPath?: unknown };

	if (toolName === "write") {
		const inputPath = (input as { path?: unknown } | undefined)?.path;
		const path =
			typeof detail.resolvedPath === "string"
				? detail.resolvedPath
				: typeof inputPath === "string" && !inputPath.includes("://")
					? resolve(cwd, inputPath)
					: undefined;
		if (path) changed.set(path, "all");
		return changed;
	}

	if (toolName === "edit") {
		for (const file of detail.perFileResults ?? [detail]) {
			if (typeof file.path === "string") changed.set(file.path, addedLines(file.diff));
		}
	}
	return changed;
}

export default function japaneseWritingHooks(pi: ExtensionAPI) {
	// 最終回答の検査が終わる前に次の発言が来たら、検査の終わりを待ってから指摘を取り出す
	let stopCheck: Promise<void> = Promise.resolve();

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return;
		const sessionId = ctx.sessionManager.getSessionId();
		await stopCheck;
		const pending = popPending(PENDING_DIR, sessionId);
		const policy = prefaceEnabled(sessionId) ? buildPromptContext(await buildNgWordsPolicy()) : undefined;
		if (!policy && !pending) return;
		return {
			...(policy ? { systemPrompt: [...event.systemPrompt, policy] } : {}),
			...(pending ? { message: { customType: CARRY_OVER_TYPE, content: pending, display: false } } : {}),
		};
	});

	// 中断した実行ではsession_stopが動かないので、Claude CodeのStopと同じく検査しない
	pi.on("session_stop", (event, ctx) => {
		const last = event.last_assistant_message;
		if (last?.role !== "assistant") return;
		const text = last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		if (!text) return;
		const input = JSON.stringify({ session_id: ctx.sessionManager.getSessionId(), last_assistant_message: text, cwd: ctx.cwd });
		// noslopを同期で呼ぶので、session_stopを待たせないよう返したあとで検査を始める。
		// 検査が失敗したときは、piやClaude Codeと同じく指摘をためずに終える
		stopCheck = Bun.sleep(0)
			.then(() => handleStop(input, PENDING_DIR))
			.catch(() => {});
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || !WRITE_TOOLS[event.toolName]) return;

		const changedFiles = changedLinesFromToolResult(event.toolName, event.details, event.input, ctx.cwd);
		const reports = [...changedFiles.keys()].flatMap((path) => runNoslop(["hook", "file", path], ctx.cwd)?.trim() || []);
		const textlint = await textlintReport(changedFiles, ctx.cwd);
		if (textlint) reports.push(textlint);
		if (reports.length === 0) return;

		return { additionalContext: reports.join("\n\n") };
	});
}
