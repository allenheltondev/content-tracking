import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

jest.unstable_mockModule("../services/idempotency.mjs", () => ({ withIdempotency: (fn) => fn }));
jest.unstable_mockModule("../domain/content.mjs", () => ({
  attachCampaign: jest.fn(),
  claimCampaignDraft: jest.fn(),
  createContent: jest.fn(),
  deleteContent: jest.fn(),
  detachCampaign: jest.fn(),
  findContentBySlug: jest.fn(),
  getContent: jest.fn(),
  listContentByTenant: jest.fn(),
  listContentStats: jest.fn(),
  listPublishVariants: jest.fn(),
  putPublishVariant: jest.fn(),
  setPlatformLink: jest.fn(),
  putStatsSnapshot: jest.fn(),
  updateContent: jest.fn(),
}));
jest.unstable_mockModule("../domain/campaign.mjs", () => ({
  createCampaign: jest.fn(),
  findCampaign: jest.fn(),
}));
// RAG Q&A collaborators (POST /content/ask): embed the question, retrieve
// chunks, answer with Bedrock. Mocked so the route is exercised in isolation.
jest.unstable_mockModule("../services/embeddings.mjs", () => ({
  embedText: jest.fn(),
}));
jest.unstable_mockModule("../services/content-vectors.mjs", () => ({
  queryContentChunks: jest.fn(),
}));
jest.unstable_mockModule("../services/bedrock/qa.mjs", () => ({
  answerContentQuestion: jest.fn(),
}));
// Content cross-post collaborators (POST /content/:id/crosspost).
jest.unstable_mockModule("../services/draft-match.mjs", () => ({ findCampaignDraftFor: jest.fn() }));
jest.unstable_mockModule("../domain/tenant.mjs", () => ({ getTenant: jest.fn() }));
jest.unstable_mockModule("../services/blog-credentials.mjs", () => ({ getBlogCredentials: jest.fn() }));
jest.unstable_mockModule("../services/parse-blog.mjs", () => ({ transformBlogForPlatform: jest.fn() }));
jest.unstable_mockModule("../services/blog-platforms/index.mjs", () => ({ getAdapter: jest.fn() }));

const {
  attachCampaign, claimCampaignDraft, createContent, deleteContent, detachCampaign, findContentBySlug, getContent,
  listContentByTenant, listContentStats, listPublishVariants, putPublishVariant,
  setPlatformLink, putStatsSnapshot, updateContent,
} = await import("../domain/content.mjs");
const { createCampaign, findCampaign } = await import("../domain/campaign.mjs");
const { getTenant } = await import("../domain/tenant.mjs");
const { getBlogCredentials } = await import("../services/blog-credentials.mjs");
const { transformBlogForPlatform } = await import("../services/parse-blog.mjs");
const { getAdapter } = await import("../services/blog-platforms/index.mjs");
const { embedText } = await import("../services/embeddings.mjs");
const { queryContentChunks } = await import("../services/content-vectors.mjs");
const { answerContentQuestion } = await import("../services/bedrock/qa.mjs");
const { registerContentRoutes } = await import("../routes/content.mjs");

function buildRouteTable() {
  const routes = {};
  const app = {
    get: (p, h) => { routes[`GET ${p}`] = h; },
    post: (p, h) => { routes[`POST ${p}`] = h; },
    put: (p, h) => { routes[`PUT ${p}`] = h; },
    patch: (p, h) => { routes[`PATCH ${p}`] = h; },
    delete: (p, h) => { routes[`DELETE ${p}`] = h; },
  };
  registerContentRoutes(app);
  return routes;
}
const routes = buildRouteTable();
const SUB = "user-1";

function ctx({ body, params, query, authSource = "cognito" } = {}) {
  return {
    event: {
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
      requestContext: { authorizer: { authSource, sub: SUB } },
    },
    params,
  };
}

beforeEach(() => jest.clearAllMocks());

