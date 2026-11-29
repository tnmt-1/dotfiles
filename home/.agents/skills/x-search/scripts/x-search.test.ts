import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PROFILE,
  USER_AGENT,
  connectionArgs,
  formatPost,
  fromFxTwitter,
  mergeUnique,
  normalizeArticle,
  pageState,
  parseArgs,
  parseBrowserMode,
  parseUserName,
  search,
  searchUrl,
  statusId,
} from "./x-search.ts";
import { agentBrowser } from "../../ade-browser/scripts/ade-browser.ts";

const jack = await Bun.file(new URL("../fixtures/fxtwitter-jack-20.json", import.meta.url)).json();
const nasa = await Bun.file(new URL("../fixtures/fxtwitter-nasa-2119136607009734978.json", import.meta.url)).json();

describe("parseUserName", () => {
  test("表示名とハンドルを分ける", () => {
    expect(parseUserName("NASA@NASA·2h")).toEqual({ user: "NASA", handle: "NASA" });
  });

  test("表示名に@や絵文字を含んでも、最後の@をハンドルとする", () => {
    expect(parseUserName("Moon @ Night 🌙@moon_bot·Nov 7")).toEqual({ user: "Moon @ Night 🌙", handle: "moon_bot" });
  });

  test("ハンドルが見つからなければnullを返す", () => {
    expect(parseUserName("NASA")).toEqual({ user: "NASA", handle: null });
  });
});

describe("normalizeArticle", () => {
  test("相対URLを絶対URLにし、本文の改行とリンクを残す", () => {
    const raw = {
      userName: "NASA@NASA·2h",
      time: "2026-11-07T10:00:00.000Z",
      href: "/NASA/status/2119136607009734978",
      text: "Do you want to be an astronaut?\n\napply: https://go.nasa.gov/4iGqLqu",
    };
    expect(normalizeArticle(raw)).toEqual({
      user: "NASA",
      handle: "NASA",
      time: "2026-11-07T10:00:00.000Z",
      url: "https://x.com/NASA/status/2119136607009734978",
      text: "Do you want to be an astronaut?\n\napply: https://go.nasa.gov/4iGqLqu",
    });
  });

  test("ハンドルが読めなければURLから取る", () => {
    const raw = { userName: "", time: "2026-11-07T10:00:00.000Z", href: "/NASA/status/1", text: "" };
    expect(normalizeArticle(raw).handle).toBe("NASA");
  });

  test("時刻やリンクのない記事（広告など）はnullにする", () => {
    expect(normalizeArticle({ userName: "Ad@ad", time: null, href: null, text: "buy" })).toBeNull();
  });
});

describe("mergeUnique", () => {
  test("URLが同じポストを除き、加えた件数を返す", () => {
    const list = [{ url: "https://x.com/a/status/1" }];
    const added = mergeUnique(list, [
      { url: "https://x.com/a/status/1" },
      { url: "https://x.com/a/status/2" },
      { url: "https://x.com/a/status/2" },
      null,
    ]);
    expect(added).toBe(1);
    expect(list.map((p) => p.url)).toEqual(["https://x.com/a/status/1", "https://x.com/a/status/2"]);
  });
});

describe("searchUrl", () => {
  test("latestなら最新タブ、クエリはエンコードする", () => {
    expect(searchUrl("from:NASA moon", true)).toBe("https://x.com/search?q=from%3ANASA%20moon&src=typed_query&f=live");
  });

  test("latestがfalseなら話題タブ（fを付けない）", () => {
    expect(searchUrl("moon", false)).toBe("https://x.com/search?q=moon&src=typed_query");
  });
});

describe("pageState", () => {
  test("ログイン画面に飛ばされたらlogin", () => {
    expect(pageState({ url: "https://x.com/i/flow/login?redirect_after_login=%2Fsearch", articles: 0, empty: false })).toBe("login");
    expect(pageState({ url: "https://x.com/login", articles: 0, empty: false })).toBe("login");
    expect(pageState({ url: "https://x.com/i/jf/onboarding/web?redirect_after_login=%2Fsearch&mode=login", articles: 0, empty: false })).toBe("login");
  });

  test("ポストがあればready、空の表示ならempty、どちらもなければloading", () => {
    expect(pageState({ url: "https://x.com/search?q=a", articles: 3, empty: false })).toBe("ready");
    expect(pageState({ url: "https://x.com/search?q=a", articles: 0, empty: true })).toBe("empty");
    expect(pageState({ url: "https://x.com/search?q=a", articles: 0, empty: false })).toBe("loading");
  });
});

