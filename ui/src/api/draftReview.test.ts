import { describe, it, expect, vi } from 'vitest';
import { listReviewAttention, type ReviewAttention } from './draftReview';

function review(campaignId: string): ReviewAttention {
  return {
    campaign_id: campaignId, content_id: `P-${campaignId}`, waiting: 1, unseen: true,
    last_activity_at: null, last_reviewer: null,
  };
}

describe('listReviewAttention', () => {
  it('walks every page, so feedback behind a first page of stale reviews is not lost', async () => {
    // A page can end early (large reviews), and the reviews on it can all be
    // stale ones the caller filters out. The live one is on the second page.
    const api = vi.fn()
      .mockResolvedValueOnce({ reviews: [review('stale-1'), review('stale-2')], nextStartKey: 'next' })
      .mockResolvedValueOnce({ reviews: [review('live')], nextStartKey: null });

    const { reviews } = await listReviewAttention(api);

    expect(reviews.map((r) => r.campaign_id)).toEqual(['stale-1', 'stale-2', 'live']);
    expect(api).toHaveBeenNthCalledWith(1, '/reviews/attention', { query: { limit: 100, startKey: undefined } });
    expect(api).toHaveBeenNthCalledWith(2, '/reviews/attention', { query: { limit: 100, startKey: 'next' } });
  });
});
