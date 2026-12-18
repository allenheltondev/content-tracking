import { JSDOM } from "jsdom";
import {
  DRAFT_TTL_MS,
  HASHNODE_EDITOR_PATH,
  isHashnodeEditorPath,
  draftKey,
  fillHashnodeDraft,
  fillPendingHashnodeDraft,
  isHashnodeAppUrl,
  sanitizeDraft,
  startHashnodeDraft,
} from "../src/hashnode-draft.js";

// A stand-in for the parts of `chrome` the draft handoff uses. `onStored`
// runs after the draft is stored, where the worker's own events would land.
function fakeChrome({ tab = { id: 7, status: "loading", url: "https://hn.new/" } } = {}) {
  const session = new Map();
  const injected = [];
  const api = {
    tab,
    injected,
    session,
    tabs: {
      create: async () => ({ id: tab.id }),
      get: async () => ({ ...api.tab }),
    },
    storage: {
      session: {
        set: async (entries) => { for (const [k, v] of Object.entries(entries)) session.set(k, v); },
        get: async (key) => (session.has(key) ? { [key]: session.get(key) } : {}),
        remove: async (key) => { session.delete(key); },
      },
    },
    scripting: { executeScript: async (call) => { injected.push(call); } },
  };
  return api;
}

const DRAFT = { title: "Hi", subtitle: null, body: "b", tags: [], canonicalUrl: null };

describe("startHashnodeDraft", () => {
  test("stores the draft for its tab and waits for the editor to load", async () => {
    const api = fakeChrome();
    await startHashnodeDraft(api, DRAFT, 1000);

    expect(api.session.get(draftKey(7))).toEqual({ draft: DRAFT, at: 1000 });
    expect(api.injected).toEqual([]);

    // The load completes later, as the worker's tab event reports it.
    expect(await fillPendingHashnodeDraft(api, 7, "https://hashnode.com/draft/abc", 2000)).toBe(true);
    expect(api.injected).toEqual([{ target: { tabId: 7 }, func: fillHashnodeDraft, args: [DRAFT, HASHNODE_EDITOR_PATH] }]);
  });

  // The "complete" event fired while the draft was still being stored and
  // found nothing. Nothing else would ever fill the tab.
  test("fills a tab that finished loading before the draft was stored", async () => {
    const api = fakeChrome({ tab: { id: 7, status: "complete", url: "https://hashnode.com/draft/abc" } });
    expect(await fillPendingHashnodeDraft(api, 7, api.tab.url, 900)).toBe(false);

    await startHashnodeDraft(api, DRAFT, 1000);

    expect(api.injected).toHaveLength(1);
    expect(api.injected[0].args[0]).toEqual(DRAFT);
  });

  test("does not fill a tab that finished somewhere other than Hashnode", async () => {
    const api = fakeChrome({ tab: { id: 7, status: "complete", url: "https://example.com/" } });
    await startHashnodeDraft(api, DRAFT, 1000);
    expect(api.injected).toEqual([]);
    expect(api.session.has(draftKey(7))).toBe(true);
  });
});

describe("fillPendingHashnodeDraft", () => {
  test("ignores a tab with no draft waiting", async () => {
    const api = fakeChrome();
    expect(await fillPendingHashnodeDraft(api, 3, "https://hashnode.com/draft/abc")).toBe(false);
    expect(api.injected).toEqual([]);
  });

  test("drops a draft that waited too long", async () => {
    const api = fakeChrome();
    await startHashnodeDraft(api, DRAFT, 1000);
    expect(await fillPendingHashnodeDraft(api, 7, "https://hashnode.com/draft/abc", 1000 + DRAFT_TTL_MS + 1)).toBe(false);
    expect(api.injected).toEqual([]);
    expect(api.session.has(draftKey(7))).toBe(false);
  });
});

