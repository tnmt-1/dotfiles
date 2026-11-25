#!/usr/bin/env bun
// Read-only X (Twitter) CLI: read one post through FxTwitter, search through agent-browser.

import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const LOAD_TIMEOUT_MS = 20_000;
const POLL_MS = 500;
const SCROLL_WAIT_MS = 1_500;
const MAX_IDLE_SCROLLS = 3;
const MAX_SCROLLS = 40;
const SESSION = "x-search";
const AGENT_BROWSER = process.env.X_SEARCH_AGENT_BROWSER ?? "agent-browser";
export const DEFAULT_PROFILE = join(homedir(), ".agent-browser", "profiles", "x-search");
// X rejects headless Chrome's default "HeadlessChrome" user agent with an HTTP error.
export const USER_AGENT =
  process.env.X_SEARCH_USER_AGENT ??
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

export type Media = { type: string; url: string; thumbnail?: string; alt?: string };
export type Post = { user: string; handle: string; time: string; url: string; text: string };
export type Unavailable = { url: string; unavailable: string };
export type FullPost = Post & { media: Media[]; quote: FullPost | Unavailable | null };
type RawArticle = { userName: string; time: string | null; href: string | null; text: string };

// ---- pure helpers -------------------------------------------------------

export function parseUserName(text: string): { user: string; handle: string | null } {
  const match = /^(.*)@([A-Za-z0-9_]{1,15})(?:·.*)?$/s.exec(text.trim());
  if (!match) return { user: text.trim(), handle: null };
  return { user: match[1].trim(), handle: match[2] };
}

export function normalizeArticle(raw: RawArticle): Post | null {
  if (!raw.time || !raw.href) return null;
  const url = new URL(raw.href, "https://x.com").href;
  const { user, handle } = parseUserName(raw.userName);
  return { user, handle: handle ?? new URL(url).pathname.split("/")[1], time: raw.time, url, text: raw.text };
}

export function mergeUnique(list: Post[], items: (Post | null)[]): number {
  const seen = new Set(list.map((post) => post.url));
  let added = 0;
  for (const post of items) {
    if (!post || seen.has(post.url)) continue;
    seen.add(post.url);
    list.push(post);
    added++;
  }
  return added;
}

export function searchUrl(query: string, latest: boolean): string {
  return `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query${latest ? "&f=live" : ""}`;
}

export function pageState({ url, articles, empty }: { url: string; articles: number; empty: boolean }) {
  if (/^https:\/\/(x|twitter)\.com\/(i\/flow\/login|login|i\/jf\/onboarding)/.test(url)) return "login";
  if (articles > 0) return "ready";
  if (empty) return "empty";
  return "loading";
}

export function statusId(urlOrId: string): string {
  const input = String(urlOrId).trim();
  if (/^\d+$/.test(input)) return input;
  const match = /\/status(?:es)?\/(\d+)/.exec(input);
  if (!match) throw new Error(`ポストのURLではありません: ${input}`);
  return match[1];
}

function toPost(status: any): FullPost | Unavailable {
  if (status.type === "tombstone") return { url: status.url, unavailable: status.reason };
  return {
    user: status.author.name,
    handle: status.author.screen_name,
    time: new Date(status.created_timestamp * 1000).toISOString(),
    url: status.url,
    text: status.text,
    media: (status.media?.all ?? []).map((m: any) => ({
      type: m.type,
      url: m.url,
      ...(m.thumbnail_url && { thumbnail: m.thumbnail_url }),
      ...(m.altText && { alt: m.altText }),
    })),
    quote: status.quote ? toPost(status.quote) : null,
  } as FullPost;
}

export function fromFxTwitter(body: any): FullPost {
  if (body.code !== 200 || !body.status) {
    throw new Error(`FxTwitterでポストを読めませんでした（${body.code} ${body.message ?? ""}）`);
  }
  return toPost(body.status) as FullPost;
}

export async function readPost(url: string): Promise<FullPost> {
  const id = statusId(url);
  const res = await fetch(`https://api.fxtwitter.com/2/status/${id}`);
  const body = await res.json().catch(() => ({ code: res.status, message: res.statusText }));
  return fromFxTwitter(body);
}

// ---- browser connection -------------------------------------------------

export type BrowserMode = { kind: "profile"; path: string } | { kind: "auto" } | { kind: "cdp"; target: string };

