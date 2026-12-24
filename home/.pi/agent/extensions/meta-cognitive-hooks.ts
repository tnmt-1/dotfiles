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
 * 表示: 注入したメッセージ自体は画面に出さない（`display: false`）。Orcaのチャットは拡張の表示処理を使わず本文をそのまま出すため。
 * 代わりに、モデルへ送らない記録（`pi.appendEntry`）を別に残し、piのターミナルの画面にだけ 🦉 の1行を出す。
 * RPCで動くpi（Ternのチャットなど）はこの1行を描けないので、状態表示（`setStatus`）で 🦉 と回数を出す。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const METACOG_PROMPT = readFileSync(join(homedir(), ".agents/hooks/metacog-prompt.md"), "utf8").trimEnd();

const CUSTOM_TYPE = "metacog";
const MARKER_TYPE = "metacog-marker";

/**
 * 前回の注入より後のメッセージが、この量を超えたら入れ直す。
 * piのestimateTokens（文字数÷4）で見積もった値。
 * 日本語が多い会話では、実際のトークン数はこの見積もりの約2倍になる。
 * 2026-12のpiのセッション495件で試算すると、注入の合計は2万で1178回、4万で771回、6万で630回になる。
 * 2万は多すぎ、6万では2万を超える長めのセッションでも約6割が最初の1回だけで終わるので、4万にした。
 */
const REINJECT_AFTER_TOKENS = 40_000;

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

function showCount(ctx: ExtensionContext, count: number) {
	if (ctx.mode !== "rpc") return;
	ctx.ui.setStatus(CUSTOM_TYPE, count > 0 ? `🦉 metacog #${count}` : undefined);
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

	function nextInjection(messages: readonly ContextMessage[]) {
		forceNext = false;
		const details: MetacogDetails = { count: countInjections(messages) + 1 };
		return {
			message: { customType: CUSTOM_TYPE, content: METACOG_PROMPT, display: false, details },
			marker: { customType: MARKER_TYPE, data: details },
		};
	}

	pi.registerEntryRenderer<MetacogDetails>(MARKER_TYPE, (entry, _options, theme) => {
		const d = entry.data;
		return new Text(`${theme.fg("accent", "🦉 metacog")}${d ? ` #${d.count}` : ""}`, 0, 0);
	});

	pi.on("session_start", (_event, ctx) => {
		showCount(ctx, countInjections(ctx.sessionManager.buildSessionProjection().messages));
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const messages = ctx.sessionManager.buildSessionProjection().messages;
		if (!shouldInject(messages)) return;
		const { message, marker } = nextInjection(messages);
		pi.appendEntry(marker.customType, marker.data);
		showCount(ctx, marker.data.count);
		return { message };
	});

	pi.on("turn_end", async (event, ctx) => {
		// ツールの結果がないターンは作業の終わり。ここで入れると余計なリクエストが1回増えるので入れない
		if (event.outcome !== "completed" || event.toolResults.length === 0) return;
		const messages = event.context.contextMessages;
		if (!shouldInject(messages)) return;
		const { message, marker } = nextInjection(messages);
		showCount(ctx, marker.data.count);
		return {
			entries: [...event.entries, { type: "custom", ...marker }, { type: "custom_message", ...message }],
		};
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