describe("POST /content", () => {
  test("creates content scoped to the tenant", async () => {
    createContent.mockResolvedValue({ contentId: "C1", type: "blog", title: "Hi", slug: "hi", createdAt: "t0", updatedAt: "t0" });
    const res = await routes["POST /content"](ctx({
      body: { title: "Hi", type: "blog", slug: "hi", content_markdown: "b" },
    }));

    expect(res.statusCode).toBe(201);
    expect(createContent).toHaveBeenCalledWith(SUB, expect.objectContaining({
      title: "Hi", type: "blog", slug: "hi", contentMarkdown: "b", source: "owned", status: "draft",
    }));
    expect(JSON.parse(res.body).content_id).toBe("C1");
  });

  test("rejects an unauthenticated (non-cognito) caller", async () => {
    await expect(routes["POST /content"]({
      event: { body: JSON.stringify({ title: "Hi", type: "blog", slug: "hi", content_markdown: "b" }), requestContext: { authorizer: { authSource: "hmac" } } },
    })).rejects.toThrow(/dashboard sign-in/);
    expect(createContent).not.toHaveBeenCalled();
  });
});

describe("GET /content", () => {
  test("lists the tenant's content with summaries + cursor and passes filters", async () => {
    listContentByTenant.mockResolvedValue({
      items: [{ contentId: "C1", type: "blog", title: "a", slug: "a", createdAt: "t" }],
      lastEvaluatedKey: undefined,
    });
    const res = await routes["GET /content"](ctx({ query: { type: "blog", source: "owned", status: "published" } }));

    expect(listContentByTenant).toHaveBeenCalledWith(SUB, expect.objectContaining({
      type: "blog", source: "owned", status: "published",
    }));
    const body = JSON.parse(res.body);
    expect(body.content).toHaveLength(1);
    expect(body.content[0]).not.toHaveProperty("content_markdown");
    expect(body.nextStartKey).toBeNull();
  });
});

describe("GET /content/:contentId", () => {
  test("returns the full content for the tenant", async () => {
    getContent.mockResolvedValue({ contentId: "C1", type: "blog", title: "Hi", slug: "hi", contentMarkdown: "b", createdAt: "t", updatedAt: "t" });
    const res = await routes["GET /content/:contentId"](ctx({ params: { contentId: "C1" } }));
    expect(getContent).toHaveBeenCalledWith(SUB, "C1");
    const body = JSON.parse(res.body);
    expect(body.content_markdown).toBe("b");
  });
});

describe("sibling app access to the content catalog", () => {
  test("may list content and read one item", async () => {
    listContentByTenant.mockResolvedValue({ items: [], lastEvaluatedKey: undefined });
    getContent.mockResolvedValue({ contentId: "C1", type: "blog", title: "Hi", slug: "hi", contentMarkdown: "b", createdAt: "t", updatedAt: "t" });

    const list = await routes["GET /content"](ctx({ authSource: "sibling" }));
    const one = await routes["GET /content/:contentId"](ctx({ params: { contentId: "C1" }, authSource: "sibling" }));

    expect(list.statusCode).toBe(200);
    expect(JSON.parse(one.body).content_markdown).toBe("b");
    expect(getContent).toHaveBeenCalledWith(SUB, "C1");
  });

  test("may not write content or look it up by slug", async () => {
    await expect(routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: { title: "x" }, authSource: "sibling" })))
      .rejects.toThrow(/dashboard sign-in or an API key/);
    await expect(routes["GET /content/by-slug/:slug"](ctx({ params: { slug: "hi" }, authSource: "sibling" })))
      .rejects.toThrow(/dashboard sign-in or an API key/);
  });
});

describe("PATCH /content/:contentId", () => {
  test("updates the validated fields scoped to the tenant", async () => {
    updateContent.mockResolvedValue({ contentId: "C1", type: "blog", title: "New", slug: "hi", createdAt: "t", updatedAt: "t2" });
    const res = await routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: { title: "New" } }));
    expect(updateContent).toHaveBeenCalledWith(SUB, "C1", { title: "New" });
    expect(JSON.parse(res.body).title).toBe("New");
  });

  test("rejects an empty update body", async () => {
    await expect(routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: {} })))
      .rejects.toThrow(/at least one updatable field/);
    expect(updateContent).not.toHaveBeenCalled();
  });

  test("routes a campaign_id through attach, not the generic update", async () => {
    attachCampaign.mockResolvedValue({ contentId: "C1", campaignId: "CMP1", title: "Hi", slug: "hi", createdAt: "t", updatedAt: "t2" });
    const res = await routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: { campaign_id: "CMP1" } }));
    expect(attachCampaign).toHaveBeenCalledWith(SUB, "C1", "CMP1");
    expect(updateContent).not.toHaveBeenCalled();
    expect(JSON.parse(res.body).campaign_id).toBe("CMP1");
  });

  test("routes a null campaign_id through detach", async () => {
    detachCampaign.mockResolvedValue({ contentId: "C1", title: "Hi", slug: "hi", createdAt: "t", updatedAt: "t2" });
    const res = await routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: { campaign_id: null } }));
    expect(detachCampaign).toHaveBeenCalledWith(SUB, "C1");
    expect(JSON.parse(res.body).campaign_id).toBeNull();
  });
});

