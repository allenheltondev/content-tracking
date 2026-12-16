import {
  attachCampaign,
  claimCampaignDraft,
  createContent,
  deleteContent,
  detachCampaign,
  findContentBySlug,
  getContent,
  listContentByTenant,
  listContentStats,
  listPublishVariants,
  putPublishVariant,
  setPlatformLink,
  putStatsSnapshot,
  updateContent,
} from "../domain/content.mjs";
import { createCampaign, findCampaign } from "../domain/campaign.mjs";
import { buildCrosspostCopy, crosspostContent } from "../services/content-crosspost.mjs";
import { CROSSPOST_PLATFORM_KEYS } from "../services/crosspost-readiness.mjs";
import { formatCrosspostCopy, validateCrosspostPlatform, validateCrosspostRequest } from "../validation/blog.mjs";
import { requireCampaignId } from "../validation/common.mjs";
import { requireContentReaderTenantId, requirePublisherTenantId, requireTenantId } from "../services/identity.mjs";
import { withIdempotency } from "../services/idempotency.mjs";
import { decodeCursor, encodeCursor, parseLimit } from "../services/pagination.mjs";
import { emptyResponse, jsonResponse, parseBody } from "../services/http-handler.mjs";
import { BadRequestError, ConflictError, NotFoundError } from "../services/errors.mjs";
import { canonicalBaseFor } from "../services/canonical-url.mjs";
import { embedText } from "../services/embeddings.mjs";
import { queryContentChunks } from "../services/content-vectors.mjs";
import { answerContentQuestion } from "../services/bedrock/qa.mjs";
import { formatCampaign, validateCampaignCreate } from "../validation/campaign.mjs";
import {
  formatPublishVariant,
  formatStatsSnapshot,
  validatePlatform,
  validatePublishVariant,
  validateStatsUpdate,
} from "../validation/content-analytics.mjs";
import {
  formatContent,
  formatContentAnswer,
  formatContentSummary,
  campaignDraftSlug,
  formatDraftMatch,
  isReservedSlug,
  reservedSlugError,
  validateContentCreate,
  validateContentQuestion,
  validateContentUpdate,
  validateDraftClaim,
  validateDraftMatch,
} from "../validation/content.mjs";
import { findCampaignDraftFor } from "../services/draft-match.mjs";

// Content catalog CRUD. Every route resolves the tenant from the authorizer
// sub (requireTenantId) and passes it as the first argument to the domain,
// so reads/writes are confined to the caller's TENANT#{sub} partition.

// A content row may store its canonical as a site-relative path; the tenant's
// canonical base (profile → blog.canonical_base_url) turns it back into a
// usable URL on the way out. The lookup only happens for rows that actually
// store a path, so absolute canonicals cost nothing.
async function contentView(tenantId, row) {
  return formatContent(row, { canonicalBaseUrl: await canonicalBaseFor(tenantId, row) });
}

