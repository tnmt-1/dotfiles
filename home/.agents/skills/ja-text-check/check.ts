#!/usr/bin/env bun
// 日本語の文面を textlint（文章用の設定）と noslop で検査する。
// 使い方: bun check.ts <下書きのファイル.md>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintChangedFile } from "/Users/tnmt/.agents/hooks/textlint/textlint";

const src = process.argv[2];
if (!src) {
	console.error("usage: bun check.ts <draft.md>");
	process.exit(2);
}

// 作業中のプロジェクトの .textlintrc ではなく文章用の設定を使うため、一時ディレクトリで検査する
const dir = mkdtempSync(join(tmpdir(), "ja-text-check-"));
try {
	const path = join(dir, "draft.md");
	copyFileSync(src, path);
	const issues = await lintChangedFile(path, "all", dir);
	console.log(`## textlint: ${issues.length}件`);
	for (const i of issues) console.log(`- ${i.line}行目 ${i.ruleId}: ${i.message}`);
	const noslop = spawnSync("noslop", ["check", "--report", "brief", "--format", "toon", path], { encoding: "utf8" });
	console.log("## noslop");
	console.log((noslop.stdout || noslop.stderr || "").trim() || "指摘なし");
} finally {
	rmSync(dir, { recursive: true, force: true });
}