describe("content sponsorship routes", () => {
  test("GET returns the attached campaign", async () => {
    getContent.mockResolvedValue({ contentId: "C1", campaignId: "CMP1" });
    findCampaign.mockResolvedValue({ campaignId: "CMP1", name: "Sponsor push", status: "active", contentId: "C1", createdAt: "t" });
    const res = await routes["GET /content/:contentId/campaign"](ctx({ params: { contentId: "C1" } }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.campaign_id).toBe("CMP1");
    expect(body.content_id).toBe("C1");
  });

  test("GET 404s for an unsponsored piece", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    await expect(routes["GET /content/:contentId/campaign"](ctx({ params: { contentId: "C1" } })))
      .rejects.toThrow(/not found/);
    expect(findCampaign).not.toHaveBeenCalled();
  });

  test("PUT attaches an existing campaign", async () => {
    attachCampaign.mockResolvedValue({ contentId: "C1", campaignId: "CMP1", title: "Hi", slug: "hi", createdAt: "t", updatedAt: "t2" });
    const res = await routes["PUT /content/:contentId/campaign"](ctx({ params: { contentId: "C1" }, body: { campaign_id: "CMP1" } }));
    expect(attachCampaign).toHaveBeenCalledWith(SUB, "C1", "CMP1");
    expect(JSON.parse(res.body).campaign_id).toBe("CMP1");
  });

  test("PUT rejects a malformed campaign_id", async () => {
    await expect(routes["PUT /content/:contentId/campaign"](ctx({ params: { contentId: "C1" }, body: { campaign_id: "bad id!" } })))
      .rejects.toThrow(/campaign_id must be/);
    expect(attachCampaign).not.toHaveBeenCalled();
  });

  test("POST creates a campaign and attaches it", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    createCampaign.mockResolvedValue({ campaignId: "CMP9", name: "New", status: "active", createdAt: "t" });
    attachCampaign.mockResolvedValue({ contentId: "C1", campaignId: "CMP9" });
    const res = await routes["POST /content/:contentId/campaign"](ctx({ params: { contentId: "C1" }, body: { name: "New" } }));
    expect(res.statusCode).toBe(201);
    expect(createCampaign).toHaveBeenCalledWith(expect.objectContaining({ name: "New" }));
    expect(attachCampaign).toHaveBeenCalledWith(SUB, "C1", "CMP9");
    expect(JSON.parse(res.body).content_id).toBe("C1");
  });

  test("POST refuses to create when the piece is already sponsored", async () => {
    getContent.mockResolvedValue({ contentId: "C1", campaignId: "CMP1" });
    await expect(routes["POST /content/:contentId/campaign"](ctx({ params: { contentId: "C1" }, body: { name: "New" } })))
      .rejects.toThrow(/already has a campaign/);
    expect(createCampaign).not.toHaveBeenCalled();
  });

  test("DELETE detaches the campaign and returns 204", async () => {
    detachCampaign.mockResolvedValue({ contentId: "C1" });
    const res = await routes["DELETE /content/:contentId/campaign"](ctx({ params: { contentId: "C1" } }));
    expect(res.statusCode).toBe(204);
    expect(detachCampaign).toHaveBeenCalledWith(SUB, "C1");
  });
});

