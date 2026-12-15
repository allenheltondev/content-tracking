import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ContentSummary } from '../api/types';

vi.mock('../auth/config', () => ({
  env: { apiBaseUrl: 'https://api.test', awsRegion: 'us-east-1', userPoolClientId: 'test' },
}));
vi.mock('../auth/useApiFetch', async (orig) => ({
  ...(await orig<typeof import('../auth/useApiFetch')>()),
  useApiFetch: () => vi.fn(),
}));
vi.mock('../api/campaigns', () => ({ listAllCampaigns: vi.fn() }));
vi.mock('../api/content', () => ({ listAllContent: vi.fn() }));

const { listAllCampaigns } = await import('../api/campaigns');
const { listAllContent } = await import('../api/content');
const { default: Calendar } = await import('./Calendar');

const today = new Date().toISOString();
const todayDate = today.slice(0, 10);

describe('Calendar', () => {
  it('keeps showing content and reports the failure when campaigns do not load', async () => {
    vi.mocked(listAllContent).mockResolvedValue({
      content: [
        { content_id: 'c1', title: 'Post going out', type: 'blog', status: 'scheduled', publish_date: todayDate, created_at: today, updated_at: today } as ContentSummary,
      ],
    } as Awaited<ReturnType<typeof listAllContent>>);
    vi.mocked(listAllCampaigns).mockRejectedValue(new Error('Network down'));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter><Calendar /></MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Post going out')).toBeInTheDocument();
    expect(await screen.findByText(/Could not load campaigns, so due dates are missing: Network down/)).toBeInTheDocument();
    // The failure stays a failure under the key Home shares. No empty list is cached.
    expect(client.getQueryState(['campaigns'])?.status).toBe('error');
    expect(client.getQueryData(['campaigns'])).toBeUndefined();
  });
});
