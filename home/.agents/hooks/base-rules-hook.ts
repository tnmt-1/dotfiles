#!/usr/bin/env bun
/**
 * PreToolUseフック。base.mdにあった決まりのうち、機械で判定できるものを止める。
 * 呼び出し元: Claude Codeのsettings.json、Antigravityのhooks.json、piのextensions/base-rules.ts、ompのextensions/base-rules.ts
 *
 * - /tmpや$TMPDIRの下を消すrmは、ほかと連結せず、展開済みの絶対パスを指定する
 * - jjのリポジトリではgitを使わない。使うときはコマンドの末尾に`# git: 理由`を書く
 * - PR・issue・コミットメッセージ・Notionなどの文書に、決定のID（D-0001など）を書かない
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PreToolInput {
	tool_name?: string;
	tool_input?: Record<string, unknown>;
	cwd?: string;
}

const TMP_PATH = /(?:^|[\s'"=])(?:\/private)?\/tmp(?:\/|\b)|\$\{?TMPDIR\b|\/var\/folders\//u;
const RM = /(?:^|[\s;&|(`])rm\s/u;
const CHAIN = /;|&&|\|\||\||\n|\$\(|`/u;
const GIT = /(?:^|[;&|(`]\s*|^\s*)git\s/mu;
const GIT_REASON = /#\s*git:\s*\S/u;
const DECISION_ID = /\bD-\d{4}\b/u;
const DOC_COMMAND = /\bgh\s+(?:pr|issue)\s+(?:create|edit|comment|review)\b|\bjj\s+(?:describe|desc|commit)\b|\bgit\s+commit\b/u;
const DOC_MCP_TOOL = /notion|pull_request|issue|slack|docs?_|_docs?\b|drive|sheet|slides|gmail|canvas/iu;

// heredocの本文と引用符の中の文字列を消す。文字列として渡しているだけの「rm」や「git」をコマンドと見なさないため
export function stripLiterals(command: string): string {
	return command
		.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\s*(?=\n|$)/gu, "<<HEREDOC")
		.replace(/'[^']*'/gu, "''")
		.replace(/"(?:\\.|[^"\\])*"/gu, '""');
}

export function checkTmpRemoval(command: string): string | undefined {
	const code = stripLiterals(command);
	if (!RM.test(code) || !TMP_PATH.test(command)) return undefined;
	if (CHAIN.test(code)) {
		return "/tmpや$TMPDIRの下を消すrmは、ほかのコマンドと連結せず単独で実行する。";
	}
	const args = command.trim().split(/\s+/u).slice(1).filter((arg) => !arg.startsWith("-"));
	if (args.some((arg) => !arg.startsWith("/") || /[$~*?]/u.test(arg))) {
		return "/tmpや$TMPDIRの下を消すrmは、変数やワイルドカードを使わず、展開済みの絶対パスを指定する（例: rm -rf /tmp/yomi/.yomiyasu）。";
	}
	return undefined;
}

export function isInJjRepo(cwd: string | undefined): boolean {
	if (!cwd) return false;
	let dir = cwd;
	while (true) {
		if (existsSync(join(dir, ".jj"))) return true;
		const parent = dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

export function checkGit(command: string, inJjRepo: boolean): string | undefined {
	if (!inJjRepo || !GIT.test(stripLiterals(command)) || GIT_REASON.test(command)) return undefined;
	return "このリポジトリではjjを使う。gitが必要なら、コマンドの末尾に `# git: 理由` を書いて実行し直す。";
}

export function checkDecisionId(toolName: string, toolInput: Record<string, unknown>): string | undefined {
	const message = "人に読ませる文書には決定のID（D-0001など）を書かない。決定の中身を文で書く。";
	if (toolName === "Bash") {
		const command = String(toolInput.command ?? "");
		return DOC_COMMAND.test(command) && DECISION_ID.test(command) ? message : undefined;
	}
	// MCPのツール名の形式: Claude Codeとpiは`mcp__<server>__<tool>`、ompは`mcp__<server>_<tool>`。Antigravityは`mcp_<server>_<tool>`か`call_mcp_tool`
	if (!/^mcp_|^call_mcp_tool$/u.test(toolName) || /kimeta/iu.test(toolName)) return undefined;
	const args = JSON.stringify(toolInput);
	const target = toolName === "call_mcp_tool" ? args : toolName;
	if (/kimeta/iu.test(target) || !DOC_MCP_TOOL.test(target)) return undefined;
	return DECISION_ID.test(args) ? message : undefined;
}

export function findViolation(input: PreToolInput, inJjRepo = isInJjRepo(input.cwd)): string | undefined {
	const toolName = input.tool_name ?? "";
	const toolInput = input.tool_input ?? {};
	if (toolName === "Bash") {
		const command = String(toolInput.command ?? "");
		return checkTmpRemoval(command) ?? checkGit(command, inJjRepo) ?? checkDecisionId(toolName, toolInput);
	}
	return checkDecisionId(toolName, toolInput);
}

interface AntigravityInput {
	toolCall?: { name?: string; args?: Record<string, unknown> };
	cwd?: string;
}

// Antigravityの入力を、Claude Codeと同じ形に読み替える。run_commandはBash、CommandLineはcommandにする
export function fromAntigravity(input: AntigravityInput): PreToolInput {
	const name = input.toolCall?.name ?? "";
	const args = input.toolCall?.args ?? {};
	return name === "run_command"
		? { tool_name: "Bash", tool_input: { command: args.CommandLine ?? "" }, cwd: input.cwd }
		: { tool_name: name, tool_input: args, cwd: input.cwd };
}

if (import.meta.main) {
	const antigravity = process.argv[2] === "antigravity";
	let raw: unknown;
	try {
		raw = JSON.parse(await Bun.stdin.text());
	} catch {
		raw = {};
	}
	const reason = findViolation(antigravity ? fromAntigravity(raw as AntigravityInput) : (raw as PreToolInput));
	// Antigravityは判定のない出力（{}）を拒否として扱う。止めないときは、run_commandにはrtkのhookと同じallowを、
	// ほかのツールには通常の許可の流れに任せるaskを返す（2026-12-06にagy -pで確認）
	if (antigravity) {
		const name = (raw as AntigravityInput).toolCall?.name;
		const pass = name === "run_command" ? "allow" : "ask";
		console.log(JSON.stringify(reason ? { decision: "deny", reason } : { decision: pass }));
	} else if (reason) {
		console.log(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			}),
		);
	}
}
