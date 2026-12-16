// Service worker: the extension's brain. It keeps a cached working set of
// social posts and cross-post links on campaigns in the "monitoring"
// phase, listens for engagement payloads the content scripts capture off
// each platform's own API traffic, matches them to a tracked post, and
// writes the metrics back to Booked — all without any user interaction.

import { getConfig, isConfigured } from "./config.js";
import {
  DRAFT_TTL_MS,
  HASHNODE_NEW_DRAFT_URL,
  draftKey,
  fillHashnodeDraft,
  isHashnodeAppUrl,
  sanitizeDraft,
} from "./hashnode-draft.js";
import { adapters, PLATFORM_BUCKET } from "./adapters.js";
import { matchCapturedRows } from "./capture-match.js";
import { createPostWriter, createThreadHeadStore } from "./capture-writer.js";
import {
  fetchHashnodePostMetrics,
  hashnodeDashboardUrlFor,
  parseHashnodeDashboardCapture,
  resolveHashnodeDashboardBase,
} from "./hashnode.js";
import {
  getMonitoringWorkingSet,
  putAnalytics,
  listRadarFeeds,
  addRadarFeed,
  completeSweep,
} from "./api.js";
import {
  createSweepTracker,
  isScheduledSweepDue,
  normalizeRefreshRequests,
  openTrackedTab,
  selectScheduledPosts,
  sweepCompletion,
  sweepIntervalHours,
  selectRequestedPosts,
} from "./sweeps.js";
import {
  clearPairing,
  getPairingMetadata,
  isPaired,
  setPairingToken,
} from "./pairing.js";

const FEED_KEY = "booked_feed";
const SENT_KEY = "booked_sent";
const FEED_ALARM = "booked:feed-refresh";
// Maps LinkedIn slug URLs (linkedin.com/posts/<slug>) to the activity
// URN id discovered on that page. Slug URLs embed share/ugcPost ids
// that don't translate to activity ids, so we resolve and cache the
// mapping the first time the user visits any tracked post.
const LINKEDIN_URN_MAP_KEY = "booked_linkedin_urn_map";
// Hashnode publication base (host plus any blog subpath) -> dashboard id,
// learned from the dashboard's own analytics request. Lets a sync open the
// dashboard when the API refuses.
const HASHNODE_DASHBOARDS_KEY = "booked_hashnode_dashboards";
// post_id -> true for posts whose stats come from a self-thread rollup. A
// per-post capture of such a post's anchor is skipped so it cannot overwrite
// the thread totals.
const THREAD_HEADS_KEY = "booked_thread_heads";

let feed = null;
let crossPostLinks = [];
let feedAt = 0;
let lastError = null;
let syncedThisSession = 0;

// ---- feed -----------------------------------------------------------------

async function loadFeedFromStorage() {
  const stored = (await chrome.storage.local.get(FEED_KEY))[FEED_KEY];
  if (stored?.posts) {
    feed = stored.posts;
    crossPostLinks = stored.crossPostLinks || [];
    feedAt = stored.at || 0;
  }
}

async function ensureFeed(force = false) {
  const cfg = await getConfig();
  if (!isConfigured(cfg) || !(await isPaired())) {
    feed = null;
    crossPostLinks = [];
    updateBadge();
    return null;
  }
  const ttl = (cfg.feedRefreshMinutes || 15) * 60_000;
  if (!force && feed && Date.now() - feedAt < ttl) return feed;

  try {
    const workingSet = await getMonitoringWorkingSet();
    // Tag each post with its bucket so the sync path knows which endpoint
    // to PUT to (social vs content). A platform belongs to exactly one
    // bucket per PLATFORM_BUCKET, so the union stays unambiguous when the
    // adapter dispatches by platform.
    feed = [
      ...workingSet.socialPosts.map((p) => ({ ...p, bucket: "social" })),
      ...workingSet.contentPosts.map((p) => ({ ...p, bucket: "content" })),
    ];
    crossPostLinks = workingSet.crossPostLinks;
    feedAt = Date.now();
    lastError = null;
    await chrome.storage.local.set({
      [FEED_KEY]: { posts: feed, crossPostLinks, at: feedAt },
    });
    // Act on any sponsor-report "Refresh stats" requests without the owner
    // doing anything. Not awaited: the sweep runs in the background.
    void processRefreshRequests(workingSet.refreshRequests).catch((err) =>
      console.warn("[booked] refresh requests failed:", err),
    );
  } catch (err) {
    lastError = String(err?.message || err);
    console.warn("[booked] feed refresh failed:", lastError);
  }
  updateBadge();
  return feed;
}

function updateBadge() {
  const count = feed?.length ?? 0;
  chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
  chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
}

// ---- capture handling -----------------------------------------------------

// Records the dashboard a Hashnode analytics capture came from. Returns
// { dashboard: false } for any other capture, and for a dashboard capture
// { dashboard: true, base } where base is the publication its rows belong to,
// or null when no single publication can be identified.
async function rememberHashnodeDashboard(url, parsed) {
  const found = parseHashnodeDashboardCapture(url, parsed);
  if (!found) return { dashboard: false, base: null };
  const stored = (await chrome.storage.local.get(HASHNODE_DASHBOARDS_KEY))[HASHNODE_DASHBOARDS_KEY] || {};
  if (found.base && stored[found.base] !== found.dashboardId) {
    await chrome.storage.local.set({
      [HASHNODE_DASHBOARDS_KEY]: { ...stored, [found.base]: found.dashboardId },
    });
  }
  return { dashboard: true, base: resolveHashnodeDashboardBase(found, stored) };
}

