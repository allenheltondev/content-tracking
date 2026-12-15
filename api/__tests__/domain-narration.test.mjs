import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
const { applyNarrationUpdate } = await import("../domain/narration.mjs");
const { mergeNarration, linkedTrack, MAX_TRACKS } = await import("../services/narration-state.mjs");
const { ConflictError } = await import("../services/errors.mjs");
const { formatContent, formatContentSummary } = await import("../validation/content.mjs");
const { formatNarration } = await import("../validation/narration.mjs");

const TENANT = "tenant-sub-123";
const CONTENT_ID = "01HZX8Q4R5T6V7W8X9Y0Z1A2B3";
const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";
const T3 = "2026-12-01T12:00:00.000Z";
const T4 = "2026-12-01T13:00:00.000Z";
const URL_A = "https://cdn.example/audio/a.mp3";
const URL_B = "https://cdn.example/audio/b.mp3";

const ev = (trackId, status, occurredAt, audioUrl, publishedAt) => ({
  trackId, status, occurredAt, ...(audioUrl ? { audioUrl } : {}), ...(publishedAt ? { publishedAt } : {}),
});

// Applies events in the given order; a dropped event leaves the state as is.
const play = (events) => events.reduce((state, e) => mergeNarration(state, e) ?? state, null);
// What the API would return, which is what the two orders must agree on.
const view = (events) => formatNarration(play(events));

function permutations(list) {
  if (list.length <= 1) return [list];
  return list.flatMap((item, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [item, ...rest]));
}

// Every delivery order of the same events ends in the same place.
function expectOrderFree(events, expected) {
  for (const order of permutations(events)) {
    expect(view(order)).toEqual(expected);
  }
}

