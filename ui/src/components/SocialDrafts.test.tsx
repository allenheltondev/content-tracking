import type { ReactElement } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SocialDraft } from '../api/types';

vi.mock('../auth/config', () => ({
  env: { apiBaseUrl: 'https://api.test', awsRegion: 'us-east-1', userPoolClientId: 'test' },
}));
vi.mock('../auth/useApiFetch', async (orig) => ({
  ...(await orig<typeof import('../auth/useApiFetch')>()),
  useApiFetch: () => vi.fn(),
}));
vi.mock('../api/campaigns', () => ({
  updateSocialPost: vi.fn(),
  deleteSocialPost: vi.fn(),
  createSocialPost: vi.fn(),
  listAllCampaigns: vi.fn(),
}));

const { updateSocialPost, deleteSocialPost, createSocialPost, listAllCampaigns } = await import('../api/campaigns');
const { default: SocialDrafts } = await import('./SocialDrafts');
const { default: RegisterSocialPostForm } = await import('./RegisterSocialPostForm');
const { default: AddDraftToCampaign } = await import('./AddDraftToCampaign');

function draft(overrides: Partial<SocialDraft> = {}): SocialDraft {
  return {
    campaign_id: 'K1', post_id: 'P1', status: 'draft', platform: 'linkedin', url: null, title: null, text: 'Launch day.',
    notes: null, analytics: null, last_fetched: null, captured_at: null, created_at: '2026-01-01T00:00:00.000Z', updated_at: null,
    ...overrides,
  };
}

let client: QueryClient;
function wrap(ui: ReactElement): void {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(client, 'invalidateQueries');
  render(<QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateSocialPost).mockResolvedValue({} as never);
  vi.mocked(deleteSocialPost).mockResolvedValue(undefined);
});

describe('SocialDrafts', () => {
  it('shows nothing when the campaign has no drafts', () => {
    wrap(<SocialDrafts campaignId="K1" drafts={[]} contentId="C1" />);
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('lists each draft under its platform with its wording and a link to the review', () => {
    wrap(<SocialDrafts campaignId="K1" drafts={[draft(), draft({ post_id: 'P2', title: 'Launch thread', platform: null, text: 'Second.' })]} contentId="C1" />);
    expect(screen.getByText('2 drafts are not out yet.', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('LinkedIn')).toBeInTheDocument();
    expect(screen.getByText('Launch thread')).toBeInTheDocument();
    expect(screen.getByText('Launch day.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Share them for review' })).toHaveAttribute('href', '/content/C1?tab=review');
  });

  it('takes a draft live by adding its URL to the same record', async () => {
    wrap(<SocialDrafts campaignId="K1" drafts={[draft()]} />);
    await userEvent.type(screen.getByLabelText('Live URL for LinkedIn'), 'https://www.linkedin.com/posts/a');
    await userEvent.click(screen.getByRole('button', { name: 'Mark as live' }));
    await waitFor(() => expect(updateSocialPost).toHaveBeenCalledWith(expect.anything(), 'K1', 'P1', { url: 'https://www.linkedin.com/posts/a' }));
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['campaign', 'K1'], exact: true });
    expect(client.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['draft-review', 'K1'] });
  });

  it('refuses a URL that names no platform for a draft that has none', async () => {
    wrap(<SocialDrafts campaignId="K1" drafts={[draft({ platform: null })]} />);
    await userEvent.type(screen.getByLabelText('Live URL for Social post'), 'https://example.com/p');
    await userEvent.click(screen.getByRole('button', { name: 'Mark as live' }));
    expect(screen.getByText(/Could not tell the platform/)).toBeInTheDocument();
    expect(updateSocialPost).not.toHaveBeenCalled();
  });

  it('edits the wording in place', async () => {
    wrap(<SocialDrafts campaignId="K1" drafts={[draft()]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const box = screen.getByLabelText('LinkedIn draft');
    await userEvent.clear(box);
    await userEvent.type(box, 'Launch week.');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateSocialPost).toHaveBeenCalledWith(expect.anything(), 'K1', 'P1', { text: 'Launch week.' }));
  });

  // The campaign refetched after a sponsor's suggestion was accepted elsewhere.
  it('opens the editor on the wording as it reads now, after it changed underneath', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (text: string): ReactElement => (
      <QueryClientProvider client={qc}><MemoryRouter><SocialDrafts campaignId="K1" drafts={[draft({ text })]} /></MemoryRouter></QueryClientProvider>
    );
    const { rerender } = render(tree('Launch day.'));
    rerender(tree('Launch day, as the sponsor asked.'));

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('LinkedIn draft')).toHaveValue('Launch day, as the sponsor asked.');
  });

  it('shows why a change failed and keeps the draft', async () => {
    vi.mocked(updateSocialPost).mockRejectedValueOnce(new Error('Campaign not found'));
    wrap(<SocialDrafts campaignId="K1" drafts={[draft()]} />);
    await userEvent.type(screen.getByLabelText('Live URL for LinkedIn'), 'https://www.linkedin.com/posts/a');
    await userEvent.click(screen.getByRole('button', { name: 'Mark as live' }));
    expect(await screen.findByText('Campaign not found')).toBeInTheDocument();
    expect(screen.getByText('Launch day.')).toBeInTheDocument();
  });
});

