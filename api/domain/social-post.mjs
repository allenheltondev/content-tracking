import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ulid } from "ulid";
import { TABLE_NAME, ddb, isConditionalCheckFailed } from "../services/ddb.mjs";
import { BadRequestError, ConflictError, NotFoundError } from "../services/errors.mjs";
import { findCampaign, listActiveCampaigns, listCampaignsByStatus } from "./campaign.mjs";
import { listCampaignLinks } from "./link.mjs";

// SocialPost records:
//   pk = CAMPAIGN#{campaignId}, sk = SOCIALPOST#{postId}
// One record follows a post from its first draft to the live post. `text`
// (and an optional `title`) is its wording, which the shared draft review
// shows to the sponsor. `url` is set once it is published; a post without
// one is a draft and is left out of everything that measures engagement.
// They sit under the campaign partition (like Links) so they ride along on
// the getCampaignWithLinks Query and never appear in any "list all" view.
// No GSI1 keys for the same reason.
//
// Daily engagement snapshots live alongside them under:
//   pk = CAMPAIGN#{campaignId}, sk = SOCIALPOST#{postId}#SNAPSHOT#{YYYY-MM-DD}
// Each PUT of analytics also writes (or overwrites) that day's snapshot so
// we can render per-day charts later. Same-day rewrites are intentional —
// only the last write of the day is kept.

// A post is live once it has the url it was published at.
export const isLiveSocialPost = (row) => typeof row.url === "string" && row.url.length > 0;

export function socialPostKey(campaignId, postId) {
  return { pk: `CAMPAIGN#${campaignId}`, sk: `SOCIALPOST#${postId}` };
}

function socialPostSnapshotKey(campaignId, postId, snapshotDate) {
  return { pk: `CAMPAIGN#${campaignId}`, sk: `SOCIALPOST#${postId}#SNAPSHOT#${snapshotDate}` };
}

function snapshotDateFrom(capturedAt) {
  const d = capturedAt ? new Date(capturedAt) : new Date();
  return d.toISOString().slice(0, 10);
}

export async function createSocialPost(campaignId, fields) {
  const campaign = await findCampaign(campaignId);
  if (!campaign) {
    throw new NotFoundError("Campaign", campaignId);
  }

  const postId = ulid();
  const createdAt = new Date().toISOString();
  const item = {
    ...socialPostKey(campaignId, postId),
    entity: "SocialPost",
    campaignId,
    postId,
    createdAt,
  };
  for (const field of ["platform", "url", "title", "text", "notes"]) {
    if (fields[field]) item[field] = fields[field];
  }

  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: item,
    ConditionExpression: "attribute_not_exists(sk)",
  }));

  return item;
}

// The campaign's live posts: the ones with a url, which is every post that
// can have engagement. `drafts: true` returns the unpublished ones as well.
export async function listSocialPosts(campaignId, { drafts = false, consistent = false } = {}) {
  // begins_with(sk, "SOCIALPOST#") also matches per-day snapshot rows
  // (sk = SOCIALPOST#{postId}#SNAPSHOT#{date}), so filter to the post
  // entity to keep snapshots out of post listings.
  //
  // Every page is read. A page ends at 1 MB of rows read, before the filter,
  // so a long-running campaign's snapshots can push posts onto later pages,
  // and callers (the draft review above all) treat this list as complete.
  const items = [];
  let ExclusiveStartKey;
  do {
    const result = await ddb.send(new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ConsistentRead: consistent,
      FilterExpression: "#entity = :entity",
      ExpressionAttributeNames: { "#entity": "entity" },
      ExpressionAttributeValues: {
        ":pk": `CAMPAIGN#${campaignId}`,
        ":prefix": "SOCIALPOST#",
        ":entity": "SocialPost",
      },
      ExclusiveStartKey,
    }));
    items.push(...(result.Items ?? []));
    ExclusiveStartKey = result.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return drafts ? items : items.filter(isLiveSocialPost);
}

