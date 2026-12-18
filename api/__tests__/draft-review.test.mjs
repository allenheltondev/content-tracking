import { jest } from "@jest/globals";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

process.env.TABLE_NAME = "test-booked";
process.env.ENVIRONMENT = "test";
const { changeReview, readReview } = await import("../services/draft-review.mjs");
const send = jest.spyOn(DynamoDBDocumentClient.prototype, "send");
const owner = { campaignId: "C", owner: "T" };
const guest = { campaignId: "C", token: "secret" };
let row;
let content;
// The campaign's social post records, by sort key.
let socials;
const social = (index = 0) => [...socials.values()].filter(p => p.text !== undefined)[index];
let beforeCommit;
let pageSize;

// A condition of ANDed attribute_exists / attribute_not_exists / equality
// terms, evaluated the way DynamoDB would against the stored record.
function holds(op, stored) {
  if (!stored) return false;
  const attr = (name) => (op.ExpressionAttributeNames?.[name] ?? name);
  return op.ConditionExpression.split(" AND ").every((term) => {
    let m;
    if ((m = /^attribute_exists\((.+)\)$/.exec(term))) return stored[attr(m[1])] !== undefined;
    if ((m = /^attribute_not_exists\((.+)\)$/.exec(term))) return stored[attr(m[1])] === undefined;
    if ((m = /^(\S+) = (\S+)$/.exec(term))) return stored[attr(m[1])] === op.ExpressionAttributeValues[m[2]];
    throw new Error(`unhandled condition term: ${term}`);
  });
}

beforeEach(() => {
  beforeCommit = null;
  pageSize = 0;
  row = { revision: 1, token: guest.token, expires: Date.now() + 60000, threads: [], posts: [] };
  content = { campaignId: "C", contentMarkdown: "one two one", updatedAt: "v1" };
  socials = new Map();
  send.mockReset().mockImplementation(async ({ input }) => {
    if (input.TransactItems) {
      // Runs once, between a write's load and its commit.
      if (beforeCommit) {
        const interleaved = beforeCommit;
        beforeCommit = null;
        await interleaved();
      }
      const put = input.TransactItems[0].Put;
      const values = put.ExpressionAttributeValues ?? {};
      const sameRevision = !(":previous" in values) || row.revision === values[":previous"];
      const sameAck = !put.ConditionExpression.includes("seenRevision")
        || (":seen" in values ? row.seenRevision === values[":seen"] : row.seenRevision === undefined);
      if (!sameRevision || !sameAck) {
        throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
      }
      // The social post records: every condition must hold before anything is written.
      const posts = input.TransactItems.slice(3).map(item => Object.values(item)[0]);
      for (const op of posts) {
        const stored = socials.get(op.Key?.sk ?? op.Item.sk);
        const met = op.Item ? !stored : holds(op, stored);
        if (!met) throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
      }
      for (const item of input.TransactItems.slice(3)) {
        const [[kind, op]] = Object.entries(item);
        if (kind === "Put") socials.set(op.Item.sk, op.Item);
        if (kind === "Delete") socials.delete(op.Key.sk);
        if (kind === "Update") {
          const stored = socials.get(op.Key.sk);
          if (op.UpdateExpression.startsWith("REMOVE")) { delete stored.text; delete stored.title; }
          else {
            stored.text = op.ExpressionAttributeValues[":text"];
            if (":title" in op.ExpressionAttributeValues) stored.title = op.ExpressionAttributeValues[":title"];
          }
        }
      }
      row = put.Item;
      const update = input.TransactItems[2].Update;
      if (update) content.contentMarkdown = update.ExpressionAttributeValues[":body"];
      return {};
    }
    if (input.KeyConditionExpression) {
      expect(input.ConsistentRead).toBe(true);
      const all = structuredClone([...socials.values()]);
      if (!pageSize) return { Items: all };
      const from = input.ExclusiveStartKey?.index ?? 0;
      const next = from + pageSize;
      return { Items: all.slice(from, next), ...(next < all.length && { LastEvaluatedKey: { index: next } }) };
    }
    if (input.UpdateExpression) {
      // The acknowledge write: its two conditional forms, as DynamoDB applies them.
      const values = input.ExpressionAttributeValues;
      const seen = values[":seen"];
      const clears = input.UpdateExpression.includes("REMOVE");
      const newer = row.seenRevision === undefined || row.seenRevision < seen;
      const met = clears
        ? row.reviewerRevision === seen && row.waiting === 0 && newer
        : row.reviewerRevision >= seen && newer;
      if (!met) throw Object.assign(new Error("condition"), { name: "ConditionalCheckFailedException" });
      row.seenRevision = seen;
      if (values[":email"]) row.notifyEmail = values[":email"];
      if (clears) { delete row.gsi1pk; delete row.gsi1sk; }
      return {};
    }
    const key = input.Key.sk;
    const item = key === "METADATA" ? { tenantId: "T", contentId: "P" }
      : key === "CONTENT#P#DRAFTREVIEW#C" ? row : content;
    return { Item: structuredClone(item) };
  });
});

