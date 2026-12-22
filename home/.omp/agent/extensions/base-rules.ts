/**
 * omp用のPreToolUseフック。`~/.agents/hooks/base-rules-hook.ts`の判定を使い、違反するツール呼び出しを止める。
 *
 * 判定の中身（/tmpの削除、jjのリポジトリでのgit、文書への決定のID）は`base-rules-hook.ts`だけが持つ。
 * ompはBunで拡張を動かすので、piと違って別プロセスにせず直接読み込む。
 * ompのツール名は、ここでClaude Codeの名前に読み替える（bash→Bash。MCPの`mcp__<server>_<tool>`はそのまま）。
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { findViolation } from "../../../.agents/hooks/base-rules-hook";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", (event, ctx) => {
		const toolName = event.toolName === "bash" ? "Bash" : event.toolName.startsWith("mcp__") ? event.toolName : undefined;
		if (!toolName) return;
		const reason = findViolation({ tool_name: toolName, tool_input: event.input, cwd: ctx.cwd });
		if (reason) return { block: true, reason };
	});
}
