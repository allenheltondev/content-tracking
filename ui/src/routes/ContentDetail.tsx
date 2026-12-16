import DraftReview from "../components/DraftReview";
import type { FormEvent, ReactElement } from 'react';
import { useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import {
  addPublishVariant,
  askContent,
  CROSSPOST_PLATFORMS,
  crosspostContent,
  getCrosspostCopy,
  deleteContent,
  getContent,
  getContentAnalytics,
  recordContentStats,
  updateContent,
} from '../api/content';
import {
  CROSSPOST_PLATFORM_LABELS,
  CROSSPOST_SETTINGS_KEY,
  CROSSPOST_EDITOR_URLS,
  crosspostSetupPath,
  getCrosspostSettings,
} from '../api/crosspostSettings';
import { createVoiceSample } from '../api/voice';
import CrosspostHandCopy from '../components/CrosspostHandCopy';
import ContentNarration from '../components/ContentNarration';
import ContentProgress from '../components/ContentProgress';
import type { ContentTab } from '../lib/contentProgress';
import ContentSponsorship from '../components/ContentSponsorship';
import KeyValueEditor, { type Pair } from '../components/KeyValueEditor';
import type {
  Content,
  ContentAnalyticsResponse,
  ContentAnswer,
  ContentSource,
  ContentStatus,
  ContentType,
  CrosspostPlatform,
  CrosspostPlatformReadiness,
  CrosspostRequirement,
  UpdateContentParams,
} from '../api/types';
import Markdown from '../components/MarkdownLazy';
import Modal from '../components/Modal';
import TabButton from '../components/TabButton';
import ContentReview from '../components/review/ContentReview';
import { openHashnodeDraft, useExtensionInstalled } from '../lib/extensionBridge';
import { parseList } from '../lib/text';
import { formatTimestamp } from '../lib/format';

const CONTENT_STATUSES: ContentStatus[] = ['draft', 'scheduled', 'published', 'archived'];
const CONTENT_TYPES: ContentType[] = ['blog', 'social', 'video'];
const CONTENT_SOURCES: ContentSource[] = ['owned', 'sponsored'];

// The page's sections, in the order the work happens: write the piece, put
// it out, see how it did. Distribute is cross-posting, which only blog posts
// have.
const TAB_LABELS: Record<ContentTab, string> = {
  write: 'Write',
  review: 'Review',
  distribute: 'Distribute',
  results: 'Results',
};

// Detail view for a single piece of content — the app's central object. Shows
// the rendered body, its metadata, the sponsorship (campaign) hanging off it
// if any, and a per-piece Ask panel. Mirrors BlogDetail so the two catalogs
// feel like one hub as the Blog→Content unification lands.
export default function ContentDetail(): ReactElement {
  const { contentId = '' } = useParams();
  const apiFetch = useApiFetch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [editing, setEditing] = useState(false);
  const [asking, setAsking] = useState(false);

  // The active tab lives in ?tab= so it can be linked to and survives a
  // reload. Anything unknown, or unavailable for this piece, is Write.
  const [searchParams, setSearchParams] = useSearchParams();
  const selectTab = (tab: ContentTab): void => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (tab === 'write') next.delete('tab');
        else next.set('tab', tab);
        return next;
      },
      { replace: true },
    );
  };

  const query = useQuery({
    queryKey: ['content', contentId],
    queryFn: () => getContent(apiFetch, contentId),
    // A blog post's narration changes in another app, usually in another
    // browser tab, and the progress strip links there from every section.
    // Coming back to this page picks up what happened there.
    refetchOnWindowFocus: (q) => (q.state.data?.type === 'blog' ? 'always' : false),
  });
  const content = query.data ?? null;
  const loading = query.isPending;
  const error = query.error ? (query.error as Error).message : null;

  // Replaces the old setContent: writes the updated piece into the detail
  // cache synchronously (header/body update immediately) and marks any other
  // content queries — the catalog lists — stale so they refresh.
  const applyContent = (c: Content): void => {
    queryClient.setQueryData(['content', contentId], c);
    void queryClient.invalidateQueries({
      queryKey: ['content'],
      predicate: (q) => q.queryKey[1] !== contentId,
    });
  };

  if (loading) return <p className="text-muted-foreground">Loading…</p>;
  if (error) return <p className="form-error">Could not load content: {error}</p>;
  if (!content) return <p className="text-muted-foreground">Not found.</p>;

  const tabs: ContentTab[] = content.type === 'blog' ? ['write', 'distribute', 'results'] : ['write', 'results'];
  if (content.campaign_id) tabs.splice(1, 0, 'review');
  const tabParam = searchParams.get('tab') as ContentTab | null;
  const activeTab: ContentTab = tabParam && tabs.includes(tabParam) ? tabParam : 'write';

  return (
    <section className="space-y-8">
      {/* The content itself reads best in a narrow column. */}
      <div className="max-w-3xl space-y-6">
        <div>
          <Link to="/content" className="btn-link text-sm">← All content</Link>
        </div>

        {editing ? (
          <EditContentForm
            content={content}
            apiFetch={apiFetch}
            onSaved={(c) => { applyContent(c); setEditing(false); }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          <>
            <header className="space-y-2">
              <h1 className="text-2xl font-semibold text-foreground">{content.title}</h1>
              <p className="text-xs text-muted-foreground">
                {content.slug} · created {formatTimestamp(content.created_at)}
                {content.updated_at && content.updated_at !== content.created_at && ` · updated ${formatTimestamp(content.updated_at)}`}
              </p>
              {content.description && (
                <p className="text-sm text-muted-foreground">{content.description}</p>
              )}
              <div className="flex flex-wrap items-center gap-1">
                {content.type && (
                  <span className="px-2 py-0.5 rounded-full text-xs bg-primary-100 text-primary-700">{content.type}</span>
                )}
                {content.status && (
                  <span className="px-2 py-0.5 rounded-full text-xs bg-muted text-muted-foreground">{content.status}</span>
                )}
                {content.source && (
                  <span className="px-2 py-0.5 rounded-full text-xs bg-muted text-muted-foreground">{content.source}</span>
                )}
                {content.tags.map((t) => (
                  <span key={t} className="px-2 py-0.5 rounded-full text-xs bg-muted text-muted-foreground">{t}</span>
                ))}
              </div>
              {content.canonical_url && (
                <div className="flex flex-wrap gap-3 text-sm pt-1">
                  <a href={content.canonical_url} target="_blank" rel="noreferrer noopener" className="btn-link">Canonical ↗</a>
                </div>
              )}
            </header>

            <ContentProgress content={content} activeTab={activeTab} onSelectTab={selectTab} />

            <ActionsRow
              content={content}
              apiFetch={apiFetch}
              onEdit={() => setEditing(true)}
              onAsk={() => setAsking(true)}
              onChanged={applyContent}
              onDeleted={() => {
                queryClient.removeQueries({ queryKey: ['content', contentId] });
                void queryClient.invalidateQueries({ queryKey: ['content'] });
                navigate('/content');
              }}
            />

            <ContentSponsorship content={content} onChanged={applyContent} />

            <nav className="border-b border-border flex gap-1 overflow-x-auto" aria-label="Content sections">
              {tabs.map((tab) => (
                <TabButton key={tab} label={TAB_LABELS[tab]} active={activeTab === tab} onClick={() => selectTab(tab)} />
              ))}
            </nav>

            {activeTab === 'review' && content.campaign_id && <DraftReview campaignId={content.campaign_id} />}
            {activeTab === 'write' && (
              <>
                {content.content_markdown ? (
                  <article className="card card-body text-sm">
                    <Markdown>{content.content_markdown}</Markdown>
                  </article>
                ) : (
                  <p className="text-sm text-muted-foreground">This piece has no body yet. Edit it to add one.</p>
                )}

                {content.content_markdown && (
                  <ContentReview
                    contentId={content.content_id}
                    body={content.content_markdown}
                    updatedAt={content.updated_at ?? undefined}
                    onBodyChange={(b, updatedAt) => {
                      queryClient.setQueryData<Content>(['content', contentId], (c) =>
                        c ? { ...c, content_markdown: b, updated_at: updatedAt } : c,
                      );
                    }}
                  />
                )}
              </>
            )}

            {activeTab === 'distribute' && (
              <>
                <ContentNarration
                  contentId={content.content_id}
                  narration={content.narration ?? null}
                  onRefresh={() => void query.refetch()}
                  refreshing={query.isFetching}
                />
                <ContentCrosspostPanel contentId={content.content_id} apiFetch={apiFetch} />
              </>
            )}

            {activeTab === 'results' && (
              <ContentAnalyticsSection contentId={content.content_id} apiFetch={apiFetch} />
            )}

            <Modal open={asking} title="Ask about this piece" size="md" onClose={() => setAsking(false)}>
              {asking && <AskPanel contentId={content.content_id} apiFetch={apiFetch} />}
            </Modal>
          </>
        )}
      </div>
    </section>
  );
}

