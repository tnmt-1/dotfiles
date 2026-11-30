#!/usr/bin/env bun
/**
 * pi用の日本語ライティングフック。Claude Code用の ~/.agents/hooks/japanese-writing-hook.ts と同じ検査をする。
 * Claude Code用のファイルを変えてもpi用が変わらないよう、読み込まずに処理を複製している。
 * pi拡張 ~/.pi/agent/extensions/japanese-writing-hooks.ts が、標準入力にJSONを渡して呼ぶ。
 *
 *   bun hook.ts prompt    # before_agent_start: { session_id } → { policy, pending }
 *   bun hook.ts stop      # agent_settled: { session_id, last_assistant_message, cwd } → 指摘をためる。何も出力しない
 *   bun hook.ts posttool  # tool_result(write|edit): { path, patch?, cwd } → noslopとtextlintの指摘
 *
 * piはNode上で拡張を動かし、隣の textlint/ はBunの機能を使う。そのため拡張から読み込まず、Bunの別プロセスで動かす。
 * textlintとプラグインは textlint/node_modules に入れる（cd textlint && bun install）。
 *
 * 直訳造語の辞書はnoslopのユーザー設定 ~/.config/noslop/config.toml にある。
 * idがJAで始まる[[custom]]のnameがNG語、hintが言い換え。
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type ChangedLines, type LintIssue, lintChangedFile, lintProseText } from "./textlint/textlint";

const NOSLOP_CONFIG_PATH = join(homedir(), ".config", "noslop", "config.toml");
const NG_WORD_RULE_PREFIX = "JA";
const JAPANESE_TEXT = /[\u3040-\u30ff\u3400-\u9fff]/u;
// 定時実行などで返す制御用の応答。本文ではないので検査しない
const CONTROL_REPLY = /^(?:NO_REPLY|HEARTBEAT_OK|ROUTINE_OK(?:[ \t].*)?)$/u;
const SEPARATOR = "\n\n";

export const PI_PENDING_DIR = join(tmpdir(), "pi-writing-hook");

// 次のターンへ渡す指摘を、セッションごとのファイルにためる
function pendingPath(dir: string, sessionId: string): string {
	return join(dir, `${sessionId.replace(/[^\w-]/gu, "_")}.txt`);
}

export function pushPending(dir: string, sessionId: string, text: string): void {
	mkdirSync(dir, { recursive: true });
	const path = pendingPath(dir, sessionId);
	appendFileSync(path, existsSync(path) ? `${SEPARATOR}${text}` : text);
}

function popPending(dir: string, sessionId: string): string | undefined {
	const path = pendingPath(dir, sessionId);
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, "utf8");
	rmSync(path, { force: true });
	return text.trim() ? text : undefined;
}

// 前の回答の指摘を、次のターンでモデルにだけ渡す文面にする
function buildCarryOverContext(issues: string[]): string {
	return `## 前の回答で見つかった日本語の指摘\n\n前の回答は書き直さず、ユーザーにもこの指摘に触れず、この回答から直す。\n${issues.map((issue) => `- ${issue}`).join("\n")}`;
}

interface NoslopCustomRule {
	id?: string;
	name?: string;
	hint?: string;
}

async function buildNgWordsPolicy(): Promise<string | undefined> {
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

function hasUnclosedFence(text: string): boolean {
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

function runNoslop(args: string[], cwd: string | undefined, input?: string): string | undefined {
	const result = spawnSync("noslop", args, { cwd, input, encoding: "utf8", timeout: 10_000 });
	if (result.error || result.status !== 0) return undefined;
	return result.stdout;
}

// 次のターンへ渡す指摘。R14(文・段落の重複)は重大度がinfoでも対象にする
const BLOCKING_SEVERITIES: Record<string, true> = { warning: true, error: true };
const ALWAYS_BLOCKING_RULES: Record<string, true> = { R14: true };

interface BriefReport {
	files: {
		rules: { ruleId: string; title: string; maxSeverity: string; hint: string | null }[];
		occurrences: { ruleId: string; message: string }[];
	}[];
}

function findNoslopIssues(text: string, cwd: string | undefined): string[] {
	const stdout = runNoslop(
		[
			"check",
			"-",
			"--stdin-filename",
			"reply.md",
			"--report",
			"brief",
			"--format",
			"json",
			"--include",
			"lists,tables",
		],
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

// textlintでよく指摘され、文で説明できるルールだけを事前に指示する。Claude Code用と同じ内容にする
const TEXTLINT_POLICY = `## 日本語の表記(textlintで検査する)

日本語の文章は、書いたあとにtextlintで検査される。次の書き方は指摘されるので、最初から避ける。

- 「することができる」「することが可能」と書かず、「できる」と書く(冗長な表現)
- 一文の中で同じ助詞(は、に、が、を)を2回使わない。文を分けるか、言い換える
- 二重否定(「〜しないわけではない」など)を使わない
- ら抜き言葉(「見れる」「来れる」など)を使わない
- 全角文字と半角文字の間にスペースを入れない(「test 環境」ではなく「test環境」)
- 「思います」「かもしれない」などの弱い表現を使わず、言い切る
- 1文を100字以内にする。長くなったら文を分ける
- コロンは全角を使わず、半角のコロンと空白で書く(「例: 」)。見出しや、見出し代わりの行の末尾にはコロンを付けない
`;

export function buildPromptContext(ngWordsPolicy: string | undefined): string {
	return [ngWordsPolicy, TEXTLINT_POLICY].filter(Boolean).join("\n");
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

interface StopInput {
	cwd?: string;
	session_id?: string;
	last_assistant_message?: string;
}

// 最終回答を検査し、指摘をセッションごとにためる。書き直しは求めず、何も出力しない。
// ためた指摘は次のpromptでpiPromptContextが渡す
export async function handleStop(raw: string, dir: string = PI_PENDING_DIR): Promise<void> {
	let input: StopInput;
	try {
		input = JSON.parse(raw) as StopInput;
	} catch {
		return;
	}
	if (typeof input.session_id !== "string" || !input.session_id) return;

	const text = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
	if (!JAPANESE_TEXT.test(text) || CONTROL_REPLY.test(text.trim())) return;

	const issues = [...findNoslopIssues(text, input.cwd), ...formatTextlintIssues(await lintProseText(text))];
	if (hasUnclosedFence(text)) issues.unshift("コードフェンスが閉じていない");
	if (issues.length === 0) return;

	pushPending(dir, input.session_id, buildCarryOverContext(issues));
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

export async function textlintReport(
	changedFiles: Map<string, ChangedLines>,
	cwd: string,
): Promise<string | undefined> {
	if (changedFiles.size === 0) return undefined;
	const lines: string[] = [];
	for (const [path, changed] of changedFiles) {
		for (const issue of await lintChangedFile(path, changed, cwd)) {
			lines.push(`- ${path}:${issue.line} ${issue.ruleId}: ${issue.message}`);
		}
	}
	return lines.length > 0 ? `textlintの指摘（今回書き換えた行）:\n${lines.join("\n")}` : undefined;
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