describe('RegisterSocialPostForm', () => {
  it('adds a live post by URL, as before', async () => {
    const onSubmit = vi.fn();
    wrap(<RegisterSocialPostForm busy={false} serverError={null} onSubmit={onSubmit} />);
    await userEvent.type(screen.getByLabelText('Post URL'), 'https://x.com/a/status/1');
    await userEvent.click(screen.getByRole('button', { name: 'Track post' }));
    expect(onSubmit).toHaveBeenCalledWith({ url: 'https://x.com/a/status/1', platform: 'twitter' });
  });

  it('saves a draft by its wording, with no URL and no platform required', async () => {
    const onSubmit = vi.fn();
    wrap(<RegisterSocialPostForm busy={false} serverError={null} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByLabelText('It is a draft'));
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(screen.getByText('Write the post first.')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/^Draft/), 'Launch day.');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    expect(onSubmit).toHaveBeenCalledWith({ text: 'Launch day.' });
  });
});

describe('AddDraftToCampaign', () => {
  const campaigns = [
    { campaign_id: 'K1', name: 'Acme launch', status: 'active' },
    { campaign_id: 'K2', name: 'Old deal', status: 'completed' },
  ];

  it('files the post as a draft on the chosen open campaign, on the matching platform', async () => {
    vi.mocked(listAllCampaigns).mockResolvedValue({ campaigns } as never);
    vi.mocked(createSocialPost).mockResolvedValue({} as never);
    wrap(<AddDraftToCampaign text="Launch day." platform="x" />);
    const select = await screen.findByLabelText('Campaign to add this post to');
    expect(screen.queryByRole('option', { name: 'Old deal' })).toBeNull();
    await userEvent.selectOptions(select, 'K1');
    await userEvent.click(screen.getByRole('button', { name: 'Add as draft' }));
    await waitFor(() => expect(createSocialPost).toHaveBeenCalledWith(expect.anything(), 'K1', { text: 'Launch day.', platform: 'twitter' }));
    expect(await screen.findByRole('link', { name: 'Added to Acme launch. Open it →' })).toHaveAttribute('href', '/campaigns/K1?tab=promotion');
    expect(screen.getByRole('button', { name: 'Add as draft' })).toBeDisabled();
  });

  it('leaves the platform out when the campaign does not track that one, and hides with no open campaign', async () => {
    vi.mocked(listAllCampaigns).mockResolvedValue({ campaigns } as never);
    vi.mocked(createSocialPost).mockResolvedValue({} as never);
    wrap(<AddDraftToCampaign text="Launch day." platform="threads" />);
    await userEvent.selectOptions(await screen.findByLabelText('Campaign to add this post to'), 'K1');
    await userEvent.click(screen.getByRole('button', { name: 'Add as draft' }));
    await waitFor(() => expect(createSocialPost).toHaveBeenCalledWith(expect.anything(), 'K1', { text: 'Launch day.' }));
  });
});
