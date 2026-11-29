#!/usr/bin/env bun
// Read-only Reddit CLI that searches and reads posts through Orca's built-in browser.
// Reddit refuses logged-out requests from plain HTTP clients, so each request runs as fetch() inside a logged-in tab.

const ORCA = process.env.ORCA_CLI_COMMAND || "orca";
const ORIGIN = "https://www.reddit.com";
const TAB_URL = `${ORIGIN}/robots.txt`;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_COMMENTS = 100;
const DEFAULT_DEPTH = 5;

export const SORTS = ["relevance", "hot", "top", "new", "comments"] as const;
export const TIMES = ["hour", "day", "week", "month", "year", "all"] as const;
export type Sort = (typeof SORTS)[number];
export type Time = (typeof TIMES)[number];

export type Post = {
  id: string;
  subreddit: string;
  title: string;
  author: string;
  time: string;
  score: number;
  comments: number;
  url: string;
  text: string;
  link?: string;
};
export type Comment = { id: string; author: string; time: string; score: number; depth: number; text: string; replies: Comment[] };
export type Thread = { post: Post; comments: Comment[]; more: number };
export type SearchResult = Omit<Post, "text" | "link">;
export type SearchQuery = { query: string; subreddit?: string; sort: Sort; time: Time; limit: number };
export type ThreadOptions = { limit: number; depth: number };

// ---- pure helpers -------------------------------------------------------

export function postId(input: string): string {
  const value = String(input).trim();
  const fromUrl = /\/comments\/([a-z0-9]+)/i.exec(value) ?? /^https?:\/\/redd\.it\/([a-z0-9]+)/i.exec(value);
  if (fromUrl) return fromUrl[1];
  const bare = /^(?:t3_)?([a-z0-9]+)$/i.exec(value);
  if (bare) return bare[1];
  throw new Error(`投稿のURLではありません: ${value}`);
}

const subredditName = (name: string) => name.replace(/^\/?r\//i, "");

export function searchPath({ query, subreddit, sort, time }: SearchQuery): string {
  const params = new URLSearchParams({ q: query, type: "posts", sort, t: time });
  const base = subreddit ? `/r/${subredditName(subreddit)}` : "";
  return `${base}/search/?${params}`;
}

export function threadPath(id: string, { limit, depth }: ThreadOptions): string {
  return `/comments/${id}.json?limit=${limit}&depth=${depth}&sort=top&raw_json=1`;
}

const isoTime = (seconds: number) => new Date(seconds * 1000).toISOString();

function toPost(data: any): Post {
  return {
    id: data.id,
    subreddit: data.subreddit,
    title: data.title,
    author: data.author,
    time: isoTime(data.created_utc),
    score: data.score,
    comments: data.num_comments,
    url: new URL(data.permalink, ORIGIN).href,
    text: data.selftext ?? "",
    ...(!data.is_self && data.url && { link: data.url }),
  };
}

export function fromListing(body: any): Post[] {
  if (body?.kind !== "Listing") throw new Error(`投稿の一覧を読めませんでした: ${JSON.stringify(body).slice(0, 200)}`);
  return body.data.children.filter((child: any) => child.kind === "t3").map((child: any) => toPost(child.data));
}

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };

// HTMLRewriter returns attribute values with their HTML entities still encoded.
export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? match;
    return String.fromCodePoint(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
  });
}

const attribute = (el: HTMLRewriterTypes.Element, name: string) => decodeEntities(el.getAttribute(name) ?? "");

