// Opens a new Hashnode draft in the author's own signed-in tab and fills it in
// from a Booked post. Hashnode's publishing API needs a paid plan, so this is
// the path for everyone else: the dashboard hands over the post's Hashnode
// version, the worker opens the editor, and fillHashnodeDraft runs in that tab.
//
// It stops at a filled-in draft. The author sets the original URL and tags
// from the panel it shows, and publishes.

// Hashnode's own shortcut to a new draft.
export const HASHNODE_NEW_DRAFT_URL = "https://hn.new";

// A draft waits for its tab this long. Past it, a reload of that tab is just
// the author browsing, and must not be filled.
export const DRAFT_TTL_MS = 2 * 60 * 1000;

const MAX_BODY = 500_000;
const text = (v, max) => (typeof v === "string" && v.trim() ? v.slice(0, max) : null);

// The dashboard's message, reduced to the fields the filler uses. Returns null
// when there is nothing to fill.
export function sanitizeDraft(raw) {
  if (!raw || typeof raw !== "object") return null;
  const body = text(raw.body, MAX_BODY);
  const title = text(raw.title, 500);
  if (!body || !title) return null;
  let canonicalUrl = text(raw.canonicalUrl, 2000);
  if (canonicalUrl && !/^https?:\/\//i.test(canonicalUrl)) canonicalUrl = null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t) => typeof t === "string" && t.trim()).slice(0, 20).map((t) => t.slice(0, 60))
    : [];
  return { title, subtitle: text(raw.subtitle, 500), body, tags, canonicalUrl };
}

// The editor lives on hashnode.com. Publication blogs (*.hashnode.dev) and
// anything else the shortcut might bounce through are left alone.
export function isHashnodeAppUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "hashnode.com" || u.hostname.endsWith(".hashnode.com"));
  } catch {
    return false;
  }
}

export const draftKey = (tabId) => `hashnode_draft_${tabId}`;

// Opens the new-draft tab and leaves the draft waiting for it. `api` is the
// `chrome` object, passed in so the ordering below can be tested.
export async function startHashnodeDraft(api, draft, now = Date.now()) {
  const tab = await api.tabs.create({ url: HASHNODE_NEW_DRAFT_URL, active: true });
  await api.storage.session.set({ [draftKey(tab.id)]: { draft, at: now } });
  // The tab can finish loading before the draft is stored. Its "complete"
  // event then found nothing, and there may never be another, so look at where
  // the tab is now. The filler ignores a second call in the same page.
  const current = await api.tabs.get(tab.id).catch(() => null);
  if (current?.status === "complete") await fillPendingHashnodeDraft(api, tab.id, current.url, now);
  return tab.id;
}

// Fills the tab if a draft is waiting for it and it is showing Hashnode.
// Called on every completed load of any tab, and once after the draft is stored.
export async function fillPendingHashnodeDraft(api, tabId, url, now = Date.now()) {
  const key = draftKey(tabId);
  const pending = (await api.storage.session.get(key))[key];
  if (!pending) return false;
  if (now - pending.at > DRAFT_TTL_MS) {
    await api.storage.session.remove(key);
    return false;
  }
  if (!isHashnodeAppUrl(url)) return false;
  // Runs once per page load. A redirect to the real editor URL starts it again there.
  await api.scripting.executeScript({ target: { tabId }, func: fillHashnodeDraft, args: [pending.draft] });
  return true;
}