describe("content publishing + analytics routes", () => {
  test("POST /publish records a publish variant", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    putPublishVariant.mockResolvedValue({ platform: "devto", url: "https://dev.to/x", publishedAt: "2026-06-01" });
    const res = await routes["POST /content/:contentId/publish"](ctx({
      params: { contentId: "C1" }, body: { platform: "devto", url: "https://dev.to/x", published_at: "2026-06-01" },
    }));
    expect(res.statusCode).toBe(201);
    expect(putPublishVariant).toHaveBeenCalledWith(SUB, "C1", "devto", expect.objectContaining({ url: "https://dev.to/x" }));
    expect(JSON.parse(res.body).platform).toBe("devto");
  });

  // "devto" (the old placeholder's suggestion) is not a cross-post platform
  // key, so it's plain distribution tracking: no link write.
  test("POST /publish on a non-cross-post platform records only the variant", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    putPublishVariant.mockResolvedValue({ platform: "youtube", url: "https://youtu.be/x" });
    await routes["POST /content/:contentId/publish"](ctx({
      params: { contentId: "C1" }, body: { platform: "youtube", url: "https://youtu.be/x" },
    }));
    expect(setPlatformLink).not.toHaveBeenCalled();
  });

  // A copy posted by hand is the same fact as one we posted: the variant stops
  // "Cross-post for me" from publishing a duplicate, and the link lets other
  // posts' cross-links point at it.
  test("POST /publish on a cross-post platform also records the platform link", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    putPublishVariant.mockResolvedValue({ platform: "medium", url: "https://medium.com/@me/hi" });
    await routes["POST /content/:contentId/publish"](ctx({
      params: { contentId: "C1" }, body: { platform: "medium", url: "https://medium.com/@me/hi" },
    }));
    expect(setPlatformLink).toHaveBeenCalledWith(SUB, "C1", "medium", "https://medium.com/@me/hi");
  });

  test("POST /publish without a url has no link to record", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    putPublishVariant.mockResolvedValue({ platform: "dev" });
    await routes["POST /content/:contentId/publish"](ctx({ params: { contentId: "C1" }, body: { platform: "dev" } }));
    expect(setPlatformLink).not.toHaveBeenCalled();
  });

  test("POST /publish rejects a bad platform", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    await expect(routes["POST /content/:contentId/publish"](ctx({ params: { contentId: "C1" }, body: { platform: "" } })))
      .rejects.toThrow(/platform must be/);
    expect(putPublishVariant).not.toHaveBeenCalled();
  });

  test("PUT /stats records a snapshot for the day", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    putStatsSnapshot.mockResolvedValue({ platform: "devto", date: "2026-06-02", metrics: { views: 10 } });
    const res = await routes["PUT /content/:contentId/stats/:platform"](ctx({
      params: { contentId: "C1", platform: "devto" }, body: { metrics: { views: 10 }, captured_at: "2026-06-02T09:00:00Z" },
    }));
    expect(res.statusCode).toBe(200);
    expect(putStatsSnapshot).toHaveBeenCalledWith(SUB, "C1", "devto", "2026-06-02", expect.objectContaining({ metrics: { views: 10 } }));
    expect(JSON.parse(res.body).metrics).toEqual({ views: 10 });
  });

  test("PUT /stats 404s for content that does not exist (no orphan rows)", async () => {
    getContent.mockRejectedValue(new Error("Content bad not found"));
    await expect(routes["PUT /content/:contentId/stats/:platform"](ctx({
      params: { contentId: "bad", platform: "devto" }, body: { metrics: { views: 1 } },
    }))).rejects.toThrow(/Content bad not found/);
    expect(putStatsSnapshot).not.toHaveBeenCalled();
  });

  test("PUT /stats rejects non-numeric metrics", async () => {
    getContent.mockResolvedValue({ contentId: "C1" });
    await expect(routes["PUT /content/:contentId/stats/:platform"](ctx({
      params: { contentId: "C1", platform: "devto" }, body: { metrics: { views: "lots" } },
    }))).rejects.toThrow(/non-negative finite number/);
    expect(putStatsSnapshot).not.toHaveBeenCalled();
  });

  test("GET /analytics groups snapshots by platform", async () => {
    listPublishVariants.mockResolvedValue([{ platform: "devto", url: "https://dev.to/x" }]);
    listContentStats.mockResolvedValue([
      { platform: "devto", date: "2026-06-01", metrics: { views: 5 } },
      { platform: "devto", date: "2026-06-02", metrics: { views: 9 } },
      { platform: "medium", date: "2026-06-02", metrics: { reads: 3 } },
    ]);
    const res = await routes["GET /content/:contentId/analytics"](ctx({ params: { contentId: "C1" } }));
    const body = JSON.parse(res.body);
    expect(body.publish_variants).toHaveLength(1);
    expect(body.stats.map((s) => s.platform)).toEqual(["devto", "medium"]);
    expect(body.stats[0].snapshots.map((s) => s.date)).toEqual(["2026-06-01", "2026-06-02"]);
  });
});

