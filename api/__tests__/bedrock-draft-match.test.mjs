import { jest } from "@jest/globals";

jest.unstable_mockModule("../services/bedrock/client.mjs", () => ({ invokeStructured: jest.fn() }));

const { invokeStructured } = await import("../services/bedrock/client.mjs");
const { pickCampaignDraft } = await import("../services/bedrock/draft-match.mjs");

const post = { title: "Building with Acme", slug: "building-with-acme", tags: ["acme"], excerpt: "Acme Topics is..." };
const candidates = [
  { contentId: "C1", campaignName: "Datadog series", sponsor: "Datadog" },
  { contentId: "C2", campaignName: "Acme launch", sponsor: "Acme", briefSummary: "Cover Acme Topics." },
];

beforeEach(() => jest.clearAllMocks());

describe("pickCampaignDraft", () => {
  test("returns the numbered draft the model picked with high confidence", async () => {
    invokeStructured.mockResolvedValue({ match: 2, confidence: "high", reason: "About Acme." });
    await expect(pickCampaignDraft({ post, candidates })).resolves.toEqual({ contentId: "C2", reason: "About Acme." });

    const { input, maxTokens } = invokeStructured.mock.calls[0][0];
    expect(maxTokens).toBe(300);
    expect(input).toContain("Title: Building with Acme");
    expect(input).toContain("[2] Campaign: Acme launch\nSponsor: Acme\nBrief: Cover Acme Topics.");
  });

  test.each([
    ["a low-confidence pick", { match: 2, confidence: "low", reason: "Maybe." }],
    ["no pick", { match: 0, confidence: "high", reason: "Own post." }],
    ["a number that was not listed", { match: 7, confidence: "high", reason: "?" }],
  ])("returns no match for %s", async (_label, output) => {
    invokeStructured.mockResolvedValue(output);
    expect((await pickCampaignDraft({ post, candidates })).contentId).toBeNull();
  });
});
