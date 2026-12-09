// Active Hashnode sync. Hashnode has no per-post stats page to open in a
// background tab, so the worker asks Hashnode's GraphQL API for the tracked
// post directly. The extension holds host permission for *.hashnode.com, so
// the request is not subject to CORS. Hashnode answers read queries only for
// publications on a Pro plan; any other publication gets a FORBIDDEN error,
// and the post then syncs only through passive capture while the author has
// the Hashnode dashboard open.

import { adapters, HASHNODE_GQL_URL, HASHNODE_STATS_QUERY, hashnodeStatsTargets } from "./adapters.js";
import { postInPublication, publicationBase } from "./capture-match.js";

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
// the {id} from that request when the author opens the dashboard, keyed by
// the publication base the response reports (publicationUrl), and opens the
// dashboard in a background tab for later syncs. A post is only ever matched
// to the publication whose base it sits under; no alias is guessed, so a
// custom domain counts once Hashnode reports it as the publicationUrl.

const DASHBOARD_ANALYTICS_RE = /hashnode\.com\/api\/publications\/([0-9a-f]{24})\/analytics/i;

// Reads { base, dashboardId } from a captured dashboard analytics response,
// or null when the capture is anything else. `base` is null when the body
// names no publication URL.
export function parseHashnodeDashboardCapture(url, body) {
  const m = DASHBOARD_ANALYTICS_RE.exec(url || "");
  if (!m) return null;
  const base = typeof body?.publicationUrl === "string" ? publicationBase(body.publicationUrl) : null;
  return { base, dashboardId: m[1].toLowerCase() };
}

// The publication base a dashboard capture belongs to. Uses the base the
// response names; failing that, the single base already learned for the same
// dashboard id. Null when neither identifies one publication, and then the
// capture must not be matched at all.
export function resolveHashnodeDashboardBase(found, dashboards) {
  if (!found) return null;
  if (found.base) return found.base;
  const bases = Object.entries(dashboards || {})
    .filter(([, id]) => id === found.dashboardId)
    .map(([base]) => base);
  return bases.length === 1 ? bases[0] : null;
}

// The dashboard analytics page to open for a tracked post, given the learned
// publication base -> dashboard id map. The longest base the post sits under
// wins. Returns null when no learned publication contains the post.
export function hashnodeDashboardUrlFor(postUrl, dashboards) {
  let best = null;
  for (const [base, id] of Object.entries(dashboards || {})) {
    if (postInPublication(postUrl, base) && (!best || base.length > best.base.length)) {
      best = { base, id };
    }
  }
  return best ? `https://hashnode.com/dashboards/${best.id}/analytics` : null;
}
