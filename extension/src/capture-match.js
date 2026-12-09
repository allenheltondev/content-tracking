// Pure matching of adapter-extracted rows to tracked posts, shared by the
// background worker's capture path and its tests. Kept free of chrome.* so
// the rules can be exercised directly.

// A Hashnode publication's base: lowercase host (www. dropped) plus any
// subpath the blog is mounted on, with no trailing slash. "a.hashnode.dev"
// or "example.com/blog". Null for an unparseable URL.
export function publicationBase(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "").toLowerCase();
  return host + path;
}

// True when `postUrl` is a post on the publication at `base` (from
// publicationBase): same host, and under the base's subpath when it has one.
export function postInPublication(postUrl, base) {
  if (!base) return false;
  const postBase = publicationBase(postUrl);
  if (!postBase) return false;
  return postBase.startsWith(`${base}/`);
}

function normalizedPostUrl(url) {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url;
  }
}

// Hashnode slugs are unique only within a publication, so a slug shared by
// posts at different URLs cannot be attributed safely.
const AMBIGUOUS_SLUG_PLATFORMS = new Set(["hashnode"]);

// Decides which tracked posts each extracted row writes to.
//
//   platform     the capture's platform
//   adapter      its adapter (for parsePostId)
//   rows         adapter.extract output: { nativeId, metrics, aggregate? }
//   posts        tracked posts for this platform
//   pageUrl      the page the capture came from (fallback for id-less rows)
//   scope        optional publication base: only posts on it can match
//   threadHeads  post ids whose metrics come from a thread rollup
//
// A row flagged `aggregate` carries a whole self-thread's totals for its
// anchor. A post that has received one is a thread head: a later per-post
// row (a feed capture of just the anchor) would overwrite the totals with the
// anchor's own counts, so it is skipped.
//
// Returns { syncs: [{ post, metrics }], threadHeads: [post_id] } where
// threadHeads lists posts newly marked by an aggregate row.
export function matchCapturedRows({
  platform,
  adapter,
  rows,
  posts,
  pageUrl,
  scope = null,
  threadHeads = new Set(),
}) {
  const inScope = scope ? posts.filter((p) => postInPublication(p.url, scope)) : posts;
  const byNativeId = new Map();
  for (const post of inScope) {
    const id = adapter.parsePostId(post.url);
    if (id == null) continue;
    const key = String(id);
    if (!byNativeId.has(key)) byNativeId.set(key, []);
    byNativeId.get(key).push(post);
  }

  const resolve = (id) => {
    const candidates = byNativeId.get(String(id)) || [];
    if (candidates.length < 2 || !AMBIGUOUS_SLUG_PLATFORMS.has(platform)) return candidates;
    // The same post tracked in several campaigns shares one URL; distinct
    // URLs mean distinct publications with the same slug.
    const urls = new Set(candidates.map((p) => normalizedPostUrl(p.url)));
    return urls.size === 1 ? candidates : [];
  };

  const pageId = adapter.parsePostId(pageUrl || "");
  const syncs = [];
  const marked = [];
  for (const { nativeId, metrics, aggregate } of rows) {
    let targets = nativeId != null ? resolve(nativeId) : [];
    if (!targets.length && nativeId == null && pageId != null) targets = resolve(pageId);
    for (const post of targets) {
      if (aggregate) {
        if (!threadHeads.has(post.post_id)) marked.push(post.post_id);
      } else if (threadHeads.has(post.post_id)) {
        continue;
      }
      syncs.push({ post, metrics });
    }
  }
  return { syncs, threadHeads: marked };
}