describe("GET /content/:contentId/crosspost/:platform", () => {
  const run = (platform) => routes["GET /content/:contentId/crosspost/:platform"](ctx({ params: { contentId: "C1", platform } }));

  test("returns the platform's copy without publishing", async () => {
    getContent.mockResolvedValue({ contentId: "C1", title: "T", description: "D", contentMarkdown: "b", canonicalUrl: "/blog/t/" });
    getTenant.mockResolvedValue({ canonicalBaseUrl: "https://me.dev", platforms: {} });
    listContentByTenant.mockResolvedValue({ items: [] });
    transformBlogForPlatform.mockReturnValue({ body: "rewritten", tags: ["aws"] });
    getAdapter.mockClear();

    const res = await run("hashnode");

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      content_id: "C1",
      platform: "hashnode",
      title: "T",
      subtitle: "D",
      body: "rewritten",
      tags: ["aws"],
      canonical_url: "https://me.dev/blog/t/",
      cover_image: null,
    });
    expect(getAdapter).not.toHaveBeenCalled();
  });

  test("rejects a platform that isn't a cross-post target", async () => {
    await expect(run("linkedin")).rejects.toThrow("platform must be one of");
  });
});

describe("POST /content/:contentId/crosspost", () => {
  const run = (body, params = { contentId: "C1" }) => routes["POST /content/:contentId/crosspost"](ctx({ params, body }));

  test("publishes off the Content row, records variants, and skips already-published", async () => {
    getContent.mockResolvedValue({ contentId: "C1", title: "T", contentMarkdown: "# body" });
    getTenant.mockResolvedValue({ canonicalBaseUrl: "https://me.dev", platforms: {} });
    getBlogCredentials.mockResolvedValue({ dev: { key: "k" } });
    listContentByTenant.mockResolvedValue({ items: [], lastEvaluatedKey: undefined });
    listPublishVariants.mockResolvedValue([{ platform: "medium", url: "https://medium.com/x" }]); // already done
    transformBlogForPlatform.mockReturnValue({ body: "b", tags: ["t"] });
    getAdapter.mockReturnValue({ publish: jest.fn().mockResolvedValue({ url: "https://dev.to/new" }) });
    putPublishVariant.mockResolvedValue({});

    const res = await run({ platforms: ["dev", "medium"] });
    const body = JSON.parse(res.body);

    // dev published; medium skipped (already has a variant url).
    expect(body.results).toEqual([
      { platform: "dev", status: "succeeded", url: "https://dev.to/new" },
      { platform: "medium", status: "skipped", url: "https://medium.com/x" },
    ]);
    expect(putPublishVariant).toHaveBeenCalledWith(SUB, "C1", "dev", expect.objectContaining({ url: "https://dev.to/new" }));
  });

  test("captures a platform failure without aborting the others", async () => {
    getContent.mockResolvedValue({ contentId: "C1", title: "T", contentMarkdown: "b" });
    getTenant.mockResolvedValue({ platforms: {} });
    getBlogCredentials.mockResolvedValue({});
    listContentByTenant.mockResolvedValue({ items: [], lastEvaluatedKey: undefined });
    listPublishVariants.mockResolvedValue([]);
    transformBlogForPlatform.mockReturnValue({ body: "b", tags: [] });
    getAdapter.mockReturnValue({ publish: jest.fn().mockRejectedValue(new Error("no credential")) });

    const res = await run({ platforms: ["dev"] });
    expect(JSON.parse(res.body).results).toEqual([{ platform: "dev", status: "failed", error: "no credential" }]);
    expect(putPublishVariant).not.toHaveBeenCalled();
  });
});

