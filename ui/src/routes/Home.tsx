import type { ReactElement, ReactNode } from 'react';
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { listAllCampaigns } from '../api/campaigns';
import { getRevenue } from '../api/revenue';
import { listContent } from '../api/content';
import { postsMissingNarration } from '../lib/narration';
import { listReviewAttention, type ReviewAttention } from '../api/draftReview';
import type { Campaign, ContentSummary } from '../api/types';
import PageHeader from '../components/PageHeader';
import UploadBriefButton from '../components/UploadBriefButton';
import { contentStage, contentTypeLabel } from '../lib/content';
import { daysUntil, formatMoney, formatShortDate, titleCase } from '../lib/format';
import { useSponsorName } from '../lib/useSponsorName';

const CURRENT_YEAR = new Date().getUTCFullYear();

// How far ahead a deadline or a publish date counts as "coming up".
const SOON_DAYS = 7;

type Tone = 'error' | 'warning' | 'neutral';

const TONE_CLASS: Record<Tone, string> = {
  error: 'bg-error-100 text-error-700',
  warning: 'bg-warning-100 text-warning-800',
  neutral: 'bg-secondary-100 text-secondary-700',
};

interface AttentionItem {
  key: string;
  to: string;
  title: string;
  detail: string;
  pill: string;
  tone: Tone;
  // Sort key: the most overdue first, then the nearest date.
  rank: number;
}

