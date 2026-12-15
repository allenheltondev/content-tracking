import { getBriefForCampaign } from "../domain/brief.mjs";
import { findCampaign } from "../domain/campaign.mjs";
import { listContentByTenant } from "../domain/content.mjs";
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

// The campaign behind a draft, when a blog post may fill it. A foreign or
// missing campaign can't vouch for the draft, a completed one is done, and a
// YouTube deliverable is a video's slot.
async function openBlogCampaign(tenantId, content) {
  const campaign = await findCampaign(content.campaignId);
  if (!campaign || (campaign.tenantId && campaign.tenantId !== tenantId)) return null;
  if (campaign.status === "completed") return null;
  if ((campaign.deliverableType ?? "blog") !== "blog") return null;
  return { content, campaign };
}

// Finds the campaign draft a post from the blog repo should fill, so the
// post lands on the piece its campaign already has in place of a second,
// unlinked one. Looks at the tenant's recent content only, and only at blog
// drafts: the caller is a blog post. Returns { content, campaign, reason } or
// null when no draft clearly fits.
//
// With no open campaign draft there is nothing to match, and no model call.
export async function findCampaignDraftFor(tenantId, post) {
  const { items } = await listContentByTenant(tenantId, { limit: RECENT_WINDOW, status: "draft", type: "blog" });
  const drafts = items.filter(isOpenCampaignDraft);
  if (drafts.length === 0) return null;

  // Rule out ineligible campaigns before capping, so drafts of finished
  // campaigns can't crowd a live one out of the candidate list.
  const eligible = (await runInBatches(drafts.map((content) => () => openBlogCampaign(tenantId, content))))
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
