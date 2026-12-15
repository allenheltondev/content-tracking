import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";
process.env.ENVIRONMENT = "staging";

const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
const {
  buildContentItem,
  buildPublishVariantItem,
  buildStatsItem,
  createContent,
  getContent,
  findContent,
  findContentBySlug,
  listContentByTenant,
  updateContent,
  claimCampaignDraft,
  deleteContent,
  attachCampaign,
  detachCampaign,
  contentKey,
  publishVariantKey,
  statsKey,
  contentVectorStateKey,
  getContentVectorState,
  putContentVectorState,
  putPublishVariant,
  listPublishVariants,
  putStatsSnapshot,
  listContentStats,
  setPlatformLink,
} = await import("../domain/content.mjs");

const input = (mockSend, i = 0) => mockSend.mock.calls[i][0].input;

const TENANT = "tenant-sub-123";

describe("domain/content", () => {
  let mockSend;

  beforeEach(() => {
    mockSend = jest.fn();
    DynamoDBDocumentClient.prototype.send = mockSend;
    jest.clearAllMocks();
  });

  describe("key helpers", () => {
    test("scope every key under the tenant partition", () => {
      const pk = `TENANT#${TENANT}`;
      expect(contentKey(TENANT, "C1")).toEqual({ pk, sk: "CONTENT#C1" });
      expect(publishVariantKey(TENANT, "C1", "x")).toEqual({ pk, sk: "CONTENT#C1#PUBLISH#x" });
      expect(statsKey(TENANT, "C1", "x", "2026-06-22")).toEqual({ pk, sk: "CONTENT#C1#STATS#x#2026-06-22" });
      expect(contentVectorStateKey(TENANT, "C1")).toEqual({ pk, sk: "CONTENT#C1#VECTORINDEX" });
    });
  });

  describe("item builders", () => {
    // The builders are the single definition of each storage shape — the
    // domain writers and scripts/import-blog-export.mjs both consume them.
    // These parity checks pin each writer's output to its builder's output
    // (given the writer's own id/timestamp), so the shapes can never drift.
    test("buildContentItem produces exactly what createContent writes", async () => {
      mockSend.mockResolvedValue({});
      const fields = {
        title: "Hello",
        type: "blog",
        source: "owned",
        slug: "hello",
        status: "published",
        canonicalUrl: "https://readysetcloud.io/blog/hello",
        contentMarkdown: "# hi",
        links: { dev: "https://dev.to/p" },
        ids: { dev: "123" },
      };
      const written = await createContent(TENANT, fields);
      expect(buildContentItem(TENANT, written.contentId, fields, written.createdAt)).toEqual(written);
      expect(written.links).toEqual({ url: "https://readysetcloud.io/blog/hello", dev: "https://dev.to/p" });
    });

    test("buildContentItem honors a caller-supplied id and timestamp (importer backfill)", () => {
      const item = buildContentItem(
        TENANT,
        "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        { title: "Hi", type: "blog", canonicalUrl: "https://x/y" },
        "2022-12-28T00:00:00.000Z",
      );
      expect(item).toEqual({
        pk: `TENANT#${TENANT}`,
        sk: "CONTENT#01ARZ3NDEKTSV4RRFFQ69G5FAV",
        entity: "Content",
        tenantId: TENANT,
        contentId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        title: "Hi",
        type: "blog",
        canonicalUrl: "https://x/y",
        links: { url: "https://x/y" },
        ids: {},
        gsi1pk: `TENANT#${TENANT}#CONTENT`,
        gsi1sk: "2022-12-28T00:00:00.000Z#01ARZ3NDEKTSV4RRFFQ69G5FAV",
        createdAt: "2022-12-28T00:00:00.000Z",
        updatedAt: "2022-12-28T00:00:00.000Z",
      });
    });

    test("buildPublishVariantItem produces exactly what putPublishVariant writes", async () => {
      mockSend.mockResolvedValue({});
      const fields = { url: "https://dev.to/p", status: "succeeded", id: "123" };
      const written = await putPublishVariant(TENANT, "C1", "dev", fields);
      expect(buildPublishVariantItem(TENANT, "C1", "dev", fields, written.updatedAt)).toEqual(written);
    });

    test("buildStatsItem produces exactly what putStatsSnapshot writes", async () => {
      mockSend.mockResolvedValue({});
      const fields = { metrics: { views: 5 } };
      const written = await putStatsSnapshot(TENANT, "C1", "dev", "2026-06-22", fields);
      expect(buildStatsItem(TENANT, "C1", "dev", "2026-06-22", fields, written.capturedAt)).toEqual(written);
    });
  });

  describe("createContent", () => {
    test("writes a tenant-scoped Content root with GSI1 keys and seeded links.url", async () => {
      mockSend.mockResolvedValue({});
      const item = await createContent(TENANT, {
        title: "Hello",
        type: "blog",
        source: "owned",
        slug: "hello",
        status: "draft",
        canonicalUrl: "https://readysetcloud.io/blog/hello",
        contentMarkdown: "# hi",
      });

      expect(item.contentId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(item.pk).toBe(`TENANT#${TENANT}`);
      expect(item.sk).toBe(`CONTENT#${item.contentId}`);
      expect(item.entity).toBe("Content");
      expect(item.tenantId).toBe(TENANT);
      expect(item.type).toBe("blog");
      expect(item.source).toBe("owned");
      expect(item.gsi1pk).toBe(`TENANT#${TENANT}#CONTENT`);
      expect(item.gsi1sk).toBe(`${item.createdAt}#${item.contentId}`);
      expect(item.links).toEqual({ url: "https://readysetcloud.io/blog/hello" });
      expect(item.ids).toEqual({});

      expect(input(mockSend).ConditionExpression).toBe("attribute_not_exists(sk)");
    });

    test("structural fields win over client-supplied overrides", async () => {
      mockSend.mockResolvedValue({});
      const item = await createContent(TENANT, {
        title: "x",
        type: "social",
        canonicalUrl: "https://x/y",
        tenantId: "evil-tenant",
        entity: "NotContent",
        pk: "HACK",
      });
      expect(item.tenantId).toBe(TENANT);
      expect(item.entity).toBe("Content");
      expect(item.pk).toBe(`TENANT#${TENANT}`);
    });

    test("attaches a campaign transactionally when campaignId is supplied", async () => {
      // findCampaign (available), then the TransactWrite.
      mockSend.mockResolvedValueOnce({ Item: { campaignId: "CMP1", name: "x" } });
      mockSend.mockResolvedValueOnce({});

      const item = await createContent(TENANT, {
        title: "Sponsored", type: "blog", slug: "sponsored",
        canonicalUrl: "https://x/y", contentMarkdown: "# hi", campaignId: "CMP1",
      });

      expect(item.campaignId).toBe("CMP1");
      const tx = input(mockSend, 1).TransactItems;
      expect(tx).toHaveLength(2);
      // The content root Put and the campaign back-pointer Update.
      expect(tx[0].Put.Item.sk).toBe(`CONTENT#${item.contentId}`);
      expect(tx[0].Put.Item.campaignId).toBe("CMP1");
      expect(tx[1].Update.Key).toEqual({ pk: "CAMPAIGN#CMP1", sk: "METADATA" });
      expect(tx[1].Update.ExpressionAttributeValues[":contentId"]).toBe(item.contentId);
      expect(tx[1].Update.ConditionExpression).toMatch(/attribute_not_exists\(#contentId\)/);
    });

    test("409s when the campaign is already attached to other content", async () => {
      mockSend.mockResolvedValueOnce({ Item: { campaignId: "CMP1", contentId: "OTHER" } });
      await expect(createContent(TENANT, {
        title: "x", type: "blog", slug: "x", canonicalUrl: "https://x/y",
        contentMarkdown: "b", campaignId: "CMP1",
      })).rejects.toThrow(/already attached to another content piece/);
    });

    test("404s when the campaign to attach does not exist", async () => {
      mockSend.mockResolvedValueOnce({}); // findCampaign miss
      await expect(createContent(TENANT, {
        title: "x", type: "blog", slug: "x", canonicalUrl: "https://x/y",
        contentMarkdown: "b", campaignId: "MISSING",
      })).rejects.toThrow(/Campaign MISSING not found/);
    });

    test("404s a campaign owned by another tenant (no existence leak)", async () => {
      mockSend.mockResolvedValueOnce({ Item: { campaignId: "CMP1", tenantId: "other-tenant" } }); // findCampaign
      await expect(createContent(TENANT, {
        title: "x", type: "blog", slug: "x", canonicalUrl: "https://x/y",
        contentMarkdown: "b", campaignId: "CMP1",
      })).rejects.toThrow(/Campaign CMP1 not found/);
    });
  });

  describe("attachCampaign / detachCampaign", () => {
    test("attach writes both sides atomically and returns the updated content", async () => {
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1" } }); // getContent (exists)
      mockSend.mockResolvedValueOnce({ Item: { campaignId: "CMP1" } }); // findCampaign (available)
      mockSend.mockResolvedValueOnce({}); // TransactWrite
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1", campaignId: "CMP1" } }); // getContent (read-back)

      const updated = await attachCampaign(TENANT, "C1", "CMP1");
      expect(updated.campaignId).toBe("CMP1");

      const tx = input(mockSend, 2).TransactItems;
      expect(tx[0].Update.Key).toEqual(contentKey(TENANT, "C1"));
      expect(tx[0].Update.ExpressionAttributeValues[":campaignId"]).toBe("CMP1");
      expect(tx[1].Update.Key).toEqual({ pk: "CAMPAIGN#CMP1", sk: "METADATA" });
    });

    test("detach clears the content side, then the campaign back-pointer", async () => {
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1", campaignId: "CMP1" } }); // getContent
      mockSend.mockResolvedValueOnce({}); // content REMOVE campaignId
      mockSend.mockResolvedValueOnce({}); // campaign REMOVE contentId
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1" } }); // read-back

      const updated = await detachCampaign(TENANT, "C1");
      expect(updated.campaignId).toBeUndefined();

      // Content side cleared first (guarded only on existence).
      expect(input(mockSend, 1).Key).toEqual(contentKey(TENANT, "C1"));
      expect(input(mockSend, 1).UpdateExpression).toMatch(/REMOVE #campaignId/);
      // Campaign back-pointer cleared, guarded to the linked content. Only
      // contentId is removed — tenantId is the ownership stamp and must survive
      // a detach so the campaign never demotes to an owner-less "legacy" row.
      expect(input(mockSend, 2).Key).toEqual({ pk: "CAMPAIGN#CMP1", sk: "METADATA" });
      expect(input(mockSend, 2).UpdateExpression).toMatch(/REMOVE #contentId/);
      expect(input(mockSend, 2).UpdateExpression).not.toMatch(/#tenantId/);
      expect(input(mockSend, 2).ExpressionAttributeNames).not.toHaveProperty("#tenantId");
      expect(input(mockSend, 2).ConditionExpression).toBe("#contentId = :contentId");
    });

    test("detach still succeeds for a legacy link whose campaign has no back-pointer", async () => {
      // Content created before the back-pointer existed: the campaign row's
      // guarded clear fails its condition, but detach must still clear the
      // content side and resolve rather than surfacing a transaction error.
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1", campaignId: "CMP1" } }); // getContent
      mockSend.mockResolvedValueOnce({}); // content REMOVE campaignId
      mockSend.mockRejectedValueOnce({ name: "ConditionalCheckFailedException" }); // campaign clear no-op
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1" } }); // read-back

      const updated = await detachCampaign(TENANT, "C1");
      expect(updated.campaignId).toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(4);
    });

    test("detach is a no-op for an unsponsored piece", async () => {
      mockSend.mockResolvedValueOnce({ Item: { contentId: "C1" } }); // getContent, no campaignId
      await detachCampaign(TENANT, "C1");
      // Only the single getContent read — nothing to clear.
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe("getContent / findContent", () => {
    test("getContent returns the item", async () => {
      mockSend.mockResolvedValue({ Item: { contentId: "C1", title: "Hi" } });
      expect(await getContent(TENANT, "C1")).toEqual({ contentId: "C1", title: "Hi" });
      expect(input(mockSend).Key).toEqual(contentKey(TENANT, "C1"));
    });

    test("getContent throws NotFoundError when missing", async () => {
      mockSend.mockResolvedValue({});
      await expect(getContent(TENANT, "C1")).rejects.toThrow(/Content C1 not found/);
    });

    test("findContent returns null when missing (does not throw)", async () => {
      mockSend.mockResolvedValue({});
      expect(await findContent(TENANT, "C1")).toBeNull();
    });
  });

  describe("listContentByTenant", () => {
    test("queries the per-tenant content GSI partition newest-first", async () => {
      mockSend.mockResolvedValue({ Items: [{ contentId: "C2" }], LastEvaluatedKey: { pk: "x" } });
      const result = await listContentByTenant(TENANT, { limit: 10 });

      const i = input(mockSend);
      expect(i.IndexName).toBe("GSI1");
      expect(i.ExpressionAttributeValues[":pk"]).toBe(`TENANT#${TENANT}#CONTENT`);
      expect(i.ScanIndexForward).toBe(false);
      expect(i.Limit).toBe(10);
      expect(i.FilterExpression).toBeUndefined();
      expect(result.items).toEqual([{ contentId: "C2" }]);
      expect(result.lastEvaluatedKey).toEqual({ pk: "x" });
    });

    test("adds a FilterExpression for type/source/status filters", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await listContentByTenant(TENANT, { type: "blog", source: "owned", status: "published" });

      const i = input(mockSend);
      expect(i.FilterExpression).toBe("#type = :type AND #source = :source AND #status = :status");
      expect(i.ExpressionAttributeNames).toEqual({ "#type": "type", "#source": "source", "#status": "status" });
      expect(i.ExpressionAttributeValues[":type"]).toBe("blog");
      expect(i.ExpressionAttributeValues[":source"]).toBe("owned");
      expect(i.ExpressionAttributeValues[":status"]).toBe("published");
    });

    test("filters by slug", async () => {
      mockSend.mockResolvedValue({ Items: [] });
      await listContentByTenant(TENANT, { slug: "my-post" });
      const i = input(mockSend);
      expect(i.FilterExpression).toBe("#slug = :slug");
      expect(i.ExpressionAttributeValues[":slug"]).toBe("my-post");
    });
  });

  describe("findContentBySlug", () => {
    test("returns the first content matching the slug", async () => {
      mockSend.mockResolvedValue({ Items: [{ contentId: "C1", slug: "my-post" }] });
      const item = await findContentBySlug(TENANT, "my-post");
      expect(item).toEqual({ contentId: "C1", slug: "my-post" });
      expect(input(mockSend).ExpressionAttributeValues[":slug"]).toBe("my-post");
    });

    test("returns null and walks all pages when nothing matches", async () => {
      mockSend
        .mockResolvedValueOnce({ Items: [], LastEvaluatedKey: { pk: "p" } })
        .mockResolvedValueOnce({ Items: [] });
      const item = await findContentBySlug(TENANT, "missing");
      expect(item).toBeNull();
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
  });

  describe("updateContent", () => {
    test("sets provided fields, skips protected ones, bumps updatedAt", async () => {
      mockSend.mockResolvedValue({ Attributes: { contentId: "C1", title: "New" } });
      await updateContent(TENANT, "C1", { title: "New", links: { hacked: true }, tenantId: "evil", ids: {} });

      const i = input(mockSend);
      expect(i.Key).toEqual(contentKey(TENANT, "C1"));
      expect(i.ExpressionAttributeNames["#title"]).toBe("title");
      expect(i.ExpressionAttributeNames["#tenantId"]).toBeUndefined();
      expect(i.ExpressionAttributeValues[":links"]).toBeUndefined();
      expect(i.UpdateExpression).toMatch(/#updatedAt = :updatedAt/);
      expect(i.ConditionExpression).toBe("attribute_exists(sk)");
    });

    test("mirrors canonicalUrl into links.url", async () => {
      mockSend.mockResolvedValue({ Attributes: {} });
      await updateContent(TENANT, "C1", { canonicalUrl: "https://x/z" });

      const i = input(mockSend);
      expect(i.ExpressionAttributeNames["#links"]).toBe("links");
      expect(i.ExpressionAttributeNames["#url"]).toBe("url");
      expect(i.UpdateExpression).toMatch(/#links\.#url = :canonicalUrl/);
      expect(i.ExpressionAttributeValues[":canonicalUrl"]).toBe("https://x/z");
    });

    test("throws NotFoundError when the content does not exist", async () => {
      const err = new Error("conditional");
      err.name = "ConditionalCheckFailedException";
      mockSend.mockRejectedValue(err);
      await expect(updateContent(TENANT, "C1", { title: "x" })).rejects.toThrow(/Content C1 not found/);
    });
  });

  describe("claimCampaignDraft", () => {
    const CLAIM = {
      campaignId: "K1",
      placeholderSlug: "campaign-draft-k1",
      slug: "building-with-acme",
      title: "Building with Acme",
      contentMarkdown: "The post.",
    };

    test("writes the post onto the row only while it is the untouched placeholder", async () => {
      mockSend.mockResolvedValue({ Attributes: { contentId: "C1", slug: "building-with-acme" } });
      const claimed = await claimCampaignDraft(TENANT, "C1", CLAIM);

      const i = input(mockSend);
      expect(i.Key).toEqual(contentKey(TENANT, "C1"));
      expect(i.UpdateExpression).toBe("SET #slug = :slug, #title = :title, #body = :body, #updatedAt = :now");
      expect(i.ConditionExpression).toBe(
        "attribute_exists(sk) AND #campaignId = :campaignId AND #slug = :placeholder"
        + " AND #status = :draft AND #type = :blog"
        + " AND (attribute_not_exists(#body) OR #body = :empty)",
      );
      expect(i.ExpressionAttributeNames).toMatchObject({ "#body": "contentMarkdown", "#campaignId": "campaignId" });
      expect(i.ExpressionAttributeValues).toMatchObject({
        ":slug": "building-with-acme", ":title": "Building with Acme", ":body": "The post.",
        ":campaignId": "K1", ":placeholder": "campaign-draft-k1", ":draft": "draft", ":blog": "blog", ":empty": "",
      });
      expect(claimed).toEqual({ contentId: "C1", slug: "building-with-acme" });
    });

    // Stands in for DynamoDB's conditional write: applies the same checks the
    // ConditionExpression names against one stored row.
    function conditionalStore(row) {
      return async ({ input: i }) => {
        // The consistent read that follows a failed condition.
        if (!i.UpdateExpression) return { Item: row ? { ...row } : undefined };
        const v = i.ExpressionAttributeValues;
        const holds = row
          && row.campaignId === v[":campaignId"]
          && row.slug === v[":placeholder"]
          && row.status === "draft"
          && row.type === "blog"
          && (row.contentMarkdown === undefined || row.contentMarkdown === "");
        if (!holds) {
          const err = new Error("conditional");
          err.name = "ConditionalCheckFailedException";
          throw err;
        }
        Object.assign(row, { slug: v[":slug"], title: v[":title"], contentMarkdown: v[":body"] });
        return { Attributes: { ...row } };
      };
    }
    const placeholder = (over = {}) => ({
      contentId: "C1", campaignId: "K1", slug: "campaign-draft-k1", status: "draft", type: "blog", title: "Acme launch", ...over,
    });

    test("of two posts claiming the same placeholder, one wins and the other gets a conflict and writes nothing", async () => {
      const row = placeholder();
      mockSend.mockImplementation(conditionalStore(row));

      const results = await Promise.allSettled([
        claimCampaignDraft(TENANT, "C1", CLAIM),
        claimCampaignDraft(TENANT, "C1", { ...CLAIM, slug: "other-post", title: "Other post", contentMarkdown: "Other." }),
      ]);

      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect(results[1].reason).toMatchObject({ statusCode: 409 });
      expect(row).toMatchObject({ slug: "building-with-acme", title: "Building with Acme", contentMarkdown: "The post." });
    });

    test.each([
      ["was written into by hand", placeholder({ contentMarkdown: "Started writing." })],
      ["was unlinked from the campaign", placeholder({ campaignId: undefined })],
      ["was relinked to another campaign", placeholder({ campaignId: "K2" })],
      ["is a video's slot", placeholder({ type: "video" })],
      ["was deleted", null],
    ])("refuses with a conflict when the draft %s", async (_why, row) => {
      mockSend.mockImplementation(conditionalStore(row));
      await expect(claimCampaignDraft(TENANT, "C1", CLAIM)).rejects.toMatchObject({ statusCode: 409 });
    });

    // A parallel run or a retry of the same post. The by-slug index may not
    // show the first claim yet, so the claim itself has to answer.
    test("a second claim by the same post gets the claimed record from a consistent read, and writes nothing", async () => {
      const row = placeholder();
      mockSend.mockImplementation(conditionalStore(row));
      await claimCampaignDraft(TENANT, "C1", CLAIM);
      const body = row.contentMarkdown;

      const again = await claimCampaignDraft(TENANT, "C1", { ...CLAIM, contentMarkdown: "A later edit." });

      expect(again).toMatchObject({ contentId: "C1", slug: "building-with-acme" });
      expect(row.contentMarkdown).toBe(body);
      const read = mockSend.mock.calls.at(-1)[0].input;
      expect(read.ConsistentRead).toBe(true);
      expect(read.Key).toEqual(contentKey(TENANT, "C1"));
    });

    test("rethrows anything that is not a failed condition", async () => {
      mockSend.mockRejectedValue(new Error("throttled"));
      await expect(claimCampaignDraft(TENANT, "C1", CLAIM)).rejects.toThrow("throttled");
    });
  });

  describe("deleteContent", () => {
    test("cascades the root and all child rows", async () => {
      mockSend
        .mockResolvedValueOnce({
          Items: [
            { pk: `TENANT#${TENANT}`, sk: "CONTENT#C1" },
            { pk: `TENANT#${TENANT}`, sk: "CONTENT#C1#PUBLISH#x" },
            { pk: `TENANT#${TENANT}`, sk: "CONTENT#C1#STATS#x#2026-06-22" },
            { pk: `TENANT#${TENANT}`, sk: "CONTENT#C1#VECTORINDEX" },
          ],
        })
        .mockResolvedValue({});

      const result = await deleteContent(TENANT, "C1");

      expect(result).toEqual({ deleted: 4 });
      const requests = input(mockSend, 1).RequestItems["test-booked"];
      expect(requests).toHaveLength(4);
      expect(requests[0].DeleteRequest.Key).toEqual({ pk: `TENANT#${TENANT}`, sk: "CONTENT#C1" });
    });

    test("throws NotFoundError when the content root is absent", async () => {
      mockSend.mockResolvedValueOnce({ Items: [] });
      await expect(deleteContent(TENANT, "C1")).rejects.toThrow(/Content C1 not found/);
    });

    test("batches deletes in chunks of 25", async () => {
      const items = Array.from({ length: 30 }, (_v, i) => ({
        pk: `TENANT#${TENANT}`,
        sk: i === 0 ? "CONTENT#C1" : `CONTENT#C1#STATS#x#2026-06-${String(i).padStart(2, "0")}`,
      }));
      mockSend.mockResolvedValueOnce({ Items: items }).mockResolvedValue({});

      const result = await deleteContent(TENANT, "C1");

      expect(result).toEqual({ deleted: 30 });
      // 1 query + 2 batch writes (25 + 5)
      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(input(mockSend, 1).RequestItems["test-booked"]).toHaveLength(25);
      expect(input(mockSend, 2).RequestItems["test-booked"]).toHaveLength(5);
    });
  });

  describe("vector state", () => {
    test("getContentVectorState returns null when absent", async () => {
      mockSend.mockResolvedValue({});
      expect(await getContentVectorState(TENANT, "C1")).toBeNull();
      expect(input(mockSend).Key).toEqual(contentVectorStateKey(TENANT, "C1"));
    });

    test("putContentVectorState writes the ContentVectorIndex row", async () => {
      mockSend.mockResolvedValue({});
      await putContentVectorState(TENANT, "C1", { contentHash: "h1", chunkCount: 3 });

      const item = input(mockSend).Item;
      expect(item).toMatchObject({
        sk: "CONTENT#C1#VECTORINDEX",
        entity: "ContentVectorIndex",
        tenantId: TENANT,
        contentId: "C1",
        contentHash: "h1",
        chunkCount: 3,
      });
      expect(item.embeddedAt).toBeDefined();
    });
  });

  describe("child writers", () => {
    test("putPublishVariant writes a ContentPublish row", async () => {
      mockSend.mockResolvedValue({});
      const item = await putPublishVariant(TENANT, "C1", "x", { url: "https://x/p" });
      expect(item).toMatchObject({
        sk: "CONTENT#C1#PUBLISH#x",
        entity: "ContentPublish",
        platform: "x",
        url: "https://x/p",
      });
      expect(input(mockSend).Item.sk).toBe("CONTENT#C1#PUBLISH#x");
    });

    test("listPublishVariants queries the PUBLISH prefix", async () => {
      mockSend.mockResolvedValue({ Items: [{ platform: "x" }] });
      const variants = await listPublishVariants(TENANT, "C1");
      expect(variants).toEqual([{ platform: "x" }]);
      expect(input(mockSend).ExpressionAttributeValues[":prefix"]).toBe("CONTENT#C1#PUBLISH#");
    });

    test("putStatsSnapshot writes a ContentStats row", async () => {
      mockSend.mockResolvedValue({});
      const item = await putStatsSnapshot(TENANT, "C1", "x", "2026-06-22", { views: 5 });
      expect(item).toMatchObject({
        sk: "CONTENT#C1#STATS#x#2026-06-22",
        entity: "ContentStats",
        platform: "x",
        date: "2026-06-22",
        views: 5,
      });
    });

    test("listContentStats queries the STATS prefix and sorts by platform+date", async () => {
      mockSend.mockResolvedValue({
        Items: [
          { platform: "medium", date: "2026-06-02", metrics: { reads: 3 } },
          { platform: "devto", date: "2026-06-02", metrics: { views: 9 } },
          { platform: "devto", date: "2026-06-01", metrics: { views: 5 } },
        ],
      });
      const stats = await listContentStats(TENANT, "C1");
      expect(input(mockSend).ExpressionAttributeValues[":prefix"]).toBe("CONTENT#C1#STATS#");
      expect(stats.map((s) => `${s.platform}#${s.date}`)).toEqual([
        "devto#2026-06-01", "devto#2026-06-02", "medium#2026-06-02",
      ]);
    });
  });
});

describe("domain/content setPlatformLink", () => {
  let mockSend;

  beforeEach(() => {
    mockSend = jest.fn();
    DynamoDBDocumentClient.prototype.send = mockSend;
  });

  test("sets links.<platform> on the root, requiring the root to exist", async () => {
    mockSend.mockResolvedValueOnce({});

    await setPlatformLink(TENANT, "C1", "dev", "https://dev.to/me/hi");

    const req = input(mockSend);
    expect(req.Key).toEqual(contentKey(TENANT, "C1"));
    expect(req.UpdateExpression).toBe("SET #links.#p = :url");
    expect(req.ExpressionAttributeNames).toEqual({ "#links": "links", "#p": "dev" });
    expect(req.ExpressionAttributeValues).toEqual({ ":url": "https://dev.to/me/hi" });
    // An UpdateCommand without this would conjure a stub content row.
    expect(req.ConditionExpression).toBe("attribute_exists(pk)");
  });

  test("reports a missing piece as NotFound rather than creating one", async () => {
    mockSend.mockRejectedValueOnce({ name: "ConditionalCheckFailedException" });
    await expect(setPlatformLink(TENANT, "C1", "dev", "https://x")).rejects.toThrow(/not found/i);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  // A legacy row may lack the map entirely; DynamoDB rejects a SET on a child
  // of a missing map with a ValidationException.
  test("creates the map when a legacy row has none", async () => {
    mockSend
      .mockRejectedValueOnce({ name: "ValidationException", message: "The document path provided in the update expression is invalid for update" })
      .mockResolvedValueOnce({});

    await setPlatformLink(TENANT, "C1", "medium", "https://medium.com/@me/hi");

    const req = input(mockSend, 1);
    expect(req.UpdateExpression).toBe("SET #links = :links");
    expect(req.ExpressionAttributeValues).toEqual({ ":links": { medium: "https://medium.com/@me/hi" } });
    // Must not clobber a map that appeared between the two writes.
    expect(req.ConditionExpression).toBe("attribute_exists(pk) AND attribute_not_exists(#links)");
  });

  test("retries the nested set if the map appeared between attempts", async () => {
    mockSend
      .mockRejectedValueOnce({ name: "ValidationException" })
      .mockRejectedValueOnce({ name: "ConditionalCheckFailedException" })
      .mockResolvedValueOnce({});

    await setPlatformLink(TENANT, "C1", "dev", "https://dev.to/me/hi");

    expect(mockSend).toHaveBeenCalledTimes(3);
    expect(input(mockSend, 2).UpdateExpression).toBe("SET #links.#p = :url");
  });

  test("surfaces any other DynamoDB error", async () => {
    mockSend.mockRejectedValueOnce({ name: "ProvisionedThroughputExceededException" });
    await expect(setPlatformLink(TENANT, "C1", "dev", "https://x")).rejects.toMatchObject({ name: "ProvisionedThroughputExceededException" });
  });
});