async function feedback(action, index = 0) {
  const { drafts, revision } = await readReview(guest);
  const { id, version } = drafts[index];
  await changeReview(guest, {
    revision, action, version, draftId: id, start: 8, quote: "one", author: "Sam", email: "sam@example.org", text: "three",
  });
  return row.threads[0]?.id;
}

test("limits shared data and rejects missing, revoked, expired and foreign access", async () => {
  expect(await readReview(guest)).not.toHaveProperty("token");
  await expect(readReview({ ...owner, owner: "X" })).rejects.toMatchObject({ statusCode: 404 });
  await expect(readReview({ ...guest, token: "" })).rejects.toMatchObject({ statusCode: 404 });
  row.expires = 1;
  await expect(readReview(guest)).rejects.toMatchObject({ statusCode: 404 });
  await changeReview(owner, { revision: 1, action: "share" });
  const { token } = await readReview(owner);
  expect(token).toMatch(/^[a-f0-9]{48}$/);
  await changeReview(owner, { revision: 2, action: "revoke" });
  await expect(readReview({ ...guest, token })).rejects.toMatchObject({ statusCode: 404 });
});

test.each(["share", "revoke", "resolve", "post", "deletePost", "clearClosed", "accept", "reject"])("guests cannot %s", async action => {
  await expect(changeReview(guest, { revision: 1, action, owner: "T" })).rejects.toMatchObject({ statusCode: 400 });
});

test("accept updates the selected occurrence and decision in one conditional transaction", async () => {
  const threadId = await feedback("suggest");
  await changeReview(owner, { action: "accept", revision: 2, threadId });
  const writes = send.mock.lastCall[0].input.TransactItems;
  expect(writes[0].Put.Item.threads[0].status).toBe("accepted");
  expect(writes[2].Update.ExpressionAttributeValues).toMatchObject({ ":body": "one two three", ":version": "v1" });
});

test("social suggestions update only the social draft", async () => {
  await changeReview(owner, { action: "post", revision: 1, title: "X", text: "one two one" });
  const threadId = await feedback("suggest", 1);
  await changeReview(owner, { action: "accept", revision: 3, threadId });
  expect(social().text).toBe("one two three");
  expect(row.posts).toEqual([]);
  expect(content.contentMarkdown).toBe("one two one");
  expect(send.mock.lastCall[0].input.TransactItems[2]).toHaveProperty("ConditionCheck");
});

test("stale suggestions can only be rejected", async () => {
  const threadId = await feedback("suggest");
  content.contentMarkdown = "one two changed one";
  await expect(changeReview(owner, { action: "accept", revision: 2, threadId })).rejects.toMatchObject({ statusCode: 409 });
  await changeReview(owner, { action: "reject", revision: 2, threadId });
  expect(row.threads[0].status).toBe("rejected");
});

test("both parties can reply until the creator resolves", async () => {
  const threadId = await feedback("comment");
  await changeReview(owner, { action: "reply", revision: 2, threadId, text: "Thanks" });
  const reply = { action: "reply", revision: 3, threadId, author: "Sam", email: "sam@example.org", text: "OK" };
  await changeReview(guest, reply);
  expect(row.threads[0].messages.map(m => m.creator)).toEqual([false, true, false]);
  await expect(changeReview(guest, reply)).rejects.toMatchObject({ statusCode: 409 });
  await changeReview(owner, { action: "resolve", revision: 4, threadId });
  await expect(changeReview(guest, { ...reply, revision: 5 })).rejects.toMatchObject({ statusCode: 409 });
});

