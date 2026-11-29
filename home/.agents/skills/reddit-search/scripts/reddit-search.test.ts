import { describe, expect, test } from "bun:test";
import {
  browserFetcher,
  classify,
  decodeEntities,
  formatPost,
  formatThread,
  fromListing,
  fromThread,
  parseArgs,
  postId,
  readPost,
  search,
  parseSearchPage,
  searchPath,
  threadPath,
  type Fetcher,
} from "./reddit-search.ts";
import { orcaBrowser, type CliRunner } from "../../ade-browser/scripts/ade-browser.ts";

const fixture = (name: string) => Bun.file(new URL(`../fixtures/${name}`, import.meta.url)).json();
const searchHtml = await Bun.file(new URL("../fixtures/reddit-search-claudeai-skills-new.html", import.meta.url)).text();
const thread = await fixture("reddit-thread-1y8bhd5.json");
const listing = thread[0];

describe("postId", () => {
  test("投稿のURLからIDを取る", () => {
    expect(postId("https://www.reddit.com/r/ClaudeAI/comments/1y8bhd5/switching_from_goto_claude/")).toBe("1y8bhd5");
  });

  test("old.reddit、redd.it、t3_付き、IDだけも受け付ける", () => {
    expect(postId("https://old.reddit.com/r/x/comments/abc12/t/")).toBe("abc12");
    expect(postId("https://redd.it/abc12")).toBe("abc12");
    expect(postId("t3_abc12")).toBe("abc12");
    expect(postId(" abc12 ")).toBe("abc12");
  });

  test("投稿のURLでなければエラーにする", () => {
    expect(() => postId("https://www.reddit.com/r/ClaudeAI/")).toThrow("投稿のURL");
  });
});

describe("searchPath", () => {
  test("全体の検索は/search/を使う", () => {
    expect(searchPath({ query: "claude code", sort: "relevance", time: "all", limit: 10 })).toBe("/search/?q=claude+code&type=posts&sort=relevance&t=all");
  });

  test("サブレディットを指定すると/r/<名前>/search/で絞る", () => {
    expect(searchPath({ query: "skills", subreddit: "r/ClaudeAI", sort: "new", time: "week", limit: 5 })).toBe(
      "/r/ClaudeAI/search/?q=skills&type=posts&sort=new&t=week",
    );
  });
});

describe("decodeEntities", () => {
  test("名前と数値の文字参照を戻す", () => {
    expect(decodeEntities("&quot;a&quot; &amp;amp; &#39;b&#x27; &lt;c&gt; &nbsp;")).toBe(`"a" &amp; 'b' <c> &nbsp;`);
  });
});

describe("parseSearchPage", () => {
  test("検索結果のHTMLから投稿と次のページを読む", () => {
    const { posts, next } = parseSearchPage(searchHtml);
    expect(posts.map((p) => p.id)).toEqual(["1y8eag5", "1y8cuta", "1y8bhd5"]);
    expect(posts[2]).toEqual({
      id: "1y8bhd5",
      subreddit: "ClaudeAI",
      title: "Switching from goto Claude",
      author: "jawadtaki",
      time: "2026-11-29T10:20:26.847Z",
      score: 0,
      comments: 4,
      url: "https://www.reddit.com/r/ClaudeAI/comments/1y8bhd5/switching_from_goto_claude/",
    });
    expect(next).toStartWith("/svc/shreddit/r/ClaudeAI/search/?q=skills&sort=new&cursor=");
  });

  test("結果がなければ空の一覧を返す", () => {
    expect(parseSearchPage("<html><body>No results</body></html>")).toEqual({ posts: [], next: null });
  });
});

describe("threadPath", () => {
  test("コメントの件数と深さを渡す", () => {
    expect(threadPath("1y8bhd5", { limit: 50, depth: 3 })).toBe("/comments/1y8bhd5.json?limit=50&depth=3&sort=top&raw_json=1");
  });
});

describe("fromListing", () => {
  test("投稿のListingを投稿の一覧に直す", () => {
    const posts = fromListing(listing);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({
      id: "1y8bhd5",
      subreddit: "ClaudeAI",
      title: "Switching from goto Claude",
      author: "jawadtaki",
      time: "2026-11-29T10:20:26.000Z",
      score: 1,
      comments: 4,
      url: "https://www.reddit.com/r/ClaudeAI/comments/1y8bhd5/switching_from_goto_claude/",
      text: expect.stringMatching(/^Anybody has like a setup for switching\?/),
    });
  });

  test("リンク投稿はリンク先をlinkに入れる", () => {
    const body = {
      kind: "Listing",
      data: { children: [{ kind: "t3", data: { ...listing.data.children[0].data, is_self: false, selftext: "", url: "https://example.com/a" } }] },
    };
    expect(fromListing(body)[0]).toMatchObject({ text: "", link: "https://example.com/a" });
  });

  test("Listingでなければエラーにする", () => {
    expect(() => fromListing({ error: 403 })).toThrow("読めませんでした");
  });
});

