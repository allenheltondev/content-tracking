// Finds the Booked record a post belongs to, so the caller updates it
// instead of creating a second one.
//
//   1. By slug: the record an earlier run created or claimed.
//   2. Otherwise a campaign's waiting draft. Booked starts an empty draft with
//      every new campaign under a reserved slug, so it never shares the post's
//      slug. Booked matches the post to the open drafts by what it is about
//      and answers only when one clearly fits. The post then claims the draft:
//      one conditional write on the server that gives it the post's slug,
//      title and body, so step 1 finds it from then on.
//
// Returns { record, match }. `record` is null when the post is new to Booked.
// `match` is set only when a campaign draft was claimed on this run.
//
// A claim can lose: another post took the draft first, or someone edited or
// unlinked it after the match. The server answers 409 (or 404 when the draft
// is gone) and nothing is written. The post is then looked up again from the
// top, never written over the draft, and matches among the drafts that are
// still open.
//
// A parallel run of the same post is not a loss. The slug lookup can lag
// behind a claim, so it is never the only guard: the server answers a second
// claim with the same slug with the record the first one made, and the match
// call reports a draft that already has the slug as `existing`.
//
// A matching error is not swallowed: carrying on would create the duplicate
// this exists to prevent. The run is idempotent, so a re-run recovers.

// Creates the record for a post that is new to Booked. Booked keeps slugs
// unique, so when a parallel run of the same post created it first the create
// is refused with a 409. The record is then found by slug and updated: the
// post still ends up with exactly one record.
export async function createOrUpdateBySlug(client, post, { create, update }) {
  try {
    return { content: await client.createContent(create), created: true };
  } catch (err) {
    if (err?.status !== 409) throw err;
    const existing = await client.findBySlug(post.slug);
    if (!existing) throw err;
    return { content: await client.updateContent(existing.content_id, update), created: false, record: existing };
  }
}

const EXCERPT_MAX = 4000;
const MAX_ATTEMPTS = 3;

const lostClaim = (err) => err?.status === 409 || err?.status === 404;

export async function resolveContent(client, post) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const existing = await client.findBySlug(post.slug);
    if (existing) return { record: existing, match: null };

    const { match, existing: claimed } = await client.matchDraft({
      title: post.title,
      slug: post.slug,
      description: post.description,
      tags: post.tags?.length ? post.tags : undefined,
      excerpt: String(post.body ?? '').slice(0, EXCERPT_MAX),
    });
    // The slug lookup reads an eventually consistent index. Booked checks the
    // campaign drafts against the table and reports one that already has this
    // slug, so a record claimed a moment ago is updated, never duplicated.
    if (claimed) return { record: claimed, match: null };
    if (!match) return { record: null, match: null };

    try {
      const record = await client.claimDraft(match.content_id, {
        campaign_id: match.campaign_id,
        slug: post.slug,
        title: post.title,
        content_markdown: post.body,
      });
      return { record, match };
    } catch (err) {
      if (!lostClaim(err)) throw err;
    }
  }
  throw new Error(`could not settle on a Booked record for "${post.slug}": each campaign draft it matched was taken first`);
}