describe("statusId", () => {
  test("x.com、twitter.com、fxtwitterのURLとIDだけの文字列からIDを取る", () => {
    expect(statusId("https://x.com/NASA/status/2119136607009734978")).toBe("2119136607009734978");
    expect(statusId("https://twitter.com/jack/status/20?s=20")).toBe("20");
    expect(statusId("https://fxtwitter.com/i/web/status/20/photo/1")).toBe("20");
    expect(statusId("20")).toBe("20");
  });

  test("ポストのURLでなければエラー", () => {
    expect(() => statusId("https://x.com/NASA")).toThrow("ポストのURL");
  });
});

describe("fromFxTwitter", () => {
  test("本文の改行とリンク、動画を返す", () => {
    expect(fromFxTwitter(nasa)).toEqual({
      user: "NASA",
      handle: "NASA",
      time: "2026-11-07T18:35:13.000Z",
      url: "https://x.com/NASA/status/2119136607009734978",
      text: "Do you want to be an astronaut?\n\nApplications are now open to join NASA's astronaut corps. Join us as we expand the frontiers of discovery in low Earth orbit, on the Moon, and beyond — apply by Dec. 3: https://go.nasa.gov/4iGqLqu",
      media: [
        {
          type: "video",
          url: "https://video.twimg.com/amplify_video/2119136507600531456/vid/avc1/1080x1920/kYn5lFx09UoeDMkc.mp4?tag=16",
          thumbnail: "https://pbs.twimg.com/media/HWivgtWW8AEKfEF.jpg",
        },
      ],
      quote: null,
    });
  });

  test("メディアがなければ空の配列", () => {
    const post = fromFxTwitter(jack);
    expect(post).toMatchObject({ user: "jack", handle: "jack", text: "just setting up my twttr", time: "2006-03-21T20:50:14.000Z" });
    expect(post.media).toEqual([]);
  });

  test("引用ポストを同じ形で返す", () => {
    const quoting = structuredClone(nasa);
    quoting.status.quote = jack.status;
    expect(fromFxTwitter(quoting).quote).toEqual({
      user: "jack",
      handle: "jack",
      time: "2006-03-21T20:50:14.000Z",
      url: "https://x.com/jack/status/20",
      text: "just setting up my twttr",
      media: [],
      quote: null,
    });
  });

  test("読めない引用ポストは理由を返す", () => {
    const quoting = structuredClone(nasa);
    quoting.status.quote = { type: "tombstone", reason: "deleted", url: "https://x.com/i/status/1" };
    expect(fromFxTwitter(quoting).quote).toEqual({ url: "https://x.com/i/status/1", unavailable: "deleted" });
  });

  test("エラーの応答は、コードとメッセージを含むエラーにする", () => {
    expect(() => fromFxTwitter({ code: 404, message: "NOT_FOUND" })).toThrow(/404.*NOT_FOUND/);
  });
});

describe("parseBrowserMode / connectionArgs", () => {
  test("既定は専用プロファイルで、headlessと分からないUser-Agentを付ける", () => {
    expect(connectionArgs(parseBrowserMode(undefined))).toEqual(["--profile", DEFAULT_PROFILE, "--user-agent", USER_AGENT]);
    expect(connectionArgs(parseBrowserMode("profile"))).toEqual(["--profile", DEFAULT_PROFILE, "--user-agent", USER_AGENT]);
    expect(USER_AGENT).not.toContain("Headless");
  });

  test("profile:、auto、cdp:をagent-browserの引数にする", () => {
    expect(connectionArgs(parseBrowserMode("profile:/tmp/p")).slice(0, 2)).toEqual(["--profile", "/tmp/p"]);
    expect(connectionArgs(parseBrowserMode("auto"))).toEqual(["--auto-connect"]);
    expect(connectionArgs(parseBrowserMode("cdp:9222"))).toEqual(["--cdp", "9222"]);
  });

  test("不明な値はエラー", () => {
    expect(() => parseBrowserMode("safari")).toThrow("--browser");
  });
});

describe("parseArgs", () => {
  test("引数がなければhelp", () => {
    expect(parseArgs([])).toEqual({ name: "help" });
  });

  test("read-postはURLを1つ取り、既定はJSON", () => {
    expect(parseArgs(["read-post", "https://x.com/a/status/1"])).toEqual({ name: "read-post", url: "https://x.com/a/status/1", format: "json" });
    expect(parseArgs(["read-post", "1", "--text"]).format).toBe("text");
    expect(() => parseArgs(["read-post"])).toThrow("read-post");
  });

  test("searchは残りの語をクエリにまとめ、--limit、--top、--browserを読む", () => {
    expect(parseArgs(["search", "from:NASA", "moon", "--limit", "5", "--top", "--browser", "cdp:9222"])).toEqual({
      name: "search",
      query: "from:NASA moon",
      limit: 5,
      latest: false,
      browser: { kind: "cdp", target: "9222" },
      format: "json",
    });
  });

  test("不明なコマンドとオプションはエラー", () => {
    expect(() => parseArgs(["post", "hi"])).toThrow("不明なコマンド");
    expect(() => parseArgs(["search", "a", "--like"])).toThrow("不明なオプション");
    expect(() => parseArgs(["search", "a", "--limit"])).toThrow("--limit");
  });
});

