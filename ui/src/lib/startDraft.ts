import type { ApiFetch } from '../auth/useApiFetch';
import { ApiError } from '../auth/useApiFetch';
import { createContent } from '../api/content';
import type { Content, ContentType } from '../api/types';
import { slugify } from './text';

const SLUG_MAX = 200;
const TITLE_MAX = 300;

export interface DraftSeed {
  type: ContentType;
  title: string;
  body: string;
  description?: string;
}

// A short, readable title from free text: its first line, cut at a word.
export function titleFrom(text: string, max = 80): string {
  const line = text.trim().split('\n')[0].trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

// A title the API accepts: trimmed and cut to its length limit. Create and
// update both go through this, so a title that saved once keeps saving.
export function draftTitle(title: string): string {
  return title.trim().slice(0, TITLE_MAX);
}

// The server keeps this prefix for the drafts it creates with a campaign and
// refuses it on any other piece (see campaignDraftSlug in the API).
const RESERVED_SLUG_PREFIX = 'campaign-draft-';

// Exported for its test.
export function draftSlug(title: string, suffix?: string): string {
  const base = slugify(title).slice(0, SLUG_MAX - 16).replace(/-+$/, '') || 'draft';
  const slug = suffix ? `${base}-${suffix}` : base;
  // A title like "Campaign draft review" would land in the reserved
  // namespace, so it moves out of it before the first request.
  return slug.startsWith(RESERVED_SLUG_PREFIX) ? `post-${slug}` : slug;
}

// Starts a draft piece of content from somewhere else in the app (a Radar
// angle, a Compose draft). The slug comes from the title. Slugs are unique,
// so when the title's slug is taken the draft gets a short suffix; it is a
// draft, and the slug can be edited before it is published.
export async function startDraft(apiFetch: ApiFetch, seed: DraftSeed): Promise<Content> {
  const title = draftTitle(seed.title);
  const params = {
    type: seed.type,
    source: 'owned' as const,
    status: 'draft' as const,
    title,
    content_markdown: seed.body,
    ...(seed.description ? { description: seed.description.slice(0, 1000) } : {}),
  };
  try {
    return await createContent(apiFetch, { ...params, slug: draftSlug(title) });
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 409) throw err;
    const suffix = Date.now().toString(36).slice(-5);
    return createContent(apiFetch, { ...params, slug: draftSlug(title, suffix) });
  }
}
