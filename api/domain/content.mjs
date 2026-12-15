import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ulid } from "ulid";
import {
  TABLE_NAME,
  buildUpdateExpression,
  ddb,
  isConditionalCheckFailed,
} from "../services/ddb.mjs";
import { ConflictError, NotFoundError } from "../services/errors.mjs";
import { tenantPartition } from "./blog.mjs";
import { campaignKey, findCampaign } from "./campaign.mjs";

// Content records are tenant-scoped by partition. Everything for a tenant
// lives under pk = TENANT#{tenantId} where tenantId is the Cognito sub
// from the authorizer (never the client). This gives structural
// isolation: a handler can only ever query its own tenant's partition.
// This entity is the foundation of a content-model unification and mirrors
// the Blog entity's shape exactly.
//
//   Content root      pk=TENANT#{tenantId}  sk=CONTENT#{contentId}
//   Publish variant   pk=TENANT#{tenantId}  sk=CONTENT#{contentId}#PUBLISH#{platform}
//   Stats snapshot    pk=TENANT#{tenantId}  sk=CONTENT#{contentId}#STATS#{platform}#{date}
//   Vector state      pk=TENANT#{tenantId}  sk=CONTENT#{contentId}#VECTORINDEX
//   Slug ownership    pk=TENANT#{tenantId}  sk=SLUG#{slug}   (see contentSlugKey)
//
// The content ROOT also writes gsi1pk = "TENANT#{tenantId}#CONTENT" with
// gsi1sk = "{createdAt}#{contentId}", so listContentByTenant is a clean
// Query against GSI1 that returns roots only — child rows carry no GSI1
// keys.

function contentListPartition(tenantId) {
  return `TENANT#${tenantId}#CONTENT`;
}

export function contentKey(tenantId, contentId) {
  return { pk: tenantPartition(tenantId), sk: `CONTENT#${contentId}` };
}

// The slug-ownership row: one per (tenant, slug), naming the content piece
// that holds the slug. It is what makes a slug unique. Every write that gives
// a piece a slug puts this row in the same transaction, conditioned on the
// slug being free, so two writers can never both take one. It is also the
// strongly consistent way to resolve a slug (GSI1 lags behind writes). Its
// entity differs from the root's, so the content stream filters ignore it.
export function contentSlugKey(tenantId, slug) {
  return { pk: tenantPartition(tenantId), sk: `SLUG#${slug}` };
}

// Child-key helpers, exported so the publish + analytics flows share the
// key shapes in one place.
export function publishVariantKey(tenantId, contentId, platform) {
  return { pk: tenantPartition(tenantId), sk: `CONTENT#${contentId}#PUBLISH#${platform}` };
}

export function statsKey(tenantId, contentId, platform, date) {
  return { pk: tenantPartition(tenantId), sk: `CONTENT#${contentId}#STATS#${platform}#${date}` };
}

// Tracks what's been vectorized for a piece of content so the stream-driven
// vectorizer can skip re-embedding when the body text is unchanged and knows
// how many chunk vectors exist to clean up. Lives under the CONTENT#{contentId}
// prefix so deleteContent's cascade removes it for free. Its entity
// (ContentVectorIndex) differs from the root (Content), so the stream filter
// that watches Content roots never re-fires on this row's own writes.
export function contentVectorStateKey(tenantId, contentId) {
  return { pk: tenantPartition(tenantId), sk: `CONTENT#${contentId}#VECTORINDEX` };
}

// Attributes the partial update must never touch: keys, identity,
// immutable metadata, and the maps the publish flow owns. links/ids
// are excluded so a content edit can't clobber the per-platform copy URLs
// and ids written during publishing. canonicalUrl IS editable and is
// mirrored into links.url (see updateContent).
const PROTECTED_UPDATE_FIELDS = new Set([
  "pk",
  "sk",
  "contentId",
  "tenantId",
  "entity",
  "createdAt",
  "gsi1pk",
  "gsi1sk",
  "links",
  "ids",
  // campaignId owns a bidirectional 1:1 link and a back-pointer on the
  // campaign row, so it must never be written through the generic partial
  // update — it flows through attachCampaign / detachCampaign instead.
  "campaignId",
  "reviewEpoch",
]);

