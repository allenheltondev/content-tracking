import { BadRequestError, ConflictError } from "../services/errors.mjs";

export function reviewText(value, max = 4000, allowEmpty = false) {
  if (typeof value !== "string" || value.length > max || (!allowEmpty && !value.trim())) {
    throw new BadRequestError(`Enter valid text up to ${max} characters.`);
  }
  return value;
}

export function validateAction(body, owner, revision) {
  const actions = owner
    ? ["seen", "share", "revoke", "clearClosed", "deletePost", "post", "reply", "resolve", "accept", "reject"]
    : ["comment", "suggest", "reply", "approve"];
  if (!actions.includes(body?.action)) throw new BadRequestError("Invalid review action.");
  if (body.revision !== revision) throw new ConflictError("Feedback changed. Refresh and try again.");
}

export function validateSelection(body, draft) {
  const { start, quote, version } = body;
  reviewText(quote, 2000);
  if (!draft || draft.version !== version || !Number.isSafeInteger(start) || start < 0 ||
      !draft.text.startsWith(quote, start)) {
    throw new ConflictError("Draft changed. Refresh and select the text again.");
  }
  return { start, quote, version, draftId: draft.id };
}

export function reviewerIdentity(body) {
  const email = reviewText(body.email, 254).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new BadRequestError("Enter a valid email address.");
  }
  const author = reviewText(body.author ?? "", 80, true).trim() || "Reviewer";
  return { email, author };
}

// True while a reviewer has written since the creator last opened or changed
// the review.
export function hasUnseenFeedback(row) {
  return (row.reviewerActivityAt ?? "") > (row.ownerSeenAt ?? "");
}

export function formatReviewAttention(row) {
  return {
    campaign_id: row.campaignId,
    content_id: row.contentId,
    waiting: row.waiting ?? 0,
    unseen: hasUnseenFeedback(row),
    last_activity_at: row.reviewerActivityAt ?? null,
    last_reviewer: row.lastReviewer ?? null,
  };
}
