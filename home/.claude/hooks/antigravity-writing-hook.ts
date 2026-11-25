#!/usr/bin/env bun
/**
 * Antigravity用の日本語ライティングフック。Claude Code用のjapanese-writing-hook.tsと同じ検査をする。
 *
 *   bun antigravity-writing-hook.ts session    # SessionStart: 直訳造語の一覧とtextlintの方針を注入する。
 *   bun antigravity-writing-hook.ts posttool   # PostToolUse: 書き込んだファイルを検査し、指摘をためる。
 *   bun antigravity-writing-hook.ts preinvoke  # PreInvocation: ためた指摘をシステムメッセージで渡す。
 *   bun antigravity-writing-hook.ts stop       # Stop: 最終回答をtextlintとnoslopで検査し、指摘があれば書き直しを求める。
 *
 * AntigravityのPostToolUseは出力をエージェントに渡せない（{}だけを返す）。
 * そのため指摘を会話ごとのファイルにため、次にモデルを呼ぶ前のPreInvocationで渡す。
 * Claude Codeは発言のたびに方針を注入するが、Antigravityの注入は会話に残るので、SessionStartで1回だけ注入する。
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	buildNgWordsPolicy,
	buildPromptContext,
	findNoslopIssues,
	hasUnclosedFence,
	textlintReport,
} from "./japanese-writing-hook";
import { type ChangedLines, lintChangedFile } from "./textlint/textlint";

const PENDING_DIR = join(tmpdir(), "antigravity-writing-hook");
const SEPARATOR = "\n\n";

interface AgyInput {
	conversationId?: string;
	cwd?: string;
	error?: string;
	toolCall?: { name?: string; args?: Record<string, unknown> };
}

// Antigravityは引数の値をJSONの文字列で渡すことがある（"\"/path\""）。その場合は元の値に戻す
function decodeArg(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!/^["[{]/u.test(trimmed)) return value;
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

// replace系はReplacementContent、Antigravity CLIのedit_fileはReplacementに置き換えた後の文字列が入る
const REPLACEMENT_KEYS: Record<string, true> = { ReplacementContent: true, Replacement: true };

function collectReplacements(value: unknown, out: string[]): void {
	const decoded = decodeArg(value);
	if (Array.isArray(decoded)) {
		for (const item of decoded) collectReplacements(item, out);
	} else if (decoded && typeof decoded === "object") {
		for (const [key, child] of Object.entries(decoded)) {
			if (REPLACEMENT_KEYS[key]) {
				const text = decodeArg(child);
				if (typeof text === "string" && text.length > 0) out.push(text);
			} else {
				collectReplacements(child, out);
			}
		}
	}
}

// 置き換えた後の文字列がファイルのどの行にあるかを、1始まりの行番号で返す
function linesOf(content: string, replacements: string[]): Set<number> {
	const lines = new Set<number>();
	for (const replacement of replacements) {
		const index = content.indexOf(replacement);
		if (index < 0) continue;
		const start = content.slice(0, index).split("\n").length;
		const count = replacement.replace(/\n$/u, "").split("\n").length;
		for (let line = start; line < start + count; line++) lines.add(line);
	}
	return lines;
}

// write_to_file・write_fileはファイル全体、replace系・edit_fileは置き換えた後の文字列がある行を返す。
// Antigravity 2.0・IDEのツールは引数TargetFile、Antigravity CLIのツールは引数Pathでファイルを受け取る
export function changedLinesFromAgyInput(input: AgyInput): Map<string, ChangedLines> {
	const changed = new Map<string, ChangedLines>();
	const name = input.toolCall?.name ?? "";
	const args = input.toolCall?.args ?? {};
	const path = decodeArg(args.TargetFile ?? args.Path);
	if (typeof path !== "string") return changed;

	if (name === "write_to_file" || name === "write_file") {
		changed.set(path, "all");
	} else if (name.endsWith("replace_file_content") || name === "edit_file") {
		const replacements: string[] = [];
		collectReplacements(args, replacements);
		let content: string;
		try {
			content = readFileSync(path, "utf8");
		} catch {
			return changed;
		}
		const lines = linesOf(content, replacements);
		if (lines.size > 0) changed.set(path, lines);
	}
	return changed;
}

function pendingPath(dir: string, conversationId: string): string {
	return join(dir, `${conversationId.replace(/[^\w-]/gu, "_")}.txt`);
}

export function pushPending(dir: string, conversationId: string, text: string): void {
	mkdirSync(dir, { recursive: true });
	const path = pendingPath(dir, conversationId);
	appendFileSync(path, existsSync(path) ? `${SEPARATOR}${text}` : text);
}

export function popPending(dir: string, conversationId: string): string | undefined {
	const path = pendingPath(dir, conversationId);
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, "utf8");
	rmSync(path, { force: true });
	return text.trim() ? text : undefined;
}

export function injectSystemMessage(text: string): { injectSteps: { systemMessage: { systemMessage: string } }[] } {
	return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

function noslopReport(path: string, cwd: string): string | undefined {
	const result = spawnSync("noslop", ["hook", "file", path], { cwd, encoding: "utf8", timeout: 10_000 });
	const out = result.status === 0 ? result.stdout.trim() : "";
	return out || undefined;
}

async function handlePostTool(raw: string): Promise<void> {
	let input: AgyInput;
	try {
		input = JSON.parse(raw) as AgyInput;
	} catch {
		return;
	}
	if (input.error || !input.conversationId) return;

	const changed = changedLinesFromAgyInput(input);
	if (changed.size === 0) return;
	const cwd = input.cwd ?? process.cwd();
	const reports = [...changed.keys()].map((path) => noslopReport(path, cwd));
	reports.push(await textlintReport(changed, cwd));
	const text = reports.filter(Boolean).join(SEPARATOR);
	if (text) pushPending(PENDING_DIR, input.conversationId, text);
}

function handlePreInvocation(raw: string): object {
	let input: AgyInput;
	try {
		input = JSON.parse(raw) as AgyInput;
	} catch {
		return {};
	}
	const text = input.conversationId ? popPending(PENDING_DIR, input.conversationId) : undefined;
	return text ? injectSystemMessage(text) : {};
}

interface TranscriptStep {
	step_index?: number;
	type?: string;
	content?: unknown;
	truncated_fields?: string[];
}

function readSteps(path: string): TranscriptStep[] {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	return raw.split("\n").flatMap((line) => {
		if (!line.trim()) return [];
		try {
			return [JSON.parse(line) as TranscriptStep];
		} catch {
			return [];
		}
	});
}

// transcript.jsonlは長い本文を切り詰めて記録するので、切り詰めた本文は同じディレクトリのtranscript_full.jsonlから読む
function fullContent(transcriptPath: string, step: TranscriptStep): string | undefined {
	const full = readSteps(join(dirname(transcriptPath), "transcript_full.jsonl")).find(
		(candidate) => candidate.step_index === step.step_index && candidate.type === step.type,
	);
	return typeof full?.content === "string" ? full.content : undefined;
}

// 今のターン（直近のUSER_INPUTより後）で、本文を持つ最後のPLANNER_RESPONSEを返す
export function readLastAssistantText(transcriptPath: string): string {
	const steps = readSteps(transcriptPath);
	for (let i = steps.length - 1; i >= 0; i--) {
		const step = steps[i];
		if (step.type === "USER_INPUT") return "";
		if (step.type !== "PLANNER_RESPONSE" || typeof step.content !== "string" || !step.content.trim()) continue;
		if (step.truncated_fields?.includes("content")) return fullContent(transcriptPath, step) ?? step.content;
		return step.content;
	}
	return "";
}

const JAPANESE_TEXT = /[\u3040-\u30ff\u3400-\u9fff]/u;
// 定時実行などで返す制御用の応答。本文ではないので検査しない
const CONTROL_REPLY = /^(?:NO_REPLY|HEARTBEAT_OK|ROUTINE_OK(?:[ \t].*)?)$/u;

interface StopInput {
	transcriptPath?: string;
	continuationActive?: boolean;
	terminationReason?: string;
	cwd?: string;
}

// 回答の本文をreply.mdに書き出し、textlintの文章用の設定で検査する。
// 一時ディレクトリをcwdにして、作業中のプロジェクトの.textlintrcではなく文章用の設定を使う
async function textlintReplyIssues(text: string): Promise<string[]> {
	const dir = mkdtempSync(join(tmpdir(), "agy-stop-"));
	try {
		const path = join(dir, "reply.md");
		writeFileSync(path, text);
		const issues = await lintChangedFile(path, "all", dir);
		return issues.map((issue) => `${issue.line}行目 ${issue.ruleId}: ${issue.message}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function safeNoslopIssues(text: string, cwd: string | undefined): string[] {
	try {
		return findNoslopIssues(text, cwd && existsSync(cwd) ? cwd : undefined);
	} catch {
		return [];
	}
}

// Stop: 今のターンの最終回答をtextlintとnoslopで検査し、指摘があれば1回だけ書き直しを求める
export async function handleStop(raw: string): Promise<object> {
	let input: StopInput;
	try {
		input = JSON.parse(raw) as StopInput;
	} catch {
		return {};
	}
	// このフックが求めた書き直しの後は再検査しない（無限ループを防ぐ）
	if (input.continuationActive === true) return {};
	if (input.terminationReason && input.terminationReason !== "NO_TOOL_CALL") return {};
	if (!input.transcriptPath) return {};

	const text = readLastAssistantText(input.transcriptPath).trim();
	if (!text || CONTROL_REPLY.test(text) || !JAPANESE_TEXT.test(text)) return {};

	const issues = [...(await textlintReplyIssues(text)), ...safeNoslopIssues(text, input.cwd)];
	if (hasUnclosedFence(text)) issues.unshift("コードフェンスが閉じていない");
	if (issues.length === 0) return {};

	return {
		decision: "continue",
		reason: `直前の回答の日本語に次の問題があります。この問題だけを直し、内容を増やさずに回答全体を書き直してください。書き直した回答には、検査の結果や直したことへの言及を含めないでください。\n${issues.map((issue) => `- ${issue}`).join("\n")}`,
	};
}

if (import.meta.main) {
	const mode = process.argv[2];
	const raw = await Bun.stdin.text();
	let output: object = {};
	if (mode === "session") {
		output = injectSystemMessage(buildPromptContext(await buildNgWordsPolicy()));
	} else if (mode === "posttool") {
		await handlePostTool(raw);
	} else if (mode === "preinvoke") {
		output = handlePreInvocation(raw);
	} else if (mode === "stop") {
		output = await handleStop(raw);
	} else {
		console.error(`unknown mode: ${mode ?? "(none)"} — use "session", "posttool", "preinvoke", or "stop"`);
		process.exit(1);
	}
	process.stdout.write(JSON.stringify(output));
}