// Changes a post's url, wording, platform or notes. A null value removes the
// field. Adding the url takes a draft live. `needsPlatform` (from
// validateSocialPostUpdate) says the new url names no platform, so the post
// must already have one: a live post is always on a known platform.
//
// Once a post is live its url and platform are fixed. Its analytics, last
// fetch and daily snapshots sit under the same postId and belong to that
// post, so pointing the record at a different one would hand it numbers it
// never earned. The condition allows the same value again (a retry) and
// nothing else; a different post is a delete and a new record.
export async function updateSocialPost(campaignId, postId, { needsPlatform, ...fields }) {
  if (needsPlatform) {
    const existing = await findSocialPost(campaignId, postId);
    if (!existing) throw new NotFoundError("SocialPost", postId);
    if (!existing.platform) throw new BadRequestError("could not infer platform from url; pass platform");
  }
  const changes = { ...fields, updatedAt: new Date().toISOString() };
  const names = {};
  const values = {};
  const set = [];
  const remove = [];
  for (const [field, value] of Object.entries(changes)) {
    names[`#${field}`] = field;
    if (value === null) remove.push(`#${field}`);
    else {
      values[`:${field}`] = value;
      set.push(`#${field} = :${field}`);
    }
  }
  const conditions = ["attribute_exists(sk)"];
  for (const field of ["url", "platform"]) {
    if (fields[field] === undefined) continue;
    names["#url"] = "url";
    conditions.push(`(attribute_not_exists(#url) OR #${field} = :${field})`);
  }
  try {
    const result = await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: socialPostKey(campaignId, postId),
      UpdateExpression: `SET ${set.join(", ")}${remove.length ? ` REMOVE ${remove.join(", ")}` : ""}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: conditions.join(" AND "),
      ReturnValues: "ALL_NEW",
    }));
    return result.Attributes;
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    if (conditions.length > 1 && (await findSocialPost(campaignId, postId))) {
      throw new ConflictError(
        "This post is live, so its URL and platform are fixed. Delete it and add the other post to track that one.",
      );
    }
    throw new NotFoundError("SocialPost", postId);
  }
}

export async function findSocialPost(campaignId, postId) {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: socialPostKey(campaignId, postId),
  }));
  return result.Item ?? null;
}

// Replaces the analytics map wholesale and stamps `lastFetched` with the
// server's clock — that's the authoritative "last time we pulled fresh
// numbers" value the dashboard surfaces. `capturedAt` (when the client
// observed the metrics) is stored alongside when supplied.
export async function updateSocialPostAnalytics(campaignId, postId, { metrics, capturedAt }) {
  const now = new Date().toISOString();
  const names = {
    "#analytics": "analytics",
    "#lastFetched": "lastFetched",
    "#updatedAt": "updatedAt",
  };
  const values = {
    ":analytics": metrics,
    ":lastFetched": now,
    ":updatedAt": now,
  };
  const setClauses = [
    "#analytics = :analytics",
    "#lastFetched = :lastFetched",
    "#updatedAt = :updatedAt",
  ];
  if (capturedAt !== undefined) {
    names["#capturedAt"] = "capturedAt";
    values[":capturedAt"] = capturedAt;
    setClauses.push("#capturedAt = :capturedAt");
  }

  let result;
  try {
    result = await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: socialPostKey(campaignId, postId),
      UpdateExpression: `SET ${setClauses.join(", ")}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
      ConditionExpression: "attribute_exists(sk)",
      ReturnValues: "ALL_NEW",
    }));
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      throw new NotFoundError("SocialPost", postId);
    }
    throw err;
  }

  // Persist a per-day snapshot so the analytics UI can render daily series.
  // Same-day rewrites overwrite — only the last write of the day is kept.
  const snapshotDate = snapshotDateFrom(capturedAt);
  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      ...socialPostSnapshotKey(campaignId, postId, snapshotDate),
      entity: "SocialPostSnapshot",
      campaignId,
      postId,
      snapshotDate,
      metrics,
      capturedAt: capturedAt ?? now,
      recordedAt: now,
    },
  }));

  return result.Attributes;
}

// Returns the day-by-day engagement snapshots for a single post, oldest
// first. Personal-scale data so all pages are consumed.
export async function listSocialPostSnapshots(campaignId, postId) {
  const items = [];
  let exclusiveStartKey;
  do {
    const result = await ddb.send(new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `CAMPAIGN#${campaignId}`,
        ":prefix": `SOCIALPOST#${postId}#SNAPSHOT#`,
      },
      ExclusiveStartKey: exclusiveStartKey,
    }));
    for (const it of result.Items ?? []) items.push(it);
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  items.sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate));
  return items;
}

export async function deleteSocialPost(campaignId, postId) {
  try {
    await ddb.send(new DeleteCommand({
      TableName: TABLE_NAME,
      Key: socialPostKey(campaignId, postId),
      ConditionExpression: "attribute_exists(sk)",
    }));
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      throw new NotFoundError("SocialPost", postId);
    }
    throw err;
  }
}

// Feed the Chrome extension polls: every social post belonging to a
// currently-active campaign. Fans out one Query per active campaign with
// bounded concurrency. Personal-scale data sets, so we consume every page.
const FANOUT_CONCURRENCY = 10;

export async function listActiveCampaignSocialPosts(tenantId) {
  const campaigns = await listActiveCampaigns(tenantId);
  const results = await runInBatches(
    campaigns.map((campaign) => async () => {
      const posts = await listSocialPosts(campaign.campaignId);
      return posts.map((post) => ({ campaign, post }));
    }),
    FANOUT_CONCURRENCY,
  );
  return results.flat();
}

// Working set the Chrome extension polls during the monitoring phase: every
// social post and every cross-post Link belonging to a campaign whose
// status is "monitoring". Returns posts and links pre-joined to their
// campaign so the extension has the campaign name for display without a
// second round trip.
export async function listMonitoringWorkingSet(tenantId) {
  const campaigns = await listCampaignsByStatus("monitoring", tenantId);
  const results = await runInBatches(
    campaigns.map((campaign) => async () => {
      const [posts, links] = await Promise.all([
        listSocialPosts(campaign.campaignId),
        listCampaignLinks(campaign.campaignId),
      ]);
      const crossPostLinks = links.filter((l) => l.role === "cross_post");
      return {
        campaign,
        posts: posts.map((post) => ({ campaign, post })),
        crossPostLinks: crossPostLinks.map((link) => ({ campaign, link })),
      };
    }),
    FANOUT_CONCURRENCY,
  );
  return {
    socialPosts: results.flatMap((r) => r.posts),
    crossPostLinks: results.flatMap((r) => r.crossPostLinks),
  };
}

async function runInBatches(ops, batchSize) {
  const out = [];
  for (let i = 0; i < ops.length; i += batchSize) {
    const settled = await Promise.all(ops.slice(i, i + batchSize).map((fn) => fn()));
    out.push(...settled);
  }
  return out;
}
