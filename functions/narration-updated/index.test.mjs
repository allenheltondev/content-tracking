import { jest } from "@jest/globals";

const applyNarrationUpdate = jest.fn();
jest.unstable_mockModule("../../api/domain/narration.mjs", () => ({ applyNarrationUpdate }));

const { handler } = await import("./index.mjs");

const CONTENT_ID = "01HZX8Q4R5T6V7W8X9Y0Z1A2B3";
const detail = (over = {}) => ({
  userId: "sub-1",
  contentId: CONTENT_ID,
  trackId: "track-1",
  status: "published",
  audioUrl: "https://cdn.example/audio/my_post.mp3",
  occurredAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

describe("narration-updated", () => {
  beforeEach(() => applyNarrationUpdate.mockReset().mockResolvedValue("applied"));

  test("applies a reported change to the user's own content", async () => {
    const result = await handler({ source: "audio-enhancer", "detail-type": "Narration Updated", detail: detail() });
    expect(result).toEqual({ outcome: "applied" });
    expect(applyNarrationUpdate).toHaveBeenCalledWith("sub-1", CONTENT_ID, {
      trackId: "track-1",
      status: "published",
      audioUrl: "https://cdn.example/audio/my_post.mp3",
      occurredAt: "2026-12-01T10:00:00.000Z",
    });
  });

  test("drops a malformed event without retrying", async () => {
    for (const bad of [undefined, detail({ status: "deleted" }), detail({ userId: "" }), detail({ contentId: "nope" }),
      detail({ occurredAt: "yesterday" }), detail({ audioUrl: "http://insecure.example/a.mp3" }), detail({ audioUrl: undefined })]) {
      await expect(handler({ detail: bad })).resolves.toEqual({ outcome: "invalid" });
    }
    expect(applyNarrationUpdate).not.toHaveBeenCalled();
  });

  test("an audio URL is only read from a published change", async () => {
    await handler({ detail: detail({ status: "enhanced" }) });
    expect(applyNarrationUpdate.mock.calls[0][2]).toEqual({ trackId: "track-1", status: "enhanced", occurredAt: "2026-12-01T10:00:00.000Z" });
  });

  test("a failed write is thrown so the event is retried", async () => {
    applyNarrationUpdate.mockRejectedValue(new Error("throttled"));
    await expect(handler({ detail: detail() })).rejects.toThrow("throttled");
  });
});
