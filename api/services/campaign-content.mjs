import { createContent } from "../domain/content.mjs";
import { campaignDraftSlug } from "../validation/content.mjs";
import { logger } from "./logger.mjs";

// Starts the piece of content a new campaign pays for: a draft named after
// the campaign and linked to it 1:1, so the work has a home in the content
// catalog from day one. A blog post, or a video when that is the
// deliverable. It has no body yet, and it keeps a reserved placeholder slug
// until a post claims it (see claimCampaignDraft).
//
// The campaign is already written and can't be rolled back, and a thrown
// error would make a retry create a second campaign. So a failure here is
// logged and the campaign is returned without a piece. One can be linked by
// hand from the campaign page.
export async function startCampaignContent(tenantId, campaign) {
  try {
    const content = await createContent(tenantId, {
      type: campaign.deliverableType === "youtube" ? "video" : "blog",
      source: "sponsored",
      status: "draft",
      title: campaign.name,
      // Reserved and built from the campaign id, never from the name: a
      // name-based slug would shadow an existing post with the same title in
      // the by-slug lookup, and two campaigns of one name would collide.
      slug: campaignDraftSlug(campaign.campaignId),
      campaignId: campaign.campaignId,
    });
    return { ...campaign, contentId: content.contentId };
  } catch (err) {
    logger.error("Campaign created but its draft content was not", {
      campaignId: campaign.campaignId,
      error: err?.message,
    });
    return campaign;
  }
}