async function handleCaptured({ platform, url, body, pageUrl }) {
  const adapter = adapters[platform];
  if (!adapter) return;

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }

  // Learn the dashboard before the feed check, so opening it before the first
  // monitoring campaign exists still counts as the one-time setup.
  let scope = null;
  if (platform === "hashnode") {
    const dash = await rememberHashnodeDashboard(url, parsed);
    // A dashboard capture lists one publication's posts by slug. Without
    // knowing which publication, a slug could match another blog's post.
    if (dash.dashboard && !dash.base) {
      console.warn("[booked] hashnode: dashboard capture without a known publication; skipped:", url);
      return;
    }
    scope = dash.base;
  }

  await ensureFeed();
  if (!feed?.length) return;

  const extracted = adapter.extract(parsed);
  if (!extracted.length) return;

  const platformPosts = feed.filter((p) => p.platform === platform);
  if (!platformPosts.length) return;

  const syncs = matchCapturedRows({
    platform,
    adapter,
    rows: extracted,
    posts: platformPosts,
    // Fallback target for rows without a resolvable id (common on
    // LinkedIn/Instagram single-post views): the post for the current page.
    pageUrl,
    // A dashboard capture lists one publication's posts: match only those.
    scope,
  });

  for (const { post, metrics, aggregate } of syncs) {
    const ok = await maybeSync(post, metrics, { aggregate });
    // A skipped per-post row leaves any scrape tab open for the thread
    // capture that carries the post's totals.
    if (ok === "skipped") continue;
    // Close the tab if this capture came from a refresh we initiated.
    // Safe to call unconditionally: it's a no-op for tabs we didn't open.
    void closeBackgroundScrapeTab(post.post_id, ok);
  }
}

function shallowEqual(a, b) {
  if (!a || !b) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => a[k] === b[k]);
}

// Serializes syncs per post. Two captured responses for the same post can
// arrive back-to-back (e.g. one carries likes, the next carries comments);
// running them concurrently would let both build `merged` from the same
// stale snapshot, and since the API replaces the analytics map wholesale
// the later PUT would drop the other's keys. Chaining per post id forces
// the second sync to read the first's result before merging.
//
// The same serialized step decides self-thread authority: a per-post row for a
// thread head is skipped, and an aggregate row makes its post a head only once
// its write succeeded (see capture-writer.js).
const threadHeads = createThreadHeadStore({
  load: async () => (await chrome.storage.local.get(THREAD_HEADS_KEY))[THREAD_HEADS_KEY] || {},
  save: (heads) => chrome.storage.local.set({ [THREAD_HEADS_KEY]: heads }),
});
const writePost = createPostWriter({ write: (post, metrics) => syncPost(post, metrics), heads: threadHeads });

// Resolves true/false like syncPost, or "skipped" when a per-post row was
// dropped in favor of a post's thread totals.
function maybeSync(post, metrics, { aggregate = false } = {}) {
  return writePost(post, metrics, { aggregate });
}

// Resolves true when the post's stats are on the server (written now, or
// unchanged since the last write) and false when the write failed.
async function syncPost(post, metrics) {
  // A single response may only carry part of the picture (e.g. just
  // likes). Merge over what we already know so the server-side wholesale
  // replace never drops a previously-captured metric.
  const merged = { ...(post.analytics || {}), ...metrics };

  const sentStore = (await chrome.storage.local.get(SENT_KEY))[SENT_KEY] || {};
  const previous = sentStore[post.post_id] || post.analytics;
  // Unchanged metrics normally skip the write. A post in a sweep is written
  // anyway so the server stamps a fresh last_fetched: the report's freshness
  // line and the requested-sweep selection both read it.
  if (previous && shallowEqual(previous, merged) && !sweeps.isPending(post.post_id)) return true;

  try {
    // The bucket on each post (stamped in ensureFeed) decides which
    // analytics endpoint to write to. Default to social so a feed row
    // missing the field — e.g. one persisted by an older extension
    // build — still syncs through the existing path.
    const bucket = post.bucket ?? PLATFORM_BUCKET[post.platform] ?? "social";
    const updated = await putAnalytics(
      bucket,
      post.campaign_id,
      post.post_id,
      merged,
      new Date().toISOString(),
    );
    post.analytics = updated.analytics;
    post.last_fetched = updated.last_fetched;
    sentStore[post.post_id] = merged;
    await chrome.storage.local.set({
      [SENT_KEY]: sentStore,
      [FEED_KEY]: { posts: feed, crossPostLinks, at: feedAt },
    });
    syncedThisSession += 1;
    console.debug("[booked] synced", post.platform, post.post_id, merged);
    return true;
  } catch (err) {
    lastError = String(err?.message || err);
    console.warn("[booked] sync failed:", lastError);
    return false;
  }
}

// ---- status / popup bridge ------------------------------------------------

async function buildStatus() {
  const cfg = await getConfig();
  const configured = isConfigured(cfg);
  const paired = configured && (await isPaired());
  const pairingMetadata = paired ? await getPairingMetadata() : null;
  return {
    configured,
    paired,
    paired_at: pairingMetadata?.paired_at ?? null,
    posts: paired ? feed || [] : [],
    crossPostLinks: paired ? crossPostLinks || [] : [],
    activeCount: feed?.length ?? 0,
    crossPostLinkCount: crossPostLinks?.length ?? 0,
    syncedThisSession,
    sweepIntervalHours: sweepIntervalHours(cfg),
    lastError,
  };
}

async function getLinkedInUrnMap() {
  const data = await chrome.storage.local.get(LINKEDIN_URN_MAP_KEY);
  return data[LINKEDIN_URN_MAP_KEY] || {};
}

