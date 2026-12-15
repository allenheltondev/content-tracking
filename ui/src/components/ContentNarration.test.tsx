import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ContentNarration as Narration } from '../api/types';
import ContentNarration from './ContentNarration';

const AUDIO = 'https://audio.example.com';
const published: Narration = {
  status: 'published',
  track_id: 't1',
  audio_url: 'https://cdn.example/my_post.mp3',
  published_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
};

describe('ContentNarration', () => {
  it('offers to record a post that has no narration', () => {
    render(<ContentNarration contentId="C1" narration={null} audioAppUrl={AUDIO} />);
    expect(screen.getByText('No narration')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Record narration' })).toHaveAttribute('href', `${AUDIO}/#/record/C1`);
    expect(screen.queryByRole('link', { name: 'Open recording' })).toBeNull();
    expect(document.querySelector('audio')).toBeNull();
  });

  it('links to the recording in progress', () => {
    render(
      <ContentNarration
        contentId="C1"
        narration={{ ...published, status: 'enhanced', audio_url: null, published_at: null }}
        audioAppUrl={AUDIO}
      />,
    );
    expect(screen.getByText('Enhanced')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open recording' })).toHaveAttribute('href', `${AUDIO}/#/tracks/t1`);
    expect(screen.getByRole('link', { name: 'Record again' })).toBeInTheDocument();
    expect(document.querySelector('audio')).toBeNull();
  });

  it('plays and links the published file', () => {
    render(<ContentNarration contentId="C1" narration={published} audioAppUrl={AUDIO} />);
    expect(screen.getByText('Published')).toBeInTheDocument();
    expect(document.querySelector('audio')).toHaveAttribute('src', published.audio_url);
    expect(screen.getByRole('link', { name: published.audio_url as string })).toHaveAttribute('href', published.audio_url);
  });

  it('keeps the published file playable when its recording was unlinked', () => {
    render(<ContentNarration contentId="C1" narration={{ ...published, track_id: null }} audioAppUrl={AUDIO} />);
    expect(document.querySelector('audio')).not.toBeNull();
    expect(screen.queryByRole('link', { name: 'Open recording' })).toBeNull();
  });

  it('shows the state without links when the audio app address is unknown', () => {
    render(<ContentNarration contentId="C1" narration={null} audioAppUrl={null} />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Recording happens in the Audio Enhancer app.')).toBeInTheDocument();
  });
});
