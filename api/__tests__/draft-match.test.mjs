import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

jest.unstable_mockModule("../domain/content.mjs", () => ({ listContentByTenant: jest.fn() }));
jest.unstable_mockModule("../domain/campaign.mjs", () => ({ findCampaign: jest.fn() }));
jest.unstable_mockModule("../domain/brief.mjs", () => ({ getBriefForCampaign: jest.fn() }));
jest.unstable_mockModule("../domain/vendor.mjs", () => ({ findVendor: jest.fn() }));
jest.unstable_mockModule("../services/bedrock/draft-match.mjs", () => ({ pickCampaignDraft: jest.fn() }));

const { listContentByTenant } = await import("../domain/content.mjs");
const { findCampaign } = await import("../domain/campaign.mjs");
const { getBriefForCampaign } = await import("../domain/brief.mjs");
const { findVendor } = await import("../domain/vendor.mjs");
const { pickCampaignDraft } = await import("../services/bedrock/draft-match.mjs");
const { findCampaignDraftFor } = await import("../services/draft-match.mjs");

const TENANT = "tenant-1";
const POST = { title: "Building with Acme", slug: "building-with-acme" };
const draft = (contentId, campaignId, over = {}) => ({ contentId, campaignId, status: "draft", title: contentId, ...over });

beforeEach(() => {
  jest.clearAllMocks();
  findCampaign.mockImplementation(async (id) => ({ campaignId: id, name: `Campaign ${id}`, tenantId: TENANT, status: "active", sponsor: "Typed" }));
  getBriefForCampaign.mockResolvedValue(null);
  findVendor.mockResolvedValue(null);
});

describe("findCampaignDraftFor", () => {
  test("skips the model when no campaign is waiting on a draft", async () => {
    listContentByTenant.mockResolvedValue({
      items: [
        draft("own-draft", undefined),
        draft("written", "K1", { contentMarkdown: "Already has a body." }),
      ],
    });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    expect(listContentByTenant).toHaveBeenCalledWith(TENANT, { limit: 100, status: "draft" });
    expect(pickCampaignDraft).not.toHaveBeenCalled();
  });

  test("describes each open draft by its campaign, sponsor and brief, and returns the pick", async () => {
    listContentByTenant.mockResolvedValue({ items: [draft("C1", "K1"), draft("C2", "K2", { contentMarkdown: "  " })] });
    findCampaign.mockImplementation(async (id) => ({
      campaignId: id, name: `Campaign ${id}`, tenantId: TENANT, status: "active",
      vendorId: id === "K2" ? "V2" : undefined, sponsor: "Typed", startDate: "2026-12-01", endDate: "2026-12-20",
    }));
    findVendor.mockResolvedValue({ vendorId: "V2", name: "Acme" });
    getBriefForCampaign.mockImplementation(async (id) => (id === "K2" ? { summary: "Write about Acme Topics." } : null));
    pickCampaignDraft.mockResolvedValue({ contentId: "C2", reason: "About Acme." });

    const found = await findCampaignDraftFor(TENANT, POST);

    expect(pickCampaignDraft).toHaveBeenCalledWith({
      post: POST,
      candidates: [
        { contentId: "C1", campaignName: "Campaign K1", sponsor: "Typed", dates: "2026-12-01 to 2026-12-20", briefSummary: undefined },
        { contentId: "C2", campaignName: "Campaign K2", sponsor: "Acme", dates: "2026-12-01 to 2026-12-20", briefSummary: "Write about Acme Topics." },
      ],
    });
    expect(found).toMatchObject({ content: { contentId: "C2" }, campaign: { campaignId: "K2" }, reason: "About Acme." });
  });

  test("leaves out drafts whose campaign is gone, foreign or completed", async () => {
    listContentByTenant.mockResolvedValue({ items: [draft("C1", "gone"), draft("C2", "foreign"), draft("C3", "done")] });
    findCampaign.mockImplementation(async (id) => ({
      gone: null,
      foreign: { campaignId: id, name: "x", tenantId: "someone-else", status: "active" },
      done: { campaignId: id, name: "x", tenantId: TENANT, status: "completed" },
    })[id]);
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    expect(pickCampaignDraft).not.toHaveBeenCalled();
  });

  test("returns null when the model picks nothing, or something that was not offered", async () => {
    listContentByTenant.mockResolvedValue({ items: [draft("C1", "K1")] });
    pickCampaignDraft.mockResolvedValue({ contentId: null, reason: "Unrelated." });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    pickCampaignDraft.mockResolvedValue({ contentId: "C-other", reason: "?" });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
  });
});