async function setLinkedInUrnMapping(slugUrl, activityId) {
  if (!slugUrl || !activityId) return;
  const map = await getLinkedInUrnMap();
  const key = stripUrlQuery(slugUrl);
  if (map[key] === String(activityId)) return;
  map[key] = String(activityId);
  await chrome.storage.local.set({ [LINKEDIN_URN_MAP_KEY]: map });
}

function stripUrlQuery(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    const i = url.indexOf("?");
    return i > -1 ? url.slice(0, i) : url;
  }
}

// Match a tracked LinkedIn post by activity id. The stored URL may
// embed the activity URN directly (feed/update form) or a share/ugcPost
// id whose mapping we discovered via posts-linkedin.js — try both.
function findLinkedInPostByActivityId(posts, activityId, urnMap) {
  const wanted = String(activityId);
  return posts.find((p) => {
    if (p.platform !== "linkedin") return false;
    if (p.url.includes(`urn:li:activity:${wanted}`)) return true;
    if (urnMap[stripUrlQuery(p.url)] === wanted) return true;
    return false;
  });
}

async function handleScraped({ platform, nativeId, metrics }) {
  if (!metrics || !Object.keys(metrics).length) return;
  await ensureFeed();
  if (!feed?.length) return;

  let matched;
  if (platform === "linkedin") {
    const urnMap = await getLinkedInUrnMap();
    matched = findLinkedInPostByActivityId(feed, nativeId, urnMap);
  } else {
    const adapter = adapters[platform];
    if (!adapter) return;
    matched = feed
      .filter((p) => p.platform === platform)
      .find((p) => {
        const id = adapter.parsePostId(p.url);
        return id && String(id) === String(nativeId);
      });
  }

  if (matched) {
    const ok = await maybeSync(matched, metrics);
    // If this scrape was driven by an auto-opened background tab, clean
    // it up. closeBackgroundScrapeTab no-ops if the post isn't tracked
    // in ACTIVE_SCRAPE_TABS, so user-opened tabs are untouched.
    void closeBackgroundScrapeTab(matched.post_id, ok);
  }
}

async function handleResolvedPost({ url, activityId }) {
  if (!url || !activityId) return;
  await setLinkedInUrnMapping(url, activityId);
  // The tabs.onUpdated handler may have already tried (and failed)
  // auto-scrape for this URL before the mapping existed — re-run with
  // the resolved id so the analytics tab opens immediately.
  await maybeAutoScrape(url);
}

// ---- automatic background-tab scrape -------------------------------------
//
// When the user lands on a tracked post via the platform's own UI (a feed
// click, a notification, a saved permalink), the page they're on often
// can't yield the counts: LinkedIn keeps them on the post-summary analytics
// page, Medium on the per-post stats page, dev.to on the article's /stats
// page. Open that capture-triggering URL in a background tab so the
// interceptor fires there, sync the data, then close the tab. The user
// stays on the page they actually wanted to read.

const RECENT_AUTO_SCRAPES = new Map(); // post_id -> timestamp
const ACTIVE_SCRAPE_TABS = new Map(); // post_id -> { tabId, timeoutHandle }
const AUTO_SCRAPE_TTL_MS = 5 * 60 * 1000; // don't re-open within 5 min
const AUTO_SCRAPE_MAX_LIFETIME_MS = 60 * 1000; // hard cap on tab lifetime

// ---- full-sync tab group --------------------------------------------------
//
// The popup's "Sync now" button sweeps every monitored post in one go, opening
// each post's capture page in a background tab gathered under a single "Booked"
// Chrome tab group. Tabs open a few at a time (MAX_CONCURRENT_SCRAPE_TABS) and
// close as each post syncs, so the group drains itself and vanishes once the
// sweep finishes — the same scrape-and-close pipeline the auto-scrape path uses,
// just fanned out across the whole working set instead of one post at a time.
const SYNC_GROUP_TITLE = "Booked";
const MAX_CONCURRENT_SCRAPE_TABS = 5;
let syncGroupId = null; // tabGroups id for the active sweep, if any
const syncQueue = []; // pending { post, url } waiting for a free tab slot
let openingCount = 0; // tabs mid-creation, reserved against the concurrency cap
// post_ids whose scrape tab is mid-creation. ACTIVE_SCRAPE_TABS only learns a
// post once its tab exists, so this closes the gap for duplicate checks.
const OPENING_SCRAPE_POSTS = new Set();

// True when the post already has a scrape queued, opening, or open. That
// scrape reports to any sweep through the usual hooks, so a caller joins it.
function isScrapePending(postId) {
  return (
    ACTIVE_SCRAPE_TABS.has(postId) ||
    OPENING_SCRAPE_POSTS.has(postId) ||
    syncQueue.some((q) => q.post.post_id === postId)
  );
}

// Fold a freshly opened scrape tab into the shared "Booked" group, creating and
// labeling the group the first time. The group id is reused across the sweep; if
// Chrome has already torn it down (all its tabs closed), a new one is opened.
async function addTabToSyncGroup(tabId) {
  if (syncGroupId != null) {
    try {
      await chrome.tabs.group({ tabIds: [tabId], groupId: syncGroupId });
      return;
    } catch {
      // Group no longer exists (it drained) — fall through and start a new one.
      syncGroupId = null;
    }
  }
  syncGroupId = await chrome.tabs.group({ tabIds: [tabId] });
  try {
    await chrome.tabGroups.update(syncGroupId, {
      title: SYNC_GROUP_TITLE,
      color: "blue",
    });
  } catch (err) {
    console.warn("[booked] tab group label failed:", err);
  }
}