describe("DELETE /content/:contentId", () => {
  test("deletes the content and returns 204", async () => {
    deleteContent.mockResolvedValue({ deleted: 1 });
    const res = await routes["DELETE /content/:contentId"](ctx({ params: { contentId: "C1" } }));
    expect(res.statusCode).toBe(204);
    expect(deleteContent).toHaveBeenCalledWith(SUB, "C1");
  });
});

describe("POST /content/ask", () => {
  const ask = () => routes["POST /content/ask"];

  test("embeds the question, retrieves chunks, and answers grounded with citations", async () => {
    embedText.mockResolvedValue([0.1, 0.2, 0.3]);
    queryContentChunks.mockResolvedValue([
      { contentId: "C1", title: "Faster Builds", slug: "faster-builds", type: "blog", text: "cut build time", distance: 0.1 },
      { contentId: "C2", title: "Caching", slug: "caching", type: "blog", text: "cache layers", distance: 0.3 },
    ]);
    answerContentQuestion.mockResolvedValue({
      answer: "You wrote about cutting build times.",
      sources_used: [1],
      confidence: "high",
    });

    const res = await ask()(ctx({ body: { question: "How do I speed up builds?" } }));

    expect(res.statusCode).toBe(200);
    expect(embedText).toHaveBeenCalledWith("How do I speed up builds?");
    // Tenant-scoped retrieval with the validated default top_k.
    expect(queryContentChunks).toHaveBeenCalledWith({
      tenantId: SUB,
      queryEmbedding: [0.1, 0.2, 0.3],
      topK: 8,
      contentId: undefined,
      type: undefined,
    });
    const body = JSON.parse(res.body);
    expect(body.answer).toMatch(/build times/);
    expect(body.confidence).toBe("high");
    // Only the cited source is surfaced.
    expect(body.sources).toEqual([{ content_id: "C1", title: "Faster Builds", slug: "faster-builds", type: "blog" }]);
  });

  test("passes top_k, content_id, and type through to retrieval", async () => {
    embedText.mockResolvedValue([0.5]);
    queryContentChunks.mockResolvedValue([{ contentId: "C9", title: "T", slug: "t", type: "video", text: "x" }]);
    answerContentQuestion.mockResolvedValue({ answer: "a", sources_used: [], confidence: "low" });

    await ask()(ctx({ body: { question: "what did I say?", top_k: 3, content_id: "C9", type: "video" } }));

    expect(queryContentChunks).toHaveBeenCalledWith({
      tenantId: SUB,
      queryEmbedding: [0.5],
      topK: 3,
      contentId: "C9",
      type: "video",
    });
  });

  test("short-circuits without calling Bedrock when nothing matches", async () => {
    embedText.mockResolvedValue([0.1]);
    queryContentChunks.mockResolvedValue([]);

    const res = await ask()(ctx({ body: { question: "obscure topic" } }));

    expect(res.statusCode).toBe(200);
    expect(answerContentQuestion).not.toHaveBeenCalled();
    const body = JSON.parse(res.body);
    expect(body.confidence).toBe("low");
    expect(body.sources).toEqual([]);
  });

  test("ignores out-of-range and duplicate source numbers from the model", async () => {
    embedText.mockResolvedValue([0.1]);
    queryContentChunks.mockResolvedValue([
      { contentId: "C1", title: "One", slug: "one", type: "blog", text: "a" },
      { contentId: "C1", title: "One", slug: "one", type: "blog", text: "b" },
    ]);
    answerContentQuestion.mockResolvedValue({ answer: "a", sources_used: [1, 2, 99], confidence: "medium" });

    const res = await ask()(ctx({ body: { question: "q" } }));
    // Both chunks are content C1, and 99 is out of range → one citation.
    expect(JSON.parse(res.body).sources).toEqual([{ content_id: "C1", title: "One", slug: "one", type: "blog" }]);
  });

  test("rejects an empty question before embedding", async () => {
    await expect(ask()(ctx({ body: { question: "   " } }))).rejects.toThrow(/question must be a non-empty string/);
    expect(embedText).not.toHaveBeenCalled();
  });
});

