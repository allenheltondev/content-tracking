import { readySetCloudServices } from '@readysetcloud/ui';
import type { ContentNarration, ContentSummary } from '../api/types';
import { daysUntil } from './format';

// The Audio Enhancer app records and publishes a post's narration. It tells
// Booked where each narration stands; these helpers describe that state and
// link to the right place in that app.

// Both apps sit under one base domain (booked.<domain> and audio.<domain>),
// so the audio app's address is read from this one. VITE_AUDIO_APP_URL
// overrides it. Anywhere else (localhost, a preview hostname) there is no
// such address and the links are left out.
export function audioAppBaseUrl(hostname: string, override?: string): string | null {
  if (override && /^https?:\/\//.test(override)) return override.replace(/\/+$/, '');
  return hostname.startsWith('booked.') ? `https://audio.${hostname.slice('booked.'.length)}` : null;
}

export const AUDIO_APP_URL = audioAppBaseUrl(window.location.hostname, import.meta.env.VITE_AUDIO_APP_URL);

// Opens the recorder with this post's text loaded.
export function recordNarrationUrl(base: string, contentId: string): string {
  return `${base}/#/record/${encodeURIComponent(contentId)}`;
}

// Opens the recording a narration is linked to.
export function narrationTrackUrl(base: string, trackId: string): string {
  return `${base}/#/tracks/${encodeURIComponent(trackId)}`;
}

// The app switcher's list: the shared registry plus the audio app, which the
// registry does not list yet.
export function appServices(base: string | null) {
  if (!base || readySetCloudServices.some((s) => s.id === 'audio-enhancer')) return readySetCloudServices;
  return [
    ...readySetCloudServices,
    {
      id: 'audio-enhancer',
      name: 'Audio Enhancer',
      href: base,
      description: 'Record, clean up and publish the narration of a blog post.',
      shortName: 'AE',
      category: 'Creators',
      external: true,
      active: true,
    },
  ];
}

export interface NarrationState {
  label: string;
  detail: string;
  className: string;
}

// One line for where a narration stands. A published file stays up while a
// newer recording is in progress, so that case reads as both.
export function narrationState(narration: ContentNarration | null): NarrationState {
  if (!narration) {
    return { label: 'No narration', detail: 'This post has no recording yet.', className: 'bg-secondary-100 text-secondary-700' };
  }
  const replacing = Boolean(narration.audio_url) && narration.status !== 'published';
  if (narration.status === 'published') {
    return { label: 'Published', detail: 'The narration is public.', className: 'bg-success-100 text-success-700' };
  }
  if (narration.status === 'enhanced') {
    return {
      label: 'Enhanced',
      detail: replacing
        ? 'A newer recording is enhanced. The earlier narration stays public until you publish this one.'
        : 'The recording is enhanced. Publish it from Audio Enhancer.',
      className: 'bg-warning-100 text-warning-800',
    };
  }
  return {
    label: 'Recorded',
    detail: replacing
      ? 'A newer recording is in progress. The earlier narration stays public until you publish this one.'
      : 'A recording is linked. Enhance and publish it from Audio Enhancer.',
    className: 'bg-warning-100 text-warning-800',
  };
}

// How long after it goes out a post is still worth a reminder.
export const NARRATION_REMINDER_DAYS = 14;

// Recently published blog posts with no public narration. Empty unless some
// post already has a narration, so the reminder only shows for someone who
// narrates their posts.
export function postsMissingNarration(content: ContentSummary[]): ContentSummary[] {
  if (!content.some((c) => c.narration)) return [];
  return content.filter((c) => {
    if (c.type !== 'blog' || c.status !== 'published' || !c.publish_date) return false;
    if (c.narration?.audio_url) return false;
    const age = -daysUntil(c.publish_date);
    return age >= 0 && age <= NARRATION_REMINDER_DAYS;
  });
}
