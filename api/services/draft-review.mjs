import { createHash, randomBytes } from "node:crypto";
import { ulid } from "ulid";
import { AcknowledgedMeanwhile, acknowledgeReview, loadReview, reviewAttentionPartition, saveReview } from "../domain/draft-review.mjs";
import { hasUnseenFeedback, reviewerIdentity, reviewText, validateAction, validateSeen, validateSelection } from "../validation/draft-review.mjs";
import { validateContentUpdate } from "../validation/content.mjs";
import { BadRequestError, ConflictError } from "./errors.mjs";
import { escapeHtml, sendEmail } from "./email.mjs";

function versionOf(title, text) {
  return createHash("sha256").update(JSON.stringify([title, text])).digest("hex");
}

// For out-of-band saves we know only the original selection. Never guess
// between duplicate matches or revive a known overlap with an accepted edit.
function reanchor(threads, items) {
  const byId = new Map(items.map(d => [d.id, d]));
  for (const thread of threads) {
    const draft = byId.get(thread.draftId);
    if (thread.status !== "open" || !draft || thread.overlap || thread.version === draft.version) continue;
    if (!draft.text.startsWith(thread.quote, thread.start)) {
      const start = draft.text.indexOf(thread.quote);
      if (start < 0 || start !== draft.text.lastIndexOf(thread.quote)) continue;
      thread.start = start;
    }
    thread.version = draft.version;
  }
}

function shiftThreads(threads, accepted, draft, next) {
  const end = accepted.start + accepted.quote.length;
  const version = versionOf(draft.title, next);
  for (const thread of threads) {
    if (thread.status !== "open" || thread.draftId !== draft.id || thread.version !== draft.version || thread.overlap) continue;
    if (thread.start >= end) thread.start += next.length - draft.text.length;
    else if (thread.start + thread.quote.length > accepted.start) {
      thread.overlap = true;
      continue;
    }
    thread.version = version;
  }
}

// The campaign's piece of content first, then its social posts that have
// wording. A social post is the campaign's own record (domain/social-post):
// the review reads and edits its text, it does not keep a copy.
function drafts({ content, contentId, posts }) {
  return [
    { id: contentId, title: content.title, text: content.contentMarkdown ?? "", primary: true },
    ...posts.map(({ id, title, text, url }) => ({ id, title, text, url })),
  ].map(draft => ({
    ...draft, version: versionOf(draft.title, draft.text),
  }));
}

export async function readReview({ campaignId, owner, token }) {
  const state = await loadReview(campaignId, owner, token);
  const items = drafts(state);
  reanchor(state.row.threads, items);
  function identityForViewer({ email, ...entry }) {
    return owner && email ? { ...entry, email } : entry;
  }
  const { revision, threads, token: link, expires } = state.row;
  return {
    revision,
    threads: threads.map(thread => ({ ...thread, messages: thread.messages.map(identityForViewer) })),
    drafts: items.map(draft => ({
      ...draft,
      approvals: (state.row.approvals ?? [])
        .filter(a => a.draftId === draft.id && a.version === draft.version)
        .map(identityForViewer),
    })),
    ...(owner && link && expires > Date.now() && { token: link, expires }),
    ...(owner && { unseen: hasUnseenFeedback(state.row), reviewerRevision: state.row.reviewerRevision ?? 0 }),
  };
}

// Records who acted last and keeps the review in the creator's attention
// list while it needs them: a thread is waiting on a reply, or a reviewer has
// written since the creator last opened or changed the review.
export function trackAttention({ row, tenantId, campaignId, contentId }, body, owner, now = new Date().toISOString()) {
  if (owner) {
    // The write is conditional on the revision the creator loaded, so they
    // have seen every reviewer write so far.
    if (row.reviewerRevision) row.seenRevision = row.reviewerRevision;
  } else {
    // The revision this write is saved as.
    row.reviewerRevision = row.revision + 1;
    row.reviewerActivityAt = now;
    row.lastReviewer = { author: reviewerIdentity(body).author, action: body.action };
  }
  row.campaignId = campaignId;
  row.contentId = contentId;
  row.waiting = row.threads.filter(t => t.status === "open" && t.messages.at(-1)?.creator === false).length;
  if (row.waiting || hasUnseenFeedback(row)) {
    row.gsi1pk = reviewAttentionPartition(tenantId);
    row.gsi1sk = `${row.reviewerActivityAt ?? now}#${campaignId}`;
  } else {
    delete row.gsi1pk;
    delete row.gsi1sk;
  }
}

