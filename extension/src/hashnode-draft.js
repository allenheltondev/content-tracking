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

// The path of the editor for one draft: hashnode.com/draft/{id}. The filler
// writes nowhere else. The drafts list, the dashboard, settings and sign-in
// pages all have fields of their own, and a draft handed over must never land
// in one of them.
export const HASHNODE_EDITOR_PATH = "^/drafts?/[A-Za-z0-9_-]{6,}/?$";

export function isHashnodeEditorPath(pathname) {
  return typeof pathname === "string" && new RegExp(HASHNODE_EDITOR_PATH).test(pathname);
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
  // A load that is not the editor (sign-in, the drafts list) is a detour. The
  // editor reached after one may be a draft the author picked, so from then on
  // the filler asks before it writes. Remembered here because the next page is
  // a new load with no memory of this one.
  const detoured = Boolean(pending.detoured) || !isHashnodeEditorPath(new URL(url).pathname);
  if (detoured && !pending.detoured) await api.storage.session.set({ [key]: { ...pending, detoured: true } });
  // Runs once per page load. A redirect to the real editor URL starts it again there.
  await api.scripting.executeScript({
    target: { tabId },
    func: fillHashnodeDraft,
    args: [pending.draft, HASHNODE_EDITOR_PATH, detoured],
  });
  return true;
}

// Runs inside the Hashnode tab via chrome.scripting.executeScript, so it must
// be self-contained: no imports, no references outside its own body.
//
// It writes only into a draft's editor, and only into one that is empty:
//   - the page's path must be a draft editor (`editorPath`);
//   - the title is found by its placeholder or label, and the post must be a
//     recognisable editor inside the same region of the page as that title;
//   - if either already holds text, nothing at all is written.
//   - if the tab reached the editor by way of another page (`detoured`, or seen
//     here), the editor may be a draft the author picked, not the new one, so
//     it asks first and writes only when the author presses "Fill this draft";
//   - the page is checked again after the subtitle step, before the post goes in.
// Anywhere else, and whenever a field is not found, it writes nothing and the
// panel offers the post to paste by hand.
export function fillHashnodeDraft(draft, editorPath, detoured = false) {
  if (window.__bookedHashnodeDraft) return;
  window.__bookedHashnodeDraft = true;

  const editorRoute = new RegExp(editorPath);
  const onEditor = () => editorRoute.test(location.pathname);

  // Keep looking for as long as the worker would still hand this draft over:
  // the shortcut can land on a sign-in page or the drafts list first.
  const WAIT_MS = 110000;
  const HINT_MS = 12000;
  let hinted = false;
  let askFirst = Boolean(detoured);
  let asking = false;
  let confirmed = false;
  const state = { title: "waiting", subtitle: draft.subtitle ? "waiting" : "none", body: "waiting" };
  const label = (el) =>
    [el.getAttribute("placeholder"), el.getAttribute("data-placeholder"), el.getAttribute("aria-label")]
      .filter(Boolean).join(" ").toLowerCase();
  const visible = (el) => el.getClientRects().length > 0;
  const content = (el) => ("value" in el && typeof el.value === "string" ? el.value : el.textContent || "").trim();

  function fields(root) {
    return [...root.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"]')]
      .filter((el) => visible(el) && !el.closest("[data-booked-panel]"));
  }
  function findTitle() {
    return fields(document).find((el) => /title/.test(label(el)) && !/subtitle/.test(label(el))) || null;
  }
  // The part of the page the editor lives in. Everything else is looked for
  // inside it, so a search box or comment field elsewhere is never a candidate.
  function editorOf(title) {
    return title.closest("main, form, article, [role='main']") || title.parentElement;
  }
  function findSubtitle(root) {
    return fields(root).find((el) => /subtitle/.test(label(el))) || null;
  }
  // Only a field that is recognisably a post editor. There is no "biggest box
  // on the page" guess: an unrecognised editor is left for the author to paste into.
  function findBody(root, title) {
    const all = fields(root).filter((el) => el !== title && !/title/.test(label(el)));
    return all.find((el) => el.matches(".ProseMirror, .tiptap, [data-lexical-editor], [role='textbox'][contenteditable='true']"))
      || all.find((el) => el.tagName === "TEXTAREA" && /markdown|story|write|content/.test(label(el)))
      || null;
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
    if (!done && asking) {
      box.appendChild(el("div",
        "This tab went through another page first. Check this is the new draft, then fill it.",
        "margin-top:6px;color:#b45309;"));
      const go = button("Fill this draft", () => {
        confirmed = true;
        void attempt();
      });
      go.style.cssText += "margin-top:6px;background:#0f172a;color:#fff;border-color:#0f172a;";
      box.appendChild(go);
    } else if (!done && hinted) {
      box.appendChild(el("div",
        "This page is not a new draft, so nothing was written. Sign in if asked, or start a new draft, and this fills it in.",
        "margin-top:6px;color:#b45309;"));
    }
    if (done && state.body !== "filled") {
      box.appendChild(el("div",
        state.body === "kept"
          ? "This draft already has text in it, so nothing was written. Start a new draft to use this one."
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

  async function fillSubtitle(root) {
    if (state.subtitle !== "waiting") return;
    let field = findSubtitle(root);
    if (!field) {
      const add = [...root.querySelectorAll("button")]
        .find((b) => visible(b) && /add subtitle/i.test(b.textContent || ""));
      if (add) {
        add.click();
        await new Promise((r) => setTimeout(r, 300));
        field = findSubtitle(root);
      }
    }
    if (!field) return;
    state.subtitle = content(field) ? "kept" : setField(field, draft.subtitle) ? "filled" : "failed";
  }

  // The draft's title and post fields, when this page is an editor with both.
  function target() {
    if (!onEditor()) return null;
    const title = findTitle();
    const root = title ? editorOf(title) : null;
    const body = root ? findBody(root, title) : null;
    return title && body ? { title, root, body } : null;
  }

  async function fill({ title, root, body }) {
    state.title = setField(title, draft.title) ? "filled" : "failed";
    const written = content(title);
    const path = location.pathname;
    await fillSubtitle(root);
    // The subtitle step waits on the page. Make sure it is still the same
    // empty draft before the post goes in.
    const now = target();
    if (!now || location.pathname !== path || now.title !== title || now.body !== body || content(title) !== written || content(body)) {
      state.body = "failed";
      return finish();
    }
    state.body = (await setBody(body, draft.body)) ? "filled" : "failed";
    return finish();
  }

  const started = Date.now();
  let running = false;
  let timer = null;
  async function attempt() {
    if (running || finished) return;
    clearTimeout(timer);
    // Off the editor route nothing is even looked for. The author may still be
    // signing in, or the app may be about to route to the new draft. Having
    // been somewhere else first is itself a detour.
    if (!onEditor()) askFirst = true;
    const found = target();
    if (found) {
      // A draft that holds anything is somebody's work. Leave all of it alone.
      if (content(found.title) || content(found.body)) {
        state.title = "kept";
        state.body = "kept";
        if (state.subtitle === "waiting") state.subtitle = "kept";
        return finish();
      }
      if (!askFirst || confirmed) {
        running = true;
        return fill(found);
      }
    }
    if (Date.now() - started > WAIT_MS) return finish();
    const ask = Boolean(found);
    const hint = !hinted && Date.now() - started > HINT_MS;
    if (ask !== asking || hint) {
      asking = ask;
      hinted = hinted || hint;
      render(false);
    }
    timer = setTimeout(() => void attempt(), 500);
  }
  let finished = false;
  function finish() {
    finished = true;
    asking = false;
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