// ---------------------------------------------------------------------
// Pure item builders — one definition of each storage shape. The domain
// writers below (createContent, putPublishVariant, putStatsSnapshot) use
// these internally, and scripts/import-blog-export.mjs shares them, so a
// backfill can never drift from what the running app writes. The id and
// timestamps are parameters because the importer supplies deterministic ids
// and export-derived instants; the writers pass their own generated values.
// ---------------------------------------------------------------------

// The Content root item. campaignId is excluded — it flows through the
// attach transaction in createContent, never through the plain shape.
export function buildContentItem(tenantId, contentId, fields, now) {
  const {
    contentId: _ignoredId,
    links: providedLinks,
    ids: providedIds,
    campaignId: _ignoredCampaignId,
    ...rest
  } = fields;

  return {
    ...rest,
    ...contentKey(tenantId, contentId),
    entity: "Content",
    tenantId,
    contentId,
    // Seed links.url with the canonical URL at creation so cross-link
    // rewriting has something to match against. Per-platform link keys are
    // filled in as variants publish.
    links: { url: fields.canonicalUrl, ...(providedLinks ?? {}) },
    ids: providedIds ?? {},
    gsi1pk: contentListPartition(tenantId),
    gsi1sk: `${now}#${contentId}`,
    createdAt: now,
    updatedAt: now,
  };
}

// A per-platform ContentPublish variant row.
export function buildPublishVariantItem(tenantId, contentId, platform, fields, updatedAt) {
  return {
    ...fields,
    ...publishVariantKey(tenantId, contentId, platform),
    entity: "ContentPublish",
    tenantId,
    contentId,
    platform,
    updatedAt,
  };
}

// A per-platform daily ContentStats snapshot row.
export function buildStatsItem(tenantId, contentId, platform, date, fields, capturedAt) {
  return {
    ...fields,
    ...statsKey(tenantId, contentId, platform, date),
    entity: "ContentStats",
    tenantId,
    contentId,
    platform,
    date,
    capturedAt,
  };
}

// TransactWrite item that gives `slug` to `contentId`. Passes when the slug is
// free or already this piece's own (so a retry is harmless).
function slugClaim(tenantId, slug, contentId, now) {
  return {
    Put: {
      TableName: TABLE_NAME,
      Item: {
        ...contentSlugKey(tenantId, slug),
        entity: "ContentSlug",
        tenantId,
        slug,
        contentId,
        createdAt: now,
      },
      ConditionExpression: "attribute_not_exists(sk) OR #contentId = :contentId",
      ExpressionAttributeNames: { "#contentId": "contentId" },
      ExpressionAttributeValues: { ":contentId": contentId },
    },
  };
}

// TransactWrite item that gives a slug back. A no-op when the row is absent
// (a piece from before slug rows existed), and it never removes another
// piece's row.
function slugRelease(tenantId, slug, contentId) {
  return {
    Delete: {
      TableName: TABLE_NAME,
      Key: contentSlugKey(tenantId, slug),
      ConditionExpression: "attribute_not_exists(sk) OR #contentId = :contentId",
      ExpressionAttributeNames: { "#contentId": "contentId" },
      ExpressionAttributeValues: { ":contentId": contentId },
    },
  };
}

function slugTakenError(slug) {
  return new ConflictError(`Slug "${slug}" is already used by another piece of content`);
}

function isTransactionCanceled(err) {
  return err instanceof TransactionCanceledException || err?.name === "TransactionCanceledException";
}

// Whether the transaction item at `index` is the one whose condition failed.
function conditionFailedAt(err, index) {
  return isTransactionCanceled(err) && err.CancellationReasons?.[index]?.Code === "ConditionalCheckFailed";
}

// Rejects a slug another piece holds, before a write is attempted. The
// transaction's own condition is what closes the race between two writers;
// this adds the pieces from before slug rows existed, which only the index
// knows about (findContentBySlug adopts them on the way).
async function assertSlugFree(tenantId, slug, forContentId) {
  const owner = await findContentBySlug(tenantId, slug);
  if (owner && owner.contentId !== forContentId) throw slugTakenError(slug);
}