describe("fromThread", () => {
  test("投稿とコメントの木を読む", () => {
    const { post, comments, more } = fromThread(thread, { depth: 10 });
    expect(post.id).toBe("1y8bhd5");
    expect(comments.map((c) => c.author)).toEqual(["AutoModerator", "lolloilpo", "igor_dashevsky"]);
    expect(comments[0]).toMatchObject({ id: "19td22kdigha9", time: "2026-11-29T10:20:27.000Z", depth: 0 });
    const reply = comments[2].replies[0];
    expect(reply).toMatchObject({ author: "reply_one", text: "深さ1の返信", depth: 1 });
    expect(reply.replies[0]).toMatchObject({ author: "reply_two", depth: 2, replies: [] });
    expect(more).toBe(5);
  });

  test("depthより深い返信は数えて省く", () => {
    const { comments, more } = fromThread(thread, { depth: 2 });
    expect(comments[2].replies[0].replies).toEqual([]);
    expect(more).toBe(6);
  });
});

describe("classify", () => {
  test("200ならokにする", () => {
    expect(classify(200, '{"kind":"Listing"}')).toBe("ok");
    expect(classify(200, "<html>search results</html>")).toBe("ok");
  });

  test("ブロック画面はblockedにする", () => {
    expect(classify(403, "<html>You've been blocked by network security.</html>")).toBe("blocked");
    expect(classify(200, "<html>blocked by network security</html>")).toBe("blocked");
  });

  test("429はrate-limit、404はnot-foundにする", () => {
    expect(classify(429, "")).toBe("rate-limit");
    expect(classify(404, '{"error":404}')).toBe("not-found");
  });
});

const fakeFetcher = (responses: Record<string, unknown>): Fetcher & { calls: string[] } => {
  const calls: string[] = [];
  const fetcher = (async (path: string) => {
    calls.push(path);
    const body = responses[path];
    if (body === undefined) return { status: 404, text: '{"error":404}' };
    return { status: 200, text: typeof body === "string" ? body : JSON.stringify(body) };
  }) as Fetcher & { calls: string[] };
  fetcher.calls = calls;
  return fetcher;
};

describe("search", () => {
  const query = { query: "skills", subreddit: "ClaudeAI", sort: "new" as const, time: "all" as const, limit: 3 };

  test("検索結果を返す", async () => {
    const posts = await search(fakeFetcher({ [searchPath(query)]: searchHtml }), query);
    expect(posts.map((p) => p.id)).toEqual(["1y8eag5", "1y8cuta", "1y8bhd5"]);
  });

  test("件数が足りなければ次のページを読み、重複を除く", async () => {
    const { next } = parseSearchPage(searchHtml);
    const page2 = searchHtml.replaceAll("1y8eag5", "2aaaaaa").replace(/<faceplate-partial[^>]*cursor=[^>]*>/, "");
    const fetcher = fakeFetcher({ [searchPath(query)]: searchHtml, [next!]: page2 });
    const posts = await search(fetcher, { ...query, limit: 10 });
    expect(posts.map((p) => p.id)).toEqual(["1y8eag5", "1y8cuta", "1y8bhd5", "2aaaaaa"]);
    expect(fetcher.calls).toHaveLength(2);
  });

  test("ブロック画面ならログインを促す", async () => {
    const fetcher = (async () => ({ status: 403, text: "You've been blocked by network security." })) as Fetcher;
    await expect(search(fetcher, { query: "x", sort: "relevance", time: "all", limit: 3 })).rejects.toThrow("login");
  });

  test("429ならレート制限と伝える", async () => {
    const fetcher = (async () => ({ status: 429, text: "" })) as Fetcher;
    await expect(search(fetcher, { query: "x", sort: "relevance", time: "all", limit: 3 })).rejects.toThrow("レート制限");
  });
});

