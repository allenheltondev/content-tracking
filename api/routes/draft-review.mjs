import { requireTenantId } from "../services/identity.mjs";
import { requireCampaignId } from "../validation/common.mjs";
import { jsonResponse, emptyResponse, parseBody } from "../services/http-handler.mjs";
import { readReview, changeReview } from "../services/draft-review.mjs";

export function registerDraftReviewRoutes(app) {
  for (const shared of [false, true]) {
    const path = shared ? "/public/reviews/:campaignId" : "/campaigns/:campaignId/review";
    const access = ({ event, params }) => ({
      campaignId: requireCampaignId(params.campaignId),
      ...(shared ? { token: Object.entries(event.headers ?? {}).find(([key]) => key.toLowerCase() === "x-review-token")?.[1] } : { owner: requireTenantId(event) }),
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
}