// Drain the sync queue up to the concurrency cap. Each opened tab counts against
// the cap until it closes (post synced) or times out; both paths call back here
// so the next queued post starts the moment a slot frees.
function pumpSyncQueue() {
  while (
    syncQueue.length &&
    ACTIVE_SCRAPE_TABS.size + openingCount < MAX_CONCURRENT_SCRAPE_TABS
  ) {
    const next = syncQueue.shift();
    // A live or opening tab for this post reports to any sweep itself.
    if (ACTIVE_SCRAPE_TABS.has(next.post.post_id) || OPENING_SCRAPE_POSTS.has(next.post.post_id)) {
      continue;
    }
    // Reserve the slot synchronously so the loop can't overshoot the cap while
    // chrome.tabs.create is still in flight.
    openingCount += 1;
    OPENING_SCRAPE_POSTS.add(next.post.post_id);
    openScrapeTab(next.post, next.url, { group: true })
      .catch((err) => {
        console.warn("[booked] sync scrape failed:", err);
        return false;
      })
      .then((opened) => {
        openingCount -= 1;
        OPENING_SCRAPE_POSTS.delete(next.post.post_id);
        // No tab was opened and none is live for the post (create failed):
        // it is out of the pipeline. An opened tab reports for itself, even
        // if it already synced and closed while it was being grouped.
        if (!opened && !ACTIVE_SCRAPE_TABS.has(next.post.post_id)) {
          void sweepPostDone(next.post.post_id, false);
        }
        // A create that resolved just handed its reservation to
        // ACTIVE_SCRAPE_TABS (net-zero on the cap); pump again to cover the
        // case where the open early-returned (e.g. a duplicate) and freed a
        // slot outright.
        pumpSyncQueue();
      });
  }
}

// Open a background tab for the given tracked post and register it so the
// scrape-and-close pipeline can clean it up once metrics land. No-op if a
// scrape tab is already in flight for this post. When `group` is set, the tab
// joins the "Booked" sync tab group.
// Resolves true when a tab was opened for the post (it then reports to any
// sweep itself, on capture or timeout) and false when none was.
async function openScrapeTab(post, url, { group = false } = {}) {
  if (ACTIVE_SCRAPE_TABS.has(post.post_id)) return false;
  // The tab is registered as soon as it exists, before the slow grouping
  // call, so a capture that arrives during grouping still finds its entry.
  const register = (newTab) => {
    const timeoutHandle = setTimeout(() => {
      // Fallback: nothing reported back (page errored, user wasn't logged
      // in, platform changed its DOM/API shape, etc.). Close the orphan.
      ACTIVE_SCRAPE_TABS.delete(post.post_id);
      chrome.tabs.remove(newTab.id).catch(() => {});
      // A post that timed out leaves its sweep as a failure.
      void sweepPostDone(post.post_id, false);
      // Freeing this slot may let a queued sync scrape start.
      pumpSyncQueue();
    }, AUTO_SCRAPE_MAX_LIFETIME_MS);
    ACTIVE_SCRAPE_TABS.set(post.post_id, { tabId: newTab.id, timeoutHandle });
  };
  try {
    await openTrackedTab({
      create: () => chrome.tabs.create({ url, active: false }),
      register,
      group: group ? (newTab) => addTabToSyncGroup(newTab.id) : null,
    });
    return true;
  } catch (err) {
    console.warn("[booked] scrape tab open failed:", err);
    return false;
  }
}

// Which tracked-post platform a freshly-loaded tab belongs to, if any.
function platformForTabUrl(url) {
  if (url.includes("linkedin.com")) return "linkedin";
  if (url.includes("medium.com")) return "medium";
  if (url.includes("dev.to")) return "devto";
  return null;
}

// True when the tab is already on the capture-triggering page for its
// platform. Those pages capture passively, so re-opening would just recurse
// on the very background tab we open ourselves.
function isScrapeDestination(platform, url) {
  if (platform === "linkedin") return url.includes("/analytics/post-summary/");
  if (platform === "medium") return url.includes("/me/stats");
  if (platform === "devto") {
    try {
      return new URL(url).pathname.replace(/\/$/, "").endsWith("/stats");
    } catch {
      return false;
    }
  }
  return false;
}

async function maybeAutoScrape(tabUrl) {
  if (!tabUrl) return;
  const platform = platformForTabUrl(tabUrl);
  if (!platform) return;
  if (isScrapeDestination(platform, tabUrl)) return;

  await ensureFeed();
  if (!feed?.length) return;

  const urnMap = platform === "linkedin" ? await getLinkedInUrnMap() : {};
  let tracked = null;
  if (platform === "linkedin") {
    // Activity id may be embedded directly in the URL (feed/update form)
    // or only available via the slug→activity cache populated by
    // posts-linkedin.js. If neither resolves, we'll get another shot when
    // the content script reports back via booked:resolvedPost.
    let activityId = /urn:li:activity:(\d+)/.exec(tabUrl)?.[1] || null;
    if (!activityId) activityId = urnMap[stripUrlQuery(tabUrl)] || null;
    if (!activityId) return;
    tracked = findLinkedInPostByActivityId(feed, activityId, urnMap);
  } else {
    // Medium/dev.to: match the tracked content post by the platform-native
    // id parsed out of both the tab URL and each stored post URL.
    const adapter = adapters[platform];
    const id = adapter?.parsePostId(tabUrl);
    if (!id) return;
    tracked = feed.find(
      (p) => p.platform === platform && String(adapter.parsePostId(p.url)) === String(id),
    );
  }
  if (!tracked) return;

  // Dedupe: skip if we synced this post in the last few minutes or there's
  // already an in-flight scrape tab for it.
  const recent = RECENT_AUTO_SCRAPES.get(tracked.post_id);
  if (recent && Date.now() - recent < AUTO_SCRAPE_TTL_MS) return;
  if (ACTIVE_SCRAPE_TABS.has(tracked.post_id)) return;

  const url = await scrapeUrlForPost(tracked, urnMap);
  if (!url) return;
  RECENT_AUTO_SCRAPES.set(tracked.post_id, Date.now());
  await openScrapeTab(tracked, url);
}

