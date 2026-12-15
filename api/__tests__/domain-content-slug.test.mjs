import { jest } from "@jest/globals";
import { createFakeTable } from "./helpers/fake-table.mjs";

process.env.TABLE_NAME = "test-booked";

const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
const {
  buildContentItem,
  claimCampaignDraft,
  contentKey,
  contentSlugKey,
  createContent,
  deleteContent,
  findContentBySlug,
  updateContent,
} = await import("../domain/content.mjs");

const TENANT = "tenant-1";
const PK = `TENANT#${TENANT}`;
const post = (slug, over = {}) => ({
  title: slug, type: "blog", source: "owned", status: "draft", slug, contentMarkdown: "Body.", ...over,
});

// Slug ownership: one row per (tenant, slug), written in the same transaction
// as the piece that takes the slug. These run against an in-memory table with
// real conditional-write semantics, and a GSI that can be made to lag.
describe("content slug ownership", () => {
  let table;
  const slugRow = (slug) => table.get(PK, `SLUG#${slug}`);
  const root = (contentId) => table.get(PK, `CONTENT#${contentId}`);
  // A piece from before slug rows existed: a root with no ownership row.
  const seedLegacy = (contentId, slug, createdAt = "2025-01-01T00:00:00.000Z") => {
    table.seed(buildContentItem(TENANT, contentId, post(slug), createdAt));
  };
  const seedCampaign = (campaignId) => table.seed({ pk: `CAMPAIGN#${campaignId}`, sk: "METADATA", campaignId, tenantId: TENANT });

  beforeEach(() => {
    table = createFakeTable();
    DynamoDBDocumentClient.prototype.send = jest.fn((command) => table.send(command));
  });

  describe("createContent", () => {
    test("writes the slug row with the piece", async () => {
      const item = await createContent(TENANT, post("my-post"));
      expect(slugRow("my-post")).toMatchObject({
        ...contentSlugKey(TENANT, "my-post"), entity: "ContentSlug", tenantId: TENANT, slug: "my-post", contentId: item.contentId,
      });
      // No GSI keys: the row must never show up in the content listing.
      expect(slugRow("my-post").gsi1pk).toBeUndefined();
    });

    test("refuses a slug another piece holds, and writes nothing", async () => {
      const first = await createContent(TENANT, post("my-post"));
      await expect(createContent(TENANT, post("my-post"))).rejects.toMatchObject({ statusCode: 409 });
      expect(table.rows().filter((row) => row.entity === "Content")).toHaveLength(1);
      expect(slugRow("my-post").contentId).toBe(first.contentId);
    });

    test("of two creates racing for one slug, exactly one lands", async () => {
      const results = await Promise.allSettled([
        createContent(TENANT, post("my-post")),
        createContent(TENANT, post("my-post")),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(results.find((r) => r.status === "rejected").reason).toMatchObject({ statusCode: 409 });
      expect(table.rows().filter((row) => row.entity === "Content")).toHaveLength(1);
    });

    test("refuses a slug held by a piece from before slug rows existed", async () => {
      seedLegacy("LEGACY", "old-post");
      await expect(createContent(TENANT, post("old-post"))).rejects.toMatchObject({ statusCode: 409 });
      expect(table.rows().filter((row) => row.entity === "Content")).toHaveLength(1);
    });

    test("a taken slug does not attach the campaign either", async () => {
      seedCampaign("K1");
      await createContent(TENANT, post("my-post"));
      await expect(createContent(TENANT, post("my-post", { campaignId: "K1" }))).rejects.toMatchObject({ statusCode: 409 });
      expect(table.get("CAMPAIGN#K1", "METADATA").contentId).toBeUndefined();
    });

    test("the same slug is free in another tenant", async () => {
      await createContent(TENANT, post("my-post"));
      await expect(createContent("tenant-2", post("my-post"))).resolves.toMatchObject({ slug: "my-post" });
    });
  });

  describe("findContentBySlug", () => {
    test("finds a piece created a moment ago while the index still lags", async () => {
      table.freezeIndex();
      const item = await createContent(TENANT, post("fresh-post"));
      await expect(findContentBySlug(TENANT, "fresh-post")).resolves.toMatchObject({ contentId: item.contentId });
    });

    test("returns null for an unknown slug", async () => {
      await expect(findContentBySlug(TENANT, "nope")).resolves.toBeNull();
    });

    test("finds a piece from before slug rows existed and gives it the row", async () => {
      seedLegacy("LEGACY", "old-post");
      await expect(findContentBySlug(TENANT, "old-post")).resolves.toMatchObject({ contentId: "LEGACY" });
      expect(slugRow("old-post").contentId).toBe("LEGACY");
    });

    test("of two older pieces sharing a slug, the newest holds it, as before", async () => {
      seedLegacy("OLDER", "shared", "2025-01-01T00:00:00.000Z");
      seedLegacy("NEWER", "shared", "2025-06-01T00:00:00.000Z");
      await expect(findContentBySlug(TENANT, "shared")).resolves.toMatchObject({ contentId: "NEWER" });
      expect(slugRow("shared").contentId).toBe("NEWER");
    });

    test("does not trust an index entry for a piece that has since moved to another slug", async () => {
      seedLegacy("LEGACY", "old-post");
      table.freezeIndex();
      await updateContent(TENANT, "LEGACY", { slug: "new-post" });
      await expect(findContentBySlug(TENANT, "old-post")).resolves.toBeNull();
      expect(slugRow("old-post")).toBeUndefined();
    });

    test("removes a row left behind by a delete that stopped halfway", async () => {
      table.seed({ ...contentSlugKey(TENANT, "ghost"), entity: "ContentSlug", slug: "ghost", contentId: "GONE" });
      await expect(findContentBySlug(TENANT, "ghost")).resolves.toBeNull();
      expect(slugRow("ghost")).toBeUndefined();
      await expect(createContent(TENANT, post("ghost"))).resolves.toMatchObject({ slug: "ghost" });
    });
  });

  describe("updateContent", () => {
    test("a rename moves the slug row in one transaction and frees the old slug", async () => {
      const item = await createContent(TENANT, post("first-name"));
      const updated = await updateContent(TENANT, item.contentId, { slug: "second-name", title: "Renamed" });

      expect(updated).toMatchObject({ contentId: item.contentId, slug: "second-name", title: "Renamed" });
      expect(slugRow("second-name").contentId).toBe(item.contentId);
      expect(slugRow("first-name")).toBeUndefined();
      await expect(createContent(TENANT, post("first-name"))).resolves.toMatchObject({ slug: "first-name" });
    });

    test("refuses a rename onto a slug another piece holds, and changes nothing", async () => {
      const a = await createContent(TENANT, post("post-a"));
      const b = await createContent(TENANT, post("post-b"));
      await expect(updateContent(TENANT, b.contentId, { slug: "post-a", title: "Hijack" })).rejects.toMatchObject({ statusCode: 409 });
      expect(root(b.contentId)).toMatchObject({ slug: "post-b", title: "post-b" });
      expect(slugRow("post-a").contentId).toBe(a.contentId);
      expect(slugRow("post-b").contentId).toBe(b.contentId);
    });

    test("refuses a rename onto a slug held by a piece from before slug rows existed", async () => {
      seedLegacy("LEGACY", "old-post");
      const b = await createContent(TENANT, post("post-b"));
      await expect(updateContent(TENANT, b.contentId, { slug: "old-post" })).rejects.toMatchObject({ statusCode: 409 });
    });

    test("an update that sends the slug unchanged is a plain update", async () => {
      const item = await createContent(TENANT, post("my-post"));
      const updated = await updateContent(TENANT, item.contentId, { slug: "my-post", title: "Edited" });
      expect(updated).toMatchObject({ slug: "my-post", title: "Edited" });
      expect(slugRow("my-post").contentId).toBe(item.contentId);
    });

    // The edit form echoes the slug on every save. Save S reads the piece
    // (slug "first"), a rename to "second" commits, then S writes.
    test("an unchanged-slug save that interleaves with a rename does not put the old slug back", async () => {
      const item = await createContent(TENANT, post("first"));
      const real = DynamoDBDocumentClient.prototype.send;
      let renamed = false;
      DynamoDBDocumentClient.prototype.send = jest.fn(async (command) => {
        // Let the rename commit between the save's read and its write.
        if (!renamed && command.constructor.name === "UpdateCommand") {
          renamed = true;
          await updateContent(TENANT, item.contentId, { slug: "second" });
        }
        return real(command);
      });

      const saved = await updateContent(TENANT, item.contentId, { slug: "first", title: "Edited" });

      expect(saved).toMatchObject({ slug: "second", title: "Edited" });
      expect(root(item.contentId).slug).toBe("second");
      expect(slugRow("second").contentId).toBe(item.contentId);
      expect(slugRow("first")).toBeUndefined();
    });

    test("an unchanged slug is never part of the plain update", async () => {
      const item = await createContent(TENANT, post("my-post"));
      const send = DynamoDBDocumentClient.prototype.send;
      await updateContent(TENANT, item.contentId, { slug: "my-post", title: "Edited" });
      const update = send.mock.calls.map(([c]) => c).find((c) => c.constructor.name === "UpdateCommand").input;
      expect(update.UpdateExpression).not.toMatch(/#slug/);
      expect(update.ExpressionAttributeNames["#slug"]).toBeUndefined();
    });

    test("renaming one of two older pieces that share a slug leaves the other its row", async () => {
      seedLegacy("OLDER", "shared", "2025-01-01T00:00:00.000Z");
      seedLegacy("NEWER", "shared", "2025-06-01T00:00:00.000Z");
      await findContentBySlug(TENANT, "shared"); // NEWER now holds the row
      await updateContent(TENANT, "OLDER", { slug: "older-renamed" });
      expect(slugRow("shared").contentId).toBe("NEWER");
      expect(slugRow("older-renamed").contentId).toBe("OLDER");
    });

    test("404s a rename of a piece that does not exist", async () => {
      await expect(updateContent(TENANT, "MISSING", { slug: "x" })).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe("deleteContent", () => {
    test("frees the slug", async () => {
      const item = await createContent(TENANT, post("my-post"));
      await deleteContent(TENANT, item.contentId);
      expect(slugRow("my-post")).toBeUndefined();
      await expect(createContent(TENANT, post("my-post"))).resolves.toMatchObject({ slug: "my-post" });
    });

    test("leaves the row alone when another piece holds the slug", async () => {
      seedLegacy("OLDER", "shared", "2025-01-01T00:00:00.000Z");
      seedLegacy("NEWER", "shared", "2025-06-01T00:00:00.000Z");
      await findContentBySlug(TENANT, "shared");
      await deleteContent(TENANT, "OLDER");
      expect(slugRow("shared").contentId).toBe("NEWER");
    });
  });

  describe("claimCampaignDraft", () => {
    const PLACEHOLDER = "campaign-draft-k1";
    const claim = (over = {}) => ({
      campaignId: "K1", placeholderSlug: PLACEHOLDER, slug: "building-with-acme", title: "Building with Acme", contentMarkdown: "The post.", ...over,
    });
    async function placeholder(over = {}) {
      seedCampaign("K1");
      const { contentMarkdown: _none, ...fields } = post(PLACEHOLDER, { title: "Acme launch", source: "sponsored", campaignId: "K1", ...over });
      return createContent(TENANT, fields);
    }

    test("writes the post onto the placeholder and swaps the slug rows", async () => {
      const draft = await placeholder();
      const claimed = await claimCampaignDraft(TENANT, draft.contentId, claim());

      expect(claimed).toMatchObject({
        contentId: draft.contentId, slug: "building-with-acme", title: "Building with Acme", contentMarkdown: "The post.", campaignId: "K1",
      });
      expect(slugRow("building-with-acme").contentId).toBe(draft.contentId);
      expect(slugRow(PLACEHOLDER)).toBeUndefined();
    });

    test("of two posts claiming one placeholder, one wins and the other gets a conflict and writes nothing", async () => {
      const draft = await placeholder();
      const results = await Promise.allSettled([
        claimCampaignDraft(TENANT, draft.contentId, claim()),
        claimCampaignDraft(TENANT, draft.contentId, claim({ slug: "other-post", title: "Other post", contentMarkdown: "Other." })),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(results.find((r) => r.status === "rejected").reason).toMatchObject({ statusCode: 409 });
      const winner = results.find((r) => r.status === "fulfilled").value;
      expect(root(draft.contentId)).toMatchObject({ slug: winner.slug, contentMarkdown: winner.contentMarkdown });
      // Only the winner's slug is held.
      expect(table.rows().filter((row) => row.entity === "ContentSlug").map((row) => row.slug)).toEqual([winner.slug]);
    });

    test("a second claim by the same post gets the record it already holds and writes nothing", async () => {
      const draft = await placeholder();
      await claimCampaignDraft(TENANT, draft.contentId, claim());
      const again = await claimCampaignDraft(TENANT, draft.contentId, claim({ contentMarkdown: "A later edit." }));
      expect(again).toMatchObject({ contentId: draft.contentId, slug: "building-with-acme", contentMarkdown: "The post." });
    });

    // The reviewer's scenario: a parallel run claimed the draft and the index
    // has not caught up. The slug lookup must still find the claimed record.
    test("a claimed record is found by slug while the index still shows the placeholder", async () => {
      const draft = await placeholder();
      table.freezeIndex();
      await claimCampaignDraft(TENANT, draft.contentId, claim());
      await expect(findContentBySlug(TENANT, "building-with-acme")).resolves.toMatchObject({ contentId: draft.contentId });
      // And a create for the same slug cannot slip in beside it.
      await expect(createContent(TENANT, post("building-with-acme"))).rejects.toMatchObject({ statusCode: 409 });
    });

    test("refuses when the post's slug already belongs to another piece, and leaves the placeholder open", async () => {
      const existing = await createContent(TENANT, post("building-with-acme"));
      const draft = await placeholder();
      await expect(claimCampaignDraft(TENANT, draft.contentId, claim())).rejects.toMatchObject({ statusCode: 409 });
      expect(root(draft.contentId).slug).toBe(PLACEHOLDER);
      expect(slugRow("building-with-acme").contentId).toBe(existing.contentId);
    });

    test.each([
      ["was written into by hand", (id) => updateContent(TENANT, id, { contentMarkdown: "Started writing." })],
      ["is no longer a draft", (id) => updateContent(TENANT, id, { status: "published" })],
      ["is a video's slot", (id) => updateContent(TENANT, id, { type: "video" })],
      ["was deleted", (id) => deleteContent(TENANT, id)],
    ])("refuses with a conflict when the draft %s", async (_why, change) => {
      const draft = await placeholder();
      await change(draft.contentId);
      await expect(claimCampaignDraft(TENANT, draft.contentId, claim())).rejects.toMatchObject({ statusCode: 409 });
      expect(slugRow("building-with-acme")).toBeUndefined();
    });

    test("refuses a claim made for a different campaign than the draft belongs to", async () => {
      const draft = await placeholder();
      await expect(claimCampaignDraft(TENANT, draft.contentId, claim({ campaignId: "K2", placeholderSlug: "campaign-draft-k2" })))
        .rejects.toMatchObject({ statusCode: 409 });
      expect(root(draft.contentId).slug).toBe(PLACEHOLDER);
    });

    test("rethrows a failure that is not a lost condition", async () => {
      const draft = await placeholder();
      DynamoDBDocumentClient.prototype.send = jest.fn(async () => { throw new Error("throttled"); });
      await expect(claimCampaignDraft(TENANT, draft.contentId, claim())).rejects.toThrow("throttled");
    });
  });

  test("key helper", () => {
    expect(contentSlugKey(TENANT, "my-post")).toEqual({ pk: PK, sk: "SLUG#my-post" });
    expect(contentKey(TENANT, "C1")).toEqual({ pk: PK, sk: "CONTENT#C1" });
  });
});
