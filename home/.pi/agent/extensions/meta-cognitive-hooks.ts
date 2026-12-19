/**
 * Meta-Cognitive Hooks
 *
 * 元ツイート: Solは「メタ認知を意識して過去のバイアスに引っ張られずに作業を複数回自己監査すること」
 * という感じに、メタ認知をプロンプトに直接ぶち込んだらだいぶFableっぽくなる
 *
 * 自己点検・影響範囲・回答の姿勢の3節を、カスタムメッセージとして会話へ注入する。
 * 文は~/.agents/hooks/metacog-prompt.mdにあり、Antigravity用のantigravity-metacog-hook.tsも同じ文を使う。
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
 * コマンド:
 *   /metacog        → 次の確認で注入する
 *   /metacog status → 現在の状態を表示
 *   /metacog off    → 自動注入を一時停止
 *   /metacog on     → 自動注入を再開
 *
 * 表示: 注入したメッセージは画面に出さない（`display: false`）。モデルへは送る。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const METACOG_PROMPT = readFileSync(join(homedir(), ".agents/hooks/metacog-prompt.md"), "utf8").trimEnd();

const CUSTOM_TYPE = "metacog";

/**
 * 前回の注入より後のメッセージが、この量を超えたら入れ直す。
 * piのestimateTokens（文字数÷4）で見積もった値。
 * 2026-12の1週間のpiのセッション53件では、6万だと約4分の3が最初の1回だけで終わった。
 * 2万にすると、1セッションの注入は中央値2回、多いときで39回になる。
 */
const REINJECT_AFTER_TOKENS = 20_000;

interface MetacogDetails {
	count: number;
}

type ContextMessage = Parameters<typeof estimateTokens>[0];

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

export default function metaCognitiveHooks(pi: ExtensionAPI) {
	let enabled = true;
	let forceNext = false;

	function shouldInject(messages: readonly ContextMessage[]): boolean {
		if (forceNext) return true;
		if (!enabled) return false;
		const since = tokensSinceLastInjection(messages);
		return since === null || since >= REINJECT_AFTER_TOKENS;
	}

	function nextMessage(messages: readonly ContextMessage[]) {
		forceNext = false;
		const details: MetacogDetails = { count: countInjections(messages) + 1 };
		return { customType: CUSTOM_TYPE, content: METACOG_PROMPT, display: false, details };
	}

	pi.registerMessageRenderer<MetacogDetails>(CUSTOM_TYPE, (message, { expanded, outputPad }, theme) => {
		const d = message.details;
		let text = `${theme.fg("accent", "🦉 metacog")}${d ? ` #${d.count}` : ""}`;
		if (expanded && typeof message.content === "string") {
			text += `\n${theme.fg("dim", message.content)}`;
		}
		return new Text(text, outputPad, 0);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const messages = ctx.sessionManager.buildSessionProjection().messages;
		if (!shouldInject(messages)) return;
		return { message: nextMessage(messages) };
	});

	pi.on("turn_end", async (event) => {
		// ツールの結果がないターンは作業の終わり。ここで入れると余計なリクエストが1回増えるので入れない
		if (event.outcome !== "completed" || event.toolResults.length === 0) return;
		const messages = event.context.contextMessages;
		if (!shouldInject(messages)) return;
		return { entries: [...event.entries, { type: "custom_message", ...nextMessage(messages) }] };
	});

	pi.registerCommand("metacog", {
		description: "Meta-cognitive hooks control",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			if (arg === "status") {
				const messages = ctx.sessionManager.buildSessionProjection().messages;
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
				ctx.ui.notify("🦉 Meta-cognitive prompt will be injected at the next check", "success");
				return;
			}

			ctx.ui.notify("Usage: /metacog [status|on|off|now]", "warning");
		},
	});
}