describe("readPost", () => {
  test("投稿とコメントを返す", async () => {
    const fetcher = fakeFetcher({ [threadPath("1y8bhd5", { limit: 100, depth: 5 })]: thread });
    const result = await readPost(fetcher, "https://www.reddit.com/r/ClaudeAI/comments/1y8bhd5/x/", { limit: 100, depth: 5 });
    expect(result.post.title).toBe("Switching from goto Claude");
    expect(result.comments).toHaveLength(3);
  });

  test("見つからなければそう伝える", async () => {
    await expect(readPost(fakeFetcher({}), "zzz", { limit: 100, depth: 5 })).rejects.toThrow("見つかりません");
  });
});

describe("browserFetcher", () => {
  const fakeOrca = (evalResult: unknown) => {
    const calls: string[][] = [];
    const run: CliRunner = async (args) => {
      calls.push(args);
      if (args[0] === "tab" && args[1] === "create") return { browserPageId: "page-1" };
      if (args[0] === "eval") return { result: JSON.stringify(evalResult) };
      return {};
    };
    return { run, calls };
  };

  test("Redditのタブを開き、ページ内のfetchで読み、最後にタブを閉じる", async () => {
    const { run, calls } = fakeOrca({ status: 200, text: '{"kind":"Listing"}' });
    const result = await browserFetcher(orcaBrowser(run), async (fetch) => fetch("/search.json?q=a"));
    expect(result).toEqual({ status: 200, text: '{"kind":"Listing"}' });
    expect(calls[0]).toEqual(["tab", "create", "--url", "https://www.reddit.com/robots.txt"]);
    const evalCall = calls.find((c) => c[0] === "eval")!;
    expect(evalCall.slice(0, 3)).toEqual(["eval", "--page", "page-1"]);
    expect(evalCall[4]).toContain('"/search.json?q=a"');
    expect(evalCall[4]).toContain('referrer: "https://www.reddit.com/"');
    expect(calls.at(-1)).toEqual(["tab", "close", "--page", "page-1"]);
  });

  test("途中で失敗してもタブを閉じる", async () => {
    const { run, calls } = fakeOrca({});
    await expect(
      browserFetcher(orcaBrowser(run), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(calls.at(-1)).toEqual(["tab", "close", "--page", "page-1"]);
  });
});

describe("parseArgs", () => {
  test("searchの既定値", () => {
    expect(parseArgs(["search", "claude", "code"])).toEqual({
      name: "search",
      query: "claude code",
      subreddit: undefined,
      sort: "relevance",
      time: "all",
      limit: 10,
      format: "json",
    });
  });

  test("searchのオプション", () => {
    expect(parseArgs(["search", "skills", "--subreddit", "ClaudeAI", "--sort", "new", "--time", "week", "--limit", "5", "--text"])).toMatchObject({
      subreddit: "ClaudeAI",
      sort: "new",
      time: "week",
      limit: 5,
      format: "text",
    });
  });

  test("不正なsortやtimeはエラーにする", () => {
    expect(() => parseArgs(["search", "x", "--sort", "best"])).toThrow("--sort");
    expect(() => parseArgs(["search", "x", "--time", "decade"])).toThrow("--time");
  });

  test("limitは1から100に収める", () => {
    expect(parseArgs(["search", "x", "--limit", "500"])).toMatchObject({ limit: 100 });
  });

  test("read-post", () => {
    expect(parseArgs(["read-post", "1y8bhd5", "--comments", "20", "--depth", "2", "--text"])).toEqual({
      name: "read-post",
      url: "1y8bhd5",
      limit: 20,
      depth: 2,
      format: "text",
    });
  });

  test("loginとhelp", () => {
    expect(parseArgs(["login"])).toEqual({ name: "login" });
    expect(parseArgs([])).toEqual({ name: "help" });
  });

  test("不明なコマンドやオプションはエラーにする", () => {
    expect(() => parseArgs(["post"])).toThrow("不明なコマンド");
    expect(() => parseArgs(["search", "x", "--vote"])).toThrow("不明なオプション");
  });
});

describe("format", () => {
  test("投稿を読みやすく並べる", () => {
    const text = formatPost(fromListing(listing)[0]);
    expect(text.split("\n").slice(0, 3)).toEqual([
      "r/ClaudeAI · u/jawadtaki · 2026-11-29T10:20:26.000Z · 1点 · コメント4件",
      "Switching from goto Claude",
      "https://www.reddit.com/r/ClaudeAI/comments/1y8bhd5/switching_from_goto_claude/",
    ]);
  });

  test("コメントは深さに応じて字下げし、省いた件数を書く", () => {
    const text = formatThread(fromThread(thread, { depth: 10 }));
    expect(text).toContain("\n  u/reply_one · 2026-11-29T11:00:00.000Z · 3点\n  深さ1の返信");
    expect(text).toContain("（ほかに5件のコメントを省きました）");
  });
});
