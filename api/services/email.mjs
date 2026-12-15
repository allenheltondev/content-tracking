import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { logger } from "./logger.mjs";

// Sends a transactional email through newsletter-service, which owns SES and
// the verified senders. Transport is a "Send Email v2" event on the default
// EventBridge bus. newsletter-service's rule matches on its own source name,
// so the event carries that source, and the sender is the default sender of
// the newsletter tenant named in EMAIL_TENANT_ID.
//
// Off unless EMAIL_TENANT_ID is set ("none" or empty disables it). Best
// effort: an email must never fail or change the outcome of the request that
// caused it, so every error is logged and swallowed.

const SOURCE = "newsletter-service";
const DETAIL_TYPE = "Send Email v2";
const BUS_NAME = process.env.EMAIL_EVENT_BUS_NAME || "default";

function emailTenantId() {
  const value = (process.env.EMAIL_TENANT_ID ?? "").trim();
  return value && value !== "none" ? value : null;
}

let client;
function getClient() {
  if (!client) client = new EventBridgeClient();
  return client;
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

// Returns true when the event was accepted by the bus.
export async function sendEmail({ to, subject, html }) {
  const tenantId = emailTenantId();
  if (!tenantId || !to) return false;
  try {
    const result = await getClient().send(new PutEventsCommand({
      Entries: [{
        EventBusName: BUS_NAME,
        Source: SOURCE,
        DetailType: DETAIL_TYPE,
        Detail: JSON.stringify({ tenantId, to: { email: to }, subject, html }),
      }],
    }));
    if (result.FailedEntryCount) {
      logger.warn("email event rejected", { error: result.Entries?.[0]?.ErrorCode });
      return false;
    }
    return true;
  } catch (err) {
    logger.warn("email event failed", { error: err.message });
    return false;
  }
}
