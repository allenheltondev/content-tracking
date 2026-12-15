import { registerDraftReviewRoutes } from "./routes/draft-review.mjs";
import { Router } from "@aws-lambda-powertools/event-handler/http";
import { registerVendorRoutes } from "./routes/vendors.mjs";
import { registerCampaignRoutes } from "./routes/campaigns.mjs";
import { registerLinkRoutes } from "./routes/links.mjs";
import { registerSocialPostRoutes } from "./routes/social-posts.mjs";
import { registerContentPostRoutes } from "./routes/content-posts.mjs";
import { registerContentRecommendationRoutes } from "./routes/content-recommendations.mjs";
import { registerMonitoringRoutes } from "./routes/monitoring.mjs";
import { registerAnalyticsRoutes } from "./routes/analytics.mjs";
import { registerWebAnalyticsRoutes } from "./routes/web-analytics.mjs";
import { registerPayoutRoutes } from "./routes/payout.mjs";
import { registerRevenueRoutes } from "./routes/revenue.mjs";
import { registerInsightsRoutes } from "./routes/insights.mjs";
import { registerVendorReportRoutes } from "./routes/vendor-reports.mjs";
import { registerCampaignReportRoutes } from "./routes/campaign-reports.mjs";
import { registerProfileRoutes } from "./routes/profile.mjs";
import { registerCrosspostSettingsRoutes } from "./routes/crosspost-settings.mjs";
import { registerMediaKitRoutes } from "./routes/media-kit.mjs";
import { registerMediaKitPublishRoutes } from "./routes/media-kit-publish.mjs";
import { registerExtensionPairingRoutes } from "./routes/extension-pairings.mjs";
import { registerApiKeyRoutes } from "./routes/api-keys.mjs";
import { registerBlogRoutes } from "./routes/blogs.mjs";
import { registerContentRoutes } from "./routes/content.mjs";
import { registerContentReviewRoutes } from "./routes/content-review.mjs";
import { registerVoiceRoutes } from "./routes/voice.mjs";
import { registerFeedRoutes } from "./routes/feeds.mjs";
import { registerAgentRoutes } from "./routes/agent.mjs";
import { logger } from "./services/logger.mjs";
import { jsonResponse, requestLogPath } from "./services/http-handler.mjs";
import { ApiError } from "./services/errors.mjs";

export const app = new Router();

registerVendorRoutes(app);
registerCampaignRoutes(app);
registerLinkRoutes(app);
registerSocialPostRoutes(app);
registerContentPostRoutes(app);
registerContentRecommendationRoutes(app);
registerMonitoringRoutes(app);
registerAnalyticsRoutes(app);
registerWebAnalyticsRoutes(app);
registerPayoutRoutes(app);
registerRevenueRoutes(app);
registerInsightsRoutes(app);
registerVendorReportRoutes(app);
registerCampaignReportRoutes(app);
registerDraftReviewRoutes(app);
registerProfileRoutes(app);
registerCrosspostSettingsRoutes(app);
registerMediaKitRoutes(app);
registerMediaKitPublishRoutes(app);
registerExtensionPairingRoutes(app);
registerApiKeyRoutes(app);
registerBlogRoutes(app);
registerContentRoutes(app);
registerContentReviewRoutes(app);
registerVoiceRoutes(app);
registerFeedRoutes(app);
registerAgentRoutes(app);

// Powertools stores this under its own NotFoundError in the same error
// registry as errorHandler below, so it is invoked as (error, requestContext)
// — not with the ({ event }) shape a route handler receives. Reading `event`
// off the error instead of the context threw a TypeError here, and the Router
// swallows a throwing error handler into its built-in 500
// ({"statusCode":500,"error":"Internal Server Error",...}) — so an unmatched
// path answered with an opaque 500 and the warn below never reached
// CloudWatch. Callers that branch on 404 (the Hugo action's by-slug upsert)
// treated that as fatal.
app.notFound((_err, { event }) => {
  const method = event?.httpMethod || event?.requestContext?.http?.method;
  const path = requestLogPath(event);
  logger.warn("Route not matched", { method, path });
  return jsonResponse(404, { message: `No route registered for ${method} ${path}` });
});

// The Powertools Router catches handler errors inside its own #resolve
// and otherwise only logs them at debug level. Without this handler,
// thrown errors silently become a default 500 with nothing in
// CloudWatch.
app.errorHandler(Error, (err, { event }) => {
  const method = event?.httpMethod || event?.requestContext?.http?.method;
  const path = requestLogPath(event);

  if (err instanceof ApiError) {
    logger.warn("handler mapped error", {
      method,
      path,
      statusCode: err.statusCode,
      code: err.code,
      message: err.message,
    });
    return jsonResponse(err.statusCode, { message: err.message, code: err.code });
  }

  logger.error("handler unhandled error", {
    method,
    path,
    errorName: err?.name,
    error: err?.message,
    stack: err?.stack,
    causeChain: serializeCauseChain(err),
  });
  return jsonResponse(500, { message: "Internal server error" });
});

// Walks Error.cause links so wrapping errors (Powertools idempotency,
// AWS SDK middleware, etc.) don't bury the real failure. Capped at 5
// levels so a circular cause can't blow up the log line.
function serializeCauseChain(err) {
  const chain = [];
  let current = err?.cause;
  for (let i = 0; i < 5 && current; i++) {
    chain.push({
      name: current?.name,
      message: current?.message,
      code: current?.code ?? current?.$metadata?.httpStatusCode,
      stack: current?.stack,
    });
    current = current?.cause;
  }
  return chain.length > 0 ? chain : undefined;
}
