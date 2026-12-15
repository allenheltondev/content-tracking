import { createOrUpdateBySlug, resolveContent } from './resolve.mjs';
import { buildSuggestion, isInlineable, suggestionCommentBody } from './offsets.mjs';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Upserts a post (by slug, or onto the campaign draft waiting for it), runs a
// review, and polls it to completion. Returns the contentId, the terminal
// review, its suggestions, and `campaign` when the record belongs to one.
// Polling is attempts-bounded (and `sleep` is injectable) so a stuck review
// can't hang the job and tests run instantly.
export async function reviewPost(client, post, opts = {}) {
  const { attempts = 60, pollMs = 3000, sleep = defaultSleep, platform } = opts;

  const resolved = await resolveContent(client, post);
  const { match } = resolved;
  let { record } = resolved;
  const update = { content_markdown: post.body, title: post.title };
  let content;
  if (record) {
    content = await client.updateContent(record.content_id, update);
  } else {
    const made = await createOrUpdateBySlug(client, post, {
      create: {
        slug: post.slug,
        title: post.title,
        type: 'blog',
        source: 'owned',
        status: 'draft',
        content_markdown: post.body,
      },
      update,
    });
    content = made.content;
    record = made.record ?? null;
  }
  const campaign = campaignNote(record, match);

  const contentId = content.content_id;
  const started = await client.startReview(contentId, platform);

  let review = started;
  for (let i = 0; i < attempts && (review.status === 'pending' || review.status === 'running'); i++) {
    await sleep(pollMs);
    review = await client.getReview(contentId, started.id);
  }

  // Still running when the budget ran out. The suggestions endpoint would
  // happily return a partial (or empty) set, and posting that as if it were the
  // finished review is worse than saying nothing — the reader can't tell an
  // all-clear from a review that never landed. Fail this post instead; the run
  // is idempotent, so a re-run picks up the completed review.
  if (review.status === 'pending' || review.status === 'running') {
    const waited = Math.round((attempts * pollMs) / 1000);
    throw new Error(`review ${started.id} still ${review.status} after ${waited}s; not posting a partial result`);
  }

  // The suggestions endpoint returns ALL of the content's pending suggestions,
  // so filter to just this run's (by review_id) — otherwise a rerun, or a post
  // that already had unresolved suggestions, would repost stale/duplicate
  // comments alongside the new review's output.
  const result = await client.getSuggestions(contentId);
  const suggestions = (result?.suggestions ?? []).filter((s) => s.review_id === started.id);
  return { contentId, review: result?.review ?? review, suggestions, campaign };
}

// Turns the review's suggestions into GitHub review comments. Each becomes a
// one-click suggested change when its span sits entirely on diffed lines
// (`commentable`); the rest are returned as `summary` items for a single
// comment, since GitHub can't attach inline comments off the diff.
export function buildComments({ fileText, bodyOffset, suggestions, commentable, path }) {
  const inline = [];
  const summary = [];
  // Summary-form of the suggestions that went inline — a fallback the caller
  // folds into the summary comment if posting the inline review fails, so those
  // suggestions are never silently dropped.
  const inlineSummary = [];

  for (const s of suggestions) {
    const { startLine, endLine, replacement } = buildSuggestion({
      fileText,
      bodyOffset,
      startOffset: s.start_offset,
      endOffset: s.end_offset,
      replaceWith: s.replace_with,
    });
    const summaryItem = { ...s, startLine, endLine };

    if (isInlineable(startLine, endLine, commentable)) {
      inline.push({
        path,
        // Single-line comments omit start_line; multi-line set both.
        ...(startLine === endLine ? {} : { start_line: startLine, start_side: 'RIGHT' }),
        line: endLine,
        side: 'RIGHT',
        body: suggestionCommentBody(replacement, s.reason, s.type),
      });
      inlineSummary.push(summaryItem);
    } else {
      summary.push(summaryItem);
    }
  }

  return { inline, summary, inlineSummary };
}

