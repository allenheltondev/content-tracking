import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPost, buildComments, lensNotes, renderSummary, SUMMARY_MARKER } from '../src/review.mjs';

function fakeClient(overrides = {}) {
  const calls = [];
  const base = {
    findBySlug: async () => null,
    matchDraft: async () => null,
    claimDraft: async (id, f) => { calls.push(['claim', id, f]); return { content_id: id, campaign_id: f.campaign_id }; },
    createContent: async (f) => { calls.push(['create', f]); return { content_id: 'C1' }; },
    updateContent: async (id, f) => { calls.push(['update', id, f]); return { content_id: id }; },
    startReview: async (id, platform) => { calls.push(['startReview', id, platform]); return { id: 'R1', status: 'pending' }; },
    getReview: async (_id, rid) => ({ id: rid, status: 'succeeded' }),
    getSuggestions: async () => ({ suggestions: [{ id: 's1', review_id: 'R1' }], review: { id: 'R1', status: 'succeeded', summary: 'ok' } }),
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

test('reviewPost creates a new post when the slug is unknown, then polls to done', async () => {
  const { client, calls } = fakeClient();
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.equal(calls[0][0], 'create');
  assert.equal(res.contentId, 'C1');
  assert.equal(res.suggestions.length, 1);
  assert.equal(res.review.status, 'succeeded');
});

test('reviewPost updates an existing post found by slug', async () => {
  const { client, calls } = fakeClient({ findBySlug: async () => ({ content_id: 'C9' }) });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.equal(calls[0][0], 'update');
  assert.equal(calls[0][1], 'C9');
  assert.equal(res.contentId, 'C9');
});

test('reviewPost passes the platform through to startReview', async () => {
  const { client, calls } = fakeClient();
  await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5, platform: 'blog' });
  const start = calls.find((c) => c[0] === 'startReview');
  assert.deepEqual(start, ['startReview', 'C1', 'blog']);
});

test('reviewPost returns only this run’s suggestions (by review_id)', async () => {
  const { client } = fakeClient({
    getSuggestions: async () => ({
      suggestions: [
        { id: 's1', review_id: 'R1' }, // this run
        { id: 'stale', review_id: 'OLD' }, // a previous, still-pending review
      ],
      review: { id: 'R1', status: 'succeeded' },
    }),
  });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.deepEqual(res.suggestions.map((s) => s.id), ['s1']);
});

test('reviewPost stops polling after attempts and fails rather than posting a partial review', async () => {
  let polls = 0;
  let read = false;
  const { client } = fakeClient({
    getReview: async () => { polls += 1; return { id: 'R1', status: 'running' }; },
    getSuggestions: async () => { read = true; return { suggestions: [], review: null }; },
  });

  await assert.rejects(
    reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 3 }),
    /still running after/,
  );
  assert.equal(polls, 3);
  // The half-finished review is never read, so nothing partial can be posted.
  assert.equal(read, false);
});

test('buildComments splits inline (diffed lines) from summary (off-diff)', () => {
  const file = 'The quick brown fox.\nThe lazy dog sleeps.';
  const suggestions = [
    { id: 's1', type: 'grammar', reason: 'x', start_offset: 4, end_offset: 9, text_to_replace: 'quick', replace_with: 'swift' }, // line 1
    { id: 's2', type: 'llm', reason: 'y', start_offset: file.indexOf('lazy'), end_offset: file.indexOf('lazy') + 4, text_to_replace: 'lazy', replace_with: 'sleepy' }, // line 2
  ];
  const { inline, summary, inlineSummary } = buildComments({
    fileText: file, bodyOffset: 0, suggestions, commentable: new Set([1]), path: 'p/a.md',
  });
  assert.equal(inline.length, 1);
  assert.equal(inline[0].line, 1);
  assert.match(inline[0].body, /```suggestion\nThe swift brown fox.\n```/);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].id, 's2');
  // The inline suggestion is also available in summary form as a fallback.
  assert.equal(inlineSummary.length, 1);
  assert.equal(inlineSummary[0].id, 's1');
});

test('renderSummary carries the marker, verdict, and off-diff suggestions', () => {
  const md = renderSummary([
    {
      path: 'p/a.md',
      review: { summary: 'Looks solid.', lenses: { verdict: 'minor_revisions' } },
      summary: [{ type: 'llm', startLine: 5, endLine: 5, reason: 'buzzword', text_to_replace: 'leverage', replace_with: 'use' }],
    },
  ]);
  assert.ok(md.includes(SUMMARY_MARKER));
  assert.match(md, /minor revisions/);
  assert.match(md, /Looks solid\./);
  assert.match(md, /leverage.*→.*use/);
});

test('renderSummary lists posts that could not be reviewed', () => {
  const md = renderSummary([], [{ path: 'p/b.md', message: 'review R1 still running after 180s' }]);
  assert.match(md, /Not reviewed/);
  assert.match(md, /p\/b\.md.*still running after 180s/);
});

