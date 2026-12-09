import { adapters } from "../src/adapters.js";
import { matchCapturedRows, postInPublication, publicationBase } from "../src/capture-match.js";
import { parseHashnodeDashboardCapture, resolveHashnodeDashboardBase } from "../src/hashnode.js";

const DASH_URL = "https://hashnode.com/api/publications/626beb20b7dcabd258e7436c/analytics?type=posts";
const dashboardBody = (publicationUrl, views) => ({
  success: true,
  publicationUrl,
  posts: [{ _id: "1", slug: "hello-world", views, responseCount: 0, totalReactions: 1 }],
});

// Runs a Hashnode capture through the same steps handleCaptured takes: a
// dashboard capture is scoped to its publication, and one whose publication
// cannot be identified writes nothing.
function captureHashnode(url, body, posts, dashboards = {}) {
  const found = parseHashnodeDashboardCapture(url, body);
  const scope = resolveHashnodeDashboardBase(found, dashboards);
  if (found && !scope) return [];
  return matchCapturedRows({
    platform: "hashnode",
    adapter: adapters.hashnode,
    rows: adapters.hashnode.extract(body),
    posts,
    scope,
  });
}

describe("publication scoping", () => {
  test("publicationBase keeps host and subpath, drops www and trailing slash", () => {
    expect(publicationBase("https://www.Example.com/Blog/")).toBe("example.com/blog");
    expect(publicationBase("https://a.hashnode.dev")).toBe("a.hashnode.dev");
    expect(publicationBase("not a url")).toBeNull();
  });

  test("postInPublication requires the post to sit under the base", () => {
    expect(postInPublication("https://a.hashnode.dev/hello-world", "a.hashnode.dev")).toBe(true);
    expect(postInPublication("https://b.hashnode.dev/hello-world", "a.hashnode.dev")).toBe(false);
    expect(postInPublication("https://example.com/blog/post", "example.com/blog")).toBe(true);
    expect(postInPublication("https://example.com/blogroll/post", "example.com/blog")).toBe(false);
  });

  test("a root publication does not claim posts under a subpath blog", () => {
    expect(postInPublication("https://example.com/blog/hello-world", "example.com")).toBe(false);
    expect(postInPublication("https://example.com/hello-world", "example.com")).toBe(true);
    expect(postInPublication("https://example.com/blog", "example.com/blog")).toBe(false);
  });
});

describe("Hashnode captures with identical slugs across publications", () => {
  const postA = () => ({ post_id: "A", platform: "hashnode", url: "https://a.hashnode.dev/hello-world" });
  const postB = () => ({ post_id: "B", platform: "hashnode", url: "https://b.hashnode.dev/hello-world" });

  test("a dashboard capture writes only to its own publication's post", () => {
    const syncs = captureHashnode(DASH_URL, dashboardBody("https://a.hashnode.dev", 42), [postA(), postB()]);
    expect(syncs.map((s) => s.post.post_id)).toEqual(["A"]);
    expect(syncs[0].metrics.views).toBe(42);
  });

  test("a dashboard capture writes nothing when only another publication's post is tracked", () => {
    const syncs = captureHashnode(DASH_URL, dashboardBody("https://a.hashnode.dev", 42), [postB()]);
    expect(syncs).toEqual([]);
  });

  test("a dashboard capture without a publicationUrl writes nothing when its id is unknown", () => {
    const body = { posts: [{ slug: "hello-world", views: 42 }] };
    expect(captureHashnode(DASH_URL, body, [postB()])).toEqual([]);
  });

  test("a dashboard capture without a publicationUrl uses the base learned for its id", () => {
    const body = { posts: [{ slug: "hello-world", views: 42 }] };
    const learned = { "a.hashnode.dev": "626beb20b7dcabd258e7436c" };
    const syncs = captureHashnode(DASH_URL, body, [postA(), postB()], learned);
    expect(syncs.map((x) => x.post.post_id)).toEqual(["A"]);
  });

  test("a dashboard id learned for two bases is not resolved", () => {
    const body = { posts: [{ slug: "hello-world", views: 42 }] };
    const learned = { "a.hashnode.dev": "626beb20b7dcabd258e7436c", "b.hashnode.dev": "626beb20b7dcabd258e7436c" };
    expect(captureHashnode(DASH_URL, body, [postA(), postB()], learned)).toEqual([]);
  });

  test("a root publication's dashboard does not write to a subpath blog's post", () => {
    const sub = { post_id: "S", platform: "hashnode", url: "https://example.com/blog/hello-world" };
    const syncs = captureHashnode(DASH_URL, dashboardBody("https://example.com", 42), [sub]);
    expect(syncs).toEqual([]);
  });

  test("an unscoped capture skips a slug shared by posts at different URLs", () => {
    const body = { posts: [{ slug: "hello-world", views: 7 }] };
    const syncs = captureHashnode("https://hashnode.com/ajax/user/post-stats", body, [postA(), postB()]);
    expect(syncs).toEqual([]);
  });

  test("the same post tracked in two campaigns syncs both rows", () => {
    const one = { ...postA(), post_id: "A1" };
    const two = { ...postA(), post_id: "A2", url: "https://a.hashnode.dev/hello-world/" };
    const body = { posts: [{ slug: "hello-world", views: 7 }] };
    const syncs = captureHashnode("https://hashnode.com/ajax/user/post-stats", body, [one, two]);
    expect(syncs.map((s) => s.post.post_id)).toEqual(["A1", "A2"]);
  });
});

