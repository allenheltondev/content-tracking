import AddDraftToCampaign from '../components/AddDraftToCampaign';
import type { FormEvent, ReactElement } from 'react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, useApiFetch } from '../auth/useApiFetch';
import { updateContent } from '../api/content';
import { useAuth } from '../auth/useAuth';
import {
  PLATFORM_CHAR_LIMITS,
  VOICE_PLATFORMS,
  composeVoice,
  createVoiceSample,
  platformLabel,
} from '../api/voice';
import { streamGenerate, streamingEnabled } from '../api/stream';
import type { VoiceFormat } from '../api/types';
import CopyButton from '../components/CopyButton';
import { draftTitle, startDraft, titleFrom } from '../lib/startDraft';
import Markdown from '../components/MarkdownLazy';

// "blog" is inherently long-form, so it pins the format.
function formatFor(platform: string, chosen: VoiceFormat): VoiceFormat {
  return platform === 'blog' ? 'blog' : chosen;
}

function PlatformSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}): ReactElement {
  return (
    <select className="input" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
      {VOICE_PLATFORMS.map((p) => (
        <option key={p} value={p}>{platformLabel(p)}</option>
      ))}
    </select>
  );
}

interface DraftMeta {
  topic: string;
  platform: string;
  format: VoiceFormat;
}