test("email is required and kept private from other reviewers", async () => {
  const threadId = await feedback("comment");
  const reply = { action: "reply", threadId, revision: 2, text: "Thanks" };
  for (const email of [undefined, "bad"]) {
    await expect(changeReview(guest, { ...reply, email })).rejects.toMatchObject({ statusCode: 400 });
  }
  await changeReview(guest, { ...reply, email: "other@example.org" });
  expect((await readReview(owner)).threads[0].messages[1].email).toBe("other@example.org");
  expect(JSON.stringify(await readReview(guest))).not.toContain("@example.org");
});

test("approvals are distinct per reviewer, draft and version", async () => {
  await changeReview(owner, { action: "post", revision: 1, title: "X", text: "social" });
  const [blog, post] = (await readReview(guest)).drafts;
  const approve = (draft, email) => changeReview(guest, {
    revision: row.revision, action: "approve", draftId: draft.id, version: draft.version, email,
  });
  await approve(blog, "a@example.org");
  await approve(blog, "A@example.org");
  await approve(blog, "b@example.org");
  await approve(post, "a@example.org");
  expect((await readReview(owner)).drafts.map(d => d.approvals.length)).toEqual([2, 1]);
  expect(JSON.stringify(await readReview(guest))).not.toContain("@example.org");
  content.contentMarkdown += " changed";
  await expect(approve(blog, "a@example.org")).rejects.toMatchObject({ statusCode: 409 });
  expect((await readReview(guest)).drafts.map(d => d.approvals.length)).toEqual([0, 1]);
});

test("accepts independent edits in sequence while keeping overlapping edits stale", async () => {
  const last = await feedback("suggest");
  const overlap = { ...row.threads[0], id: "overlap", start: 0, quote: "on" };
  row.threads.push(overlap, { ...overlap, id: "first", quote: "one" });
  await changeReview(owner, { action: "accept", revision: 2, threadId: "first" });
  expect(row.threads[0].start).toBe(10);
  await changeReview(owner, { action: "accept", revision: 3, threadId: last });
  expect(content.contentMarkdown).toBe("three two three");
  await expect(changeReview(owner, { action: "accept", revision: 4, threadId: "overlap" }))
    .rejects.toMatchObject({ statusCode: 409 });
});

test.each([["one two one!", 8], ["prefix one", 7]])("anchors safe external edits in %s", async (body, start) => {
  const threadId = await feedback("suggest");
  content.contentMarkdown = body;
  const { drafts, threads } = await readReview(owner);
  expect(threads[0]).toMatchObject({ start, version: drafts[0].version });
  await changeReview(owner, { action: "accept", revision: 2, threadId });
  expect(content.contentMarkdown.slice(start)).toMatch(/^three/);
});

test("clearing closed threads restores capacity and retains open feedback", async () => {
  await feedback("comment");
  row.threads.push({ status: "resolved", messages: [{ text: "x".repeat(240000) }] });
  await expect(feedback("comment")).rejects.toMatchObject({ statusCode: 400 });
  await changeReview(owner, { action: "clearClosed", revision: 2 });
  await feedback("comment");
  expect(row.threads.map(t => t.status)).toEqual(["open", "open"]);
});

test("deleting a social draft removes only its feedback", async () => {
  await changeReview(owner, { action: "post", revision: 1, title: "X", text: "one two one" });
  await feedback("comment");
  await feedback("comment", 1);
  await changeReview(owner, { action: "deletePost", revision: 4, draftId: social().postId });
  expect(socials.size).toBe(0);
  expect(row.threads.map(t => t.draftId)).toEqual(["P"]);
});

