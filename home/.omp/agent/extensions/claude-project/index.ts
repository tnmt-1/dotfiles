/**
 * プロジェクトの.claude/settings.jsonのフックと、.claude/rulesをompで使う。
 * piではpi-claude-hooksとpi-rulesが受け持つ部分。どちらもompでは読み込めないため、使う機能だけを持つ。
 *
 * - tool_call: PreToolUse。denyと終了コード2は止める。askは確認画面を出し、画面がなければ止める
 * - tool_result: PostToolUseの指摘と、扱ったファイルに合うrulesをモデルへ渡す。rulesは圧縮されるまで1回だけ渡す
 * - session_stop: Stop。ompは30秒で処理を打ち切るので、長いフックは裏で続け、指摘を次のメッセージで渡す
 *
 * ユーザー設定（~/.claude）は読まない。同じ処理のomp版の拡張があり、二重に動くため。
 * 設定は作業ディレクトリと対象のファイルの両方から上へ探す。親のフォルダで起動しても、下にあるリポジトリのファイルには、そのリポジトリのフックが働く。
 * bashは対象のファイルが分からないので、作業ディレクトリの設定だけを使う。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const SETTINGS = ".claude/settings.json";
const LOCAL_SETTINGS = ".claude/settings.local.json";
const RULES = ".claude/rules";
const STOP_MESSAGE = "claude-project-stop";

/** ompの拡張の処理は30秒で打ち切られる。その前に自分で区切る。 */
const LIMIT_MS = 25_000;
const DEFAULT_TIMEOUT_S = 60;

const CLAUDE_TOOLS: Record<string, string> = {
	bash: "Bash",
	read: "Read",
	edit: "Edit",
	write: "Write",
	grep: "Grep",
	glob: "Glob",
};
const RULE_TOOLS: Record<string, true> = { read: true, edit: true, write: true };
const WRITE_TOOLS: Record<string, true> = { edit: true, write: true };

type HookEvent = "PreToolUse" | "PostToolUse" | "Stop";
type ToolInput = Record<string, unknown>;

interface Hook {
	command: string;
	timeout?: number;
}

interface HookGroup {
	matcher?: string;
	hooks?: Hook[];
}

interface Verdict {
	block?: string;
	ask?: string;
	timedOut?: boolean;
}

/** fromから上へ探す。ホームの.claudeはユーザー設定なので含めない。 */
function findUp(from: string, marker: string): string | undefined {
	for (let dir = from; dir !== homedir(); dir = dirname(dir)) {
		if (existsSync(join(dir, marker))) return dir;
		if (dir === dirname(dir)) return undefined;
	}
	return undefined;
}

/** `a.py:1-5`や`a.py:raw`の後ろを外す。外さないと、フックがファイル名を見分けられない。 */
function stripSelector(path: string): string {
	for (let end = path.length; end > 0; end = path.lastIndexOf(":", end - 1)) {
		if (existsSync(path.slice(0, end))) return path.slice(0, end);
	}
	return path.replace(/(?::(?:raw|[-\d][-+,\d]*))+$/u, "");
}

