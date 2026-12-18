import { emptyResponse, jsonResponse, parseBody } from "../services/http-handler.mjs";
import { withIdempotency } from "../services/idempotency.mjs";
import {
  formatSocialPost,
  validateAnalyticsUpdate,
  validateSocialPostCreate,
  validateSocialPostUpdate,
} from "../validation/social-post.mjs";
import {
  createSocialPost,
  deleteSocialPost,
  listActiveCampaignSocialPosts,
  listSocialPostSnapshots,
  listSocialPosts,
  updateSocialPost,
  updateSocialPostAnalytics,
} from "../domain/social-post.mjs";
import { assertCampaignOwned } from "../domain/campaign.mjs";
import { requireTenantId, resolveTenantId } from "../services/identity.mjs";

export function registerSocialPostRoutes(app) {
  app.post("/campaigns/:campaignId/social-posts", withIdempotency(async ({ event, params }) => {
    const { campaignId } = params;
    const tenantId = requireTenantId(event);
    await assertCampaignOwned(campaignId, tenantId);
    const fields = validateSocialPostCreate(parseBody(event));
    const item = await createSocialPost(campaignId, fields);
    return jsonResponse(201, formatSocialPost(item));
  }));

  app.get("/campaigns/:campaignId/social-posts", async ({ event, params }) => {
    const { campaignId } = params;
    const tenantId = requireTenantId(event);
    await assertCampaignOwned(campaignId, tenantId);
    // ?drafts=true adds the posts that are written but not yet published.
    const drafts = event.queryStringParameters?.drafts === "true";
    const items = await listSocialPosts(campaignId, { drafts });
    return jsonResponse(200, {
      campaign_id: campaignId,
      social_posts: items
        .map(formatSocialPost)
        .sort((a, b) => a.created_at.localeCompare(b.created_at)),
    });
  });

  // PUT .../analytics — the Chrome extension's write path. Replaces the
  // post's metrics and stamps `last_fetched` server-side. The extension
  // authenticates with a pairing token (authSource="extension"), so resolve
  // the tenant from EITHER auth path — requireTenantId's cognito-only gate
  // would reject the extension and 401 every captured metric write.
  app.put("/campaigns/:campaignId/social-posts/:postId/analytics", async ({ event, params }) => {
    const { campaignId, postId } = params;
    const tenantId = resolveTenantId(event);
    await assertCampaignOwned(campaignId, tenantId);
    const fields = validateAnalyticsUpdate(parseBody(event));
    const updated = await updateSocialPostAnalytics(campaignId, postId, fields);
    return jsonResponse(200, formatSocialPost(updated));
  });

  // Per-day engagement history. Each snapshot is the final analytics map
  // recorded for the post on that calendar day (UTC). Used by the campaign
  // analytics UI to plot daily series.
  app.get("/campaigns/:campaignId/social-posts/:postId/snapshots", async ({ event, params }) => {
    const { campaignId, postId } = params;
    const tenantId = requireTenantId(event);
    await assertCampaignOwned(campaignId, tenantId);
    const snapshots = await listSocialPostSnapshots(campaignId, postId);
    return jsonResponse(200, {
      campaign_id: campaignId,
      post_id: postId,
      snapshots: snapshots.map((s) => ({
        snapshot_date: s.snapshotDate,
        metrics: s.metrics,
        captured_at: s.capturedAt ?? null,
        recorded_at: s.recordedAt,
      })),
    });
  });

  // Edits a post's wording, or adds the live url that takes a draft live.
  app.patch("/campaigns/:campaignId/social-posts/:postId", async ({ event, params }) => {
    const { campaignId, postId } = params;
    const tenantId = requireTenantId(event);
    await assertCampaignOwned(campaignId, tenantId);
    const fields = validateSocialPostUpdate(parseBody(event));
    return jsonResponse(200, formatSocialPost(await updateSocialPost(campaignId, postId, fields)));
  });

  app.delete("/campaigns/:campaignId/social-posts/:postId", async ({ event, params }) => {
    const { campaignId, postId } = params;
    const tenantId = requireTenantId(event);
    await assertCampaignOwned(campaignId, tenantId);
    await deleteSocialPost(campaignId, postId);
    return emptyResponse(204);
  });

  // Feed for the extension: every social post under a currently-active
  // campaign, with the campaign name for display and the current metrics
  // so the extension can skip re-writing unchanged numbers.
  app.get("/social-posts/active", async ({ event }) => {
    const tenantId = resolveTenantId(event);
    const rows = await listActiveCampaignSocialPosts(tenantId);
    return jsonResponse(200, {
      social_posts: rows.map(({ campaign, post }) => ({
        campaign_id: campaign.campaignId,
        campaign_name: campaign.name,
        ...formatSocialPost(post),
      })),
    });
  });
}