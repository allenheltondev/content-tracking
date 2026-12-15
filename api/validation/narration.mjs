import { BadRequestError } from "../services/errors.mjs";
import { linkedTrack } from "../services/narration-state.mjs";
import { ULID_RE } from "./common.mjs";

// Validation + formatting for a post's narration: the recording of it made in
// the Audio Enhancer app. That app reports each change as a `Narration
// Updated` event (see functions/narration-updated); the latest state is kept
// on the content item and returned with it.

// What the audio app reports. `unlinked` is never stored: it ends the link.
export const NARRATION_EVENT_STATUSES = ["recorded", "enhanced", "published", "unlinked"];

const ID_MAX = 200;
const URL_MAX = 2000;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function requireId(value, name) {
  if (typeof value !== "string" || !value || value.length > ID_MAX) {
    throw new BadRequestError(`${name} is required`);
  }
  return value;
}

// The detail of a `Narration Updated` event. Returns
// { tenantId, contentId, trackId, status, audioUrl?, occurredAt }. The audio
// app signs users in from the same pool, so its `userId` (the Cognito sub) is
// the tenant id here.
export function validateNarrationUpdate(detail) {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    throw new BadRequestError("detail must be an object");
  }
  const out = {
    tenantId: requireId(detail.userId, "userId"),
    contentId: requireId(detail.contentId, "contentId"),
    trackId: requireId(detail.trackId, "trackId"),
  };
  if (!ULID_RE.test(out.contentId)) throw new BadRequestError("contentId must be a content id");
  if (!NARRATION_EVENT_STATUSES.includes(detail.status)) {
    throw new BadRequestError(`status must be one of: ${NARRATION_EVENT_STATUSES.join(", ")}`);
  }
  out.status = detail.status;
  if (typeof detail.occurredAt !== "string" || !ISO_INSTANT_RE.test(detail.occurredAt) || Number.isNaN(Date.parse(detail.occurredAt))) {
    throw new BadRequestError("occurredAt must be an ISO timestamp");
  }
  // One form for every timestamp, so stored values compare as strings.
  out.occurredAt = new Date(detail.occurredAt).toISOString();
  if (out.status === "published") {
    if (typeof detail.audioUrl !== "string" || detail.audioUrl.length > URL_MAX || !/^https:\/\/[^\s]+$/.test(detail.audioUrl)) {
      throw new BadRequestError("audioUrl must be an https URL when status is published");
    }
    out.audioUrl = detail.audioUrl;
  }
  return out;
}

// Response shape, or null for a piece with no narration: no linked recording
// and no public file. `status` is where the linked recording stands, or
// `published` when only the file remains. `audio_url` is the public file,
// which stays up while a newer recording is in progress.
export function formatNarration(narration) {
  if (!narration || typeof narration !== "object") return null;
  const link = linkedTrack(narration);
  const published = narration.published ?? null;
  if (!link && !published) return null;
  return {
    status: link ? link.status : "published",
    track_id: link?.trackId ?? null,
    audio_url: published?.audioUrl ?? null,
    published_at: published?.at ?? null,
    updated_at: link && (!published || link.at > published.at) ? link.at : published.at,
  };
}
