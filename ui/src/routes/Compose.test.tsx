import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../auth/config', () => ({
  env: { apiBaseUrl: 'https://api.test', awsRegion: 'us-east-1', userPoolClientId: 'test' },
}));
vi.mock('../auth/useApiFetch', async (orig) => ({
  ...(await orig<typeof import('../auth/useApiFetch')>()),
  useApiFetch: () => vi.fn(),
}));
vi.mock('../auth/useAuth', () => ({ useAuth: () => ({ getAccessToken: vi.fn() }) }));
vi.mock('../api/voice', async (orig) => ({
  ...(await orig<typeof import('../api/voice')>()),
  composeVoice: vi.fn(),
  createVoiceSample: vi.fn(),
}));
vi.mock('../api/content', () => ({ createContent: vi.fn(), updateContent: vi.fn() }));
vi.mock('../components/MarkdownLazy', () => ({ default: () => null }));

const { ApiError } = await import('../auth/useApiFetch');
const { composeVoice } = await import('../api/voice');
const { createContent, updateContent } = await import('../api/content');
const { default: Compose } = await import('./Compose');

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function renderCompose(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter><Compose /></MemoryRouter>
    </QueryClientProvider>,
  );
}

const topicBox = (): HTMLElement => screen.getByPlaceholderText(/Why I stopped writing/);
const selects = (): HTMLSelectElement[] => screen.getAllByRole('combobox') as HTMLSelectElement[];

// Generates a draft from the form as it stands and returns its body field.
async function compose(topic: string, post: string, title?: string): Promise<HTMLTextAreaElement> {
  vi.mocked(composeVoice).mockResolvedValueOnce({ post, title } as never);
  fireEvent.change(topicBox(), { target: { value: topic } });
  fireEvent.click(screen.getByRole('button', { name: /^Compose/ }));
  return (await screen.findByDisplayValue(post)) as HTMLTextAreaElement;
}

beforeEach(() => vi.clearAllMocks());

