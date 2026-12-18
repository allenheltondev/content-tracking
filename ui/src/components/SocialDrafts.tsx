import type { ReactElement } from 'react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { deleteSocialPost, updateSocialPost } from '../api/campaigns';
import type { SocialDraft, UpdateSocialPostRequest } from '../api/types';
import { inferSocialPlatform, socialPostLabel } from '../lib/socialPosts';

interface Props {
  campaignId: string;
  drafts: SocialDraft[];
  // The campaign's piece of content, whose Review tab shares these drafts with the sponsor.
  contentId?: string | null;
}

// The campaign's social posts that are written but not out yet. Each one is
// the same record the sponsor review shows and that later carries the post's
// engagement: adding the live URL here moves it to the tracked posts below.
export default function SocialDrafts({ campaignId, drafts, contentId }: Props): ReactElement | null {
  if (drafts.length === 0) return null;
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">
        {drafts.length === 1 ? '1 draft is' : `${drafts.length} drafts are`} not out yet. Add each one's URL once it is posted.{' '}
        {contentId && (
          <Link to={`/content/${contentId}?tab=review`} className="text-primary-600 hover:underline">
            Share them for review
          </Link>
        )}
      </p>
      <ul className="space-y-2">
        {drafts.map((draft) => (
          <DraftRow key={draft.post_id} campaignId={campaignId} draft={draft} />
        ))}
      </ul>
    </div>
  );
}

function DraftRow({ campaignId, draft }: { campaignId: string; draft: SocialDraft }): ReactElement {
  const apiFetch = useApiFetch();
  const queryClient = useQueryClient();
  const [url, setUrl] = useState('');
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(draft.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = socialPostLabel(draft);

  const run = async (change: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await change();
      // The campaign holds the post, and the sponsor review shows its wording.
      await queryClient.invalidateQueries({ queryKey: ['campaign', campaignId], exact: true });
      void queryClient.invalidateQueries({ queryKey: ['draft-review', campaignId] });
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = (payload: UpdateSocialPostRequest): Promise<boolean> =>
    run(() => updateSocialPost(apiFetch, campaignId, draft.post_id, payload));

  const markLive = (): void => {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
      setError('URL must start with http:// or https://.');
      return;
    }
    if (!draft.platform && !inferSocialPlatform(trimmed)) {
      setError('Could not tell the platform from this URL. Use the post\'s own link on X, LinkedIn, Instagram or Bluesky.');
      return;
    }
    void save({ url: trimmed });
  };

  return (
    <li className="border border-border rounded-lg px-4 py-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">{label}</span>
        <span className="text-xs rounded-full bg-muted px-2 py-0.5 text-muted-foreground">Draft</span>
      </div>
      {editing ? (
        <div className="space-y-2">
          <textarea
            className="input"
            rows={5}
            maxLength={10000}
            aria-label={`${label} draft`}
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={busy}
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || text.trim().length === 0}
              onClick={() => void save({ text }).then((ok) => { if (ok) setEditing(false); })}
            >
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => { setEditing(false); setText(draft.text); }}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-foreground whitespace-pre-wrap break-words">{draft.text}</p>
      )}
      {draft.notes && <p className="text-xs text-muted-foreground">{draft.notes}</p>}
      {!editing && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="url"
            className="input flex-1 min-w-48"
            aria-label={`Live URL for ${label}`}
            placeholder="Paste the URL once it is posted"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={busy}
          />
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || url.trim().length === 0} onClick={markLive}>
            {busy ? 'Saving…' : 'Mark as live'}
          </button>
          <button type="button" className="btn-link text-sm" disabled={busy} onClick={() => {
              // Start from the wording as it reads now. It may have changed
              // since this row mounted, for example an accepted suggestion.
              setText(draft.text);
              setEditing(true);
            }}
          >
            Edit
          </button>
          <button
            type="button"
            className="btn-link text-sm text-error-600"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Delete this draft? Any review feedback on it goes with it.')) {
                void run(() => deleteSocialPost(apiFetch, campaignId, draft.post_id));
              }
            }}
          >
            Delete
          </button>
        </div>
      )}
      {error && <p className="form-error">{error}</p>}
    </li>
  );
}
