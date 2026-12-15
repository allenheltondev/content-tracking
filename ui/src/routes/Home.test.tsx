import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Campaign, ContentSummary, RevenueResponse } from '../api/types';

vi.mock('../auth/config', () => ({
  env: { apiBaseUrl: 'https://api.test', awsRegion: 'us-east-1', userPoolClientId: 'test' },
}));
vi.mock('../auth/useApiFetch', async (orig) => ({
  ...(await orig<typeof import('../auth/useApiFetch')>()),
  useApiFetch: () => vi.fn(),
}));
vi.mock('../api/campaigns', () => ({ listAllCampaigns: vi.fn() }));
vi.mock('../api/content', () => ({ listContent: vi.fn() }));
vi.mock('../api/draftReview', () => ({ listReviewAttention: vi.fn() }));
vi.mock('../api/revenue', () => ({ getRevenue: vi.fn() }));
vi.mock('../api/vendors', () => ({ listAllVendors: vi.fn() }));
vi.mock('../components/UploadBriefButton', () => ({ default: () => null }));

const { listAllCampaigns } = await import('../api/campaigns');
const { listContent } = await import('../api/content');
const { listReviewAttention } = await import('../api/draftReview');
const { getRevenue } = await import('../api/revenue');
const { listAllVendors } = await import('../api/vendors');
const { default: Home } = await import('./Home');

function day(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
}

function campaign(id: string, over: Partial<Campaign>): Campaign {
  return {
    campaign_id: id,
    name: id,
    sponsor: null,
    vendor_id: null,
    content_id: null,
    startDate: null,
    endDate: null,
    status: 'active',
    payout: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...over,
  } as Campaign;
}

function piece(id: string, over: Partial<ContentSummary>): ContentSummary {
  return {
    content_id: id,
    title: id,
    type: 'blog',
    status: 'draft',
    campaign_id: null,
    publish_date: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    ...over,
  } as ContentSummary;
}

const revenue = {
  currency: 'USD',
  booked: { amount: 1000, campaignCount: 1 },
  received: { amount: 400, campaignCount: 1 },
  total: { amount: 1000, campaignCount: 1 },
  groups: [],
} as unknown as RevenueResponse;

function renderHome(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Home />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function attentionPanel(): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name: 'Needs attention' });
  return heading.closest('.card') as HTMLElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getRevenue).mockResolvedValue(revenue);
  vi.mocked(listAllVendors).mockResolvedValue({ vendors: [] });
  vi.mocked(listReviewAttention).mockResolvedValue({ reviews: [] });
});

