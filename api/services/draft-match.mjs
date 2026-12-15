import { getBriefForCampaign } from "../domain/brief.mjs";
import { findCampaign } from "../domain/campaign.mjs";
import { findContent, findContentBySlug, listContentByTenant } from "../domain/content.mjs";
import { findVendor } from "../domain/vendor.mjs";
import { campaignDraftSlug } from "../validation/content.mjs";
import { pickCampaignDraft } from "./bedrock/draft-match.mjs";
import { runInBatches } from "./concurrency.mjs";

// How far back to look for campaign drafts, and how many to put in front of
// the model. A creator has a handful of open campaigns at a time.
const RECENT_WINDOW = 100;
const MAX_CANDIDATES = 10;
const BRIEF_SUMMARY_MAX = 1500;

// An empty draft that a campaign started and nobody has written into or
// claimed yet. It still carries the reserved slug it was created with.
function isOpenCampaignDraft(row) {
  return Boolean(row.campaignId)
    && row.slug === campaignDraftSlug(row.campaignId)
    && !(row.contentMarkdown ?? "").trim();
}

// Checks one listed draft against the table itself. The listing comes from
// an eventually consistent index, so a row it shows as an open placeholder
// may have been claimed, edited or unlinked a moment ago. Returns
// { content, campaign } while it is still an open placeholder a blog post may
// fill, else null. A foreign or missing campaign can't vouch for the draft, a
// completed one is done, and a YouTube deliverable is a video's slot.
async function settleDraft(tenantId, listed) {
  const content = await findContent(tenantId, listed.contentId, { consistent: true });
  if (!content) return null;
  if (!isOpenCampaignDraft(content) || content.status !== "draft" || content.type !== "blog") return null;

  const campaign = await findCampaign(content.campaignId);
  if (!campaign || (campaign.tenantId && campaign.tenantId !== tenantId)) return null;
  if (campaign.status === "completed") return null;
  if ((campaign.deliverableType ?? "blog") !== "blog") return null;
  return { content, campaign };
}

// Finds the campaign draft a post from the blog repo should fill, so the
// post lands on the piece its campaign already has in place of a second,
// unlinked one. Looks at the tenant's recent content only, and only at blog
// drafts: the caller is a blog post.
//
// Returns one of:
//   { existing }                  a piece already holds the post's slug, by
//                                 the slug-ownership row. Never by the index:
//                                 a stale index entry would name the wrong
//                                 piece. A claim made between the caller's
//                                 own slug lookup and this call lands here.
//   { content, campaign, reason } the open draft the post should claim
//   null                          no draft clearly fits
//
// With no open campaign draft there is nothing to match, and no model call.
export async function findCampaignDraftFor(tenantId, post) {
  if (post.slug) {
    const existing = await findContentBySlug(tenantId, post.slug);
    if (existing) return { existing };
  }

  const { items } = await listContentByTenant(tenantId, { limit: RECENT_WINDOW, status: "draft", type: "blog" });
  const drafts = items.filter(isOpenCampaignDraft);
  if (drafts.length === 0) return null;

  // Rule out ineligible campaigns before capping, so drafts of finished
  // campaigns can't crowd a live one out of the candidate list.
  const eligible = (await runInBatches(drafts.map((listed) => () => settleDraft(tenantId, listed))))
    .filter(Boolean)
    .slice(0, MAX_CANDIDATES);
  if (eligible.length === 0) return null;

  const candidates = await runInBatches(eligible.map(({ content, campaign }) => async () => {
    const [brief, vendor] = await Promise.all([
      getBriefForCampaign(campaign.campaignId).catch(() => null),
      campaign.vendorId ? findVendor(campaign.vendorId).catch(() => null) : null,
    ]);
    return { content, campaign, brief, vendor };
  }));

  const { contentId, reason } = await pickCampaignDraft({
    post,
    candidates: candidates.map(({ content, campaign, brief, vendor }) => ({
      contentId: content.contentId,
      campaignName: campaign.name,
      sponsor: vendor?.name ?? campaign.sponsor,
      dates: [campaign.startDate, campaign.endDate].filter(Boolean).join(" to "),
      briefSummary: brief?.summary?.slice(0, BRIEF_SUMMARY_MAX),
    })),
  });

  const picked = candidates.find((c) => c.content.contentId === contentId);
  return picked ? { content: picked.content, campaign: picked.campaign, reason } : null;
}