// Build the URL to open in a background tab for a given tracked post so
// the right capture path fires. LinkedIn needs the analytics post-summary
// page (DOM scrape); Medium needs the per-post stats detail page and dev.to
// the article's /stats page (both fire the internal stats request the
// MAIN-world interceptor catches); Twitter/Instagram/Bluesky just need the
// post URL, where the interceptor catches the platform's own API responses.
// Hashnode has no stats page to open: it syncs through a direct GraphQL query
// (syncHashnodeDirect) and gets no tab. A sweep waits on the returned promise.
const HASHNODE_IN_FLIGHT = new Map(); // post_id -> Promise<boolean>

// Resolves true when the post's stats reached the API and false when they did
// not. Resolves "tab" when the API refused and the post went to a dashboard
// tab instead; that tab reports to any sweep itself. A second caller for a
// post already in flight gets the same promise.
function syncHashnodeDirect(post) {
  const existing = HASHNODE_IN_FLIGHT.get(post.post_id);
  if (existing) return existing;
  const run = runHashnodeDirect(post);
  HASHNODE_IN_FLIGHT.set(post.post_id, run);
  return run;
}

async function runHashnodeDirect(post) {
  try {
    const metrics = await fetchHashnodePostMetrics(post.url);
    if (metrics && Object.keys(metrics).length) return await maybeSync(post, metrics);
    console.warn("[booked] hashnode: post not found via API:", post.url);
    return false;
  } catch (err) {
    // FORBIDDEN means the publication has no Pro plan. The author's dashboard
    // still lists the counts, so open it in a background tab when we know it.
    if (err?.code === "FORBIDDEN" && (await queueHashnodeDashboard(post))) return "tab";
    console.warn("[booked] hashnode direct sync failed:", post.url, String(err?.message || err));
    return false;
  } finally {
    HASHNODE_IN_FLIGHT.delete(post.post_id);
  }
}

// Queues a background tab on the dashboard analytics page for a Hashnode
// post. False when no dashboard is known yet: the author has to open it once.
async function queueHashnodeDashboard(post) {
  const dashboards =
    (await chrome.storage.local.get(HASHNODE_DASHBOARDS_KEY))[HASHNODE_DASHBOARDS_KEY] || {};
  const url = hashnodeDashboardUrlFor(post.url, dashboards);
  if (!url) {
    console.warn(
      "[booked] hashnode: no Pro plan and no known dashboard. Open your Hashnode dashboard analytics once:",
      post.url,
    );
    return false;
  }
  // A scrape already queued, opening, or open for the post reports for it.
  if (!isScrapePending(post.post_id)) {
    syncQueue.push({ post, url });
    pumpSyncQueue();
  }
  return true;
}

async function scrapeUrlForPost(post, urnMap) {
  if (post.platform === "hashnode") {
    void syncHashnodeDirect(post);
    return null;
  }
  if (post.platform === "linkedin") {
    let activityId = /urn:li:activity:(\d+)/.exec(post.url)?.[1] || null;
    if (!activityId) activityId = urnMap[stripUrlQuery(post.url)] || null;
    if (!activityId) return null;
    return `https://www.linkedin.com/analytics/post-summary/urn:li:activity:${activityId}/`;
  }
  if (post.platform === "medium") {
    const id = adapters.medium.parsePostId(post.url);
    return id ? `https://medium.com/me/stats/post/${id}` : null;
  }
  if (post.platform === "devto") {
    try {
      const u = new URL(post.url);
      u.search = "";
      u.hash = "";
      u.pathname = u.pathname.replace(/\/$/, "").replace(/\/stats$/, "") + "/stats";
      return u.toString();
    } catch {
      return null;
    }
  }
  if (
    post.platform === "twitter" ||
    post.platform === "instagram" ||
    post.platform === "bluesky"
  ) {
    return post.url;
  }
  return null;
}

// Dashboard "Refresh stale" button entry point. For every tracked post in
// the campaign whose analytics weren't synced today, open a background
// tab on the URL that triggers a capture. The scrape-and-close pipeline
// (handleScraped / handleCaptured) closes each tab once its post syncs.
async function refreshStaleForCampaign(campaignId) {
  if (!campaignId) return { triggered: 0 };
  await ensureFeed();
  if (!feed?.length) return { triggered: 0 };

  const today = new Date().toISOString().slice(0, 10);
  const stale = feed.filter((p) => {
    if (p.campaign_id !== campaignId) return false;
    if (!p.last_fetched) return true;
    return String(p.last_fetched).slice(0, 10) !== today;
  });

  const urnMap = await getLinkedInUrnMap();
  let triggered = 0;
  for (const post of stale) {
    // If a previous scrape tab for this post is still being tracked but
    // the tab itself is gone, drop the stale entry; otherwise skip and
    // let the in-flight one finish.
    const existing = ACTIVE_SCRAPE_TABS.get(post.post_id);
    if (existing) {
      try {
        await chrome.tabs.get(existing.tabId);
        continue;
      } catch {
        clearTimeout(existing.timeoutHandle);
        ACTIVE_SCRAPE_TABS.delete(post.post_id);
      }
    }
    // Bypass the 5-min recent-scrape guard so on-demand refresh always runs.
    RECENT_AUTO_SCRAPES.delete(post.post_id);

    const url = await scrapeUrlForPost(post, urnMap);
    if (!url) continue;
    await openScrapeTab(post, url);
    triggered += 1;
  }

  return { triggered };
}

