import { describe, expect, test } from "bun:test";
import {
  USER_AGENT,
  agentBrowser,
  agentBrowserArgs,
  chooseBrowser,
  detectAde,
  muxyBrowser,
  orcaBrowser,
  parseBrowser,
  withTab,
  type CliRunner,
} from "./ade-browser.ts";

const PROFILE = "/home/me/.agent-browser/profiles/test";

describe("detectAde", () => {
  test("Orcaの端末ならorca、Muxyの端末ならmuxy、どちらでもなければundefined", () => {
    expect(detectAde({ ORCA_CLI_COMMAND: "/Applications/Orca.app/Contents/Resources/bin/orca" })).toBe("orca");
    expect(detectAde({ ORCA_TERMINAL_HANDLE: "term_1" })).toBe("orca");
    expect(detectAde({ MUXY_SESSION_ID: "s1" })).toBe("muxy");
    expect(detectAde({ T3CODE_TELEMETRY_ENABLED: "false" })).toBeUndefined();
  });
});

describe("parseBrowser", () => {
  test("値がなければagent-browserの専用プロファイル", () => {
    expect(parseBrowser(undefined, PROFILE)).toEqual({ kind: "profile", path: PROFILE });
    expect(parseBrowser("profile", PROFILE)).toEqual({ kind: "profile", path: PROFILE });
  });

  test("ADEの名前とagent-browserの接続方法を読む", () => {
    expect(parseBrowser("orca", PROFILE)).toEqual({ kind: "orca" });
    expect(parseBrowser("muxy", PROFILE)).toEqual({ kind: "muxy" });
    expect(parseBrowser("profile:/tmp/p", PROFILE)).toEqual({ kind: "profile", path: "/tmp/p" });
    expect(parseBrowser("auto", PROFILE)).toEqual({ kind: "auto" });
    expect(parseBrowser("cdp:9222", PROFILE)).toEqual({ kind: "cdp", target: "9222" });
  });

  test("不明な値はエラー", () => {
    expect(() => parseBrowser("safari", PROFILE)).toThrow("--browser");
  });
});

describe("chooseBrowser", () => {
  test("--browser、ADE_BROWSER、動いているADE、専用プロファイルの順に選ぶ", () => {
    const env = { ADE_BROWSER: "cdp:9222", ORCA_CLI_COMMAND: "orca" };
    expect(chooseBrowser("muxy", env, PROFILE)).toEqual({ kind: "muxy" });
    expect(chooseBrowser(undefined, env, PROFILE)).toEqual({ kind: "cdp", target: "9222" });
    expect(chooseBrowser(undefined, { ORCA_CLI_COMMAND: "orca" }, PROFILE)).toEqual({ kind: "orca" });
    expect(chooseBrowser(undefined, {}, PROFILE)).toEqual({ kind: "profile", path: PROFILE });
  });
});

describe("agentBrowserArgs", () => {
  test("専用プロファイルにはheadlessと分からないUser-Agentを付ける", () => {
    expect(agentBrowserArgs({ kind: "profile", path: PROFILE })).toEqual(["--profile", PROFILE, "--user-agent", USER_AGENT]);
    expect(USER_AGENT).not.toContain("Headless");
    expect(agentBrowserArgs({ kind: "auto" })).toEqual(["--auto-connect"]);
    expect(agentBrowserArgs({ kind: "cdp", target: "9222" })).toEqual(["--cdp", "9222"]);
  });
});

// Records each CLI call and answers from `reply`.
function fakeRunner(reply: (args: string[], stdin?: string) => unknown) {
  const calls: { args: string[]; stdin?: string }[] = [];
  const run: CliRunner = async (args, stdin) => {
    calls.push({ args, stdin });
    return reply(args, stdin);
  };
  return { run, calls };
}

