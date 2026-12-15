import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, TABLE_NAME } from "../services/ddb.mjs";
import { ConflictError } from "../services/errors.mjs";
import { contentKey, findContent } from "./content.mjs";

// A post's narration, kept as a `narration` map on the content item:
//   { status, trackId?, audioUrl?, publishedAt?, updatedAt }
// status is where the linked recording stands (recorded | enhanced |
// published). audioUrl/publishedAt describe the published file. They outlive
// the recording that made them, because the file stays public until another
// is published over it.

// Works out the narration a piece holds after one reported change. Returns
// { narration } to store, { narration: null } to remove it, or null when the
// change does not apply.
export function nextNarration(current, { trackId, status, audioUrl, occurredAt }) {
  // Events can arrive out of order; an older one never replaces a newer state.
  if (current?.updatedAt && current.updatedAt > occurredAt) return null;

  const published = current?.audioUrl
    ? { audioUrl: current.audioUrl, publishedAt: current.publishedAt }
    : {};

  if (status === "unlinked") {
    // Only the recording the piece is linked to can end the link.
    if (!current || current.trackId !== trackId) return null;
    if (!current.audioUrl) return { narration: null };
    return { narration: { status: "published", ...published, updatedAt: occurredAt } };
  }
  if (status === "published") {
    return { narration: { status, trackId, audioUrl, publishedAt: occurredAt, updatedAt: occurredAt } };
  }
  return { narration: { status, trackId, ...published, updatedAt: occurredAt } };
}

// Applies one change reported by the audio app. Returns "applied", "ignored"
// (stale, or from a recording the piece is not linked to) or "missing" (no
// such piece for this tenant). The write is conditional on the narration it
// was computed from, so two changes landing together cannot lose one: the
// loser throws ConflictError and the event is delivered again.
//
// updatedAt on the content itself is left alone. It guards the body against
// stale edits, and a narration change is not an edit.
export async function applyNarrationUpdate(tenantId, contentId, change) {
  const content = await findContent(tenantId, contentId, { consistent: true });
  if (!content) return "missing";

  const current = content.narration ?? null;
  const next = nextNarration(current, change);
  if (!next) return "ignored";

  const unchanged = current
    ? { expression: "#narration.#updatedAt = :previous", names: { "#updatedAt": "updatedAt" }, values: { ":previous": current.updatedAt } }
    : { expression: "attribute_not_exists(#narration)", names: {}, values: {} };
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: contentKey(tenantId, contentId),
      UpdateExpression: next.narration ? "SET #narration = :narration" : "REMOVE #narration",
      ConditionExpression: `attribute_exists(pk) AND ${unchanged.expression}`,
      ExpressionAttributeNames: { "#narration": "narration", ...unchanged.names },
      ...(next.narration || current
        ? { ExpressionAttributeValues: { ...(next.narration ? { ":narration": next.narration } : {}), ...unchanged.values } }
        : {}),
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      throw new ConflictError("The narration changed while this update was being applied");
    }
    throw err;
  }
  return "applied";
}