// Popup "Sync now" entry point. One button, whole working set: force a fresh
// feed, then sweep *every* monitored post across *all* campaigns — open each
// one's capture page in a background tab collected under the "Booked" tab group,
// throttled to MAX_CONCURRENT_SCRAPE_TABS at a time. The scrape-and-close
// pipeline (handleScraped / handleCaptured) syncs each post and closes its tab,
// draining the group as it goes. Returns how many posts were queued so the popup
// can acknowledge the sweep.
async function syncAllContent() {
  await ensureFeed(true);
  if (!feed?.length) return { triggered: 0, direct: 0, total: 0 };

  const urnMap = await getLinkedInUrnMap();
  const seen = new Set();
  let triggered = 0;
  // Hashnode posts sync through a direct API query and open no tab.
  let direct = 0;
  for (const post of feed) {
    if (seen.has(post.post_id)) continue;
    seen.add(post.post_id);

    // Drop a stale tracking entry whose tab is already gone so the post can be
    // re-swept; skip one whose tab is still live (a sweep already in progress).
    const existing = ACTIVE_SCRAPE_TABS.get(post.post_id);
    if (existing) {
      try {
        await chrome.tabs.get(existing.tabId);
        continue;
      } catch {
        clearTimeout(existing.timeoutHandle);
        ACTIVE_SCRAPE_TABS.delete(post.post_id);
      }
    }
    // Checked before scrapeUrlForPost, which starts a Hashnode direct sync:
    // a post already queued or opening is left to that scrape.
    if (isScrapePending(post.post_id)) continue;

    if (post.platform === "hashnode") direct += 1;
    const url = await scrapeUrlForPost(post, urnMap);
    if (!url) continue;

    // Bypass the 5-min recent-scrape guard so an explicit full sync always runs.
    RECENT_AUTO_SCRAPES.delete(post.post_id);

    syncQueue.push({ post, url });
    triggered += 1;
  }

  pumpSyncQueue();
  return { triggered, direct, total: feed.length };
}

async function closeBackgroundScrapeTab(postId, ok = true) {
  const info = ACTIVE_SCRAPE_TABS.get(postId);
  if (!info) return;
  ACTIVE_SCRAPE_TABS.delete(postId);
  clearTimeout(info.timeoutHandle);
  // Callers sync before closing and pass whether the write succeeded.
  void sweepPostDone(postId, ok);
  try {
    const t = await chrome.tabs.get(info.tabId);
    // If the user clicked into the tab while we were scraping, leave it
    // open — they likely want to read the analytics view themselves.
    if (!t.active) chrome.tabs.remove(info.tabId).catch(() => {});
  } catch {
    /* tab already closed */
  }
  // A scrape tab just closed — start the next queued sync scrape, if any.
  pumpSyncQueue();
}

// ---- campaign sweeps ------------------------------------------------------
//
// A sweep scrapes one campaign's posts through the syncQueue pipeline above and
// ends with one POST sweep-complete. Two things start sweeps: a pending
// "Refresh stats" request from a sponsor report (arrives in the working set) and
// the scheduled auto sweep. Posts leave the pipeline through
// closeBackgroundScrapeTab (synced or write failed), the tab timeout, a failed
// tab open, or the Hashnode direct sync; each calls sweepPostDone with whether
// the stats reached the API. A sweep with failures reports in as partial, so
// the server keeps a pending request and a later tick retries.
// In-flight state is persisted so a killed worker can resume it (restoreSweeps),
// and every sweep has a deadline so a lost one still completes on a later tick.

const SWEEPS_KEY = "booked_sweeps";
const LAST_DAILY_SWEEP_KEY = "booked_last_daily_sweep";
const SWEEP_ATTEMPTS_KEY = "booked_sweep_attempts"; // campaignId -> partial results so far
const sweeps = createSweepTracker({ maxConcurrent: MAX_CONCURRENT_SCRAPE_TABS });
let sweepsRestored = null;

function persistSweeps() {
  return chrome.storage.local
    .set({ [SWEEPS_KEY]: sweeps.snapshot() })
    .catch((err) => console.warn("[booked] sweep persist failed:", err));
}

// Posts already in the tab pipeline: a live scrape tab or a queued entry. A
// sweep joins them instead of opening a second tab.
function busyPostIds() {
  return new Set([
    ...ACTIVE_SCRAPE_TABS.keys(),
    ...OPENING_SCRAPE_POSTS,
    ...syncQueue.map((q) => q.post.post_id),
  ]);
}

// Report the sweep finished. The tracker hands out each campaign once, so the
// sweep-complete call is made once per sweep. A sweep with failed posts reports
// as partial: the server keeps the pending request, it reappears in the next
// working set, and the failed posts are swept again. After
// MAX_REQUESTED_SWEEP_ATTEMPTS partial results a requested sweep reports
// complete anyway. If the call itself fails, the request also reappears.
async function finishSweep(campaignId, { notify = true } = {}) {
  const source = sweeps.source(campaignId);
  const failedCount = sweeps.failedPostIds(campaignId).length;
  if (!sweeps.finish(campaignId)) return;
  await persistSweeps();
  if (!notify) return;
  const store = (await chrome.storage.local.get(SWEEP_ATTEMPTS_KEY))[SWEEP_ATTEMPTS_KEY] || {};
  const { partial, attempts } = sweepCompletion({
    source,
    failedCount,
    attempts: store[campaignId] || 0,
  });
  if (source === "requested" || !partial) {
    if (attempts) store[campaignId] = attempts;
    else delete store[campaignId];
    await chrome.storage.local.set({ [SWEEP_ATTEMPTS_KEY]: store });
  }
  if (failedCount) {
    console.warn("[booked] sweep finished with failed posts:", campaignId, failedCount, { partial });
  }
  try {
    await completeSweep(campaignId, { partial });
  } catch (err) {
    console.warn("[booked] sweep-complete failed:", campaignId, String(err?.message || err));
  }
}

