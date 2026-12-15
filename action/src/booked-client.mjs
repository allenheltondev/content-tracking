import { randomUUID } from 'node:crypto';

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// A thin client for Booked's content + review API, authenticated with an API
// key (sent raw in the Authorization header, matching the stack's authorizer).
// `fetchImpl` is injectable for tests.
export function createClient({ apiUrl, apiKey, fetchImpl = fetch }) {
  const base = String(apiUrl).replace(/\/$/, '');

  async function call(method, path, body) {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        authorization: apiKey,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        // POST endpoints are idempotency-aware; a fresh key per call is fine.
        ...(method === 'POST' ? { 'idempotency-key': randomUUID() } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const parsed = text ? safeJson(text) : null;
    if (!res.ok) {
      const err = new Error(parsed?.message ?? `${res.status} ${res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  return {
    // Resolve a slug to its content record, or null when no post has it.
    async findBySlug(slug) {
      try {
        return await call('GET', `/content/by-slug/${encodeURIComponent(slug)}`);
      } catch (err) {
        if (err.status === 404) return null;
        throw err;
      }
    },
    // Where this tenant's content lives, so publish mode can tell whether a
    // stored canonical path will resolve to a real URL.
    //
    // A 404 means the deployment predates this endpoint, which is the same
    // deployment that rejects a site-relative canonical_url outright — so it is
    // reported as `supported: false` rather than folded in with "configured
    // nothing". Sending a path to that API would 400 every post.
    async publishingSettings() {
      try {
        const settings = await call('GET', '/settings/publishing');
        return { supported: true, canonicalBaseUrl: settings?.canonical_base_url ?? null };
      } catch (err) {
        if (err.status === 404) return { supported: false, canonicalBaseUrl: null };
        throw err;
      }
    },
    // { match, existing }. `match` is the campaign draft this post should
    // fill, or null when none clearly fits. `existing` is a record that
    // already has the post's slug and the slug lookup missed. A 404 is a deployment from before campaigns started drafts, where
    // there is nothing to match.
    async matchDraft(post) {
      try {
        const res = await call('POST', '/content/match-draft', post);
        return { match: res?.match ?? null, existing: res?.existing ?? null };
      } catch (err) {
        if (err.status === 404) return { match: null, existing: null };
        throw err;
      }
    },
    // Takes the matched campaign draft for this post. The server refuses with
    // a 409 when the draft is no longer an untouched placeholder (another post
    // claimed it, or it was edited or unlinked); the caller looks again.
    claimDraft(id, fields) { return call('POST', `/content/${id}/claim-draft`, fields); },
    createContent(fields) { return call('POST', '/content', fields); },
    updateContent(id, fields) { return call('PATCH', `/content/${id}`, fields); },
    startReview(id, platform) { return call('POST', `/content/${id}/reviews`, platform ? { platform } : undefined); },
    getReview(id, reviewId) { return call('GET', `/content/${id}/reviews/${reviewId}`); },
    getSuggestions(id) { return call('GET', `/content/${id}/suggestions`); },
  };
}