describe('Compose: save as content', () => {
  it('does not mark an edit made during the save as saved, and updates the same record next', async () => {
    renderCompose();
    const body = await compose('Queues', 'First text');
    const pending = deferred<{ content_id: string }>();
    vi.mocked(createContent).mockReturnValueOnce(pending.promise as never);

    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    // Nothing can replace the draft while its save is in flight.
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Compose again' })).toBeDisabled();
    // Editing stays open, and the old response must not cover the edit.
    fireEvent.change(body, { target: { value: 'Edited while saving' } });
    pending.resolve({ content_id: 'C1' });

    const update = await screen.findByRole('button', { name: 'Update content' });
    expect(screen.queryByText(/Saved to content/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open saved content/ })).toHaveAttribute('href', '/content/C1');
    expect(vi.mocked(createContent).mock.calls[0][1].content_markdown).toBe('First text');

    vi.mocked(updateContent).mockResolvedValueOnce({ content_id: 'C1' } as never);
    fireEvent.click(update);
    expect(await screen.findByRole('link', { name: /Saved to content/ })).toHaveAttribute('href', '/content/C1');
    expect(updateContent).toHaveBeenCalledWith(expect.anything(), 'C1', {
      title: 'Queues',
      content_markdown: 'Edited while saving',
    });
    // One record for the draft: the edit never creates a second one.
    expect(createContent).toHaveBeenCalledTimes(1);
  });

  it('starts a new record for a regenerated draft', async () => {
    renderCompose();
    await compose('Queues', 'First text');
    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C1' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    await screen.findByRole('link', { name: /Saved to content/ });

    vi.mocked(composeVoice).mockResolvedValueOnce({ post: 'Second text' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }));
    await screen.findByDisplayValue('Second text');
    expect(screen.queryByRole('link', { name: /content/ })).not.toBeInTheDocument();

    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C2' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    expect(await screen.findByRole('link', { name: /Saved to content/ })).toHaveAttribute('href', '/content/C2');
    expect(updateContent).not.toHaveBeenCalled();
  });

  it('saves with the format and topic the draft was generated from', async () => {
    renderCompose();
    // Generate a blog post, then set the form up for a different next run.
    fireEvent.change(selects()[0], { target: { value: 'blog' } });
    await compose('Queues beat cron', 'A long post.');
    fireEvent.change(selects()[0], { target: { value: 'x' } });
    fireEvent.change(selects()[1], { target: { value: 'social' } });
    fireEvent.change(topicBox(), { target: { value: 'Something unrelated' } });

    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C1' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    await waitFor(() => expect(createContent).toHaveBeenCalled());
    expect(vi.mocked(createContent).mock.calls[0][1]).toMatchObject({
      type: 'blog',
      title: 'Queues beat cron',
      content_markdown: 'A long post.',
    });
  });

  it('sends the same shortened title on update as on create', async () => {
    renderCompose();
    fireEvent.change(selects()[0], { target: { value: 'blog' } });
    const body = await compose('Queues', 'A long post.', 'T'.repeat(301));
    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C1' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    await screen.findByRole('link', { name: /Saved to content/ });

    fireEvent.change(body, { target: { value: 'Edited body.' } });
    vi.mocked(updateContent).mockResolvedValueOnce({ content_id: 'C1' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Update content' }));
    await waitFor(() => expect(updateContent).toHaveBeenCalled());
    const created = vi.mocked(createContent).mock.calls[0][1].title;
    expect(created).toHaveLength(300);
    expect(vi.mocked(updateContent).mock.calls[0][2].title).toBe(created);
  });

  it('offers a separate copy after a version conflict and updates that copy on later saves', async () => {
    renderCompose();
    const body = await compose('Queues', 'First text');
    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C1', updated_at: 'v1' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    await screen.findByRole('link', { name: /Saved to content/ });

    fireEvent.change(body, { target: { value: 'Local edits' } });
    vi.mocked(updateContent).mockRejectedValueOnce(new ApiError(409, 'Conflict', null));
    fireEvent.click(screen.getByRole('button', { name: 'Update content' }));
    const copy = await screen.findByRole('button', { name: 'Save as new content' });
    expect(body).toHaveValue('Local edits');
    expect(screen.getByRole('link', { name: /Open latest version/ })).toHaveAttribute('href', '/content/C1');
    expect(createContent).toHaveBeenCalledTimes(1);

    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C2', updated_at: 'v2' } as never);
    fireEvent.click(copy);
    expect(await screen.findByRole('link', { name: /Saved to content/ })).toHaveAttribute('href', '/content/C2');
    expect(vi.mocked(createContent).mock.calls[1][1].content_markdown).toBe('Local edits');
    fireEvent.change(body, { target: { value: 'More edits' } });
    vi.mocked(updateContent).mockResolvedValueOnce({ content_id: 'C2', updated_at: 'v3' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Update content' }));
    await waitFor(() => expect(updateContent).toHaveBeenLastCalledWith(expect.anything(), 'C2',
      expect.objectContaining({ expected_updated_at: 'v2', content_markdown: 'More edits' })));
  });

  it('goes back to creating when the saved record is gone', async () => {
    renderCompose();
    const body = await compose('Queues', 'First text');
    vi.mocked(createContent).mockResolvedValueOnce({ content_id: 'C1' } as never);
    fireEvent.click(screen.getByRole('button', { name: 'Save as content' }));
    await screen.findByRole('link', { name: /Saved to content/ });

    fireEvent.change(body, { target: { value: 'Edited' } });
    vi.mocked(updateContent).mockRejectedValueOnce(new ApiError(404, 'Content not found', null));
    fireEvent.click(screen.getByRole('button', { name: 'Update content' }));
    expect(await screen.findByText('Content not found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as content' })).toBeInTheDocument();
  });
});
