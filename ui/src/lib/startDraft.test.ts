import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../auth/config', () => ({
  env: { apiBaseUrl: 'https://api.test', awsRegion: 'us-east-1', userPoolClientId: 'test' },
}));
vi.mock('../api/content', () => ({ createContent: vi.fn() }));

const { ApiError } = await import('../auth/useApiFetch');
const { createContent } = await import('../api/content');
const { startDraft, titleFrom, draftSlug } = await import('./startDraft');
// The server's own rule, so the two cannot drift apart unnoticed.
// @ts-expect-error The API is plain JavaScript and ships no types.
const { isReservedSlug } = await import('../../../api/validation/content.mjs');

const apiFetch = vi.fn();

beforeEach(() => vi.clearAllMocks());

describe('startDraft', () => {
  it('creates an owned draft with a slug from the title', async () => {
    vi.mocked(createContent).mockResolvedValue({ content_id: 'C1' } as never);
    await startDraft(apiFetch, { type: 'blog', title: ' Why queues beat cron ', body: 'Notes.', description: 'An angle.' });
    expect(createContent).toHaveBeenCalledWith(apiFetch, {
      type: 'blog', source: 'owned', status: 'draft', title: 'Why queues beat cron',
      content_markdown: 'Notes.', description: 'An angle.', slug: 'why-queues-beat-cron',
    });
  });

  it('retries once with a suffixed slug when the slug is taken', async () => {
    vi.mocked(createContent)
      .mockRejectedValueOnce(new ApiError(409, 'Slug "x" is already used', null))
      .mockResolvedValueOnce({ content_id: 'C2' } as never);
    const made = await startDraft(apiFetch, { type: 'social', title: 'Same title', body: 'b' });
    expect(made.content_id).toBe('C2');
    expect(vi.mocked(createContent).mock.calls[1][1].slug).toMatch(/^same-title-[a-z0-9]{1,5}$/);
  });

  it('keeps a title out of the slug prefix the server reserves', async () => {
    vi.mocked(createContent).mockResolvedValue({ content_id: 'C3' } as never);
    await startDraft(apiFetch, { type: 'blog', title: 'Campaign draft review', body: 'b' });
    const { slug } = vi.mocked(createContent).mock.calls[0][1];
    expect(slug).toBe('post-campaign-draft-review');
    expect(isReservedSlug(slug)).toBe(false);
  });

  it('keeps the suffixed retry slug out of the reserved prefix too', () => {
    // "Campaign draft" alone is allowed; its suffixed form would not be.
    expect(isReservedSlug(draftSlug('Campaign draft'))).toBe(false);
    expect(isReservedSlug(draftSlug('Campaign draft', 'ab12c'))).toBe(false);
    expect(isReservedSlug('campaign-draft-ab12c')).toBe(true);
  });

  it('does not retry other failures', async () => {
    vi.mocked(createContent).mockRejectedValue(new ApiError(400, 'bad', null));
    await expect(startDraft(apiFetch, { type: 'blog', title: 't', body: 'b' })).rejects.toThrow('bad');
    expect(createContent).toHaveBeenCalledTimes(1);
  });

  it('falls back to a generic slug for a title with no letters or digits', async () => {
    vi.mocked(createContent).mockResolvedValue({ content_id: 'C1' } as never);
    await startDraft(apiFetch, { type: 'social', title: '🚀🚀', body: 'b' });
    expect(vi.mocked(createContent).mock.calls[0][1].slug).toBe('draft');
  });
});

describe('titleFrom', () => {
  it('uses the first line and cuts long text at a word', () => {
    expect(titleFrom('Short one\nmore')).toBe('Short one');
    const long = titleFrom('word '.repeat(40));
    expect(long.length).toBeLessThanOrEqual(81);
    expect(long.endsWith('…')).toBe(true);
  });
});
