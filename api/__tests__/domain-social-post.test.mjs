import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";
process.env.ENVIRONMENT = "staging";

const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");

// Mock the campaign and link domains so social-post tests don't reach into
// campaign reads / the GSI. We only need findCampaign + status-bucketed
// campaign listings + a campaign-link listing.
jest.unstable_mockModule("../domain/campaign.mjs", () => ({
  findCampaign: jest.fn(),
  listActiveCampaigns: jest.fn(),
  listCampaignsByStatus: jest.fn(),
}));
jest.unstable_mockModule("../domain/link.mjs", () => ({
  listCampaignLinks: jest.fn(),
}));

const campaignDomain = await import("../domain/campaign.mjs");
const linkDomain = await import("../domain/link.mjs");
const {
  updateSocialPost,
  createSocialPost,
  listSocialPosts,
  findSocialPost,
  updateSocialPostAnalytics,
  deleteSocialPost,
  listActiveCampaignSocialPosts,
  listMonitoringWorkingSet,
  listSocialPostSnapshots,
} = await import("../domain/social-post.mjs");

describe("domain/social-post", () => {
  let mockSend;

  beforeEach(() => {
    mockSend = jest.fn();
    DynamoDBDocumentClient.prototype.send = mockSend;
    jest.clearAllMocks();
    campaignDomain.findCampaign.mockReset();
    campaignDomain.listActiveCampaigns.mockReset();
    campaignDomain.listCampaignsByStatus.mockReset();
    linkDomain.listCampaignLinks.mockReset();
  });

  describe("createSocialPost", () => {
    test("404 when campaign doesn't exist", async () => {
      campaignDomain.findCampaign.mockResolvedValueOnce(null);
      await expect(
        createSocialPost("C1", { platform: "twitter", url: "https://x.com/a/status/1" }),
      ).rejects.toThrow(/Campaign C1 not found/);
    });

    test("writes the social post item under the campaign partition", async () => {
      campaignDomain.findCampaign.mockResolvedValueOnce({ campaignId: "C1" });
      mockSend.mockResolvedValueOnce({}); // PutItem

      const item = await createSocialPost("C1", {
        platform: "twitter",
        url: "https://x.com/a/status/1",
        notes: "hero",
      });

      expect(item.postId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(item.pk).toBe("CAMPAIGN#C1");
      expect(item.sk).toBe(`SOCIALPOST#${item.postId}`);
      expect(item.platform).toBe("twitter");
      expect(item.notes).toBe("hero");
      const input = mockSend.mock.calls[0][0].input;
      expect(input.ConditionExpression).toBe("attribute_not_exists(sk)");
    });
  });

  describe("listSocialPosts", () => {
    test("queries the campaign partition with the SOCIALPOST prefix, filtering out snapshots", async () => {
      mockSend.mockResolvedValueOnce({ Items: [{ postId: "P1", url: "https://x.com/a/status/1" }, { postId: "P2", text: "a draft" }] });
      const items = await listSocialPosts("C1");
      // A post with no url is a draft: it has no engagement to measure.
      expect(items.map((p) => p.postId)).toEqual(["P1"]);
      const input = mockSend.mock.calls[0][0].input;
      expect(input.ExpressionAttributeValues[":pk"]).toBe("CAMPAIGN#C1");
      expect(input.ExpressionAttributeValues[":prefix"]).toBe("SOCIALPOST#");
      // Snapshot rows share the SOCIALPOST# sk prefix; filter on entity so
      // they never come back as posts.
      expect(input.FilterExpression).toBe("#entity = :entity");
      expect(input.ExpressionAttributeNames["#entity"]).toBe("entity");
      expect(input.ExpressionAttributeValues[":entity"]).toBe("SocialPost");
    });

    test("returns drafts too when asked, with a consistent read on request", async () => {
      mockSend.mockResolvedValueOnce({ Items: [{ postId: "P1", url: "https://x.com/a/status/1" }, { postId: "P2", text: "a draft" }] });
      const items = await listSocialPosts("C1", { drafts: true, consistent: true });
      expect(items.map((p) => p.postId)).toEqual(["P1", "P2"]);
      expect(mockSend.mock.calls[0][0].input.ConsistentRead).toBe(true);
    });
  });

  describe("createSocialPost drafts and updateSocialPost", () => {
    test("a draft is stored with its wording and no url", async () => {
      campaignDomain.findCampaign.mockResolvedValueOnce({ campaignId: "C1" });
      mockSend.mockResolvedValueOnce({});
      const item = await createSocialPost("C1", { text: "Launch day.", title: "Thread" });
      expect(item).toMatchObject({ entity: "SocialPost", campaignId: "C1", text: "Launch day.", title: "Thread" });
      expect(item).not.toHaveProperty("url");
      expect(item).not.toHaveProperty("platform");
    });

    test("sets the given fields, removes the null ones, and requires the post to exist", async () => {
      mockSend.mockResolvedValueOnce({ Attributes: { postId: "P1", url: "https://x.com/a/status/1" } });
      const out = await updateSocialPost("C1", "P1", { url: "https://x.com/a/status/1", platform: "twitter", title: null });
      expect(out.url).toBe("https://x.com/a/status/1");
      const input = mockSend.mock.calls[0][0].input;
      expect(input.Key).toEqual({ pk: "CAMPAIGN#C1", sk: "SOCIALPOST#P1" });
      expect(input.UpdateExpression).toBe("SET #url = :url, #platform = :platform, #updatedAt = :updatedAt REMOVE #title");
      expect(input.ExpressionAttributeValues).toMatchObject({ ":url": "https://x.com/a/status/1", ":platform": "twitter" });
      expect(input.ExpressionAttributeValues).not.toHaveProperty(":title");
      // A draft going live, or the same values sent again. Nothing else.
      expect(input.ConditionExpression).toBe(
        "attribute_exists(sk) AND (attribute_not_exists(#url) OR #url = :url) AND (attribute_not_exists(#url) OR #platform = :platform)",
      );
    });

    // Its analytics and snapshots belong to the post it was measured as.
    test("a measured live post cannot be pointed at a different url or platform", async () => {
      const live = {
        postId: "P1", platform: "twitter", url: "https://x.com/a/status/1",
        analytics: { likes: 40 }, lastFetched: "2026-01-02T00:00:00.000Z",
      };
      const refused = Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" });

      mockSend.mockRejectedValueOnce(refused).mockResolvedValueOnce({ Item: live });
      await expect(updateSocialPost("C1", "P1", { url: "https://x.com/a/status/2", platform: "twitter" }))
        .rejects.toMatchObject({ statusCode: 409 });

      mockSend.mockRejectedValueOnce(refused).mockResolvedValueOnce({ Item: live });
      await expect(updateSocialPost("C1", "P1", { platform: "linkedin" })).rejects.toMatchObject({ statusCode: 409 });
      expect(mockSend.mock.calls[2][0].input.ConditionExpression).toBe(
        "attribute_exists(sk) AND (attribute_not_exists(#url) OR #platform = :platform)",
      );
    });

    test("a live post's wording and notes can still change", async () => {
      mockSend.mockResolvedValueOnce({ Attributes: { postId: "P1" } });
      await updateSocialPost("C1", "P1", { text: "new wording", notes: null });
      expect(mockSend.mock.calls[0][0].input.ConditionExpression).toBe("attribute_exists(sk)");
    });

    test("a url that names no platform is accepted only for a post that already has one", async () => {
      mockSend.mockResolvedValueOnce({ Item: { postId: "P1", platform: "linkedin" } }).mockResolvedValueOnce({ Attributes: { postId: "P1" } });
      await updateSocialPost("C1", "P1", { url: "https://example.com/p", needsPlatform: true });
      expect(mockSend.mock.calls[1][0].input.ExpressionAttributeNames).not.toHaveProperty("#needsPlatform");

      mockSend.mockResolvedValueOnce({ Item: { postId: "P1" } });
      await expect(updateSocialPost("C1", "P1", { url: "https://example.com/p", needsPlatform: true })).rejects.toMatchObject({ statusCode: 400 });
      mockSend.mockResolvedValueOnce({});
      await expect(updateSocialPost("C1", "P1", { url: "https://example.com/p", needsPlatform: true })).rejects.toMatchObject({ statusCode: 404 });
    });

    test("a missing post is a NotFoundError", async () => {
      mockSend.mockRejectedValueOnce(Object.assign(new Error("x"), { name: "ConditionalCheckFailedException" }));
      await expect(updateSocialPost("C1", "P1", { text: "x" })).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe("findSocialPost", () => {
    test("returns null when missing", async () => {
      mockSend.mockResolvedValueOnce({});
      expect(await findSocialPost("C1", "P1")).toBeNull();
    });
  });

  describe("updateSocialPostAnalytics", () => {
    test("sets analytics + lastFetched and returns the new item", async () => {
      mockSend
        .mockResolvedValueOnce({ Attributes: { postId: "P1", lastFetched: "x" } })
        .mockResolvedValueOnce({}); // snapshot Put
      const out = await updateSocialPostAnalytics("C1", "P1", {
        metrics: { likes: 5 },
        capturedAt: "2026-05-27T00:00:00.000Z",
      });
      expect(out.postId).toBe("P1");
      const input = mockSend.mock.calls[0][0].input;
      expect(input.UpdateExpression).toMatch(/#analytics = :analytics/);
      expect(input.UpdateExpression).toMatch(/#lastFetched = :lastFetched/);
      expect(input.UpdateExpression).toMatch(/#capturedAt = :capturedAt/);
      expect(input.ExpressionAttributeValues[":analytics"]).toEqual({ likes: 5 });
      expect(input.ConditionExpression).toBe("attribute_exists(sk)");
    });

    test("omits capturedAt clause when not supplied", async () => {
      mockSend
        .mockResolvedValueOnce({ Attributes: { postId: "P1" } })
        .mockResolvedValueOnce({}); // snapshot Put
      await updateSocialPostAnalytics("C1", "P1", { metrics: { likes: 5 } });
      const input = mockSend.mock.calls[0][0].input;
      expect(input.UpdateExpression).not.toMatch(/capturedAt/);
    });

    test("writes a per-day snapshot keyed by the capturedAt date", async () => {
      mockSend
        .mockResolvedValueOnce({ Attributes: { postId: "P1" } })
        .mockResolvedValueOnce({});
      await updateSocialPostAnalytics("C1", "P1", {
        metrics: { likes: 5, comments: 2 },
        capturedAt: "2026-05-27T15:30:00.000Z",
      });
      const snapshotInput = mockSend.mock.calls[1][0].input;
      expect(snapshotInput.Item.pk).toBe("CAMPAIGN#C1");
      expect(snapshotInput.Item.sk).toBe("SOCIALPOST#P1#SNAPSHOT#2026-05-27");
      expect(snapshotInput.Item.entity).toBe("SocialPostSnapshot");
      expect(snapshotInput.Item.snapshotDate).toBe("2026-05-27");
      expect(snapshotInput.Item.metrics).toEqual({ likes: 5, comments: 2 });
      expect(snapshotInput.Item.capturedAt).toBe("2026-05-27T15:30:00.000Z");
    });

    test("404 on ConditionalCheckFailed", async () => {
      const err = new Error();
      err.name = "ConditionalCheckFailedException";
      mockSend.mockRejectedValueOnce(err);
      await expect(
        updateSocialPostAnalytics("C1", "P1", { metrics: { likes: 1 } }),
      ).rejects.toThrow(/SocialPost P1 not found/);
    });
  });

  describe("listSocialPostSnapshots", () => {
    test("queries the SNAPSHOT prefix for the post and sorts ascending", async () => {
      mockSend.mockResolvedValueOnce({
        Items: [
          { snapshotDate: "2026-05-28", metrics: { likes: 7 } },
          { snapshotDate: "2026-05-27", metrics: { likes: 5 } },
        ],
      });
      const out = await listSocialPostSnapshots("C1", "P1");
      expect(out.map((s) => s.snapshotDate)).toEqual(["2026-05-27", "2026-05-28"]);
      const input = mockSend.mock.calls[0][0].input;
      expect(input.ExpressionAttributeValues[":pk"]).toBe("CAMPAIGN#C1");
      expect(input.ExpressionAttributeValues[":prefix"]).toBe("SOCIALPOST#P1#SNAPSHOT#");
    });
  });

  describe("listMonitoringWorkingSet", () => {
    test("fans out posts + cross-post links for each monitoring campaign", async () => {
      campaignDomain.listCampaignsByStatus.mockResolvedValueOnce([
        { campaignId: "C1", name: "One" },
      ]);
      linkDomain.listCampaignLinks.mockResolvedValueOnce([
        { linkId: "L1", role: "cross_post", campaignId: "C1" },
        { linkId: "L2", role: "social_promo", campaignId: "C1" },
      ]);
      mockSend.mockResolvedValueOnce({ Items: [{ postId: "P1", campaignId: "C1", url: "https://x.com/a/status/1" }, { postId: "D1", campaignId: "C1", text: "draft" }] });

      const out = await listMonitoringWorkingSet("t1");
      expect(campaignDomain.listCampaignsByStatus).toHaveBeenCalledWith("monitoring", "t1");
      expect(out.socialPosts).toHaveLength(1);
      expect(out.socialPosts[0].post.postId).toBe("P1");
      expect(out.crossPostLinks).toHaveLength(1);
      expect(out.crossPostLinks[0].link.linkId).toBe("L1");
    });
  });

  describe("deleteSocialPost", () => {
    test("404 when missing", async () => {
      const err = new Error();
      err.name = "ConditionalCheckFailedException";
      mockSend.mockRejectedValueOnce(err);
      await expect(deleteSocialPost("C1", "P1")).rejects.toThrow(/SocialPost P1 not found/);
    });

    test("deletes when present", async () => {
      mockSend.mockResolvedValueOnce({});
      await deleteSocialPost("C1", "P1");
      expect(mockSend.mock.calls[0][0].input.Key).toEqual({
        pk: "CAMPAIGN#C1",
        sk: "SOCIALPOST#P1",
      });
    });
  });

  describe("listActiveCampaignSocialPosts", () => {
    test("fans out one query per active campaign and flattens", async () => {
      campaignDomain.listActiveCampaigns.mockResolvedValueOnce([
        { campaignId: "C1", name: "One" },
        { campaignId: "C2", name: "Two" },
      ]);
      mockSend
        .mockResolvedValueOnce({ Items: [{ postId: "P1", campaignId: "C1", url: "https://x.com/a/status/1" }, { postId: "D1", campaignId: "C1", text: "draft" }] })
        .mockResolvedValueOnce({ Items: [{ postId: "P2", campaignId: "C2", url: "https://x.com/a/status/2" }] });

      const rows = await listActiveCampaignSocialPosts();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => r.post.postId).sort()).toEqual(["P1", "P2"]);
      expect(rows.every((r) => r.campaign.name)).toBe(true);
    });
  });
});
