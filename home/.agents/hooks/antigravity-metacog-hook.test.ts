import { describe, expect, test } from "bun:test";
import { decide, type TranscriptStep, tokensSinceLastInjection } from "./antigravity-metacog-hook";

const PROMPT = "## 自己点検\n\n見直す";
const injected: TranscriptStep = {
	type: "SYSTEM_MESSAGE",
	content: `The following is a <SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n${PROMPT}\n</SYSTEM_MESSAGE>`,
};
const user: TranscriptStep = { type: "USER_INPUT", content: "依頼" };
const reply = (chars: number): TranscriptStep => ({ type: "PLANNER_RESPONSE", content: "あ".repeat(chars) });

function injectedText(result: object): string | undefined {
	return (result as { injectSteps?: { systemMessage: { systemMessage: string } }[] }).injectSteps?.[0]?.systemMessage
		.systemMessage;
}

describe("tokensSinceLastInjection", () => {
	test("注入した文がなければnull", () => {
		expect(tokensSinceLastInjection([user], PROMPT)).toBeNull();
	});

	test("最後の注入より後の本文、考え、ツール呼び出しを文字数÷4で数える", () => {
		const call: TranscriptStep = { type: "PLANNER_RESPONSE", thinking: "考え", tool_calls: [{ name: "x" }] };
		const expected = Math.ceil(2 / 4) + Math.ceil((2 + JSON.stringify([{ name: "x" }]).length) / 4);
		expect(tokensSinceLastInjection([injected, user, call], PROMPT)).toBe(expected);
	});

	test("コンパクションより前の注入は数えない", () => {
		expect(tokensSinceLastInjection([injected, { type: "CHECKPOINT", content: "要約" }, user], PROMPT)).toBeNull();
	});
});

describe("decide", () => {
	test("会話の最初は注入し、表示は🦉の1行にする", () => {
		const result = decide([user], PROMPT, 100);
		expect(injectedText(result)).toBe(PROMPT);
		expect(result).toMatchObject({ injectSteps: [{ systemMessage: { metadata: { user_markdown: "🦉 metacog #1" } } }] });
	});

	test("前回の注入からの量がしきい値に届かなければ注入しない", () => {
		expect(decide([injected, user, reply(390)], PROMPT, 100)).toEqual({});
	});

	test("しきい値に届いたら入れ直し、回数を数える", () => {
		const result = decide([injected, user, reply(400)], PROMPT, 100);
		expect(injectedText(result)).toBe(PROMPT);
		expect(result).toMatchObject({ injectSteps: [{ systemMessage: { metadata: { user_markdown: "🦉 metacog #2" } } }] });
	});

	test("コンパクションの後は入れ直す", () => {
		expect(injectedText(decide([injected, { type: "CHECKPOINT", content: "要約" }], PROMPT, 100))).toBe(PROMPT);
	});
});