test('lensNotes reports what each lens raised and what the voice guard dropped', () => {
  const notes = lensNotes({
    lenses: { verdict: 'ready', counts: { readability: 4, llm: 6, brand: 1 }, failed: [], voiceGrounded: true, vetoed: 3 },
  }).join('\n');

  assert.match(notes, /readability 4, llm 6, brand 1/);
  assert.match(notes, /voice guard dropped 3 of those/);
  assert.doesNotMatch(notes, /did not run/);
});

test('lensNotes warns loudly when the review had no voice to check against', () => {
  const notes = lensNotes({
    lenses: { counts: { readability: 4, llm: 6 }, failed: ['fact'], voiceGrounded: false, vetoed: 0 },
  }).join('\n');

  assert.match(notes, /The on-voice lens did not run/);
  assert.match(notes, /nothing below was checked against how you write/);
  assert.match(notes, /These lenses failed and contributed nothing: fact/);
  assert.doesNotMatch(notes, /voice guard dropped/);
});

test('lensNotes reports a failed voice guard as unarbitrated, not as a silent lens', () => {
  // A lens that throws contributes nothing; a guard that throws lets everything
  // through. Lumping them into one sentence describes the worse case backwards.
  const notes = lensNotes({
    lenses: { counts: { readability: 4, brand: 2 }, failed: ['fact', 'voice-guard'], voiceGrounded: true, vetoed: 0 },
  }).join('\n');

  assert.match(notes, /The voice guard did not run/);
  assert.match(notes, /reached you unarbitrated/);
  // The real lens failure is still reported, and the guard is not in that list.
  assert.match(notes, /These lenses failed and contributed nothing: fact\./);
});

test('lensNotes stays quiet about voice grounding a review never reported', () => {
  // Reviews recorded before the field existed must not be called voice-blind.
  const notes = lensNotes({ lenses: { verdict: 'ready', counts: { readability: 1 } } }).join('\n');
  assert.doesNotMatch(notes, /did not run/);

  assert.deepEqual(lensNotes({}), []);
  assert.deepEqual(lensNotes(null), []);
});

test('renderSummary surfaces the lens notes alongside the verdict', () => {
  const md = renderSummary([
    {
      path: 'p/a.md',
      review: { summary: 'Looks solid.', lenses: { verdict: 'ready', counts: { readability: 2 }, voiceGrounded: false } },
      summary: [],
    },
  ]);

  assert.match(md, /Suggestions raised per lens: readability 2/);
  assert.match(md, /The on-voice lens did not run/);
});

const MATCH = { content_id: 'C7', campaign_id: 'K1', campaign_name: 'Acme launch', reason: 'It covers Acme Topics.' };

test('reviewPost claims a campaign draft when the slug is unknown, and gives it the post slug', async () => {
  const asked = [];
  const { client, calls } = fakeClient({ matchDraft: async (p) => { asked.push(p); return MATCH; } });
  const post = { slug: 'building-with-acme', title: 'Building with Acme', body: 'b'.repeat(5000), description: 'd', tags: ['acme'] };
  const res = await reviewPost(client, post, { sleep: async () => {}, attempts: 5 });

  assert.deepEqual(asked[0], { title: post.title, slug: post.slug, description: 'd', tags: ['acme'], excerpt: 'b'.repeat(4000) });
  // The claim is the conditional write that carries the slug; the plain
  // update after it never sets one.
  assert.deepEqual(calls[0], ['claim', 'C7', { campaign_id: 'K1', slug: post.slug, title: post.title, content_markdown: post.body }]);
  assert.deepEqual(calls[1], ['update', 'C7', { content_markdown: post.body, title: post.title }]);
  assert.equal(res.contentId, 'C7');
  assert.deepEqual(res.campaign, { claimed: true, name: 'Acme launch', reason: 'It covers Acme Topics.' });
});

const conflict = () => Object.assign(new Error('taken'), { status: 409 });

// Two PR workflows match the same empty placeholder. The server lets one
// claim through. The loser must look again and must not write onto C7.
test('a post that loses the claim looks again and creates its own record without touching the draft', async () => {
  const matches = [MATCH, null];
  const { client, calls } = fakeClient({
    matchDraft: async () => matches.shift(),
    claimDraft: async (id) => { calls.push(['claim', id]); throw conflict(); },
  });
  const res = await reviewPost(client, { slug: 'second-post', title: 'Second', body: 'b' }, { sleep: async () => {}, attempts: 5 });

  assert.deepEqual(calls.map((c) => c[0]).slice(0, 2), ['claim', 'create']);
  assert.equal(calls.some((c) => c[0] === 'update'), false);
  assert.equal(res.contentId, 'C1');
  assert.equal(res.campaign, null);
});

