import { createHash, randomBytes } from "node:crypto";
import { ulid } from "ulid";
import { loadReview, saveReview } from "../domain/draft-review.mjs";
import { reviewerIdentity, reviewText, validateAction, validateSelection } from "../validation/draft-review.mjs";
import { validateContentUpdate } from "../validation/content.mjs";
import { BadRequestError, ConflictError } from "./errors.mjs";

function drafts({ row, content, contentId }) {
  return [
    { id: contentId, title: content.title, text: content.contentMarkdown ?? "", primary: true },
    ...row.posts,
  ].map(draft => ({
    ...draft, version: createHash("sha256").update(JSON.stringify([draft.title, draft.text])).digest("hex"),
  }));
}

export async function readReview({ campaignId, owner, token }) {
  const state = await loadReview(campaignId, owner, token);
  function identityForViewer({ email, ...entry }) {
    return owner && email ? { ...entry, email } : entry;
  }
  const { revision, threads, token: link, expires } = state.row;
  return {
    revision,
    threads: threads.map(thread => ({ ...thread, messages: thread.messages.map(identityForViewer) })),
    drafts: drafts(state).map(draft => ({
      ...draft,
      approvals: (state.row.approvals ?? [])
        .filter(a => a.draftId === draft.id && a.version === draft.version)
        .map(identityForViewer),
    })),
    ...(owner && link && expires > Date.now() && { token: link, expires }),
  };
}

export function applyFeedback(state, body, owner) {
  const { row } = state;
  validateAction(body, owner, row.revision);
  const { action } = body;
  if (action === "share") {
    row.token = randomBytes(24).toString("hex");
    row.expires = Date.now() + 30 * 86400000;
    return;
  }
  if (action === "revoke") {
    delete row.token;
    delete row.expires;
    return;
  }
  if (action === "post") {
    const post = { title: reviewText(body.title, 100), text: reviewText(body.text, 10000) };
    if (!body.draftId) row.posts.push({ ...post, id: ulid() });
    else {
      const current = row.posts.find(p => p.id === body.draftId);
      if (!current) throw new BadRequestError("Unknown social draft.");
      Object.assign(current, post);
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
  const { start, quote } = validateSelection(thread, draft);
  const next = draft.text.slice(0, start) + thread.messages[0].text + draft.text.slice(start + quote.length);
  thread.status = "accepted";
  if (draft.primary) return validateContentUpdate({ content_markdown: next }).contentMarkdown;
  row.posts.find(p => p.id === draft.id).text = reviewText(next, 10000);
}

export async function changeReview({ campaignId, owner, token }, body) {
  const state = await loadReview(campaignId, owner, token);
  const replacement = applyFeedback(state, body, owner);
  // Leave space for decisions and revocation even when public feedback fills the quota.
  const limit = !owner ? 240000 : ["post", "reply"].includes(body.action) ? 300000 : 380000;
  if (Buffer.byteLength(JSON.stringify(state.row)) > limit) {
    throw new BadRequestError("This campaign has reached its review storage limit.");
  }
  await saveReview(state, replacement);
}
