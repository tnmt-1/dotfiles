// Drives the built-in browser of the ADE (agent development environment) that runs the script.
// Backends: Orca (`orca` CLI), Muxy (`muxy browser`), and agent-browser outside an ADE.

export type Env = Record<string, string | undefined>;
export type Ade = "orca" | "muxy";
export type BrowserChoice = { kind: "orca" } | { kind: "muxy" } | { kind: "profile"; path: string } | { kind: "auto" } | { kind: "cdp"; target: string };

export const BROWSER_HELP = `--browser MODE（環境変数 ADE_BROWSER でも指定できる。省くと動いているADEから選ぶ）:
  orca              Orcaの組み込みブラウザ（Orcaの端末で動かしたときの既定）
  muxy              Muxyの組み込みブラウザ（Muxyの端末で動かしたときの既定）
  profile           agent-browserの専用プロファイル（ADEの外での既定）
  profile:<dir>     agent-browserで指定したプロファイルのディレクトリを使う
  auto              agent-browserで起動中のChromeに接続する（リモートデバッグが有効なとき）
  cdp:<port|url>    agent-browserでCDPのポートかURLに接続する
`;

export function detectAde(env: Env): Ade | undefined {
  if (env.ORCA_CLI_COMMAND || env.ORCA_TERMINAL_HANDLE) return "orca";
  if (env.MUXY_SESSION_ID) return "muxy";
  return undefined;
}

export function parseBrowser(value: string | undefined, defaultProfile: string): BrowserChoice {
  if (!value || value === "profile") return { kind: "profile", path: defaultProfile };
  if (value === "orca" || value === "muxy" || value === "auto") return { kind: value };
  if (value.startsWith("profile:")) return { kind: "profile", path: value.slice("profile:".length) };
  if (value.startsWith("cdp:")) return { kind: "cdp", target: value.slice("cdp:".length) };
  throw new Error(`--browserの値が不正です: ${value}（orca、muxy、profile、profile:<dir>、auto、cdp:<port|url>のいずれか）`);
}

export function chooseBrowser(flag: string | undefined, env: Env, defaultProfile: string): BrowserChoice {
  return parseBrowser(flag ?? env.ADE_BROWSER ?? detectAde(env), defaultProfile);
}

// Sites such as X reject headless Chrome's default "HeadlessChrome" user agent.
export const USER_AGENT =
  process.env.ADE_BROWSER_USER_AGENT ?? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

export function agentBrowserArgs(choice: BrowserChoice): string[] {
  switch (choice.kind) {
    case "profile":
      return ["--profile", choice.path, "--user-agent", USER_AGENT];
    case "auto":
      return ["--auto-connect"];
    case "cdp":
      return ["--cdp", choice.target];
    default:
      throw new Error(`${choice.kind}はagent-browserの接続方法ではありません`);
  }
}

// Runs one CLI command and returns its parsed result.
export type CliRunner = (args: string[], stdin?: string) => Promise<any>;

export interface Tab {
  // Evaluates a JavaScript expression in the page; a returned promise is awaited and the value must be JSON-serializable.
  eval<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

export interface Browser {
  open(url: string): Promise<Tab>;
  // Opens a page for the user to log in and leaves it open; returns where to log in.
  openForLogin(url: string): Promise<string>;
}

// ADE CLIs return eval results in different shapes, so the page serializes the value itself.
const serialized = (expression: string) => `(async () => JSON.stringify(await (${expression})))()`;
const parseSerialized = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);