export function parseBrowserMode(value: string | undefined): BrowserMode {
  if (!value || value === "profile") return { kind: "profile", path: DEFAULT_PROFILE };
  if (value === "auto") return { kind: "auto" };
  if (value.startsWith("profile:")) return { kind: "profile", path: value.slice("profile:".length) };
  if (value.startsWith("cdp:")) return { kind: "cdp", target: value.slice("cdp:".length) };
  throw new Error(`--browserの値が不正です: ${value}（profile、profile:<dir>、auto、cdp:<port|url>のいずれか）`);
}

export function connectionArgs(mode: BrowserMode): string[] {
  switch (mode.kind) {
    case "profile":
      return ["--profile", mode.path, "--user-agent", USER_AGENT];
    case "auto":
      return ["--auto-connect"];
    case "cdp":
      return ["--cdp", mode.target];
  }
}

// Runs one agent-browser command and returns `data` from its JSON output.
export type Runner = (args: string[], stdin?: string) => Promise<any>;

export function agentBrowserRunner(mode: BrowserMode, extra: string[] = []): Runner {
  const base = ["--session", SESSION, "--json", ...connectionArgs(mode), ...extra];
  return async (args, stdin) => {
    const proc = Bun.spawn([AGENT_BROWSER, ...base, ...args], {
      stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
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

// ---- page scripts (run in the browser; must stay self-contained) --------

function readArticles() {
  const textOf = (root: Element) => {
    const clone = root.cloneNode(true) as Element;
    for (const img of clone.querySelectorAll("img")) img.replaceWith(img.alt);
    for (const a of clone.querySelectorAll("a")) {
      const shown = a.textContent ?? "";
      if (!/^https?:\/\//.test(shown)) continue;
      a.replaceWith(shown.endsWith("…") ? (a as HTMLAnchorElement).href : shown);
    }
    return clone.textContent ?? "";
  };
  const outsideQuote = (el: Element) => !el.closest('div[role="link"]');
  return [...document.querySelectorAll('article[data-testid="tweet"]')].map((article) => {
    const name = [...article.querySelectorAll('[data-testid="User-Name"]')].find(outsideQuote);
    const time = [...article.querySelectorAll("time[datetime]")].find(outsideQuote);
    const text = [...article.querySelectorAll('[data-testid="tweetText"]')].find(outsideQuote);
    return {
      userName: name ? textOf(name) : "",
      time: time?.getAttribute("datetime") ?? null,
      href: time?.closest("a")?.getAttribute("href") ?? null,
      text: text ? textOf(text) : "",
    };
  });
}

function countState() {
  return {
    url: location.href,
    articles: document.querySelectorAll('article[data-testid="tweet"]').length,
    empty: !!document.querySelector('[data-testid="emptyState"]'),
  };
}

function scrollDown() {
  window.scrollBy(0, window.innerHeight * 2);
  return true;
}

const script = (fn: Function) => `(${fn.toString()})()`;

// ---- search -------------------------------------------------------------

export type SearchOptions = {
  limit?: number;
  latest?: boolean;
  external?: boolean; // attached to the user's own Chrome: open/close a tab, keep the browser
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForResults(run: Runner, query: string, sleep: (ms: number) => Promise<void>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = pageState((await run(["eval", "--stdin"], script(countState))).result);
    if (state === "ready") return;
    if (state === "login") throw new Error("Xにログインしていません（ログイン画面に移動しました）。`x-search login`でログインしてから、もう一度実行してください。");
    if (state === "empty") throw new Error(`検索結果が0件でした: ${query}`);
    await sleep(POLL_MS);
  }
  throw new Error(`検索結果の読み込みが${timeoutMs / 1000}秒以内に終わりませんでした: ${query}（Xの障害、レート制限、またはログイン切れの可能性があります）`);
}

export async function search(run: Runner, query: string, options: SearchOptions = {}): Promise<Post[]> {
  const { limit = DEFAULT_LIMIT, latest = true, external = false, sleep = realSleep, timeoutMs = LOAD_TIMEOUT_MS } = options;
  const want = Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT);
  const url = searchUrl(query, latest);
  let tabId: string | null = null;
  try {
    if (external) tabId = (await run(["tab", "new", url])).tabId;
    else await run(["open", url]);
    await waitForResults(run, query, sleep, timeoutMs);
    const posts: Post[] = [];
    let idle = 0;
    for (let round = 0; round <= MAX_SCROLLS && posts.length < want && idle < MAX_IDLE_SCROLLS; round++) {
      const raw: RawArticle[] = (await run(["eval", "--stdin"], script(readArticles))).result;
      const added = mergeUnique(posts, raw.map(normalizeArticle));
      idle = added === 0 ? idle + 1 : 0;
      if (posts.length >= want) break;
      await run(["eval", "--stdin"], script(scrollDown));
      await sleep(SCROLL_WAIT_MS);
    }
    return posts.slice(0, want);
  } finally {
    if (external) {
      if (tabId) await run(["tab", "close", tabId]).catch(() => {});
    } else {
      await run(["close"]).catch(() => {});
    }
  }
}

// ---- CLI ----------------------------------------------------------------

export type Command =
  | { name: "read-post"; url: string; format: "json" | "text" }
  | { name: "search"; query: string; limit: number; latest: boolean; browser: BrowserMode; format: "json" | "text" }
  | { name: "login"; browser: BrowserMode }
  | { name: "help" };

export function parseArgs(argv: string[]): Command {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") return { name: "help" };
  const positional: string[] = [];
  let format: "json" | "text" = "json";
  let limit = DEFAULT_LIMIT;
  let latest = true;
  let browser = process.env.X_SEARCH_BROWSER;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${arg}に値がありません`);
      return v;
    };
    if (arg === "--text") format = "text";
    else if (arg === "--json") format = "json";
    else if (arg === "--top") latest = false;
    else if (arg === "--latest") latest = true;
    else if (arg === "--limit") {
      limit = Number(value());
      if (!Number.isFinite(limit)) throw new Error("--limitには数を渡してください");
    } else if (arg === "--browser") browser = value();
    else if (arg.startsWith("--")) throw new Error(`不明なオプションです: ${arg}`);
    else positional.push(arg);
  }
  switch (name) {
    case "read-post":
      if (positional.length !== 1) throw new Error("read-postにはポストのURLかIDを1つ渡してください");
      return { name, url: positional[0], format };
    case "search":
      if (positional.length === 0) throw new Error("searchには検索クエリを渡してください");
      return { name, query: positional.join(" "), limit, latest, browser: parseBrowserMode(browser), format };
    case "login":
      return { name, browser: parseBrowserMode(browser) };
    default:
      throw new Error(`不明なコマンドです: ${name}`);
  }
}

export function formatPost(post: FullPost | Post | Unavailable, indent = ""): string {
  if ("unavailable" in post) return `${indent}[読めないポスト: ${post.unavailable}] ${post.url}`;
  const lines = [`${indent}${post.user} (@${post.handle}) ${post.time}`, `${indent}${post.url}`];
  lines.push(...post.text.split("\n").map((line) => `${indent}${line}`));
  if ("media" in post) {
    for (const m of post.media) lines.push(`${indent}[${m.type}] ${m.url}${m.alt ? ` (${m.alt})` : ""}`);
    if (post.quote) lines.push(`${indent}> 引用:`, formatPost(post.quote, `${indent}> `));
  }
  return lines.join("\n");
}

const HELP = `x-search: Xのポストを読む・検索する（読み取り専用）

使い方:
  x-search read-post <URL|ID> [--text]
  x-search search <クエリ...> [--limit N] [--top] [--browser MODE] [--text]
  x-search login [--browser MODE]

--browser MODE（環境変数 X_SEARCH_BROWSER でも指定できる）:
  profile           専用プロファイル ${DEFAULT_PROFILE}（既定）
  profile:<dir>     指定したプロファイルのディレクトリ
  auto              起動中のChromeに接続する（リモートデバッグが有効なとき）
  cdp:<port|url>    CDPのポートかURLに接続する
`;

async function main(argv: string[]) {
  const cmd = parseArgs(argv);
  switch (cmd.name) {
    case "help":
      process.stdout.write(HELP);
      return;
    case "read-post": {
      const post = await readPost(cmd.url);
      console.log(cmd.format === "text" ? formatPost(post) : JSON.stringify(post, null, 2));
      return;
    }
    case "search": {
      const external = cmd.browser.kind !== "profile";
      const posts = await search(agentBrowserRunner(cmd.browser), cmd.query, { limit: cmd.limit, latest: cmd.latest, external });
      console.log(cmd.format === "text" ? posts.map((p) => formatPost(p)).join("\n\n") : JSON.stringify(posts, null, 2));
      return;
    }
    case "login": {
      if (cmd.browser.kind !== "profile") throw new Error("loginはprofileモードでだけ使います。接続先のChromeで直接ログインしてください。");
      await agentBrowserRunner(cmd.browser, ["--headed"])(["open", "https://x.com/login"]);
      console.log(`ブラウザでXにログインしてください。ログイン状態は ${cmd.browser.path} に保存されます。終わったら \`agent-browser --session ${SESSION} close\` でブラウザを閉じてください。`);
      return;
    }
  }
}

if (import.meta.main) {
  main(Bun.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
