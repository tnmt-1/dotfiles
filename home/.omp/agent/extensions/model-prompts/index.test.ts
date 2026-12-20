import { describe, expect, mock, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

mock.module("node:fs", () => ({
	readFileSync: (path: string) => `${path}の中身\n`,
}));

// index.tsが読む@oh-my-pi/*は型だけなので、mockのあとに読み込めばよい
const { default: modelPrompts, selectsModel } = await import("./index");

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

function promptFor(model: { provider: string; id: string } | undefined) {
	let handler: Handler | undefined;
	modelPrompts({ on: (_event: string, h: Handler) => (handler = h) } as never);
	const ctx = { model, ui: { notify: () => {} } };
	return handler?.({ type: "before_agent_start", prompt: "依頼", systemPrompt: ["元のプロンプト"] }, ctx) as
		| { systemPrompt: string[] }
		| undefined;
}

const base = join(homedir(), ".agents/base.md");
const always = join(homedir(), ".agents/skills/nihongo/ALWAYS.md");

describe("model-prompts", () => {
	test("Claude系のモデルにはbase.mdとnihongoのALWAYS.mdを足す", () => {
		expect(promptFor({ provider: "anthropic", id: "claude-opus-5-5" })?.systemPrompt).toEqual([
			"元のプロンプト",
			`<proper_model_prompts>\n${base}の中身\n\n${always}の中身\n</proper_model_prompts>`,
		]);
	});

	test("Claude系でないモデルにはbase.mdだけを足す", () => {
		expect(promptFor({ provider: "github-copilot", id: "gpt-6-luna" })?.systemPrompt).toEqual([
			"元のプロンプト",
			`<proper_model_prompts>\n${base}の中身\n</proper_model_prompts>`,
		]);
	});

	test("モデルが決まっていなければ何も足さない", () => {
		expect(promptFor(undefined)).toBeUndefined();
	});

	test("型はprovider/idとidのどちらにも合わせ、!の型に合うモデルは外す", () => {
		const opus = { provider: "anthropic", id: "claude-opus-5-5" };
		expect(selectsModel(["anthropic/*"], opus)).toBe(true);
		expect(selectsModel(["CLAUDE-*"], opus)).toBe(true);
		expect(selectsModel(["*claude*", "!*opus*"], opus)).toBe(false);
	});
});