async function spawnText(command: string[], stdin?: string) {
  const proc = Bun.spawn(command, { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { out, err, code: await proc.exited };
}

// ---- Orca ----------------------------------------------------------------

const ORCA = process.env.ORCA_CLI_COMMAND || "orca";

export const orcaRunner: CliRunner = async (args) => {
  const { out, err } = await spawnText([ORCA, ...args, "--json"]);
  let parsed: any;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error(`orcaの出力を読めませんでした（${args.slice(0, 2).join(" ")}）: ${(err || out).trim().slice(0, 500)}`);
  }
  if (!parsed.ok) throw new Error(`orca ${args.slice(0, 2).join(" ")}が失敗しました: ${JSON.stringify(parsed.error ?? err.trim())}`);
  return parsed.result;
};

export function orcaBrowser(run: CliRunner = orcaRunner): Browser {
  return {
    async open(url) {
      const page: string = (await run(["tab", "create", "--url", url])).browserPageId;
      const tab: Tab = {
        eval: async (expression) => parseSerialized((await run(["eval", "--page", page, "--expression", serialized(expression)])).result),
        close: async () => {
          await run(["tab", "close", "--page", page]);
        },
      };
      try {
        await run(["wait", "--page", page, "--load", "load"]);
      } catch (error) {
        await tab.close().catch(() => {});
        throw error;
      }
      return tab;
    },
    async openForLogin(url) {
      const { browserPageId } = await run(["tab", "create", "--url", url, "--focus"]);
      return `Orcaの組み込みブラウザにログインページを開きました（browserPageId: ${browserPageId}）。そのタブでログインしてください。ログイン状態はOrcaのブラウザに残ります。`;
    },
  };
}

// ---- Muxy ----------------------------------------------------------------

const MUXY = process.env.MUXY_CLI_COMMAND || "muxy";

export const muxyRunner: CliRunner = async (args) => {
  const { out, err, code } = await spawnText([MUXY, ...args]);
  if (code !== 0) throw new Error(`muxy ${args.slice(0, 2).join(" ")}が失敗しました: ${(err || out).trim().slice(0, 500)}`);
  return out;
};

export function muxyBrowser(run: CliRunner = muxyRunner): Browser {
  return {
    async open(url) {
      const id = String(await run(["browser", "open", url])).trim();
      const tab: Tab = {
        eval: async (expression) => parseSerialized(JSON.parse(await run(["browser", "eval", id, serialized(expression)]))),
        close: async () => {
          await run(["browser", "close", id]);
        },
      };
      try {
        await run(["browser", "wait", id, "--function", "document.readyState === 'complete'", "--timeout-ms", "20000"]);
      } catch (error) {
        await tab.close().catch(() => {});
        throw error;
      }
      return tab;
    },
    async openForLogin(url) {
      const id = String(await run(["browser", "open", url])).trim();
      return `Muxyの組み込みブラウザにログインページを開きました（タブID: ${id}）。そのタブでログインしてください。ログイン状態はMuxyのブラウザに残ります。`;
    },
  };
}

// ---- agent-browser (outside an ADE) --------------------------------------

const AGENT_BROWSER = process.env.ADE_AGENT_BROWSER ?? "agent-browser";

export function agentBrowserRunner(choice: BrowserChoice, session: string, extra: string[] = []): CliRunner {
  const base = ["--session", session, "--json", ...agentBrowserArgs(choice), ...extra];
  return async (args, stdin) => {
    const { out, err } = await spawnText([AGENT_BROWSER, ...base, ...args], stdin);
    let parsed: any;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error(`agent-browserの出力を読めませんでした（${args[0]}）: ${(err || out).trim().slice(0, 500)}`);
    }
    if (!parsed.success) throw new Error(`agent-browser ${args[0]}が失敗しました: ${parsed.error ?? err.trim()}`);
    return parsed.data;
  };
}

// With its own profile, agent-browser launches a browser per run and closes it afterwards.
// Attached to the user's Chrome (auto, cdp), it opens and closes only its own tab.
export function agentBrowser(choice: BrowserChoice, run: CliRunner, headedRun?: CliRunner): Browser {
  const external = choice.kind !== "profile";
  return {
    async open(url) {
      let closeArgs = ["close"];
      if (external) closeArgs = ["tab", "close", (await run(["tab", "new", url])).tabId];
      else await run(["open", url]);
      return {
        eval: async (expression) => (await run(["eval", "--stdin"], expression)).result,
        close: async () => {
          await run(closeArgs);
        },
      };
    },
    async openForLogin(url) {
      if (choice.kind !== "profile" || !headedRun)
        throw new Error("接続先のChromeで直接ログインしてください（loginはagent-browserの専用プロファイルでだけ使います）。");
      await headedRun(["open", url]);
      return `ブラウザでログインしてください。ログイン状態は ${choice.path} に保存されます。終わったらブラウザを閉じてください。`;
    },
  };
}

export function browserFor(choice: BrowserChoice, { session }: { session: string }): Browser {
  switch (choice.kind) {
    case "orca":
      return orcaBrowser();
    case "muxy":
      return muxyBrowser();
    default:
      return agentBrowser(choice, agentBrowserRunner(choice, session), agentBrowserRunner(choice, session, ["--headed"]));
  }
}

// Opens a tab, hands it to `work`, and always closes it.
export async function withTab<T>(browser: Browser, url: string, work: (tab: Tab) => Promise<T>): Promise<T> {
  const tab = await browser.open(url);
  try {
    return await work(tab);
  } finally {
    await tab.close().catch(() => {});
  }
}