export default function Compose(): ReactElement {
  const apiFetch = useApiFetch();
  const { getAccessToken } = useAuth();
  const queryClient = useQueryClient();

  // ?topic= lets another page hand a topic over (a Content Radar angle).
  const [searchParams] = useSearchParams();
  const [topic, setTopic] = useState(() => searchParams.get('topic') ?? '');
  const [platform, setPlatform] = useState<string>('x');
  const [format, setFormat] = useState<VoiceFormat>('social');
  const [guidance, setGuidance] = useState('');

  // The draft is editable: tweak it before copying or saving so the voice
  // learns from what you'd actually publish, not the raw model output.
  const [hasDraft, setHasDraft] = useState(false);
  const [editedPost, setEditedPost] = useState('');
  const [editedTitle, setEditedTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [preview, setPreview] = useState(false);
  const [contentState, setContentState] = useState<'idle' | 'saving'>('idle');
  // What the draft on screen was generated from. The form above can change
  // for the next run; the draft keeps the values it was made with.
  const [draftMeta, setDraftMeta] = useState<DraftMeta | null>(null);
  // The content record this draft was saved to, and the text it holds. The
  // record stays the draft's record through later edits; comparing the text
  // says whether those edits still need saving.
  const [saved, setSaved] = useState<{ id: string; updatedAt: string; title: string; post: string; conflict?: boolean } | null>(null);

  const effectiveFormat = formatFor(platform, format);
  const trimmed = topic.trim();
  const draftFormat = draftMeta?.format ?? effectiveFormat;
  const draftPlatform = draftMeta?.platform ?? platform;
  const savingContent = contentState === 'saving';
  const unsavedEdits = saved !== null && (saved.title !== editedTitle || saved.post !== editedPost);
  const limit = draftFormat === 'social' ? PLATFORM_CHAR_LIMITS[draftPlatform] : undefined;
  const over = limit !== undefined && editedPost.length > limit;
  const composedText = editedTitle ? `${editedTitle}\n\n${editedPost}` : editedPost;

  const runCompose = async (): Promise<void> => {
    // A save in flight belongs to the draft on screen, so a new one waits.
    if (trimmed.length === 0 || busy || savingContent) return;
    setBusy(true);
    setError(null);
    const meta: DraftMeta = { topic: trimmed, platform, format: effectiveFormat };
    // A new draft is a new piece: it no longer belongs to the saved record.
    const startNewDraft = (): void => {
      setDraftMeta(meta);
      setSaved(null);
      setSaveState('idle');
    };
    const body = {
      mode: 'compose',
      topic: trimmed,
      platform,
      format: effectiveFormat,
      guidance: guidance.trim() || undefined,
    };
    try {
      if (streamingEnabled()) {
        // Stream tokens in live — the draft types itself out.
        startNewDraft();
        setEditedTitle('');
        setEditedPost('');
        setHasDraft(true);
        const token = await getAccessToken();
        let acc = '';
        await streamGenerate(token, body, (text) => {
          acc += text;
          setEditedPost(acc);
        });
        if (acc.length === 0) setHasDraft(false);
      } else {
        const res = await composeVoice(apiFetch, {
          topic: trimmed,
          platform,
          format: effectiveFormat,
          guidance: guidance.trim() || undefined,
        });
        startNewDraft();
        setEditedPost(res.post);
        setEditedTitle(res.title ?? '');
        setHasDraft(true);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    void runCompose();
  };

  const editDraft = (next: { post?: string; title?: string }): void => {
    if (next.post !== undefined) setEditedPost(next.post);
    if (next.title !== undefined) setEditedTitle(next.title);
    setSaveState('idle');
  };

  // Keeps the draft as a piece of content, so it shows up in the catalog and
  // on the calendar and can be reviewed and published from there. A blog
  // draft becomes a blog post; anything else is a social piece. The first
  // save creates the record and later saves update that same record.
  const saveAsContent = async (): Promise<void> => {
    if (editedPost.trim().length === 0 || savingContent) return;
    // The text this request carries. The draft stays editable while it is
    // in flight, so the result is recorded against this, not the live text.
    const sent = { title: editedTitle, post: editedPost };
    const title = draftTitle(sent.title) || titleFrom(draftMeta?.topic || sent.post);
    setContentState('saving');
    setError(null);
    try {
      if (saved && !saved.conflict) {
        const updated = await updateContent(apiFetch, saved.id, { expected_updated_at: saved.updatedAt, title, content_markdown: sent.post });
        setSaved({ id: saved.id, updatedAt: updated.updated_at, ...sent });
      } else {
        const created = await startDraft(apiFetch, {
          type: draftFormat === 'blog' ? 'blog' : 'social',
          title,
          body: sent.post,
        });
        setSaved({ id: created.content_id, updatedAt: created.updated_at, ...sent });
      }
      void queryClient.invalidateQueries({ queryKey: ['content'] });
    } catch (err) {
      if (saved && !saved.conflict && err instanceof ApiError && err.status === 409) {
        setSaved({ ...saved, conflict: true });
        setError('The saved piece changed elsewhere. Your edits are still here. Save them as new content or open the latest version.');
        return;
      }
      // The record was deleted elsewhere, so the next save makes a new one.
      if (saved && !saved.conflict && err instanceof ApiError && err.status === 404) setSaved(null);
      setError((err as Error).message);
    } finally {
      setContentState('idle');
    }
  };

  // Saving teaches the voice — the saved post becomes a future few-shot example
  // and counts toward the next reflection. We save the EDITED text.
  const saveDraft = async (): Promise<void> => {
    if (editedPost.trim().length === 0) return;
    setSaveState('saving');
    try {
      await createVoiceSample(apiFetch, {
        text: composedText,
        platform: draftPlatform,
        format: draftFormat,
        source: 'generated',
      });
      setSaveState('saved');
    } catch (err) {
      setError((err as Error).message);
      setSaveState('idle');
    }
  };

  return (
    <section className="space-y-6 max-w-3xl">
      <header>
        <h1 className="text-2xl font-semibold text-foreground">Compose</h1>
        <p className="text-sm text-muted-foreground">
          Draft a post that sounds like you. It learns from your saved posts per platform. Save the
          drafts you like and it gets closer over time.
        </p>
      </header>

      <form onSubmit={onSubmit} className="space-y-3">
        <label className="block">
          <span className="field-label">Topic</span>
          <textarea
            className="input"
            rows={2}
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="e.g. Why I stopped writing integration tests for everything"
            disabled={busy}
          />
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block">
            <span className="field-label">Platform</span>
            <PlatformSelect value={platform} onChange={setPlatform} disabled={busy} />
          </label>
          <label className="block">
            <span className="field-label">Format</span>
            <select
              className="input"
              value={effectiveFormat}
              onChange={(e) => setFormat(e.target.value as VoiceFormat)}
              disabled={busy || platform === 'blog'}
            >
              <option value="social">Short / social</option>
              <option value="blog">Long-form / blog</option>
            </select>
          </label>
        </div>

        <label className="block">
          <span className="field-label">Guidance (optional)</span>
          <input
            type="text"
            className="input"
            value={guidance}
            onChange={(e) => setGuidance(e.target.value)}
            placeholder="e.g. keep it under 3 sentences, end with a question"
            disabled={busy}
          />
        </label>

        <button type="submit" className="btn btn-primary" disabled={busy || savingContent || trimmed.length === 0}>
          {busy ? 'Composing…' : hasDraft ? 'Compose again' : 'Compose'}
        </button>
      </form>

      {error && <p className="form-error">{error}</p>}

      {hasDraft && (
        <div className="card card-body space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-lg font-semibold text-foreground">Draft</h2>
            <div className="flex items-center gap-2">
              {draftFormat === 'blog' && !busy && editedPost.length > 0 && (
                <button
                  type="button"
                  className="btn-link text-xs"
                  onClick={() => setPreview((v) => !v)}
                >
                  {preview ? 'Edit' : 'Preview'}
                </button>
              )}
              <span className="text-xs text-muted-foreground">
                {busy ? 'writing…' : `${platformLabel(draftPlatform)} · editable`}
              </span>
            </div>
          </div>

          {draftFormat === 'blog' && (editedTitle.length > 0 || !streamingEnabled()) && !preview && (
            <input
              type="text"
              className="input font-medium"
              value={editedTitle}
              onChange={(e) => editDraft({ title: e.target.value })}
              placeholder="Title"
              disabled={busy}
            />
          )}

          {draftFormat === 'blog' && preview && !busy ? (
            <div className="rounded-md border border-border p-3 text-sm">
              <Markdown>{composedText}</Markdown>
            </div>
          ) : (
            <textarea
              className="input whitespace-pre-wrap"
              rows={draftFormat === 'blog' ? 14 : 5}
              value={editedPost}
              onChange={(e) => editDraft({ post: e.target.value })}
              disabled={busy}
            />
          )}

          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2">
              <CopyButton text={composedText} />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void runCompose()}
                disabled={busy || savingContent}
              >
                {busy ? 'Regenerating…' : 'Regenerate'}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void saveDraft()}
                disabled={saveState !== 'idle' || editedPost.trim().length === 0}
              >
                {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved ✓' : 'Save to voice'}
              </button>
              {(!saved || saved.conflict || unsavedEdits) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void saveAsContent()}
                  disabled={busy || savingContent || editedPost.trim().length === 0}
                >
                  {savingContent ? 'Saving…' : saved?.conflict ? 'Save as new content' : saved ? 'Update content' : 'Save as content'}
                </button>
              )}
              {saved && (
                <Link to={`/content/${saved.id}`} className="btn-link text-sm">
                  {saved.conflict ? 'Open latest version →' : unsavedEdits ? 'Open saved content →' : 'Saved to content. Open it →'}
                </Link>
              )}
            </div>
            {limit !== undefined && (
              <span className={`text-xs tabular-nums ${over ? 'text-error-600' : 'text-muted-foreground'}`}>
                {editedPost.length} / {limit}
              </span>
            )}
          </div>
          {draftFormat === 'social' && (
            <AddDraftToCampaign text={editedPost} platform={draftPlatform} disabled={busy} />
          )}
          <p className="text-xs text-muted-foreground">
            Saving teaches your {platformLabel(draftPlatform)} voice and counts toward the next refresh.
          </p>
        </div>
      )}

      <TeachSample />
    </section>
  );
}