export async function createContent(tenantId, fields) {
  const { campaignId } = fields;
  const contentId = ulid();
  const now = new Date().toISOString();

  const item = buildContentItem(tenantId, contentId, fields, now);

  // contentId is a fresh ULID so a collision is effectively impossible; the
  // condition is hygiene. pk is shared across the tenant partition, so the
  // uniqueness guard is on sk (the full key identifies the item).
  const contentPut = {
    Put: {
      TableName: TABLE_NAME,
      Item: item,
      ConditionExpression: "attribute_not_exists(sk)",
    },
  };

  // No slug and no sponsorship: nothing to keep in step, a plain Put.
  if (!campaignId && !item.slug) {
    await ddb.send(new PutCommand(contentPut.Put));
    return item;
  }

  // A campaign hangs off this content piece. Write the content root and the
  // campaign's contentId/tenantId back-pointer atomically so the 1:1 link can
  // never be half-created. The campaign must exist and must not already be
  // attached to a different content piece.
  if (campaignId) {
    await assertCampaignAvailable(campaignId, tenantId);
    item.campaignId = campaignId;
  }
  if (item.slug) await assertSlugFree(tenantId, item.slug, contentId);

  // The root, its slug row and the campaign back-pointer land together or
  // not at all. Order matters below: the slug claim is item 1 when present.
  const items = [contentPut];
  if (item.slug) items.push(slugClaim(tenantId, item.slug, contentId, now));
  if (campaignId) items.push(campaignBackPointerSet(campaignId, tenantId, contentId));
  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (err) {
    if (item.slug && conditionFailedAt(err, 1)) throw slugTakenError(item.slug);
    throw campaignId ? mapAttachConflict(err, campaignId) : err;
  }
  return item;
}

// Reads the campaign and rejects a missing one (404), one owned by another
// tenant (404 — don't leak existence), or one already attached to another
// content piece (409), before an attach transaction runs, so the caller gets a
// precise error instead of an opaque TransactionCanceled.
//
// Ownership: campaigns are stamped with `tenantId` at creation via the content
// sponsorship flow. Legacy campaigns created before that carry no tenantId and
// are grandfathered (existence-only), matching the app's no-backfill stance.
async function assertCampaignAvailable(campaignId, tenantId, forContentId) {
  const campaign = await findCampaign(campaignId);
  if (!campaign) {
    throw new NotFoundError("Campaign", campaignId);
  }
  if (campaign.tenantId && campaign.tenantId !== tenantId) {
    throw new NotFoundError("Campaign", campaignId);
  }
  if (campaign.contentId && campaign.contentId !== forContentId) {
    throw new ConflictError(
      `Campaign ${campaignId} is already attached to another content piece`,
    );
  }
  return campaign;
}

// The TransactWrite Update that stamps the campaign row's back-pointer. The
// condition enforces the 1:1 invariant (the campaign is unattached, or already
// attached to this same content piece — idempotent re-attach).
function campaignBackPointerSet(campaignId, tenantId, contentId) {
  return {
    Update: {
      TableName: TABLE_NAME,
      Key: campaignKey(campaignId),
      UpdateExpression: "SET #contentId = :contentId, #tenantId = :tenantId",
      ExpressionAttributeNames: { "#contentId": "contentId", "#tenantId": "tenantId" },
      ExpressionAttributeValues: { ":contentId": contentId, ":tenantId": tenantId },
      ConditionExpression:
        "attribute_exists(pk) AND (attribute_not_exists(#contentId) OR #contentId = :contentId)",
    },
  };
}

function mapAttachConflict(err, campaignId) {
  if (isTransactionCanceled(err)) {
    return new ConflictError(
      `Campaign ${campaignId} could not be attached (it may already be linked to other content)`,
    );
  }
  return err;
}

export async function getContent(tenantId, contentId) {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: contentKey(tenantId, contentId),
  }));
  if (!result.Item) {
    throw new NotFoundError("Content", contentId);
  }
  return result.Item;
}

// Returns the content (without throwing) for callers that need existence
// without a 404 — e.g. the publish trigger and campaign linkage.
export async function findContent(tenantId, contentId, { consistent = false } = {}) {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: contentKey(tenantId, contentId),
    ...(consistent ? { ConsistentRead: true } : {}),
  }));
  return result.Item ?? null;
}