// Home answers one question: what needs me today? It lists the work with a
// date attached first, then the content and campaigns still in flight, then
// how the year's sponsorship money is tracking.
export default function Home(): ReactElement {
  const apiFetch = useApiFetch();
  const sponsorName = useSponsorName();

  // The key keeps the ['content'] prefix so creating content elsewhere
  // invalidates this too, but stays distinct from the Content route's
  // infinite query. Best-effort: a content failure leaves the campaign half
  // of the page working.
  const contentQuery = useQuery({
    queryKey: ['content', { view: 'dashboard' }],
    queryFn: () =>
      listContent(apiFetch, {}).catch(() => ({ content: [] as ContentSummary[], nextStartKey: null })),
  });
  const campaignsQuery = useQuery({
    queryKey: ['campaigns'],
    queryFn: () => listAllCampaigns(apiFetch),
  });
  const revenueQuery = useQuery({
    queryKey: ['revenue', { year: CURRENT_YEAR, grouping: 'month' }],
    queryFn: () => getRevenue(apiFetch, { year: CURRENT_YEAR, grouping: 'month' }),
  });

  // A failure here is shown in the panel, not swallowed: an empty list would
  // read as "no feedback". The rest of Home does not depend on it.
  const reviewsQuery = useQuery({
    queryKey: ['draft-reviews', 'attention'],
    queryFn: () => listReviewAttention(apiFetch),
  });

  const content = contentQuery.data?.content;
  const campaigns = campaignsQuery.data?.campaigns;
  const revenue = revenueQuery.data;

  const attention = useMemo(
    () => buildAttention(content ?? [], campaigns ?? [], reviewsQuery.data?.reviews ?? [], sponsorName),
    [content, campaigns, reviewsQuery.data, sponsorName],
  );

  const inProgress = useMemo(
    () =>
      (content ?? [])
        .filter((c) => c.status === 'draft' || c.status === 'scheduled')
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, 6),
    [content],
  );

  const recentlyPublished = useMemo(
    () =>
      (content ?? [])
        .filter((c) => c.status === 'published')
        .sort((a, b) => publishedOn(b).localeCompare(publishedOn(a)))
        .slice(0, 4),
    [content],
  );

  const openCampaigns = useMemo(
    () =>
      (campaigns ?? [])
        .filter((c) => c.status !== 'completed')
        // Dated campaigns first, nearest deadline at the top.
        .sort((a, b) => (a.endDate ?? '9999').localeCompare(b.endDate ?? '9999'))
        .slice(0, 6),
    [campaigns],
  );

  const errorObj = campaignsQuery.error ?? revenueQuery.error;
  if (errorObj) {
    return (
      <section className="space-y-4">
        <PageHeader title="Home" />
        <p className="form-error">Could not load your home page: {(errorObj as Error).message}</p>
      </section>
    );
  }

  if (content === undefined || campaigns === undefined || revenue === undefined) {
    return (
      <section className="space-y-6">
        <PageHeader title="Home" />
        <p className="text-muted-foreground">Loading...</p>
      </section>
    );
  }

  const actions = (
    <>
      <UploadBriefButton className="btn btn-secondary w-auto" />
      <Link to="/content?new=1" className="btn btn-primary w-auto">
        New content
      </Link>
    </>
  );

  if (content.length === 0 && campaigns.length === 0) {
    return (
      <section className="space-y-6">
        <PageHeader title="Home" actions={actions} />
        <div className="card card-body text-center py-16 space-y-2">
          <p className="font-medium text-foreground">Nothing here yet</p>
          <p className="text-sm text-muted-foreground">
            Add your first piece of content, or upload a sponsor brief to start a campaign.
          </p>
        </div>
      </section>
    );
  }

  const outstanding = revenue.booked.amount - revenue.received.amount;

  return (
    <section className="space-y-6">
      <PageHeader
        title="Home"
        description="What needs you today, and what is still in flight."
        actions={actions}
      />

      <Panel title="Needs attention">
        {reviewsQuery.isError && (
          <p className="form-error py-2">
            Could not load reviewer feedback: {(reviewsQuery.error as Error).message}{' '}
            <button type="button" className="btn-link" onClick={() => void reviewsQuery.refetch()}>
              Retry
            </button>
          </p>
        )}
        {attention.length === 0 ? (
          !reviewsQuery.isError && <EmptyRow message="Nothing is due or waiting on you." />
        ) : (
          <ul className="divide-y divide-border">
            {attention.map((item) => (
              <Row
                key={item.key}
                to={item.to}
                title={item.title}
                detail={item.detail}
                right={<span className={`status-pill ${TONE_CLASS[item.tone]}`}>{item.pill}</span>}
              />
            ))}
          </ul>
        )}
      </Panel>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <div className="space-y-6">
          <Panel
            title="Content in progress"
            action={<Link to="/content" className="btn-link">All content</Link>}
          >
            {inProgress.length === 0 ? (
              <EmptyRow message="No drafts or scheduled pieces." />
            ) : (
              <ul className="divide-y divide-border">
                {inProgress.map((c) => (
                  <ContentRow key={c.content_id} content={c} />
                ))}
              </ul>
            )}
          </Panel>

          {recentlyPublished.length > 0 && (
            <Panel title="Recently published">
              <ul className="divide-y divide-border">
                {recentlyPublished.map((c) => (
                  <ContentRow key={c.content_id} content={c} />
                ))}
              </ul>
            </Panel>
          )}
        </div>

        <div className="space-y-6">
          <Panel
            title="Open campaigns"
            action={<Link to="/campaigns" className="btn-link">All campaigns</Link>}
          >
            {openCampaigns.length === 0 ? (
              <EmptyRow message="No open campaigns." />
            ) : (
              <ul className="divide-y divide-border">
                {openCampaigns.map((c) => (
                  <Row
                    key={c.campaign_id}
                    to={`/campaigns/${c.campaign_id}`}
                    title={c.name}
                    detail={[
                      sponsorName(c),
                      c.endDate ? `due ${formatShortDate(c.endDate)}` : null,
                      c.payout ? formatMoney(c.payout.amount, c.payout.currency) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    right={<span className={`status-pill status-${c.status}`}>{titleCase(c.status)}</span>}
                  />
                ))}
              </ul>
            )}
          </Panel>

          <Panel
            title={`Sponsorship revenue in ${CURRENT_YEAR}`}
            action={<Link to="/revenue" className="btn-link">Revenue</Link>}
          >
            <dl className="grid grid-cols-3 gap-4">
              <Money label="Booked" value={formatMoney(revenue.booked.amount, revenue.currency)} />
              <Money label="Received" value={formatMoney(revenue.received.amount, revenue.currency)} />
              <Money
                label="Outstanding"
                value={formatMoney(outstanding, revenue.currency)}
                className={outstanding > 0 ? 'text-warning-700' : 'text-success-700'}
              />
            </dl>
          </Panel>
        </div>
      </div>
    </section>
  );
}

// What a reviewer did last, for the line under the campaign's name.
function reviewDetail(review: ReviewAttention): string {
  const who = review.last_reviewer?.author ?? 'A reviewer';
  if (review.waiting > 0) {
    return `${review.waiting} ${review.waiting === 1 ? 'thread is' : 'threads are'} waiting for your reply`;
  }
  return review.last_reviewer?.action === 'approve' ? `${who} approved a draft` : `${who} left feedback`;
}

// Everything with a date that has passed or lands within the week, finished
// work that has not been paid, and reviewer feedback not yet dealt with.
function buildAttention(
  content: ContentSummary[],
  campaigns: Campaign[],
  reviews: ReviewAttention[],
  sponsorName: (c: Campaign) => string | null,
): AttentionItem[] {
  const items: AttentionItem[] = [];

  for (const c of campaigns) {
    const to = `/campaigns/${c.campaign_id}`;
    const sponsor = sponsorName(c);
    const inFlight = c.status === 'draft' || c.status === 'active';

    if (inFlight && c.endDate) {
      const days = daysUntil(c.endDate);
      if (days <= SOON_DAYS) {
        items.push({
          key: `due-${c.campaign_id}`,
          to,
          title: c.name,
          detail: [sponsor, `Campaign due ${formatShortDate(c.endDate)}`].filter(Boolean).join(' · '),
          pill: dueLabel(days),
          tone: days < 0 ? 'error' : 'warning',
          rank: days,
        });
      }
    }

    // Delivered work that still has money owed.
    if (!inFlight && c.payout && !c.payout.paid) {
      items.push({
        key: `unpaid-${c.campaign_id}`,
        to,
        title: c.name,
        detail: [sponsor, `${formatMoney(c.payout.amount, c.payout.currency)} not marked paid`]
          .filter(Boolean)
          .join(' · '),
        pill: 'Unpaid',
        tone: 'warning',
        rank: SOON_DAYS + 1,
      });
    }
  }

  const campaignById = new Map(campaigns.map((c) => [c.campaign_id, c]));
  for (const review of reviews) {
    // A review whose campaign has since moved to another piece is stale.
    const c = campaignById.get(review.campaign_id);
    if (!c || c.content_id !== review.content_id) continue;
    items.push({
      key: `review-${review.campaign_id}`,
      to: `/content/${review.content_id}?tab=review`,
      title: c.name,
      detail: [sponsorName(c), reviewDetail(review)].filter(Boolean).join(' · '),
      pill: review.waiting > 0 ? 'Reply needed' : 'New feedback',
      tone: review.waiting > 0 ? 'warning' : 'neutral',
      // Alongside work due today: after anything overdue, before the week ahead.
      rank: 0,
    });
  }

  for (const c of postsMissingNarration(content)) {
    items.push({
      key: `narration-${c.content_id}`,
      to: `/content/${c.content_id}?tab=distribute`,
      title: c.title,
      detail: c.narration
        ? `Published ${formatShortDate(c.publish_date as string)} · The recording is not published yet`
        : `Published ${formatShortDate(c.publish_date as string)} · No narration recorded`,
      pill: 'Narration',
      tone: 'neutral',
      // After the week's dated work: a reminder, not a deadline.
      rank: SOON_DAYS + 2,
    });
  }

  for (const c of content) {
    if (c.status !== 'scheduled' || !c.publish_date) continue;
    const days = daysUntil(c.publish_date);
    if (days > SOON_DAYS) continue;
    items.push({
      key: `publish-${c.content_id}`,
      to: `/content/${c.content_id}`,
      title: c.title,
      detail:
        days < 0
          ? `Scheduled for ${formatShortDate(c.publish_date)} and still not published`
          : `${contentTypeLabel(c.type)} scheduled for ${formatShortDate(c.publish_date)}`,
      pill: days < 0 ? 'Past its date' : publishLabel(days),
      tone: days < 0 ? 'error' : 'neutral',
      rank: days,
    });
  }

  return items.sort((a, b) => a.rank - b.rank);
}

function dueLabel(days: number): string {
  if (days < 0) return `${Math.abs(days)}d overdue`;
  if (days === 0) return 'Due today';
  if (days === 1) return 'Due tomorrow';
  return `Due in ${days}d`;
}

function publishLabel(days: number): string {
  if (days === 0) return 'Publishes today';
  if (days === 1) return 'Publishes tomorrow';
  return `Publishes in ${days}d`;
}

// The day a published piece went out, for ordering the recent list.
function publishedOn(c: ContentSummary): string {
  return c.publish_date ?? c.created_at.slice(0, 10);
}

function ContentRow({ content }: { content: ContentSummary }): ReactElement {
  const stage = contentStage(content);
  return (
    <Row
      to={`/content/${content.content_id}`}
      title={content.title}
      detail={[contentTypeLabel(content.type), stage.when, content.campaign_id ? 'Sponsored' : null]
        .filter(Boolean)
        .join(' · ')}
      right={<span className={`status-pill ${stage.className}`}>{stage.label}</span>}
    />
  );
}

function Row({
  to,
  title,
  detail,
  right,
}: {
  to: string;
  title: string;
  detail: string;
  right: ReactNode;
}): ReactElement {
  return (
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Link
            to={to}
            className="text-sm font-medium text-foreground hover:text-primary-600 hover:underline truncate block"
          >
            {title}
          </Link>
          {detail && <p className="text-xs text-muted-foreground truncate">{detail}</p>}
        </div>
        <div className="shrink-0">{right}</div>
      </div>
    </li>
  );
}

function Panel({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="card">
      <div className="card-header flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-foreground">{title}</h2>
        {action}
      </div>
      <div className="card-body">{children}</div>
    </div>
  );
}

function Money({
  label,
  value,
  className = 'text-foreground',
}: {
  label: string;
  value: string;
  className?: string;
}): ReactElement {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className={`text-xl font-semibold mt-1 tabular-nums ${className}`}>{value}</dd>
    </div>
  );
}

function EmptyRow({ message }: { message: string }): ReactElement {
  return <p className="text-sm text-muted-foreground py-2">{message}</p>;
}