async function sweepPostDone(postId, ok = true) {
  await restoreSweeps();
  const drained = sweeps.markDone(postId, ok);
  // Persist every outcome so a restart does not forget a failure.
  await persistSweeps();
  for (const campaignId of drained) await finishSweep(campaignId);
}

// Work out how a sweep reaches one post, without starting anything:
//   direct  Hashnode, synced by a GraphQL query with no tab
//   joined  already has a scrape tab open or queued; the sweep waits on it
//   tab     needs a scrape tab at `url`
//   none    cannot be scraped (e.g. an unresolved LinkedIn slug)
async function planSweepPost(post, urnMap, busy) {
  // Checked first: a Hashnode post can already have a dashboard tab in the
  // scrape pipeline from an earlier fallback.
  if (busy.has(post.post_id)) return { post, kind: "joined" };
  if (post.platform === "hashnode") return { post, kind: "direct" };
  const url = await scrapeUrlForPost(post, urnMap);
  return url ? { post, kind: "tab", url } : { post, kind: "none" };
}

// Start the planned work. Call only after the sweep is sealed, so no post can
// finish ahead of being tracked.
function dispatchSweepPlans(plans) {
  for (const plan of plans) {
    const postId = plan.post.post_id;
    if (plan.kind === "direct") {
      void syncHashnodeDirect(plan.post).then((ok) => {
        if (ok !== "tab") void sweepPostDone(postId, ok);
      });
    } else if (plan.kind === "tab") {
      // Bypass the 5-min recent-scrape guard so a sweep always runs.
      RECENT_AUTO_SCRAPES.delete(postId);
      syncQueue.push({ post: plan.post, url: plan.url });
    } else if (plan.kind === "none") {
      void sweepPostDone(postId, false);
    }
    // "joined": the existing tab or queue entry reports through the same hooks.
  }
  pumpSyncQueue();
}

// Begin a sweep for `posts` of one campaign. Returns false if a sweep for the
// campaign is already in flight. Every post is tracked: Hashnode through its
// direct sync, posts already being scraped by joining them, and posts that
// cannot be scraped as failures.
async function startSweep(campaignId, posts, source) {
  if (!sweeps.begin(campaignId, source)) return false;
  if (!posts.length) {
    // Nothing to scrape. A requested sweep still reports in so the server
    // clears the request; a scheduled one has nothing to report.
    await finishSweep(campaignId, { notify: source === "requested" });
    return true;
  }
  const urnMap = await getLinkedInUrnMap();
  const busy = busyPostIds();
  const plans = [];
  for (const post of posts) plans.push(await planSweepPost(post, urnMap, busy));
  // Seal before dispatching so no post can finish ahead of being tracked.
  sweeps.seal(campaignId, plans.map((p) => p.post.post_id));
  await persistSweeps();
  dispatchSweepPlans(plans);
  return true;
}

async function processRefreshRequests(rawRequests) {
  await restoreSweeps();
  for (const request of normalizeRefreshRequests(rawRequests)) {
    if (sweeps.has(request.campaign_id)) continue;
    const posts = selectRequestedPosts(feed, request);
    await startSweep(request.campaign_id, posts, "requested");
  }
}

async function maybeRunDailySweep() {
  const cfg = await getConfig();
  if (!isConfigured(cfg) || !(await isPaired()) || !feed?.length) return;
  const lastRunAt = (await chrome.storage.local.get(LAST_DAILY_SWEEP_KEY))[LAST_DAILY_SWEEP_KEY];
  const intervalHours = sweepIntervalHours(cfg);
  if (!isScheduledSweepDue({ intervalHours, lastRunAt })) return;
  // Stamp first so overlapping ticks cannot start a second sweep.
  await chrome.storage.local.set({ [LAST_DAILY_SWEEP_KEY]: Date.now() });
  await restoreSweeps();
  const byCampaign = selectScheduledPosts(feed, Date.now(), {
    intervalHours,
    skipCampaignIds: new Set(sweeps.campaignIds()),
  });
  for (const [campaignId, posts] of byCampaign) {
    await startSweep(campaignId, posts, "daily");
  }
}

// Load sweeps persisted by a previous worker life, once. The old in-memory queue
// is gone, so requeue each restored sweep's pending posts from the cached feed.
// Posts that are no longer in the feed count as done.
function restoreSweeps() {
  sweepsRestored ??= (async () => {
    const saved = (await chrome.storage.local.get(SWEEPS_KEY))[SWEEPS_KEY];
    const restored = sweeps.restore(saved);
    if (!restored.length) return;
    if (!feed) await loadFeedFromStorage();
    const urnMap = await getLinkedInUrnMap();
    const busy = busyPostIds();
    const plans = [];
    for (const campaignId of restored) {
      for (const postId of sweeps.pendingPostIds(campaignId)) {
        const post = feed?.find((p) => p.post_id === postId);
        // A post that left the feed has nothing left to sync.
        if (!post) sweeps.markDone(postId);
        else plans.push(await planSweepPost(post, urnMap, busy));
      }
    }
    dispatchSweepPlans(plans);
    for (const campaignId of restored) {
      if (sweeps.has(campaignId) && sweeps.pendingPostIds(campaignId).length === 0) {
        await finishSweep(campaignId);
      }
    }
  })();
  return sweepsRestored;
}

