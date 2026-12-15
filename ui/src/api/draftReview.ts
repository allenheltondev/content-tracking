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