describe("mergeNarration", () => {
  test("a first recording starts the narration", () => {
    expect(mergeNarration(null, ev("a", "recorded", T1)))
      .toEqual({ version: 1, tracks: { a: { at: T1, status: "recorded" } } });
  });

  test("publishing records the public file and bumps the version", () => {
    const next = mergeNarration(play([ev("a", "recorded", T1)]), ev("a", "published", T2, URL_A));
    expect(next).toEqual({
      version: 2,
      tracks: { a: { at: T2, status: "published" } },
      published: { audioUrl: URL_A, at: T2, trackId: "a" },
    });
  });

  test("a repeat or an older change for the same recording adds nothing", () => {
    const state = play([ev("a", "enhanced", T2)]);
    expect(mergeNarration(state, ev("a", "enhanced", T2))).toBeNull();
    expect(mergeNarration(state, ev("a", "recorded", T1))).toBeNull();
  });

  test("an unlink is remembered, so a late or repeated link cannot bring the recording back", () => {
    expectOrderFree([ev("a", "recorded", T1), ev("a", "unlinked", T2), ev("a", "recorded", T1)], null);
    // The tombstone is stored even though the piece reads as having no narration.
    expect(play([ev("a", "unlinked", T2)])).toEqual({ version: 1, tracks: { a: { at: T2, status: "unlinked" } } });
  });

  test("an older detached recording cannot replace a newer active one", () => {
    expectOrderFree(
      [ev("a", "recorded", T1), ev("a", "unlinked", T2), ev("b", "recorded", T3)],
      { status: "recorded", track_id: "b", audio_url: null, published_at: null, updated_at: T3 },
    );
  });

  test("a publish delivered after a newer recording's link still counts", () => {
    expectOrderFree(
      [ev("a", "recorded", T1), ev("a", "published", T2, URL_A), ev("b", "recorded", T3)],
      { status: "recorded", track_id: "b", audio_url: URL_A, published_at: T2, updated_at: T3 },
    );
  });

  test("a publish delivered after its recording's unlink keeps the file", () => {
    expectOrderFree(
      [ev("a", "recorded", T1), ev("a", "published", T2, URL_A), ev("a", "unlinked", T3)],
      { status: "published", track_id: null, audio_url: URL_A, published_at: T2, updated_at: T2 },
    );
  });

  test("the later of two publications is the public file, whatever order they land in", () => {
    expectOrderFree(
      [ev("a", "published", T2, URL_A), ev("b", "recorded", T3), ev("b", "published", T4, URL_B), ev("a", "unlinked", T3)],
      { status: "published", track_id: "b", audio_url: URL_B, published_at: T4, updated_at: T4 },
    );
  });

  test("a file is ordered by when it was published, not by when it was reported", () => {
    // A published at T1 and B at T2. A is linked again at T4 and repeats its
    // old publication: the link is new, the file is not, so B's stays.
    expectOrderFree(
      [ev("a", "published", T1, URL_A, T1), ev("b", "published", T2, URL_B, T2), ev("b", "unlinked", T3, URL_B, T2), ev("a", "published", T4, URL_A, T1)],
      { status: "published", track_id: "a", audio_url: URL_B, published_at: T2, updated_at: T4 },
    );
  });

  test("a recording that has left the post still reports the file it published for it", () => {
    // Publishing started while A was linked and finished after it was
    // unlinked: the only report of the file comes with status unlinked.
    expectOrderFree(
      [ev("a", "recorded", T1), ev("a", "unlinked", T2), ev("a", "unlinked", T3, URL_A, T3)],
      { status: "published", track_id: null, audio_url: URL_A, published_at: T3, updated_at: T3 },
    );
  });

  test("changes in the same millisecond resolve the same way in either order", () => {
    // Same recording: the later stage wins, so a delayed `recorded` cannot
    // downgrade an `enhanced` that carries the same instant.
    expectOrderFree(
      [ev("a", "recorded", T1), ev("a", "enhanced", T1)],
      { status: "enhanced", track_id: "a", audio_url: null, published_at: null, updated_at: T1 },
    );
    expectOrderFree([ev("a", "recorded", T1), ev("a", "unlinked", T1)], null);
    // Two recordings: one is picked by id, the same one each time.
    expectOrderFree(
      [ev("a", "published", T1, URL_A), ev("b", "published", T1, URL_B)],
      { status: "published", track_id: "b", audio_url: URL_B, published_at: T1, updated_at: T1 },
    );
  });

  test("keeps a bounded number of recordings, and a dropped one cannot come back with an old change", () => {
    const stamp = (i) => new Date(Date.parse(T1) + i * 1000).toISOString();
    const events = Array.from({ length: MAX_TRACKS + 2 }, (_, i) => ev(`t${String(i).padStart(2, "0")}`, "unlinked", stamp(i)));
    const state = play(events);
    expect(Object.keys(state.tracks)).toHaveLength(MAX_TRACKS);
    expect(state.tracks.t00).toBeUndefined();
    expect(state.floor).toBe(stamp(1));
    expect(mergeNarration(state, ev("t00", "recorded", stamp(0)))).toBeNull();
    expect(mergeNarration(state, ev("new", "recorded", stamp(100)))).not.toBeNull();
  });
});

describe("linkedTrack", () => {
  test("is the most recently changed recording that is still linked", () => {
    const state = play([ev("a", "recorded", T1), ev("b", "enhanced", T2), ev("b", "unlinked", T3)]);
    expect(linkedTrack(state)).toEqual({ trackId: "a", at: T1, status: "recorded" });
    expect(linkedTrack(null)).toBeNull();
  });
});

