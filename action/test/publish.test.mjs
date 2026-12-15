import test from 'node:test';
import assert from 'node:assert/strict';
import { contentPayload, permalinkPath, canonicalFor, publishPost } from '../src/publish.mjs';
import { postFields } from '../src/frontmatter.mjs';

const POST = {
  slug: 'my-post',
  title: 'My Post',
  body: 'The body.',
  description: 'A post about things.',
  tags: ['serverless'],
  categories: ['engineering'],
  publishDate: '2026-07-18',
  path: 'content/blog/my-post.md',
};

function fakeClient(overrides = {}) {
  const calls = [];
  const base = {
    findBySlug: async () => null,
    matchDraft: async () => null,
    claimDraft: async (id, f) => { calls.push(['claim', id, f]); return { content_id: id, campaign_id: f.campaign_id }; },
    createContent: async (f) => { calls.push(['create', f]); return { content_id: 'C1' }; },
    updateContent: async (id, f) => { calls.push(['update', id, f]); return { content_id: id }; },
  };
  const client = { ...base, ...overrides };
  // Tests hand matchDraft a bare match (or null); the client's real shape is
  // { match, existing }.
  const rawMatch = client.matchDraft;
  client.matchDraft = async (p) => {
    const r = await rawMatch(p);
    return r && ('existing' in r || 'match' in r) ? r : { match: r ?? null, existing: null };
  };
  return { client, calls };
}

test('contentPayload publishes with the full metadata set', () => {
  const payload = contentPayload(POST, { canonicalUrl: 'https://example.com/blog/my-post/' });
  assert.deepEqual(payload, {
    title: 'My Post',
    slug: 'my-post',
    type: 'blog',
    source: 'owned',
    status: 'published',
    content_markdown: 'The body.',
    description: 'A post about things.',
    tags: ['serverless'],
    categories: ['engineering'],
    publish_date: '2026-07-18',
    canonical_url: 'https://example.com/blog/my-post/',
  });
});

test('contentPayload omits absent metadata on create but clears it on update', () => {
  const bare = { slug: 'x', title: 'X', body: 'b', tags: [], categories: [] };

  const created = contentPayload(bare);
  assert.equal('description' in created, false);
  assert.equal('publish_date' in created, false);

  // The merged file is the source of truth: metadata deleted from front matter
  // is cleared in Booked rather than left behind.
  const updated = contentPayload(bare, { forUpdate: true });
  assert.equal(updated.description, null);
  assert.equal(updated.tags, null);
  assert.equal(updated.categories, null);
  assert.equal(updated.publish_date, null);
});

test('contentPayload never clears canonical_url or touches campaign_id', () => {
  const updated = contentPayload({ ...POST, canonicalUrl: undefined }, { forUpdate: true });
  assert.equal('canonical_url' in updated, false);
  assert.equal('campaign_id' in updated, false);
});

test('permalinkPath maps a post to its section path plus slug', () => {
  assert.equal(permalinkPath(POST, 'content/'), 'blog/my-post');
  // A page bundle: the directory is the page, so the slug replaces it.
  assert.equal(
    permalinkPath({ slug: 'my-post', path: 'content/blog/my-post/index.md' }, 'content/'),
    'blog/my-post',
  );
  // A front-matter slug that differs from the filename wins.
  assert.equal(
    permalinkPath({ slug: 'renamed', path: 'content/blog/original-name.md' }, 'content/'),
    'blog/renamed',
  );
});

test('canonicalFor stores a path by default, so the base URL stays in Settings', () => {
  assert.equal(canonicalFor(POST, { postsDir: 'content/' }), '/blog/my-post/');
  // A front-matter `url` is a permalink override.
  assert.equal(canonicalFor({ ...POST, urlPath: '/2026/my-post/' }, { postsDir: 'content/' }), '/2026/my-post/');
});

test('canonicalFor keeps a path-style front-matter slug as the post path', () => {
  // Booked stores the flattened slug (design-to-delight-a1eec234), but the post
  // is served at the path the front matter declares.
  const post = postFields(
    '---\ntitle: A\nslug: /allen.helton/design-to-delight-a1eec234\n---\nbody',
    'content/blog/2019-05-24_Design-to-Delight.md',
  );
  assert.equal(post.slug, 'design-to-delight-a1eec234');
  assert.equal(canonicalFor(post, { postsDir: 'content/' }), '/allen.helton/design-to-delight-a1eec234/');
});

test('canonicalFor records nothing when the API cannot take a path', () => {
  // A deployment predating relative canonicals rejects "/blog/my-post/", so
  // sending one would 400 the publish.
  assert.equal(canonicalFor(POST, { postsDir: 'content/', paths: false }), undefined);
  // site-url still gives it something absolute to store.
  assert.equal(
    canonicalFor(POST, { postsDir: 'content/', paths: false, siteUrl: 'https://example.com' }),
    'https://example.com/blog/my-post/',
  );
  // As does an absolute canonical in front matter.
  assert.equal(
    canonicalFor({ ...POST, canonicalUrl: 'https://elsewhere.dev/p/' }, { paths: false }),
    'https://elsewhere.dev/p/',
  );
});

