import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

jest.unstable_mockModule("../domain/content.mjs", () => ({ findContent: jest.fn(), findContentBySlug: jest.fn(), listContentByTenant: jest.fn() }));
jest.unstable_mockModule("../domain/campaign.mjs", () => ({ findCampaign: jest.fn() }));
jest.unstable_mockModule("../domain/brief.mjs", () => ({ getBriefForCampaign: jest.fn() }));
jest.unstable_mockModule("../domain/vendor.mjs", () => ({ findVendor: jest.fn() }));
jest.unstable_mockModule("../services/bedrock/draft-match.mjs", () => ({ pickCampaignDraft: jest.fn() }));

const { findContent, findContentBySlug, listContentByTenant } = await import("../domain/content.mjs");
const { findCampaign } = await import("../domain/campaign.mjs");
const { getBriefForCampaign } = await import("../domain/brief.mjs");
const { findVendor } = await import("../domain/vendor.mjs");
const { pickCampaignDraft } = await import("../services/bedrock/draft-match.mjs");
const { findCampaignDraftFor } = await import("../services/draft-match.mjs");
const { campaignDraftSlug } = await import("../validation/content.mjs");

const TENANT = "tenant-1";
const POST = { title: "Building with Acme", slug: "building-with-acme" };
const draft = (contentId, campaignId, over = {}) => ({
  contentId, campaignId, status: "draft", type: "blog", title: contentId,
  slug: campaignId ? campaignDraftSlug(campaignId) : contentId.toLowerCase(), ...over,
});

// The table agrees with the index unless a test says otherwise.
let table;
const listed = (items) => {
  table = new Map(items.map((row) => [row.contentId, row]));
  listContentByTenant.mockResolvedValue({ items });
};

beforeEach(() => {
  jest.clearAllMocks();
  table = new Map();
  findContent.mockImplementation(async (_tenant, id) => table.get(id) ?? null);
  // The slug-ownership lookup. Nothing holds the post's slug unless a test says so.
  findContentBySlug.mockResolvedValue(null);
  findCampaign.mockImplementation(async (id) => ({ campaignId: id, name: `Campaign ${id}`, tenantId: TENANT, status: "active", sponsor: "Typed" }));
  getBriefForCampaign.mockResolvedValue(null);
  findVendor.mockResolvedValue(null);
});