describe("applyNarrationUpdate", () => {
  let send;
  const input = (i) => send.mock.calls[i][0].input;
  const stored = (narration) => ({ Item: { pk: `TENANT#${TENANT}`, sk: `CONTENT#${CONTENT_ID}`, updatedAt: T1, ...(narration ? { narration } : {}) } });

  beforeEach(() => {
    send = jest.spyOn(DynamoDBDocumentClient.prototype, "send");
  });
  afterEach(() => send.mockRestore());

  test("stores the first narration, only if none was written meanwhile", async () => {
    send.mockResolvedValueOnce(stored()).mockResolvedValueOnce({});
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, ev("a", "recorded", T1))).resolves.toBe("applied");
    expect(input(0)).toMatchObject({ Key: { pk: `TENANT#${TENANT}`, sk: `CONTENT#${CONTENT_ID}` }, ConsistentRead: true });
    expect(input(1)).toEqual({
      TableName: "test-booked",
      Key: { pk: `TENANT#${TENANT}`, sk: `CONTENT#${CONTENT_ID}` },
      UpdateExpression: "SET #narration = :narration",
      ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(#narration)",
      ExpressionAttributeNames: { "#narration": "narration" },
      ExpressionAttributeValues: { ":narration": { version: 1, tracks: { a: { at: T1, status: "recorded" } } } },
    });
  });

  test("replaces a narration only at the version it was read at, and leaves the content's updatedAt alone", async () => {
    const current = play([ev("a", "recorded", T1)]);
    send.mockResolvedValueOnce(stored(current)).mockResolvedValueOnce({});
    await applyNarrationUpdate(TENANT, CONTENT_ID, ev("a", "published", T2, URL_A));
    expect(input(1)).toMatchObject({
      UpdateExpression: "SET #narration = :narration",
      ConditionExpression: "attribute_exists(pk) AND #narration.#version = :previous",
      ExpressionAttributeNames: { "#narration": "narration", "#version": "version" },
      ExpressionAttributeValues: {
        ":previous": 1,
        ":narration": { version: 2, tracks: { a: { at: T2, status: "published" } }, published: { audioUrl: URL_A, at: T2, trackId: "a" } },
      },
    });
  });

  test("two changes in the same millisecond cannot both write over one version", async () => {
    // Both read version 1. The first write makes it 2, so the second's
    // condition (version = 1) fails and it is retried against the new state.
    const current = play([ev("a", "recorded", T1)]);
    send.mockResolvedValueOnce(stored(current)).mockResolvedValueOnce({});
    await applyNarrationUpdate(TENANT, CONTENT_ID, ev("a", "enhanced", T2));
    send.mockResolvedValueOnce(stored(current))
      .mockRejectedValueOnce(Object.assign(new Error("failed"), { name: "ConditionalCheckFailedException" }));
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, ev("b", "recorded", T2))).rejects.toBeInstanceOf(ConflictError);
    expect(input(1).ExpressionAttributeValues[":previous"]).toBe(1);
    expect(input(3).ExpressionAttributeValues[":previous"]).toBe(1);
  });

  test("writes nothing for a stale change, a repeat or content that is not the tenant's", async () => {
    const current = play([ev("a", "published", T2, URL_A)]);
    send.mockResolvedValueOnce(stored(current));
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, ev("a", "recorded", T1))).resolves.toBe("ignored");
    send.mockResolvedValueOnce(stored(current));
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, ev("a", "published", T2, URL_A))).resolves.toBe("ignored");
    send.mockResolvedValueOnce({});
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, ev("a", "recorded", T1))).resolves.toBe("missing");
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("narration in the content response", () => {
  const row = { contentId: CONTENT_ID, title: "T", slug: "t", createdAt: T1, updatedAt: T1 };

  test("is null when the piece has none, or only remembers unlinked recordings", () => {
    expect(formatContent(row).narration).toBeNull();
    expect(formatContent({ ...row, narration: play([ev("a", "unlinked", T2)]) }).narration).toBeNull();
  });

  test("is returned with the piece and in list rows", () => {
    const narration = play([ev("a", "recorded", T1), ev("a", "published", T2, URL_A)]);
    const expected = { status: "published", track_id: "a", audio_url: URL_A, published_at: T2, updated_at: T2 };
    expect(formatContent({ ...row, narration }).narration).toEqual(expected);
    expect(formatContentSummary({ ...row, narration }).narration).toEqual(expected);
    expect(formatContent({ ...row, narration: play([ev("a", "recorded", T1)]) }).narration)
      .toEqual({ status: "recorded", track_id: "a", audio_url: null, published_at: null, updated_at: T1 });
  });
});
