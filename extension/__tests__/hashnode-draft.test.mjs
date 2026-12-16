import {
  DRAFT_TTL_MS,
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
    expect(api.injected).toEqual([{ target: { tabId: 7 }, func: fillHashnodeDraft, args: [DRAFT] }]);
  });

  // The "complete" event fired while the draft was still being stored and
  // found nothing. Nothing else would ever fill the tab.
  test("fills a tab that finished loading before the draft was stored", async () => {
    const api = fakeChrome({ tab: { id: 7, status: "complete", url: "https://hashnode.com/draft/abc" } });
    expect(await fillPendingHashnodeDraft(api, 7, api.tab.url, 900)).toBe(false);

    await startHashnodeDraft(api, DRAFT, 1000);

    expect(api.injected).toHaveLength(1);
    expect(api.injected[0].args).toEqual([DRAFT]);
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