// The slug index lags behind a claim made by a parallel run of the same post.
// The slug lookup misses, but Booked's candidate check reads the table and
// reports the claimed record. The post must update it, not create a second.
test('a lagged slug lookup followed by an up-to-date candidate lookup updates the claimed record', async () => {
  const { client, calls } = fakeClient({
    findBySlug: async () => null,
    matchDraft: async () => ({ match: null, existing: { content_id: 'C7', campaign_id: 'K1' } }),
  });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });

  assert.deepEqual(calls[0], ['update', 'C7', { content_markdown: 'b', title: 'X' }]);
  assert.equal(calls.some((c) => c[0] === 'create' || c[0] === 'claim'), false);
  assert.equal(res.contentId, 'C7');
  assert.deepEqual(res.campaign, { claimed: false });
});

// Both lookups lag: the slug misses and the draft still looks open. The
// server answers the second claim with the record the first claim made.
test('a second claim by the same post gets the record it already holds', async () => {
  const { client, calls } = fakeClient({
    findBySlug: async () => null,
    matchDraft: async () => MATCH,
    claimDraft: async (id) => ({ content_id: id, campaign_id: 'K1', slug: 'x' }),
  });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.equal(res.contentId, 'C7');
  assert.equal(calls.some((c) => c[0] === 'create'), false);
});

const slugTaken = () => Object.assign(new Error('Slug "x" is already used by another piece of content'), { status: 409 });

// Two runs of the same new post. Both miss by slug, both try to create, and
// Booked lets one through. The other must update that record.
test('a create refused because a parallel run took the slug updates that record', async () => {
  const found = [null, { content_id: 'C5' }];
  const { client, calls } = fakeClient({
    findBySlug: async () => found.shift(),
    createContent: async () => { throw slugTaken(); },
  });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.deepEqual(calls[0], ['update', 'C5', { content_markdown: 'b', title: 'X' }]);
  assert.equal(res.contentId, 'C5');
});

test('a create refused for a slug that then cannot be found fails the post', async () => {
  const { client } = fakeClient({ createContent: async () => { throw slugTaken(); } });
  await assert.rejects(reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {} }), /already used/);
});

test('a post that loses the claim can take another draft that is still open', async () => {
  const OTHER = { content_id: 'C8', campaign_id: 'K2', campaign_name: 'Acme follow-up', reason: 'r' };
  const matches = [MATCH, OTHER];
  const { client, calls } = fakeClient({
    matchDraft: async () => matches.shift(),
    claimDraft: async (id, f) => {
      if (id === 'C7') throw conflict();
      calls.push(['claim', id, f]);
      return { content_id: id, campaign_id: f.campaign_id };
    },
  });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.equal(res.contentId, 'C8');
  assert.equal(res.campaign.name, 'Acme follow-up');
});

test('reviewPost gives up after repeated lost claims and writes nothing', async () => {
  const { client, calls } = fakeClient({ matchDraft: async () => MATCH, claimDraft: async () => { throw conflict(); } });
  await assert.rejects(reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {} }), /could not settle on a Booked record/);
  assert.equal(calls.length, 0);
});

test('a claim that fails for another reason is not retried', async () => {
  let claims = 0;
  const { client, calls } = fakeClient({
    matchDraft: async () => MATCH,
    claimDraft: async () => { claims += 1; throw Object.assign(new Error('boom'), { status: 500 }); },
  });
  await assert.rejects(reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {} }), /boom/);
  assert.equal(claims, 1);
  assert.equal(calls.length, 0);
});

test('reviewPost does not ask for a match once the slug resolves, and leaves the slug alone', async () => {
  let asked = 0;
  const { client, calls } = fakeClient({
    findBySlug: async () => ({ content_id: 'C7', campaign_id: 'K1' }),
    matchDraft: async () => { asked += 1; return MATCH; },
  });
  const res = await reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {}, attempts: 5 });
  assert.equal(asked, 0);
  assert.deepEqual(calls[0][2], { content_markdown: 'b', title: 'X' });
  assert.deepEqual(res.campaign, { claimed: false });
});

test('reviewPost fails rather than create a duplicate when matching errors', async () => {
  const { client, calls } = fakeClient({ matchDraft: async () => { throw new Error('Bedrock call failed'); } });
  await assert.rejects(reviewPost(client, { slug: 'x', title: 'X', body: 'b' }, { sleep: async () => {} }), /Bedrock call failed/);
  assert.equal(calls.length, 0);
});

test('renderSummary says which campaign a post was filed under', () => {
  const md = renderSummary([{ path: 'p/a.md', review: {}, summary: [], campaign: { claimed: true, name: 'Acme launch', reason: 'It covers Acme Topics.' } }]);
  assert.match(md, /Filed under the campaign \*\*Acme launch\*\*, replacing its empty draft\. It covers Acme Topics\. If that is wrong, unlink it in Booked\./);
  const later = renderSummary([{ path: 'p/a.md', review: {}, summary: [], campaign: { claimed: false } }]);
  assert.match(later, /linked to a campaign in Booked/);
});
