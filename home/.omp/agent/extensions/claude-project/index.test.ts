import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { dirname, join } from "node:path";

const realHome = os.homedir();
const tmpdir = os.tmpdir();
let home = realHome;
mock.module("node:os", () => ({ ...os, homedir: () => home }));

// homedirの差し替えを先に効かせるため、ここで読み込む
const { createClaudeProject, targetFiles } = await import("./index");

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

let base: string;
let repo: string;

function put(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function settings(root: string, hooks: Record<string, [matcher: string | undefined, command: string, timeout?: number][]>): void {
	const groups = Object.entries(hooks).map(([event, list]) => [
		event,
		list.map(([matcher, command, timeout]) => ({ matcher, hooks: [{ type: "command", command, timeout }] })),
	]);
	put(join(root, ".claude/settings.json"), JSON.stringify({ hooks: Object.fromEntries(groups) }));
}

function load({ cwd = repo, limitMs = 5_000, confirm }: { cwd?: string; limitMs?: number; confirm?: () => boolean } = {}) {
	const handlers = new Map<string, Handler>();
	const sent: { content: string; options: unknown }[] = [];
	const asked: string[] = [];
	const ctx = {
		cwd,
		hasUI: confirm !== undefined,
		ui: {
			confirm: async (_title: string, message: string) => {
				asked.push(message);
				return confirm?.() ?? false;
			},
		},
	};
	createClaudeProject(limitMs)({
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		logger: { warn: () => {} },
		sendMessage: (message: { content: string }, options: unknown) => sent.push({ content: message.content, options }),
	} as never);
	const emit = async (event: string, payload: Record<string, unknown> = {}) => (await handlers.get(event)?.(payload, ctx)) as never;
	return {
		sent,
		asked,
		emit,
		call: (toolName: string, input: unknown): Promise<{ block: boolean; reason: string } | undefined> => emit("tool_call", { toolName, input }),
		result: async (toolName: string, input: unknown, isError = false): Promise<string | undefined> =>
			((await emit("tool_result", { toolName, input, isError })) as { additionalContext: string } | undefined)?.additionalContext,
		stop: (): Promise<{ decision: string; reason: string } | undefined> => emit("session_stop", { stop_hook_active: false }),
	};
}

const SAVE = 'cat >> "$CLAUDE_PROJECT_DIR/log"; echo >> "$CLAUDE_PROJECT_DIR/log"';
const log = (root = repo) =>
	existsSync(join(root, "log"))
		? readFileSync(join(root, "log"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		: [];
const decide = (permissionDecision: string, permissionDecisionReason: string) =>
	`echo '${JSON.stringify({ hookSpecificOutput: { permissionDecision, permissionDecisionReason } })}'`;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir, "claude-project-")));
	repo = join(base, "repo");
	put(join(repo, "src/a.py"), "x = 1\n");
	put(join(repo, ".env"), "dummy\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("対象のファイル", () => {
	test("行範囲とrawを外し、存在しないファイルでも外す", () => {
		for (const selector of ["", ":1-5", ":raw", ":2-4:raw", ":raw:2-4", ":-60", ":50+150", ":5-16,960-973"]) {
			expect(targetFiles({ path: `.env${selector}` }, repo)).toEqual([join(repo, ".env")]);
			expect(targetFiles({ path: `.env.none${selector}` }, repo)).toEqual([join(repo, ".env.none")]);
		}
	});

	test("名前にコロンや;のあるファイルは、そのまま扱う", () => {
		put(join(repo, "a:1"), "");
		put(join(repo, "b;c"), "");
		expect(targetFiles({ path: "a:1" }, repo)).toEqual([join(repo, "a:1")]);
		expect(targetFiles({ path: "b;c" }, repo)).toEqual([join(repo, "b;c")]);
	});

	test(";区切り、paths、~、file://を展開し、URLは除く", () => {
		expect(targetFiles({ path: "src; .env:1-2", paths: ["src/a.py"] }, repo)).toEqual(["src", ".env", "src/a.py"].map((p) => join(repo, p)));
		expect(targetFiles({ path: "~/.ssh/config" }, repo)).toEqual([join(realHome, ".ssh/config")]);
		expect(targetFiles({ path: `file://${repo}/.env` }, repo)).toEqual([join(repo, ".env")]);
		expect(targetFiles({ path: "https://example.com/a" }, repo)).toEqual([]);
	});
});