export function registerContentRoutes(app) {
  app.post("/content", withIdempotency(async ({ event }) => {
    // Publish endpoint — dashboard or API key (see requirePublisherTenantId).
    const tenantId = requirePublisherTenantId(event);
    const fields = validateContentCreate(parseBody(event));
    const item = await createContent(tenantId, fields);
    return jsonResponse(201, await contentView(tenantId, item));
  }));

  // POST /content/match-draft — which campaign draft, if any, a post from the
  // blog repo should fill. Every new campaign starts an empty draft; this lets
  // a CI hook find it. Reads only, so a retry just re-runs. The caller then
  // takes the draft with POST /content/{id}/claim-draft.
  // Publisher-scoped (dashboard OR API key). `match` is null when nothing
  // clearly fits, and the caller creates a new piece as before.
  app.post("/content/match-draft", async ({ event }) => {
    const tenantId = requirePublisherTenantId(event);
    const post = validateDraftMatch(parseBody(event));
    return jsonResponse(200, formatDraftMatch(await findCampaignDraftFor(tenantId, post)));
  });

  // POST /content/:contentId/claim-draft — the write half of match-draft: the
  // post takes over the campaign's empty draft, with its slug, title and body.
  // Atomic and conditional, so two posts that matched the same draft can't
  // both land on it. The loser gets a 409 and looks the post up again.
  app.post("/content/:contentId/claim-draft", withIdempotency(async ({ event, params }) => {
    const tenantId = requirePublisherTenantId(event);
    const claim = validateDraftClaim(parseBody(event));
    const claimed = await claimCampaignDraft(tenantId, params.contentId, {
      ...claim,
      placeholderSlug: campaignDraftSlug(claim.campaignId),
    });
    return jsonResponse(200, await contentView(tenantId, claimed));
  }));

  // POST /content/ask — RAG Q&A over the tenant's content catalog. Embeds the
  // question, retrieves the nearest chunks from the vector index (tenant-
  // scoped, optionally one piece or one type), and asks Bedrock to answer
  // grounded in them. Registered before /content/:contentId so the literal
  // path wins. Nothing is persisted; a retry just re-runs.
  app.post("/content/ask", async ({ event }) => {
    const tenantId = requireTenantId(event);
    const { question, topK, contentId, type } = validateContentQuestion(parseBody(event));

    const queryEmbedding = await embedText(question);
    const chunks = await queryContentChunks({ tenantId, queryEmbedding, topK, contentId, type });

    // No vectors matched (empty catalog or nothing relevant): answer plainly
    // without spending a Bedrock call.
    if (chunks.length === 0) {
      return jsonResponse(200, formatContentAnswer({
        answer: "I couldn't find anything in your content catalog relevant to that question.",
        confidence: "low",
        citations: [],
      }));
    }

    const { answer, sources_used, confidence } = await answerContentQuestion({ question, chunks });
    return jsonResponse(200, formatContentAnswer({
      answer,
      confidence: confidence ?? "low",
      citations: resolveCitations(sources_used, chunks),
    }));
  });

  // GET /content — the single content catalog. Content is the sole entity now,
  // so this is a straight paginated Query on the tenant's content, newest-first,
  // with optional type/source/status filters.
  app.get("/content", async ({ event }) => {
    const tenantId = requireContentReaderTenantId(event);
    const qs = event.queryStringParameters ?? {};
    const limit = parseLimit(qs.limit);
    const exclusiveStartKey = decodeCursor(qs.startKey);
    const { items, lastEvaluatedKey } = await listContentByTenant(tenantId, {
      limit,
      exclusiveStartKey,
      type: qs.type,
      source: qs.source,
      status: qs.status,
      slug: qs.slug,
    });
    const canonicalBaseUrl = await canonicalBaseFor(tenantId, items);
    return jsonResponse(200, {
      content: items.map((row) => formatContentSummary(row, { canonicalBaseUrl })),
      nextStartKey: encodeCursor(lastEvaluatedKey),
    });
  });

  // GET /content/by-slug/{slug} — resolve a slug to its content record (or 404).
  // Publisher-scoped (dashboard OR API key) so a CI hook can look up whether a
  // Hugo post already exists to decide create-vs-update. Registered before
  // /content/:contentId; the extra path segment means the two never collide.
  app.get("/content/by-slug/:slug", async ({ event, params }) => {
    const tenantId = requirePublisherTenantId(event);
    const item = await findContentBySlug(tenantId, params.slug);
    if (!item) {
      throw new NotFoundError("Content", `slug ${params.slug}`);
    }
    return jsonResponse(200, await contentView(tenantId, item));
  });

  app.get("/content/:contentId", async ({ event, params }) => {
    const tenantId = requireContentReaderTenantId(event);
    const content = await getContent(tenantId, params.contentId);
    return jsonResponse(200, await contentView(tenantId, content));
  });

  app.patch("/content/:contentId", async ({ event, params }) => {
    // Publisher-scoped (dashboard OR API key) so a CI hook can update a post's
    // body/metadata on push, the same auth surface that creates content.
    const tenantId = requirePublisherTenantId(event);
    const { contentId } = params;
    const fields = validateContentUpdate(parseBody(event));
    if (Object.keys(fields).length === 0) {
      throw new BadRequestError("request body must contain at least one updatable field");
    }

    // The campaign-draft slug namespace is reserved for placeholders. The
    // edit form echoes a placeholder's own slug back, which is fine and is
    // dropped as a no-op. No record may move into the namespace.
    if (isReservedSlug(fields.slug)) {
      const current = await getContent(tenantId, contentId);
      if (current.slug !== fields.slug) throw reservedSlugError();
      delete fields.slug;
      if (Object.keys(fields).length === 0) {
        return jsonResponse(200, await contentView(tenantId, current));
      }
    }

    // campaign_id owns a bidirectional 1:1 link (with a back-pointer on the
    // campaign row), so it flows through attach/detach rather than the generic
    // partial update. A null campaign_id clears the sponsorship.
    if (Object.prototype.hasOwnProperty.call(fields, "campaignId")) {
      const { campaignId, ...rest } = fields;
      let current = campaignId === null
        ? await detachCampaign(tenantId, contentId)
        : await attachCampaign(tenantId, contentId, campaignId);
      if (Object.keys(rest).length > 0) {
        current = await updateContent(tenantId, contentId, rest);
      }
      return jsonResponse(200, await contentView(tenantId, current));
    }

    const updated = await updateContent(tenantId, contentId, fields);
    return jsonResponse(200, await contentView(tenantId, updated));
  });

  app.delete("/content/:contentId", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    await deleteContent(tenantId, params.contentId);
    return emptyResponse(204);
  });

  // --- Sponsorship: the campaign that hangs off a content piece (1:1) -------

  // The attached campaign, or 404 for an unsponsored piece.
  app.get("/content/:contentId/campaign", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    const content = await getContent(tenantId, params.contentId);
    if (!content.campaignId) {
      throw new NotFoundError("Campaign", `attached to content ${params.contentId}`);
    }
    const campaign = await findCampaign(content.campaignId);
    if (!campaign) {
      throw new NotFoundError("Campaign", content.campaignId);
    }
    return jsonResponse(200, formatCampaign(campaign));
  });

  // Attach an existing campaign to this content piece.
  app.put("/content/:contentId/campaign", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    const campaignId = requireCampaignId(parseBody(event).campaign_id);
    const content = await attachCampaign(tenantId, params.contentId, campaignId);
    return jsonResponse(200, await contentView(tenantId, content));
  });

  // Create a campaign and attach it in one step (create content → sponsor it).
  app.post("/content/:contentId/campaign", withIdempotency(async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    const { contentId } = params;

    // Pre-check the content is unsponsored so a create+attach conflict can't
    // leave an orphaned campaign behind.
    const content = await getContent(tenantId, contentId);
    if (content.campaignId) {
      throw new ConflictError(`Content ${contentId} already has a campaign attached`);
    }

    const fields = validateCampaignCreate(parseBody(event));
    // Stamp the owner so the campaign is tenant-scoped from creation; the
    // content↔campaign guard enforces ownership on subsequent attaches.
    const campaign = await createCampaign({ ...fields, tenantId });
    await attachCampaign(tenantId, contentId, campaign.campaignId);
    return jsonResponse(201, formatCampaign({ ...campaign, contentId }));
  }));

  // Detach the sponsorship, leaving an unsponsored piece. The campaign itself
  // survives — it just loses its content back-pointer.
  app.delete("/content/:contentId/campaign", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    await detachCampaign(tenantId, params.contentId);
    return emptyResponse(204);
  });

  // --- Publishing + analytics (works for any piece, sponsored or not) -------

  // Record where a piece was published (one row per platform; re-posting the
  // same platform updates it). Independent of the campaign machinery, so an
  // unsponsored piece can track its own distribution.
  app.post("/content/:contentId/publish", withIdempotency(async ({ event, params }) => {
    const tenantId = requirePublisherTenantId(event);
    await getContent(tenantId, params.contentId); // 404 if the piece is gone
    const { platform, ...fields } = validatePublishVariant(parseBody(event));
    const item = await putPublishVariant(tenantId, params.contentId, platform, fields);
    // A copy the author posted by hand on a cross-post platform is the same
    // fact as one we posted for them, so record it the same way: the variant
    // above is what the duplicate guard reads (so "Cross-post for me" won't
    // post a second copy), and the link is what cross-link rewriting reads.
    // Other platforms (youtube, linkedin…) are just distribution tracking.
    if (fields.url && CROSSPOST_PLATFORM_KEYS.includes(platform)) {
      await setPlatformLink(tenantId, params.contentId, platform, fields.url);
    }
    return jsonResponse(201, formatPublishVariant(item));
  }));

  app.get("/content/:contentId/publish", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    const variants = await listPublishVariants(tenantId, params.contentId);
    return jsonResponse(200, {
      content_id: params.contentId,
      publish_variants: variants
        .map(formatPublishVariant)
        .sort((a, b) => a.platform.localeCompare(b.platform)),
    });
  });

  // Record a metric snapshot for one platform on the current UTC day (same-day
  // writes overwrite). The analogue of the campaign social-post analytics PUT,
  // but for a piece of content's own performance.
  app.put("/content/:contentId/stats/:platform", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    await getContent(tenantId, params.contentId); // 404 so stats can't orphan
    const platform = validatePlatform(params.platform);
    const { metrics, capturedAt } = validateStatsUpdate(parseBody(event));
    const date = (capturedAt ? new Date(capturedAt) : new Date()).toISOString().slice(0, 10);
    const item = await putStatsSnapshot(tenantId, params.contentId, platform, date, {
      metrics,
      ...(capturedAt ? { capturedAt } : {}),
    });
    return jsonResponse(200, formatStatsSnapshot(item));
  });

  // Cross-post a piece of content to dev.to / Medium / Hashnode. Unlike the
  // legacy /blogs crosspost (a durable, staggerable function that reads the Blog
  // entity), this publishes synchronously off the Content row so content-native
  // pieces — which have no Blog row — can cross-post too. Each successful
  // publish is recorded as a publish variant, so it flows into content
  // analytics. Platforms already published (a variant with a url exists) are
  // skipped so a re-invoke can't create duplicate posts.
  app.post("/content/:contentId/crosspost", withIdempotency(async ({ event, params }) => {
    const tenantId = requirePublisherTenantId(event);
    const { contentId } = params;
    const content = await getContent(tenantId, contentId);
    const { platforms } = validateCrosspostRequest(parseBody(event));

    const results = await crosspostContent({ tenantId, content, platforms });

    return jsonResponse(200, { content_id: contentId, results });
  }));

  // The copy of a piece as one platform would receive it, for posting by hand.
  // Read-only: nothing is published and no platform is called.
  app.get("/content/:contentId/crosspost/:platform", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    const platform = validateCrosspostPlatform(params.platform);
    const content = await getContent(tenantId, params.contentId);
    const copy = await buildCrosspostCopy({ tenantId, content, platform });
    return jsonResponse(200, formatCrosspostCopy(params.contentId, copy));
  });

  // Combined analytics read: where the piece is published plus its per-platform
  // daily metric series, so the content detail page can chart performance.
  app.get("/content/:contentId/analytics", async ({ event, params }) => {
    const tenantId = requireTenantId(event);
    const [variants, stats] = await Promise.all([
      listPublishVariants(tenantId, params.contentId),
      listContentStats(tenantId, params.contentId),
    ]);

    const byPlatform = new Map();
    for (const s of stats) {
      if (!byPlatform.has(s.platform)) byPlatform.set(s.platform, []);
      byPlatform.get(s.platform).push(formatStatsSnapshot(s));
    }

    return jsonResponse(200, {
      content_id: params.contentId,
      publish_variants: variants
        .map(formatPublishVariant)
        .sort((a, b) => a.platform.localeCompare(b.platform)),
      stats: [...byPlatform.entries()]
        .map(([platform, snapshots]) => ({
          platform,
          snapshots: snapshots.sort((a, b) => a.date.localeCompare(b.date)),
        }))
        .sort((a, b) => a.platform.localeCompare(b.platform)),
    });
  });
}

// Maps the model's 1-based source_used numbers back to the pieces they point
// at, deduped to one citation per piece of content (the same piece can
// contribute several chunks). Out-of-range numbers are ignored so a stray
// index can't crash the response.
function resolveCitations(sourcesUsed, chunks) {
  const seen = new Set();
  const citations = [];
  for (const n of sourcesUsed ?? []) {
    const chunk = chunks[n - 1];
    if (!chunk || !chunk.contentId || seen.has(chunk.contentId)) continue;
    seen.add(chunk.contentId);
    citations.push({ contentId: chunk.contentId, title: chunk.title, slug: chunk.slug, type: chunk.type });
  }
  return citations;
}