// Reads the vectorization state row (or null when the content has never been
// vectorized). Returns { contentHash, chunkCount, embeddedAt } when present.
export async function getContentVectorState(tenantId, contentId) {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: contentVectorStateKey(tenantId, contentId),
  }));
  return result.Item ?? null;
}

// Records the content hash + chunk count after a successful (re)vectorization.
export async function putContentVectorState(tenantId, contentId, { contentHash, chunkCount }) {
  await ddb.send(new PutCommand({
    TableName: TABLE_NAME,
    Item: {
      ...contentVectorStateKey(tenantId, contentId),
      entity: "ContentVectorIndex",
      tenantId,
      contentId,
      contentHash,
      chunkCount,
      embeddedAt: new Date().toISOString(),
    },
  }));
}

export async function listContentByTenant(tenantId, { limit, exclusiveStartKey, type, source, status, slug } = {}) {
  // Optional server-side filters on the root attributes. Filters apply after
  // the GSI1 partition query, so paging still walks the newest-first index.
  const names = {};
  const values = { ":pk": contentListPartition(tenantId) };
  const filters = [];
  if (type !== undefined) {
    names["#type"] = "type";
    values[":type"] = type;
    filters.push("#type = :type");
  }
  if (source !== undefined) {
    names["#source"] = "source";
    values[":source"] = source;
    filters.push("#source = :source");
  }
  if (status !== undefined) {
    names["#status"] = "status";
    values[":status"] = status;
    filters.push("#status = :status");
  }
  if (slug !== undefined) {
    names["#slug"] = "slug";
    values[":slug"] = slug;
    filters.push("#slug = :slug");
  }

  const result = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: "GSI1",
    KeyConditionExpression: "gsi1pk = :pk",
    ...(filters.length > 0 ? { FilterExpression: filters.join(" AND "), ExpressionAttributeNames: names } : {}),
    ExpressionAttributeValues: values,
    ScanIndexForward: false, // newest first
    Limit: limit,
    ExclusiveStartKey: exclusiveStartKey,
  }));

  return {
    items: result.Items ?? [],
    lastEvaluatedKey: result.LastEvaluatedKey,
  };
}

// Finds a content root by its slug, or null. Powers the automation upsert
// (GET /content/by-slug/{slug}): a CI hook resolves a Hugo post's slug to its
// contentId to decide create-vs-update.
//
// The slug row answers first, with consistent reads, so a piece created or
// renamed a moment ago is found. A row that points at a piece that is gone or
// has moved to another slug is stale (a delete that stopped halfway) and is
// removed.
//
// Pieces written before slug rows existed have none. For those the tenant's
// content index is walked with a slug filter, as before, and the newest match
// is given the slug row so the next lookup is a direct read. No backfill is
// needed: every path that could create a duplicate comes through here first.
export async function findContentBySlug(tenantId, slug) {
  const ownerId = await slugOwner(tenantId, slug);
  if (ownerId) {
    const content = await findContent(tenantId, ownerId, { consistent: true });
    if (content && content.slug === slug) return content;
    await dropSlugRow(tenantId, slug, ownerId);
  }

  const listed = await findContentBySlugInIndex(tenantId, slug);
  if (!listed) return null;
  // The index lags. Confirm against the table that the piece still has it.
  const content = await findContent(tenantId, listed.contentId, { consistent: true });
  if (!content || content.slug !== slug) return null;

  try {
    const { TableName, Item } = slugClaim(tenantId, slug, content.contentId, new Date().toISOString()).Put;
    await ddb.send(new PutCommand({ TableName, Item, ConditionExpression: "attribute_not_exists(sk)" }));
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    // Another piece took the slug row between the read and this write. The
    // row is the authority.
    const winnerId = await slugOwner(tenantId, slug);
    if (winnerId && winnerId !== content.contentId) {
      return findContent(tenantId, winnerId, { consistent: true });
    }
  }
  return content;
}

async function slugOwner(tenantId, slug) {
  const row = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: contentSlugKey(tenantId, slug),
    ConsistentRead: true,
  }));
  return row.Item?.contentId ?? null;
}

