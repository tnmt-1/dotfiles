/**
 * pi用のPreToolUseフック。`~/.agents/hooks/base-rules-hook.ts`をBunの別プロセスで呼び、違反するツール呼び出しを止める。
 *
 * 判定の中身（/tmpの削除、jjのリポジトリでのgit、文書への決定のID）は`base-rules-hook.ts`だけが持つ。
 * piのツール名は、ここでClaude Codeの名前に読み替える（bash→Bash。MCPは`mcp__<server>__<tool>`で同じ）。
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HOOK_SCRIPT = join(homedir(), ".agents", "hooks", "base-rules-hook.ts");

function claudeToolName(toolName: string): string | undefined {
	if (toolName === "bash") return "Bash";
	if (toolName.startsWith("mcp__")) return toolName;
	return undefined;
}

function runHook(input: unknown, cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const child = spawn("bun", [HOOK_SCRIPT], { cwd, stdio: ["pipe", "pipe", "ignore"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.on("error", () => resolve(undefined));
		child.on("close", () => {
			try {
				const output = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
				resolve(output.hookSpecificOutput?.permissionDecisionReason);
			} catch {
				resolve(undefined);
			}
		});
		child.stdin.on("error", () => {});
		child.stdin.end(JSON.stringify(input));
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		const toolName = claudeToolName(event.toolName);
		if (!toolName) return;
		const reason = await runHook({ tool_name: toolName, tool_input: event.input, cwd: ctx.cwd }, ctx.cwd);
		if (reason) return { block: true, reason };
	});
}
