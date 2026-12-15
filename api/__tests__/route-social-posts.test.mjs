import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

// Idempotency is a pass-through so handlers run inline; the domain and the
// campaign ownership guard are mocked so we exercise the route's auth wiring
// in isolation.
jest.unstable_mockModule("../services/idempotency.mjs", () => ({ withIdempotency: (fn) => fn }));
jest.unstable_mockModule("../domain/social-post.mjs", () => ({
  createSocialPost: jest.fn(),
  deleteSocialPost: jest.fn(),
  updateSocialPost: jest.fn(),
  listActiveCampaignSocialPosts: jest.fn(),
  listSocialPostSnapshots: jest.fn(),
  listSocialPosts: jest.fn(),
  updateSocialPostAnalytics: jest.fn(),
}));
jest.unstable_mockModule("../domain/campaign.mjs", () => ({
  assertCampaignOwned: jest.fn(),
}));

const { updateSocialPostAnalytics, updateSocialPost, listSocialPosts } = await import("../domain/social-post.mjs");
const { assertCampaignOwned } = await import("../domain/campaign.mjs");
const { registerSocialPostRoutes } = await import("../routes/social-posts.mjs");

function buildRouteTable() {
  const routes = {};
  const app = {
    get: (p, h) => { routes[`GET ${p}`] = h; },
    post: (p, h) => { routes[`POST ${p}`] = h; },
    put: (p, h) => { routes[`PUT ${p}`] = h; },
    patch: (p, h) => { routes[`PATCH ${p}`] = h; },
    delete: (p, h) => { routes[`DELETE ${p}`] = h; },
  };
  registerSocialPostRoutes(app);
  return routes;
}
const routes = buildRouteTable();
const SUB = "user-1";

function ctx({ authSource, body, params } = {}) {
  return {
    event: {
      body: body === undefined ? undefined : JSON.stringify(body),
      requestContext: { authorizer: { authSource, sub: SUB } },
    },
    params,
  };
}

describe("routes/social-posts — analytics write auth", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    assertCampaignOwned.mockResolvedValue({ campaignId: "CMP1", tenantId: SUB });
    updateSocialPostAnalytics.mockResolvedValue({ postId: "P1", analytics: { likes: 5 } });
  });

  const handler = () => routes["PUT /campaigns/:campaignId/social-posts/:postId/analytics"];

  test("accepts the Chrome extension's pairing-token auth (authSource=extension)", async () => {
    const res = await handler()(ctx({
      authSource: "extension",
      body: { metrics: { likes: 5 } },
      params: { campaignId: "CMP1", postId: "P1" },
    }));

    expect(res.statusCode).toBe(200);
    // Ownership still enforced, scoped to the sub the authorizer supplied.
    expect(assertCampaignOwned).toHaveBeenCalledWith("CMP1", SUB);
    expect(updateSocialPostAnalytics).toHaveBeenCalledWith("CMP1", "P1", { metrics: { likes: 5 } });
  });

  test("still accepts dashboard (cognito) auth", async () => {
    const res = await handler()(ctx({
      authSource: "cognito",
      body: { metrics: { likes: 5 } },
      params: { campaignId: "CMP1", postId: "P1" },
    }));
    expect(res.statusCode).toBe(200);
    expect(assertCampaignOwned).toHaveBeenCalledWith("CMP1", SUB);
  });

  test("rejects an unauthenticated caller (no sub)", async () => {
    // No sub → resolveTenantId throws before the domain is touched.
    const noSub = {
      event: { body: JSON.stringify({ metrics: { likes: 5 } }), requestContext: { authorizer: {} } },
      params: { campaignId: "CMP1", postId: "P1" },
    };
    await expect(handler()(noSub)).rejects.toThrow(/caller identity/i);
    expect(updateSocialPostAnalytics).not.toHaveBeenCalled();
  });
});

describe("routes/social-posts — drafts", () => {
  const params = { campaignId: "CMP1", postId: "P1" };
  beforeEach(() => {
    jest.clearAllMocks();
    assertCampaignOwned.mockResolvedValue({ campaignId: "CMP1", tenantId: SUB });
    updateSocialPost.mockImplementation(async (_c, _p, fields) => ({ campaignId: "CMP1", postId: "P1", createdAt: "2026-01-01T00:00:00.000Z", ...fields }));
  });
  const patch = (body) => routes["PATCH /campaigns/:campaignId/social-posts/:postId"](ctx({ authSource: "cognito", body, params }));

  test("adding the live url takes a draft live and names its platform", async () => {
    const res = await patch({ url: "https://x.com/a/status/1" });
    expect(res.statusCode).toBe(200);
    expect(assertCampaignOwned).toHaveBeenCalledWith("CMP1", SUB);
    expect(updateSocialPost).toHaveBeenCalledWith("CMP1", "P1", { url: "https://x.com/a/status/1", platform: "twitter" });
    expect(JSON.parse(res.body)).toMatchObject({ status: "live", platform: "twitter" });
  });

  test("the list leaves drafts out unless asked", async () => {
    listSocialPosts.mockResolvedValue([]);
    const list = routes["GET /campaigns/:campaignId/social-posts"];
    await list({ ...ctx({ authSource: "cognito", params }), });
    expect(listSocialPosts).toHaveBeenLastCalledWith("CMP1", { drafts: false });
    const asked = ctx({ authSource: "cognito", params });
    asked.event.queryStringParameters = { drafts: "true" };
    await list(asked);
    expect(listSocialPosts).toHaveBeenLastCalledWith("CMP1", { drafts: true });
  });
});