describe("automation surface (API key)", () => {
  test("POST /content/match-draft returns the campaign draft a post should fill", async () => {
    const { findCampaignDraftFor } = await import("../services/draft-match.mjs");
    findCampaignDraftFor.mockResolvedValue({
      content: { contentId: "C9", title: "Acme launch" },
      campaign: { campaignId: "K1", name: "Acme launch" },
      reason: "About Acme's product.",
    });
    const res = await routes["POST /content/match-draft"](
      ctx({ body: { title: "Building with Acme", slug: "building-with-acme", excerpt: "x".repeat(9000) }, authSource: "apikey" }),
    );
    const [tenant, post] = findCampaignDraftFor.mock.calls[0];
    expect(tenant).toBe(SUB);
    expect(post).toMatchObject({ title: "Building with Acme", slug: "building-with-acme" });
    expect(post.excerpt).toHaveLength(4000);
    expect(JSON.parse(res.body).existing).toBeNull();
    expect(JSON.parse(res.body).match).toEqual({
      content_id: "C9",
      title: "Acme launch",
      campaign_id: "K1",
      campaign_name: "Acme launch",
      reason: "About Acme's product.",
    });
  });

  test("POST /content/match-draft answers null when nothing fits, and needs a title", async () => {
    const { findCampaignDraftFor } = await import("../services/draft-match.mjs");
    findCampaignDraftFor.mockResolvedValue(null);
    const res = await routes["POST /content/match-draft"](ctx({ body: { title: "Mine" } }));
    expect(JSON.parse(res.body)).toEqual({ match: null, existing: null });
    findCampaignDraftFor.mockResolvedValue({ existing: { contentId: "C7", campaignId: "K1" } });
    const hit = await routes["POST /content/match-draft"](ctx({ body: { title: "Mine", slug: "mine" } }));
    expect(JSON.parse(hit.body)).toEqual({ match: null, existing: { content_id: "C7", campaign_id: "K1" } });
    await expect(routes["POST /content/match-draft"](ctx({ body: {} }))).rejects.toThrow(/title/);
    await expect(routes["POST /content/match-draft"](ctx({ body: { title: "x" }, authSource: "sibling" })))
      .rejects.toThrow(/dashboard sign-in or an API key/);
  });

  test("POST /content/:contentId/claim-draft hands the campaign's placeholder to the post", async () => {
    claimCampaignDraft.mockResolvedValue({ contentId: "C9", slug: "building-with-acme", title: "Building with Acme", campaignId: "K1", tags: [] });
    const res = await routes["POST /content/:contentId/claim-draft"](ctx({
      params: { contentId: "C9" },
      body: { campaign_id: "K1", slug: "building-with-acme", title: "Building with Acme", content_markdown: "The post." },
      authSource: "apikey",
    }));
    expect(claimCampaignDraft).toHaveBeenCalledWith(SUB, "C9", {
      campaignId: "K1",
      placeholderSlug: "campaign-draft-k1",
      slug: "building-with-acme",
      title: "Building with Acme",
      contentMarkdown: "The post.",
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ content_id: "C9", slug: "building-with-acme", campaign_id: "K1" });
  });

  test("POST /content/:contentId/claim-draft passes a lost claim through as a 409 and validates its body", async () => {
    const { ConflictError } = await import("../services/errors.mjs");
    const body = { campaign_id: "K1", slug: "my-post", title: "Mine", content_markdown: "Body." };
    claimCampaignDraft.mockRejectedValue(new ConflictError("taken"));
    await expect(routes["POST /content/:contentId/claim-draft"](ctx({ params: { contentId: "C9" }, body })))
      .rejects.toMatchObject({ statusCode: 409 });

    const claim = (over) => routes["POST /content/:contentId/claim-draft"](ctx({ params: { contentId: "C9" }, body: { ...body, ...over } }));
    await expect(claim({ campaign_id: undefined })).rejects.toThrow(/campaign_id/);
    await expect(claim({ content_markdown: "  " })).rejects.toThrow(/content_markdown/);
    await expect(claim({ slug: "campaign-draft-k2" })).rejects.toThrow(/reserved/);
  });

  test("POST /content refuses a slug in the reserved campaign-draft namespace", async () => {
    await expect(routes["POST /content"](ctx({
      body: { type: "blog", source: "owned", status: "draft", title: "x", slug: "campaign-draft-k1", content_markdown: "Body." },
    }))).rejects.toThrow(/reserved/);
  });

  test("PATCH refuses to move an ordinary record into the reserved slug namespace", async () => {
    getContent.mockResolvedValue({ contentId: "C1", slug: "my-post", title: "Mine", tags: [] });
    await expect(routes["PATCH /content/:contentId"](
      ctx({ params: { contentId: "C1" }, body: { slug: "campaign-draft-k1", title: "Mine" } }),
    )).rejects.toThrow(/reserved/);
    expect(updateContent).not.toHaveBeenCalled();
  });

  test("PATCH refuses to rename one placeholder to another placeholder's slug", async () => {
    getContent.mockResolvedValue({ contentId: "C1", slug: "campaign-draft-k1", campaignId: "K1", tags: [] });
    await expect(routes["PATCH /content/:contentId"](
      ctx({ params: { contentId: "C1" }, body: { slug: "campaign-draft-k2" } }),
    )).rejects.toThrow(/reserved/);
    expect(updateContent).not.toHaveBeenCalled();
  });

  test("PATCH lets a placeholder echo its own reserved slug and never writes it", async () => {
    const row = { contentId: "C1", slug: "campaign-draft-k1", campaignId: "K1", title: "Acme", tags: [] };
    getContent.mockResolvedValue(row);
    updateContent.mockResolvedValue({ ...row, title: "Acme launch" });
    const res = await routes["PATCH /content/:contentId"](
      ctx({ params: { contentId: "C1" }, body: { slug: "campaign-draft-k1", title: "Acme launch" } }),
    );
    expect(res.statusCode).toBe(200);
    expect(updateContent).toHaveBeenCalledWith(SUB, "C1", { title: "Acme launch" });

    updateContent.mockClear();
    const echo = await routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: { slug: "campaign-draft-k1" } }));
    expect(echo.statusCode).toBe(200);
    expect(updateContent).not.toHaveBeenCalled();
  });

  test("GET /content/by-slug/:slug resolves a slug to its content", async () => {
    findContentBySlug.mockResolvedValue({ contentId: "C1", slug: "my-post", title: "My Post", tags: [] });
    const res = await routes["GET /content/by-slug/:slug"](ctx({ params: { slug: "my-post" } }));
    expect(res.statusCode).toBe(200);
    expect(findContentBySlug).toHaveBeenCalledWith(SUB, "my-post");
    expect(JSON.parse(res.body).content_id).toBe("C1");
  });

  test("GET /content/by-slug/:slug 404s when no post has that slug", async () => {
    findContentBySlug.mockResolvedValue(null);
    await expect(routes["GET /content/by-slug/:slug"](ctx({ params: { slug: "missing" } }))).rejects.toMatchObject({ statusCode: 404 });
  });

  test("by-slug lookup works with an API key (publisher-scoped)", async () => {
    findContentBySlug.mockResolvedValue({ contentId: "C1", slug: "my-post", title: "My Post", tags: [] });
    const res = await routes["GET /content/by-slug/:slug"](ctx({ params: { slug: "my-post" }, authSource: "apikey" }));
    expect(res.statusCode).toBe(200);
  });

  test("PATCH /content/:contentId accepts an API key", async () => {
    updateContent.mockResolvedValue({ contentId: "C1", title: "Edited", tags: [] });
    const res = await routes["PATCH /content/:contentId"](
      ctx({ params: { contentId: "C1" }, body: { title: "Edited" }, authSource: "apikey" }),
    );
    expect(res.statusCode).toBe(200);
    expect(updateContent).toHaveBeenCalledWith(SUB, "C1", expect.objectContaining({ title: "Edited" }));
  });

  test("PATCH still rejects the Chrome extension (not a publisher)", async () => {
    await expect(
      routes["PATCH /content/:contentId"](ctx({ params: { contentId: "C1" }, body: { title: "x" }, authSource: "extension" })),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("GET /content forwards the slug filter", async () => {
    listContentByTenant.mockResolvedValue({ items: [], lastEvaluatedKey: undefined });
    await routes["GET /content"](ctx({ query: { slug: "my-post" } }));
    expect(listContentByTenant).toHaveBeenCalledWith(SUB, expect.objectContaining({ slug: "my-post" }));
  });
});
