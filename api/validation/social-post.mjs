import { BadRequestError } from "../services/errors.mjs";

// Social posts are the actual published posts on a platform (the tweet,
// the LinkedIn update, the Instagram post) — distinct from the short
// Links this stack mints for click tracking. The Chrome extension reads
// their URLs for active campaigns and writes captured engagement metrics
// back via PUT .../analytics.

export const VALID_PLATFORMS = new Set(["twitter", "linkedin", "instagram", "bluesky"]);

const URL_MAX = 2048;
const NOTES_MAX = 1000;
const METRIC_KEY_MAX = 40;
const MAX_METRIC_KEYS = 30;
const METRIC_VALUE_MAX = 1e15;

// Maps a post URL's host to one of the supported platforms so callers can
// register a post by URL alone. x.com and twitter.com both map to
// "twitter" so historical and current links land on the same adapter.
export function derivePlatform(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  if (host === "twitter.com" || host === "x.com" || host.endsWith(".twitter.com")) {
    return "twitter";
  }
  if (host === "linkedin.com" || host.endsWith(".linkedin.com")) {
    return "linkedin";
  }
  if (host === "instagram.com" || host.endsWith(".instagram.com")) {
    return "instagram";
  }
  // Bluesky post permalinks live on bsky.app (bsky.app/profile/<id>/post/<rkey>).
  if (host === "bsky.app" || host.endsWith(".bsky.app")) {
    return "bluesky";
  }
  return null;
}

export const SOCIAL_TEXT_MAX = 10000;
export const SOCIAL_TITLE_MAX = 100;

function requireObject(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestError("request body must be a JSON object");
  }
}

function validateUrl(url) {
  if (typeof url !== "string" || url.length === 0) {
    throw new BadRequestError("url is required");
  }
  if (!/^https?:\/\//i.test(url)) {
    throw new BadRequestError("url must be http or https");
  }
  if (url.length > URL_MAX) {
    throw new BadRequestError(`url exceeds ${URL_MAX} chars`);
  }
  return url;
}

function validatePlatform(platform) {
  if (!VALID_PLATFORMS.has(platform)) {
    throw new BadRequestError(`platform must be one of ${[...VALID_PLATFORMS].join(", ")}`);
  }
  return platform;
}

function validateNotes(notes) {
  if (typeof notes !== "string" || notes.length > NOTES_MAX) {
    throw new BadRequestError(`notes must be a string up to ${NOTES_MAX} chars`);
  }
  return notes;
}

// The post's wording, kept from the first draft through sponsor review to the
// live post.
function validateText(text) {
  if (typeof text !== "string" || text.trim().length === 0 || text.length > SOCIAL_TEXT_MAX) {
    throw new BadRequestError(`text must be a non-empty string up to ${SOCIAL_TEXT_MAX} chars`);
  }
  return text;
}

function validateTitle(title) {
  if (typeof title !== "string" || title.trim().length === 0 || title.length > SOCIAL_TITLE_MAX) {
    throw new BadRequestError(`title must be a non-empty string up to ${SOCIAL_TITLE_MAX} chars`);
  }
  return title;
}

const given = (value) => value !== undefined && value !== null;

// A social post is one record from draft to live. It starts with its wording
// (`text`), its live `url`, or both. One with no url is a draft: it is not
// tracked for engagement until the url is added.
export function validateSocialPostCreate(body) {
  requireObject(body);
  const { url, platform, notes, text, title } = body;
  if (!given(url) && !given(text)) {
    throw new BadRequestError("url or text is required");
  }

  const out = {};
  if (given(url)) out.url = validateUrl(url);
  if (given(text)) out.text = validateText(text);
  if (given(title)) out.title = validateTitle(title);

  if (given(platform)) {
    out.platform = validatePlatform(platform);
  } else if (out.url) {
    out.platform = derivePlatform(out.url);
    if (!out.platform) {
      throw new BadRequestError(
        `could not infer platform from url; pass platform as one of ${[...VALID_PLATFORMS].join(", ")}`,
      );
    }
  }

  if (given(notes)) out.notes = validateNotes(notes);
  return out;
}

// PATCH: any of url, text, title, platform, notes. Adding the url is what
// takes a draft live. A null text, title or notes clears it; the url cannot
// be cleared, since engagement is recorded against it. A new url names the
// platform when it can; `needsPlatform` tells the route that it could not,
// so the post must already have one.
export function validateSocialPostUpdate(body) {
  requireObject(body);
  const out = {};
  if (body.url !== undefined) out.url = validateUrl(body.url);
  if (body.platform !== undefined) out.platform = validatePlatform(body.platform);
  else if (out.url) {
    const derived = derivePlatform(out.url);
    if (derived) out.platform = derived;
    else out.needsPlatform = true;
  }
  for (const [field, validate] of [["text", validateText], ["title", validateTitle], ["notes", validateNotes]]) {
    if (body[field] === undefined) continue;
    out[field] = body[field] === null ? null : validate(body[field]);
  }
  if (Object.keys(out).filter((key) => key !== "needsPlatform").length === 0) {
    throw new BadRequestError("give at least one of url, text, title, platform, notes");
  }
  return out;
}

// The extension PUTs captured engagement here. `metrics` is an open map of
// metric name -> count so each platform adapter can report whatever it
// extracts (likes, reposts, replies, views, impressions, ...) without a
// schema change. `capturedAt` is the client-observed timestamp; the
// authoritative `lastFetched` is stamped server-side on write.
export function validateAnalyticsUpdate(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new BadRequestError("request body must be a JSON object");
  }

  const { metrics, capturedAt } = body;

  if (typeof metrics !== "object" || metrics === null || Array.isArray(metrics)) {
    throw new BadRequestError("metrics must be an object of metric name to count");
  }
  const entries = Object.entries(metrics);
  if (entries.length === 0) {
    throw new BadRequestError("metrics must contain at least one metric");
  }
  if (entries.length > MAX_METRIC_KEYS) {
    throw new BadRequestError(`metrics may contain at most ${MAX_METRIC_KEYS} keys`);
  }
  const cleanMetrics = {};
  for (const [key, value] of entries) {
    if (typeof key !== "string" || key.length === 0 || key.length > METRIC_KEY_MAX) {
      throw new BadRequestError(`metric names must be 1-${METRIC_KEY_MAX} chars`);
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > METRIC_VALUE_MAX) {
      throw new BadRequestError(`metric "${key}" must be a non-negative finite number`);
    }
    cleanMetrics[key] = value;
  }

  const out = { metrics: cleanMetrics };

  if (capturedAt !== undefined && capturedAt !== null) {
    if (typeof capturedAt !== "string" || isNaN(Date.parse(capturedAt))) {
      throw new BadRequestError("capturedAt must be an ISO date-time string");
    }
    out.capturedAt = capturedAt;
  }

  return out;
}

export const formatSocialPost = (row) => ({
  campaign_id: row.campaignId,
  post_id: row.postId,
  status: row.url ? "live" : "draft",
  platform: row.platform ?? null,
  url: row.url ?? null,
  title: row.title ?? null,
  text: row.text ?? null,
  notes: row.notes ?? null,
  analytics: row.analytics ?? null,
  last_fetched: row.lastFetched ?? null,
  captured_at: row.capturedAt ?? null,
  created_at: row.createdAt,
  updated_at: row.updatedAt ?? null,
});
