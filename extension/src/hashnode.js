// Active Hashnode sync. Hashnode has no per-post stats page to open in a
// background tab, so the worker asks Hashnode's GraphQL API for the tracked
// post directly. The extension holds host permission for *.hashnode.com, so
// the request is not subject to CORS. Hashnode answers read queries only for
// publications on a Pro plan; any other publication gets a FORBIDDEN error,
// and the post then syncs only through passive capture while the author has
// the Hashnode dashboard open.

import { adapters, HASHNODE_GQL_URL, HASHNODE_STATS_QUERY, hashnodeStatsTargets } from "./adapters.js";

export class HashnodeApiError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "HashnodeApiError";
    this.code = code ?? null;
  }
}

async function queryPost(fetchImpl, host, slug) {
  let res;
  try {
    res = await fetchImpl(HASHNODE_GQL_URL, {
      method: "POST",
      // Sends the user's Hashnode session cookies if Hashnode accepts them for
      // API reads. The query is read-only.
      credentials: "include",
      // A moved endpoint answers with a redirect to an HTML page. Following it
      // turns the POST into a GET and surfaces as an unparseable 200, so fail
      // on the redirect itself.
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: HASHNODE_STATS_QUERY, variables: { host, slug } }),
    });
  } catch (err) {
    throw new HashnodeApiError(
      `Hashnode API: request to ${HASHNODE_GQL_URL} failed (redirected or unreachable): ${err?.message || err}`,
    );
  }
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* handled below */
  }
  if (parsed?.errors?.length) {
    const first = parsed.errors[0];
    // An unknown host comes back as a NOT_FOUND error on `publication`. Treat
    // it like a null publication so the caller can try the next host form.
    if (first?.extensions?.code === "NOT_FOUND" && parsed?.data?.publication === null) {
      return parsed;
    }
    throw new HashnodeApiError(
      `Hashnode API: ${first?.message || "request failed"}`,
      first?.extensions?.code,
    );
  }
  if (!res.ok || !parsed) {
    throw new HashnodeApiError(`Hashnode API: HTTP ${res.status}`);
  }
  return parsed;
}

// Returns the metrics for the tracked post at `postUrl`, or null when
// Hashnode has no publication or post for that URL. Throws HashnodeApiError
// on an API error (FORBIDDEN for a publication without a Pro plan).
export async function fetchHashnodePostMetrics(postUrl, { fetchImpl = fetch } = {}) {
  const targets = hashnodeStatsTargets(postUrl);
  for (const { host, slug } of targets) {
    const parsed = await queryPost(fetchImpl, host, slug);
    if (!parsed?.data?.publication) continue; // host not a Hashnode publication; try the next form
    const row = adapters.hashnode.extract(parsed).find((r) => r.nativeId === slug);
    return row ? row.metrics : null;
  }
  return null;
}

// ---- dashboard fallback ---------------------------------------------------
//
// A publication without Pro gets FORBIDDEN from the GraphQL API, but the
// author's own dashboard analytics page still lists per-post counts from
// hashnode.com/api/publications/{id}/analytics?type=posts. The worker learns
// the {id} from that request the first time the author opens the dashboard,
// keyed by the publication host, and opens the dashboard in a background tab
// for later syncs.

const DASHBOARD_ANALYTICS_RE = /hashnode\.com\/api\/publications\/([0-9a-f]{24})\/analytics/i;

// Reads { host, dashboardId } from a captured dashboard analytics response,
// or null when the capture is anything else.
export function parseHashnodeDashboardCapture(url, body) {
  const m = DASHBOARD_ANALYTICS_RE.exec(url || "");
  if (!m) return null;
  let host = null;
  try {
    host = body?.publicationUrl ? new URL(body.publicationUrl).hostname.toLowerCase() : null;
  } catch {
    host = null;
  }
  return { host, dashboardId: m[1].toLowerCase() };
}

// The dashboard analytics page to open for a tracked post, given the learned
// host -> dashboard id map. Matches the post's host first; a post on a
// custom domain falls back to the only known dashboard when there is just
// one. Returns null when no dashboard is known for the post.
export function hashnodeDashboardUrlFor(postUrl, dashboards) {
  const entries = Object.entries(dashboards || {});
  if (!entries.length) return null;
  let host = null;
  try {
    host = new URL(postUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  let id = dashboards[host];
  if (!id) {
    const ids = new Set(entries.map(([, v]) => v));
    if (ids.size === 1) id = [...ids][0];
  }
  return id ? `https://hashnode.com/dashboards/${id}/analytics` : null;
}
