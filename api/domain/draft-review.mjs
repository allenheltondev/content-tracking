import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, isConditionalCheckFailed, TABLE_NAME } from "../services/ddb.mjs";
import { ConflictError, NotFoundError } from "../services/errors.mjs";
import { tenantPartition } from "./blog.mjs";
import { campaignKey } from "./campaign.mjs";
import { contentKey, findContent } from "./content.mjs";

function reviewKey(tenantId, campaignId, contentId) {
  return { pk: tenantPartition(tenantId), sk: `CONTENT#${contentId}#DRAFTREVIEW#${campaignId}` };
}

// Reviews with reviewer feedback the creator has not dealt with yet. The
// index attributes are only on a review while that is true, so this
// partition holds nothing else.
export function reviewAttentionPartition(tenantId) {
  return `${tenantPartition(tenantId)}#REVIEWATTENTION`;
}

export async function listReviewsNeedingAttention(tenantId, { limit, exclusiveStartKey } = {}) {
  const result = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: "GSI1",
    KeyConditionExpression: "gsi1pk = :pk",
    ExpressionAttributeValues: { ":pk": reviewAttentionPartition(tenantId) },
    ProjectionExpression: "campaignId, contentId, waiting, reviewerActivityAt, reviewerRevision, seenRevision, lastReviewer",
    ScanIndexForward: false,
    Limit: limit,
    ExclusiveStartKey: exclusiveStartKey,
  }));
  return { items: result.Items ?? [], lastEvaluatedKey: result.LastEvaluatedKey };
}

// Records that the creator has seen reviewer feedback up to `seen`. This is
// the creator opening a page, so it must never get in the way of a real
// write: it leaves `revision` alone and touches only its own attributes.
// When that was the last thing keeping the review in the attention list, the
// index attributes go in the same write. The conditions make a late or
// repeated acknowledgement a no-op and keep feedback newer than `seen` unseen.
//
// A write that loaded the row before this cannot put its stale copy back
// over it: saveReview conditions on the acknowledgement it loaded, and
// changeReview repeats the write on top of the new one.
export async function acknowledgeReview({ tenantId, campaignId, contentId }, seen, notifyEmail) {
  const base = {
    TableName: TABLE_NAME,
    Key: reviewKey(tenantId, campaignId, contentId),
    ExpressionAttributeValues: { ":seen": seen, ...(notifyEmail && { ":email": notifyEmail }) },
  };
  const set = `SET seenRevision = :seen${notifyEmail ? ", notifyEmail = :email" : ""}`;
  const newer = "(attribute_not_exists(seenRevision) OR seenRevision < :seen)";
  const attempts = [
    {
      UpdateExpression: `${set} REMOVE gsi1pk, gsi1sk`,
      ConditionExpression: `reviewerRevision = :seen AND waiting = :none AND ${newer}`,
      ExpressionAttributeValues: { ...base.ExpressionAttributeValues, ":none": 0 },
    },
    { UpdateExpression: set, ConditionExpression: `reviewerRevision >= :seen AND ${newer}` },
  ];
  for (const attempt of attempts) {
    try {
      await ddb.send(new UpdateCommand({ ...base, ...attempt }));
      return;
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }
}

async function read(Key) {
  return (await ddb.send(new GetCommand({ TableName: TABLE_NAME, Key, ConsistentRead: true }))).Item;
}

// Bind sharing to the specific linked piece. Relinking must never expose another draft.
export async function loadReview(campaignId, owner, token) {
  const campaign = await read(campaignKey(campaignId));
  const { tenantId, contentId } = campaign ?? {};
  const missing = new NotFoundError("Draft review", campaignId);
  if (!tenantId || !contentId || (owner && owner !== tenantId)) throw missing;
  const key = reviewKey(tenantId, campaignId, contentId);
  const row = await read(key) ?? {
    ...key, entity: "DraftReview", revision: 0, posts: [], threads: [],
  };
  if (!owner && (!token || row.token !== token || row.expires <= Date.now())) throw missing;
  const content = await findContent(tenantId, contentId, { consistent: true });
  if (content?.campaignId !== campaignId) throw missing;
  // Detachment rotates the epoch on the content in the same write that
  // removes the campaign. Even reattaching the same pair cannot restore access.
  if ((row.linkEpoch ?? null) !== (content.reviewEpoch ?? null)) {
    if (!owner) throw missing;
    delete row.token;
    delete row.expires;
  }
  // seenRevision as stored, before the service changes the row. saveReview
  // conditions on it so an acknowledgement in between is not overwritten.
  return { row, content, tenantId, campaignId, contentId, campaignName: campaign.name, seenAtLoad: row.seenRevision };
}

// The write lost to nothing but an acknowledgement (acknowledgeReview), which
// leaves the revision alone. The same request is safe to apply again on top.
export class AcknowledgedMeanwhile extends ConflictError {}

export async function saveReview({ row, tenantId, campaignId, contentId, content, seenAtLoad }, replacement) {
  const previous = row.revision++;
  row.updatedAt = new Date().toISOString();
  // The Put replaces the whole row, so it also requires the acknowledgement
  // it loaded: seenRevision and notifyEmail written since would be lost.
  const acknowledged = seenAtLoad === undefined ? "attribute_not_exists(seenRevision)" : "seenRevision = :seen";
  const writes = [
    { Put: {
      TableName: TABLE_NAME, Item: row,
      ConditionExpression: previous ? `revision = :previous AND ${acknowledged}` : "attribute_not_exists(sk)",
      ...(previous && { ExpressionAttributeValues: {
        ":previous": previous, ...(seenAtLoad !== undefined && { ":seen": seenAtLoad }),
      } }),
    } },
    { ConditionCheck: {
      TableName: TABLE_NAME, Key: campaignKey(campaignId),
      ConditionExpression: "tenantId = :tenant AND contentId = :piece",
      ExpressionAttributeValues: { ":tenant": tenantId, ":piece": contentId },
    } },
  ];
  const guard = {
    TableName: TABLE_NAME, Key: contentKey(tenantId, contentId),
    ConditionExpression: "campaignId = :campaign AND updatedAt = :version",
    ExpressionAttributeValues: { ":campaign": campaignId, ":version": content.updatedAt },
  };
  if (replacement !== undefined) {
    guard.UpdateExpression = "SET contentMarkdown = :body, updatedAt = :now";
    Object.assign(guard.ExpressionAttributeValues, { ":body": replacement, ":now": row.updatedAt });
    writes.push({ Update: guard });
  } else {
    writes.push({ ConditionCheck: guard });
  }
  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
  } catch (err) {
    if (err.name !== "TransactionCanceledException") throw err;
    const message = "The draft or feedback changed. Refresh and try again.";
    const current = previous ? await read(reviewKey(tenantId, campaignId, contentId)) : undefined;
    if (current?.revision === previous && current.seenRevision !== seenAtLoad) {
      throw new AcknowledgedMeanwhile(message);
    }
    throw new ConflictError(message);
  }
}