async function findContentBySlugInIndex(tenantId, slug) {
  let exclusiveStartKey;
  do {
    const { items, lastEvaluatedKey } = await listContentByTenant(tenantId, { slug, exclusiveStartKey });
    if (items.length > 0) return items[0];
    exclusiveStartKey = lastEvaluatedKey;
  } while (exclusiveStartKey);
  return null;
}

// Removes a slug row, but only while it still names `contentId`.
async function dropSlugRow(tenantId, slug, contentId) {
  try {
    await ddb.send(new DeleteCommand({
      TableName: TABLE_NAME,
      Key: contentSlugKey(tenantId, slug),
      ConditionExpression: "#contentId = :contentId",
      ExpressionAttributeNames: { "#contentId": "contentId" },
      ExpressionAttributeValues: { ":contentId": contentId },
    }));
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
  }
}

// Builds the SET/REMOVE expression for a partial content update.
function buildContentUpdateExpression(fields) {
  const opts = { skip: PROTECTED_UPDATE_FIELDS };

  // Keep links.url in lockstep with canonicalUrl. Per-platform link keys
  // are owned by the publish flow and are intentionally left untouched.
  if (typeof fields.canonicalUrl === "string") {
    opts.extraSet = ["#links.#url = :canonicalUrl"];
    opts.extraNames = { "#links": "links", "#url": "url" };
    opts.extraValues = { ":canonicalUrl": fields.canonicalUrl };
  }

  return buildUpdateExpression(fields, opts);
}

function guardContentVersion(update, expected) {
  if (expected !== undefined) {
    update.ConditionExpression += " AND #updatedAt = :expected";
    update.ExpressionAttributeValues[":expected"] = expected;
  }
  return update;
}

export async function updateContent(tenantId, contentId, { expectedUpdatedAt, ...fields }) {
  if (typeof fields.slug === "string") {
    const current = await findContent(tenantId, contentId, { consistent: true });
    if (!current) throw new NotFoundError("Content", contentId);
    if (current.slug !== fields.slug) return renameContent(tenantId, current, fields, expectedUpdatedAt);
  }
  // The slug only ever changes inside renameContent's transaction. An
  // unchanged slug echoed back by an edit form is left out of this write, so
  // it can't put the old slug back over a rename that commits in between.
  const { slug: _unchanged, ...rest } = fields;
  const update = guardContentVersion({
    TableName: TABLE_NAME,
    Key: contentKey(tenantId, contentId),
    ...buildContentUpdateExpression(rest),
    ConditionExpression: "attribute_exists(sk)",
    ReturnValues: "ALL_NEW",
  }, expectedUpdatedAt);
  try {
    return (await ddb.send(new UpdateCommand(update))).Attributes;
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    if (expectedUpdatedAt !== undefined) {
      throw new ConflictError("The content changed. Copy your edits and reload before saving.");
    }
    throw new NotFoundError("Content", contentId);
  }
}

// An update that moves a piece to a new slug. The root update, the claim on
// the new slug and the release of the old one are one transaction, so a slug
// is never held by two pieces and never lost by a half-finished rename. The
// root update is conditioned on the slug it was read with, so two renames of
// one piece can't both release the same old slug.
async function renameContent(tenantId, current, fields, expectedUpdatedAt) {
  const { contentId } = current;
  await assertSlugFree(tenantId, fields.slug, contentId);

  const update = buildContentUpdateExpression(fields);
  const hadSlug = typeof current.slug === "string" && current.slug.length > 0;
  const items = [
    {
      Update: {
        TableName: TABLE_NAME,
        Key: contentKey(tenantId, contentId),
        ...update,
        ExpressionAttributeNames: { ...update.ExpressionAttributeNames, "#heldSlug": "slug" },
        ExpressionAttributeValues: hadSlug
          ? { ...update.ExpressionAttributeValues, ":heldSlug": current.slug }
          : update.ExpressionAttributeValues,
        ConditionExpression: hadSlug
          ? "attribute_exists(sk) AND #heldSlug = :heldSlug"
          : "attribute_exists(sk) AND attribute_not_exists(#heldSlug)",
      },
    },
    slugClaim(tenantId, fields.slug, contentId, new Date().toISOString()),
  ];
  guardContentVersion(items[0].Update, expectedUpdatedAt);
  // Release the old slug only when this piece holds its row. Two pieces from
  // before slug rows existed can share a slug, and the row then belongs to
  // the other one.
  if (hadSlug && await slugOwner(tenantId, current.slug) === contentId) {
    items.push(slugRelease(tenantId, current.slug, contentId));
  }

  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (err) {
    if (conditionFailedAt(err, 1)) throw slugTakenError(fields.slug);
    if (conditionFailedAt(err, 0)) {
      throw new ConflictError(`Content ${contentId} changed while it was being renamed; try again`);
    }
    throw err;
  }
  return findContent(tenantId, contentId, { consistent: true });
}