test('canonicalFor goes absolute for an explicit front-matter URL or site-url', () => {
  // The piece's canonical lives elsewhere: taken as written, site-url or not.
  assert.equal(
    canonicalFor({ ...POST, canonicalUrl: 'https://elsewhere.dev/canonical/' }, { siteUrl: 'https://example.com' }),
    'https://elsewhere.dev/canonical/',
  );
  assert.equal(
    canonicalFor(POST, { siteUrl: 'https://example.com/', postsDir: 'content/' }),
    'https://example.com/blog/my-post/',
  );
});

test('publishPost updates the record a review PR already created', async () => {
  const { client, calls } = fakeClient({ findBySlug: async () => ({ content_id: 'C9' }) });
  const res = await publishPost(client, POST, { siteUrl: 'https://example.com', postsDir: 'content/' });

  assert.equal(res.created, false);
  assert.equal(res.contentId, 'C9');
  assert.deepEqual(calls[0].slice(0, 2), ['update', 'C9']);
  assert.equal(calls[0][2].status, 'published');
  assert.equal(calls[0][2].publish_date, '2026-07-18');
  assert.equal(calls[0][2].canonical_url, 'https://example.com/blog/my-post/');
});

test('publishPost creates a post that never went through a review PR', async () => {
  const { client, calls } = fakeClient();
  const res = await publishPost(client, POST, { postsDir: 'content/' });

  assert.equal(res.created, true);
  assert.equal(res.contentId, 'C1');
  assert.equal(calls[0][0], 'create');
  assert.equal(calls[0][1].status, 'published');
  assert.equal(calls[0][1].type, 'blog');
  // No site-url: the canonical goes in as a path for Booked to resolve.
  assert.equal(calls[0][1].canonical_url, '/blog/my-post/');
});

test('a real Hugo post publishes with its date as the voice anchor', async () => {
  const file = [
    '---',
    'title: Shipping Fast',
    'date: 2026-07-18T09:00:00-05:00',
    'description: How we ship.',
    'tags:',
    '  - serverless',
    '  - aws',
    '---',
    '',
    'The body.',
  ].join('\n');

  const { client, calls } = fakeClient();
  await publishPost(client, postFields(file, 'content/blog/shipping-fast.md'), {
    siteUrl: 'https://example.com',
    postsDir: 'content/',
  });

  const payload = calls[0][1];
  assert.equal(payload.slug, 'shipping-fast');
  assert.equal(payload.title, 'Shipping Fast');
  assert.equal(payload.publish_date, '2026-07-18');
  assert.deepEqual(payload.tags, ['serverless', 'aws']);
  assert.equal(payload.description, 'How we ship.');
  assert.equal(payload.canonical_url, 'https://example.com/blog/shipping-fast/');
  // The body is everything after the front-matter block, blank line included —
  // the same string the review's suggestion offsets index into.
  assert.equal(payload.content_markdown, '\nThe body.');
});

test('publishPost fills a campaign draft for a post that skipped review, keeping it sponsored', async () => {
  const { client, calls } = fakeClient({
    matchDraft: async () => ({ content_id: 'C7', campaign_id: 'K1', campaign_name: 'Acme launch', reason: 'r' }),
  });
  const res = await publishPost(client, POST, { postsDir: 'content/' });

  assert.equal(res.created, false);
  assert.equal(res.contentId, 'C7');
  assert.equal(res.campaignName, 'Acme launch');
  assert.deepEqual(calls[0].slice(0, 2), ['claim', 'C7']);
  assert.deepEqual(Object.keys(calls[0][2]).sort(), ['campaign_id', 'content_markdown', 'slug', 'title']);
  assert.equal(calls[0][2].slug, 'my-post');
  assert.deepEqual(calls[1].slice(0, 2), ['update', 'C7']);
  assert.equal('source' in calls[1][2], false);
});

test('publishPost updates a record the slug lookup missed but the candidate check found', async () => {
  const { client, calls } = fakeClient({
    matchDraft: async () => ({ match: null, existing: { content_id: 'C7', campaign_id: 'K1' } }),
  });
  const res = await publishPost(client, POST, { postsDir: 'content/' });
  assert.equal(res.created, false);
  assert.deepEqual(calls.map((c) => c[0]), ['update']);
  assert.equal(calls[0][1], 'C7');
});

test('publishPost updates the record a parallel run created when its own create is refused', async () => {
  const found = [null, { content_id: 'C5' }];
  const { client, calls } = fakeClient({
    findBySlug: async () => found.shift(),
    createContent: async () => { throw Object.assign(new Error('slug taken'), { status: 409 }); },
  });
  const res = await publishPost(client, POST, { postsDir: 'content/' });
  assert.equal(res.created, false);
  assert.equal(res.contentId, 'C5');
  assert.deepEqual(calls.map((c) => c[0]), ['update']);
  assert.equal('source' in calls[0][2], false);
});

test('publishPost creates its own record when another post took the matched draft first', async () => {
  const matches = [{ content_id: 'C7', campaign_id: 'K1', campaign_name: 'Acme launch', reason: 'r' }, null];
  const { client, calls } = fakeClient({
    matchDraft: async () => matches.shift(),
    claimDraft: async () => { throw Object.assign(new Error('taken'), { status: 409 }); },
  });
  const res = await publishPost(client, POST, { postsDir: 'content/' });

  assert.equal(res.created, true);
  assert.deepEqual(calls.map((c) => c[0]), ['create']);
});

test('an update never sends source, so a sponsored record stays sponsored', () => {
  assert.equal('source' in contentPayload(POST, { forUpdate: true }), false);
  assert.equal(contentPayload(POST).source, 'owned');
});
