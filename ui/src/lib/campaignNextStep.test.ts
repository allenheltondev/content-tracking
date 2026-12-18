import { describe, it, expect } from 'vitest';
import type { CampaignDetailResponse } from '../api/types';
import { campaignNextStep } from './campaignNextStep';

function day(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
}

const unpaid = { amount: 500, currency: 'USD', paid: false, paid_at: null, invoice_ref: null };

function bundle(
  campaign: Record<string, unknown> = {},
  rest: Partial<Record<'brief' | 'draft' | 'social_posts' | 'social_drafts' | 'content_posts', unknown>> = {},
): CampaignDetailResponse {
  return {
    campaign: { campaign_id: 'K1', name: 'Acme', status: 'active', deliverable_type: 'blog', ...campaign },
    links: [],
    social_posts: [],
    content_posts: [],
    brief: null,
    draft: null,
    ...rest,
  } as unknown as CampaignDetailResponse;
}

describe('campaignNextStep', () => {
  it('walks a campaign from brief to draft to live URL to posts', () => {
    expect(campaignNextStep(bundle()).action).toEqual({ label: 'Add the brief', tab: 'brief' });
    expect(campaignNextStep(bundle({}, { brief: {} })).action).toEqual({ label: 'Add the draft', tab: 'draft' });
    expect(campaignNextStep(bundle({}, { brief: {}, draft: {} })).action).toEqual({ label: 'Add the URL', tab: 'promotion' });
    expect(campaignNextStep(bundle({ blog_url: 'https://x.test/p' })).action).toEqual({ label: 'Add posts', tab: 'promotion' });
  });

  it('reads the video URL for a video campaign', () => {
    const step = campaignNextStep(bundle({ deliverable_type: 'youtube', blog_url: 'https://x.test/p' }, { draft: {} }));
    expect(step.text).toBe("The draft is in. Add the video's URL once it is live.");
  });

  it('counts down to the due date once posts are tracked, and flags a passed one', () => {
    const live = { blog_url: 'https://x.test/p' };
    const posts = { social_posts: [{}], content_posts: [{}] };
    expect(campaignNextStep(bundle({ ...live, endDate: day(3) }, posts)).text).toBe('Live with 2 posts tracked. Due in 3d.');
    expect(campaignNextStep(bundle({ ...live, endDate: day(-2) }, posts)).text).toMatch(/^Due 2d ago with 2 posts tracked\./);
    expect(campaignNextStep(bundle(live, { social_posts: [{}] })).text).toBe('Live with 1 post tracked.');
  });

  it('points at the payout when delivered work is unpaid', () => {
    const live = { blog_url: 'https://x.test/p', payout: unpaid };
    expect(campaignNextStep(bundle({ ...live, status: 'completed' }))).toEqual({
      text: 'Delivered. $500 is not marked paid.',
      action: { label: 'Open payout', tab: 'deal' },
    });
    expect(campaignNextStep(bundle({ ...live, status: 'monitoring' }, { social_posts: [{}] })).action?.tab).toBe('deal');
    expect(campaignNextStep(bundle({ status: 'completed', payout: { ...unpaid, paid: true } })).text).toBe('Delivered and paid.');
  });

  it('points at written drafts when nothing is live yet, and stops once a post is', () => {
    const live = { blog_url: 'https://blog.example/p' };
    const one = campaignNextStep(bundle(live, { social_drafts: [{}] }));
    expect(one.text).toBe("The post is live. 1 social draft is written. Add each one's URL once it is posted.");
    expect(one.action).toEqual({ label: 'Open drafts', tab: 'promotion' });
    expect(campaignNextStep(bundle(live, { social_drafts: [{}, {}] })).text).toContain('2 social drafts are written');
    expect(campaignNextStep(bundle(live, { social_drafts: [{}], social_posts: [{}] })).text).toBe('Live with 1 post tracked.');
  });
});
