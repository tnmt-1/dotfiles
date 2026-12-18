/**
 * Meta-Cognitive Hooks
 *
 * 元ツイート: Solは「メタ認知を意識して過去のバイアスに引っ張られずに作業を複数回自己監査すること」
 * という感じに、メタ認知をプロンプトに直接ぶち込んだらだいぶFableっぽくなる
 *
 * 自己点検・影響範囲・回答の姿勢の3節を、カスタムメッセージとして会話へ注入する。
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
 * 可視化: 注入したメッセージは 🧠 の1行で表示し、展開すると全文を確認できる。
 */

import { type ExtensionAPI, estimateTokens } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const METACOG_PROMPT = `## 自己点検

直前までの判断を、いま一度別の角度から見直してください。

- 今回の方針が「前のターンで採用したから」という理由だけで維持されていないか確認する
- 指摘を受けて案を変えるときは、変える根拠になった新しい事実か見落としを書く。新しい事実も見落としもなければ、元の案を理由とともに示す
- 前提が崩れる余地があるなら、確認してから進む。推測で埋めない

## 影響範囲

変更を、その行だけでなく周囲との関係で評価してください。

- 同じ処理が他の箇所にもあるなら、片方だけ直して分岐を増やさない
- 既存の命名・エラー処理・レイヤー構成から外れる場合は、外れる理由を述べる
- 案の範囲を決める前に、当てはまる場所を差分やリポジトリ全体で検索し、すべて数える。一部のファイルだけを見て範囲を決めない

## 回答の姿勢

- 返す前に、聞かれた質問すべてに答えたかを確かめる
- 「確かめていない」と書く前に、その場で確かめられないかを考え、確かめられるなら確かめてから書く。確かめられないことは、書かないと読み手が困るときだけ書く
- 選択肢を出すときは、案ごとの手間と影響を添える。変更が小さいことを勧める理由にしない
- PRコメントやNotionなど外へ書き込む前に、指示がどちらの意味にも読めるなら確かめる
- 判断材料が揃っているなら、どちらとも取れる書き方をせず、採用する案と却下する案を分けて述べる`;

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
		return { customType: CUSTOM_TYPE, content: METACOG_PROMPT, display: true, details };
	}

	pi.registerMessageRenderer<MetacogDetails>(CUSTOM_TYPE, (message, { expanded, outputPad }, theme) => {
		const d = message.details;
		let text = `${theme.fg("accent", "🧠 metacog")}${d ? ` #${d.count}` : ""}`;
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
				ctx.ui.notify("🧠 Meta-cognitive prompt will be injected at the next check", "success");
				return;
			}

			ctx.ui.notify("Usage: /metacog [status|on|off|now]", "warning");
		},
	});
}