describe("sanitizeDraft", () => {
  test("keeps the fields the filler uses", () => {
    expect(
      sanitizeDraft({
        title: "Hi",
        subtitle: "Sub",
        body: "# body",
        tags: ["aws", "", 3, "serverless"],
        canonicalUrl: "https://me.dev/blog/hi/",
        extra: "dropped",
      }),
    ).toEqual({
      title: "Hi",
      subtitle: "Sub",
      body: "# body",
      tags: ["aws", "serverless"],
      canonicalUrl: "https://me.dev/blog/hi/",
    });
  });

  test("refuses a draft with no title or no body", () => {
    expect(sanitizeDraft({ title: "Hi", body: "  " })).toBeNull();
    expect(sanitizeDraft({ body: "text" })).toBeNull();
    expect(sanitizeDraft(null)).toBeNull();
    expect(sanitizeDraft("draft")).toBeNull();
  });

  // The URL ends up on a button in someone else's page.
  test("drops a canonical URL that isn't http(s)", () => {
    expect(sanitizeDraft({ title: "Hi", body: "b", canonicalUrl: "javascript:alert(1)" }).canonicalUrl).toBeNull();
    expect(sanitizeDraft({ title: "Hi", body: "b", canonicalUrl: "/blog/hi/" }).canonicalUrl).toBeNull();
  });

  test("defaults the optional fields", () => {
    expect(sanitizeDraft({ title: "Hi", body: "b" })).toEqual({
      title: "Hi", subtitle: null, body: "b", tags: [], canonicalUrl: null,
    });
  });
});

describe("isHashnodeAppUrl", () => {
  test("matches the Hashnode app, where the editor lives", () => {
    expect(isHashnodeAppUrl("https://hashnode.com/draft/abc")).toBe(true);
    expect(isHashnodeAppUrl("https://app.hashnode.com/edit")).toBe(true);
  });

  test("leaves blogs, the shortcut and lookalikes alone", () => {
    expect(isHashnodeAppUrl("https://me.hashnode.dev/post")).toBe(false);
    expect(isHashnodeAppUrl("https://hn.new")).toBe(false);
    expect(isHashnodeAppUrl("https://evilhashnode.com/draft")).toBe(false);
    expect(isHashnodeAppUrl("http://hashnode.com/draft")).toBe(false);
    expect(isHashnodeAppUrl(undefined)).toBe(false);
  });
});

test("draftKey is per tab", () => {
  expect(draftKey(7)).toBe("hashnode_draft_7");
});

describe("isHashnodeEditorPath", () => {
  test("matches the editor for one draft", () => {
    expect(isHashnodeEditorPath("/draft/65f0c1a2b3c4d5e6f7a8b9c0")).toBe(true);
    expect(isHashnodeEditorPath("/drafts/65f0c1a2b3c4d5e6f7a8b9c0/")).toBe(true);
  });

  test("leaves every other Hashnode page alone", () => {
    for (const path of ["/", "/drafts", "/draft", "/login", "/dashboards/abc123def/analytics", "/settings", "/draft/abc123def/preview", undefined]) {
      expect(isHashnodeEditorPath(path)).toBe(false);
    }
  });
});

