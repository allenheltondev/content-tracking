import type { ReactElement } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ApiFetch } from '../auth/useApiFetch';
import { getCrosspostCopy } from '../api/content';
import { CROSSPOST_EDITOR_URLS, CROSSPOST_PLATFORM_LABELS } from '../api/crosspostSettings';
import type { CrosspostPlatform } from '../api/types';
import CopyButton from './CopyButton';

// Posting a copy by hand: the platform's version of the post, ready to paste,
// and a link straight to the platform's new-post editor. For a platform whose
// API the author cannot use. The copy loads when this opens, so the Copy
// buttons write to the clipboard inside the click.
export default function CrosspostHandCopy({
  apiFetch, contentId, platform,
}: {
  apiFetch: ApiFetch;
  contentId: string;
  platform: CrosspostPlatform;
}): ReactElement {
  const label = CROSSPOST_PLATFORM_LABELS[platform];
  const editorUrl = CROSSPOST_EDITOR_URLS[platform];
  const copy = useQuery({
    queryKey: ['content', contentId, 'crosspost-copy', platform],
    queryFn: () => getCrosspostCopy(apiFetch, contentId, platform),
  });

  if (copy.isPending) return <p className="text-xs text-muted-foreground">Preparing the {label} version…</p>;
  if (copy.error || !copy.data) {
    return <p className="form-error">Could not prepare the {label} version. {(copy.error as Error | null)?.message}</p>;
  }

  const { title, subtitle, body, tags, canonical_url: canonicalUrl } = copy.data;
  return (
    <div className="rounded-md border border-border p-3 space-y-3" data-testid={`crosspost-copy-${platform}`}>
      <ol className="list-decimal pl-5 space-y-2 text-sm text-foreground">
        <li>
          <div className="flex flex-wrap items-center gap-2">
            <span>Copy the post. Links to your other posts already point at their {label} copies.</span>
            <CopyButton text={body} label="Copy post" />
            {title && <CopyButton text={title} label="Copy title" className="btn btn-ghost btn-sm" />}
            {subtitle && <CopyButton text={subtitle} label="Copy subtitle" className="btn btn-ghost btn-sm" />}
          </div>
        </li>
        <li>
          <div className="flex flex-wrap items-center gap-2">
            <span>Paste it into a new {label} post.</span>
            {editorUrl && (
              <a href={editorUrl} target="_blank" rel="noreferrer noopener" className="btn btn-secondary btn-sm">
                Open {label} editor ↗
              </a>
            )}
          </div>
        </li>
        <li>
          <div className="flex flex-wrap items-center gap-2">
            {canonicalUrl ? (
              <>
                <span>Set the original URL in the post settings.</span>
                <CopyButton text={canonicalUrl} label="Copy original URL" className="btn btn-ghost btn-sm" />
              </>
            ) : (
              <span>This post has no canonical URL, so the copy will not point back to an original.</span>
            )}
          </div>
          {tags.length > 0 && (
            <p className="mt-1 text-xs text-muted-foreground">Tags: {tags.join(', ')}</p>
          )}
        </li>
        <li>Publish it, then use Add link here to record where it lives.</li>
      </ol>
    </div>
  );
}