// Reddit refuses search.json even when logged in, so search results come from the HTML search page.
export function parseSearchPage(html: string): { posts: SearchResult[]; next: string | null } {
  const posts: SearchResult[] = [];
  let current: SearchResult | null = null;
  let counters = 0;
  let next: string | null = null;
  new HTMLRewriter()
    .on('[data-testid="search-sdui-post"]', {
      element(el) {
        const context = JSON.parse(attribute(el, "data-faceplate-tracking-context") || "{}");
        current = {
          id: String(context.post?.id ?? "").replace(/^t3_/, ""),
          subreddit: context.subreddit?.name ?? "",
          title: context.post?.title ?? "",
          author: context.profile?.name ?? "",
          time: "",
          score: 0,
          comments: 0,
          url: "",
        };
        counters = 0;
        posts.push(current);
      },
    })
    .on('[data-testid="search-sdui-post"] a[data-testid="post-title-text"]', {
      element(el) {
        if (current) current.url = new URL(attribute(el, "href"), ORIGIN).href;
      },
    })
    .on('[data-testid="search-sdui-post"] faceplate-timeago[ts]', {
      element(el) {
        if (current && !current.time) current.time = new Date(attribute(el, "ts").replace(/(\.\d{3})\d*/, "$1")).toISOString();
      },
    })
    .on('[data-testid="search-counter-row"] faceplate-number[number]', {
      element(el) {
        if (!current) return;
        // The counter row shows votes first, then comments.
        const value = Number(attribute(el, "number"));
        if (counters++ === 0) current.score = value;
        else current.comments = value;
      },
    })
    .on("faceplate-partial[src]", {
      element(el) {
        const src = attribute(el, "src");
        if (src.includes("cursor=")) next = src;
      },
    })
    .transform(html);
  return { posts: posts.filter((post) => post.id && post.url), next };
}

function countAll(children: any[]): number {
  let total = 0;
  for (const child of children) {
    if (child.kind === "more") total += child.data.count;
    else if (child.kind === "t1") total += 1 + countAll(child.data.replies?.data?.children ?? []);
  }
  return total;
}

function toComments(children: any[], maxDepth: number, depth: number): { comments: Comment[]; more: number } {
  const comments: Comment[] = [];
  let more = 0;
  for (const child of children) {
    if (child.kind === "more") {
      more += child.data.count;
      continue;
    }
    if (child.kind !== "t1") continue;
    const replyChildren = child.data.replies?.data?.children ?? [];
    let replies: Comment[] = [];
    if (depth + 1 < maxDepth) {
      const nested = toComments(replyChildren, maxDepth, depth + 1);
      replies = nested.comments;
      more += nested.more;
    } else {
      more += countAll(replyChildren);
    }
    const d = child.data;
    comments.push({ id: d.id, author: d.author, time: isoTime(d.created_utc), score: d.score, depth, text: d.body, replies });
  }
  return { comments, more };
}

export function fromThread(body: any, { depth }: Pick<ThreadOptions, "depth">): Thread {
  if (!Array.isArray(body) || body[0]?.kind !== "Listing") throw new Error(`投稿を読めませんでした: ${JSON.stringify(body).slice(0, 200)}`);
  const post = fromListing(body[0])[0];
  if (!post) throw new Error("投稿が見つかりません");
  return { post, ...toComments(body[1]?.data?.children ?? [], depth, 0) };
}

export type Status = "ok" | "blocked" | "rate-limit" | "not-found" | "error";

export function classify(status: number, text: string): Status {
  if (/blocked by network security/i.test(text)) return "blocked";
  if (status === 429) return "rate-limit";
  if (status === 404) return "not-found";
  if (status === 200) return "ok";
  return "error";
}

// ---- fetching through Orca's browser -----------------------------------

// Fetches a www.reddit.com path and returns the HTTP status and body.
export type Fetcher = (path: string) => Promise<{ status: number; text: string }>;

async function getText(fetcher: Fetcher, path: string): Promise<string> {
  const { status, text } = await fetcher(path);
  switch (classify(status, text)) {
    case "ok":
      return text;
    case "blocked":
      throw new Error(
        "Redditに拒否されました（ログインしていない可能性があります）。`reddit-search login`でOrcaのブラウザからログインしてから、もう一度実行してください。",
      );
    case "rate-limit":
      throw new Error("Redditのレート制限に達しました。しばらく待ってから実行してください。");
    case "not-found":
      throw new Error(`見つかりません: ${ORIGIN}${path}`);
    default:
      throw new Error(`Redditを読めませんでした（HTTP ${status}）: ${text.slice(0, 200)}`);
  }
}

