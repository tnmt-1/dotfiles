/**
 * Meta-Cognitive Hooks（omp版）
 *
 * 元ツイート: Solは「メタ認知を意識して過去のバイアスに引っ張られずに作業を複数回自己監査すること」
 * という感じに、メタ認知をプロンプトに直接ぶち込んだらだいぶFableっぽくなる
 *
 * piの拡張~/.pi/agent/extensions/meta-cognitive-hooks.tsをompへ移したもの。コードは共有せず、ompの拡張として独立させている。
 * 自己点検・影響範囲・回答の姿勢の3節を、カスタムメッセージとして会話へ注入する。
 * 文は~/.agents/hooks/metacog-prompt.mdにあり、piの拡張とAntigravity用のantigravity-metacog-hook.tsも同じ文を使う。
 * システムプロンプトを書き換えるとプロンプトキャッシュが外れるので、会話のメッセージにしている。
 *
 * 注入するタイミングは、ターン数ではなく会話の増えた量で決める。
 * 注入した文が会話全体に占める割合が小さくなるほど、モデルが忘れやすくなると考えたため。
 * - 今の会話に注入した文がないとき。セッションの最初と、コンパクションで要約されて消えた直後
 * - 前回の注入より後のメッセージが`REINJECT_AFTER_TOKENS`を超えたとき
 *
 * 確かめる場所は2つ。
 * - ユーザーの発言で作業を始める前（before_agent_start）
 * - 作業の途中、ツールの結果が返ってモデルへ次のリクエストを送る前（turn_end）
 *
 * ompのturn_endは記録を返せない。そこで`pi.sendMessage`の`deliverAs: "aside"`を使い、次のリクエストの前に入れる。
 * ompはturn_endの処理を待たないので、間に合わなければ1ターン遅れて入る。入るまでは次を積まない。
 *
 * コマンド:
 *   /metacog        → 次の確認で注入する
 *   /metacog status → 現在の状態を表示
 *   /metacog off    → 自動注入を一時停止
 *   /metacog on     → 自動注入を再開
 *
 * 表示: piは記録（appendEntry）を別に残して🦉の1行を出すが、ompには記録を描く口がない。
 * そこで注入したメッセージを画面に出し（`display: true`）、描き方を🦉の1行に差し替えて本文は出さない。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildSessionContext, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate } from "@oh-my-pi/pi-tui/text/width";

const METACOG_PROMPT = readFileSync(join(homedir(), ".agents/hooks/metacog-prompt.md"), "utf8").trimEnd();

const CUSTOM_TYPE = "metacog";

/**
 * 前回の注入より後のメッセージが、この量を超えたら入れ直す。
 * piの拡張と同じ値で、量はpiのestimateTokensと同じく文字数÷4で見積もる。
 * 日本語が多い会話では、実際のトークン数はこの見積もりの約2倍になる。
 * 2026-11〜12のompのセッション628件で試算すると、注入の合計は2万で2008回、4万で1249回、6万で987回になる。
 * 2万は多すぎ、6万では2万を超える長めのセッションでも約5割が最初の1回だけで終わるので、4万にした。
 */
export const REINJECT_AFTER_TOKENS = 40_000;

interface MetacogDetails {
	count: number;
}

type ContextMessage = ReturnType<typeof buildSessionContext>["messages"][number];

/** piのestimateTokensが画像1枚に数える文字数。 */
const ESTIMATED_IMAGE_CHARS = 4800;

function contentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content) {
		if (block.type === "text") chars += block.text.length;
		else if (block.type === "thinking") chars += block.thinking.length;
		else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
		else if (block.type === "image") chars += ESTIMATED_IMAGE_CHARS;
	}
	return chars;
}

/**
 * piのestimateTokensと同じ、文字数÷4の見積もり。
 * ompのestimateTokensは実際のトークナイザーで数えるので、文字数÷4とは値が変わる。
 * `REINJECT_AFTER_TOKENS`はpiの見積もりで決めた値なので、こちらに合わせる。
 */
export function estimateTokens(message: ContextMessage): number {
	if ("excludeFromContext" in message && message.excludeFromContext) return 0;
	if ("summary" in message && typeof message.summary === "string") return Math.ceil(message.summary.length / 4);
	if (message.role === "bashExecution") return Math.ceil((message.command.length + message.output.length) / 4);
	return Math.ceil(contentChars("content" in message ? message.content : undefined) / 4);
}