describe("PreToolUse", () => {
	test("終了コード2とdenyは止め、ほかの終了コードは通す", async () => {
		settings(repo, { PreToolUse: [["Bash", "echo だめ >&2; exit 2"], ["Read|Edit", decide("deny", "秘匿")], ["Write", "exit 1"]] });
		const h = load();
		expect(await h.call("bash", { command: "ls" })).toEqual({ block: true, reason: "だめ" });
		expect(await h.call("read", { path: ".env:1-5" })).toEqual({ block: true, reason: "秘匿" });
		expect(await h.call("write", { path: "b.py" })).toBeUndefined();
		expect(await h.call("glob", { path: "src" })).toBeUndefined();
	});

	test("Claude Codeの名前と、行範囲のないfile_pathを渡す", async () => {
		settings(repo, { PreToolUse: [["Read", SAVE]] });
		await load().call("read", { path: ".env:1-5" });
		expect(log()).toEqual([
			{ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { path: ".env:1-5", file_path: join(repo, ".env") }, cwd: repo },
		]);
	});

	test("askは確認画面の答えに従い、画面がなければ止める", async () => {
		settings(repo, { PreToolUse: [["Edit", decide("ask", "編集してよいか")]] });
		const input = { path: "src/a.py" };
		const yes = load({ confirm: () => true });
		expect(await yes.call("edit", input)).toBeUndefined();
		expect(yes.asked).toEqual(["編集してよいか"]);
		expect(await load({ confirm: () => false }).call("edit", input)).toEqual({ block: true, reason: "編集してよいか" });
		expect(await load().call("edit", input)).toEqual({ block: true, reason: "編集してよいか" });
	});

	test("denyがあれば、askの確認を出さずに止める", async () => {
		settings(repo, { PreToolUse: [["Edit", decide("ask", "確認")], ["Edit", decide("deny", "禁止")]] });
		const h = load({ confirm: () => true });
		expect(await h.call("edit", { path: "src/a.py" })).toEqual({ block: true, reason: "禁止" });
		expect(h.asked).toEqual([]);
	});

	test("時間内に終わらなければ、起動したプロセスごと止めて拒否する", async () => {
		settings(repo, { PreToolUse: [["Read", '(sleep 1; touch "$CLAUDE_PROJECT_DIR/leaked") & wait']] });
		expect((await load({ limitMs: 200 }).call("read", { path: "src/a.py" }))?.block).toBe(true);
		await Bun.sleep(1_200);
		expect(existsSync(join(repo, "leaked"))).toBe(false);
	});

	test("リポジトリの外で起動しても、ファイルのあるリポジトリのフックが働く", async () => {
		settings(repo, { PreToolUse: [["Read|Bash", "exit 2"]] });
		const h = load({ cwd: base });
		expect((await h.call("read", { path: "repo/src/a.py" }))?.block).toBe(true);
		expect(await h.call("bash", { command: "ls repo" })).toBeUndefined();
	});

	test("リポジトリの外のファイルにも、起動したリポジトリのフックが働く", async () => {
		settings(repo, { PreToolUse: [["Read", SAVE]] });
		await load().call("read", { path: "~/.ssh/none" });
		expect(log().map((entry) => entry.tool_input.file_path)).toEqual([join(realHome, ".ssh/none")]);
	});
});

