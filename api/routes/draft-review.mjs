import { callerEmail, requireTenantId } from "../services/identity.mjs";
import { requireCampaignId } from "../validation/common.mjs";
import { jsonResponse, emptyResponse, parseBody } from "../services/http-handler.mjs";
import { readReview, changeReview } from "../services/draft-review.mjs";
import { listReviewsNeedingAttention } from "../domain/draft-review.mjs";
import { formatReviewAttention } from "../validation/draft-review.mjs";
import { decodeCursor, encodeCursor, parseLimit } from "../services/pagination.mjs";

export function registerDraftReviewRoutes(app) {
  for (const shared of [false, true]) {
    const path = shared ? "/public/reviews/:campaignId" : "/campaigns/:campaignId/review";
    const access = ({ event, params }) => ({
      campaignId: requireCampaignId(params.campaignId),
      ...(shared ? { token: Object.entries(event.headers ?? {}).find(([key]) => key.toLowerCase() === "x-review-token")?.[1] } : { owner: requireTenantId(event), ownerEmail: callerEmail(event) }),
    });
    app.get(path, async ctx => {
      const response = jsonResponse(200, await readReview(access(ctx)));
      response.headers = { ...response.headers, "Cache-Control": "no-store" };
      return response;
    });
    app.put(path, async ctx => {
      await changeReview(access(ctx), parseBody(ctx.event));
      return emptyResponse(204);
    });
  }

  // The creator's reviews with feedback waiting on them, newest first.
  app.get("/reviews/attention", async ({ event }) => {
    const tenantId = requireTenantId(event);
    const qs = event.queryStringParameters ?? {};
    const { items, lastEvaluatedKey } = await listReviewsNeedingAttention(tenantId, {
      limit: parseLimit(qs.limit, { defaultValue: 50, max: 100 }),
      exclusiveStartKey: decodeCursor(qs.startKey),
    });
    return jsonResponse(200, {
      reviews: items.map(formatReviewAttention),
      nextStartKey: encodeCursor(lastEvaluatedKey),
    });
  });
}
