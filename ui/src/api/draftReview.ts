import type { ApiFetch } from '../auth/useApiFetch';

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
  // Owner only: a reviewer has written since the creator last opened it.
  unseen?: boolean;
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

export function listReviewAttention(api: ApiFetch): Promise<{ reviews: ReviewAttention[] }> {
  return api<{ reviews: ReviewAttention[] }>('/reviews/attention');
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
