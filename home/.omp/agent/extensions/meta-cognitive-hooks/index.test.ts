import { beforeEach, describe, expect, mock, test } from "bun:test";

type Message = Record<string, unknown> & { role: string };

// 会話は、テストが並べたメッセージをそのまま返す
let conversation: Message[] = [];

mock.module("@oh-my-pi/pi-coding-agent", () => ({
	buildSessionContext: () => ({ messages: conversation }),
}));
mock.module("@oh-my-pi/pi-tui/text/width", () => ({
	truncate: (text: string) => text,
}));

// index.tsが読む@oh-my-pi/*は、ompの外では解決できない。mock.moduleを先に効かせるため、ここで読み込む
const { default: metaCognitiveHooks, estimateTokens, REINJECT_AFTER_TOKENS } = await import("./index");

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

interface Sent {
	message: { customType: string; details: { count: number } };
	options: { deliverAs?: string };
}

function load() {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const sent: Sent[] = [];
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerMessageRenderer: () => {},
		registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, options.handler),
		sendMessage: (message: Sent["message"], options: Sent["options"]) => sent.push({ message, options }),
	};
	const ctx = { ui: { notify: () => {} }, sessionManager: { getEntries: () => [], getLeafId: () => null } };
	const emit = async (event: string, payload: Record<string, unknown>) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = (await handler({ type: event, ...payload }, ctx)) ?? result;
		return result;
	};
	metaCognitiveHooks(pi as never);
	return {
		sent,
		prompt: (reason = "prompt") =>
			emit("before_agent_start", { reason, prompt: "依頼", systemPrompt: [] }) as Promise<
				{ message: Sent["message"] } | undefined
			>,
		toolTurn: (stopReason = "toolUse") =>
			emit("turn_end", {
				turnIndex: 0,
				message: { role: "assistant", stopReason, content: [] },
				toolResults: [{ role: "toolResult", content: [] }],
			}),
		delivered: (message: Message) => emit("message_end", { message }),
		command: (args: string) => commands.get("metacog")?.(args, ctx),
	};
}

const metacog = (count: number): Message => ({ role: "custom", customType: "metacog", content: "…", details: { count } });
const user = (chars: number): Message => ({ role: "user", content: "あ".repeat(chars) });

let h: ReturnType<typeof load>;
beforeEach(() => {
	conversation = [];
	h = load();
});

describe("ユーザーの発言の前", () => {
	test("注入した文が会話になければ入れる", async () => {
		conversation = [user(10)];
		expect((await h.prompt())?.message.details.count).toBe(1);
	});

	test("前回の注入から増えた量が閾値に届かなければ入れない", async () => {
		conversation = [metacog(1), user(REINJECT_AFTER_TOKENS * 4 - 4)];
		expect(await h.prompt()).toBeUndefined();
	});

	test("閾値を超えたら入れ直し、回数を数え続ける", async () => {
		conversation = [metacog(1), user(REINJECT_AFTER_TOKENS * 4)];
		expect((await h.prompt())?.message.details.count).toBe(2);
	});

	test("子エージェントの再開（revive）では入れない", async () => {
		expect(await h.prompt("revive")).toBeUndefined();
	});
});

describe("作業の途中", () => {
	test("ツールの結果のあとは、次のリクエストの前（aside）に入れる", async () => {
		await h.toolTurn();
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0].options.deliverAs).toBe("aside");
	});

	test("中断したターンでは入れない", async () => {
		await h.toolTurn("aborted");
		expect(h.sent).toHaveLength(0);
	});

	test("積んだ文が会話に入るまでは、次のターンでも積まない", async () => {
		await h.toolTurn();
		await h.toolTurn();
		expect(h.sent).toHaveLength(1);
	});

	test("積んだ文が会話に入ったあとは、閾値を超えたらまた積む", async () => {
		await h.toolTurn();
		await h.delivered(user(1));
		await h.toolTurn();
		expect(h.sent).toHaveLength(1);
		await h.delivered(metacog(1));
		conversation = [metacog(1), user(REINJECT_AFTER_TOKENS * 4)];
		await h.toolTurn();
		expect(h.sent.map((s) => s.message.details.count)).toEqual([1, 2]);
	});

	test("積んだ文がセッションの切り替えで捨てられても、次の発言で入れる", async () => {
		await h.toolTurn();
		expect((await h.prompt())?.message.details.count).toBe(1);
	});
});

describe("/metacog", () => {
	test("offのあいだは入れず、nowは次の確認で1回だけ入れる", async () => {
		await h.command("off");
		expect(await h.prompt()).toBeUndefined();
		await h.command("now");
		expect(await h.prompt()).toBeDefined();
		expect(await h.prompt()).toBeUndefined();
	});
});

describe("見積もり", () => {
	test("piと同じく文字数÷4で数え、画像は4800文字として数える", () => {
		const message = {
			role: "user",
			content: [
				{ type: "text", text: "a".repeat(8) },
				{ type: "image", data: "", mimeType: "image/png" },
			],
		};
		expect(estimateTokens(message as never)).toBe(2 + 1200);
	});
});
