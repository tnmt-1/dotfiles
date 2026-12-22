/**
 * Test Regression Guard（omp版）
 *
 * 判定の中身は~/.agents/hooks/test-regression-guard.tsにあり、piの拡張も同じものを使う。
 * ここはompのイベントへの読み替えだけを持つ。
 *
 * - piのagent_before_settleは、ompではsession_stopにあたる。
 *   もう1回応答させるときは`continue`と`additionalContext`を返す
 * - 続けさせないときの表示は、ompでは通知にする。piでは会話に残る
 * - ompのeditは入力にpathを持たず、`[PATH#TAG]`の行で書き換えるファイルを示す
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createTestRegressionGuard } from "../../../.agents/hooks/test-regression-guard";

const EDIT_TARGET = /^\[(.+)#[0-9A-Fa-f]{4}\]\s*$/gmu;

function writtenPaths(toolName: string, input: Record<string, unknown>): string[] {
	if (typeof input.path === "string") return [input.path];
	if (toolName === "edit" && typeof input.input === "string") return [...input.input.matchAll(EDIT_TARGET)].map((match) => match[1]);
	return [];
}

export default function (pi: ExtensionAPI) {
	const guard = createTestRegressionGuard();

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		for (const path of writtenPaths(event.toolName, event.input)) guard.beforeWrite(path, ctx.cwd);
	});

	pi.on("session_stop", (event, ctx) => {
		// エラーで止まった実行は検査しない（piもoutcomeがcompletedのときだけ検査する）
		const last = event.last_assistant_message;
		if (last?.role === "assistant" && last.stopReason === "error") return;
		const result = guard.settle();
		if (!result) return;
		if (result.retry) return { continue: true, additionalContext: result.messages.join("\n\n") };
		for (const message of result.messages) ctx.ui.notify(message, "info");
	});
}
