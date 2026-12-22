#!/usr/bin/env bun
/**
 * Claude Code用 日本語ライティングフック。piの ~/.pi/agent/japanese-writing/hook.ts、Antigravityの antigravity-writing-hook.ts、
 * ompの ~/.omp/agent/extensions/japanese-writing-hooks/index.ts も、ここの関数を読み込んで使う。
 *
 * 文体の方針はAGENTS.md(~/.claude/CLAUDE.md)に書き、このフックは次だけを受け持つ:
 *
 *   bun japanese-writing-hook.ts prompt    # UserPromptSubmit: 直訳造語の一覧とtextlintの方針をコンテキストに注入
 *   bun japanese-writing-hook.ts stop      # Stop: 最終回答をnoslopとtextlintで検査し、重い指摘を次のpromptで渡すためにためる
 *   bun japanese-writing-hook.ts posttool  # PostToolUse(Write|Edit): 書き込んだファイルの指摘をnoslopとtextlintから渡す
 *   bun japanese-writing-hook.ts stats     # 方針の注入ありとなしで、回答の指摘件数を比べる
 *
 * 方針の注入（直訳造語の一覧とtextlintの方針）は、セッションIDで半分のセッションだけに行う。
 * Stopは回答ごとの指摘件数をSTATS_PATHに記録し、statsで注入の効果を比べる。
 *
 * textlintの検査は、隣の textlint/ にある。textlintとプラグインは textlint/node_modules に入れる（cd textlint && bun install）。
 *
 * 直訳造語の辞書はnoslopのユーザー設定 ~/.config/noslop/config.toml にある。
 * idがJAで始まる[[custom]]のnameがNG語、hintが言い換え。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ChangedLines, type LintIssue, lintChangedFile, lintProseText } from "./textlint/textlint";

const NOSLOP_CONFIG_PATH = join(homedir(), ".config", "noslop", "config.toml");
const NG_WORD_RULE_PREFIX = "JA";
const JAPANESE_TEXT = /[\u3040-\u30ff\u3400-\u9fff]/u;
// \u5b9a\u6642\u5b9f\u884c\u306a\u3069\u3067\u8fd4\u3059\u5236\u5fa1\u7528\u306e\u5fdc\u7b54\u3002\u672c\u6587\u3067\u306f\u306a\u3044\u306e\u3067\u691c\u67fb\u3057\u306a\u3044
export const CONTROL_REPLY = /^(?:NO_REPLY|HEARTBEAT_OK|ROUTINE_OK(?:[ \t].*)?)$/u;
const CLAUDE_PENDING_DIR = join(tmpdir(), "claude-writing-hook");
const SEPARATOR = "\n\n";
// テストでは JAPANESE_WRITING_STATS_PATH で保存先を変える
const STATS_PATH = process.env.JAPANESE_WRITING_STATS_PATH ?? join(homedir(), ".local", "state", "claude-writing-hook", "stats.jsonl");

// 方針の注入の効果を比べるため、セッションIDから注入するかどうかを決める。同じセッションでは常に同じ結果になる
export function prefaceEnabled(sessionId: string): boolean {
	let sum = 0;
	for (const char of sessionId) sum += char.codePointAt(0) ?? 0;
	return sum % 2 === 0;
}

// \u6b21\u306e\u30bf\u30fc\u30f3\u3078\u6e21\u3059\u6307\u6458\u3092\u3001\u30bb\u30c3\u30b7\u30e7\u30f3\uff08\u4f1a\u8a71\uff09\u3054\u3068\u306e\u30d5\u30a1\u30a4\u30eb\u306b\u305f\u3081\u308b
function pendingPath(dir: string, sessionId: string): string {
	return join(dir, `${sessionId.replace(/[^\w-]/gu, "_")}.txt`);
}

export function pushPending(dir: string, sessionId: string, text: string): void {
	mkdirSync(dir, { recursive: true });
	const path = pendingPath(dir, sessionId);
	appendFileSync(path, existsSync(path) ? `${SEPARATOR}${text}` : text);
}

export function popPending(dir: string, sessionId: string): string | undefined {
	const path = pendingPath(dir, sessionId);
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, "utf8");
	rmSync(path, { force: true });
	return text.trim() ? text : undefined;
}

// \u524d\u306e\u56de\u7b54\u306e\u6307\u6458\u3092\u3001\u6b21\u306e\u30bf\u30fc\u30f3\u3067\u30e2\u30c7\u30eb\u306b\u3060\u3051\u6e21\u3059\u6587\u9762\u306b\u3059\u308b
export function buildCarryOverContext(issues: string[]): string {
	return `## \u524d\u306e\u56de\u7b54\u3067\u898b\u3064\u304b\u3063\u305f\u65e5\u672c\u8a9e\u306e\u6307\u6458\n\n\u524d\u306e\u56de\u7b54\u306f\u66f8\u304d\u76f4\u3055\u305a\u3001\u30e6\u30fc\u30b6\u30fc\u306b\u3082\u3053\u306e\u6307\u6458\u306b\u89e6\u308c\u305a\u3001\u3053\u306e\u56de\u7b54\u304b\u3089\u76f4\u3059\u3002\n${issues.map((issue) => `- ${issue}`).join("\n")}`;
}

interface NoslopCustomRule {
	id?: string;
	name?: string;
	hint?: string;
}

export async function buildNgWordsPolicy(): Promise<string | undefined> {
	let config: { custom?: NoslopCustomRule[] };
	try {
		config = Bun.TOML.parse(await Bun.file(NOSLOP_CONFIG_PATH).text()) as { custom?: NoslopCustomRule[] };
	} catch {
		return undefined;
	}

	const lines = (config.custom ?? []).flatMap((rule) =>
		rule.id?.startsWith(NG_WORD_RULE_PREFIX) && rule.name && rule.hint ? [`- 「${rule.name}」→ ${rule.hint}`] : [],
	);
	if (lines.length === 0) return undefined;
	return `## 直訳造語\n\n次の語は英語の直訳から作った造語なので使わず、右の言い換えを使う。\n\n${lines.join("\n")}\n`;
}

export function hasUnclosedFence(text: string): boolean {
	let fenceChar: string | undefined;
	let fenceLength = 0;

	for (const line of text.split("\n")) {
		const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
		if (!match) continue;

		const marker = match[1];
		if (fenceChar === undefined) {
			fenceChar = marker[0];
			fenceLength = marker.length;
		} else if (marker[0] === fenceChar && marker.length >= fenceLength && /^\s*$/u.test(match[2])) {
			fenceChar = undefined;
		}
	}

	return fenceChar !== undefined;
}

export function runNoslop(args: string[], cwd: string | undefined, input?: string): string | undefined {
	const stdin = input === undefined ? "ignore" : Buffer.from(input);
	const result = Bun.spawnSync(["noslop", ...args], { cwd, stdin, timeout: 10_000 });
	if (!result.success) return undefined;
	return result.stdout.toString();
}

// 回答を書き直させる指摘。R14(文・段落の重複)は重大度がinfoでも対象にする
const BLOCKING_SEVERITIES: Record<string, true> = { warning: true, error: true };
const ALWAYS_BLOCKING_RULES: Record<string, true> = { R14: true };

interface BriefReport {
	files: {
		rules: { ruleId: string; title: string; maxSeverity: string; hint: string | null }[];
		occurrences: { ruleId: string; message: string }[];
	}[];
}

export function findNoslopIssues(text: string, cwd: string | undefined): string[] {
	const stdout = runNoslop(
		["check", "-", "--stdin-filename", "reply.md", "--report", "brief", "--format", "json", "--include", "lists,tables"],
		cwd,
		text,
	);
	if (!stdout) return [];

	const issues: string[] = [];
	for (const file of (JSON.parse(stdout) as BriefReport).files) {
		for (const rule of file.rules) {
			if (!BLOCKING_SEVERITIES[rule.maxSeverity] && !ALWAYS_BLOCKING_RULES[rule.ruleId]) continue;
			const messages = [
				...new Set(
					file.occurrences
						.filter((occurrence) => occurrence.ruleId === rule.ruleId)
						.map((occurrence) => occurrence.message),
				),
			];
			const hint = rule.hint ? `。直し方: ${rule.hint}` : "";
			issues.push(`${rule.ruleId} ${rule.title}: ${messages.join(" / ")}${hint}`);
		}
	}
	return issues;
}

// 返答のtextlintの指摘を渡すときの上限。ルール、行番号、メッセージの種類が多いときは残りを件数だけにする
const MAX_TEXTLINT_RULES = 8;
const MAX_TEXTLINT_LINES = 5;
const MAX_TEXTLINT_MESSAGES = 3;

// 同じルールの指摘を1行にまとめ、件数の多いルールから順に並べる
export function formatTextlintIssues(issues: LintIssue[]): string[] {
	const byRule = new Map<string, LintIssue[]>();
	for (const issue of issues) {
		const list = byRule.get(issue.ruleId) ?? [];
		list.push(issue);
		byRule.set(issue.ruleId, list);
	}

	const rules = [...byRule].sort((a, b) => b[1].length - a[1].length);
	const lines = rules.slice(0, MAX_TEXTLINT_RULES).map(([ruleId, ruleIssues]) => {
		const lineNumbers = [...new Set(ruleIssues.map((issue) => issue.line))].sort((a, b) => a - b);
		const moreLines = lineNumbers.length > MAX_TEXTLINT_LINES ? " ほか" : "";
		const shownLines = lineNumbers.slice(0, MAX_TEXTLINT_LINES).join(", ") + moreLines;
		const messages = [...new Set(ruleIssues.map((issue) => issue.message))];
		const restMessages = messages.length - MAX_TEXTLINT_MESSAGES;
		const moreMessages = restMessages > 0 ? ` ほか${restMessages}種類` : "";
		const shownMessages = messages.slice(0, MAX_TEXTLINT_MESSAGES).join(" / ") + moreMessages;
		return `textlint ${ruleId}（${ruleIssues.length}件、行 ${shownLines}）: ${shownMessages}`;
	});

	const rest = rules.slice(MAX_TEXTLINT_RULES);
	if (rest.length > 0) {
		const count = rest.reduce((sum, [, ruleIssues]) => sum + ruleIssues.length, 0);
		lines.push(`textlint ほか${rest.length}ルール（${count}件）。`);
	}
	return lines;
}

interface HookInput {
	cwd?: string;
	prompt?: string;
	session_id?: string;
	last_assistant_message?: string;
	transcript_path?: string;
}

interface TranscriptEntry {
	type?: string;
	isSidechain?: boolean;
	message?: { content?: { type?: string; text?: string }[] };
}

// Claude Codeのtranscript(JSONL)から、直近のassistantメッセージ本文を取り出す
async function readLastAssistantText(transcriptPath: string): Promise<string> {
	let raw: string;
	try {
		raw = await Bun.file(transcriptPath).text();
	} catch {
		return "";
	}

	const lines = raw.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trim();
		if (!line) continue;

		let entry: TranscriptEntry;
		try {
			entry = JSON.parse(line) as TranscriptEntry;
		} catch {
			continue;
		}

		if (entry.type !== "assistant" || entry.isSidechain === true) continue;
		const content = entry.message?.content;
		if (!Array.isArray(content)) continue;

		const text = content.flatMap((part) => (part?.type === "text" && part.text ? [part.text] : [])).join("\n");
		if (text.trim()) return text;
	}

	return "";
}

// textlintでよく指摘され、文で説明できるルールだけを事前に指示する
const TEXTLINT_POLICY = `## 日本語の表記(textlintで検査する)

日本語の文章は、書いたあとにtextlintで検査される。次の書き方は指摘されるので、最初から避ける。

- 「することができる」「することが可能」と書かず、「できる」と書く(冗長な表現)
- 一文の中で同じ助詞(は、に、が、を)を2回使わない。文を分けるか、言い換える
- 二重否定(「〜しないわけではない」など)を使わない
- ら抜き言葉(「見れる」「来れる」など)を使わない
- 全角文字と半角文字の間にスペースを入れない(「test 環境」ではなく「test環境」)
- 1文を100字以内にする。長くなったら文を分ける
- コロンは全角を使わず、半角のコロンと空白で書く(「例: 」)。見出しや、見出し代わりの行の末尾にはコロンを付けない
`;

export function buildPromptContext(ngWordsPolicy: string | undefined): string {
	return [ngWordsPolicy, TEXTLINT_POLICY].filter(Boolean).join("\n");
}

// 発言のたびの方針に、前の回答でためた指摘があれば加える。渡した指摘は消す
export function promptSubmitContext(raw: string, dir: string, ngWordsPolicy: string | undefined): string {
	let sessionId: unknown;
	try {
		sessionId = (JSON.parse(raw) as { session_id?: unknown }).session_id;
	} catch {
		sessionId = undefined;
	}
	const hasSession = typeof sessionId === "string" && sessionId !== "";
	const pending = hasSession ? popPending(dir, sessionId as string) : undefined;
	const preface = !hasSession || prefaceEnabled(sessionId as string) ? buildPromptContext(ngWordsPolicy) : undefined;
	return [preface, pending].filter(Boolean).join("\n");
}

async function handlePromptSubmit(raw: string): Promise<void> {
	console.log(
		JSON.stringify({
			suppressOutput: true,
			hookSpecificOutput: {
				hookEventName: "UserPromptSubmit",
				additionalContext: promptSubmitContext(raw, CLAUDE_PENDING_DIR, await buildNgWordsPolicy()),
			},
		}),
	);
}

// Stop: 最終回答を検査し、指摘をセッションごとにためる。書き直しは求めず、何も出力しない（D-0876）。
// ためた指摘は次のUserPromptSubmitでpromptSubmitContextが渡す
export async function handleStop(raw: string, dir: string = CLAUDE_PENDING_DIR, statsPath: string = STATS_PATH): Promise<void> {
	let input: HookInput;
	try {
		input = JSON.parse(raw) as HookInput;
	} catch {
		return;
	}
	if (typeof input.session_id !== "string" || !input.session_id) return;

	// Stop時点ではトランスクリプトへの書き込みが間に合わず、1つ前の回答を読むことがある。
	// 入力に含まれる last_assistant_message を優先する。
	const text =
		typeof input.last_assistant_message === "string"
			? input.last_assistant_message
			: input.transcript_path
				? await readLastAssistantText(input.transcript_path)
				: "";
	if (!JAPANESE_TEXT.test(text) || CONTROL_REPLY.test(text.trim())) return;

	const noslopIssues = findNoslopIssues(text, input.cwd);
	const textlintIssues = await lintProseText(text);
	recordStats(statsPath, {
		ts: new Date().toISOString(),
		session: input.session_id,
		preface: prefaceEnabled(input.session_id),
		chars: text.length,
		noslop: noslopIssues.length,
		textlint: textlintIssues.length,
	});
	const issues = [...noslopIssues, ...formatTextlintIssues(textlintIssues)];
	if (hasUnclosedFence(text)) issues.unshift("コードフェンスが閉じていない");
	if (issues.length === 0) return;

	pushPending(dir, input.session_id, buildCarryOverContext(issues));
}

export interface StatsRecord {
	ts: string;
	session: string;
	preface: boolean;
	chars: number;
	noslop: number;
	textlint: number;
}

function recordStats(path: string, record: StatsRecord): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(record)}\n`);
}

// 注入ありとなしで、回答数・セッション数・1000字あたりの指摘件数を並べる
export function summarizeStats(records: StatsRecord[]): string {
	const rows = [true, false].map((preface) => {
		const group = records.filter((record) => record.preface === preface);
		const chars = group.reduce((total, record) => total + record.chars, 0);
		const per1000 = (key: "noslop" | "textlint") =>
			chars === 0 ? "-" : ((group.reduce((total, record) => total + record[key], 0) / chars) * 1000).toFixed(2);
		const sessions = new Set(group.map((record) => record.session)).size;
		return `${preface ? "注入あり" : "注入なし"}\t${group.length}\t${sessions}\t${per1000("noslop")}\t${per1000("textlint")}`;
	});
	return ["群\t回答数\tセッション数\tnoslop/1000字\ttextlint/1000字", ...rows].join("\n");
}

interface PostToolInput {
	tool_name?: string;
	tool_input?: { file_path?: unknown };
	tool_response?: { structuredPatch?: { newStart: number; lines: string[] }[] };
	cwd?: string;
}

// Writeはファイル全体、Edit・MultiEditはstructuredPatchで追加した行を、新しいファイルの行番号で返す
export function changedLinesFromHookInput(input: PostToolInput): Map<string, ChangedLines> {
	const changed = new Map<string, ChangedLines>();
	const path = input.tool_input?.file_path;
	if (typeof path !== "string") return changed;

	if (input.tool_name === "Write") {
		changed.set(path, "all");
	} else if (input.tool_name === "Edit" || input.tool_name === "MultiEdit") {
		const patch = input.tool_response?.structuredPatch;
		if (!Array.isArray(patch)) return changed;
		const lines = new Set<number>();
		for (const hunk of patch) {
			let line = hunk.newStart;
			for (const patchLine of hunk.lines) {
				if (patchLine.startsWith("-")) continue;
				if (patchLine.startsWith("+")) lines.add(line);
				line++;
			}
		}
		changed.set(path, lines);
	}
	return changed;
}

export async function textlintReport(changedFiles: Map<string, ChangedLines>, cwd: string): Promise<string | undefined> {
	if (changedFiles.size === 0) return undefined;
	const lines: string[] = [];
	for (const [path, changed] of changedFiles) {
		for (const issue of await lintChangedFile(path, changed, cwd)) {
			lines.push(`- ${path}:${issue.line} ${issue.ruleId}: ${issue.message}`);
		}
	}
	return lines.length > 0 ? `textlintの指摘（今回書き換えた行）:\n${lines.join("\n")}` : undefined;
}

// noslopの出力(hookSpecificOutputのJSON)に、textlintの指摘を加えて1つのadditionalContextにする
export function mergePostToolContext(noslopStdout: string | undefined, textlint: string | undefined): string | undefined {
	const noslop = noslopStdout?.trim() ? noslopStdout : undefined;
	if (!textlint) return noslop;

	let context: string | undefined;
	if (noslop) {
		try {
			context = (JSON.parse(noslop) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput
				?.additionalContext;
		} catch {
			context = undefined;
		}
	}
	return JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PostToolUse",
			additionalContext: [context, textlint].filter(Boolean).join("\n\n"),
		},
	});
}

// noslop hook claude-code とtextlintで、書き込んだファイルの変わった行を検査し、指摘をadditionalContextで返す
async function handlePostTool(raw: string): Promise<void> {
	const noslopStdout = runNoslop(["hook", "claude-code"], undefined, raw);
	let input: PostToolInput;
	try {
		input = JSON.parse(raw) as PostToolInput;
	} catch {
		input = {};
	}
	const textlint = await textlintReport(changedLinesFromHookInput(input), input.cwd ?? process.cwd());
	const output = mergePostToolContext(noslopStdout, textlint);
	if (output) process.stdout.write(output);
}

if (import.meta.main) {
	// pi (claude-bridge) 経由では pi 拡張が同じ処理をするので何もしない
	if (process.env.PI_CODING_AGENT) process.exit(0);

	const mode = process.argv[2];
	if (mode === "prompt") {
		await handlePromptSubmit(await Bun.stdin.text());
	} else if (mode === "stop") {
		await handleStop(await Bun.stdin.text());
	} else if (mode === "posttool") {
		await handlePostTool(await Bun.stdin.text());
	} else if (mode === "stats") {
		const lines = existsSync(STATS_PATH) ? readFileSync(STATS_PATH, "utf8").split("\n").filter(Boolean) : [];
		console.log(summarizeStats(lines.map((line) => JSON.parse(line) as StatsRecord)));
	} else {
		console.error(`unknown mode: ${mode ?? "(none)"} — use "prompt", "stop", "posttool", or "stats"`);
		process.exit(1);
	}
}
