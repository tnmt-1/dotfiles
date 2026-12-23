#!/usr/bin/env bun
/**
 * Claude Code用のメタ認知フック。piの拡張meta-cognitive-hooks.tsと同じ文を、同じ条件で会話へ注入する。
 *
 *   bun claude-metacog-hook.ts   # UserPromptSubmitとPostToolBatch: 条件を満たしたら、metacog-prompt.mdの文を注入する
 *
 * UserPromptSubmitがpiのbefore_agent_start、PostToolBatchがturn_endに当たる。
 *
 * 注入する条件はpiの拡張と同じ。
 * - 今の会話に注入した文がないとき。セッションの最初と、コンパクション（会話記録のcompact_boundary）の直後
 * - 前回の注入より後の会話が`REINJECT_AFTER_TOKENS`を超えたとき
 *
 * 会話記録は100MB近くになることがあるので、末尾から読み、注入するかどうかが決まったところで読むのをやめる。
 * サブエージェントの会話は別のファイルに記録され、親の記録では量を判定できないので、対象にしない。
 * 止めるときは、~/.claude/settings.jsonの2つのイベントからこのフックを外す。
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const PROMPT = readFileSync(join(import.meta.dir, "metacog-prompt.md"), "utf8").trimEnd();

/** piの拡張と同じ値。見積もりもpiのestimateTokensと同じく、文字数÷4で数える。 */
export const REINJECT_AFTER_TOKENS = 40_000;

/** 画像1枚を文字数に換算した値。base64の長さで数えると、画像1枚で基準を超えてしまう。 */
const IMAGE_CHARS = 4_800;

const CHUNK_BYTES = 256 * 1024;
const NEWLINE = 0x0a;

interface ContentBlock {
	type?: string;
	text?: string;
	thinking?: string;
	input?: unknown;
	content?: unknown;
}

export interface TranscriptEntry {
	type?: string;
	subtype?: string;
	isSidechain?: boolean;
	message?: { content?: unknown };
	attachment?: { type?: string; content?: unknown };
}

interface HookInput {
	hook_event_name?: string;
	transcript_path?: string;
	agent_id?: string;
}

/** 会話記録を、最後の行から順に返す。 */
export function* readLinesBackward(path: string, chunkBytes: number = CHUNK_BYTES): Generator<string> {
	const fd = openSync(path, "r");
	try {
		let position = fstatSync(fd).size;
		// 行の途中で切れた部分。先頭側のチャンクほど前に置く
		let pending: Buffer[] = [];
		while (position > 0) {
			const size = Math.min(chunkBytes, position);
			position -= size;
			const chunk = Buffer.alloc(size);
			readSync(fd, chunk, 0, size, position);
			let end = size;
			for (let i = chunk.lastIndexOf(NEWLINE); i !== -1; i = i === 0 ? -1 : chunk.lastIndexOf(NEWLINE, i - 1)) {
				yield Buffer.concat([chunk.subarray(i + 1, end), ...pending]).toString("utf8");
				pending = [];
				end = i;
			}
			pending.unshift(chunk.subarray(0, end));
		}
		yield Buffer.concat(pending).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function parseEntry(line: string): TranscriptEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as TranscriptEntry;
	} catch {
		return null;
	}
}

function contentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	return content.reduce((sum: number, block: ContentBlock | string) => {
		if (typeof block === "string") return sum + block.length;
		if (block.type === "image") return sum + IMAGE_CHARS;
		const input = block.input === undefined ? 0 : JSON.stringify(block.input).length;
		return sum + (block.text?.length ?? 0) + (block.thinking?.length ?? 0) + input + contentChars(block.content);
	}, 0);
}

function entryChars(entry: TranscriptEntry): number {
	if (entry.type === "user" || entry.type === "assistant") return contentChars(entry.message?.content);
	if (entry.attachment?.type === "hook_additional_context") return contentChars(entry.attachment.content);
	return 0;
}

function isInjection(entry: TranscriptEntry, prompt: string): boolean {
	if (entry.attachment?.type !== "hook_additional_context") return false;
	const content = entry.attachment.content;
	const texts = Array.isArray(content) ? content : [content];
	return texts.some((text) => typeof text === "string" && text.includes(prompt));
}

/** 会話記録を末尾から見て、注入するかどうかを決める。 */
export function shouldInject(
	linesFromEnd: Iterable<string>,
	prompt: string = PROMPT,
	threshold: number = REINJECT_AFTER_TOKENS,
): boolean {
	let tokens = 0;
	for (const line of linesFromEnd) {
		const entry = parseEntry(line);
		if (!entry || entry.isSidechain) continue;
		if (isInjection(entry, prompt)) return false;
		if (entry.type === "system" && entry.subtype === "compact_boundary") return true;
		tokens += Math.ceil(entryChars(entry) / 4);
		if (tokens >= threshold) return true;
	}
	return true;
}

export function handle(raw: string): object {
	let input: HookInput;
	try {
		input = JSON.parse(raw) as HookInput;
	} catch {
		return {};
	}
	const event = input.hook_event_name;
	if (event !== "UserPromptSubmit" && event !== "PostToolBatch") return {};
	if (input.agent_id || !input.transcript_path) return {};

	let inject: boolean;
	try {
		inject = shouldInject(readLinesBackward(input.transcript_path));
	} catch {
		// 新しいセッションの最初の発言では、会話記録がまだない。作業の途中で読めないときは、毎回注入しないように見送る
		inject = event === "UserPromptSubmit";
	}
	if (!inject) return {};
	return {
		systemMessage: "🦉 metacog",
		hookSpecificOutput: { hookEventName: event, additionalContext: PROMPT },
	};
}

if (import.meta.main) {
	process.stdout.write(JSON.stringify(handle(await Bun.stdin.text())));
}