describe("findCampaignDraftFor", () => {
  test("skips the model when no campaign is waiting on a draft", async () => {
    listed([
        draft("own-draft", undefined),
        draft("written", "K1", { contentMarkdown: "Already has a body." }),
      ]);
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    expect(listContentByTenant).toHaveBeenCalledWith(TENANT, { limit: 100, status: "draft", type: "blog" });
    expect(pickCampaignDraft).not.toHaveBeenCalled();
  });

  test("describes each open draft by its campaign, sponsor and brief, and returns the pick", async () => {
    listed([draft("C1", "K1"), draft("C2", "K2", { contentMarkdown: "  " })]);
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
    listed([draft("C1", "gone"), draft("C2", "foreign"), draft("C3", "done")]);
    findCampaign.mockImplementation(async (id) => ({
      gone: null,
      foreign: { campaignId: id, name: "x", tenantId: "someone-else", status: "active" },
      done: { campaignId: id, name: "x", tenantId: TENANT, status: "completed" },
    })[id]);
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    expect(pickCampaignDraft).not.toHaveBeenCalled();
  });

  test("never offers a YouTube campaign's slot to a blog post", async () => {
    listed([draft("C1", "K1")]);
    findCampaign.mockResolvedValue({ campaignId: "K1", name: "Acme video", tenantId: TENANT, status: "active", deliverableType: "youtube" });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    expect(pickCampaignDraft).not.toHaveBeenCalled();
  });

  test("ignores a campaign draft that no longer carries its placeholder slug", async () => {
    listed([draft("C1", "K1", { slug: "already-claimed" })]);
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    expect(findCampaign).not.toHaveBeenCalled();
  });

  test("caps the candidates after dropping finished campaigns, so a live one is not crowded out", async () => {
    const finished = Array.from({ length: 10 }, (_, i) => draft(`D${i}`, `done-${i}`));
    listed([...finished, draft("C-live", "live")]);
    findCampaign.mockImplementation(async (id) => ({
      campaignId: id, name: id, tenantId: TENANT, status: id === "live" ? "active" : "completed",
    }));
    pickCampaignDraft.mockResolvedValue({ contentId: "C-live", reason: "Fits." });

    const found = await findCampaignDraftFor(TENANT, POST);

    expect(pickCampaignDraft.mock.calls[0][0].candidates.map((c) => c.contentId)).toEqual(["C-live"]);
    expect(found.content.contentId).toBe("C-live");
  });

  test("sends the model at most ten candidates", async () => {
    listed(Array.from({ length: 14 }, (_, i) => draft(`D${i}`, `K${i}`)));
    pickCampaignDraft.mockResolvedValue({ contentId: null, reason: "None." });
    await findCampaignDraftFor(TENANT, POST);
    expect(pickCampaignDraft.mock.calls[0][0].candidates).toHaveLength(10);
    expect(getBriefForCampaign).toHaveBeenCalledTimes(10);
  });

  test("reads each listed draft from the table with a consistent read", async () => {
    listed([draft("C1", "K1")]);
    pickCampaignDraft.mockResolvedValue({ contentId: "C1", reason: "Fits." });
    await findCampaignDraftFor(TENANT, POST);
    expect(findContent).toHaveBeenCalledWith(TENANT, "C1", { consistent: true });
  });

  test("reports the piece that holds the post's slug, by the ownership lookup, without listing or a model call", async () => {
    findContentBySlug.mockResolvedValue({ contentId: "C1", slug: POST.slug, campaignId: "K1" });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toEqual({ existing: expect.objectContaining({ contentId: "C1" }) });
    expect(findContentBySlug).toHaveBeenCalledWith(TENANT, POST.slug);
    expect(listContentByTenant).not.toHaveBeenCalled();
    expect(pickCampaignDraft).not.toHaveBeenCalled();
  });

  // Draft A was renamed away from the post's slug, but the index still lists
  // it under the old one. Ownership says nobody holds the slug, so A must not
  // come back as the post's record.
  test("an old slug still present in the index after a rename is not reported as existing", async () => {
    listed([draft("A", undefined, { slug: POST.slug, contentMarkdown: "Someone else's draft." })]);
    table.set("A", draft("A", undefined, { slug: "new-post", contentMarkdown: "Someone else's draft." }));
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
  });

  test("a listed draft that carries the post's slug never overrides the ownership lookup", async () => {
    // Two older pieces share the slug; ownership names OWNER, the index lists OTHER.
    listed([draft("OTHER", "K1", { slug: POST.slug })]);
    findContentBySlug.mockResolvedValue({ contentId: "OWNER", slug: POST.slug });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toEqual({ existing: expect.objectContaining({ contentId: "OWNER" }) });
  });

  test("when the index lags a claim by the same post, the claimed draft is not offered again", async () => {
    listed([draft("C1", "K1"), draft("C2", "K2")]);
    table.set("C1", draft("C1", "K1", { slug: "claimed-a-moment-ago", contentMarkdown: "Claimed." }));
    pickCampaignDraft.mockResolvedValue({ contentId: null, reason: "None." });
    await findCampaignDraftFor(TENANT, POST);
    expect(pickCampaignDraft.mock.calls[0][0].candidates.map((c) => c.contentId)).toEqual(["C2"]);
  });

  test("when the index lags a claim by another post, the claimed draft is not offered", async () => {
    listed([draft("C1", "K1"), draft("C2", "K2")]);
    table.set("C1", draft("C1", "K1", { slug: "someone-elses-post", contentMarkdown: "Claimed." }));
    pickCampaignDraft.mockResolvedValue({ contentId: null, reason: "None." });
    await findCampaignDraftFor(TENANT, POST);
    expect(pickCampaignDraft.mock.calls[0][0].candidates.map((c) => c.contentId)).toEqual(["C2"]);
  });

  test("returns null when the model picks nothing, or something that was not offered", async () => {
    listed([draft("C1", "K1")]);
    pickCampaignDraft.mockResolvedValue({ contentId: null, reason: "Unrelated." });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
    pickCampaignDraft.mockResolvedValue({ contentId: "C-other", reason: "?" });
    await expect(findCampaignDraftFor(TENANT, POST)).resolves.toBeNull();
  });
});