export function targetFiles(input: ToolInput, cwd: string): string[] {
	const raw = [input.path, ...(Array.isArray(input.paths) ? input.paths : [])].filter((path) => typeof path === "string");
	const files = raw
		.flatMap((path) => (existsSync(resolve(cwd, path)) ? [path] : path.split(";")))
		.map((path) => path.trim())
		.map((path) => (path.startsWith("file://") ? fileURLToPath(path) : path))
		.filter((path) => path && !/^[a-z][a-z\d+.-]*:\/\//iu.test(path))
		.map((path) => stripSelector(resolve(cwd, path.replace(/^~(?=\/|$)/u, homedir()))));
	return [...new Set(files)];
}

function hooksFor(root: string, event: HookEvent, toolName?: string): Hook[] {
	return [SETTINGS, LOCAL_SETTINGS]
		.map((file) => join(root, file))
		.filter((file) => existsSync(file))
		.flatMap((file): HookGroup[] => JSON.parse(readFileSync(file, "utf8")).hooks?.[event] ?? [])
		.filter(({ matcher }) => !matcher || matcher === "*" || new RegExp(`^(?:${matcher})$`, "u").test(toolName ?? ""))
		.flatMap((group) => group.hooks ?? []);
}

function toVerdict(code: number | null, stdout: string, stderr: string): Verdict {
	if (code === 2) return { block: stderr.trim() || "プロジェクトのフックが止めました" };
	if (code !== 0) return {};
	let output: { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
	try {
		output = JSON.parse(stdout);
	} catch {
		return {}; // JSONでない出力は、Claude Codeでも判定に使わない
	}
	const { permissionDecision, permissionDecisionReason } = output?.hookSpecificOutput ?? {};
	const reason = permissionDecisionReason || "プロジェクトのフックの判定";
	if (permissionDecision === "deny") return { block: reason };
	return permissionDecision === "ask" ? { ask: reason } : {};
}

function killGroup(child: ChildProcess): void {
	try {
		if (child.pid) process.kill(-child.pid, "SIGKILL");
	} catch {
		// すでに終わっている
	}
}

function claudeProject(pi: ExtensionAPI, limitMs: number): void {
	const running = new Set<ChildProcess>();
	const loadedRules = new Set<string>();

	function runHook(hook: Hook, root: string, payload: ToolInput, timeoutMs: number): Promise<Verdict> {
		return new Promise((done) => {
			const child = spawn("/bin/bash", ["-c", hook.command], {
				cwd: root,
				detached: true, // 時間切れのとき、フックが起動したプロセスもまとめて止める
				env: { ...process.env, CLAUDE_PROJECT_DIR: root },
			});
			running.add(child);
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				killGroup(child);
			}, timeoutMs);
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
			const finish = (verdict: Verdict) => {
				clearTimeout(timer);
				running.delete(child);
				done(verdict);
			};
			child.on("error", (error) => finish({ block: `プロジェクトのフックを起動できません: ${error.message}` }));
			child.on("close", (code) => {
				if (timedOut || (code !== 0 && code !== 2)) {
					pi.logger.warn("project hook did not finish normally", { command: hook.command, code, timedOut, stderr });
				}
				finish(timedOut ? { timedOut } : toVerdict(code, stdout, stderr));
			});
			child.stdin.on("error", () => {}); // 入力を読まずに終わるフックがある
			child.stdin.end(JSON.stringify(payload));
		});
	}

	function runHooks(event: HookEvent, root: string, payload: ToolInput & { tool_name?: string }, maxMs: number): Promise<Verdict[]> {
		return Promise.all(
			hooksFor(root, event, payload.tool_name).map((hook) =>
				runHook(hook, root, { hook_event_name: event, ...payload }, Math.min((hook.timeout ?? DEFAULT_TIMEOUT_S) * 1000, maxMs)),
			),
		);
	}

	function takeRules(file: string): string[] {
		const root = findUp(file, RULES);
		if (!root) return [];
		const notes: string[] = [];
		for (const name of [...new Bun.Glob("**/*.md").scanSync({ cwd: join(root, RULES), followSymlinks: true })].sort()) {
			const rule = join(root, RULES, name);
			if (loadedRules.has(rule)) continue;
			const text = readFileSync(rule, "utf8");
			const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
			const paths = frontmatter && (Bun.YAML.parse(frontmatter[1]) as { paths?: string | string[] } | null)?.paths;
			// pathsのないrulesは、どのファイルにも当てはまる
			if (paths && ![paths].flat().some((glob) => new Bun.Glob(glob).match(relative(root, file)))) continue;
			loadedRules.add(rule);
			notes.push(`<project-rule path="${rule}">\n${text.slice(frontmatter?.[0].length ?? 0).trim()}\n</project-rule>`);
		}
		return notes;
	}

	const forgetRules = () => loadedRules.clear();
	pi.on("session_compact", forgetRules);
	pi.on("session_clear", forgetRules);
	pi.on("session_switch", forgetRules);

	pi.on("tool_call", async (event, ctx) => {
		const tool_name = CLAUDE_TOOLS[event.toolName];
		if (!tool_name) return;
		const input = event.input as ToolInput;
		const files = tool_name === "Bash" ? [] : targetFiles(input, ctx.cwd);
		const calls = (files.length ? files : [undefined]).flatMap((file) => {
			const roots = new Set([findUp(ctx.cwd, SETTINGS), file && findUp(file, SETTINGS)]);
			const tool_input = file ? { ...input, file_path: file } : input;
			return [...roots].filter((root) => root !== undefined).map((root) => ({ root: root as string, tool_input }));
		});
		const verdicts = (
			await Promise.all(calls.map(({ root, tool_input }) => runHooks("PreToolUse", root, { tool_name, tool_input, cwd: ctx.cwd }, limitMs)))
		).flat();

		const block = verdicts.find((verdict) => verdict.block)?.block;
		if (block) return { block: true, reason: block };
		if (verdicts.some((verdict) => verdict.timedOut)) {
			return { block: true, reason: "プロジェクトのフックが時間内に終わらなかったため、安全のため止めました" };
		}
		for (const reason of new Set(verdicts.flatMap((verdict) => verdict.ask ?? []))) {
			if (!ctx.hasUI || !(await ctx.ui.confirm("プロジェクトのフックの確認", reason))) return { block: true, reason };
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		if (event.isError || !RULE_TOOLS[event.toolName]) return;
		const input = event.input as ToolInput;
		const files = targetFiles(input, ctx.cwd);
		const notes = files.flatMap(takeRules);
		if (WRITE_TOOLS[event.toolName]) {
			const verdicts = await Promise.all(
				files.map((file) => {
					const root = findUp(file, SETTINGS) ?? findUp(ctx.cwd, SETTINGS);
					const payload = { tool_name: CLAUDE_TOOLS[event.toolName], tool_input: { ...input, file_path: file }, cwd: ctx.cwd };
					return root ? runHooks("PostToolUse", root, payload, limitMs) : [];
				}),
			);
			for (const { block, timedOut } of verdicts.flat()) {
				if (block) notes.push(block);
				else if (timedOut) notes.push("プロジェクトのPostToolUseフックが時間内に終わらなかったため、検査の結果はありません");
			}
		}
		if (notes.length) return { additionalContext: notes.join("\n\n") };
	});

	let stopRun: Promise<string | undefined> | undefined;
	let stopTurn = 0;

	pi.on("session_stop", async (event, ctx) => {
		const root = findUp(ctx.cwd, SETTINGS);
		if (!root) return;
		const turn = ++stopTurn;
		// 前のフックが裏で動いている間は、二重に起動せずその結果を待つ
		stopRun ??= runHooks("Stop", root, { stop_hook_active: event.stop_hook_active, cwd: ctx.cwd }, Number.POSITIVE_INFINITY)
			.then((verdicts) => verdicts.flatMap((verdict) => verdict.block ?? []).join("\n\n") || undefined)
			.finally(() => (stopRun = undefined));
		const run = stopRun;

		const { promise: limit, resolve: expire } = Promise.withResolvers<"late">();
		const timer = setTimeout(() => expire("late"), limitMs);
		const result = await Promise.race([run.then((reason) => ({ reason })), limit]);
		clearTimeout(timer);
		if (result !== "late") return result.reason ? { decision: "block", reason: result.reason } : undefined;

		void run.then((reason) => {
			// 次のStopが同じ結果を待っていれば、そちらが渡す
			if (!reason || turn !== stopTurn) return;
			pi.sendMessage({ customType: STOP_MESSAGE, content: reason, display: true }, { triggerTurn: true });
		});
	});

	pi.on("session_shutdown", () => {
		stopTurn++; // 終了したセッションには渡さない
		for (const child of running) killGroup(child);
	});
}

export const createClaudeProject = (limitMs: number) => (pi: ExtensionAPI) => claudeProject(pi, limitMs);

export default createClaudeProject(LIMIT_MS);