describe('Home', () => {
  it('says so when reviewer feedback fails to load, and keeps the rest of Home working', async () => {
    vi.mocked(listAllCampaigns).mockResolvedValue({ campaigns: [campaign('Overdue', { endDate: day(-2) })] });
    vi.mocked(listContent).mockResolvedValue({ content: [], nextStartKey: null });
    vi.mocked(listReviewAttention).mockRejectedValue(new Error('Service down'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter><Home /></MemoryRouter>
      </QueryClientProvider>,
    );

    const panel = await attentionPanel();
    expect(await within(panel).findByText(/Could not load reviewer feedback: Service down/)).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: /Overdue/ })).toBeInTheDocument();
    // The failure stays a failure, so React Query can retry it. No empty list is cached.
    expect(client.getQueryState(['draft-reviews', 'attention'])?.status).toBe('error');

    vi.mocked(listReviewAttention).mockResolvedValue({ reviews: [] });
    fireEvent.click(within(panel).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(panel).queryByText(/Could not load reviewer feedback/)).not.toBeInTheDocument());
  });

  it('does not claim nothing is waiting when feedback failed to load', async () => {
    // One campaign with nothing due, so the panel renders with no rows.
    vi.mocked(listAllCampaigns).mockResolvedValue({ campaigns: [campaign('Far off', { endDate: day(30) })] });
    vi.mocked(listContent).mockResolvedValue({ content: [], nextStartKey: null });
    vi.mocked(listReviewAttention).mockRejectedValue(new Error('Service down'));
    renderHome();
    const panel = await attentionPanel();
    await within(panel).findByText(/Could not load reviewer feedback/);
    expect(within(panel).queryByText('Nothing is due or waiting on you.')).not.toBeInTheDocument();
  });

  it('lists reviewer feedback that is waiting, and skips a review whose campaign moved on', async () => {
    vi.mocked(listAllCampaigns).mockResolvedValue({
      campaigns: [
        campaign('Acme launch', { content_id: 'P1' }),
        campaign('Approved one', { content_id: 'P2' }),
        campaign('Relinked', { content_id: 'P9' }),
      ],
    });
    vi.mocked(listContent).mockResolvedValue({ content: [], nextStartKey: null });
    const base = { unseen: true, last_activity_at: '2026-01-02T00:00:00.000Z' };
    vi.mocked(listReviewAttention).mockResolvedValue({
      reviews: [
        { ...base, campaign_id: 'Acme launch', content_id: 'P1', waiting: 2, last_reviewer: { author: 'Dana', action: 'comment' } },
        { ...base, campaign_id: 'Approved one', content_id: 'P2', waiting: 0, last_reviewer: { author: 'Sam', action: 'approve' } },
        { ...base, campaign_id: 'Relinked', content_id: 'P3', waiting: 1, last_reviewer: null },
        { ...base, campaign_id: 'Gone', content_id: 'P4', waiting: 1, last_reviewer: null },
      ],
    });
    renderHome();

    const panel = await attentionPanel();
    const waitingLink = await within(panel).findByRole('link', { name: /Acme launch/ });
    expect(waitingLink).toHaveAttribute('href', '/content/P1?tab=review');
    const waiting = waitingLink.closest('li') as HTMLElement;
    expect(waiting).toHaveTextContent('2 threads are waiting for your reply');
    expect(waiting).toHaveTextContent('Reply needed');
    const approved = within(panel).getByRole('link', { name: /Approved one/ }).closest('li') as HTMLElement;
    expect(approved).toHaveTextContent('Sam approved a draft');
    expect(approved).toHaveTextContent('New feedback');
    expect(within(panel).getAllByRole('link')).toHaveLength(2);
  });

  it('lists overdue, due-soon, unpaid and soon-to-publish work, most urgent first', async () => {
    vi.mocked(listAllCampaigns).mockResolvedValue({
      campaigns: [
        campaign('Due soon', { endDate: day(3) }),
        campaign('Overdue', { endDate: day(-2) }),
        campaign('Far off', { endDate: day(30) }),
        campaign('Owed', {
          status: 'completed',
          endDate: day(-40),
          payout: { amount: 500, currency: 'USD', paid: false, paid_at: null, invoice_ref: null },
        }),
        campaign('Settled', {
          status: 'completed',
          payout: { amount: 500, currency: 'USD', paid: true, paid_at: null, invoice_ref: null },
        }),
      ],
    });
    vi.mocked(listContent).mockResolvedValue({
      content: [
        piece('Going out', { status: 'scheduled', publish_date: day(1) }),
        piece('Just a draft', {}),
      ],
      nextStartKey: null,
    });
    renderHome();

    const panel = await attentionPanel();
    const titles = within(panel)
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(titles).toEqual(['Overdue', 'Going out', 'Due soon', 'Owed']);
    expect(within(panel).getByText('2d overdue')).toBeInTheDocument();
    expect(within(panel).getByText('Publishes tomorrow')).toBeInTheDocument();
    expect(within(panel).getByText('Unpaid')).toBeInTheDocument();
  });

  it('reminds about a recent post with no published narration, once some post has one', async () => {
    const narration = {
      status: 'published' as const,
      track_id: 't1',
      audio_url: 'https://cdn.example/a.mp3',
      published_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    vi.mocked(listAllCampaigns).mockResolvedValue({ campaigns: [campaign('Far off', { endDate: day(60) })] });
    vi.mocked(listContent).mockResolvedValue({
      content: [
        piece('Narrated long ago', { status: 'published', publish_date: day(-90), narration }),
        piece('Fresh post', { status: 'published', publish_date: day(-1), narration: null }),
      ],
      nextStartKey: null,
    });
    renderHome();

    const panel = await attentionPanel();
    const link = await within(panel).findByRole('link', { name: /Fresh post/ });
    expect(link).toHaveAttribute('href', '/content/Fresh post?tab=distribute');
    expect(within(link.closest('li') as HTMLElement).getByText(/No narration recorded/)).toBeInTheDocument();
    expect(within(panel).queryByRole('link', { name: /Narrated long ago/ })).toBeNull();
  });

  it('says so when nothing is waiting', async () => {
    vi.mocked(listAllCampaigns).mockResolvedValue({ campaigns: [campaign('Far off', { endDate: day(30) })] });
    vi.mocked(listContent).mockResolvedValue({ content: [piece('Just a draft', {})], nextStartKey: null });
    renderHome();

    const panel = await attentionPanel();
    expect(within(panel).getByText('Nothing is due or waiting on you.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Just a draft' })).toBeInTheDocument();
  });
});