// Hands a campaign's empty placeholder draft to the post that fills it: sets
// the post's slug, title and body in one conditional write. The condition is
// the whole point. It holds only while the row is still the untouched
// placeholder for the expected campaign (its reserved slug, a blog draft, no
// body). The claim itself replaces the slug, so of two posts racing for one
// placeholder exactly one wins and the other gets a 409, as does a claim on a
// draft that was written into, unlinked, relinked or deleted in between. A
// second claim by the same post (same slug) gets the record it already holds.
export async function claimCampaignDraft(tenantId, contentId, { campaignId, placeholderSlug, slug, title, contentMarkdown }) {
  const now = new Date().toISOString();
  const items = [
    {
      Update: {
        TableName: TABLE_NAME,
        Key: contentKey(tenantId, contentId),
        UpdateExpression: "SET #slug = :slug, #title = :title, #body = :body, #updatedAt = :now",
        ConditionExpression:
          "attribute_exists(sk) AND #campaignId = :campaignId AND #slug = :placeholder"
          + " AND #status = :draft AND #type = :blog"
          + " AND (attribute_not_exists(#body) OR #body = :empty)",
        ExpressionAttributeNames: {
          "#slug": "slug",
          "#title": "title",
          "#body": "contentMarkdown",
          "#updatedAt": "updatedAt",
          "#campaignId": "campaignId",
          "#status": "status",
          "#type": "type",
        },
        ExpressionAttributeValues: {
          ":slug": slug,
          ":title": title,
          ":body": contentMarkdown,
          ":now": now,
          ":campaignId": campaignId,
          ":placeholder": placeholderSlug,
          ":draft": "draft",
          ":blog": "blog",
          ":empty": "",
        },
      },
    },
    // The post's slug becomes this piece's, and the placeholder slug is freed,
    // in the same transaction as the claim.
    slugClaim(tenantId, slug, contentId, now),
    slugRelease(tenantId, placeholderSlug, contentId),
  ];

  try {
    // A piece from before slug rows existed may hold the slug with no row.
    await assertSlugFree(tenantId, slug, contentId);
    await ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (err) {
    if (!(err instanceof ConflictError) && !isTransactionCanceled(err)) throw err;
    // A strongly consistent read of the row settles who holds it. When it
    // already carries this post's slug for this campaign, the same post
    // claimed it a moment ago (a parallel run or a retry) and the claim is
    // answered with that record.
    const current = await findContent(tenantId, contentId, { consistent: true });
    if (current && current.slug === slug && current.campaignId === campaignId) return current;
    if (err instanceof ConflictError) throw err;
    if (conditionFailedAt(err, 1)) throw slugTakenError(slug);
    throw new ConflictError(`Content ${contentId} is no longer an unclaimed draft for campaign ${campaignId}`);
  }
  return findContent(tenantId, contentId, { consistent: true });
}

// Attaches an existing campaign to a content piece (the sponsorship hangs off
// the content). Bidirectional and atomic: the content root gets `campaignId`
// and the campaign row gets `contentId`/`tenantId`, guarded so neither side
// can already belong to a different partner (1:1). Idempotent for the same
// pair. Returns the updated content root.
export async function attachCampaign(tenantId, contentId, campaignId) {
  await getContent(tenantId, contentId); // 404 if the content doesn't exist
  await assertCampaignAvailable(campaignId, tenantId, contentId);

  try {
    await ddb.send(new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: TABLE_NAME,
            Key: contentKey(tenantId, contentId),
            UpdateExpression: "SET #campaignId = :campaignId, #updatedAt = :now",
            ExpressionAttributeNames: { "#campaignId": "campaignId", "#updatedAt": "updatedAt" },
            ExpressionAttributeValues: { ":campaignId": campaignId, ":now": new Date().toISOString() },
            ConditionExpression:
              "attribute_exists(sk) AND (attribute_not_exists(#campaignId) OR #campaignId = :campaignId)",
          },
        },
        campaignBackPointerSet(campaignId, tenantId, contentId),
      ],
    }));
  } catch (err) {
    throw mapAttachConflict(err, campaignId);
  }

  return getContent(tenantId, contentId);
}

