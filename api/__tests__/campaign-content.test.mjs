import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

jest.unstable_mockModule("../domain/content.mjs", () => ({ createContent: jest.fn() }));

const { createContent } = await import("../domain/content.mjs");
const { startCampaignContent } = await import("../services/campaign-content.mjs");

const TENANT = "tenant-1";

beforeEach(() => {
  jest.clearAllMocks();
  createContent.mockResolvedValue({ contentId: "K1" });
});

describe("startCampaignContent", () => {
  test("creates a sponsored draft blog post named after the campaign and linked to it", async () => {
    const campaign = { campaignId: "01HZXCAMPAIGN", name: "Acme: Spring Launch!" };
    const result = await startCampaignContent(TENANT, campaign);
    expect(createContent).toHaveBeenCalledWith(TENANT, {
      type: "blog",
      source: "sponsored",
      status: "draft",
      title: "Acme: Spring Launch!",
      slug: "campaign-draft-01hzxcampaign",
      campaignId: "01HZXCAMPAIGN",
    });
    expect(result).toEqual({ ...campaign, contentId: "K1" });
  });

  test("creates a video for a YouTube deliverable", async () => {
    await startCampaignContent(TENANT, { campaignId: "C1", name: "Demo", deliverableType: "youtube" });
    expect(createContent.mock.calls[0][1].type).toBe("video");
  });

  // An existing post titled "Honeycomb Review" has the slug honeycomb-review.
  // The placeholder must not take that slug, or the by-slug lookup would
  // return the placeholder in place of the post.
  test("never derives the slug from the campaign name, so it can't shadow a post with the same title", async () => {
    await startCampaignContent(TENANT, { campaignId: "C1", name: "Honeycomb Review" });
    await startCampaignContent(TENANT, { campaignId: "C2", name: "Honeycomb Review" });
    const slugs = createContent.mock.calls.map(([, fields]) => fields.slug);
    expect(slugs).toEqual(["campaign-draft-c1", "campaign-draft-c2"]);
    expect(slugs).not.toContain("honeycomb-review");
  });

  test("returns the campaign unlinked when the piece can't be created", async () => {
    createContent.mockRejectedValue(new Error("ddb down"));
    const campaign = { campaignId: "C1", name: "Acme" };
    await expect(startCampaignContent(TENANT, campaign)).resolves.toEqual(campaign);
  });
});
