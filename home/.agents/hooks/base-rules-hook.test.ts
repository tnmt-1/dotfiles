import { describe, expect, test } from "bun:test";
import { checkDecisionId, checkGit, checkTmpRemoval, findViolation, fromAntigravity } from "./base-rules-hook";

describe("/tmpの削除", () => {
	test("展開済みの絶対パスを単独で消すのは通す", () => {
		expect(checkTmpRemoval("rm -rf /tmp/yomi/.yomiyasu")).toBeUndefined();
		expect(checkTmpRemoval("rm -rf /private/tmp/claude-503/scratch/article")).toBeUndefined();
	});

	test("ほかのコマンドと連結した削除は止める", () => {
		expect(checkTmpRemoval("cd /tmp/x && rm -rf build")).toContain("単独");
		expect(checkTmpRemoval("rm -rf /tmp/a; ls")).toContain("単独");
	});

	test("変数・相対パス・ワイルドカードは止める", () => {
		expect(checkTmpRemoval('rm -rf "$TMPDIR/foo"')).toContain("絶対パス");
		expect(checkTmpRemoval("rm -rf /tmp/foo*")).toContain("絶対パス");
	});

	test("heredocや引用符の中の文字列はコマンドと見なさない", () => {
		const heredoc = "mkdir -p /tmp/b && python3 - <<'EOF'\nprint('`rm -rf /tmp/yomi` は単独で')\nEOF\ncat a";
		expect(checkTmpRemoval(heredoc)).toBeUndefined();
		expect(checkTmpRemoval('echo "rm -rf /tmp/a" && ls')).toBeUndefined();
		expect(checkGit("python3 -c 'print(\"git status\")'", true)).toBeUndefined();
	});

	test("/tmpと関係ない削除は対象外", () => {
		expect(checkTmpRemoval("rm -rf node_modules")).toBeUndefined();
		expect(checkTmpRemoval("ls /tmp")).toBeUndefined();
	});

	test.each([
		"cat /tmp/a.log; rm tests/batch/test_probe.py",
		"rm -f src/_probe.py 2>/tmp/err.log; ls",
		'cp a /tmp/a && rm "$HOME/Library/Application Support/Tern/9.json"',
		"cd ~/repo && diff a /tmp/a; rm *.tgz",
		"cat /tmp/a; rm /Users/me/repo/tmp/a",
	])("/tmpを別の用途で使い、ほかの場所を消すのは通す: %s", (command) => {
		expect(checkTmpRemoval(command)).toBeUndefined();
	});

	test.each([
		"T=/tmp/a; rm -rf $T",
		'T=/tmp/a; rm -rf "$T"/build',
		"T=/tmp/a; cd $T && rm -rf build",
		"cd /tmp/a; (cd /repo && ls); rm -rf build",
		"find /tmp/a -name x | xargs rm -f",
		"find /tmp/a -name x -exec rm {} +",
		"rm $(cat /tmp/list)",
		"export HOME=/tmp/h; rm -rf ~/x",
		'ls; rm -rf node_modules "/tmp/a b"',
		"ls; rm -rf \\\n  /tmp/a",
	])("消す先が/tmpか、/tmpの可能性があれば止める: %s", (command) => {
		expect(checkTmpRemoval(command)).toContain("rmは");
	});

	test("作業フォルダが/tmpの下なら、相対パスの削除も止める", () => {
		expect(checkTmpRemoval("cat /tmp/a; rm b", "/private/tmp/work")).toContain("単独");
		expect(checkTmpRemoval("cat /tmp/a; rm b", "/Users/me/repo")).toBeUndefined();
	});
});

describe("gitとjj", () => {
	test("jjのリポジトリでgitを使うと止める", () => {
		expect(checkGit("git status", true)).toContain("jj");
		expect(checkGit("cd repo && git log", true)).toContain("jj");
	});

	test("理由を書いたgit、jj git、jjでないリポジトリは通す", () => {
		expect(checkGit("git log --follow a.ts # git: jjにfollowがない", true)).toBeUndefined();
		expect(checkGit("jj git push", true)).toBeUndefined();
		expect(checkGit("gh pr view", true)).toBeUndefined();
		expect(checkGit("git status", false)).toBeUndefined();
	});
});

describe("決定のID", () => {
	test("PR・コミットメッセージに書くと止める", () => {
		expect(checkDecisionId("Bash", { command: 'gh pr create --body "D-1122 に従う"' })).toContain("ID");
		expect(checkDecisionId("Bash", { command: 'jj describe -m "D-0001の対応"' })).toContain("ID");
	});

	test("文書を書くMCPツールに書くと止める", () => {
		expect(checkDecisionId("mcp__t3-code__pull_request_create", { body: "D-1122" })).toContain("ID");
		expect(checkDecisionId("mcp__claude_ai_Notion__create_page", { text: "D-1122" })).toContain("ID");
	});

	test("kimeta、文書でないコマンド、IDのない文書は通す", () => {
		expect(checkDecisionId("mcp__kimeta__decision_search", { id: "D-1122" })).toBeUndefined();
		expect(checkDecisionId("Bash", { command: "kimeta status D-1107 --to withdrawn --by D-1122" })).toBeUndefined();
		expect(checkDecisionId("Bash", { command: 'gh pr create --body "説明"' })).toBeUndefined();
	});
});

describe("findViolation", () => {
	test("Bash以外の文書でないツールは通す", () => {
		expect(findViolation({ tool_name: "Read", tool_input: { file_path: "/tmp/D-1234" } }, true)).toBeUndefined();
	});
});

describe("Antigravityとpiのツール名", () => {
	test("Antigravityのrun_commandをBashとして判定する", () => {
		const input = fromAntigravity({ toolCall: { name: "run_command", args: { CommandLine: "cd /tmp/a && rm -rf b" } }, cwd: "/tmp" });
		expect(findViolation(input, false)).toContain("単独");
	});

	test("AntigravityのMCPツールに決定のIDを書くと止める", () => {
		expect(checkDecisionId("mcp_slack_send_message", { text: "D-1122" })).toContain("ID");
		expect(checkDecisionId("call_mcp_tool", { ServerName: "notion", Arguments: "D-1122" })).toContain("ID");
		expect(checkDecisionId("call_mcp_tool", { ServerName: "kimeta", Arguments: "D-1122" })).toBeUndefined();
		expect(checkDecisionId("mcp_redmine_read", { id: "D-1122" })).toBeUndefined();
	});
});