describe("orcaBrowser", () => {
  const orca = () =>
    fakeRunner((args) => {
      if (args[0] === "tab" && args[1] === "create") return { browserPageId: "page-1" };
      if (args[0] === "eval") return { result: JSON.stringify({ ok: 1 }) };
      return {};
    });

  test("背面にタブを開き、読み込みを待ち、ページ内で評価した値をJSONで受け取り、タブを閉じる", async () => {
    const { run, calls } = orca();
    const value = await withTab(orcaBrowser(run), "https://example.com/", (tab) => tab.eval("1 + 1"));
    expect(value).toEqual({ ok: 1 });
    expect(calls[0].args).toEqual(["tab", "create", "--url", "https://example.com/"]);
    expect(calls[1].args).toEqual(["wait", "--page", "page-1", "--load", "load"]);
    expect(calls[2].args.slice(0, 4)).toEqual(["eval", "--page", "page-1", "--expression"]);
    expect(calls[2].args[4]).toContain("await (1 + 1)");
    expect(calls.at(-1)!.args).toEqual(["tab", "close", "--page", "page-1"]);
  });

  test("途中で失敗してもタブを閉じる", async () => {
    const { run, calls } = orca();
    await expect(
      withTab(orcaBrowser(run), "https://example.com/", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls.at(-1)!.args).toEqual(["tab", "close", "--page", "page-1"]);
  });

  test("ログイン用のタブは前面に開き、閉じない", async () => {
    const { run, calls } = orca();
    const message = await orcaBrowser(run).openForLogin("https://example.com/login");
    expect(calls.map((c) => c.args)).toEqual([["tab", "create", "--url", "https://example.com/login", "--focus"]]);
    expect(message).toContain("page-1");
  });
});

describe("muxyBrowser", () => {
  const muxy = () =>
    fakeRunner((args) => {
      if (args[1] === "open") return "tab-7\n";
      if (args[1] === "eval") return JSON.stringify(JSON.stringify({ ok: 1 }));
      return "";
    });

  test("タブを開き、読み込みを待ち、評価した値を受け取り、タブを閉じる", async () => {
    const { run, calls } = muxy();
    const value = await withTab(muxyBrowser(run), "https://example.com/", (tab) => tab.eval("1 + 1"));
    expect(value).toEqual({ ok: 1 });
    expect(calls[0].args).toEqual(["browser", "open", "https://example.com/"]);
    expect(calls[1].args.slice(0, 3)).toEqual(["browser", "wait", "tab-7"]);
    expect(calls[2].args.slice(0, 3)).toEqual(["browser", "eval", "tab-7"]);
    expect(calls.at(-1)!.args).toEqual(["browser", "close", "tab-7"]);
  });
});

describe("agentBrowser", () => {
  const ab = () =>
    fakeRunner((args) => {
      if (args[0] === "tab" && args[1] === "new") return { tabId: "t9" };
      if (args[0] === "eval") return { result: { ok: 1 } };
      return {};
    });

  test("専用プロファイルではブラウザを起動して開き、終わったらブラウザごと閉じる", async () => {
    const { run, calls } = ab();
    const value = await withTab(agentBrowser({ kind: "profile", path: PROFILE }, run), "https://example.com/", (tab) => tab.eval("1 + 1"));
    expect(value).toEqual({ ok: 1 });
    expect(calls[0].args).toEqual(["open", "https://example.com/"]);
    expect(calls[1]).toEqual({ args: ["eval", "--stdin"], stdin: "1 + 1" });
    expect(calls.at(-1)!.args).toEqual(["close"]);
  });

  test("起動中のChromeに接続したときは、開いたタブだけを閉じる", async () => {
    const { run, calls } = ab();
    await withTab(agentBrowser({ kind: "auto" }, run), "https://example.com/", async () => {});
    expect(calls[0].args).toEqual(["tab", "new", "https://example.com/"]);
    expect(calls.at(-1)!.args).toEqual(["tab", "close", "t9"]);
    expect(calls.some((c) => c.args[0] === "close")).toBe(false);
  });

  test("ログインは専用プロファイルで画面を出したブラウザを開く", async () => {
    const { run } = ab();
    const headed = fakeRunner(() => ({}));
    const message = await agentBrowser({ kind: "profile", path: PROFILE }, run, headed.run).openForLogin("https://example.com/login");
    expect(headed.calls[0].args).toEqual(["open", "https://example.com/login"]);
    expect(message).toContain(PROFILE);
    await expect(agentBrowser({ kind: "auto" }, run).openForLogin("https://example.com/login")).rejects.toThrow("Chrome");
  });
});
