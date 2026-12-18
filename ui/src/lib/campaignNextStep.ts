import type { CampaignDetailResponse } from '../api/types';
import { daysUntil, formatMoney } from './format';

// The campaign workspace's sections, in the order the work happens.
export type CampaignTab = 'deal' | 'brief' | 'draft' | 'promotion' | 'results';

export interface CampaignNextStep {
  // Where the campaign stands, in a sentence.
  text: string;
  // The one section that moves it on.
  action?: { label: string; tab: CampaignTab };
}

// Reads where a campaign is from what it already holds (brief, draft, the
// live deliverable, tracked posts, payout) and names the single next step.
export function campaignNextStep(bundle: CampaignDetailResponse): CampaignNextStep {
  const { campaign, brief, draft } = bundle;
  const isVideo = campaign.deliverable_type === 'youtube';
  const noun = isVideo ? 'video' : 'post';
  const liveUrl = isVideo ? campaign.youtube_url : campaign.blog_url;
  const tracked = (bundle.social_posts?.length ?? 0) + (bundle.content_posts?.length ?? 0);
  const drafts = bundle.social_drafts?.length ?? 0;
  const payout = campaign.payout ?? null;
  const owed = payout && !payout.paid ? formatMoney(payout.amount, payout.currency) : null;

  if (campaign.status === 'completed') {
    if (owed) {
      return { text: `Delivered. ${owed} is not marked paid.`, action: { label: 'Open payout', tab: 'deal' } };
    }
    return {
      text: payout ? 'Delivered and paid.' : 'Delivered.',
      action: { label: 'Sponsor report', tab: 'results' },
    };
  }

  if (!liveUrl) {
    if (!brief && !draft) {
      return { text: 'Start with the sponsor brief.', action: { label: 'Add the brief', tab: 'brief' } };
    }
    if (!draft) {
      return { text: 'The brief is in. The draft comes next.', action: { label: 'Add the draft', tab: 'draft' } };
    }
    return {
      text: `The draft is in. Add the ${noun}'s URL once it is live.`,
      action: { label: 'Add the URL', tab: 'promotion' },
    };
  }

  if (tracked === 0 && drafts > 0) {
    return {
      text: `The ${noun} is live. ${drafts === 1 ? '1 social draft is' : `${drafts} social drafts are`} written. Add each one's URL once it is posted.`,
      action: { label: 'Open drafts', tab: 'promotion' },
    };
  }

  if (tracked === 0) {
    return {
      text: `The ${noun} is live. Track the social posts that promote it.`,
      action: { label: 'Add posts', tab: 'promotion' },
    };
  }

  if (campaign.status === 'monitoring' && owed) {
    return { text: `Watching results. ${owed} is not marked paid.`, action: { label: 'Open payout', tab: 'deal' } };
  }

  const postCount = `${tracked} post${tracked === 1 ? '' : 's'} tracked`;
  const seeResults = { label: 'See results', tab: 'results' as const };
  if (campaign.status !== 'monitoring' && campaign.endDate) {
    const days = daysUntil(campaign.endDate);
    if (days < 0) {
      return {
        text: `Due ${Math.abs(days)}d ago with ${postCount}. Set the status to Monitoring or Completed once everything is delivered.`,
        action: seeResults,
      };
    }
    return {
      text: `Live with ${postCount}. ${days === 0 ? 'Due today.' : `Due in ${days}d.`}`,
      action: seeResults,
    };
  }
  return { text: `Live with ${postCount}.`, action: seeResults };
}
