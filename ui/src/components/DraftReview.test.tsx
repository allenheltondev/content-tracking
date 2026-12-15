import { it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DraftReview from './DraftReview';

const api = vi.hoisted(() => vi.fn());
vi.mock('../auth/useApiFetch', () => ({ useApiFetch: () => api }));

const draft = { approvals: [], title: 'Article', id: 'piece', version: 'v1', text: 'one two one', primary: true };

function show(token?: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DraftReview campaignId="C" token={token} />
    </QueryClientProvider>,
  );
}

it('submits the exact selection and typed name without showing owner controls', async () => {
  api.mockResolvedValue({ revision: 4, drafts: [draft], threads: [] });
  show('secret');
  fireEvent.click(await screen.findByText('Select text for feedback'));
  const article = screen.getByLabelText('Select text in Article') as HTMLTextAreaElement;
  expect(screen.queryByText('Create review link')).toBeNull();
  fireEvent.change(screen.getByPlaceholderText('Your email'), { target: { value: 'sam@example.org' } });
  fireEvent.change(screen.getByPlaceholderText('Your name (optional)'), { target: { value: 'Sam' } });
  article.focus();
  article.setSelectionRange(8, 11);
  fireEvent.keyUp(article, { key: 'ArrowLeft', shiftKey: true });
  fireEvent.change(screen.getByPlaceholderText('Your comment'), { target: { value: 'Why?' } });
  fireEvent.click(screen.getByText('Submit feedback'));
  await waitFor(() => expect(api).toHaveBeenCalledWith('/public/reviews/C', {
    headers: { 'X-Review-Token': 'secret' },
    method: 'PUT',
    body: { action: 'comment', text: 'Why?', author: 'Sam', email: 'sam@example.org', draftId: 'piece', version: 'v1', revision: 4, start: 8, quote: 'one' },
  }));
});

it('keeps rejection available for an outdated social suggestion', async () => {
  api.mockResolvedValue({
    revision: 5, drafts: [draft, { ...draft, primary: false, id: 'social' }],
    threads: [{ id: 't', draftId: 'social', version: 'old', kind: 'suggest', status: 'open',
      quote: 'one', messages: [{ author: 'Sam', text: 'three' }] }],
  });
  show();
  expect(await screen.findByText('Accept')).toBeDisabled();
  expect(screen.getByText('Reject')).toBeEnabled();
});

it('allows approval of just the social draft with email alone', async () => {
  api.mockResolvedValue({
    revision: 6, drafts: [draft, { ...draft, id: 'post', primary: false, version: 'v2' }], threads: [],
  });
  show('secret');
  const buttons = await screen.findAllByText('Looks good');
  expect(buttons[1]).toBeDisabled();
  fireEvent.change(screen.getByPlaceholderText('Your email'), { target: { value: 'a@example.org' } });
  fireEvent.click(buttons[1]);
  await waitFor(() => expect(api).toHaveBeenCalledWith('/public/reviews/C', {
    headers: { 'X-Review-Token': 'secret' },
    method: 'PUT',
    body: { action: 'approve', author: '', email: 'a@example.org', draftId: 'post', version: 'v2', revision: 6 },
  }));
});

it('marks new feedback as seen once when the creator opens the review', async () => {
  api.mockReset();
  api.mockImplementation(async (_path: string, options?: { method?: string }) =>
    options?.method === 'PUT' ? undefined
      : { revision: 7, reviewerRevision: 6, drafts: [draft], threads: [], unseen: api.mock.calls.length < 2 });
  show();
  // It names the reviewer revision it covers and carries no review revision,
  // so it cannot conflict with a write in progress.
  await waitFor(() => expect(api).toHaveBeenCalledWith('/campaigns/C/review', {
    headers: undefined, method: 'PUT', body: { action: 'seen', reviewerRevision: 6 },
  }));
  await screen.findByText('Create review link');
  expect(api.mock.calls.filter(([, o]) => o?.method === 'PUT')).toHaveLength(1);
});

it('tries again on the next load when marking as seen fails', async () => {
  api.mockReset();
  let puts = 0;
  api.mockImplementation(async (_path: string, options?: { method?: string }) => {
    if (options?.method !== 'PUT') return { revision: 7, reviewerRevision: 6, drafts: [draft], threads: [], unseen: puts < 2 };
    puts += 1;
    if (puts === 1) throw new Error('offline');
    return undefined;
  });
  show();
  await waitFor(() => expect(puts).toBe(1));
  fireEvent.click(await screen.findByText('Refresh'));
  await waitFor(() => expect(puts).toBe(2));
});

it('does not mark anything as seen for a reviewer', async () => {
  api.mockReset();
  api.mockResolvedValue({ revision: 7, reviewerRevision: 6, drafts: [draft], threads: [], unseen: true });
  show('secret');
  await screen.findByPlaceholderText('Your email');
  expect(api.mock.calls.some(([, o]) => o?.method === 'PUT')).toBe(false);
});
