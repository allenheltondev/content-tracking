import { jest } from "@jest/globals";

process.env.TABLE_NAME = "test-booked";

const { DynamoDBDocumentClient } = await import("@aws-sdk/lib-dynamodb");
const { applyNarrationUpdate, nextNarration } = await import("../domain/narration.mjs");
const { ConflictError } = await import("../services/errors.mjs");
const { formatContent, formatContentSummary } = await import("../validation/content.mjs");

const TENANT = "tenant-sub-123";
const CONTENT_ID = "01HZX8Q4R5T6V7W8X9Y0Z1A2B3";
const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";
const T3 = "2026-12-01T12:00:00.000Z";
const URL = "https://cdn.example/audio/my_post.mp3";

describe("nextNarration", () => {
  test("a first recording starts the narration", () => {
    expect(nextNarration(null, { trackId: "a", status: "recorded", occurredAt: T1 }))
      .toEqual({ narration: { status: "recorded", trackId: "a", updatedAt: T1 } });
  });

  test("publishing records the public file", () => {
    const current = { status: "enhanced", trackId: "a", updatedAt: T1 };
    expect(nextNarration(current, { trackId: "a", status: "published", audioUrl: URL, occurredAt: T2 }))
      .toEqual({ narration: { status: "published", trackId: "a", audioUrl: URL, publishedAt: T2, updatedAt: T2 } });
  });

  test("a new recording keeps the file that is already public", () => {
    const current = { status: "published", trackId: "a", audioUrl: URL, publishedAt: T1, updatedAt: T1 };
    expect(nextNarration(current, { trackId: "b", status: "recorded", occurredAt: T2 }))
      .toEqual({ narration: { status: "recorded", trackId: "b", audioUrl: URL, publishedAt: T1, updatedAt: T2 } });
  });

  test("an older change never replaces a newer state", () => {
    const current = { status: "published", trackId: "a", audioUrl: URL, publishedAt: T2, updatedAt: T2 };
    expect(nextNarration(current, { trackId: "a", status: "enhanced", occurredAt: T1 })).toBeNull();
  });

  test("unlinking removes a narration that was never published", () => {
    const current = { status: "enhanced", trackId: "a", updatedAt: T1 };
    expect(nextNarration(current, { trackId: "a", status: "unlinked", occurredAt: T2 })).toEqual({ narration: null });
  });

  test("unlinking keeps a published file and drops the recording", () => {
    const current = { status: "recorded", trackId: "b", audioUrl: URL, publishedAt: T1, updatedAt: T2 };
    expect(nextNarration(current, { trackId: "b", status: "unlinked", occurredAt: T3 }))
      .toEqual({ narration: { status: "published", audioUrl: URL, publishedAt: T1, updatedAt: T3 } });
  });

  test("another recording cannot end the link", () => {
    const current = { status: "enhanced", trackId: "b", updatedAt: T2 };
    expect(nextNarration(current, { trackId: "a", status: "unlinked", occurredAt: T3 })).toBeNull();
    expect(nextNarration(null, { trackId: "a", status: "unlinked", occurredAt: T3 })).toBeNull();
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
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "recorded", occurredAt: T1 })).resolves.toBe("applied");
    expect(input(0)).toMatchObject({ Key: { pk: `TENANT#${TENANT}`, sk: `CONTENT#${CONTENT_ID}` }, ConsistentRead: true });
    expect(input(1)).toEqual({
      TableName: "test-booked",
      Key: { pk: `TENANT#${TENANT}`, sk: `CONTENT#${CONTENT_ID}` },
      UpdateExpression: "SET #narration = :narration",
      ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(#narration)",
      ExpressionAttributeNames: { "#narration": "narration" },
      ExpressionAttributeValues: { ":narration": { status: "recorded", trackId: "a", updatedAt: T1 } },
    });
  });

  test("replaces a narration only if it is still the one that was read, and leaves the content's updatedAt alone", async () => {
    send.mockResolvedValueOnce(stored({ status: "recorded", trackId: "a", updatedAt: T1 })).mockResolvedValueOnce({});
    await applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "published", audioUrl: URL, occurredAt: T2 });
    expect(input(1)).toMatchObject({
      UpdateExpression: "SET #narration = :narration",
      ConditionExpression: "attribute_exists(pk) AND #narration.#updatedAt = :previous",
      ExpressionAttributeNames: { "#narration": "narration", "#updatedAt": "updatedAt" },
      ExpressionAttributeValues: {
        ":previous": T1,
        ":narration": { status: "published", trackId: "a", audioUrl: URL, publishedAt: T2, updatedAt: T2 },
      },
    });
  });

  test("removes an unpublished narration when its recording is unlinked", async () => {
    send.mockResolvedValueOnce(stored({ status: "enhanced", trackId: "a", updatedAt: T1 })).mockResolvedValueOnce({});
    await applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "unlinked", occurredAt: T2 });
    expect(input(1)).toMatchObject({
      UpdateExpression: "REMOVE #narration",
      ExpressionAttributeValues: { ":previous": T1 },
    });
  });

  test("writes nothing for a stale change, another recording's unlink or content that is not the tenant's", async () => {
    send.mockResolvedValueOnce(stored({ status: "published", trackId: "a", audioUrl: URL, publishedAt: T2, updatedAt: T2 }));
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "recorded", occurredAt: T1 })).resolves.toBe("ignored");
    send.mockResolvedValueOnce(stored({ status: "recorded", trackId: "b", updatedAt: T1 }));
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "unlinked", occurredAt: T2 })).resolves.toBe("ignored");
    send.mockResolvedValueOnce({});
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "recorded", occurredAt: T1 })).resolves.toBe("missing");
    expect(send).toHaveBeenCalledTimes(3);
  });

  test("a write that lost a race is a conflict, so the event is retried", async () => {
    send.mockResolvedValueOnce(stored()).mockRejectedValueOnce(Object.assign(new Error("failed"), { name: "ConditionalCheckFailedException" }));
    await expect(applyNarrationUpdate(TENANT, CONTENT_ID, { trackId: "a", status: "recorded", occurredAt: T1 })).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("narration in the content response", () => {
  const row = { contentId: CONTENT_ID, title: "T", slug: "t", createdAt: T1, updatedAt: T1 };

  test("is null when the piece has none", () => {
    expect(formatContent(row).narration).toBeNull();
  });

  test("is returned with the piece and in list rows", () => {
    const narration = { status: "published", trackId: "a", audioUrl: URL, publishedAt: T2, updatedAt: T2 };
    const expected = { status: "published", track_id: "a", audio_url: URL, published_at: T2, updated_at: T2 };
    expect(formatContent({ ...row, narration }).narration).toEqual(expected);
    expect(formatContentSummary({ ...row, narration }).narration).toEqual(expected);
    expect(formatContent({ ...row, narration: { status: "recorded", trackId: "a", updatedAt: T1 } }).narration)
      .toEqual({ status: "recorded", track_id: "a", audio_url: null, published_at: null, updated_at: T1 });
  });
});
