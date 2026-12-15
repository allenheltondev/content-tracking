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

// One form for every timestamp, so stored values compare as strings.
function requireInstant(value, name) {
  if (typeof value !== "string" || !ISO_INSTANT_RE.test(value) || Number.isNaN(Date.parse(value))) {
    throw new BadRequestError(`${name} must be an ISO timestamp`);
  }
  return new Date(value).toISOString();
}

function requireId(value, name) {
  if (typeof value !== "string" || !value || value.length > ID_MAX) {
    throw new BadRequestError(`${name} is required`);
  }
  return value;
}

// The detail of a `Narration Updated` event. Returns
// { tenantId, contentId, trackId, status, occurredAt, audioUrl?, publishedAt? }. The audio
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
  out.occurredAt = requireInstant(detail.occurredAt, "occurredAt");
  // The public file can come with any status: a recording that has left the
  // post still reports the file it published for it.
  const hasFile = detail.audioUrl !== undefined && detail.audioUrl !== null;
  if (out.status === "published" && !hasFile) {
    throw new BadRequestError("audioUrl is required when status is published");
  }
  if (hasFile) {
    if (typeof detail.audioUrl !== "string" || detail.audioUrl.length > URL_MAX || !/^https:\/\/[^\s]+$/.test(detail.audioUrl)) {
      throw new BadRequestError("audioUrl must be an https URL");
    }
    out.audioUrl = detail.audioUrl;
    // When the file was published, which is not when this update was made.
    // A producer that leaves it out is saying they are the same.
    out.publishedAt = detail.publishedAt === undefined || detail.publishedAt === null
      ? out.occurredAt
      : requireInstant(detail.publishedAt, "publishedAt");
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