test("a social draft is the campaign's social post record, from either side", async () => {
  // Written on the campaign page, with no title: the review shows it under its platform.
  socials.set("SOCIALPOST#01A", { pk: "CAMPAIGN#C", sk: "SOCIALPOST#01A", entity: "SocialPost", postId: "01A", platform: "linkedin", text: "one two one" });
  // A post tracked by url alone has no wording to review.
  socials.set("SOCIALPOST#01B", { pk: "CAMPAIGN#C", sk: "SOCIALPOST#01B", entity: "SocialPost", postId: "01B", platform: "twitter", url: "https://x.com/a/status/1" });
  const { drafts } = await readReview(guest);
  expect(drafts.map(d => [d.id, d.title, d.text])).toEqual([["P", undefined, "one two one"], ["01A", "LinkedIn", "one two one"]]);

  // Written in the review: it becomes a record on the campaign.
  await changeReview(owner, { action: "post", revision: 1, title: "Launch thread", text: "hello" });
  const created = [...socials.values()].find(p => p.title === "Launch thread");
  expect(created).toMatchObject({ entity: "SocialPost", campaignId: "C", text: "hello", pk: "CAMPAIGN#C" });
  expect(created.sk).toBe(`SOCIALPOST#${created.postId}`);
  expect(created).not.toHaveProperty("url");

  // Editing it in the review changes the record and leaves its other fields alone.
  await changeReview(owner, { action: "post", revision: 2, draftId: "01A", title: "LinkedIn", text: "edited" });
  expect(socials.get("SOCIALPOST#01A")).toMatchObject({ text: "edited", platform: "linkedin" });
  expect(socials.get("SOCIALPOST#01A")).not.toHaveProperty("title");
});

test("feedback is refused when a social post's wording changed elsewhere meanwhile", async () => {
  socials.set("SOCIALPOST#01A", { pk: "CAMPAIGN#C", sk: "SOCIALPOST#01A", entity: "SocialPost", postId: "01A", text: "one two one" });
  beforeCommit = async () => { socials.get("SOCIALPOST#01A").text = "rewritten on the campaign page"; };
  await expect(feedback("comment", 1)).rejects.toMatchObject({ statusCode: 409 });
  expect(row.threads).toEqual([]);
  // The reviewer refreshes and comments on the wording as it now stands.
  socials.get("SOCIALPOST#01A").text = "one two one, rewritten";
  await feedback("comment", 1);
  expect(row.threads).toHaveLength(1);
});

// Promotion can add the URL between the review's read and its delete.
test("a draft marked live meanwhile is not deleted from the review", async () => {
  socials.set("SOCIALPOST#01A", { pk: "CAMPAIGN#C", sk: "SOCIALPOST#01A", entity: "SocialPost", postId: "01A", platform: "twitter", text: "one two one" });
  beforeCommit = async () => { socials.get("SOCIALPOST#01A").url = "https://x.com/a/status/1"; };
  await expect(changeReview(owner, { action: "deletePost", revision: 1, draftId: "01A" })).rejects.toMatchObject({ statusCode: 409 });
  expect(socials.get("SOCIALPOST#01A")).toMatchObject({ url: "https://x.com/a/status/1", text: "one two one" });
  // Tried again, it is a live post: the record stays and only its wording goes.
  await changeReview(owner, { action: "deletePost", revision: 1, draftId: "01A" });
  expect(socials.get("SOCIALPOST#01A")).toMatchObject({ url: "https://x.com/a/status/1" });
  expect(socials.get("SOCIALPOST#01A")).not.toHaveProperty("text");
});

