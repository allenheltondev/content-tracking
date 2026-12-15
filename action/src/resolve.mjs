// Finds the Booked record a post belongs to, so the caller updates it
// instead of creating a second one.
//
//   1. By slug: the record an earlier run created or claimed.
//   2. Otherwise a campaign's waiting draft. Booked starts an empty draft with
//      every new campaign, named after the campaign, so it never shares the
//      post's slug. Booked matches the post to the open drafts by what it is
//      about and answers only when one clearly fits.
//
// Returns { record, match }. `record` is null when the post is new to Booked.
// `match` is set only when a campaign draft was claimed on this run; the
// caller must write the post's slug onto it so step 1 finds it next time.
//
// A matching error is not swallowed: carrying on would create the duplicate
// this exists to prevent. The run is idempotent, so a re-run recovers.

const EXCERPT_MAX = 4000;

export async function resolveContent(client, post) {
  const existing = await client.findBySlug(post.slug);
  if (existing) return { record: existing, match: null };

  const match = await client.matchDraft({
    title: post.title,
    slug: post.slug,
    description: post.description,
    tags: post.tags?.length ? post.tags : undefined,
    excerpt: String(post.body ?? '').slice(0, EXCERPT_MAX),
  });
  if (!match) return { record: null, match: null };
  return { record: { content_id: match.content_id, campaign_id: match.campaign_id }, match };
}