// Detaches the campaign from a content piece, leaving an unsponsored piece.
// The campaign itself survives — it just loses its content back-pointer.
// Idempotent: a piece with no attached campaign is returned unchanged.
//
// The content side is cleared first, guarded by its current campaign:
// clearing the sponsorship is the user-visible action and must succeed even
// for a legacy link created before the back-pointer existed, where the
// campaign row carries no `contentId`. The campaign back-pointer is then
// cleared best-effort (see clearCampaignBackPointer).
export async function detachCampaign(tenantId, contentId) {
  const content = await getContent(tenantId, contentId);
  const campaignId = content.campaignId;
  if (!campaignId) {
    return content;
  }

  await ddb.send(new UpdateCommand({
    TableName: TABLE_NAME,
    Key: contentKey(tenantId, contentId),
    UpdateExpression: "REMOVE #campaignId SET #updatedAt = :now, reviewEpoch = :epoch",
    ExpressionAttributeNames: { "#campaignId": "campaignId", "#updatedAt": "updatedAt" },
    ExpressionAttributeValues: { ":now": new Date().toISOString(), ":epoch": ulid(), ":campaign": campaignId },
    ConditionExpression: "#campaignId = :campaign",
  })).catch(err => {
    if (isConditionalCheckFailed(err)) throw new ConflictError("Campaign changed. Refresh and try again.");
    throw err;
  });

  await clearCampaignBackPointer(campaignId, contentId);

  return getContent(tenantId, contentId);
}

// Clears a campaign's content back-pointer, guarded so a campaign since
// re-linked to different content is left alone. A legacy campaign that never
// had a back-pointer (or one already cleared) simply has nothing to remove and
// the guard's ConditionalCheckFailed is swallowed — the content side has
// already been detached, so the operation still succeeds overall.
//
// Only `contentId` is removed. The campaign's `tenantId` is its ownership
// stamp for the campaign's whole lifetime — dropping it here would demote a
// detached campaign to a "legacy" (owner-less) row that the grandfather clause
// in assertCampaignOwned lets any tenant reach, so it stays put.
async function clearCampaignBackPointer(campaignId, contentId) {
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: campaignKey(campaignId),
      UpdateExpression: "REMOVE #contentId",
      ExpressionAttributeNames: { "#contentId": "contentId" },
      ExpressionAttributeValues: { ":contentId": contentId },
      ConditionExpression: "#contentId = :contentId",
    }));
  } catch (err) {
    if (!isConditionalCheckFailed(err)) {
      throw err;
    }
  }
}

// Deletes the content and all of its child rows (publish variants, stats,
// vector state) in one sweep. begins_with(sk, "CONTENT#{contentId}") matches
// the root and its children; ULIDs are fixed-length so it never spills into
// another content item.
export async function deleteContent(tenantId, contentId) {
  const found = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
    ExpressionAttributeValues: {
      ":pk": tenantPartition(tenantId),
      ":prefix": `CONTENT#${contentId}`,
    },
    // campaignId rides along so we can clear the campaign's back-pointer when
    // a sponsored piece is deleted (it lives in a different partition and so
    // isn't swept by the cascade below).
    // slug rides along for the same reason: its ownership row has another sk.
    ProjectionExpression: "pk, sk, campaignId, slug",
  }));

  const items = found.Items ?? [];
  const root = items.find((it) => it.sk === `CONTENT#${contentId}`);
  if (!root) {
    throw new NotFoundError("Content", contentId);
  }

  const keys = items.map((it) => ({ pk: it.pk, sk: it.sk }));

  for (let i = 0; i < keys.length; i += 25) {
    const chunk = keys.slice(i, i + 25);
    await ddb.send(new BatchWriteCommand({
      RequestItems: {
        [TABLE_NAME]: chunk.map((key) => ({ DeleteRequest: { Key: key } })),
      },
    }));
  }

  // Clear the attached campaign's dangling content back-pointer, if any (it
  // lives in a different partition, so the cascade above doesn't touch it).
  if (root.campaignId) {
    await clearCampaignBackPointer(root.campaignId, contentId);
  }

  // Free the slug for the next piece. If this step is lost the row is stale,
  // and findContentBySlug removes it on the next lookup of that slug.
  if (root.slug) {
    await dropSlugRow(tenantId, root.slug, contentId);
  }

  return { deleted: keys.length };
}

