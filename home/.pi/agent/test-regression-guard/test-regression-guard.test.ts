import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import testRegressionGuard from "../extensions/test-regression-guard";

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** pyproject.tomlとa.pyを置いたgitのリポジトリを作る */
function makeRepo(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "test-regression-guard-")));
	dirs.push(root);
	git(root, "init", "-q");
	writeFileSync(join(root, "pyproject.toml"), "");
	writeFileSync(join(root, "a.py"), "x = 1\n");
	return root;
}

function skipFile(root: string): string {
	return git(root, "rev-parse", "--path-format=absolute", "--git-path", "test-regression-guard-skip");
}

type Handler = (event: any, ctx: any) => unknown;
type Settle = { entries: { content: string }[]; continue: boolean } | undefined;

/** a.pyをeditで変えてから応答を終えたときに、拡張が返すものを返す */
async function editAndSettle(root: string): Promise<Settle> {
	const handlers: Record<string, Handler> = {};
	testRegressionGuard({ on: (name: string, handler: Handler) => (handlers[name] = handler) } as any);
	const ctx = { cwd: root };
	await handlers.tool_call({ toolName: "edit", input: { path: "a.py" } }, ctx);
	writeFileSync(join(root, "a.py"), "x = 2\n");
	return (await handlers.agent_before_settle({ outcome: "completed" }, ctx)) as Settle;
}

/** HOMEを空の一時ディレクトリに替え、~/.agentsを用意してからeditAndSettleを呼ぶ */
async function settleWithHome(setup: (notes: string) => void): Promise<Settle> {
	const home = mkdtempSync(join(tmpdir(), "test-regression-guard-home-"));
	dirs.push(home);
	mkdirSync(join(home, ".agents"));
	setup(join(home, ".agents", "test-regression-guard.md"));
	const original = process.env.HOME;
	process.env.HOME = home;
	try {
		return await editAndSettle(makeRepo());
	} finally {
		process.env.HOME = original;
	}
}

describe("test-regression-guard", () => {
	test("省く印がなければ、前後比較を求めてもう1回応答させる", async () => {
		const result = await editAndSettle(makeRepo());
		expect(result?.continue).toBe(true);
		expect(result?.entries[0].content).toContain("テストの前後比較が済んでいません");
	});

	test("gitのディレクトリに省く印があれば、前後比較を求めず、省いたことと理由を表示する", async () => {
		const root = makeRepo();
		writeFileSync(skipFile(root), "全体テストは実行しないとtnmtが決めた\n");
		const result = await editAndSettle(root);
		expect(result?.continue).toBe(false);
		expect(result?.entries).toHaveLength(1);
		expect(result?.entries[0].content).toContain("前後比較を省きました");
		expect(result?.entries[0].content).toContain("全体テストは実行しないとtnmtが決めた");
	});

	test("省く印はワークツリーごとに見る。元のリポジトリの印は、ほかのワークツリーの変更に効かない", async () => {
		const main = makeRepo();
		git(main, "add", ".");
		git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init");
		const worktree = `${main}-wt`;
		dirs.push(worktree);
		git(main, "worktree", "add", "-q", worktree);
		writeFileSync(skipFile(main), "元のリポジトリだけで省く\n");
		const result = await editAndSettle(worktree);
		expect(result?.continue).toBe(true);
	});

	test("~/.agentsに手順のファイルがあれば、案内文の実行のしかたをその中身にする", async () => {
		const result = await settleWithHome((notes) => writeFileSync(notes, "- この端末の手順で比べる\n"));
		const content = result?.entries[0].content;
		expect(content).toContain("- この端末の手順で比べる\n- 実装後にだけある失敗は");
		expect(content).not.toContain("record_test_failures.sh <出力ファイル>");
	});

	test.each([
		["ない", () => {}],
		["切れたリンク", (notes: string) => symlinkSync(`${notes}.missing`, notes)],
	])("手順のファイルが%sときは、汎用の実行のしかたを案内する", async (_, setup) => {
		const result = await settleWithHome(setup);
		expect(result?.continue).toBe(true);
		expect(result?.entries[0].content).toContain("`record_test_failures.sh <出力ファイル> <テストコマンド>`");
	});
});