function isMetacogMessage(message: ContextMessage): boolean {
	return message.role === "custom" && message.customType === CUSTOM_TYPE;
}

/** 今の会話で、最後に注入した文より後のメッセージの量。注入した文がなければ`null`。 */
function tokensSinceLastInjection(messages: readonly ContextMessage[]): number | null {
	const last = messages.findLastIndex(isMetacogMessage);
	if (last === -1) return null;
	return messages.slice(last + 1).reduce((sum, message) => sum + estimateTokens(message), 0);
}

function countInjections(messages: readonly ContextMessage[]): number {
	return messages.filter(isMetacogMessage).length;
}

/** モデルへ送る今の会話。piの`buildSessionProjection().messages`に当たる。 */
function contextMessages(ctx: ExtensionContext): ContextMessage[] {
	const sessionManager = ctx.sessionManager;
	return buildSessionContext(sessionManager.getEntries(), sessionManager.getLeafId()).messages;
}

export default function metaCognitiveHooks(pi: ExtensionAPI) {
	let enabled = true;
	let forceNext = false;

	/** asideのキューに積んだ文が、まだ会話に入っていない。 */
	let queued = false;

	function shouldInject(messages: readonly ContextMessage[]): boolean {
		if (forceNext) return true;
		if (!enabled) return false;
		const since = tokensSinceLastInjection(messages);
		return since === null || since >= REINJECT_AFTER_TOKENS;
	}

	function nextInjection(messages: readonly ContextMessage[]) {
		forceNext = false;
		const details: MetacogDetails = { count: countInjections(messages) + 1 };
		return { customType: CUSTOM_TYPE, content: METACOG_PROMPT, display: true, details };
	}

	pi.registerMessageRenderer<MetacogDetails>(CUSTOM_TYPE, (message, _options, theme) => {
		const line = `${theme.fg("accent", "🦉 metacog")}${message.details ? ` #${message.details.count}` : ""}`;
		return {
			render: (width: number) => [truncate(line, width)],
			isTranscriptBlockCompact: () => true,
		};
	});

	pi.on("message_end", async (event) => {
		if (isMetacogMessage(event.message)) queued = false;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		// キューの残りは、ここまでに会話へ書き出されているか、セッションの切り替えで捨てられている
		queued = false;
		if (event.reason !== "prompt") return;
		const messages = contextMessages(ctx);
		if (!shouldInject(messages)) return;
		return { message: nextInjection(messages) };
	});

	pi.on("turn_end", async (event, ctx) => {
		// ツールの結果がないターンは作業の終わり。ここで入れると余計なリクエストが1回増えるので入れない
		if (event.toolResults.length === 0) return;
		// 中断やエラーで止まったターンも入れない。asideは止まっているセッションでは新しいターンを始めてしまう
		if (event.message.role !== "assistant" || event.message.stopReason !== "toolUse") return;
		if (queued) return;
		const messages = contextMessages(ctx);
		if (!shouldInject(messages)) return;
		queued = true;
		pi.sendMessage(nextInjection(messages), { deliverAs: "aside" });
	});

	pi.registerCommand("metacog", {
		description: "Meta-cognitive hooks control",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			if (arg === "status") {
				const messages = contextMessages(ctx);
				const since = tokensSinceLastInjection(messages);
				ctx.ui.notify(
					`Metacog: ${enabled ? "ON" : "OFF"} | Injected in context: ${countInjections(messages)} | Tokens since last: ${since ?? "-"} / ${REINJECT_AFTER_TOKENS}${forceNext ? " | Forced next" : ""}`,
					"info",
				);
				return;
			}

			if (arg === "off") {
				enabled = false;
				ctx.ui.notify("Meta-cognitive hooks: paused", "warning");
				return;
			}

			if (arg === "on") {
				enabled = true;
				ctx.ui.notify("Meta-cognitive hooks: resumed", "info");
				return;
			}

			if (arg === "" || arg === "now") {
				forceNext = true;
				ctx.ui.notify("🦉 Meta-cognitive prompt will be injected at the next check", "info");
				return;
			}

			ctx.ui.notify("Usage: /metacog [status|on|off|now]", "warning");
		},
	});
}
