// A post's narration, kept as a `narration` map on the content item:
//   {
//     version,                         bumped on every write (the write's lock)
//     tracks: { [trackId]: { at, status } },
//                                      the newest change seen per recording,
//                                      `unlinked` included
//     published?: { audioUrl, at, trackId },
//                                      the public file
//     floor?                           changes at or before this instant from a
//                                      recording no longer in `tracks` are old
//   }
//
// Events arrive in any order and more than once, so the stored state is a
// merge, never "the last event wins":
//   - each recording keeps its own newest change, so a late or repeated event
//     for it is dropped, and an unlink is remembered even though the piece
//     then reads as having no narration;
//   - the public file is ordered by its own publish time, apart from which
//     recording is linked, because the file stays public after its recording
//     is replaced or unlinked.
// The same set of events gives the same state whatever order they land in.

// How many recordings' watermarks a piece keeps. A post has a handful.
export const MAX_TRACKS = 20;

// Orders two changes that carry the same instant, so a tie resolves the same
// way every time: the later stage of a recording's life wins.
const RANK = { recorded: 0, enhanced: 1, published: 2, unlinked: 3 };

function isNewer(at, status, seen) {
  if (!seen) return true;
  if (at !== seen.at) return at > seen.at;
  return RANK[status] > RANK[seen.status];
}

// The narration a piece holds after one reported change, or null when the
// change adds nothing (stale, or a repeat).
export function mergeNarration(current, { trackId, status, audioUrl, publishedAt, occurredAt }) {
  const tracks = { ...(current?.tracks ?? {}) };
  let published = current?.published;
  let floor = current?.floor;
  let changed = false;

  // The public file, by its own clock (when it was published, which an
  // update can repeat long afterwards) and whatever the recording's status:
  // a recording that has left the post still reports the file it published
  // for it. Equal instants go to the higher recording id, only so the outcome
  // does not depend on arrival order.
  if (audioUrl) {
    const at = publishedAt ?? occurredAt;
    const later = !published
      || at > published.at
      || (at === published.at && trackId > published.trackId);
    if (later) {
      published = { audioUrl, at, trackId };
      changed = true;
    }
  }

  // The recording's own watermark. One that was dropped for space is covered
  // by the floor.
  const known = Object.hasOwn(tracks, trackId);
  const belowFloor = !known && floor !== undefined && occurredAt <= floor;
  if (!belowFloor && isNewer(occurredAt, status, tracks[trackId])) {
    tracks[trackId] = { at: occurredAt, status };
    changed = true;
  }
  if (!changed) return null;

  const ids = Object.keys(tracks);
  if (ids.length > MAX_TRACKS) {
    const oldestFirst = ids.sort((a, b) => (tracks[a].at === tracks[b].at ? (a < b ? -1 : 1) : tracks[a].at < tracks[b].at ? -1 : 1));
    for (const id of oldestFirst.slice(0, ids.length - MAX_TRACKS)) {
      if (floor === undefined || tracks[id].at > floor) floor = tracks[id].at;
      delete tracks[id];
    }
  }

  return {
    version: (current?.version ?? 0) + 1,
    tracks,
    ...(published ? { published } : {}),
    ...(floor !== undefined ? { floor } : {}),
  };
}

// The recording a piece is linked to: of those not unlinked, the one changed
// most recently. Null when there is none.
export function linkedTrack(narration) {
  let best = null;
  for (const [trackId, seen] of Object.entries(narration?.tracks ?? {})) {
    if (seen.status === "unlinked") continue;
    if (!best || seen.at > best.at || (seen.at === best.at && trackId > best.trackId)) {
      best = { trackId, ...seen };
    }
  }
  return best;
}
