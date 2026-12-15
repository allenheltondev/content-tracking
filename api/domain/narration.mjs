import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, TABLE_NAME } from "../services/ddb.mjs";
import { ConflictError } from "../services/errors.mjs";
import { contentKey, findContent } from "./content.mjs";
import { mergeNarration } from "../services/narration-state.mjs";

// Storage for a post's narration. The shape and the merge rules are in
// services/narration-state.mjs.

// Applies one change reported by the audio app. Returns "applied", "ignored"
// (stale or a repeat) or "missing" (no such piece for this tenant). The write
// is conditional on the version it was computed from, so two changes landing
// together cannot lose one: the loser throws ConflictError and the event is
// delivered again.
//
// updatedAt on the content itself is left alone. It guards the body against
// stale edits, and a narration change is not an edit.
export async function applyNarrationUpdate(tenantId, contentId, change) {
  const content = await findContent(tenantId, contentId, { consistent: true });
  if (!content) return "missing";

  const current = content.narration ?? null;
  const next = mergeNarration(current, change);
  if (!next) return "ignored";

  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: contentKey(tenantId, contentId),
      UpdateExpression: "SET #narration = :narration",
      ConditionExpression: current
        ? "attribute_exists(pk) AND #narration.#version = :previous"
        : "attribute_exists(pk) AND attribute_not_exists(#narration)",
      ExpressionAttributeNames: { "#narration": "narration", ...(current ? { "#version": "version" } : {}) },
      ExpressionAttributeValues: { ":narration": next, ...(current ? { ":previous": current.version } : {}) },
    }));
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      throw new ConflictError("The narration changed while this update was being applied");
    }
    throw err;
  }
  return "applied";
}