// Runs inside the Hashnode tab via chrome.scripting.executeScript, so it must
// be self-contained: no imports, no references outside its own body.
//
// The editor's markup is not a contract, so every field is found by what an
// author would see (placeholder, label), nothing is overwritten, and whatever
// could not be filled is said plainly in the panel with the post one paste away.
export function fillHashnodeDraft(draft) {
  if (window.__bookedHashnodeDraft) return;
  window.__bookedHashnodeDraft = true;

  // Keep looking for as long as the worker would still hand this draft over:
  // the shortcut can land on a sign-in page or the drafts list first.
  const WAIT_MS = 110000;
  const HINT_MS = 12000;
  let hinted = false;
  const state = { title: "waiting", subtitle: draft.subtitle ? "waiting" : "none", body: "waiting" };
  const label = (el) =>
    [el.getAttribute("placeholder"), el.getAttribute("data-placeholder"), el.getAttribute("aria-label")]
      .filter(Boolean).join(" ").toLowerCase();
  const visible = (el) => el.getClientRects().length > 0;
  const content = (el) => ("value" in el && typeof el.value === "string" ? el.value : el.textContent || "").trim();

  function fields() {
    return [...document.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"]')]
      .filter((el) => visible(el) && !el.closest("[data-booked-panel]"));
  }
  function findTitle() {
    return fields().find((el) => /title/.test(label(el)) && !/subtitle/.test(label(el))) || null;
  }
  function findSubtitle() {
    return fields().find((el) => /subtitle/.test(label(el))) || null;
  }
  function findBody(title) {
    const all = fields().filter((el) => el !== title && !/title/.test(label(el)));
    const rich = all.find((el) => el.matches(".ProseMirror, .tiptap, [data-lexical-editor], [role='textbox'][contenteditable='true']"));
    if (rich) return rich;
    const md = all.find((el) => el.tagName === "TEXTAREA" && /markdown|story|write|content/.test(label(el)));
    if (md) return md;
    // The biggest editable area on the page is the post body.
    const editable = all.filter((el) => el.isContentEditable || el.tagName === "TEXTAREA");
    editable.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
    return editable[0] || null;
  }

  function setField(el, value) {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      document.execCommand("insertText", false, value);
    }
    return content(el).length > 0;
  }

  // A rich editor turns Markdown into formatted text only on paste, so the
  // body goes in as a paste. If the editor ignores it, plain insertion still
  // leaves the words there.
  async function setBody(el, value) {
    if (el.tagName === "TEXTAREA") return setField(el, value);
    el.focus();
    try {
      const data = new DataTransfer();
      data.setData("text/plain", value);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    } catch {
      /* fall through to plain insertion */
    }
    await new Promise((r) => setTimeout(r, 400));
    if (content(el).length > 0) return true;
    el.focus();
    document.execCommand("insertText", false, value);
    return content(el).length > 0;
  }

  // ---- panel ----------------------------------------------------------------

  const host = document.createElement("div");
  host.setAttribute("data-booked-panel", "1");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;";
  const root = host.attachShadow({ mode: "open" });
  const box = document.createElement("div");
  box.style.cssText =
    "width:320px;font:13px/1.45 system-ui,sans-serif;color:#0f172a;background:#fff;border:1px solid #cbd5e1;" +
    "border-radius:10px;box-shadow:0 8px 24px rgba(15,23,42,.18);padding:12px 14px;";
  root.appendChild(box);
  document.documentElement.appendChild(host);

  function el(tag, textContent, css) {
    const n = document.createElement(tag);
    if (textContent) n.textContent = textContent;
    if (css) n.style.cssText = css;
    return n;
  }
  function button(textContent, onClick) {
    const b = el("button", textContent,
      "font:inherit;padding:3px 8px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;cursor:pointer;");
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }
  function copyButton(textContent, value) {
    const b = button(textContent, async () => {
      try {
        await navigator.clipboard.writeText(value);
        b.textContent = "Copied ✓";
      } catch {
        b.textContent = "Copy failed";
      }
      setTimeout(() => { b.textContent = textContent; }, 1500);
    });
    return b;
  }

  // Structure only, never the post: what the editable fields and buttons are
  // called, so Booked's selectors can be fixed when Hashnode changes its editor.
  function pageDetails() {
    const rows = [...document.querySelectorAll('input, textarea, [contenteditable="true"], button')]
      .filter((n) => visible(n) && !n.closest("[data-booked-panel]"))
      .slice(0, 80)
      .map((n) => ({
        tag: n.tagName.toLowerCase(),
        type: n.getAttribute("type"),
        role: n.getAttribute("role"),
        placeholder: n.getAttribute("placeholder") || n.getAttribute("data-placeholder"),
        aria: n.getAttribute("aria-label"),
        testid: n.getAttribute("data-testid"),
        classes: [...n.classList].slice(0, 6).join(" "),
        text: n.tagName === "BUTTON" ? (n.textContent || "").trim().slice(0, 30) : undefined,
      }));
    return JSON.stringify({ path: location.pathname.replace(/[0-9a-f]{12,}/gi, ":id"), state, fields: rows }, null, 1);
  }

  const WORDS = {
    waiting: "looking for it…",
    filled: "filled in ✓",
    kept: "already had text, left alone",
    failed: "not filled",
  };
  function render(done) {
    box.replaceChildren();
    box.appendChild(el("div", "Booked draft", "font-weight:600;margin-bottom:6px;"));
    for (const [name, key] of [["Title", "title"], ["Subtitle", "subtitle"], ["Post", "body"]]) {
      if (state[key] === "none") continue;
      box.appendChild(el("div", `${name}: ${WORDS[state[key]]}`));
    }
    if (!done && hinted) {
      box.appendChild(el("div",
        "No editor on this page yet. Sign in if asked, or start a new draft, and this fills it in.",
        "margin-top:6px;color:#b45309;"));
    }
    if (done && state.body !== "filled") {
      box.appendChild(el("div",
        state.body === "kept"
          ? "This draft already has a post in it. Start a new draft to use this one."
          : "Click into the post and paste. If you are signed out, sign in and try again from Booked.",
        "margin-top:6px;color:#b45309;"));
    }
    if (done && state.body === "filled") {
      box.appendChild(el("div", "If the post shows raw Markdown, clear it and paste instead.", "margin-top:6px;color:#475569;"));
    }

    const actions = el("div", null, "display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;");
    actions.appendChild(copyButton("Copy post", draft.body));
    if (draft.canonicalUrl) actions.appendChild(copyButton("Copy original URL", draft.canonicalUrl));
    if (draft.tags.length) actions.appendChild(copyButton("Copy tags", draft.tags.join(", ")));
    box.appendChild(actions);

    if (done) {
      box.appendChild(el("div",
        draft.canonicalUrl
          ? "Before you publish, set the original URL and tags in the post settings."
          : "Before you publish, set the tags in the post settings.",
        "margin-top:8px;color:#475569;"));
      const foot = el("div", null, "display:flex;gap:6px;margin-top:8px;");
      if (state.title !== "filled" || state.body !== "filled") {
        foot.appendChild(copyButton("Copy page details for Booked", pageDetails()));
      }
      foot.appendChild(button("Close", () => host.remove()));
      box.appendChild(foot);
    }
  }
  render(false);

  // ---- fill -----------------------------------------------------------------

  async function fillSubtitle() {
    if (state.subtitle !== "waiting") return;
    let field = findSubtitle();
    if (!field) {
      const add = [...document.querySelectorAll("button")]
        .find((b) => visible(b) && /add subtitle/i.test(b.textContent || ""));
      if (add) {
        add.click();
        await new Promise((r) => setTimeout(r, 300));
        field = findSubtitle();
      }
    }
    if (!field) return;
    state.subtitle = content(field) ? "kept" : setField(field, draft.subtitle) ? "filled" : "failed";
  }

  const started = Date.now();
  async function attempt() {
    const title = findTitle();
    const body = title ? findBody(title) : null;
    if (title && body) {
      // Never write over a draft that already holds something.
      state.title = content(title) ? "kept" : setField(title, draft.title) ? "filled" : "failed";
      await fillSubtitle();
      state.body = content(body) ? "kept" : (await setBody(body, draft.body)) ? "filled" : "failed";
      return finish();
    }
    if (Date.now() - started > WAIT_MS) return finish();
    if (!hinted && Date.now() - started > HINT_MS) {
      hinted = true;
      render(false);
    }
    setTimeout(() => void attempt(), 500);
  }
  function finish() {
    for (const key of ["title", "subtitle", "body"]) if (state[key] === "waiting") state[key] = "failed";
    render(true);
    try {
      chrome.runtime.sendMessage({ type: "booked:hashnodeDraftDone", state });
    } catch {
      /* worker asleep; the pending draft expires on its own */
    }
  }
  void attempt();
}