test("ホームのユーザー設定は読まない", async () => {
	home = base;
	try {
		settings(base, { PreToolUse: [["Read", "exit 2"]] });
		put(join(base, ".claude/rules/user.md"), "ユーザーのルール");
		const h = load();
		expect(await h.call("read", { path: "src/a.py" })).toBeUndefined();
		expect(await h.result("read", { path: "src/a.py" })).toBeUndefined();
	} finally {
		home = realHome;
	}
});

describe("rulesとPostToolUse", () => {
	beforeEach(() => {
		put(join(repo, ".claude/rules/python.md"), '---\npaths:\n  - "src/**/*.py"\n---\n\n# Python規約\n');
		put(join(repo, ".claude/rules/docs/docs.md"), '---\npaths: "docs/**/*.md"\n---\n# 文書規約\n');
	});

	test("pathsに合うrulesだけを、圧縮されるまで1回渡す", async () => {
		const h = load({ cwd: base });
		const first = await h.result("read", { path: "repo/src/a.py:1-1" });
		expect(first).toContain("# Python規約");
		expect(first).not.toContain("paths:");
		expect(first).not.toContain("文書規約");
		expect(await h.result("edit", { path: "repo/src/a.py" })).toBeUndefined();
		expect(await h.result("write", { path: "repo/docs/x/a.md" })).toContain("# 文書規約");
		await h.emit("session_compact");
		expect(await h.result("read", { path: "repo/src/a.py" })).toContain("# Python規約");
	});

	test("pathsのないrulesは、どのファイルでも渡す", async () => {
		put(join(repo, ".claude/rules/all.md"), "# 全体\n");
		expect(await load().result("read", { path: ".env" })).toContain("# 全体");
	});

	test("書き込みのあとだけ指摘を渡し、失敗した操作では何もしない", async () => {
		settings(repo, { PostToolUse: [["Edit|Write", "echo ruffの指摘 >&2; exit 2"]] });
		const h = load();
		expect(await h.result("edit", { path: "src/a.py" }, true)).toBeUndefined();
		expect(await h.result("read", { path: "src/a.py" })).not.toContain("ruffの指摘");
		expect(await h.result("edit", { path: "src/a.py" })).toBe("ruffの指摘");
	});
});

describe("Stop", () => {
	test("終了コード2なら続けさせ、0なら終わらせる", async () => {
		settings(repo, { Stop: [[undefined, "echo 確認して >&2; exit 2"]] });
		expect(await load().stop()).toEqual({ decision: "block", reason: "確認して" });
		settings(repo, { Stop: [[undefined, "true"]] });
		expect(await load().stop()).toBeUndefined();
	});

	test("長いフックは裏で続け、終わったら指摘を1回だけ渡す", async () => {
		settings(repo, { Stop: [[undefined, `${SAVE}; sleep 0.6; echo 生成した >&2; exit 2`]] });
		const h = load({ limitMs: 200 });
		expect(await h.stop()).toBeUndefined();
		expect(h.sent).toEqual([]);
		await Bun.sleep(700);
		expect(h.sent).toEqual([{ content: "生成した", options: { triggerTurn: true } }]);
	});

	test("裏で動いている間の次のStopは、二重に起動せず同じ結果を受け取る", async () => {
		settings(repo, { Stop: [[undefined, `${SAVE}; sleep 0.6; echo 生成した >&2; exit 2`]] });
		const h = load({ limitMs: 400 });
		expect(await h.stop()).toBeUndefined();
		expect(await h.stop()).toEqual({ decision: "block", reason: "生成した" });
		await Bun.sleep(100);
		expect(h.sent).toEqual([]);
		expect(log()).toHaveLength(1);
	});

	test("セッションが終わったら、裏のフックを止めて何も渡さない", async () => {
		settings(repo, { Stop: [[undefined, 'sleep 0.6; touch "$CLAUDE_PROJECT_DIR/leaked"; exit 2']] });
		const h = load({ limitMs: 100 });
		await h.stop();
		await h.emit("session_shutdown");
		await Bun.sleep(800);
		expect(existsSync(join(repo, "leaked"))).toBe(false);
		expect(h.sent).toEqual([]);
	});
});
