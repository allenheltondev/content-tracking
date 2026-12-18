import { useEffect, useRef, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';

import { draftReviewApi, type Draft, type Thread } from '../api/draftReview';
import Markdown from './MarkdownLazy';

type Send = (action: string, fields?: Record<string, unknown>) => Promise<boolean>;

export function SharedReview() {
  const { campaignId } = useParams();
  const token = useLocation().hash.slice(1);
  if (!campaignId || !token) return <p role="alert">Invalid review link.</p>;
  return (
    <main className="max-w-3xl mx-auto p-4 sm:py-12">
      <DraftReview campaignId={campaignId} token={token} />
    </main>
  );
}

export default function DraftReview({ campaignId, token }: { campaignId: string; token?: string }) {
  const api = useApiFetch();
  const client = useQueryClient();
  const [email, setEmail] = useState('');
  const ready = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const [author, setAuthor] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reviewApi = draftReviewApi(api, campaignId, token);
  const query = useQuery({
    queryKey: ['draft-review', campaignId, token],
    queryFn: reviewApi.get,
    retry: false,
    gcTime: token ? 0 : undefined,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const review = query.data;
  // Opening the review as its creator marks the reviewers' feedback as seen,
  // which takes it off Home unless a thread still waits on a reply.
  // This is its own small write that leaves the review's revision alone, so
  // it cannot conflict with a reply or a reviewer's submission.
  const unseenRevision = !token && review?.unseen ? review.reviewerRevision : undefined;
  const markedSeen = useRef<number | undefined>(undefined);
  // Each load of the review is a new chance to send it, so a failed attempt
  // is retried on the next refresh.
  const { refetch, dataUpdatedAt } = query;
  useEffect(() => {
    if (!unseenRevision || markedSeen.current === unseenRevision) return;
    markedSeen.current = unseenRevision;
    draftReviewApi(api, campaignId)
      .change({ action: 'seen', reviewerRevision: unseenRevision })
      .then(() => Promise.all([refetch(), client.invalidateQueries({ queryKey: ['draft-reviews'] })]))
      // A failure leaves the feedback marked as new. Forget the attempt so
      // the next load of the review tries again.
      .catch(() => { markedSeen.current = undefined; });
  }, [unseenRevision, dataUpdatedAt, api, campaignId, client, refetch]);
  if (query.isError) return <p role="alert">Review unavailable. Check the link or refresh the page.</p>;
  if (!review) return <p>Loading draft review…</p>;
  const send: Send = async (action, fields) => {
    setBusy(true);
    setError('');
    try {
      await reviewApi.change({ action, author, email, revision: review.revision, ...fields });
      await query.refetch();
      if (action === 'accept') await client.invalidateQueries({ queryKey: ['content', review.drafts[0].id] });
      // A social draft is the campaign's own social post record.
      if (!token) void client.invalidateQueries({ queryKey: ['campaign', campaignId], exact: true });
      // A reply or a decision can take the review off Home's attention list.
      if (!token) void client.invalidateQueries({ queryKey: ['draft-reviews'] });
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const open = review.threads.filter(t => t.status === 'open').length;
  const link = `${location.origin}/review/${campaignId}#${review.token}`;
  return (
    <fieldset disabled={busy} className="card card-body min-w-0 space-y-5 mb-6">
      <header className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold">Draft review · {open} open</h2>
        <button className="btn-link" onClick={() => void query.refetch()}>Refresh</button>
      </header>
      {token ? (
        <div className="space-y-2">
          <p>Enter your email to approve each draft or select text to leave feedback.</p>
          <input className="input" type="email" required placeholder="Your email" aria-label="Your email"
            autoComplete="email" value={email} maxLength={254} onChange={e => setEmail(e.target.value)} />
          {email && !ready && <p role="alert">Enter a valid email address.</p>}
          <input className="input" placeholder="Your name (optional)" aria-label="Your name (optional)"
            value={author} maxLength={80} onChange={e => setAuthor(e.target.value)} />
          <p className="text-sm text-muted-foreground">Only the creator sees your email. Everyone with the link sees your name, feedback and approvals.</p>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm">Anyone with the link can review the latest saved drafts and read all feedback for 30 days.</p>
          {review.token ? (
            <>
              <input className="input" aria-label="Review link" readOnly value={link} onFocus={e => e.target.select()} />
              <div className="flex flex-wrap gap-4 text-sm">
                <button className="btn-link" onClick={() => void navigator.clipboard.writeText(link).catch(() => setError('Select the link and copy it manually.'))}>Copy link</button>
                <button className="btn-link" onClick={() => void send('revoke')}>Revoke link</button>
                <span>Expires {new Date(review.expires!).toLocaleDateString()}</span>
              </div>
            </>
          ) : <button className="btn btn-primary" onClick={() => void send('share')}>Create review link</button>}
        </div>
      )}
      {!token && review.threads.length > open && (
        <button className="btn-link" onClick={() => {
          if (window.confirm('Permanently delete all resolved, accepted and rejected threads?')) void send('clearClosed');
        }}>Clear closed threads ({review.threads.length - open})</button>
      )}
      {review.drafts.map(draft => (
        <section key={draft.id} className="space-y-4 border-t pt-5">
          <h3 className="font-semibold">{draft.title || 'Untitled draft'}</h3>
          {token ? <SelectionForm key={draft.version} draft={draft} send={send} ready={ready} />
            : draft.primary ? (
              <details>
                <summary className="cursor-pointer text-sm">Preview shared text</summary>
                <p className="whitespace-pre-wrap break-words py-3">{draft.text || 'No draft text yet.'}</p>
              </details>
            ) : <SocialForm key={draft.version} draft={draft} send={send} />}
          <div className="flex flex-wrap items-center gap-3 text-sm">
            {token && (
              <button className="btn btn-primary" disabled={!ready || !draft.text.trim()}
                onClick={() => void send('approve', { draftId: draft.id, version: draft.version })}>
                Looks good
              </button>
            )}
            <span>{draft.approvals.length ? 'Approved by ' + draft.approvals.map(a =>
              a.email ? `${a.author} (${a.email})` : a.author).join(', ') : 'Awaiting approval'}</span>
          </div>
          {review.threads.filter(t => t.draftId === draft.id).map(thread => (
            <Discussion key={thread.id} thread={thread} stale={!!thread.overlap || thread.version !== draft.version}
              owner={!token} ready={!token || ready} send={send} />
          ))}
        </section>
      ))}
      {!token && <SocialForm send={send} />}
      {error && <p role="alert" className="sticky bottom-2 bg-background p-3 text-destructive">{error}</p>}
    </fieldset>
  );
}

function SocialForm({ draft, send }: { draft?: Draft; send: Send }) {
  return (
    <details className="space-y-3">
      <summary className="cursor-pointer font-medium">{draft ? 'Edit social draft' : 'Add social draft'}</summary>
      <form className="space-y-2" onSubmit={async e => {
        e.preventDefault();
        const form = e.currentTarget;
        const fields = Object.fromEntries(new FormData(form));
        if (await send('post', { ...fields, draftId: draft?.id }) && !draft) form.reset();
      }}>
        <input className="input" name="title" aria-label="Social post title" placeholder="Platform or post title" required maxLength={100} defaultValue={draft?.title} />
        <textarea className="input" name="text" aria-label="Social draft" rows={5} defaultValue={draft?.text} required maxLength={10000} />
        <button className="btn btn-primary">Save social draft</button>
      </form>
      {draft && (
        <button className="btn-link text-destructive" onClick={() => {
          if (window.confirm('Permanently delete this social draft and its feedback?')) {
            void send('deletePost', { draftId: draft.id });
          }
        }}>Delete social draft</button>
      )}
    </details>
  );
}

function SelectionForm({ draft, send, ready }: { draft: Draft; send: Send; ready: boolean }) {
  const [span, setSpan] = useState<{ start: number; quote: string }>();
  const [text, setText] = useState('');
  const [suggest, setSuggest] = useState(false);
  const [preview, setPreview] = useState(!!draft.primary);
  return (
    <>
      {draft.primary && draft.text && (
        <button className="btn-link" onClick={() => setPreview(!preview)}>
          {preview ? 'Select text for feedback' : 'Show formatted preview'}
        </button>
      )}
      {draft.text && (preview ? <Markdown>{draft.text}</Markdown> : (
        <textarea readOnly aria-label={`Select text in ${draft.title}`} className="input leading-7"
          rows={draft.primary ? 16 : 5} value={draft.text} onSelect={e => {
            const { selectionStart, selectionEnd } = e.currentTarget;
            if (selectionStart === selectionEnd) return;
            // Textarea offsets count CRLF as a single newline. Keep API offsets in the original text.
            const offset = (index: number) => {
              let raw = index;
              for (let i = 0; i < raw; i++) {
                if (draft.text[i] === '\r' && draft.text[i + 1] === '\n') raw++;
              }
              return raw;
            };
            const start = offset(selectionStart);
            setSpan({ start, quote: draft.text.slice(start, offset(selectionEnd)) });
          }} />
      ))}
      {!draft.text && <p>No draft text yet.</p>}
      {span && (
        <form className="space-y-3 rounded-lg bg-muted p-4" onSubmit={async e => {
          e.preventDefault();
          if (await send(suggest ? 'suggest' : 'comment', { ...span, draftId: draft.id, version: draft.version, text })) {
            setSpan(undefined);
            setText('');
          }
        }}>
          <blockquote className="border-l-2 pl-3 break-words">{span.quote}</blockquote>
          <select className="input" aria-label="Feedback type" value={suggest ? 'suggest' : 'comment'} onChange={e => setSuggest(e.target.value === 'suggest')}>
            <option value="comment">Comment</option>
            <option value="suggest">Suggest edit</option>
          </select>
          <textarea className="input" required={!suggest} maxLength={4000} value={text} onChange={e => setText(e.target.value)}
            placeholder={suggest ? 'Replacement text. Leave empty to delete.' : 'Your comment'} />
          <button className="btn btn-primary" disabled={!ready || span.quote.length > 2000}>
            {!ready ? 'Enter your email above' : span.quote.length > 2000 ? 'Select up to 2,000 characters' : 'Submit feedback'}
          </button>
        </form>
      )}
    </>
  );
}

function Discussion({ thread, stale, owner, ready, send }: {
  thread: Thread; stale: boolean; owner: boolean; ready: boolean; send: Send;
}) {
  const [text, setText] = useState('');
  const suggestion = thread.kind === 'suggest';
  const threadId = thread.id;
  return (
    <article className="rounded-lg border p-4 space-y-3 text-sm break-words">
      <strong>{suggestion ? 'Suggestion' : 'Comment'} · {thread.status}</strong>
      <blockquote className="border-l-2 pl-3 whitespace-pre-wrap">{thread.quote}</blockquote>
      {stale && thread.status === 'open' && <p>Earlier draft. Select the text again to propose a new edit.</p>}
      {thread.messages.map((m, i) => (
        <p key={i} className="whitespace-pre-wrap">
          <b>{m.author}{m.email && ` (${m.email})`}{!m.creator && ' (reviewer)'}</b> · {suggestion && !i ? 'Proposed edit · ' : ''}{m.text || 'Delete selection'}
        </p>
      ))}
      {thread.status === 'open' && (
        <>
          <form className="flex gap-2" onSubmit={async e => {
            e.preventDefault();
            if (await send('reply', { threadId, text })) setText('');
          }}>
            <input className="input" placeholder="Reply" required maxLength={4000} value={text} onChange={e => setText(e.target.value)} />
            <button className="btn-link" disabled={!ready}>Reply</button>
          </form>
          {owner && (suggestion ? (
            <div className="flex gap-4">
              <button className="btn btn-primary" disabled={stale} onClick={() => void send('accept', { threadId })}>Accept</button>
              <button className="btn-link" onClick={() => void send('reject', { threadId })}>Reject</button>
            </div>
          ) : <button className="btn-link" onClick={() => void send('resolve', { threadId })}>Resolve</button>)}
        </>
      )}
    </article>
  );
}
