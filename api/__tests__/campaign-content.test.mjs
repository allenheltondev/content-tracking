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
    const campaign = { campaignId: "C1", name: "Acme: Spring Launch!" };
    const result = await startCampaignContent(TENANT, campaign);
    expect(createContent).toHaveBeenCalledWith(TENANT, {
      type: "blog",
      source: "sponsored",
      status: "draft",
      title: "Acme: Spring Launch!",
      slug: "acme-spring-launch",
      campaignId: "C1",
    });
    expect(result).toEqual({ ...campaign, contentId: "K1" });
  });

  test("creates a video for a YouTube deliverable", async () => {
    await startCampaignContent(TENANT, { campaignId: "C1", name: "Demo", deliverableType: "youtube" });
    expect(createContent.mock.calls[0][1].type).toBe("video");
  });

  test("falls back to a campaign slug when the name has no letters or digits", async () => {
    await startCampaignContent(TENANT, { campaignId: "01ABC", name: "🚀🚀" });
    expect(createContent.mock.calls[0][1].slug).toBe("campaign-01abc");
  });

  test("returns the campaign unlinked when the piece can't be created", async () => {
    createContent.mockRejectedValue(new Error("ddb down"));
    const campaign = { campaignId: "C1", name: "Acme" };
    await expect(startCampaignContent(TENANT, campaign)).resolves.toEqual(campaign);
  });
});
