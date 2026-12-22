import { describe, expect, test } from "bun:test";
import { changedLinesFromToolResult } from "./index";

describe("changedLinesFromToolResult", () => {
	test("editの差分から追加・変更した行を取り出す", () => {
		const details = { path: "/x/a.md", diff: " 1|a\n-2|b\n+2|c\n+3|d\n 4|e" };
		expect(changedLinesFromToolResult("edit", details, {}, "/x")).toEqual(new Map([["/x/a.md", new Set([2, 3])]]));
	});

	test("複数ファイルのeditはファイルごとに取り出す", () => {
		const details = {
			perFileResults: [
				{ path: "/x/a.md", diff: "+1|a" },
				{ path: "/x/b.md", diff: "-5|b" },
			],
		};
		expect(changedLinesFromToolResult("edit", details, {}, "/x")).toEqual(
			new Map([
				["/x/a.md", new Set([1])],
				["/x/b.md", new Set()],
			]),
		);
	});

	test("writeはファイル全体を対象にする", () => {
		expect(changedLinesFromToolResult("write", { resolvedPath: "/x/a.md" }, { path: "a.md" }, "/x")).toEqual(
			new Map([["/x/a.md", "all"]]),
		);
	});

	test("内部URLへの書き込みは対象にしない", () => {
		expect(changedLinesFromToolResult("write", {}, { path: "local://memo.md" }, "/x")).toEqual(new Map());
	});
});