// Edit a piece of content's metadata and body. Reuses PATCH /content; only
// changed fields are sent, and cleared description/canonical are sent as null.
function EditContentForm({
  content, apiFetch, onSaved, onCancel,
}: {
  content: Content;
  apiFetch: ReturnType<typeof useApiFetch>;
  onSaved: (c: Content) => void;
  onCancel: () => void;
}): ReactElement {
  const [title, setTitle] = useState(content.title);
  const [slug, setSlug] = useState(content.slug);
  const [type, setType] = useState<ContentType>((content.type ?? 'blog') as ContentType);
  const [source, setSource] = useState<ContentSource>((content.source ?? 'owned') as ContentSource);
  const [description, setDescription] = useState(content.description ?? '');
  // Edit what is STORED, not what was resolved for display: a record holding a
  // path ("/blog/my-post/") must save back as that path, or the first edit
  // would freeze today's domain into the row.
  const [canonicalUrl, setCanonicalUrl] = useState(content.canonical_path ?? content.canonical_url ?? '');
  const [tags, setTags] = useState(content.tags.join(', '));
  const [categories, setCategories] = useState(content.categories.join(', '));
  const [publishDate, setPublishDate] = useState(content.publish_date ?? '');
  const [originalVersion] = useState(content.updated_at);
  const [markdown, setMarkdown] = useState(content.content_markdown ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || title.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const params: UpdateContentParams = {
        expected_updated_at: originalVersion ?? undefined,
        title: title.trim(),
        slug: slug.trim(),
        type,
        source,
        description: description.trim() ? description.trim() : null,
        canonical_url: canonicalUrl.trim() ? canonicalUrl.trim() : null,
        publish_date: publishDate.trim() ? publishDate.trim() : null,
        tags: parseList(tags),
        categories: parseList(categories),
        ...(markdown.trim() ? { content_markdown: markdown } : {}),
      };
      onSaved(await updateContent(apiFetch, content.content_id, params));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="card card-body space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-foreground">Edit content</h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="field-label">Type</span>
          <select className="input" value={type} onChange={(e) => setType(e.target.value as ContentType)} disabled={busy}>
            {CONTENT_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="field-label">Source</span>
          <select className="input" value={source} onChange={(e) => setSource(e.target.value as ContentSource)} disabled={busy}>
            {CONTENT_SOURCES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
      </div>
      <label className="block">
        <span className="field-label">Title</span>
        <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />
      </label>
      <label className="block">
        <span className="field-label">Slug</span>
        <input className="input" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="kebab-case" disabled={busy} />
      </label>
      <label className="block">
        <span className="field-label">Description</span>
        <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} disabled={busy} />
      </label>
      <label className="block">
        <span className="field-label">Content (markdown)</span>
        <textarea className="input" rows={10} value={markdown} onChange={(e) => setMarkdown(e.target.value)} disabled={busy} />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="field-label">Tags (comma-separated)</span>
          <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} disabled={busy} />
        </label>
        <label className="block">
          <span className="field-label">Categories (comma-separated)</span>
          <input className="input" value={categories} onChange={(e) => setCategories(e.target.value)} disabled={busy} />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="field-label">Canonical URL</span>
          <input className="input" value={canonicalUrl} onChange={(e) => setCanonicalUrl(e.target.value)} placeholder="/blog/my-post/ or https://…" disabled={busy} />
        </label>
        <label className="block">
          <span className="field-label">Publish date</span>
          <input type="date" className="input" value={publishDate} onChange={(e) => setPublishDate(e.target.value)} disabled={busy} />
        </label>
      </div>
      {error && <p className="form-error">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={busy || !title.trim()}>
        {busy ? 'Saving…' : 'Save changes'}
      </button>
    </form>
  );
}

function ActionsRow({
  content, apiFetch, onEdit, onAsk, onChanged, onDeleted,
}: {
  content: Content;
  apiFetch: ReturnType<typeof useApiFetch>;
  onEdit: () => void;
  onAsk: () => void;
  onChanged: (c: Content) => void;
  onDeleted: () => void;
}): ReactElement {
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [statusBusy, setStatusBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changeStatus = async (status: ContentStatus): Promise<void> => {
    if (status === content.status) return;
    setStatusBusy(true);
    setError(null);
    try {
      onChanged(await updateContent(apiFetch, content.content_id, { status }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStatusBusy(false);
    }
  };

  const saveToVoice = async (): Promise<void> => {
    setSaveState('saving');
    setError(null);
    try {
      const text = content.content_markdown
        ? `${content.title}\n\n${content.content_markdown}`
        : content.title;
      await createVoiceSample(apiFetch, { text, platform: 'blog', format: 'blog', source: 'manual' });
      setSaveState('saved');
    } catch (err) {
      setError((err as Error).message);
      setSaveState('idle');
    }
  };

  const doDelete = async (): Promise<void> => {
    setDeleting(true);
    setError(null);
    try {
      await deleteContent(apiFetch, content.content_id);
      onDeleted();
    } catch (err) {
      setError((err as Error).message);
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-sm text-muted-foreground">
          Status
          <select
            className="input w-auto py-1"
            value={content.status ?? 'draft'}
            onChange={(e) => void changeStatus(e.target.value as ContentStatus)}
            disabled={statusBusy}
          >
            {CONTENT_STATUSES.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onEdit}>Edit</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onAsk}>Ask</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void saveToVoice()} disabled={saveState !== 'idle'}>
          {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? 'Saved to voice ✓' : 'Save to voice'}
        </button>
        {confirming ? (
          <>
            <button type="button" className="btn btn-error btn-sm" onClick={() => void doDelete()} disabled={deleting}>
              {deleting ? 'Deleting…' : 'Confirm delete'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirming(false)} disabled={deleting}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirming(true)}>Delete</button>
        )}
      </div>
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

// Cross-posting for one piece, one row per platform. Each row is in exactly
// one state:
//   posted      a copy exists (we posted it, or the author added its link)
//   ready       "Cross-post for me" publishes now; "Add link" records a copy
//               the author already posted by hand
//   not set up  the row says what's missing and links to that platform's
//               Settings card; "Add link" still works, it needs no credentials
//
// "Posted" comes from the same analytics query the section below renders, so
// both read one cache entry. Recording a copy by hand also writes the variant
// the server's duplicate guard reads, so "Cross-post for me" can never post a
// second copy of something the author already put up.
export function ContentCrosspostPanel({ contentId, apiFetch }: { contentId: string; apiFetch: ReturnType<typeof useApiFetch> }): ReactElement {
  const location = useLocation();
  const settings = useQuery({
    queryKey: CROSSPOST_SETTINGS_KEY,
    queryFn: () => getCrosspostSettings(apiFetch),
  });
  const analytics = useQuery({
    queryKey: ['content', contentId, 'analytics'],
    queryFn: () => getContentAnalytics(apiFetch, contentId),
  });

  const posted = new Map<string, string>(
    (analytics.data?.publish_variants ?? [])
      .filter((v) => v.url)
      .map((v) => [v.platform, v.url as string]),
  );

  return (
    <div className="card card-body space-y-3">
      <h2 className="text-lg font-semibold text-foreground">Cross-post</h2>
      <p className="text-xs text-muted-foreground">
        Post a copy for you, or add a link to one you posted yourself. Each copy points back to
        this post as the original.
      </p>
      {settings.error && (
        <p className="text-xs text-muted-foreground">
          Could not check which platforms are set up. You can still try.
        </p>
      )}
      <ul className="divide-y divide-border border-t border-border">
        {CROSSPOST_PLATFORMS.map((platform) => (
          <CrosspostRow
            key={platform}
            platform={platform}
            contentId={contentId}
            apiFetch={apiFetch}
            postedUrl={posted.get(platform) ?? null}
            readiness={settings.data?.platforms[platform] ?? null}
            settingsUnknown={Boolean(settings.error)}
            loading={settings.isPending || analytics.isPending}
            // Keep ?tab= so the way back from Settings lands on this tab.
            returnTo={`${location.pathname}${location.search}`}
          />
        ))}
      </ul>
    </div>
  );
}

const TOKEN_NOUN: Record<CrosspostPlatform, string> = {
  dev: 'an API key',
  medium: 'an integration token',
  hashnode: 'an access token',
};

function describeMissing(platform: CrosspostPlatform, missing: CrosspostRequirement[]): string {
  const parts = missing.map((m) => (m === 'token' ? TOKEN_NOUN[platform] : 'a publication ID'));
  return `Needs ${parts.join(' and ')}`;
}

function CrosspostRow({
  platform, contentId, apiFetch, postedUrl, readiness, settingsUnknown, loading, returnTo,
}: {
  platform: CrosspostPlatform;
  contentId: string;
  apiFetch: ReturnType<typeof useApiFetch>;
  postedUrl: string | null;
  readiness: CrosspostPlatformReadiness | null;
  settingsUnknown: boolean;
  loading: boolean;
  returnTo: string;
}): ReactElement {
  const queryClient = useQueryClient();
  const label = CROSSPOST_PLATFORM_LABELS[platform];
  const [addingLink, setAddingLink] = useState(false);
  const [copying, setCopying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const byHand = Boolean(CROSSPOST_EDITOR_URLS[platform]);
  const hasExtension = useExtensionInstalled();
  const [opened, setOpened] = useState(false);

  // Hashnode's API needs a paid plan, so with the extension installed the
  // author's own browser does it: a new draft opens in a Hashnode tab, filled
  // in. The post also goes to the clipboard in case the editor refuses it.
  const openDraft = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setOpened(false);
    try {
      const copy = await queryClient.fetchQuery({
        queryKey: ['content', contentId, 'crosspost-copy', platform],
        queryFn: () => getCrosspostCopy(apiFetch, contentId, platform),
      });
      try {
        await navigator.clipboard.writeText(copy.body);
      } catch {
        // No clipboard here. The draft's own panel has a Copy post button.
      }
      const result = await openHashnodeDraft({
        title: copy.title,
        subtitle: copy.subtitle,
        body: copy.body,
        tags: copy.tags,
        canonicalUrl: copy.canonical_url,
      });
      if (result.error) setError(result.error);
      else setOpened(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['content', contentId, 'analytics'] });
  };

  // When setup couldn't be read, let the author try. The server is the
  // authority and reports exactly what's missing.
  const canAutoPost = Boolean(readiness?.ready) || settingsUnknown;

  const autoPost = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const res = await crosspostContent(apiFetch, contentId, [platform]);
      const result = res.results.find((r) => r.platform === platform);
      if (result?.status === 'failed') setError(result.error ?? 'Cross-post failed.');
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="py-3 space-y-2" data-testid={`crosspost-row-${platform}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground">{label}</span>
          {postedUrl ? (
            <a href={postedUrl} target="_blank" rel="noreferrer noopener" className="btn-link text-sm">Posted ↗</a>
          ) : readiness && !readiness.ready ? (
            <span className="text-xs text-muted-foreground">
              {describeMissing(platform, readiness.missing)}.{' '}
              <Link to={crosspostSetupPath(platform, returnTo)} className="btn-link">Set up</Link>
            </span>
          ) : null}
        </div>

        {!postedUrl && (
          <div className="flex items-center gap-2">
            {canAutoPost && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void autoPost()} disabled={busy || loading}>
                {busy ? 'Posting…' : 'Cross-post for me'}
              </button>
            )}
            {byHand && hasExtension && platform === 'hashnode' && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openDraft()} disabled={busy || loading}>
                {busy ? 'Opening…' : 'Open a filled-in draft'}
              </button>
            )}
            {byHand && (
              <button
                type="button"
                className={hasExtension ? 'btn btn-ghost btn-sm' : 'btn btn-secondary btn-sm'}
                onClick={() => setCopying((v) => !v)}
                disabled={busy}
                aria-expanded={copying}
              >
                {copying ? 'Hide copy' : `Copy for ${label}`}
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => { setAddingLink((v) => !v); setError(null); }}
              disabled={busy || loading}
              aria-expanded={addingLink}
            >
              {addingLink ? 'Cancel' : 'Add link'}
            </button>
          </div>
        )}
      </div>

      {!postedUrl && platform === 'medium' && readiness?.ready && (
        <p className="text-xs text-muted-foreground">Medium copies arrive as drafts. You publish them from Medium.</p>
      )}

      {opened && !postedUrl && (
        <p className="text-xs text-muted-foreground">
          The draft opened in a new tab. Publish it there, then use Add link to record where it lives.
        </p>
      )}

      {copying && !postedUrl && (
        <CrosspostHandCopy apiFetch={apiFetch} contentId={contentId} platform={platform} />
      )}

      {addingLink && !postedUrl && (
        <AddCrosspostLinkForm
          apiFetch={apiFetch}
          contentId={contentId}
          platform={platform}
          onAdded={() => { setAddingLink(false); refresh(); }}
        />
      )}

      {error && <p className="form-error">{error}</p>}
    </li>
  );
}

// Records a copy the author posted themselves. Uses the platform's own key
// (dev, not devto) so the server treats it as the same fact as a copy we
// posted: the duplicate guard sees it and cross-link rewriting can use it.
function AddCrosspostLinkForm({
  apiFetch, contentId, platform, onAdded,
}: {
  apiFetch: ReturnType<typeof useApiFetch>;
  contentId: string;
  platform: CrosspostPlatform;
  onAdded: () => void;
}): ReactElement {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const value = url.trim();
    if (busy || !value) return;
    if (!/^https?:\/\//i.test(value)) {
      setError('Enter the full link, starting with https://.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await addPublishVariant(apiFetch, contentId, { platform, url: value });
      onAdded();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  const label = CROSSPOST_PLATFORM_LABELS[platform];
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2" noValidate>
      <label className="flex-1 min-w-48">
        <span className="field-label">Link to the {label} copy</span>
        <input
          className="input"
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://…"
          disabled={busy}
          autoFocus
        />
      </label>
      <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !url.trim()}>
        {busy ? 'Saving…' : 'Save link'}
      </button>
      {error && <p className="form-error w-full">{error}</p>}
    </form>
  );
}


// Where a piece is published and how it's performing. Reads GET
// /content/:id/analytics; lets the creator record distribution (a publish
// variant) and log per-platform metric snapshots — content-level analytics
// independent of any campaign.
function ContentAnalyticsSection({ contentId, apiFetch }: { contentId: string; apiFetch: ReturnType<typeof useApiFetch> }): ReactElement {
  const queryClient = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [recording, setRecording] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['content', contentId, 'analytics'],
    queryFn: () => getContentAnalytics(apiFetch, contentId),
  });
  const data: ContentAnalyticsResponse | null = query.data ?? null;
  const error = query.error ? (query.error as Error).message : null;

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['content', contentId, 'analytics'] });
  };

  const latest = (platform: string): Record<string, number> | null => {
    const series = data?.stats.find((s) => s.platform === platform)?.snapshots ?? [];
    return series.length ? series[series.length - 1].metrics : null;
  };

  const platforms = data
    ? [...new Set([...data.publish_variants.map((v) => v.platform), ...data.stats.map((s) => s.platform)])].sort()
    : [];

  return (
    <div className="card card-body space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-foreground">Analytics</h2>
        <button type="button" className="btn-link text-xs" onClick={() => setAdding((v) => !v)}>
          {adding ? 'Close' : '+ Publish location'}
        </button>
      </div>

      {adding && (
        <AddPublishForm
          apiFetch={apiFetch}
          contentId={contentId}
          onAdded={() => { setAdding(false); refresh(); }}
        />
      )}

      {error && <p className="form-error">{error}</p>}

      {data && platforms.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No publish locations yet. Add where this piece went live to start tracking performance.
        </p>
      )}

      {platforms.map((platform) => {
        const variant = data?.publish_variants.find((v) => v.platform === platform);
        const metrics = latest(platform);
        return (
          <div key={platform} className="border-t border-border pt-3 space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <span className="font-medium text-foreground capitalize">{platform}</span>
                {variant?.url && (
                  <a href={variant.url} target="_blank" rel="noreferrer noopener" className="btn-link text-sm ml-2">open ↗</a>
                )}
              </div>
              <button type="button" className="btn-link text-xs" onClick={() => setRecording(recording === platform ? null : platform)}>
                {recording === platform ? 'Close' : 'Record metrics'}
              </button>
            </div>
            {metrics ? (
              <div className="flex flex-wrap gap-3 text-sm">
                {Object.entries(metrics).map(([k, v]) => (
                  <span key={k} className="text-muted-foreground">
                    <span className="font-semibold text-foreground tabular-nums">{v.toLocaleString()}</span> {k}
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">No metrics recorded yet.</p>
            )}
            {recording === platform && (
              <RecordStatsForm
                apiFetch={apiFetch}
                contentId={contentId}
                platform={platform}
                onRecorded={() => { setRecording(null); refresh(); }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function AddPublishForm({
  apiFetch, contentId, onAdded,
}: {
  apiFetch: ReturnType<typeof useApiFetch>;
  contentId: string;
  onAdded: () => void;
}): ReactElement {
  const [platform, setPlatform] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || !platform.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await addPublishVariant(apiFetch, contentId, {
        platform: platform.trim(),
        ...(url.trim() ? { url: url.trim() } : {}),
      });
      onAdded();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <label className="flex-1 min-w-32">
        <span className="field-label">Platform</span>
        <input className="input" value={platform} onChange={(e) => setPlatform(e.target.value)} placeholder="dev, medium, youtube…" disabled={busy} />
      </label>
      <label className="flex-[2] min-w-48">
        <span className="field-label">URL (optional)</span>
        <input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" disabled={busy} />
      </label>
      <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !platform.trim()}>
        {busy ? 'Adding…' : 'Add'}
      </button>
      {error && <p className="form-error w-full">{error}</p>}
    </form>
  );
}

function RecordStatsForm({
  apiFetch, contentId, platform, onRecorded,
}: {
  apiFetch: ReturnType<typeof useApiFetch>;
  contentId: string;
  platform: string;
  onRecorded: () => void;
}): ReactElement {
  const [pairs, setPairs] = useState<Pair[]>([{ key: 'views', value: '' }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const metrics: Record<string, number> = {};
      for (const { key, value } of pairs) {
        const k = key.trim();
        if (!k) continue;
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error(`"${k}" must be a non-negative number`);
        }
        metrics[k] = n;
      }
      if (Object.keys(metrics).length === 0) {
        throw new Error('Add at least one metric');
      }
      await recordContentStats(apiFetch, contentId, platform, metrics);
      onRecorded();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-md bg-muted/50 p-3">
      <KeyValueEditor pairs={pairs} onChange={setPairs} keyPlaceholder="metric (views)" valuePlaceholder="count" />
      {error && <p className="form-error">{error}</p>}
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void submit()} disabled={busy}>
        {busy ? 'Recording…' : 'Record today'}
      </button>
    </div>
  );
}

function AskPanel({ contentId, apiFetch }: { contentId: string; apiFetch: ReturnType<typeof useApiFetch> }): ReactElement {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<ContentAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || question.trim().length === 0) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      setAnswer(await askContent(apiFetch, { question: question.trim(), contentId }));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="flex gap-2">
        <input
          className="input"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="e.g. What's the main takeaway?"
          disabled={busy}
        />
        <button type="submit" className="btn btn-secondary shrink-0" disabled={busy || !question.trim()}>
          {busy ? 'Asking…' : 'Ask'}
        </button>
      </div>
      {error && <p className="form-error">{error}</p>}
      {answer && (
        <div className="border-t border-border pt-3 text-sm">
          <Markdown>{answer.answer}</Markdown>
        </div>
      )}
    </form>
  );
}
