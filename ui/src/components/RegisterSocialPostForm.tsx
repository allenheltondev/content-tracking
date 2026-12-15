import type { ReactElement } from 'react';
import { useState } from 'react';
import type { CreateSocialPostRequest, SocialPlatform } from '../api/types';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABELS, inferSocialPlatform } from '../lib/socialPosts';

interface Props {
  busy: boolean;
  serverError: string | null;
  onSubmit: (payload: CreateSocialPostRequest) => void;
  onCancel?: () => void;
}

type Kind = 'live' | 'draft';

// Adds a social post to a campaign. A post that is already out is added by
// its URL. One that is still being written is added as a draft by its
// wording, and gets its URL later on the same record.
export default function RegisterSocialPostForm({ busy, serverError, onSubmit, onCancel }: Props): ReactElement {
  const [kind, setKind] = useState<Kind>('live');
  const [url, setUrl] = useState('');
  const [text, setText] = useState('');
  const [platform, setPlatform] = useState<SocialPlatform | ''>('');
  const [notes, setNotes] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const submit = (): void => {
    setValidationError(null);
    const payload: CreateSocialPostRequest = {};
    if (kind === 'live') {
      const trimmedUrl = url.trim();
      if (!/^https?:\/\//i.test(trimmedUrl)) {
        setValidationError('URL must start with http:// or https://.');
        return;
      }
      const resolved = platform || inferSocialPlatform(trimmedUrl);
      if (!resolved) {
        setValidationError('Could not infer the platform from this URL. Pick one below.');
        return;
      }
      payload.url = trimmedUrl;
      payload.platform = resolved;
    } else {
      if (text.trim().length === 0) {
        setValidationError('Write the post first.');
        return;
      }
      payload.text = text;
      if (platform) payload.platform = platform;
    }
    if (notes.trim().length > 0) payload.notes = notes.trim();
    onSubmit(payload);
    setUrl('');
    setText('');
    setNotes('');
    setPlatform('');
  };

  return (
    <fieldset className="border border-border rounded-lg px-4 py-3 space-y-3 mt-4">
      <legend className="px-1 text-sm font-medium text-foreground">Add a social post</legend>

      <div className="flex flex-wrap gap-4 text-sm" role="radiogroup" aria-label="Where the post stands">
        {([['live', 'It is live'], ['draft', 'It is a draft']] as const).map(([value, label]) => (
          <label key={value} className="flex items-center gap-1.5">
            <input type="radio" name="social-post-kind" checked={kind === value} onChange={() => setKind(value)} disabled={busy} />
            {label}
          </label>
        ))}
      </div>

      {kind === 'live' ? (
        <label className="block">
          <span className="field-label">Post URL</span>
          <input
            type="url"
            className="input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://x.com/you/status/123…"
            disabled={busy}
          />
        </label>
      ) : (
        <label className="block">
          <span className="field-label">Draft</span>
          <textarea
            className="input"
            rows={5}
            maxLength={10000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="What the post will say"
            disabled={busy}
          />
          <span className="block text-xs text-muted-foreground mt-1">
            The sponsor sees it in the shared review. Add its URL here once it is out.
          </span>
        </label>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block">
          <span className="field-label">Platform</span>
          <select
            className="input"
            value={platform}
            onChange={(e) => setPlatform(e.target.value as SocialPlatform | '')}
            disabled={busy}
          >
            <option value="">{kind === 'live' ? 'Auto-detect' : 'Not decided'}</option>
            {SOCIAL_PLATFORMS.map((p) => (
              <option key={p} value={p}>{SOCIAL_PLATFORM_LABELS[p]}</option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="field-label">Notes</span>
          <input
            type="text"
            className="input"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="optional"
            disabled={busy}
          />
        </label>
      </div>

      {validationError && <p className="form-error">{validationError}</p>}
      {serverError && <p className="form-error">{serverError}</p>}

      <div className="flex items-center gap-2">
        <button type="button" className="btn btn-primary" onClick={submit} disabled={busy}>
          {busy ? 'Adding…' : kind === 'live' ? 'Track post' : 'Save draft'}
        </button>
        {onCancel && (
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </fieldset>
  );
}