// Renders what the review engine actually did, as lines for the summary comment.
// Without this the comment shows a verdict and a list of edits, which reads the
// same whether every lens ran or the on-voice one silently sat the round out.
// The engine skips that lens when the tenant has no learned voice for the
// platform, and that is exactly the case where the remaining lenses give the
// most voice-flattening advice, so a reader needs to be told.
export function lensNotes(review) {
  const lenses = review?.lenses;
  if (!lenses) return [];

  const lines = [];
  const raised = Object.entries(lenses.counts ?? {}).map(([name, count]) => `${name} ${count}`);
  if (raised.length > 0) {
    const vetoed = typeof lenses.vetoed === 'number' && lenses.vetoed > 0
      ? ` The voice guard dropped ${lenses.vetoed} of those for flattening your voice.`
      : '';
    lines.push('', `Suggestions raised per lens: ${raised.join(', ')}.${vetoed}`);
  }

  // The voice guard sits in the same `failed` list but fails the other way
  // round: a lens that throws contributes nothing, while a guard that throws
  // lets everything through unchecked. Reporting them under one sentence would
  // describe the more dangerous case backwards.
  const failed = Array.isArray(lenses.failed) ? lenses.failed : [];
  const failedLenses = failed.filter((name) => name !== 'voice-guard');
  if (failedLenses.length > 0) {
    lines.push('', `These lenses failed and contributed nothing: ${failedLenses.join(', ')}.`);
  }
  if (failed.includes('voice-guard')) {
    lines.push(
      '',
      '> **The voice guard did not run.** Every suggestion below reached you unarbitrated — nothing checked whether these edits flatten your voice.',
    );
  }

  // Only for an explicit false. An older review predates the field and should
  // not be reported as voice-blind on a guess.
  if (lenses.voiceGrounded === false) {
    lines.push(
      '',
      '> **The on-voice lens did not run.** There is no learned writing voice for this platform yet, so nothing below was checked against how you write.',
    );
  }

  return lines;
}

// What to tell the author about the campaign a record belongs to. `name` and
// `reason` are known only on the run that claims a campaign draft; after that
// the record is found by slug and carries just the link.
export function campaignNote(record, match) {
  if (match) return { claimed: true, name: match.campaign_name, reason: match.reason };
  return record?.campaign_id ? { claimed: false } : null;
}

function campaignLine(campaign) {
  if (!campaign) return null;
  if (!campaign.claimed) return 'This post is linked to a campaign in Booked.';
  const why = campaign.reason ? ` ${campaign.reason}` : '';
  return `Filed under the campaign **${campaign.name}**, replacing its empty draft.${why} If that is wrong, unlink it in Booked.`;
}

// Hidden marker so re-runs find and update the prior summary comment instead of
// stacking new ones.
export const SUMMARY_MARKER = '<!-- booked-content-review -->';

// Renders the summary comment: the review verdict + summary, then any
// suggestions that couldn't be posted inline (edits to unchanged lines),
// grouped by file, so nothing is silently dropped. `failures` lists posts the
// run couldn't review (a timed-out or erroring review) — they belong in the
// comment too, since re-runs overwrite it and a post missing from an updated
// summary otherwise reads as "reviewed, nothing to say".
export function renderSummary(perFile, failures = []) {
  const lines = [SUMMARY_MARKER, '## Content review'];

  for (const { path, review, summary, campaign } of perFile) {
    const verdict = review?.lenses?.verdict ? ` — **${String(review.lenses.verdict).replace(/_/g, ' ')}**` : '';
    lines.push('', `### \`${path}\`${verdict}`);
    const linked = campaignLine(campaign);
    if (linked) lines.push('', linked);
    if (review?.summary) lines.push('', review.summary);
    lines.push(...lensNotes(review));
    if (summary.length > 0) {
      lines.push('', 'Suggestions not on changed lines (apply in the app or edit by hand):');
      for (const s of summary) {
        const where = s.startLine === s.endLine ? `L${s.startLine}` : `L${s.startLine}–${s.endLine}`;
        lines.push(`- **${s.type}** (${where}): ${s.reason} — \`${s.text_to_replace}\` → \`${s.replace_with || '(delete)'}\``);
      }
    }
  }

  if (failures.length > 0) {
    lines.push('', '### Not reviewed');
    for (const f of failures) {
      lines.push(`- \`${f.path}\` — ${f.message}`);
    }
  }

  lines.push('', '_Full review + accept/reject in Booked._');
  return lines.join('\n');
}
