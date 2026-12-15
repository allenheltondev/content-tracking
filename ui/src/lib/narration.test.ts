import { describe, expect, it } from 'vitest';
import type { ContentNarration, ContentSummary } from '../api/types';
import {
  appServices,
  audioAppBaseUrl,
  narrationState,
  narrationTrackUrl,
  postsMissingNarration,
  recordNarrationUrl,
} from './narration';

const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const published: ContentNarration = {
  status: 'published',
  track_id: 't1',
  audio_url: 'https://cdn.example/a.mp3',
  published_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
};

function post(id: string, over: Partial<ContentSummary>): ContentSummary {
  return { content_id: id, title: id, type: 'blog', status: 'published', publish_date: day(-2), narration: null, ...over } as ContentSummary;
}

describe('audioAppBaseUrl', () => {
  it('is this app address with audio in place of booked', () => {
    expect(audioAppBaseUrl('booked.example.com')).toBe('https://audio.example.com');
    expect(audioAppBaseUrl('booked.staging.example.com')).toBe('https://audio.staging.example.com');
  });

  it('is unknown off the shared domain', () => {
    expect(audioAppBaseUrl('localhost')).toBeNull();
    expect(audioAppBaseUrl('d123.cloudfront.net')).toBeNull();
  });

  it('can be set outright', () => {
    expect(audioAppBaseUrl('localhost', 'https://audio.example.com/')).toBe('https://audio.example.com');
    expect(audioAppBaseUrl('booked.example.com', 'nonsense')).toBe('https://audio.example.com');
  });
});

describe('links into the audio app', () => {
  it('opens the recorder on a post and a recording by id', () => {
    expect(recordNarrationUrl('https://audio.example.com', '01ABC')).toBe('https://audio.example.com/#/record/01ABC');
    expect(narrationTrackUrl('https://audio.example.com', 'a/b')).toBe('https://audio.example.com/#/tracks/a%2Fb');
  });

  it('adds the audio app to the switcher once, only when its address is known', () => {
    const withAudio = appServices('https://audio.example.com');
    expect(withAudio.filter((s) => s.id === 'audio-enhancer')).toEqual([
      expect.objectContaining({ name: 'Audio Enhancer', href: 'https://audio.example.com' }),
    ]);
    expect(appServices(null).some((s) => s.id === 'audio-enhancer')).toBe(false);
  });
});

describe('narrationState', () => {
  it('names each state', () => {
    expect(narrationState(null).label).toBe('No narration');
    expect(narrationState({ ...published, status: 'recorded', audio_url: null, published_at: null }).label).toBe('Recorded');
    expect(narrationState({ ...published, status: 'enhanced', audio_url: null, published_at: null }).label).toBe('Enhanced');
    expect(narrationState(published).label).toBe('Published');
  });

  it('says the earlier narration stays up while a newer recording is in progress', () => {
    expect(narrationState({ ...published, status: 'recorded' }).detail).toMatch(/earlier narration stays public/);
    expect(narrationState({ ...published, status: 'recorded', audio_url: null }).detail).not.toMatch(/earlier narration/);
  });
});

describe('postsMissingNarration', () => {
  const narrated = post('old', { publish_date: day(-90), narration: published });

  it('lists recent published blog posts with no public narration', () => {
    const inProgress = post('in-progress', { narration: { ...published, status: 'recorded', audio_url: null, published_at: null } });
    const list = [
      narrated,
      post('missing', {}),
      inProgress,
      post('done', { narration: published }),
      post('too-old', { publish_date: day(-30) }),
      post('draft', { status: 'draft' }),
      post('scheduled', { status: 'scheduled', publish_date: day(3) }),
      post('video', { type: 'video' }),
    ];
    expect(postsMissingNarration(list).map((c) => c.content_id)).toEqual(['missing', 'in-progress']);
  });

  it('stays quiet for someone who has never narrated a post', () => {
    expect(postsMissingNarration([post('missing', {}), post('another', {})])).toEqual([]);
  });
});
