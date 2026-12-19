#!/usr/bin/env bun
/**
 * Antigravity用のメタ認知フック。piの拡張meta-cognitive-hooks.tsと同じ文を、同じ条件で会話へ注入する。
 *
 *   bun antigravity-metacog-hook.ts   # PreInvocation: 条件を満たしたら、metacog-prompt.mdの文をシステムメッセージで注入する
 *
 * PreInvocationはモデルを呼ぶ前のたびに動く。ユーザーの発言の後（invocationNumが0）も、
 * ツールの結果が返った後（1以上）も確かめるので、piのbefore_agent_startとturn_endの両方に当たる。
 *
 * 注入する条件はpiの拡張と同じ。
 * - 今の会話に注入した文がないとき。会話の最初と、コンパクション（transcriptのCHECKPOINT）の直後
 * - 前回の注入より後の会話が`REINJECT_AFTER_TOKENS`を超えたとき
 *
 * 会話はtranscript_full.jsonlから読み、なければtranscript.jsonlを読む。transcript.jsonlは長い本文を切り詰めて記録するため。
 * 止めるときは、hooks.jsonの"meta-cognitive"に"enabled": falseを書く。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const PROMPT = readFileSync(join(import.meta.dir, "metacog-prompt.md"), "utf8").trimEnd();

/** piの拡張と同じ値。見積もりもpiのestimateTokensと同じく、文字数÷4で数える。 */
export const REINJECT_AFTER_TOKENS = 20_000;

export interface TranscriptStep {
	type?: string;
	content?: unknown;
	thinking?: unknown;
	tool_calls?: unknown;
}

interface AgyInput {
	transcriptPath?: string;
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

function isInjection(step: TranscriptStep, prompt: string): boolean {
	return step.type === "SYSTEM_MESSAGE" && typeof step.content === "string" && step.content.includes(prompt);
}

function estimateTokens(step: TranscriptStep): number {
	let chars = 0;
	if (typeof step.content === "string") chars += step.content.length;
	if (typeof step.thinking === "string") chars += step.thinking.length;
	if (step.tool_calls !== undefined) chars += JSON.stringify(step.tool_calls).length;
	return Math.ceil(chars / 4);
}

/** 今の会話（最後のCHECKPOINTより後）で、最後に注入した文より後の量。注入した文がなければ`null`。 */
export function tokensSinceLastInjection(steps: readonly TranscriptStep[], prompt: string = PROMPT): number | null {
	const checkpoint = steps.findLastIndex((step) => step.type === "CHECKPOINT");
	const last = steps.findLastIndex((step) => isInjection(step, prompt));
	if (last === -1 || last < checkpoint) return null;
	return steps.slice(last + 1).reduce((sum, step) => sum + estimateTokens(step), 0);
}

export function decide(
	steps: readonly TranscriptStep[],
	prompt: string = PROMPT,
	threshold: number = REINJECT_AFTER_TOKENS,
): object {
	const since = tokensSinceLastInjection(steps, prompt);
	if (since !== null && since < threshold) return {};
	const count = steps.filter((step) => isInjection(step, prompt)).length + 1;
	return {
		injectSteps: [{ systemMessage: { systemMessage: prompt, metadata: { user_markdown: `🦉 metacog #${count}` } } }],
	};
}

function handlePreInvocation(raw: string): object {
	let input: AgyInput;
	try {
		input = JSON.parse(raw) as AgyInput;
	} catch {
		return {};
	}
	if (!input.transcriptPath) return {};
	const full = join(dirname(input.transcriptPath), "transcript_full.jsonl");
	return decide(readSteps(existsSync(full) ? full : input.transcriptPath));
}

if (import.meta.main) {
	process.stdout.write(JSON.stringify(handlePreInvocation(await Bun.stdin.text())));
}
