import type { ContentStatus, ContentSummary, ContentType } from '../api/types';
import { formatShortDate } from './format';

// How a piece of content is described wherever it is listed, so the catalog,
// the home page and the calendar all read the same.

const TYPE_LABEL: Record<ContentType, string> = {
  blog: 'Blog post',
  social: 'Social post',
  video: 'Video',
};

export function contentTypeLabel(type: ContentType | null): string {
  return type ? TYPE_LABEL[type] : 'Content';
}

export const CONTENT_STATUS_LABEL: Record<ContentStatus, string> = {
  draft: 'Draft',
  scheduled: 'Scheduled',
  published: 'Published',
  archived: 'Archived',
};

const STATUS_CLASS: Record<ContentStatus, string> = {
  draft: 'bg-secondary-100 text-secondary-700',
  scheduled: 'bg-warning-100 text-warning-800',
  published: 'bg-success-100 text-success-700',
  archived: 'bg-muted text-muted-foreground',
};

export interface ContentStage {
  label: string;
  className: string;
  // The one date that matters at this stage, in words.
  when: string;
}

// One stage per piece, with the date that goes with it: when a draft was
// last touched, when a scheduled piece goes out, when a published one did.
export function contentStage(c: ContentSummary): ContentStage {
  const status = c.status ?? 'draft';
  let when: string;
  if (status === 'scheduled' && c.publish_date) {
    when = `goes out ${formatShortDate(c.publish_date)}`;
  } else if (status === 'published') {
    when = `published ${formatShortDate(c.publish_date ?? c.created_at)}`;
  } else {
    when = `updated ${formatShortDate(c.updated_at || c.created_at)}`;
  }
  return { label: CONTENT_STATUS_LABEL[status], className: STATUS_CLASS[status], when };
}