// The version an approval is tied to covers the title shown, and a missing
// title is shown as the platform's name.
test("feedback is refused when only a social post's title or platform changed meanwhile", async () => {
  socials.set("SOCIALPOST#01A", { pk: "CAMPAIGN#C", sk: "SOCIALPOST#01A", entity: "SocialPost", postId: "01A", platform: "twitter", text: "one two one" });
  beforeCommit = async () => { socials.get("SOCIALPOST#01A").title = "Launch thread"; };
  await expect(feedback("comment", 1)).rejects.toMatchObject({ statusCode: 409 });
  beforeCommit = async () => { socials.get("SOCIALPOST#01A").platform = "linkedin"; };
  await expect(feedback("comment", 1)).rejects.toMatchObject({ statusCode: 409 });
  // An owner edit loaded before a title change does not write over it.
  beforeCommit = async () => { socials.get("SOCIALPOST#01A").title = "Renamed"; };
  await expect(changeReview(owner, { action: "post", revision: 1, draftId: "01A", title: "Launch thread", text: "edited" }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(socials.get("SOCIALPOST#01A")).toMatchObject({ title: "Renamed", text: "one two one" });
  expect(row.threads).toEqual([]);
});

// A page ends at 1 MB read, so a draft can sit past the first page.
test("a draft on a later page keeps its feedback when the review is saved", async () => {
  for (const id of ["01A", "01B", "01C"]) {
    socials.set(`SOCIALPOST#${id}`, { pk: "CAMPAIGN#C", sk: `SOCIALPOST#${id}`, entity: "SocialPost", postId: id, platform: "twitter", text: "one two one" });
  }
  pageSize = 1;
  await feedback("comment", 3);
  await feedback("comment");
  expect(row.threads.map(t => t.draftId).sort()).toEqual(["01C", "P"]);
  expect((await readReview(guest)).drafts.map(d => d.id)).toEqual(["P", "01A", "01B", "01C"]);
});

// Only posts the save touches or holds feedback on join the transaction.
test("posts with no feedback and no change are left out of the transaction", async () => {
  for (const id of ["01A", "01B", "01C"]) {
    socials.set(`SOCIALPOST#${id}`, { pk: "CAMPAIGN#C", sk: `SOCIALPOST#${id}`, entity: "SocialPost", postId: id, platform: "twitter", text: "one two one" });
  }
  await feedback("comment", 2);
  const items = send.mock.calls.map(([c]) => c.input.TransactItems).filter(Boolean).at(-1);
  expect(items.slice(3).map(i => Object.values(i)[0].Key.sk)).toEqual(["SOCIALPOST#01B"]);
});

test("removing a live post from the review keeps its record and takes only its wording", async () => {
  socials.set("SOCIALPOST#01A", {
    pk: "CAMPAIGN#C", sk: "SOCIALPOST#01A", entity: "SocialPost", postId: "01A", title: "Thread", text: "one two one",
    url: "https://x.com/a/status/1", analytics: { likes: 3 },
  });
  await feedback("comment", 1);
  await changeReview(owner, { action: "deletePost", revision: 2, draftId: "01A" });
  expect(socials.get("SOCIALPOST#01A")).toEqual({
    pk: "CAMPAIGN#C", sk: "SOCIALPOST#01A", entity: "SocialPost", postId: "01A", url: "https://x.com/a/status/1", analytics: { likes: 3 },
  });
  expect(row.threads).toEqual([]);
  expect((await readReview(guest)).drafts).toHaveLength(1);
});

test("a draft the review held itself moves to a social post record on the next save, with its feedback", async () => {
  row.posts = [{ id: "01OLD", title: "X", text: "one two one" }];
  expect((await readReview(guest)).drafts.map(d => d.id)).toEqual(["P", "01OLD"]);
  await feedback("comment", 1);
  expect(row.posts).toEqual([]);
  expect(socials.get("SOCIALPOST#01OLD")).toMatchObject({ postId: "01OLD", campaignId: "C", title: "X", text: "one two one" });
  const { drafts, threads } = await readReview(guest);
  expect(drafts.map(d => d.id)).toEqual(["P", "01OLD"]);
  expect(threads.map(t => t.draftId)).toEqual(["01OLD"]);
});

test("feedback on a social post that was deleted from the campaign is dropped on the next save", async () => {
  await changeReview(owner, { action: "post", revision: 1, title: "X", text: "one two one" });
  await feedback("comment", 1);
  socials.clear();
  await feedback("comment");
  expect(row.threads.map(t => t.draftId)).toEqual(["P"]);
});

test("relinking a detached piece requires a fresh token", async () => {
  content.reviewEpoch = "after-detach";
  await expect(readReview(guest)).rejects.toMatchObject({ statusCode: 404 });
  expect(await readReview(owner)).not.toHaveProperty("token");
  await changeReview(owner, { revision: 1, action: "share" });
  expect((await readReview({ ...guest, token: row.token })).revision).toBe(2);
});

test("public routes accept a case-insensitive token header only", async () => {
  const { registerDraftReviewRoutes } = await import("../routes/draft-review.mjs");
  const app = { get: jest.fn(), put: jest.fn() };
  registerDraftReviewRoutes(app);
  for (const method of ["get", "put"]) {
    const [path, handler] = app[method].mock.calls[1];
    expect(path).toBe("/public/reviews/:campaignId");
    const params = { campaignId: "C", token: "secret" };
    const event = { headers: {}, body: JSON.stringify({ action: "approve", revision: 1 }) };
    await expect(handler({ event, params })).rejects.toMatchObject({ statusCode: 404 });
    if (method === "get") {
      event.headers["X-Review-Token"] = "secret";
      await expect(handler({ event, params })).resolves.toMatchObject({ statusCode: 200 });
    }
  }
});

const seen = (extra = {}) => changeReview({ ...owner, ...extra }, { action: "seen", reviewerRevision: row.reviewerRevision });

describe("attention tracking", () => {
  test("a reviewer's comment puts the review in the creator's attention list", async () => {
    await feedback("comment");
    expect(row).toMatchObject({
      waiting: 1, campaignId: "C", contentId: "P", reviewerRevision: 2,
      gsi1pk: "TENANT#T#REVIEWATTENTION",
      lastReviewer: { author: "Sam", action: "comment" },
    });
    expect(row.gsi1sk).toBe(`${row.reviewerActivityAt}#C`);
    expect(await readReview(owner)).toMatchObject({ unseen: true, reviewerRevision: 2 });
    expect(await readReview(guest)).not.toHaveProperty("unseen");
    expect(await readReview(guest)).not.toHaveProperty("reviewerRevision");
  });

  test("seeing it keeps a waiting thread listed, and a reply clears it", async () => {
    const threadId = await feedback("comment");
    await seen();
    expect(row.waiting).toBe(1);
    expect(row.gsi1pk).toBeDefined();
    expect(await readReview(owner)).toMatchObject({ unseen: false });
    await changeReview(owner, { action: "reply", revision: 2, threadId, text: "Done." });
    expect(row.waiting).toBe(0);
    expect(row).not.toHaveProperty("gsi1pk");
    expect(row).not.toHaveProperty("gsi1sk");
  });

  test("an approval is listed until the creator sees it", async () => {
    await feedback("approve");
    expect(row).toMatchObject({ waiting: 0, lastReviewer: { author: "Sam", action: "approve" } });
    expect(row.gsi1pk).toBeDefined();
    await seen();
    expect(row).not.toHaveProperty("gsi1pk");
  });

  test("resolving the last waiting thread clears it", async () => {
    const threadId = await feedback("comment");
    await changeReview(owner, { action: "resolve", revision: 2, threadId });
    expect(row).not.toHaveProperty("gsi1pk");
    expect(await readReview(owner)).toMatchObject({ unseen: false });
  });

  test("seeing feedback leaves the revision alone, so writes in progress still land", async () => {
    const threadId = await feedback("comment");
    // A reviewer and the creator both hold revision 2 when the creator's page marks it seen.
    const { drafts, revision } = await readReview(guest);
    await seen();
    expect(row.revision).toBe(2);
    await changeReview(guest, {
      revision, action: "approve", version: drafts[0].version, draftId: drafts[0].id, author: "Sam", email: "sam@example.org",
    });
    await changeReview(owner, { action: "reply", revision: 3, threadId, text: "Done." });
    expect(row.revision).toBe(4);
  });

  test("a late acknowledgement does not hide newer feedback, and a repeat is a no-op", async () => {
    await feedback("approve");
    const shown = row.reviewerRevision;
    await feedback("comment");
    await changeReview(owner, { action: "seen", reviewerRevision: shown });
    expect(row.seenRevision).toBe(shown);
    expect(row.gsi1pk).toBeDefined();
    expect(await readReview(owner)).toMatchObject({ unseen: true });
    await seen();
    await seen();
    expect(await readReview(owner)).toMatchObject({ unseen: false });
    // Nothing from the future can be acknowledged.
    await changeReview(owner, { action: "seen", reviewerRevision: 99 });
    expect(row.seenRevision).toBe(row.reviewerRevision);
  });

  test("order comes from revisions, so equal or backwards clocks change nothing", async () => {
    jest.useFakeTimers({ now: new Date("2026-06-01T00:00:00.000Z") });
    try {
      row.expires = Date.now() + 60000;
      await feedback("comment");
      await seen();
      // Same millisecond as the acknowledgement.
      await feedback("approve");
      expect(await readReview(owner)).toMatchObject({ unseen: true });
      await seen();
      // A reviewer write stamped earlier than the acknowledgement.
      jest.setSystemTime(new Date("2026-05-31T00:00:00.000Z"));
      await feedback("approve");
      expect(await readReview(owner)).toMatchObject({ unseen: true });
    } finally {
      jest.useRealTimers();
    }
  });

  test("seen needs the reviewer revision it covers, and guests cannot send it", async () => {
    await expect(changeReview(owner, { action: "seen" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(changeReview(owner, { action: "seen", reviewerRevision: 0 })).rejects.toMatchObject({ statusCode: 400 });
    await expect(changeReview(guest, { revision: 1, action: "seen", reviewerRevision: 1 })).rejects.toMatchObject({ statusCode: 400 });
  });
});

test("lists the reviews that need the creator, newest first, with a cursor", async () => {
  const { registerDraftReviewRoutes } = await import("../routes/draft-review.mjs");
  const app = { get: jest.fn(), put: jest.fn() };
  registerDraftReviewRoutes(app);
  const [path, handler] = app.get.mock.calls[2];
  expect(path).toBe("/reviews/attention");
  send.mockReset().mockResolvedValue({
    Items: [{ campaignId: "C", contentId: "P", waiting: 2, reviewerActivityAt: "2026-01-02", reviewerRevision: 4, seenRevision: 3, lastReviewer: { author: "Sam", action: "comment" } }],
    LastEvaluatedKey: { pk: "x" },
  });
  const event = { requestContext: { authorizer: { sub: "T", authSource: "cognito" } }, queryStringParameters: { limit: "10" } };
  const response = await handler({ event });
  expect(send.mock.lastCall[0].input).toMatchObject({
    IndexName: "GSI1", Limit: 10, ScanIndexForward: false,
    ExpressionAttributeValues: { ":pk": "TENANT#T#REVIEWATTENTION" },
  });
  const body = JSON.parse(response.body);
  expect(body.reviews).toEqual([{
    campaign_id: "C", content_id: "P", waiting: 2, unseen: true,
    last_activity_at: "2026-01-02", last_reviewer: { author: "Sam", action: "comment" },
  }]);
  expect(typeof body.nextStartKey).toBe("string");
});

describe("feedback email", () => {
  let events;
  beforeAll(async () => {
    const { EventBridgeClient } = await import("@aws-sdk/client-eventbridge");
    events = jest.spyOn(EventBridgeClient.prototype, "send");
  });
  beforeEach(() => {
    process.env.EMAIL_TENANT_ID = "rsc";
    process.env.CORS_ALLOWED_ORIGIN = "https://booked.example";
    events.mockReset().mockResolvedValue({ FailedEntryCount: 0 });
    row.notifyEmail = "creator@example.org";
  });
  afterAll(() => {
    delete process.env.EMAIL_TENANT_ID;
    delete process.env.CORS_ALLOWED_ORIGIN;
  });
  const sent = () => events.mock.calls.map(([cmd]) => ({ ...cmd.input.Entries[0], Detail: JSON.parse(cmd.input.Entries[0].Detail) }));

  test("the first feedback of a round emails the creator, and later feedback does not", async () => {
    await feedback("comment");
    await feedback("comment");
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({
      Source: "newsletter-service", DetailType: "Send Email v2", EventBusName: "default",
      Detail: { tenantId: "rsc", to: { email: "creator@example.org" }, subject: "Sam left a comment on your campaign" },
    });
    expect(sent()[0].Detail.html).toContain('href="https://booked.example/content/P?tab=review"');
  });

  test("a new round starts once the creator has opened the review", async () => {
    await feedback("comment");
    await seen();
    await feedback("approve");
    expect(sent().map(e => e.Detail.subject)).toEqual([
      "Sam left a comment on your campaign", "Sam approved a draft on your campaign",
    ]);
  });

  test("the creator's sign-in email is remembered from their own writes and never returned", async () => {
    delete row.notifyEmail;
    await changeReview({ ...owner, ownerEmail: "me@example.org" }, { action: "share", revision: 1 });
    expect(row.notifyEmail).toBe("me@example.org");
    expect(JSON.stringify(await readReview(owner))).not.toContain("me@example.org");
    expect(JSON.stringify(await readReview({ campaignId: "C", token: row.token }))).not.toContain("me@example.org");
  });

  test("reviewer names are escaped in the email body", async () => {
    const { drafts, revision } = await readReview(guest);
    await changeReview(guest, {
      revision, action: "approve", version: drafts[0].version, draftId: drafts[0].id,
      author: "<b>Sam</b>", email: "sam@example.org",
    });
    expect(sent()[0].Detail.html).toContain("&lt;b&gt;Sam&lt;/b&gt; approved a draft");
    expect(sent()[0].Detail.html).not.toContain("<b>Sam</b>");
  });

  test("a reviewer write that loaded before the creator opened the review keeps the acknowledgement and emails", async () => {
    delete row.notifyEmail;
    await feedback("comment");
    expect(sent()).toHaveLength(0);
    // The reviewer's next write has loaded the row. Before it commits, the
    // creator opens the review: seen, and their address is stored.
    const { drafts, revision } = await readReview(guest);
    beforeCommit = () => seen({ ownerEmail: "creator@example.org" });
    await changeReview(guest, {
      revision, action: "approve", version: drafts[0].version, draftId: drafts[0].id, author: "Sam", email: "sam@example.org",
    });
    // The write landed without the reviewer resubmitting.
    expect(row).toMatchObject({ revision: 3, reviewerRevision: 3, seenRevision: 2, notifyEmail: "creator@example.org" });
    expect(await readReview(owner)).toMatchObject({ unseen: true });
    // It is the first feedback since the creator looked, so it starts a round.
    expect(sent().map(e => e.Detail)).toMatchObject([
      { to: { email: "creator@example.org" }, subject: "Sam approved a draft on your campaign" },
    ]);
  });

  test("a creator write that raced their own acknowledgement still lands", async () => {
    const threadId = await feedback("comment");
    beforeCommit = () => seen();
    await changeReview(owner, { action: "reply", revision: 2, threadId, text: "Done." });
    expect(row).toMatchObject({ revision: 3, waiting: 0, seenRevision: 2 });
    expect(row).not.toHaveProperty("gsi1pk");
  });

  test("a real conflict is still a conflict, and is not retried", async () => {
    await feedback("comment");
    const { drafts, revision } = await readReview(guest);
    beforeCommit = () => feedback("comment");
    await expect(changeReview(guest, {
      revision, action: "approve", version: drafts[0].version, draftId: drafts[0].id, author: "Sam", email: "sam@example.org",
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(row.revision).toBe(3);
  });

  test("sends nothing without an address, when email is off, or for the creator's own writes", async () => {
    delete row.notifyEmail;
    await feedback("comment");
    await seen({ ownerEmail: "creator@example.org" });
    expect(row.notifyEmail).toBe("creator@example.org");
    process.env.EMAIL_TENANT_ID = "none";
    await feedback("comment");
    process.env.EMAIL_TENANT_ID = "rsc";
    await seen();
    expect(sent()).toHaveLength(0);
  });

  test("equal clocks do not send a second email within a round or drop the next round's", async () => {
    jest.useFakeTimers({ now: new Date("2026-06-01T00:00:00.000Z") });
    try {
      row.expires = Date.now() + 60000;
      await feedback("comment");
      await feedback("comment");
      await seen();
      await feedback("approve");
      await feedback("approve");
      expect(sent()).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a failed email does not fail the reviewer's request", async () => {
    events.mockRejectedValue(new Error("bus down"));
    await expect(feedback("comment")).resolves.toBeDefined();
    expect(row.threads).toHaveLength(1);
  });
});