// Fake agent-browser: each eval returns the next page state or article batch.
function fakeRunner(pages: { state: object; batches: object[][] }) {
  const calls: string[][] = [];
  let batch = 0;
  const run = async (args: string[], stdin?: string) => {
    calls.push(args);
    if (args[0] === "tab" && args[1] === "new") return { tabId: "t9" };
    if (args[0] !== "eval") return {};
    if (stdin!.includes("emptyState")) return { result: pages.state };
    if (stdin!.includes("scrollBy")) return { result: true };
    return { result: pages.batches[Math.min(batch++, pages.batches.length - 1)] };
  };
  // search drives the browser through ade-browser; these tests use its agent-browser backend over the fake.
  const browser = (external = false) => agentBrowser(external ? { kind: "auto" } : { kind: "profile", path: DEFAULT_PROFILE }, run);
  return { calls, browser };
}

const article = (n: number) => ({ userName: `U${n}@u${n}·1h`, time: `2026-11-0${n}T00:00:00.000Z`, href: `/u${n}/status/${n}`, text: `post ${n}` });
const ready = { url: "https://x.com/search?q=a", articles: 1, empty: false };
const noSleep = async () => {};

describe("search", () => {
  test("スクロールして重複を除き、limit件で打ち切って、ブラウザを閉じる", async () => {
    const { browser, calls } = fakeRunner({ state: ready, batches: [[article(1), article(2)], [article(2), article(3)]] });
    const posts = await search(browser(), "a", { limit: 3, sleep: noSleep });
    expect(posts.map((p) => p.url)).toEqual(["https://x.com/u1/status/1", "https://x.com/u2/status/2", "https://x.com/u3/status/3"]);
    expect(calls[0]).toEqual(["open", "https://x.com/search?q=a&src=typed_query&f=live"]);
    expect(calls.at(-1)).toEqual(["close"]);
  });

  test("新しいポストが3回続けて増えなければ、limitより少なくても返す", async () => {
    const { browser } = fakeRunner({ state: ready, batches: [[article(1)]] });
    expect(await search(browser(), "a", { limit: 10, sleep: noSleep })).toHaveLength(1);
  });

  test("起動中のChromeに接続したときは、開いたタブだけを閉じる", async () => {
    const { browser, calls } = fakeRunner({ state: ready, batches: [[article(1)]] });
    await search(browser(true), "a", { limit: 1, sleep: noSleep });
    expect(calls[0].slice(0, 2)).toEqual(["tab", "new"]);
    expect(calls.at(-1)).toEqual(["tab", "close", "t9"]);
    expect(calls.some((c) => c[0] === "close")).toBe(false);
  });

  test("ログイン画面に飛ばされたらエラーにし、ブラウザは閉じる", async () => {
    const { browser, calls } = fakeRunner({ state: { url: "https://x.com/i/flow/login", articles: 0, empty: false }, batches: [] });
    await expect(search(browser(), "a", { sleep: noSleep })).rejects.toThrow("ログインしていません");
    expect(calls.at(-1)).toEqual(["close"]);
  });

  test("0件ならエラー", async () => {
    const { browser } = fakeRunner({ state: { url: "https://x.com/search?q=a", articles: 0, empty: true }, batches: [] });
    await expect(search(browser(), "a", { sleep: noSleep })).rejects.toThrow("0件");
  });

  test("読み込みが終わらなければタイムアウトのエラー", async () => {
    const { browser } = fakeRunner({ state: { url: "https://x.com/search?q=a", articles: 0, empty: false }, batches: [] });
    await expect(search(browser(), "a", { sleep: noSleep, timeoutMs: 5 })).rejects.toThrow("終わりませんでした");
  });
});

describe("formatPost", () => {
  test("投稿者、URL、本文、メディア、引用をテキストにする", () => {
    const quoting = structuredClone(nasa);
    quoting.status.quote = jack.status;
    const text = formatPost(fromFxTwitter(quoting));
    expect(text).toStartWith("NASA (@NASA) 2026-11-07T18:35:13.000Z\nhttps://x.com/NASA/status/2119136607009734978\nDo you want");
    expect(text).toContain("[video] https://video.twimg.com/");
    expect(text).toContain("> 引用:\n> jack (@jack) 2006-03-21T20:50:14.000Z");
  });
});
