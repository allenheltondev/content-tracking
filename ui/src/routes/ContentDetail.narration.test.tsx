import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import type { Content } from '../api/types';

vi.mock('../auth/config', () => ({
  env: { apiBaseUrl: 'https://api.test', awsRegion: 'us-east-1', userPoolClientId: 'test' },
}));
vi.mock('../auth/useApiFetch', async (orig) => ({
  ...(await orig<typeof import('../auth/useApiFetch')>()),
  useApiFetch: () => vi.fn(),
}));
vi.mock('../api/content', async (orig) => ({
  ...(await orig<typeof import('../api/content')>()),
  getContent: vi.fn(),
  getContentAnalytics: vi.fn(),
}));
vi.mock('../api/crosspostSettings', async (orig) => ({
  ...(await orig<typeof import('../api/crosspostSettings')>()),
  getCrosspostSettings: vi.fn(),
}));
vi.mock('../components/review/ContentReview', () => ({ default: () => null }));
vi.mock('../components/MarkdownLazy', () => ({ default: () => null }));
vi.mock('../lib/narration', async (orig) => ({
  ...(await orig<typeof import('../lib/narration')>()),
  AUDIO_APP_URL: 'https://audio.example.com',
}));

const { getContent, getContentAnalytics } = await import('../api/content');
const { getCrosspostSettings } = await import('../api/crosspostSettings');
const { default: ContentDetail } = await import('./ContentDetail');

const POST = {
  content_id: 'C1', type: 'blog', source: 'owned', title: 'Post', slug: 'post', description: null, status: 'published',
  tags: [], categories: [], canonical_url: null, canonical_path: null, campaign_id: null, publish_date: '2026-12-01',
  links: {}, narration: null, content_markdown: 'Body', created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
} as unknown as Content;
const NARRATED = {
  ...POST,
  narration: { status: 'published', track_id: 't1', audio_url: 'https://cdn.example/post.mp3', published_at: '2026-12-02T00:00:00.000Z', updated_at: '2026-12-02T00:00:00.000Z' },
} as Content;

function renderAt(path: string): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/content/:contentId" element={<ContentDetail />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// Leaving for another browser tab and coming back.
async function leaveAndReturn(): Promise<void> {
  await act(async () => { focusManager.setFocused(false); });
  await act(async () => { focusManager.setFocused(true); });
}

const step = (name: string): HTMLElement =>
  within(screen.getByRole('list', { name: 'Progress' })).getByText(name).closest('li') as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  focusManager.setFocused(undefined);
  vi.mocked(getContentAnalytics).mockResolvedValue({ content_id: 'C1', publish_variants: [], stats: [] });
  vi.mocked(getCrosspostSettings).mockRejectedValue(new Error('not needed'));
});

describe('ContentDetail narration', () => {
  it('picks up a narration recorded from the Write tab when you come back', async () => {
    vi.mocked(getContent).mockResolvedValueOnce(POST).mockResolvedValue(NARRATED);
    renderAt('/content/C1');

    // The strip sends you to the recorder from Write, not only from Distribute.
    expect(await screen.findByRole('link', { name: /Record narration/ })).toHaveAttribute('href', 'https://audio.example.com/#/record/C1');
    expect(step('Narrate')).toHaveTextContent('next');

    await leaveAndReturn();

    expect(await screen.findByText('Published. No copies are cross-posted yet.')).toBeInTheDocument();
    expect(step('Narrate')).toHaveTextContent('done');
    expect(getContent).toHaveBeenCalledTimes(2);
  });

  it('does not refetch on return for a piece that cannot be narrated', async () => {
    vi.mocked(getContent).mockResolvedValue({ ...POST, type: 'video' } as Content);
    renderAt('/content/C1');
    await screen.findByRole('list', { name: 'Progress' });
    await leaveAndReturn();
    expect(getContent).toHaveBeenCalledTimes(1);
  });

  it('reads the narration again from the card when the report is late', async () => {
    vi.mocked(getContent).mockResolvedValueOnce(POST).mockResolvedValue(NARRATED);
    renderAt('/content/C1?tab=distribute');
    expect(await screen.findByText('No narration')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('The narration is public.')).toBeInTheDocument();
  });
});
