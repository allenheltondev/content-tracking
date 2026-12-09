import { adapters } from "../src/adapters.js";
import { matchCapturedRows } from "../src/capture-match.js";
import { createPostWriter, createThreadHeadStore } from "../src/capture-writer.js";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// A fake chrome.storage slot whose reads and writes take time, so overlapping
// captures interleave the way they do in the worker.
function slowStorage(initial = {}) {
  let value = initial;
  return {
    load: async () => {
      await tick(5);
      return { ...value };
    },
    save: async (next) => {
      await tick(5);
      value = next;
    },
    get value() {
      return value;
    },
  };
}

// A fake API write that merges like syncPost (incoming wins) after a delay.
function fakeApi({ delayFor = () => 5, failFor = () => false } = {}) {
  const writes = [];
  return {
    writes,
    write: async (post, metrics) => {
      await tick(delayFor(post, metrics));
      if (failFor(post, metrics)) return false;
      post.analytics = { ...(post.analytics || {}), ...metrics };
      writes.push({ id: post.post_id, metrics });
      return true;
    },
  };
}

const post = (id) => ({ post_id: id, analytics: null });

describe("createPostWriter thread authority", () => {
  test("overlapping aggregates for two posts both become heads", async () => {
    const storage = slowStorage();
    const heads = createThreadHeadStore(storage);
    const api = fakeApi({ delayFor: (p) => (p.post_id === "P1" ? 15 : 2) });
    const apply = createPostWriter({ write: api.write, heads });
    const p1 = post("P1");
    const p2 = post("P2");

    await Promise.all([
      apply(p1, { views: 620 }, { aggregate: true }),
      apply(p2, { views: 300 }, { aggregate: true }),
    ]);
    expect(Object.keys(storage.value).sort()).toEqual(["P1", "P2"]);

    const results = await Promise.all([apply(p1, { views: 500 }), apply(p2, { views: 200 })]);
    expect(results).toEqual(["skipped", "skipped"]);
    expect(p1.analytics.views).toBe(620);
    expect(p2.analytics.views).toBe(300);
  });

  test("a feed row queued right behind its thread capture is skipped", async () => {
    const heads = createThreadHeadStore(slowStorage());
    const api = fakeApi({ delayFor: (_p, m) => (m.views === 620 ? 15 : 1) });
    const apply = createPostWriter({ write: api.write, heads });
    const p = post("P");

    const [thread, feed] = await Promise.all([
      apply(p, { views: 620 }, { aggregate: true }),
      apply(p, { views: 500 }),
    ]);
    expect([thread, feed]).toEqual([true, "skipped"]);
    expect(p.analytics.views).toBe(620);
  });

  test("a failed aggregate write does not make the post a head", async () => {
    const storage = slowStorage();
    const heads = createThreadHeadStore(storage);
    const api = fakeApi({ failFor: (_p, m) => m.views === 620 });
    const apply = createPostWriter({ write: api.write, heads });
    const p = post("P");

    await expect(apply(p, { views: 620 }, { aggregate: true })).resolves.toBe(false);
    expect(storage.value).toEqual({});
    await expect(apply(p, { views: 500 })).resolves.toBe(true);
    expect(p.analytics.views).toBe(500);
  });

  test("heads saved by an earlier worker are honored", async () => {
    const heads = createThreadHeadStore(slowStorage({ P: true }));
    const api = fakeApi();
    const apply = createPostWriter({ write: api.write, heads });
    await expect(apply(post("P"), { views: 1 })).resolves.toBe("skipped");
    expect(api.writes).toEqual([]);
  });

  test("a thread capture after a feed capture replaces the anchor-only counts", async () => {
    const heads = createThreadHeadStore(slowStorage());
    const apply = createPostWriter({ write: fakeApi().write, heads });
    const p = post("P");
    await apply(p, { views: 500, likes: 3 });
    await apply(p, { views: 620, likes: 5 }, { aggregate: true });
    expect(p.analytics).toEqual({ views: 620, likes: 5 });
  });
});

describe("Bluesky thread then feed, end to end through match and write", () => {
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

  test("overlapping thread and feed captures leave the thread totals", async () => {
    const p = { post_id: "P", platform: "bluesky", url: "https://bsky.app/profile/op.example/post/aaa" };
    const heads = createThreadHeadStore(slowStorage());
    const apply = createPostWriter({ write: fakeApi().write, heads });
    const run = (body) =>
      Promise.all(
        matchCapturedRows({ platform: "bluesky", adapter: adapters.bluesky, rows: adapters.bluesky.extract(body), posts: [p] }).map(
          ({ post: target, metrics, aggregate }) => apply(target, metrics, { aggregate }),
        ),
      );

    await Promise.all([run(threadBody), run(feedBody)]);
    expect(p.analytics).toMatchObject({ views: 620, likes: 5 });
    await run(feedBody);
    expect(p.analytics).toMatchObject({ views: 620, likes: 5 });
  });

  test("a single post that is not a thread still updates from feed captures", async () => {
    const p = { post_id: "P", platform: "bluesky", url: "https://bsky.app/profile/op.example/post/aaa" };
    const heads = createThreadHeadStore(slowStorage());
    const apply = createPostWriter({ write: fakeApi().write, heads });
    for (const body of [{ thread: [threadBody.thread[0]] }, { feed: [{ post: { uri: uri("aaa"), likeCount: 9, viewCount: 800 } }] }]) {
      for (const { post: target, metrics, aggregate } of matchCapturedRows({
        platform: "bluesky",
        adapter: adapters.bluesky,
        rows: adapters.bluesky.extract(body),
        posts: [p],
      })) {
        await apply(target, metrics, { aggregate });
      }
    }
    expect(p.analytics).toMatchObject({ likes: 9, views: 800 });
  });
});