const MAX_PAGES = 15;

export async function search(fetcher: Fetcher, query: SearchQuery): Promise<SearchResult[]> {
  const posts: SearchResult[] = [];
  const seen = new Set<string>();
  let path: string | null = searchPath(query);
  for (let page = 0; path && page < MAX_PAGES && posts.length < query.limit; page++) {
    const result = parseSearchPage(await getText(fetcher, path));
    for (const post of result.posts) {
      if (seen.has(post.id)) continue;
      seen.add(post.id);
      posts.push(post);
    }
    path = result.next;
  }
  return posts.slice(0, query.limit);
}

export async function readPost(fetcher: Fetcher, url: string, options: ThreadOptions): Promise<Thread> {
  return fromThread(JSON.parse(await getText(fetcher, threadPath(postId(url), options))), options);
}

// Runs one orca command and returns `result` from its JSON output.
export type OrcaRunner = (args: string[]) => Promise<any>;

export const orcaRunner: OrcaRunner = async (args) => {
  const proc = Bun.spawn([ORCA, ...args, "--json"], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  let parsed: any;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error(`orcaの出力を読めませんでした（${args.slice(0, 2).join(" ")}）: ${(err || out).trim().slice(0, 500)}`);
  }
  if (!parsed.ok) throw new Error(`orca ${args.slice(0, 2).join(" ")}が失敗しました: ${JSON.stringify(parsed.error ?? err.trim())}`);
  return parsed.result;
};

// The tab sits on the light robots.txt page, but Reddit blocks requests whose referrer is robots.txt,
// so each fetch sends the home page as its referrer.
const pageFetch = (path: string) =>
  `(async () => { const r = await fetch(${JSON.stringify(path)}, { credentials: "include", referrer: "${ORIGIN}/" }); return JSON.stringify({ status: r.status, text: await r.text() }); })()`;

// Opens a background www.reddit.com tab, lets `work` fetch through it, and always closes the tab.
export async function browserFetcher<T>(run: OrcaRunner, work: (fetcher: Fetcher) => Promise<T>): Promise<T> {
  const page: string = (await run(["tab", "create", "--url", TAB_URL])).browserPageId;
  try {
    await run(["wait", "--page", page, "--load", "load"]);
    return await work(async (path) => JSON.parse((await run(["eval", "--page", page, "--expression", pageFetch(path)])).result));
  } finally {
    await run(["tab", "close", "--page", page]).catch(() => {});
  }
}

// ---- CLI ----------------------------------------------------------------

type Format = "json" | "text";
export type Command =
  | ({ name: "search"; format: Format } & SearchQuery)
  | ({ name: "read-post"; url: string; format: Format } & ThreadOptions)
  | { name: "login" }
  | { name: "help" };

function oneOf<T extends string>(option: string, value: string, choices: readonly T[]): T {
  if (!(choices as readonly string[]).includes(value)) throw new Error(`${option}は${choices.join("、")}のいずれかにしてください: ${value}`);
  return value as T;
}

