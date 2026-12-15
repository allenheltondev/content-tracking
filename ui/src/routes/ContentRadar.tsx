import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { VOICE_PLATFORMS, platformLabel } from '../api/voice';
import ConfirmModal from '../components/ConfirmModal';
import TagsInput from '../components/TagsInput';
import { formatDate } from '../lib/format';
import { startDraft } from '../lib/startDraft';
import {
  addFeedSource,
  deleteFeedSource,
  generateContentIdeas,
  getRadarPreferences,
  listFeedSources,
  saveRadarPreferences,
  updateFeedSource,
} from '../api/contentRadar';
import type {
  ContentAngle,
  ContentIdeas,
  ContentRadarPreferences,
  FeedItem,
  FeedSource,
} from '../api/types';

// Only http(s) URLs are safe to render as an anchor href. A feed-supplied
// javascript:/data: link would otherwise be a stored-XSS/phishing vector.
function safeHref(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

// Content Radar: curate a set of RSS/Atom feeds, then hit "Inspire me" to get
// content angles written in your voice and backed by the real articles driving
// them. The feed itself is read live server-side; nothing here is stored.
export default function ContentRadar(): ReactElement {
  const apiFetch = useApiFetch();
  const queryClient = useQueryClient();

  const feedsQuery = useQuery({
    queryKey: ['radar', 'feeds'],
    queryFn: () => listFeedSources(apiFetch),
  });
  const feeds = feedsQuery.data ?? [];
  const feedsLoading = feedsQuery.isPending;
  const feedsError = feedsQuery.error ? (feedsQuery.error as Error).message : null;

  // Prefs are optional — a load failure is silently ignored, as before.
  const prefsQuery = useQuery({
    queryKey: ['radar', 'preferences'],
    queryFn: () => getRadarPreferences(apiFetch),
  });
  const prefs = prefsQuery.data ?? null;

  const [platform, setPlatform] = useState<string>('');
  const [guidance, setGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const [ideasError, setIdeasError] = useState<string | null>(null);
  const [ideas, setIdeas] = useState<ContentIdeas | null>(null);

  // Seed the run controls from the saved defaults, so "Inspire me" uses them
  // out of the box (still overridable per run). Re-seeds when prefs are saved.
  const applyPrefs = useCallback((p: ContentRadarPreferences) => {
    setPlatform(p.default_platform ?? '');
    setGuidance(p.default_guidance ?? '');
  }, []);

  useEffect(() => {
    if (prefsQuery.data) applyPrefs(prefsQuery.data);
  }, [prefsQuery.data, applyPrefs]);

  const activeCount = feeds.filter((f) => !f.muted).length;

  const inspire = async (): Promise<void> => {
    setBusy(true);
    setIdeasError(null);
    try {
      const res = await generateContentIdeas(apiFetch, {
        ...(platform ? { platform } : {}),
        ...(guidance.trim() ? { guidance: guidance.trim() } : {}),
      });
      setIdeas(res);
      // Health is stamped server-side during generation — refresh so any newly
      // broken feed surfaces in the manager below.
      void queryClient.invalidateQueries({ queryKey: ['radar', 'feeds'] });
    } catch (err) {
      setIdeasError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-6 max-w-3xl">
      <header>
        <h1 className="text-2xl font-semibold text-foreground">Content Radar</h1>
        <p className="text-sm text-muted-foreground">
          Follow the feeds you care about, then let the radar surface content angles in your voice —
          each one backed by the real articles it's drawn from.
        </p>
      </header>

      {/* The star of the page: generate angles from the live feed. */}
      <div className="card card-body space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <label className="text-sm">
            <span className="field-label">For platform (optional)</span>
            <select
              className="input"
              value={platform}
              onChange={(e) => setPlatform(e.target.value)}
              disabled={busy}
            >
              <option value="">Any / all</option>
              {VOICE_PLATFORMS.map((p) => (
                <option key={p} value={p}>{platformLabel(p)}</option>
              ))}
            </select>
          </label>
          <label className="text-sm flex-1 min-w-0">
            <span className="field-label">Steer it (optional)</span>
            <input
              className="input"
              placeholder="e.g. contrarian takes, beginner-friendly, tie back to serverless"
              value={guidance}
              maxLength={1000}
              onChange={(e) => setGuidance(e.target.value)}
              disabled={busy}
            />
          </label>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void inspire()}
            disabled={busy || activeCount === 0}
          >
            {busy ? 'Finding your angles…' : '✨ Inspire me'}
          </button>
          {activeCount === 0 && !feedsLoading && (
            <span className="text-xs text-muted-foreground">Add a feed below to get started.</span>
          )}
          {activeCount > 0 && (
            <span className="text-xs text-muted-foreground">
              Reading {activeCount} {activeCount === 1 ? 'feed' : 'feeds'}
            </span>
          )}
        </div>

        {ideasError && <p className="form-error">{ideasError}</p>}
      </div>

      {busy && !ideas && (
        <p className="text-muted-foreground">Scanning your feeds and matching them to your voice…</p>
      )}

      {ideas && <IdeasView ideas={ideas} />}

      <PreferencesEditor
        prefs={prefs}
        onSaved={(p) => queryClient.setQueryData(['radar', 'preferences'], p)}
      />

      <FeedManager
        feeds={feeds}
        loading={feedsLoading}
        error={feedsError}
        onChanged={() => queryClient.invalidateQueries({ queryKey: ['radar', 'feeds'] })}
      />
    </section>
  );
}

const MOMENTUM_STYLE: Record<string, string> = {
  surging: 'bg-success-100 text-success-800',
  steady: 'bg-primary-100 text-primary-800',
  emerging: 'bg-warning-100 text-warning-800',
  fading: 'bg-secondary-100 text-secondary-700',
};

// The generated ideas: a read on what's trending, the themes with momentum,
// and the angles — each backed by the real feed items it cites.
function IdeasView({ ideas }: { ideas: ContentIdeas }): ReactElement {
  if (ideas.angles.length === 0) {
    return (
      <div className="card card-body text-center text-muted-foreground py-8">
        <p className="text-foreground font-medium">No angles this time</p>
        <p className="text-sm mt-1">{ideas.summary ?? 'The feeds were quiet — try again once there’s fresh material.'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {ideas.summary && (
        <div className="card card-body">
          <p className="text-sm text-foreground">{ideas.summary}</p>
          {ideas.themes.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-3">
              {ideas.themes.map((t) => (
                <span
                  key={t.theme}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs ${
                    t.momentum ? MOMENTUM_STYLE[t.momentum] ?? 'bg-muted text-foreground' : 'bg-muted text-foreground'
                  }`}
                  title={t.why_it_fits ?? undefined}
                >
                  {t.theme}
                  {t.momentum && <span className="opacity-70">· {t.momentum}</span>}
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <ol className="space-y-3">
        {ideas.angles.map((angle, i) => (
          <AngleCard key={`${angle.title}-${i}`} angle={angle} items={ideas.items} />
        ))}
      </ol>

      <FailedSources ideas={ideas} />
    </div>
  );
}

// The working notes a draft starts with: the angle, why it matters now, the
// voice note and the sources behind it.
function angleNotes(angle: ContentAngle, backing: FeedItem[]): string {
  const lines = ['## Notes', '', `**Angle:** ${angle.angle}`];
  if (angle.rationale) lines.push('', `**Why now:** ${angle.rationale}`);
  if (angle.on_voice_note) lines.push('', `**Keep it you:** ${angle.on_voice_note}`);
  const links = backing
    .map((it) => ({ title: it.title ?? it.link ?? '', href: safeHref(it.link) }))
    .filter((it) => it.title);
  if (links.length > 0) {
    lines.push('', '**Sources:**', '', ...links.map((it) => (it.href ? `- [${it.title}](${it.href})` : `- ${it.title}`)));
  }
  return lines.join('\n');
}

// One content angle, with the real resources backing it. `angle.sources` are
// 1-indexed into `items`, so each citation resolves to the actual article.
function AngleCard({ angle, items }: { angle: ContentAngle; items: FeedItem[] }): ReactElement {
  const backing = angle.sources
    .map((n) => items[n - 1])
    .filter((it): it is FeedItem => Boolean(it));

  const apiFetch = useApiFetch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  // Turns the angle into a draft blog post: the angle and its sources become
  // working notes in the body, so the idea is not lost on the way to writing.
  const start = async (): Promise<void> => {
    setStarting(true);
    setStartError(null);
    try {
      const created = await startDraft(apiFetch, {
        type: 'blog',
        title: angle.title,
        description: angle.angle,
        body: angleNotes(angle, backing),
      });
      void queryClient.invalidateQueries({ queryKey: ['content'] });
      navigate(`/content/${created.content_id}`);
    } catch (err) {
      setStartError((err as Error).message);
      setStarting(false);
    }
  };

  return (
    <li className="card card-body space-y-2">
      <div className="flex items-start justify-between gap-3">
        <h3 className="font-semibold text-foreground">{angle.title}</h3>
        {angle.format && (
          <span className="shrink-0 inline-flex items-center rounded-full bg-primary-50 text-primary-700 px-2.5 py-0.5 text-xs">
            {angle.format}
          </span>
        )}
      </div>

      <p className="text-sm text-foreground">{angle.angle}</p>

      {angle.rationale && (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Why now:</span> {angle.rationale}
        </p>
      )}
      {angle.on_voice_note && (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Keep it you:</span> {angle.on_voice_note}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void start()} disabled={starting}>
          {starting ? 'Starting…' : 'Start a draft'}
        </button>
        <Link to={`/compose?topic=${encodeURIComponent(angle.title)}`} className="btn-link text-sm">
          Compose a post about it
        </Link>
      </div>
      {startError && <p className="form-error">{startError}</p>}

      <div className="border-t border-border pt-2">
        {backing.length > 0 ? (
          <>
            <span className="field-label">Backed by</span>
            <ul className="space-y-1">
              {backing.map((it, idx) => {
                // Defense in depth: the backend already drops non-http(s) item
                // links, but never render one as an anchor without re-checking
                // — a javascript:/data: href would be an XSS/phishing vector.
                const href = safeHref(it.link);
                return (
                <li key={`${it.link ?? it.title ?? idx}`} className="text-sm">
                  {href ? (
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      className="btn-link"
                    >
                      {it.title ?? href}
                    </a>
                  ) : (
                    <span className="text-foreground">{it.title ?? '(untitled)'}</span>
                  )}
                  {it.feed_title && (
                    <span className="text-muted-foreground"> — {it.feed_title}</span>
                  )}
                  {it.published_at && (
                    <span className="text-muted-foreground"> · {formatDate(it.published_at)}</span>
                  )}
                </li>
                );
              })}
            </ul>
          </>
        ) : (
          <p className="text-xs text-muted-foreground italic">
            A fresh connection — not tied to a single story in your feeds.
          </p>
        )}
      </div>
    </li>
  );
}

// Surfaces feeds that failed during this generation, so a broken source doesn't
// silently narrow the ideas.
function FailedSources({ ideas }: { ideas: ContentIdeas }): ReactElement | null {
  const failed = ideas.sources.filter((s) => !s.ok);
  if (failed.length === 0) return null;
  return (
    <p className="text-xs text-warning-700">
      Couldn’t read {failed.length} {failed.length === 1 ? 'feed' : 'feeds'} this time
      {failed.some((f) => f.error) ? ` (${failed.find((f) => f.error)?.error})` : ''}. Check them below.
    </p>
  );
}

// The creator's stated intent for the radar: what to lean into, what to avoid,
// who they're writing for, and default run settings. Blended into "Inspire me"
// on top of the topics auto-derived from their recent work.
function PreferencesEditor({
  prefs,
  onSaved,
}: {
  prefs: ContentRadarPreferences | null;
  onSaved: (p: ContentRadarPreferences) => void;
}): ReactElement {
  const apiFetch = useApiFetch();
  const [open, setOpen] = useState(false);
  const [interests, setInterests] = useState<string[]>([]);
  const [avoid, setAvoid] = useState<string[]>([]);
  const [audience, setAudience] = useState('');
  const [defaultPlatform, setDefaultPlatform] = useState('');
  const [defaultGuidance, setDefaultGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Sync the form from the loaded prefs whenever they change.
  useEffect(() => {
    setInterests(prefs?.interests ?? []);
    setAvoid(prefs?.avoid ?? []);
    setAudience(prefs?.audience ?? '');
    setDefaultPlatform(prefs?.default_platform ?? '');
    setDefaultGuidance(prefs?.default_guidance ?? '');
  }, [prefs]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const res = await saveRadarPreferences(apiFetch, {
        interests,
        avoid,
        audience: audience.trim() ? audience.trim() : null,
        default_platform: defaultPlatform || null,
        default_guidance: defaultGuidance.trim() ? defaultGuidance.trim() : null,
      });
      onSaved(res);
      setSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const summary = buildPrefsSummary(prefs);

  return (
    <div className="card card-body space-y-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full text-left flex items-start justify-between gap-3"
        aria-expanded={open}
      >
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-foreground">What you want to write about</h2>
          <p className="text-sm text-muted-foreground">{summary}</p>
        </div>
        <span className="text-muted-foreground text-sm shrink-0">{open ? '▲' : '▼'}</span>
      </button>

      {open && (
        <div className="space-y-4 border-t border-border pt-3">
          <div>
            <span className="field-label">Topics to lean into</span>
            <TagsInput
              tags={interests}
              onChange={setInterests}
              placeholder="e.g. serverless, developer experience, event-driven architecture"
              disabled={busy}
            />
            <p className="text-xs text-muted-foreground mt-1">
              The radar prioritizes angles on these — your intent, not just what you've already published.
            </p>
          </div>

          <div>
            <span className="field-label">Topics to avoid</span>
            <TagsInput
              tags={avoid}
              onChange={setAvoid}
              placeholder="e.g. crypto, hot takes on layoffs"
              disabled={busy}
            />
          </div>

          <label className="text-sm block">
            <span className="field-label">Who you're writing for (audience / goal)</span>
            <input
              className="input"
              placeholder="e.g. senior developers; drive newsletter signups"
              value={audience}
              maxLength={500}
              onChange={(e) => setAudience(e.target.value)}
              disabled={busy}
            />
          </label>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="text-sm">
              <span className="field-label">Default platform</span>
              <select
                className="input"
                value={defaultPlatform}
                onChange={(e) => setDefaultPlatform(e.target.value)}
                disabled={busy}
              >
                <option value="">Any / all</option>
                {VOICE_PLATFORMS.map((p) => (
                  <option key={p} value={p}>{platformLabel(p)}</option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="field-label">Default steer</span>
              <input
                className="input"
                placeholder="Pre-fills the steer box"
                value={defaultGuidance}
                maxLength={1000}
                onChange={(e) => setDefaultGuidance(e.target.value)}
                disabled={busy}
              />
            </label>
          </div>

          {error && <p className="form-error">{error}</p>}
          <div className="flex items-center gap-3">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void save()} disabled={busy}>
              {busy ? 'Saving…' : 'Save preferences'}
            </button>
            {saved && <span className="text-xs text-success-700">Saved — the radar will use these next time.</span>}
          </div>
        </div>
      )}
    </div>
  );
}

// One-line summary of the saved preferences for the collapsed header.
function buildPrefsSummary(prefs: ContentRadarPreferences | null): string {
  if (!prefs) return 'Loading…';
  const parts: string[] = [];
  if (prefs.interests.length > 0) parts.push(`${prefs.interests.length} topic${prefs.interests.length === 1 ? '' : 's'} to lean into`);
  if (prefs.avoid.length > 0) parts.push(`${prefs.avoid.length} to avoid`);
  if (prefs.audience) parts.push('an audience note');
  if (parts.length === 0) return 'Tell the radar which topics to lean into, what to avoid, and who you write for.';
  return `Steering toward ${parts.join(', ')}.`;
}

// Manage the feed sources: add, rename, mute, remove — with per-source health.
function FeedManager({
  feeds,
  loading,
  error,
  onChanged,
}: {
  feeds: FeedSource[];
  loading: boolean;
  error: string | null;
  onChanged: () => Promise<void>;
}): ReactElement {
  const apiFetch = useApiFetch();
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<FeedSource | null>(null);

  const add = async (): Promise<void> => {
    setAdding(true);
    setAddError(null);
    try {
      await addFeedSource(apiFetch, url.trim(), title.trim() || undefined);
      setUrl('');
      setTitle('');
      await onChanged();
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setAdding(false);
    }
  };

  const toggleMute = async (feed: FeedSource): Promise<void> => {
    setBusyId(feed.feed_id);
    try {
      await updateFeedSource(apiFetch, feed.feed_id, { muted: !feed.muted });
      await onChanged();
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (feedId: string): Promise<void> => {
    setBusyId(feedId);
    try {
      await deleteFeedSource(apiFetch, feedId);
      await onChanged();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="card card-body space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Your feeds</h2>
        <p className="text-sm text-muted-foreground">
          RSS or Atom feeds the radar reads. Mute one to keep it out of your recommendations without losing it.
        </p>
      </div>

      <div className="flex flex-col sm:flex-row gap-2 sm:items-end">
        <label className="text-sm flex-1 min-w-0">
          <span className="field-label">Feed URL</span>
          <input
            className="input"
            placeholder="https://blog.example.com/rss.xml"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={adding}
          />
        </label>
        <label className="text-sm sm:w-40">
          <span className="field-label">Label (optional)</span>
          <input
            className="input"
            placeholder="Example Blog"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            disabled={adding}
          />
        </label>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void add()}
          disabled={adding || url.trim().length === 0}
        >
          {adding ? 'Adding…' : 'Add feed'}
        </button>
      </div>
      {addError && <p className="form-error">{addError}</p>}
      {error && <p className="form-error">{error}</p>}

      {loading ? (
        <p className="text-muted-foreground text-sm">Loading…</p>
      ) : feeds.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No feeds yet. Add a blog, newsletter, or news RSS feed to start your radar.
        </p>
      ) : (
        <ul className="space-y-2">
          {feeds.map((feed) => (
            <li
              key={feed.feed_id}
              className={`flex items-start justify-between gap-3 rounded-md p-2 ${feed.muted ? 'bg-muted/30 opacity-60' : 'bg-muted/60'}`}
            >
              <div className="min-w-0">
                <p className="text-sm text-foreground truncate">
                  {feed.title ?? feed.url}
                </p>
                <p className="text-xs text-muted-foreground truncate">{feed.url}</p>
                <FeedHealth feed={feed} />
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void toggleMute(feed)}
                  disabled={busyId === feed.feed_id}
                >
                  {busyId === feed.feed_id ? '…' : feed.muted ? 'Unmute' : 'Mute'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm text-error-600"
                  onClick={() => setRemoving(feed)}
                  disabled={busyId === feed.feed_id}
                  aria-label="Remove feed"
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {removing && (
        <ConfirmModal
          title="Remove feed"
          confirmLabel="Remove"
          busyLabel="Removing…"
          onConfirm={() => remove(removing.feed_id)}
          onClose={() => setRemoving(null)}
        >
          Remove <strong>{removing.title ?? removing.url}</strong> from your radar? Mute it instead to pause it.
        </ConfirmModal>
      )}
    </div>
  );
}

function FeedHealth({ feed }: { feed: FeedSource }): ReactElement | null {
  if (!feed.last_status) return null;
  if (feed.last_status === 'ok') {
    return (
      <p className="text-xs text-success-700 mt-0.5">
        ✓ {feed.last_item_count ?? 0} items · checked {formatDate(feed.last_fetched_at)}
      </p>
    );
  }
  return (
    <p className="text-xs text-error-600 mt-0.5">
      ✕ {feed.last_error ?? 'could not be read'} · checked {formatDate(feed.last_fetched_at)}
    </p>
  );
}