// The filler runs in the Hashnode tab as a serialized function, so it is run
// the same way here: its source evaluated inside a page, with nothing in scope.
describe("fillHashnodeDraft", () => {
  const FULL = { title: "Edge runtimes", subtitle: null, body: "## Intro\n\nBody", tags: ["aws"], canonicalUrl: "https://me.dev/blog/edge/" };
  const EDITOR = `<main><textarea placeholder="Article Title…"></textarea>
    <textarea placeholder="Write your story in markdown"></textarea></main>`;

  async function run(path, html, { settle = 300 } = {}) {
    const dom = new JSDOM(`<html><body>${html}</body></html>`, { url: `https://hashnode.com${path}`, runScripts: "outside-only" });
    const { window } = dom;
    // jsdom does no layout. Everything in these pages is on screen.
    window.Element.prototype.getClientRects = () => [{}];
    window.chrome = { runtime: { sendMessage: (msg) => { window.__done = msg; } } };
    window.eval(`(${fillHashnodeDraft.toString()})(${JSON.stringify(FULL)}, ${JSON.stringify(HASHNODE_EDITOR_PATH)})`);
    await new Promise((r) => setTimeout(r, settle));
    const values = () => [...window.document.querySelectorAll("textarea, input")].map((el) => el.value);
    const panel = () => window.document.querySelector("[data-booked-panel]").shadowRoot.textContent;
    return { window, values, panel, done: () => window.__done?.state, close: () => window.close() };
  }

  test("fills an empty draft's title and post", async () => {
    const page = await run("/draft/65f0c1a2b3c4d5e6f7a8b9c0", EDITOR);
    expect(page.values()).toEqual(["Edge runtimes", "## Intro\n\nBody"]);
    expect(page.done()).toMatchObject({ title: "filled", body: "filled" });
    page.close();
  });

  // The two-minute window can pass through pages that have fields of their own.
  test.each([
    ["the drafts list", "/drafts", `<main><input type="text" placeholder="Search drafts by title"><textarea placeholder="Write a note"></textarea></main>`],
    ["the dashboard", "/dashboards/abc123def/general", `<main><input type="text" placeholder="Publication title"><textarea placeholder="Write about your blog"></textarea></main>`],
    ["sign-in", "/login", `<main><input type="text" placeholder="Email"></main>`],
    ["a page that only looks like an editor", "/settings/profile", EDITOR],
  ])("writes nothing on %s", async (_name, path, html) => {
    const page = await run(path, html);
    expect(page.values().every((v) => v === "")).toBe(true);
    expect(page.done()).toBeUndefined();
    expect(page.panel()).toContain("Copy post");
    page.close();
  });

  test("writes nothing into an existing draft, even where a field is empty", async () => {
    const page = await run("/draft/0123456789abcdef01234567", `<main><textarea placeholder="Article Title…">My other post</textarea>
      <textarea placeholder="Write your story in markdown"></textarea></main>`);
    expect(page.values()).toEqual(["My other post", ""]);
    expect(page.done()).toMatchObject({ title: "kept", body: "kept" });
    expect(page.panel()).toContain("nothing was written");
    page.close();
  });

  test("ignores fields outside the editor's own region", async () => {
    const page = await run("/draft/65f0c1a2b3c4d5e6f7a8b9c0", `<header><textarea placeholder="Write a quick update"></textarea></header>
      <main><textarea placeholder="Article Title…"></textarea></main>`);
    // The title is on the page but no post editor is in its region, so nothing is written yet.
    expect(page.values()).toEqual(["", ""]);
    expect(page.done()).toBeUndefined();
    page.close();
  });

  test("an unrecognised box in the editor's region is not taken for the post", async () => {
    const page = await run("/draft/65f0c1a2b3c4d5e6f7a8b9c0", `<main><textarea placeholder="Article Title…"></textarea>
      <textarea placeholder="Add a comment" style="height:400px"></textarea></main>`);
    expect(page.values()).toEqual(["", ""]);
    page.close();
  });

  // The app routes from the drafts list to the new draft without a page load.
  test("fills once the page routes to a new draft", async () => {
    const page = await run("/drafts", `<main id="app"><input type="text" placeholder="Search drafts by title"></main>`, { settle: 100 });
    expect(page.values()).toEqual([""]);
    page.window.history.pushState({}, "", "/draft/65f0c1a2b3c4d5e6f7a8b9c0");
    page.window.document.getElementById("app").innerHTML = `<textarea placeholder="Article Title…"></textarea>
      <textarea placeholder="Write your story in markdown"></textarea>`;
    await new Promise((r) => setTimeout(r, 900));
    expect(page.values()).toEqual(["Edge runtimes", "## Intro\n\nBody"]);
    page.close();
  });
});
