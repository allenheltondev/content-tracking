import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb, isConditionalCheckFailed, TABLE_NAME } from "../services/ddb.mjs";
import { ConflictError, NotFoundError } from "../services/errors.mjs";
import { tenantPartition } from "./blog.mjs";
import { campaignKey } from "./campaign.mjs";
import { contentKey, findContent } from "./content.mjs";
import { listSocialPosts, socialPostKey } from "./social-post.mjs";

const PLATFORM_TITLES = { twitter: "X", linkedin: "LinkedIn", instagram: "Instagram", bluesky: "Bluesky" };

// The campaign's social posts that have wording, as the review shows them.
// `stored` is the record as read, which saveReview compares against. A post
// the review held itself before social posts kept their own wording has no
// record yet (`stored` undefined); the next save gives it one.
function reviewPosts(row, socialPosts) {
  const posts = socialPosts
    .filter((post) => typeof post.text === "string")
    .sort((a, b) => a.postId.localeCompare(b.postId))
    .map((post) => ({
      id: post.postId,
      title: post.title ?? PLATFORM_TITLES[post.platform] ?? "Social post",
      text: post.text,
      url: post.url ?? null,
      stored: post,
    }));
  const known = new Set(socialPosts.map((post) => post.postId));
  return [...posts, ...(row.posts ?? []).filter((post) => !known.has(post.id)).map((post) => ({ ...post, url: null }))];
}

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
  const posts = reviewPosts(row, await listSocialPosts(campaignId, { drafts: true, consistent: true }));
  // seenRevision as stored, before the service changes the row. saveReview
  // conditions on it so an acknowledgement in between is not overwritten.
  return {
    row, content, tenantId, campaignId, contentId, campaignName: campaign.name, seenAtLoad: row.seenRevision,
    posts, removedPosts: [],
  };
}

// The write lost to nothing but an acknowledgement (acknowledgeReview), which
// leaves the revision alone. The same request is safe to apply again on top.
export class AcknowledgedMeanwhile extends ConflictError {}

// A transaction holds at most 100 actions. Three are the review, the campaign
// and the content.
const MAX_SOCIAL_WRITES = 97;

// The condition that a social post still reads as it did when the review
// loaded it. Title and platform are part of it because the version feedback
// is tied to hashes the shown title, and a missing title falls back to the
// platform's name. `url` adds whether it was live, for a write that depends on it.
function asLoaded(stored, { url = false } = {}) {
  const names = { "#text": "text" };
  const values = { ":loaded": stored.text };
  const parts = ["attribute_exists(sk)", "#text = :loaded"];
  for (const field of ["title", "platform"]) {
    names[`#${field}`] = field;
    if (stored[field] === undefined) parts.push(`attribute_not_exists(#${field})`);
    else {
      parts.push(`#${field} = :loaded_${field}`);
      values[`:loaded_${field}`] = stored[field];
    }
  }
  if (url) {
    names["#url"] = "url";
    parts.push(stored.url ? "attribute_exists(#url)" : "attribute_not_exists(#url)");
  }
  return { ConditionExpression: parts.join(" AND "), ExpressionAttributeNames: names, ExpressionAttributeValues: values };
}

// The social post records this save changes, written in the same transaction
// as the review. A post the review changes, or holds feedback on, is also
// checked to still read as it did, so feedback is never saved against wording
// that changed elsewhere meanwhile. A post with no feedback and no change is
// left out: nothing in the review depends on it.
function socialPostWrites(campaignId, row, posts, removedPosts, now) {
  const withFeedback = new Set([...(row.threads ?? []), ...(row.approvals ?? [])].map((f) => f.draftId));
  const writes = [];
  for (const post of posts) {
    const Key = socialPostKey(campaignId, post.id);
    if (!post.stored) {
      writes.push({ Put: {
        TableName: TABLE_NAME,
        Item: { ...Key, entity: "SocialPost", campaignId, postId: post.id, title: post.title, text: post.text, createdAt: now },
        ConditionExpression: "attribute_not_exists(sk)",
      } });
      continue;
    }
    const guard = { TableName: TABLE_NAME, Key, ...asLoaded(post.stored) };
    const titleChanged = post.title !== (post.stored.title ?? reviewPosts({}, [post.stored])[0].title);
    if (post.text === post.stored.text && !titleChanged) {
      if (withFeedback.has(post.id)) writes.push({ ConditionCheck: guard });
      continue;
    }
    writes.push({ Update: {
      ...guard,
      UpdateExpression: `SET #text = :text, updatedAt = :now${titleChanged ? ", #title = :title" : ""}`,
      ExpressionAttributeValues: {
        ...guard.ExpressionAttributeValues, ":text": post.text, ":now": now, ...(titleChanged && { ":title": post.title }),
      },
    } });
  }
  for (const post of removedPosts) {
    if (!post.stored) continue;
    // Whether the record goes or only its wording depends on whether it was
    // live when loaded, so that is part of the condition: a draft marked live
    // meanwhile must not be deleted with its numbers.
    const guard = { TableName: TABLE_NAME, Key: socialPostKey(campaignId, post.id), ...asLoaded(post.stored, { url: true }) };
    writes.push(post.stored.url
      ? { Update: { ...guard, UpdateExpression: "REMOVE #text, #title SET updatedAt = :now", ExpressionAttributeValues: { ...guard.ExpressionAttributeValues, ":now": now } } }
      : { Delete: guard });
  }
  if (writes.length > MAX_SOCIAL_WRITES) {
    throw new ConflictError("Too many social drafts changed at once. Remove some drafts from the review and try again.");
  }
  return writes;
}

export async function saveReview({ row, tenantId, campaignId, contentId, content, seenAtLoad, posts = [], removedPosts = [] }, replacement) {
  const previous = row.revision++;
  row.updatedAt = new Date().toISOString();
  // Social posts keep their own wording now. Any the review still held are written out below.
  row.posts = [];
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
  writes.push(...socialPostWrites(campaignId, row, posts, removedPosts, row.updatedAt));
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