// Paste an existing post you wrote to seed the voice without generating one.
function TeachSample(): ReactElement {
  const apiFetch = useApiFetch();
  const [text, setText] = useState('');
  const [platform, setPlatform] = useState<string>('x');
  const [format, setFormat] = useState<VoiceFormat>('social');
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState<string | null>(null);

  const effectiveFormat = formatFor(platform, format);

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (text.trim().length === 0 || state === 'saving') return;
    setState('saving');
    setError(null);
    try {
      await createVoiceSample(apiFetch, { text: text.trim(), platform, format: effectiveFormat, source: 'manual' });
      setText('');
      setState('saved');
    } catch (err) {
      setError((err as Error).message);
      setState('idle');
    }
  };

  return (
    <form onSubmit={save} className="card card-body space-y-3">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Teach a sample</h2>
        <p className="text-sm text-muted-foreground">
          Paste a post you already wrote to teach your voice directly.
        </p>
      </div>
      <textarea
        className="input"
        rows={4}
        value={text}
        onChange={(e) => { setText(e.target.value); setState('idle'); }}
        placeholder="Paste an existing post in your voice…"
      />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <PlatformSelect value={platform} onChange={setPlatform} />
        <select
          className="input"
          value={effectiveFormat}
          onChange={(e) => setFormat(e.target.value as VoiceFormat)}
          disabled={platform === 'blog'}
        >
          <option value="social">Short / social</option>
          <option value="blog">Long-form / blog</option>
        </select>
      </div>
      {error && <p className="form-error">{error}</p>}
      <button type="submit" className="btn btn-secondary" disabled={state === 'saving' || text.trim().length === 0}>
        {state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved ✓' : 'Save sample'}
      </button>
    </form>
  );
}
