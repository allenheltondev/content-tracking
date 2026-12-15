import type { ApiFetch } from '../auth/useApiFetch';
import { fetchAllPages } from './pagination';

export interface Draft {
  id: string;
  title: string;
  text: string;
  version: string;
  primary?: boolean;
  approvals: { author: string; email?: string; at: string }[];
}

export interface Thread {
  id: string;
  draftId: string;
  version: string;
  quote: string;
  overlap?: boolean;
  kind: 'comment' | 'suggest';
  status: string;
  messages: { author: string; email?: string; creator: boolean; text: string; at: string }[];
}

export interface Review {
  revision: number;
  drafts: Draft[];
  threads: Thread[];
  token?: string;
  expires?: number;
  // Owner only: a reviewer has written since the creator last opened it,
  // and the revision of the latest reviewer write.
  unseen?: boolean;
  reviewerRevision?: number;
}

// A review with feedback the creator has not dealt with yet.
export interface ReviewAttention {
  campaign_id: string;
  content_id: string;
  // Open threads whose last message is a reviewer's.
  waiting: number;
  unseen: boolean;
  last_activity_at: string | null;
  last_reviewer: { author: string; action: string } | null;
}

// The endpoint's largest page.
const ATTENTION_PAGE_SIZE = 100;

interface ReviewAttentionPage {
  reviews: ReviewAttention[];
  nextStartKey: string | null;
}

// Every review that needs the creator. All pages are walked: a page can end
// early when the reviews on it are large, and a stale review that the caller
// filters out can sit ahead of a live one.
export async function listReviewAttention(api: ApiFetch): Promise<{ reviews: ReviewAttention[] }> {
  const pages = await fetchAllPages((startKey) =>
    api<ReviewAttentionPage>('/reviews/attention', { query: { limit: ATTENTION_PAGE_SIZE, startKey } }));
  return { reviews: pages.flatMap((p) => p.reviews) };
}

export function draftReviewApi(api: ApiFetch, campaignId: string, token?: string) {
  const id = encodeURIComponent(campaignId);
  const path = token ? `/public/reviews/${id}` : `/campaigns/${id}/review`;
  const headers = token ? { 'X-Review-Token': token } : undefined;
  return {
    get: () => api<Review>(path, { headers }),
    change: (body: Record<string, unknown>) => api<void>(path, { method: 'PUT', headers, body }),
  };
}
