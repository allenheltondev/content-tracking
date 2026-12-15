import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, TABLE_NAME } from "../services/ddb.mjs";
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
    ProjectionExpression: "campaignId, contentId, waiting, reviewerActivityAt, ownerSeenAt, lastReviewer",
    ScanIndexForward: false,
    Limit: limit,
    ExclusiveStartKey: exclusiveStartKey,
  }));
  return { items: result.Items ?? [], lastEvaluatedKey: result.LastEvaluatedKey };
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
  return { row, content, tenantId, campaignId, contentId, campaignName: campaign.name };
}

export async function saveReview({ row, tenantId, campaignId, contentId, content }, replacement) {
  const previous = row.revision++;
  row.updatedAt = new Date().toISOString();
  const writes = [
    { Put: {
      TableName: TABLE_NAME, Item: row,
      ConditionExpression: previous ? "revision = :previous" : "attribute_not_exists(sk)",
      ...(previous && { ExpressionAttributeValues: { ":previous": previous } }),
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
    throw new ConflictError("The draft or feedback changed. Refresh and try again.");
  }
}