function count(option: string, value: string, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${option}には数を渡してください`);
  return Math.min(Math.max(1, Math.floor(n)), max);
}

export function parseArgs(argv: string[]): Command {
  const [name, ...rest] = argv;
  if (!name || name === "help" || name === "--help" || name === "-h") return { name: "help" };
  const positional: string[] = [];
  let format: Format = "json";
  let subreddit: string | undefined;
  let sort: Sort = "relevance";
  let time: Time = "all";
  let limit = DEFAULT_LIMIT;
  let comments = DEFAULT_COMMENTS;
  let depth = DEFAULT_DEPTH;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const value = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${arg}に値がありません`);
      return v;
    };
    if (arg === "--text") format = "text";
    else if (arg === "--json") format = "json";
    else if (arg === "--subreddit" || arg === "-r") subreddit = value();
    else if (arg === "--sort") sort = oneOf(arg, value(), SORTS);
    else if (arg === "--time") time = oneOf(arg, value(), TIMES);
    else if (arg === "--limit") limit = count(arg, value(), MAX_LIMIT);
    else if (arg === "--comments") comments = count(arg, value(), 500);
    else if (arg === "--depth") depth = count(arg, value(), 10);
    else if (arg.startsWith("-")) throw new Error(`不明なオプションです: ${arg}`);
    else positional.push(arg);
  }
  switch (name) {
    case "search":
      if (positional.length === 0) throw new Error("searchには検索クエリを渡してください");
      return { name, query: positional.join(" "), subreddit, sort, time, limit, format };
    case "read-post":
      if (positional.length !== 1) throw new Error("read-postには投稿のURLかIDを1つ渡してください");
      return { name, url: positional[0], limit: comments, depth, format };
    case "login":
      return { name };
    default:
      throw new Error(`不明なコマンドです: ${name}`);
  }
}

export function formatPost(post: Post | SearchResult): string {
  const lines = [`r/${post.subreddit} · u/${post.author} · ${post.time} · ${post.score}点 · コメント${post.comments}件`, post.title, post.url];
  if ("link" in post && post.link) lines.push(`リンク: ${post.link}`);
  if ("text" in post && post.text) lines.push("", post.text);
  return lines.join("\n");
}

function formatComment(comment: Comment): string {
  const indent = "  ".repeat(comment.depth);
  const lines = [`u/${comment.author} · ${comment.time} · ${comment.score}点`, ...comment.text.split("\n")].map((line) => indent + line);
  return [lines.join("\n"), ...comment.replies.map(formatComment)].join("\n\n");
}

export function formatThread({ post, comments, more }: Thread): string {
  const parts = [formatPost(post), "---", ...comments.map(formatComment)];
  if (more > 0) parts.push(`（ほかに${more}件のコメントを省きました）`);
  return parts.join("\n\n");
}

const HELP = `reddit-search: Redditを検索し、投稿とコメントを読む（読み取り専用）

使い方:
  reddit-search search <クエリ...> [--subreddit NAME] [--sort ${SORTS.join("|")}]
                [--time ${TIMES.join("|")}] [--limit N] [--text]
  reddit-search read-post <URL|ID> [--comments N] [--depth N] [--text]
  reddit-search login

Orcaの組み込みブラウザでログインしたRedditのセッションを使う。
ログインしていないと、Redditは "blocked by network security" で拒否する。
`;

async function main(argv: string[]) {
  const cmd = parseArgs(argv);
  switch (cmd.name) {
    case "help":
      process.stdout.write(HELP);
      return;
    case "login": {
      const { browserPageId } = await orcaRunner(["tab", "create", "--url", `${ORIGIN}/login/`, "--focus"]);
      console.log(
        `Orcaのブラウザにログインページを開きました（browserPageId: ${browserPageId}）。そのタブでRedditにログインしてください。ログイン状態はOrcaのブラウザに残ります。`,
      );
      return;
    }
    case "search": {
      const posts = await browserFetcher(orcaRunner, (fetcher) => search(fetcher, cmd));
      console.log(cmd.format === "text" ? posts.map(formatPost).join("\n\n====\n\n") : JSON.stringify(posts, null, 2));
      return;
    }
    case "read-post": {
      const thread = await browserFetcher(orcaRunner, (fetcher) => readPost(fetcher, cmd.url, cmd));
      console.log(cmd.format === "text" ? formatThread(thread) : JSON.stringify(thread, null, 2));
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
