import { applyNarrationUpdate } from "../../api/domain/narration.mjs";
import { validateNarrationUpdate } from "../../api/validation/narration.mjs";
import { BadRequestError } from "../../api/services/errors.mjs";
import { logger } from "../../api/services/logger.mjs";

// Keeps a post's narration state current. The Audio Enhancer app puts a
// `Narration Updated` event on the default bus when a recording is linked to
// a post, enhanced, published or unlinked (its README has the contract);
// template.yaml routes those here.
//
// A malformed event is logged and dropped, since a retry cannot fix it. Any
// other failure is thrown so Lambda retries, and the event lands in the DLQ
// when the retries run out.
export const handler = async (event) => {
  let change;
  try {
    change = validateNarrationUpdate(event?.detail);
  } catch (err) {
    if (!(err instanceof BadRequestError)) throw err;
    logger.warn("Dropped a malformed narration event", { reason: err.message });
    return { outcome: "invalid" };
  }

  const { tenantId, contentId, ...rest } = change;
  const outcome = await applyNarrationUpdate(tenantId, contentId, rest);
  logger.info("Narration update handled", { contentId, trackId: rest.trackId, status: rest.status, outcome });
  return { outcome };
};
