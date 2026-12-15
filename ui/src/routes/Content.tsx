import type { FormEvent, ReactElement } from 'react';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApiFetch } from '../auth/useApiFetch';
import { listAllCampaigns } from '../api/campaigns';
import { createContent, listContent } from '../api/content';
import PageHeader from '../components/PageHeader';
import { CONTENT_STATUS_LABEL, contentStage, contentTypeLabel } from '../lib/content';
import { parseList, slugify } from '../lib/text';
import type {
  ContentSource,
  ContentStatus,
  ContentSummary,
  ContentType,
} from '../api/types';

const CONTENT_TYPES: ContentType[] = ['blog', 'social', 'video'];
const CONTENT_SOURCES: ContentSource[] = ['owned', 'sponsored'];
const CONTENT_STATUSES: ContentStatus[] = ['draft', 'scheduled', 'published', 'archived'];

type TypeFilter = ContentType | 'all';
type SourceFilter = ContentSource | 'all';
type StatusFilter = ContentStatus | 'all';

export default function Content(): ReactElement {
  const apiFetch = useApiFetch();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  // "New content" links elsewhere in the app land here with ?new=1.
  const adding = searchParams.get('new') === '1';
  const setAdding = (open: boolean): void => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (open) next.set('new', '1');
        else next.delete('new');
        return next;
      },
      { replace: true },
    );
  };

  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  // Filters live in the query key, so changing one restarts from page one;
  // "Load more" appends via the cursor.
  const filters = {
    type: typeFilter === 'all' ? undefined : typeFilter,
    source: sourceFilter === 'all' ? undefined : sourceFilter,
    status: statusFilter === 'all' ? undefined : statusFilter,
  };
  const query = useInfiniteQuery({
    queryKey: ['content', filters],
    queryFn: ({ pageParam }) => listContent(apiFetch, { ...filters, startKey: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextStartKey ?? undefined,
  });
  const content: ContentSummary[] = query.data?.pages.flatMap((p) => p.content) ?? [];
  const loading = query.isPending || query.isFetchingNextPage;
  const error = query.error ? (query.error as Error).message : null;

  // Only to name the campaign behind a sponsored piece. Shares ['campaigns']
  // with Home and Campaigns, so a failure must stay a failure in the cache.
  const campaignsQuery = useQuery({
    queryKey: ['campaigns'],
    queryFn: () => listAllCampaigns(apiFetch),
  });
  const campaignsError = campaignsQuery.error ? (campaignsQuery.error as Error).message : null;
  const campaignNames = useMemo(
    () => new Map((campaignsQuery.data?.campaigns ?? []).map((c) => [c.campaign_id, c.name])),
    [campaignsQuery.data],
  );

  const filtered = typeFilter !== 'all' || sourceFilter !== 'all' || statusFilter !== 'all';

  return (
    <section className="space-y-6">
      <PageHeader
        title="Content"
        description="Every blog post, social post and video you publish, sponsored or your own."
        actions={
          <button type="button" className="btn btn-primary" onClick={() => setAdding(!adding)}>
            {adding ? 'Close' : 'New content'}
          </button>
        }
      />

      {adding && (
        <AddContentForm
          apiFetch={apiFetch}
          onCreated={() => {
            setAdding(false);
            void queryClient.invalidateQueries({ queryKey: ['content'] });
          }}
        />
      )}

      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex flex-wrap gap-1" role="group" aria-label="Status">
          {(['all', ...CONTENT_STATUSES] as StatusFilter[]).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setStatusFilter(s)}
              aria-pressed={statusFilter === s}
              className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                statusFilter === s
                  ? 'bg-primary-100 text-primary-700'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {s === 'all' ? 'All' : CONTENT_STATUS_LABEL[s]}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <select
            className="input w-auto py-1.5"
            aria-label="Type"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as TypeFilter)}
          >
            <option value="all">All types</option>
            {CONTENT_TYPES.map((t) => (
              <option key={t} value={t}>{contentTypeLabel(t)}s</option>
            ))}
          </select>
          <select
            className="input w-auto py-1.5"
            aria-label="Sponsorship"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
          >
            <option value="all">Sponsored and own</option>
            <option value="sponsored">Sponsored</option>
            <option value="owned">My own</option>
          </select>
        </div>
      </div>

      {error && <p className="form-error">Could not load content: {error}</p>}
      {campaignsError && (
        <p className="form-error">Could not load campaigns, so campaign names are missing: {campaignsError}</p>
      )}

      {loading && content.length === 0 ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : content.length === 0 ? (
        <div className="card card-body text-center text-muted-foreground py-10">
          <p className="text-foreground font-medium">
            {filtered ? 'Nothing matches these filters' : 'No content yet'}
          </p>
          {!filtered && <p className="text-sm mt-1">Add your first piece with New content.</p>}
        </div>
      ) : (
        <>
          <ul className="card divide-y divide-border">
            {content.map((c) => {
              const stage = contentStage(c);
              const campaignName = c.campaign_id ? campaignNames.get(c.campaign_id) : undefined;
              return (
                <li key={c.content_id}>
                  <Link
                    to={`/content/${c.content_id}`}
                    className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-muted transition-colors"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-foreground truncate block">{c.title}</span>
                      <span className="text-xs text-muted-foreground truncate block">
                        {[
                          contentTypeLabel(c.type),
                          stage.when,
                          c.narration?.audio_url ? 'Narrated' : null,
                          c.campaign_id ? `Sponsored${campaignName ? `: ${campaignName}` : ''}` : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                    <span className={`status-pill shrink-0 ${stage.className}`}>{stage.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>

          {query.hasNextPage && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void query.fetchNextPage()}
              disabled={loading}
            >
              {loading ? 'Loading…' : 'Load more'}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function AddContentForm({
  apiFetch,
  onCreated,
}: {
  apiFetch: ReturnType<typeof useApiFetch>;
  onCreated: () => void;
}): ReactElement {
  const [type, setType] = useState<ContentType>('blog');
  const [source, setSource] = useState<ContentSource>('owned');
  const [status, setStatus] = useState<ContentStatus>('draft');
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [content, setContent] = useState('');
  const [tags, setTags] = useState('');
  const [categories, setCategories] = useState('');
  const [canonicalUrl, setCanonicalUrl] = useState('');
  const [publishDate, setPublishDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveSlug = slugTouched ? slug : slugify(title);

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (busy || title.trim().length === 0 || content.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const tagList = parseList(tags);
      const categoryList = parseList(categories);
      await createContent(apiFetch, {
        type,
        source,
        status,
        title: title.trim(),
        slug: effectiveSlug,
        content_markdown: content,
        description: description.trim() || undefined,
        tags: tagList.length > 0 ? tagList : undefined,
        categories: categoryList.length > 0 ? categoryList : undefined,
        canonical_url: canonicalUrl.trim() || undefined,
        publish_date: publishDate.trim() || undefined,
      });
      onCreated();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="card card-body space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block">
          <span className="field-label">Type</span>
          <select className="input" value={type} onChange={(e) => setType(e.target.value as ContentType)} disabled={busy}>
            {CONTENT_TYPES.map((t) => (
              <option key={t} value={t}>{contentTypeLabel(t)}</option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="field-label">Source</span>
          <select className="input" value={source} onChange={(e) => setSource(e.target.value as ContentSource)} disabled={busy}>
            {CONTENT_SOURCES.map((s) => (
              <option key={s} value={s}>{s === 'owned' ? 'My own' : 'Sponsored'}</option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="field-label">Status</span>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value as ContentStatus)} disabled={busy}>
            {CONTENT_STATUSES.map((s) => (
              <option key={s} value={s}>{CONTENT_STATUS_LABEL[s]}</option>
            ))}
          </select>
        </label>
      </div>
      <label className="block">
        <span className="field-label">Title</span>
        <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} />
      </label>
      <label className="block">
        <span className="field-label">Slug</span>
        <input
          className="input"
          value={effectiveSlug}
          onChange={(e) => { setSlug(e.target.value); setSlugTouched(true); }}
          placeholder="kebab-case"
          disabled={busy}
        />
      </label>
      <label className="block">
        <span className="field-label">Description (optional)</span>
        <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} disabled={busy} />
      </label>
      <label className="block">
        <span className="field-label">Content (markdown)</span>
        <textarea className="input" rows={8} value={content} onChange={(e) => setContent(e.target.value)} disabled={busy} />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="field-label">Tags (optional, comma-separated)</span>
          <input className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="react, typescript" disabled={busy} />
        </label>
        <label className="block">
          <span className="field-label">Categories (optional, comma-separated)</span>
          <input className="input" value={categories} onChange={(e) => setCategories(e.target.value)} placeholder="engineering" disabled={busy} />
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="field-label">Canonical URL (optional)</span>
          <input className="input" value={canonicalUrl} onChange={(e) => setCanonicalUrl(e.target.value)} placeholder="/blog/my-post/ or https://…" disabled={busy} />
        </label>
        <label className="block">
          <span className="field-label">Publish date (optional)</span>
          <input type="date" className="input" value={publishDate} onChange={(e) => setPublishDate(e.target.value)} disabled={busy} />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">
        To tie this piece to a campaign, link it from the piece’s page after saving.
      </p>
      {error && <p className="form-error">{error}</p>}
      <button type="submit" className="btn btn-primary" disabled={busy || !title.trim() || !content.trim()}>
        {busy ? 'Saving…' : 'Save content'}
      </button>
    </form>
  );
}