// ---------------------------------------------------------------------
// Publish variant + stats writers (used by the publish/analytics flows)
// ---------------------------------------------------------------------

// Upserts a per-platform publish variant row for a piece of content.
export async function putPublishVariant(tenantId, contentId, platform, fields = {}) {
  const item = buildPublishVariantItem(tenantId, contentId, platform, fields, new Date().toISOString());
  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return item;
}

// Records where a piece lives on a cross-post platform in the root's
// `links.<platform>` map — the value parse-blog's resolveCrossLink reads when
// ANOTHER post that links to this one is cross-posted, so the link can point
// at the platform-native copy instead of back to the canonical site.
//
// The publish variant row alone doesn't do this: it is what analytics and the
// duplicate guard read, but cross-link rewriting only looks at `links`. Until
// this existed nothing live wrote it — only the import scripts — so every
// piece cross-posted after the import was invisible to rewriting.
//
// `links` is seeded at creation, but a legacy row may lack the map entirely,
// and DynamoDB rejects a SET on a child of a missing map. The fallback creates
// the map with this one entry, guarded so it can't clobber a map that appeared
// in between. Both writes require the root to exist: an UpdateCommand would
// otherwise quietly create a stub content row out of nothing.
export async function setPlatformLink(tenantId, contentId, platform, url) {
  const Key = contentKey(tenantId, contentId);
  const names = { "#links": "links", "#p": platform };
  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key,
      UpdateExpression: "SET #links.#p = :url",
      ConditionExpression: "attribute_exists(pk)",
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: { ":url": url },
    }));
    return;
  } catch (err) {
    if (isConditionalCheckFailed(err)) throw new NotFoundError("Content", contentId);
    if (err?.name !== "ValidationException") throw err;
  }

  try {
    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key,
      UpdateExpression: "SET #links = :links",
      ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(#links)",
      ExpressionAttributeNames: { "#links": "links" },
      ExpressionAttributeValues: { ":links": { [platform]: url } },
    }));
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    // Either the row is gone or the map appeared since the first attempt; the
    // first form now works for the second case and reports the first.
    await setPlatformLink(tenantId, contentId, platform, url);
  }
}

// Reads the per-platform publish variants for a piece of content.
export async function listPublishVariants(tenantId, contentId) {
  const result = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
    ExpressionAttributeValues: {
      ":pk": tenantPartition(tenantId),
      ":prefix": `CONTENT#${contentId}#PUBLISH#`,
    },
  }));
  return result.Items ?? [];
}

// Writes a daily stats snapshot for one platform of a piece of content. Same-
// day rewrites overwrite — only the last write of the day is kept.
export async function putStatsSnapshot(tenantId, contentId, platform, date, fields = {}) {
  const item = buildStatsItem(tenantId, contentId, platform, date, fields, new Date().toISOString());
  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  return item;
}

// Reads every daily stats snapshot for a piece of content, across platforms,
// oldest first. Personal scale, so all pages are consumed. Used by the content
// analytics view to plot per-platform daily series.
export async function listContentStats(tenantId, contentId) {
  const items = [];
  let exclusiveStartKey;
  do {
    const result = await ddb.send(new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: {
        ":pk": tenantPartition(tenantId),
        ":prefix": `CONTENT#${contentId}#STATS#`,
      },
      ExclusiveStartKey: exclusiveStartKey,
    }));
    for (const it of result.Items ?? []) items.push(it);
    exclusiveStartKey = result.LastEvaluatedKey;
  } while (exclusiveStartKey);
  items.sort((a, b) => `${a.platform}#${a.date}`.localeCompare(`${b.platform}#${b.date}`));
  return items;
}
