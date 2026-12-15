import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Content } from '../api/types';

const review = { get: vi.fn() };
vi.mock('../auth/useApiFetch', () => ({ useApiFetch: () => vi.fn() }));
vi.mock('../api/campaigns', () => ({ getCampaign: vi.fn() }));
vi.mock('../api/content', () => ({ getContentAnalytics: vi.fn() }));
vi.mock('../api/draftReview', () => ({ draftReviewApi: () => review }));

const { getCampaign } = await import('../api/campaigns');
const { getContentAnalytics } = await import('../api/content');
const { default: ContentProgress } = await import('./ContentProgress');

function piece(over: Partial<Content>): Content {
  return { content_id: 'C1', type: 'blog', title: 'Post', slug: 'post', status: 'published', content_markdown: 'Body', campaign_id: null, publish_date: '2026-12-01', narration: null, ...over } as Content;
}

function show(content: Content, activeTab: 'write' | 'distribute' = 'write') {
  const onSelectTab = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ContentProgress content={content} activeTab={activeTab} onSelectTab={onSelectTab} audioAppUrl="https://audio.example.com" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onSelectTab;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getContentAnalytics).mockResolvedValue({ content_id: 'C1', publish_variants: [], stats: [] });
});

describe('ContentProgress', () => {
  it('shows the steps, marks the next one and opens the recorder for a post with no narration', async () => {
    show(piece({}));
    const steps = within(screen.getByRole('list', { name: 'Progress' })).getAllByRole('listitem');
    expect(steps.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Write'), expect.stringContaining('Publish'), expect.stringContaining('Narrate'), expect.stringContaining('Cross-post'),
    ]);
    expect(steps[2].querySelector('[aria-current="step"]')).not.toBeNull();
    expect(screen.getByRole('link', { name: /Record narration/ })).toHaveAttribute('href', 'https://audio.example.com/#/record/C1');
    expect(getCampaign).not.toHaveBeenCalled();
    expect(review.get).not.toHaveBeenCalled();
  });

  it('moves to the tab that holds the next step, and offers no link to the tab already open', async () => {
    const narrated = piece({ narration: { status: 'published', track_id: 't', audio_url: 'https://cdn.example/a.mp3', published_at: null, updated_at: 'x' } });
    const onSelectTab = show(narrated);
    fireEvent.click(await screen.findByRole('button', { name: /Cross-post/ }));
    expect(onSelectTab).toHaveBeenCalledWith('distribute');
  });

  it('hides the action when its tab is already open', async () => {
    const narrated = piece({ narration: { status: 'published', track_id: 't', audio_url: 'https://cdn.example/a.mp3', published_at: null, updated_at: 'x' } });
    show(narrated, 'distribute');
    expect(await screen.findByText('Published. No copies are cross-posted yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cross-post/ })).toBeNull();
  });

  it('reads the sponsor review and tracked posts for a campaign piece', async () => {
    review.get.mockResolvedValue({ revision: 1, token: 'tok', threads: [], drafts: [{ id: 'C1', title: 'Post', text: 'Body', version: 'v', primary: true, approvals: [] }] });
    vi.mocked(getCampaign).mockResolvedValue({ campaign: { campaign_id: 'K1' }, social_posts: [] } as never);
    show(piece({ status: 'draft', campaign_id: 'K1' }));
    expect(await screen.findByText('The draft is with the sponsor for review.')).toBeInTheDocument();
    expect(screen.getByText(/Sponsor review/)).toBeInTheDocument();
    expect(screen.getByText(/Promote/)).toBeInTheDocument();
  });
});
