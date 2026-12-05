import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * pi 用 日本語ライティングフック。Claude Code用の ~/.agents/hooks/japanese-writing-hook.ts と同じ処理をする。
 *
 * 文体の方針はAGENTS.mdに書き、この拡張は次だけを受け持つ:
 *   - 直訳造語の一覧とtextlintの方針をシステムプロンプトのsectionsへ入れる
 *   - 最終回答をnoslopとtextlintで検査し、指摘をためて次の発言でモデルにだけ渡す。書き直しは求めない
 *   - write/editで書き込んだファイルのnoslopの指摘と、書き換えた行のtextlintの指摘をツール結果に添える
 *
 * 検査の処理は ../japanese-writing/hook.ts が受け持つ。hook.tsはClaude Code用のフックの関数を読み込み、piの入出力に読み替える。
 * textlintの処理はBunの機能を使い、piはNode上で拡張を動かすため、hook.ts をBunの別プロセスで呼ぶ。
 */

// この拡張はdotfilesへのシンボリックリンクで置くので、リンク先から隣のディレクトリを探す
const HOOK_SCRIPT = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "japanese-writing", "hook.ts");
const CARRY_OVER_TYPE = "japanese-writing-carry-over";

function runHook(mode: string, input: unknown, cwd: string, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve) => {
		const child = spawn("bun", [HOOK_SCRIPT, mode], { cwd, signal, stdio: ["pipe", "pipe", "ignore"] });
		let stdout = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.on("error", () => resolve(""));
		child.on("close", (code) => resolve(code === 0 ? stdout : ""));
		child.stdin.on("error", () => {});
		child.stdin.end(JSON.stringify(input));
	});
}

function getAssistantText(message: AgentMessage | undefined): string {
	if (!message || message.role !== "assistant") return "";
	return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

const WRITE_TOOLS: Record<string, true> = { write: true, edit: true };

export default function japaneseWritingHooks(pi: ExtensionAPI) {
	// 最終回答の検査が終わる前に次の発言が来たら、検査の終わりを待ってから指摘を取り出す
	let stopCheck: Promise<unknown> = Promise.resolve();

	// systemPrompt を返すと claude-bridge が捨てるので、方針は sections に入れる。
	// 前の回答でためた指摘は、表示しないメッセージでモデルにだけ渡す
	pi.on("before_agent_start", async (event, ctx) => {
		await stopCheck;
		const raw = await runHook("prompt", { session_id: ctx.sessionManager.getSessionId() }, ctx.cwd);
		let output: { policy?: string; pending?: string };
		try {
			output = JSON.parse(raw) as { policy?: string; pending?: string };
		} catch {
			return;
		}
		if (output.policy) event.systemPromptOptions.sections["japanese-writing"] = output.policy;
		if (!output.pending) return;
		return { message: { customType: CARRY_OVER_TYPE, content: output.pending, display: false } };
	});

	// piのtool_resultにはadditionalContextがないため、指摘はツール結果の本文に添える
	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || !WRITE_TOOLS[event.toolName]) return;

		const target = event.input.path;
		if (typeof target !== "string") return;

		const details = event.details as { patch?: unknown } | undefined;
		const patch = event.toolName === "edit" && typeof details?.patch === "string" ? details.patch : undefined;
		const report = (await runHook("posttool", { path: target, patch, cwd: ctx.cwd }, ctx.cwd, ctx.signal)).trim();
		if (!report) return;

		return {
			content: [...event.content, { type: "text", text: report }],
			structuredContent: event.structuredContent,
		};
	});

	let runInProgress = false;
	let lastAssistantText = "";

	pi.on("agent_start", () => {
		runInProgress = true;
		lastAssistantText = "";
	});

	pi.on("message_end", (event) => {
		const text = getAssistantText(event.message);
		if (text) lastAssistantText = text;
	});

	// Claude CodeのStop相当。中断した実行は検査しない（Claude CodeのStopも中断では動かない）
	pi.on("agent_settled", (event, ctx) => {
		if (!runInProgress) return;
		runInProgress = false;
		if (event.aborted || !lastAssistantText) return;

		const input = {
			session_id: ctx.sessionManager.getSessionId(),
			last_assistant_message: lastAssistantText,
			cwd: ctx.cwd,
		};
		stopCheck = runHook("stop", input, ctx.cwd);
	});
}
