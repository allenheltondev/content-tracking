import { draftKey, isHashnodeAppUrl, sanitizeDraft } from "../src/hashnode-draft.js";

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
