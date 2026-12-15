import type { ReactElement } from 'react';
import type { ContentNarration as Narration } from '../api/types';
import { formatTimestamp } from '../lib/format';
import { AUDIO_APP_URL, narrationState, narrationTrackUrl, recordNarrationUrl } from '../lib/narration';
import CopyButton from './CopyButton';

interface Props {
  contentId: string;
  narration: Narration | null;
  // The audio app's address. Null hides the links (local development).
  audioAppUrl?: string | null;
  // Reads the narration again. The audio app's report can take a moment to
  // arrive, so the card offers this next to the automatic refresh on return.
  onRefresh?: () => void;
  refreshing?: boolean;
}

// A blog post's narration: where it stands, the published audio, and the way
// into Audio Enhancer, where recording and publishing happen. Booked only
// shows what that app reports.
export default function ContentNarration({ contentId, narration, audioAppUrl = AUDIO_APP_URL, onRefresh, refreshing = false }: Props): ReactElement {
  const state = narrationState(narration);
  const trackUrl = audioAppUrl && narration?.track_id ? narrationTrackUrl(audioAppUrl, narration.track_id) : null;
  const recordUrl = audioAppUrl ? recordNarrationUrl(audioAppUrl, contentId) : null;

  return (
    <div className="card card-body space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold text-foreground">Narration</h2>
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${state.className}`}>{state.label}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onRefresh && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh} disabled={refreshing}>
              {refreshing ? 'Checking…' : 'Refresh'}
            </button>
          )}
          {trackUrl && (
            <a className="btn btn-secondary btn-sm" href={trackUrl} target="_blank" rel="noreferrer">
              Open recording
            </a>
          )}
          {recordUrl && (
            <a className={`btn btn-sm ${narration ? 'btn-ghost' : 'btn-primary'}`} href={recordUrl} target="_blank" rel="noreferrer">
              {narration ? 'Record again' : 'Record narration'}
            </a>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{state.detail}</p>
      {narration?.audio_url && (
        <div className="space-y-2 border-t border-border pt-3">
          <audio className="w-full" controls preload="none" src={narration.audio_url}>
            <a href={narration.audio_url}>Listen to the narration</a>
          </audio>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <a className="break-all text-primary-700 underline" href={narration.audio_url} target="_blank" rel="noreferrer">
              {narration.audio_url}
            </a>
            <CopyButton text={narration.audio_url} label="Copy link" className="btn btn-ghost btn-sm" />
            {narration.published_at && <span>Published {formatTimestamp(narration.published_at)}</span>}
          </div>
        </div>
      )}
      {!recordUrl && (
        <p className="text-xs text-muted-foreground">Recording happens in the Audio Enhancer app.</p>
      )}
    </div>
  );
}
