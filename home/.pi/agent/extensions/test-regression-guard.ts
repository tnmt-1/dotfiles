/**
 * Test Regression Guard（pi版）
 *
 * 判定の中身は~/.agents/hooks/test-regression-guard.tsにあり、ompの拡張も同じものを使う。
 * ここはpiのイベントへの読み替えだけを持つ。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createTestRegressionGuard } from "../../../.agents/hooks/test-regression-guard";

export default function (pi: ExtensionAPI) {
	const guard = createTestRegressionGuard();

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const path = (event.input as { path?: unknown }).path;
		if (typeof path === "string") guard.beforeWrite(path, ctx.cwd);
	});

	pi.on("agent_before_settle", (event) => {
		if (event.outcome !== "completed") return;
		const result = guard.settle();
		if (!result) return;
		return {
			entries: result.messages.map((content) => ({ type: "custom_message" as const, customType: "test-regression-guard", content, display: true })),
			continue: result.retry,
		};
	});
}