// Alarm/startup tick: heal lost sweeps, then run the daily sweep if due.
async function runSweepTick() {
  await restoreSweeps();
  for (const campaignId of sweeps.overdue()) {
    console.warn("[booked] sweep overdue, completing:", campaignId);
    await finishSweep(campaignId);
  }
  await maybeRunDailySweep();
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  void maybeAutoScrape(tab?.url);
  void maybeFillHashnodeDraft(tabId, tab?.url).catch((err) => console.warn("[booked] hashnode draft:", err));
});

// ---- Hashnode draft ---------------------------------------------------------
//
// The dashboard hands over a post's Hashnode version; the worker opens
// Hashnode's new-draft page in a foreground tab and fills it in once the
// editor has loaded. The draft waits in session storage, keyed by its tab,
// because the shortcut redirects before it lands on the editor and the worker
// can be suspended in between.

async function openHashnodeDraft(raw, sender) {
  if (!(await fromDashboard(sender))) return { error: "Drafts can only be started from Booked." };
  const draft = sanitizeDraft(raw);
  if (!draft) return { error: "The post has no title or no body to fill in." };
  const tab = await chrome.tabs.create({ url: HASHNODE_NEW_DRAFT_URL, active: true });
  await chrome.storage.session.set({ [draftKey(tab.id)]: { draft, at: Date.now() } });
  return { ok: true };
}

// Only the dashboard may start a draft. Every other page the extension runs on
// is somebody else's site.
async function fromDashboard(sender) {
  let origin;
  try {
    origin = new URL(sender?.tab?.url || sender?.url || "").origin;
  } catch {
    return false;
  }
  const cfg = await getConfig();
  let configured = null;
  try {
    configured = new URL(cfg.dashboardBaseUrl).origin;
  } catch {
    /* unpacked dev build: no dashboard URL baked in */
  }
  return origin === (configured || "https://booked.readysetcloud.io");
}

async function maybeFillHashnodeDraft(tabId, url) {
  const key = draftKey(tabId);
  const pending = (await chrome.storage.session.get(key))[key];
  if (!pending) return;
  if (Date.now() - pending.at > DRAFT_TTL_MS) {
    await chrome.storage.session.remove(key);
    return;
  }
  if (!isHashnodeAppUrl(url)) return;
  // Runs once per page load. The filler ignores a second call in the same
  // page, and a redirect to the real editor URL starts it again there.
  await chrome.scripting.executeScript({ target: { tabId }, func: fillHashnodeDraft, args: [pending.draft] });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  void chrome.storage.session.remove(draftKey(tabId));
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg?.type) {
    case "booked:hashnodeDraft":
      openHashnodeDraft(msg.draft, _sender)
        .then(sendResponse)
        .catch((err) => sendResponse({ error: String(err?.message || err) }));
      return true;
    case "booked:hashnodeDraftDone":
      // Filled, or given up on. Either way this tab is finished.
      if (_sender?.tab?.id != null) void chrome.storage.session.remove(draftKey(_sender.tab.id));
      return false;
    case "booked:captured":
      handleCaptured(msg).catch((err) => console.warn("[booked]", err));
      return false;
    case "booked:scraped":
      handleScraped(msg).catch((err) => console.warn("[booked]", err));
      return false;
    case "booked:resolvedPost":
      handleResolvedPost(msg).catch((err) => console.warn("[booked]", err));
      return false;
    case "booked:status":
      buildStatus().then(sendResponse);
      return true;
    case "booked:refreshStale":
      refreshStaleForCampaign(msg.campaignId)
        .then(sendResponse)
        .catch((err) => sendResponse({ error: String(err?.message || err) }));
      return true;
    case "booked:syncAll":
      syncAllContent()
        .then(sendResponse)
        .catch((err) => sendResponse({ error: String(err?.message || err) }));
      return true;
    case "booked:refreshFeed":
      ensureFeed(true)
        .then(() => buildStatus())
        .then(sendResponse);
      return true;
    case "booked:radarFeeds":
      listRadarFeeds()
        .then((feeds) => sendResponse({ feeds }))
        .catch((err) => sendResponse({ error: String(err?.message || err) }));
      return true;
    case "booked:addRadarFeed":
      addRadarFeed(msg.url, msg.title)
        .then((feed) => sendResponse({ ok: true, feed }))
        .catch((err) => sendResponse({ error: String(err?.message || err) }));
      return true;
    case "booked:pair":
      setPairingToken(msg.token)
        .then(() => ensureFeed(true))
        .then(() => buildStatus())
        .then(sendResponse)
        .catch((err) => sendResponse({ error: String(err?.message || err) }));
      return true;
    case "booked:unpair":
      clearPairing()
        .then(() => {
          feed = null;
          crossPostLinks = [];
          syncedThisSession = 0;
          updateBadge();
        })
        .then(() => buildStatus())
        .then(sendResponse);
      return true;
    default:
      return false;
  }
});

// ---- lifecycle ------------------------------------------------------------

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FEED_ALARM) {
    void ensureFeed(true)
      .then(() => runSweepTick())
      .catch((err) => console.warn("[booked] sweep tick failed:", err));
  }
});

async function init() {
  await loadFeedFromStorage();
  const cfg = await getConfig();
  chrome.alarms.create(FEED_ALARM, { periodInMinutes: cfg.feedRefreshMinutes || 15 });
  updateBadge();
  await ensureFeed();
  // Resume persisted sweeps and run the daily sweep if it is due.
  await runSweepTick().catch((err) => console.warn("[booked] sweep tick failed:", err));
}

chrome.runtime.onInstalled.addListener(() => void init());
chrome.runtime.onStartup.addListener(() => void init());
// Cold-start of the worker outside those events (e.g. first capture event).
void init();
