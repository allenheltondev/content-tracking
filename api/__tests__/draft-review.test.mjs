import { jest } from "@jest/globals";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

process.env.TABLE_NAME = "test-booked";
const { changeReview, readReview } = await import("../services/draft-review.mjs");
const send = jest.spyOn(DynamoDBDocumentClient.prototype, "send");
const owner = { campaignId: "C", owner: "T" };
const guest = { campaignId: "C", token: "secret" };
let row;
let content;

beforeEach(() => {
  row = { revision: 1, token: guest.token, expires: Date.now() + 60000, threads: [], posts: [] };
  content = { campaignId: "C", contentMarkdown: "one two one", updatedAt: "v1" };
  send.mockReset().mockImplementation(async ({ input }) => {
    if (input.TransactItems) {
      row = input.TransactItems[0].Put.Item;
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
  return row.threads[0].id;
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

test.each(["share", "revoke", "resolve", "post", "accept", "reject"])("guests cannot %s", async action => {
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
  expect(row.posts[0].text).toBe("one two three");
  expect(send.mock.lastCall[0].input.TransactItems[2]).toHaveProperty("ConditionCheck");
});

test("stale suggestions can only be rejected", async () => {
  const threadId = await feedback("suggest");
  content.contentMarkdown += "!";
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
