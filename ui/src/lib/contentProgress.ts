import type { Content } from '../api/types';
import type { Review } from '../api/draftReview';
import { formatShortDate } from './format';

// A piece's sections, as the content page tabs name them.
export type ContentTab = 'review' | 'write' | 'distribute' | 'results';

export type StepKey = 'write' | 'review' | 'publish' | 'narrate' | 'crosspost' | 'promote';

export interface ProgressStep {
  key: StepKey;
  label: string;
  done: boolean;
  // A word or two on where the step stands, when there is more to say than
  // done or not done.
  note?: string;
}

// Where the next step is done: a tab of this page, a page of this app, or
// another app.
export type StepTarget = { tab: ContentTab } | { to: string } | { href: string };

export interface ContentProgress {
  steps: ProgressStep[];
  next: { text: string; action?: { label: string } & StepTarget };
}

export interface ProgressInput {
  content: Content;
  // The sponsor review of a campaign-linked piece. Undefined while it loads
  // or when it cannot be read.
  review?: Review;
  // Copies posted to other platforms. Undefined while it loads.
  crossposts?: number;
  // Social posts tracked on the linked campaign. Undefined while it loads.
  promoPosts?: number;
  // Opens the recorder for this piece in the audio app, when its address is known.
  recordUrl?: string | null;
}

// The work a piece goes through, in order, read from what the piece already
// holds. Steps that do not apply are left out: only a campaign's piece has a
// sponsor review and tracked promotion, and only a blog post is narrated and
// cross-posted.
export function contentProgress({ content, review, crossposts, promoPosts, recordUrl }: ProgressInput): ContentProgress {
  const isBlog = content.type === 'blog';
  const sponsored = Boolean(content.campaign_id);
  const written = Boolean(content.content_markdown?.trim());
  const published = content.status === 'published';
  const narration = content.narration ?? null;

  // Read defensively: a review that cannot be read as expected leaves the
  // step not done, it never takes the page down.
  const drafts = Array.isArray(review?.drafts) ? review.drafts : [];
  const threads = Array.isArray(review?.threads) ? review.threads : [];
  const draft = drafts.find((d) => d.primary) ?? drafts[0];
  const approved = (draft?.approvals?.length ?? 0) > 0;
  const waiting = threads.filter((t) => t.status === 'open' && t.messages?.at(-1)?.creator === false).length;
  const shared = Boolean(review?.token);

  const steps: ProgressStep[] = [{ key: 'write', label: 'Write', done: written }];
  if (sponsored) {
    steps.push({
      key: 'review',
      label: 'Sponsor review',
      done: approved,
      note: approved ? 'Approved' : waiting > 0 ? 'Reply needed' : shared ? 'Shared' : undefined,
    });
  }
  steps.push({
    key: 'publish',
    label: 'Publish',
    done: published,
    note: content.status === 'scheduled' && content.publish_date ? formatShortDate(content.publish_date) : undefined,
  });
  if (isBlog) {
    steps.push({
      key: 'narrate',
      label: 'Narrate',
      done: Boolean(narration?.audio_url),
      note: narration && !narration.audio_url ? (narration.status === 'enhanced' ? 'Enhanced' : 'Recorded') : undefined,
    });
    steps.push({ key: 'crosspost', label: 'Cross-post', done: (crossposts ?? 0) > 0 });
  }
  if (sponsored) steps.push({ key: 'promote', label: 'Promote', done: (promoPosts ?? 0) > 0 });

  return { steps, next: nextStep() };

  function nextStep(): ContentProgress['next'] {
    const noun = isBlog ? 'post' : 'piece';
    if (!written) return { text: `This ${noun} has no body yet.`, action: { label: 'Write it', tab: 'write' } };

    if (sponsored && !approved) {
      if (waiting > 0) {
        return {
          text: `${waiting} review thread${waiting === 1 ? ' is' : 's are'} waiting for your reply.`,
          action: { label: 'Open the review', tab: 'review' },
        };
      }
      // A piece that went out without an approval is past this step.
      if (!published) {
        return shared
          ? { text: 'The draft is with the sponsor for review.', action: { label: 'Open the review', tab: 'review' } }
          : { text: 'The draft is written. Share it with the sponsor for review.', action: { label: 'Share the draft', tab: 'review' } };
      }
    }

    if (!published) {
      if (content.status === 'scheduled' && content.publish_date) {
        return { text: `Scheduled for ${formatShortDate(content.publish_date)}. Set the status to Published once it is live.` };
      }
      return { text: 'Ready to go out. Set the status to Published once it is live.' };
    }

    if (isBlog && !narration?.audio_url) {
      if (narration) {
        return {
          text: narration.status === 'enhanced' ? 'The narration is enhanced. Publish it from Audio Enhancer.' : 'A narration is recorded. Enhance and publish it.',
          action: { label: 'See the narration', tab: 'distribute' },
        };
      }
      return {
        text: 'Published. It has no narration yet.',
        action: recordUrl ? { label: 'Record narration', href: recordUrl } : { label: 'See narration', tab: 'distribute' },
      };
    }

    if (isBlog && crossposts === 0) {
      return { text: 'Published. No copies are cross-posted yet.', action: { label: 'Cross-post', tab: 'distribute' } };
    }

    if (sponsored && promoPosts === 0) {
      return {
        text: 'Live. Track the social posts that promote it.',
        action: { label: 'Add posts', to: `/campaigns/${content.campaign_id}?tab=promotion` },
      };
    }

    // Still loading (or unreadable): say only what is known.
    if ((isBlog && crossposts === undefined) || (sponsored && promoPosts === undefined)) {
      return { text: 'Published.', action: { label: 'See results', tab: 'results' } };
    }
    return { text: 'Everything is out.', action: { label: 'See results', tab: 'results' } };
  }
}
