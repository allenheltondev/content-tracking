import { describe, expect, it } from 'vitest';
import type { Content, ContentNarration } from '../api/types';
import type { Review } from '../api/draftReview';
import { contentProgress } from './contentProgress';

function piece(over: Partial<Content>): Content {
  return {
    content_id: 'C1',
    type: 'blog',
    title: 'Post',
    slug: 'post',
    status: 'draft',
    content_markdown: 'Body',
    campaign_id: null,
    publish_date: null,
    narration: null,
    ...over,
  } as Content;
}

const narration = (over: Partial<ContentNarration>): ContentNarration => ({
  status: 'published',
  track_id: 't1',
  audio_url: 'https://cdn.example/a.mp3',
  published_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
  ...over,
});

function review(over: Partial<Review> = {}): Review {
  return { revision: 1, drafts: [{ id: 'C1', title: 'Post', text: 'Body', version: 'v', primary: true, approvals: [] }], threads: [], ...over };
}

const thread = (creator: boolean, status = 'open') => ({
  id: 't', draftId: 'C1', version: 'v', quote: 'q', kind: 'comment' as const, status,
  messages: [{ author: 'A', creator, text: 'x', at: '2026-12-01T10:00:00.000Z' }],
});

const keys = (p: ReturnType<typeof contentProgress>) => p.steps.map((s) => s.key);
const done = (p: ReturnType<typeof contentProgress>) => p.steps.filter((s) => s.done).map((s) => s.key);

describe('contentProgress steps', () => {
  it('gives a blog post of your own four steps', () => {
    expect(keys(contentProgress({ content: piece({}) }))).toEqual(['write', 'publish', 'narrate', 'crosspost']);
  });

  it('adds sponsor review and promotion for a campaign piece', () => {
    expect(keys(contentProgress({ content: piece({ campaign_id: 'K1' }) })))
      .toEqual(['write', 'review', 'publish', 'narrate', 'crosspost', 'promote']);
  });

  it('leaves narration and cross-posting off a piece that is not a blog post', () => {
    expect(keys(contentProgress({ content: piece({ type: 'video' }) }))).toEqual(['write', 'publish']);
  });

  it('marks what the piece already holds', () => {
    const p = contentProgress({
      content: piece({ status: 'published', campaign_id: 'K1', narration: narration({}) }),
      review: review({ drafts: [{ ...review().drafts[0], approvals: [{ author: 'Sam', at: 'x' }] }] }),
      crossposts: 2,
      promoPosts: 0,
    });
    expect(done(p)).toEqual(['write', 'review', 'publish', 'narrate', 'crosspost']);
    expect(p.steps.find((s) => s.key === 'review')?.note).toBe('Approved');
  });

  it('notes a recording that is not public yet and a scheduled date', () => {
    const p = contentProgress({
      content: piece({ status: 'scheduled', publish_date: '2026-12-19', narration: narration({ status: 'enhanced', audio_url: null }) }),
    });
    expect(p.steps.find((s) => s.key === 'narrate')).toMatchObject({ done: false, note: 'Enhanced' });
    expect(p.steps.find((s) => s.key === 'publish')?.note).toMatch(/Dec 19/);
  });
});

describe('contentProgress next step', () => {
  it('starts with writing', () => {
    expect(contentProgress({ content: piece({ content_markdown: '  ' }) }).next)
      .toEqual({ text: 'This post has no body yet.', action: { label: 'Write it', tab: 'write' } });
  });

  it('sends a written sponsored draft to review, then waits on it', () => {
    const content = piece({ campaign_id: 'K1' });
    expect(contentProgress({ content, review: review() }).next.action).toEqual({ label: 'Share the draft', tab: 'review' });
    expect(contentProgress({ content, review: review({ token: 'tok' }) }).next.text).toBe('The draft is with the sponsor for review.');
  });

  it('puts a reviewer waiting for a reply first, even after publishing', () => {
    const waiting = review({ token: 'tok', threads: [thread(false), thread(true), thread(false, 'resolved')] });
    const next = contentProgress({ content: piece({ campaign_id: 'K1', status: 'published' }), review: waiting }).next;
    expect(next.text).toBe('1 review thread is waiting for your reply.');
    expect(next.action).toEqual({ label: 'Open the review', tab: 'review' });
  });

  it('survives a review response with nothing in it', () => {
    const next = contentProgress({ content: piece({ campaign_id: 'K1' }), review: {} as Review }).next;
    expect(next.action).toEqual({ label: 'Share the draft', tab: 'review' });
  });

  it('asks for the status change once the draft is ready', () => {
    expect(contentProgress({ content: piece({}) }).next).toEqual({ text: 'Ready to go out. Set the status to Published once it is live.' });
    expect(contentProgress({ content: piece({ status: 'scheduled', publish_date: '2026-12-19' }) }).next.text).toMatch(/^Scheduled for Dec 19/);
  });

  it('opens the recorder for a published post with no narration', () => {
    const content = piece({ status: 'published' });
    expect(contentProgress({ content, recordUrl: 'https://audio.example.com/#/record/C1' }).next)
      .toEqual({ text: 'Published. It has no narration yet.', action: { label: 'Record narration', href: 'https://audio.example.com/#/record/C1' } });
    expect(contentProgress({ content }).next.action).toEqual({ label: 'See narration', tab: 'distribute' });
  });

  it('points at a recording that still has to be published', () => {
    const next = contentProgress({ content: piece({ status: 'published', narration: narration({ status: 'recorded', audio_url: null }) }) }).next;
    expect(next).toEqual({ text: 'A narration is recorded. Enhance and publish it.', action: { label: 'See the narration', tab: 'distribute' } });
  });

  it('moves on to cross-posting, then promotion, then results', () => {
    const content = piece({ status: 'published', campaign_id: 'K1', narration: narration({}) });
    const approved = review({ drafts: [{ ...review().drafts[0], approvals: [{ author: 'Sam', at: 'x' }] }] });
    expect(contentProgress({ content, review: approved, crossposts: 0, promoPosts: 0 }).next.action).toEqual({ label: 'Cross-post', tab: 'distribute' });
    expect(contentProgress({ content, review: approved, crossposts: 1, promoPosts: 0 }).next.action)
      .toEqual({ label: 'Add posts', to: '/campaigns/K1?tab=promotion' });
    expect(contentProgress({ content, review: approved, crossposts: 1, promoPosts: 3 }).next)
      .toEqual({ text: 'Everything is out.', action: { label: 'See results', tab: 'results' } });
  });

  it('does not claim a step is missing while its data is still loading', () => {
    const content = piece({ status: 'published', narration: narration({}) });
    expect(contentProgress({ content }).next.text).toBe('Published.');
    expect(contentProgress({ content, crossposts: 1 }).next.text).toBe('Everything is out.');
  });
});