export function applyFeedback(state, body, owner) {
  const { row } = state;
  validateAction(body, owner, row.revision);
  const { action } = body;
  if (action === "share") {
    row.linkEpoch = state.content.reviewEpoch ?? null;
    row.token = randomBytes(24).toString("hex");
    row.expires = Date.now() + 30 * 86400000;
    return;
  }
  if (action === "revoke") {
    delete row.token;
    delete row.expires;
    return;
  }
  if (action === "clearClosed") {
    row.threads = row.threads.filter(t => t.status === "open");
    return;
  }
  if (action === "deletePost") {
    const removed = state.posts.find(p => p.id === body.draftId);
    if (!removed) throw new BadRequestError("Unknown social draft.");
    state.posts = state.posts.filter(p => p !== removed);
    state.removedPosts.push(removed);
    row.threads = row.threads.filter(t => t.draftId !== body.draftId);
    row.approvals = (row.approvals ?? []).filter(a => a.draftId !== body.draftId);
    return;
  }
  if (action === "post") {
    const post = { title: reviewText(body.title, 100), text: reviewText(body.text, 10000) };
    if (!body.draftId) state.posts.push({ ...post, id: ulid(), url: null });
    else {
      const current = state.posts.find(p => p.id === body.draftId);
      if (!current) throw new BadRequestError("Unknown social draft.");
      Object.assign(current, post);
      reanchor(row.threads, drafts(state));
    }
    return;
  }
  const identity = owner ? { author: "Creator" } : reviewerIdentity(body);
  const message = () => ({
    ...identity,
    creator: Boolean(owner), text: reviewText(body.text, 4000, action === "suggest"),
    at: new Date().toISOString(),
  });
  const items = drafts(state);
  reanchor(row.threads, items);
  if (action === "approve") {
    const draft = items.find(d => d.id === body.draftId);
    if (!draft?.text.trim() || draft.version !== body.version) {
      throw new ConflictError("Refresh and review the latest draft before approving.");
    }
    row.approvals = (row.approvals ?? []).filter(a =>
      a.draftId !== draft.id || (a.version === draft.version && a.email !== identity.email));
    row.approvals.push({
      ...identity, draftId: draft.id, version: draft.version, at: new Date().toISOString(),
    });
    return;
  }
  if (action === "comment" || action === "suggest") {
    const selection = validateSelection(body, items.find(d => d.id === body.draftId));
    row.threads.push({ ...selection, id: ulid(), kind: action, status: "open", messages: [message()] });
    return;
  }
  const thread = row.threads.find(t => t.id === body.threadId);
  if (!thread || thread.status !== "open") throw new ConflictError("Thread unavailable.");
  if (action === "reply") {
    thread.messages.push(message());
    return;
  }
  if ((action === "resolve") !== (thread.kind === "comment")) {
    throw new BadRequestError("Invalid decision for this thread.");
  }
  if (action !== "accept") {
    thread.status = action === "resolve" ? "resolved" : "rejected";
    return;
  }
  const draft = items.find(d => d.id === thread.draftId);
  if (thread.overlap) throw new ConflictError("This selection overlaps an accepted edit.");
  const { start, quote } = validateSelection(thread, draft);
  const next = draft.text.slice(0, start) + thread.messages[0].text + draft.text.slice(start + quote.length);
  thread.status = "accepted";
  shiftThreads(row.threads, thread, draft, next);
  if (draft.primary) return validateContentUpdate({ content_markdown: next }).contentMarkdown;
  state.posts.find(p => p.id === draft.id).text = reviewText(next, 10000);
}

const FEEDBACK_VERBS = {
  comment: "left a comment",
  suggest: "suggested an edit",
  reply: "replied",
  approve: "approved a draft",
};

// One email per round of feedback: it is sent when a reviewer writes to a
// review the creator has seen everything on, and not again until the creator
// opens the review.
export function feedbackEmail({ row, campaignName, contentId }) {
  const origin = process.env.CORS_ALLOWED_ORIGIN;
  const campaign = campaignName || "your campaign";
  const { author, action } = row.lastReviewer;
  const summary = `${author} ${FEEDBACK_VERBS[action] ?? "left feedback"} on ${campaign}`;
  const link = origin && origin !== "*"
    ? `<p><a href="${escapeHtml(`${origin}/content/${contentId}?tab=review`)}">Open the review in Booked</a></p>`
    : "";
  return {
    to: row.notifyEmail,
    subject: summary,
    html: `<p>${escapeHtml(summary)}.</p>${link}`
      + "<p>You get one email per round of feedback. The next one is sent after you open the review.</p>",
  };
}

// The creator opening the review acknowledges its feedback without touching
// the revision. A write that loaded the row just before that would put a
// stale acknowledgement back, so the save refuses it and the same request is
// applied again here, on the row as it now stands. The caller never sees it,
// and the email-round check then runs against the acknowledgement that
// actually committed. A second loss is an ordinary conflict.
export async function changeReview(access, body) {
  try {
    return await applyChange(access, body);
  } catch (err) {
    if (!(err instanceof AcknowledgedMeanwhile)) throw err;
    return applyChange(access, body);
  }
}

async function applyChange({ campaignId, owner, ownerEmail, token }, body) {
  const state = await loadReview(campaignId, owner, token);
  // Opening the review marks its feedback as seen. That is its own small
  // write outside the revision lock, so it cannot conflict with a reviewer
  // who is composing feedback or with the creator's next click.
  if (owner && body?.action === "seen") {
    return acknowledgeReview(state, validateSeen(body), ownerEmail);
  }
  // The creator's sign-in email, remembered for feedback notifications.
  if (owner && ownerEmail) state.row.notifyEmail = ownerEmail;
  const hadUnseen = hasUnseenFeedback(state.row);
  const replacement = applyFeedback(state, body, owner);
  if (replacement !== undefined) state.content.contentMarkdown = replacement;
  const versions = new Map(drafts(state).map(d => [d.id, d.version]));
  state.row.approvals = (state.row.approvals ?? []).filter(a => versions.get(a.draftId) === a.version);
  // A social post deleted from the campaign takes its feedback with it.
  state.row.threads = state.row.threads.filter(t => t.draftId === undefined || versions.has(t.draftId));
  trackAttention(state, body, owner);
  // Leave space for decisions and revocation even when public feedback fills the quota.
  const limit = !owner ? 240000 : ["post", "reply"].includes(body.action) ? 300000 : 380000;
  if (Buffer.byteLength(JSON.stringify(state.row)) > limit) {
    throw new BadRequestError("Review storage is full. The creator can clear closed threads to free space.");
  }
  await saveReview(state, replacement);
  if (!owner && !hadUnseen && state.row.notifyEmail) await sendEmail(feedbackEmail(state));
}
