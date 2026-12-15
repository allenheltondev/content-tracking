import type { ReactElement } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { getCampaign } from '../api/campaigns';
import { getContentAnalytics } from '../api/content';
import { draftReviewApi } from '../api/draftReview';
import type { Content } from '../api/types';
import { contentProgress, type ContentTab, type ProgressStep } from '../lib/contentProgress';
import { AUDIO_APP_URL, recordNarrationUrl } from '../lib/narration';

interface Props {
  content: Content;
  activeTab: ContentTab;
  onSelectTab: (tab: ContentTab) => void;
  // The audio app's address. Null leaves the recorder link out.
  audioAppUrl?: string | null;
}

// Where a piece stands across everything that happens to it: written,
// reviewed by the sponsor, published, narrated, cross-posted, promoted. One
// row of steps and one line naming the next thing to do. Each query here
// shares its key with the section that owns the data, so nothing loads twice.
export default function ContentProgress({ content, activeTab, onSelectTab, audioAppUrl = AUDIO_APP_URL }: Props): ReactElement {
  const apiFetch = useApiFetch();
  const campaignId = content.campaign_id;
  const isBlog = content.type === 'blog';

  const analytics = useQuery({
    queryKey: ['content', content.content_id, 'analytics'],
    queryFn: () => getContentAnalytics(apiFetch, content.content_id),
    enabled: isBlog,
  });
  const campaign = useQuery({
    queryKey: ['campaign', campaignId],
    queryFn: () => getCampaign(apiFetch, campaignId as string),
    enabled: Boolean(campaignId),
  });
  const review = useQuery({
    queryKey: ['draft-review', campaignId, undefined],
    queryFn: draftReviewApi(apiFetch, campaignId as string).get,
    enabled: Boolean(campaignId),
    retry: false,
  });

  const { steps, next } = contentProgress({
    content,
    review: review.data,
    crossposts: analytics.data?.publish_variants.filter((v) => v.url).length,
    promoPosts: campaign.data?.social_posts?.length,
    recordUrl: audioAppUrl ? recordNarrationUrl(audioAppUrl, content.content_id) : null,
  });
  const current = steps.find((s) => !s.done)?.key;
  const action = next.action;
  // No pointer to the tab that is already open.
  const showAction = action && !('tab' in action && action.tab === activeTab);

  return (
    <div className="space-y-2">
      <ol className="flex flex-wrap items-center gap-x-1 gap-y-2 text-xs" aria-label="Progress">
        {steps.map((step, i) => (
          <li key={step.key} className="flex items-center gap-1">
            {i > 0 && <span aria-hidden="true" className="h-px w-3 bg-border" />}
            <Step step={step} current={step.key === current} />
          </li>
        ))}
      </ol>
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm text-foreground">
        <span className="font-medium">Next:</span>
        <span>{next.text}</span>
        {showAction && 'tab' in action && (
          <button type="button" className="btn-link" onClick={() => onSelectTab(action.tab)}>
            {action.label} →
          </button>
        )}
        {showAction && 'to' in action && (
          <Link className="btn-link" to={action.to}>{action.label} →</Link>
        )}
        {showAction && 'href' in action && (
          <a className="btn-link" href={action.href} target="_blank" rel="noreferrer">{action.label} ↗</a>
        )}
      </p>
    </div>
  );
}

function Step({ step, current }: { step: ProgressStep; current: boolean }): ReactElement {
  const tone = step.done
    ? 'bg-success-100 text-success-700'
    : current
      ? 'bg-primary-100 text-primary-700'
      : 'bg-muted text-muted-foreground';
  const state = step.done ? 'done' : current ? 'next' : 'not started';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${tone}`}
      aria-current={current ? 'step' : undefined}
    >
      <span aria-hidden="true">{step.done ? '✓' : current ? '●' : '○'}</span>
      {step.label}
      {step.note && <span className="font-normal">· {step.note}</span>}
      <span className="sr-only">, {state}</span>
    </span>
  );
}
