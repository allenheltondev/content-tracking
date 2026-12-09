import { adapters } from "../src/adapters.js";
import { matchCapturedRows, postInPublication, publicationBase } from "../src/capture-match.js";
import { parseHashnodeDashboardCapture } from "../src/hashnode.js";

// Mirrors syncPost's merge: incoming metrics win over what the post holds.
function applySyncs(syncs) {
  for (const { post, metrics } of syncs) post.analytics = { ...(post.analytics || {}), ...metrics };
}

const DASH_URL = "https://hashnode.com/api/publications/626beb20b7dcabd258e7436c/analytics?type=posts";
const dashboardBody = (publicationUrl, views) => ({
  success: true,
  publicationUrl,
  posts: [{ _id: "1", slug: "hello-world", views, responseCount: 0, totalReactions: 1 }],
});

// Runs a Hashnode capture through the same steps handleCaptured takes.
function captureHashnode(url, body, posts) {
  const scope = parseHashnodeDashboardCapture(url, body)?.base ?? null;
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
});

describe("Hashnode captures with identical slugs across publications", () => {
  const postA = () => ({ post_id: "A", platform: "hashnode", url: "https://a.hashnode.dev/hello-world" });
  const postB = () => ({ post_id: "B", platform: "hashnode", url: "https://b.hashnode.dev/hello-world" });

  test("a dashboard capture writes only to its own publication's post", () => {
    const { syncs } = captureHashnode(DASH_URL, dashboardBody("https://a.hashnode.dev", 42), [postA(), postB()]);
    expect(syncs.map((s) => s.post.post_id)).toEqual(["A"]);
    expect(syncs[0].metrics.views).toBe(42);
  });

  test("a dashboard capture writes nothing when only another publication's post is tracked", () => {
    const { syncs } = captureHashnode(DASH_URL, dashboardBody("https://a.hashnode.dev", 42), [postB()]);
    expect(syncs).toEqual([]);
  });

  test("an unscoped capture skips a slug shared by posts at different URLs", () => {
    const body = { posts: [{ slug: "hello-world", views: 7 }] };
    const { syncs } = captureHashnode("https://hashnode.com/ajax/user/post-stats", body, [postA(), postB()]);
    expect(syncs).toEqual([]);
  });

  test("the same post tracked in two campaigns syncs both rows", () => {
    const one = { ...postA(), post_id: "A1" };
    const two = { ...postA(), post_id: "A2", url: "https://a.hashnode.dev/hello-world/" };
    const body = { posts: [{ slug: "hello-world", views: 7 }] };
    const { syncs } = captureHashnode("https://hashnode.com/ajax/user/post-stats", body, [one, two]);
    expect(syncs.map((s) => s.post.post_id)).toEqual(["A1", "A2"]);
  });
});

describe("Bluesky thread totals versus later per-post captures", () => {
  const DID = "did:plc:op";
  const uri = (rkey) => `at://${DID}/app.bsky.feed.post/${rkey}`;
  const threadBody = {
    thread: [
      {
        uri: uri("aaa"),
        depth: 0,
        value: { post: { uri: uri("aaa"), author: { did: DID }, record: {}, likeCount: 3, replyCount: 1, viewCount: 500 } },
      },
      {
        uri: uri("bbb"),
        depth: 1,
        value: {
          post: {
            uri: uri("bbb"),
            author: { did: DID },
            record: { reply: { parent: { uri: uri("aaa") } } },
            likeCount: 2,
            replyCount: 0,
            viewCount: 120,
          },
        },
      },
    ],
  };
  const feedBody = { feed: [{ post: { uri: uri("aaa"), likeCount: 3, replyCount: 1, viewCount: 500 } }] };

  function capture(body, post, heads) {
    const result = matchCapturedRows({
      platform: "bluesky",
      adapter: adapters.bluesky,
      rows: adapters.bluesky.extract(body),
      posts: [post],
      threadHeads: heads,
    });
    for (const id of result.threadHeads) heads.add(id);
    applySyncs(result.syncs);
    return result;
  }

  test("a feed capture after a thread capture keeps the thread totals", () => {
    const post = { post_id: "P", platform: "bluesky", url: "https://bsky.app/profile/op.example/post/aaa" };
    const heads = new Set();

    const thread = capture(threadBody, post, heads);
    expect(thread.threadHeads).toEqual(["P"]);
    expect(post.analytics).toMatchObject({ views: 620, likes: 5 });

    const later = capture(feedBody, post, heads);
    expect(later.syncs).toEqual([]);
    expect(post.analytics).toMatchObject({ views: 620, likes: 5 });
  });

  test("a thread capture after a feed capture replaces the anchor-only counts", () => {
    const post = { post_id: "P", platform: "bluesky", url: "https://bsky.app/profile/op.example/post/aaa" };
    const heads = new Set();
    capture(feedBody, post, heads);
    expect(post.analytics).toMatchObject({ views: 500 });
    capture(threadBody, post, heads);
    expect(post.analytics).toMatchObject({ views: 620, likes: 5 });
  });

  test("a single post that is not a thread still updates from feed captures", () => {
    const post = { post_id: "P", platform: "bluesky", url: "https://bsky.app/profile/op.example/post/aaa" };
    const heads = new Set();
    const single = { thread: [threadBody.thread[0]] };
    expect(capture(single, post, heads).threadHeads).toEqual([]);
    capture({ feed: [{ post: { uri: uri("aaa"), likeCount: 9, viewCount: 800 } }] }, post, heads);
    expect(post.analytics).toMatchObject({ likes: 9, views: 800 });
  });
});
