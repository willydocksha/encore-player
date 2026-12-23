// shared helpers: dom, storage, api, toasts, dialogs, menus, routing, server status, media bus

export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];

export function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

export function setIcon(button, name) {
  button.querySelector("use")?.setAttribute("href", `#i-${name}`);
}

// settings shared between the online site and the encore app (sync.js); the rest stays per page
export const SYNC_KEYS = ["lp-playlist", "lp-index", "lp-name", "lp-repeat", "lp-shuffle", "lp-autonext", "lp-rate", "lp-playlists", "lp-active-saved",
  "bass-mixer", "bass-part", "bd-mode", "bd-awake", "bd-names", "nav-folded", "tour-done", "tour-seen", "pitch-progress", "pitch-level", "metro-songs"];

export const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) {
    try {
      const json = JSON.stringify(v);
      if (localStorage.getItem(k) === json) return; // unchanged: nothing to sync
      localStorage.setItem(k, json);
      if (SYNC_KEYS.includes(k)) {
        // when it changed, so the newest write wins across pages. writes while the page boots are
        // just defaults being saved, they must not beat what the other page saved
        const times = JSON.parse(localStorage.getItem("sync-times") || "{}");
        times[k] = store.booting ? times[k] || 1 : Date.now();
        localStorage.setItem("sync-times", JSON.stringify(times));
        store.onSync?.();
      }
    } catch {}
  },
  onSync: null,
  booting: true, // main.js clears it once the page is ready
};

// whether a single-line element's text is wider than its box (scrollWidth rounds away sub-pixel overflow)
export function textOverflows(e) {
  const r = document.createRange();
  r.selectNodeContents(e);
  const cs = getComputedStyle(e);
  // fractional box width: clientWidth is rounded, which hides a sub-pixel squeeze
  const side = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"].reduce((a, k) => a + parseFloat(cs[k]), 0);
  return r.getBoundingClientRect().width > e.getBoundingClientRect().width - side;
}
export const fmtTime = (t) => {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : m) + ":" + String(s).padStart(2, "0");
};

export const fmtDate = (sec) => new Intl.DateTimeFormat("id-ID", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
}).format(new Date(sec * 1000));

export const fmtAgo = (sec) => {
  const m = Math.round((Date.now() / 1000 - sec) / 60);
  if (m < 1) return "baru saja";
  if (m < 60) return `${m} mnt lalu`;
  if (m < 60 * 24) return `${Math.round(m / 60)} jam lalu`;
  return `${Math.round(m / 1440)} hari lalu`;
};

export async function api(path, opts) {
  const r = await fetch(path.startsWith("/api/") ? server.url(path) : path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch {}
    throw new Error(msg);
  }
  return r.json();
}

// ------------------------------------------------------------------ link parsing (shared by both sections)

function parseT(t) {
  if (/^\d+$/.test(t)) return +t;
  const m = t.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

// youtube / google drive link -> {type: "yt"|"drive", id, start}
export function parseLink(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  const h = u.hostname.replace(/^(www|m|music)\./, "");
  const t = u.searchParams.get("t") || u.searchParams.get("start");
  const start = t ? parseT(t) : 0;
  if (h === "youtu.be") { const id = u.pathname.slice(1).split("/")[0]; return id ? { type: "yt", id, start } : null; }
  if (h.endsWith("youtube.com")) {
    let id = u.searchParams.get("v");
    const m = u.pathname.match(/\/(shorts|embed|live|v)\/([\w-]{6,})/);
    if (!id && m) id = m[2];
    return id ? { type: "yt", id, start } : null;
  }
  if (/(^|\.)(drive|docs)\.google\.com$/.test(h) || h === "drive.usercontent.google.com") {
    const m = u.pathname.match(/\/d\/([\w-]{10,})/);
    let id = m ? m[1] : u.searchParams.get("id");
    // old files (shared before 2021) only open with their resource key: carry it inside the id
    const rk = u.searchParams.get("resourcekey");
    if (id && rk && /^[\w-]+$/.test(rk)) id = `${id}.${rk}`;
    return id ? { type: "drive", id, start: 0 } : null;
  }
  return null;
}

// ------------------------------------------------------------------ toasts

export function toast(text, { action, onAction, error = false, ms = 5000 } = {}) {
  const t = el("div", "toast" + (error ? " error" : ""));
  t.append(el("span", "toast-text", text));
  if (action) {
    const b = el("button", "btn", action);
    b.type = "button";
    b.onclick = () => { onAction?.(); close(); };
    t.append(b);
  }
  $("#toasts").append(t);
  const timer = setTimeout(close, ms);
  function close() {
    clearTimeout(timer);
    t.classList.add("out");
    setTimeout(() => t.remove(), 200);
  }
  return close;
}

// ------------------------------------------------------------------ confirm dialog

export function confirmDialog(title, text, { ok = "OK", danger = false } = {}) {
  const d = $("#confirm");
  $("#confirmTitle").textContent = title;
  $("#confirmText").textContent = text || "";
  $("#confirmText").hidden = !text;
  const okBtn = $("#confirmOk");
  okBtn.textContent = ok;
  okBtn.classList.toggle("danger", danger);
  d.returnValue = "";
  d.showModal();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok"), { once: true }));
}

// ------------------------------------------------------------------ prompt dialog (one line of text)

// resolves the typed text (trimmed, may be empty), or null when cancelled
export function promptDialog(title, value, { text = "", placeholder = "", ok = "Simpan" } = {}) {
  const d = $("#prompt");
  const inp = $("#promptInput");
  $("#promptTitle").textContent = title;
  $("#promptText").textContent = text;
  $("#promptText").hidden = !text;
  $("#promptOk").textContent = ok;
  inp.value = value || "";
  inp.placeholder = placeholder;
  // enter saves (the first button in the form is batal)
  inp.onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); d.close("ok"); } };
  d.returnValue = "";
  d.showModal();
  inp.select();
  return new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue === "ok" ? inp.value.trim() : null), { once: true }));
}

// close dialogs when clicking the backdrop
document.addEventListener("click", (e) => {
  if (e.target instanceof HTMLDialogElement && e.target.open) {
    const r = e.target.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (!inside) e.target.close("cancel");
  }
});

// ------------------------------------------------------------------ popup menu

let openMenu = null;
export function showMenu(anchor, items) {
  closeMenu();
  const m = el("div", "menu");
  m.setAttribute("role", "menu");
  for (const it of items) {
    if (!it) continue;
    const b = it.href ? el("a") : el("button");
    if (it.href) { b.href = it.href; b.target = "_blank"; b.rel = "noopener noreferrer"; }
    else b.type = "button";
    if (it.danger) b.className = "danger";
    if (it.icon) b.append(icon(it.icon));
    b.append(it.label);
    b.addEventListener("click", (e) => { e.stopPropagation(); closeMenu(); it.onClick?.(); });
    m.append(b);
  }
  // a <dialog> paints in the browser's top layer, above anything else appended to body,
  // so a menu opened from inside one must live in that same dialog to be visible/clickable
  (anchor.closest("dialog") || document.body).append(m);
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
  m.style.top = `${r.bottom + h + 8 > window.innerHeight ? r.top - h - 6 : r.bottom + 6}px`;
  openMenu = m;
}
export function closeMenu() { openMenu?.remove(); openMenu = null; }
document.addEventListener("click", closeMenu);
window.addEventListener("resize", closeMenu);
document.addEventListener("scroll", closeMenu, true);

// ------------------------------------------------------------------ breakdown availability
// breakdown runs in the encore app (python server on this computer, see backend/). the web version
// has no /api/health, so there it shows the download page instead.

// the online site (and the dev server on 878x) reaches the app on this computer across origins
export const ONLINE = "https://encore-player.vercel.app";
export const APP = "http://localhost:8765";
export const onlineSite = location.origin === ONLINE || /^878\d$/.test(location.port);
// the oldest app api the online ui can drive (health.ui_api, backend/version.py UI_API)
const MIN_APP_API = 3;

// chrome's local network permission for this page: "granted" | "prompt" | "denied", or null when
// the browser has no such permission (safari, firefox). the name changed between chrome versions
async function localPermission() {
  for (const name of ["loopback-network", "local-network-access", "local-network"]) {
    try { return (await navigator.permissions.query({ name })).state; } catch { /* try the next name */ }
  }
  return null;
}

export const server = {
  bass: false,
  youtube: false,
  analysis: false,
  mode: "web", // "app" inside the encore app, or on the online site once it reached the app
  ai: null,
  version: null, // the app's own version (health.app_version)
  api: 0, // which app endpoints exist (health.ui_api)
  checked: false,
  // where the app's api lives: "" when this page is served by the app, else its localhost address
  base: "",
  // why breakdown is off: "idle" (online, not tried yet), "missing" (no answer), "blocked" (chrome
  // permission denied), "unreachable" (browser without the permission, probably blocking localhost),
  // "outdated" (the app answers but is too old for this ui), "" when it works
  state: "idle",
  tried: false,
  listeners: new Set(),
  url(path) { return this.base + path; },
  // prompt: the visitor asked for it (a click), so chrome may ask for local network access now
  async check({ prompt = false } = {}) {
    let ok = false;
    let state = "idle";
    let base = "";
    let url = "/api/health";
    let wait = 3000;
    let probe = true;
    if (onlineSite) {
      base = APP;
      url = APP + "/api/health";
      // without a click only probe when no prompt can pop up: connected before, or already allowed
      probe = prompt || store.get("sync-app", false) || (await localPermission()) === "granted";
      if (prompt) wait = 30000; // the permission prompt waits for the visitor
      if (prompt) this.tried = true;
    }
    if (probe) {
      try {
        const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(wait) });
        const d = r.ok ? await r.json() : {};
        if (d.app) {
          this.version = d.app_version || null;
          this.api = d.ui_api || 0;
          this.ai = d.ai || null; // the optional ai engine (aimode.js)
          // the app's own page always matches it; the online ui needs a recent enough app
          if (!onlineSite || (d.ui_api || 0) >= MIN_APP_API) { ok = true; state = ""; }
          else state = "outdated";
        }
      } catch { /* web version, or the app was closed */ }
      if (!ok && state !== "outdated") {
        if (!onlineSite) state = "missing";
        else {
          const perm = await localPermission();
          state = perm === "denied" ? "blocked" : perm == null ? "unreachable" : "missing";
        }
      }
    }
    this.base = ok && onlineSite ? base : "";
    this.state = state;
    if (ok && onlineSite && !store.get("sync-app", false)) store.set("sync-app", true); // remembered, so the next visit connects silently
    this.bass = ok;
    this.analysis = ok;
    this.youtube = ok; // the app downloads youtube audio itself
    this.mode = ok ? "app" : "web";
    this.checked = true;
    const s = $("#serverStatus");
    s.classList.toggle("on", ok);
    s.classList.toggle("off", !ok);
    s.classList.toggle("soon", !ok);
    s.querySelector(".server-text").textContent = ok ? `Encore App${this.version ? " " + this.version : ""} tersambung` : "Breakdown ada di Encore App";
    $("#navSoon").hidden = ok;
    $("#quitApp").hidden = !ok;
    document.body.classList.toggle("in-app", ok);
    this.listeners.forEach((fn) => fn(this.bass));
    return this.bass;
  },
  onChange(fn) { this.listeners.add(fn); },
};

// ------------------------------------------------------------------ media bus: only one section plays at a time

const players = new Map();
export const media = {
  register(name, pause) { players.set(name, pause); },
  claim(name) { for (const [n, pause] of players) if (n !== name) pause(); },
};

// ------------------------------------------------------------------ router

const routes = [];
export const router = {
  current: null,
  add(pattern, view, enter) { routes.push({ pattern, view, enter }); },
  go(hash) { location.hash = hash; },
  resolve() {
    const h = location.hash || "#/";
    for (const r of routes) {
      const m = h.match(r.pattern);
      if (!m) continue;
      $$(".view").forEach((v) => { v.hidden = v.dataset.view !== r.view; });
      const section = r.view === "song" ? "bass" : r.view;
      $$(".nav-item[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === section));
      this.current = r.view;
      r.enter?.(...m.slice(1));
      window.scrollTo({ top: 0 });
      return;
    }
    location.hash = "#/";
  },
};
window.addEventListener("hashchange", () => router.resolve());

// ------------------------------------------------------------------ keyboard: one handler per view

const keyHandlers = new Map();
export function onKeys(view, fn) { keyHandlers.set(view, fn); }
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector("dialog[open]") || document.body.classList.contains("touring")) return;
  const t = e.target;
  if (t.matches?.("textarea, input:not([type=range]), select")) return;
  keyHandlers.get(router.current)?.(e);
});

// space is play/pause everywhere: stop it from also pressing whatever button still has focus
// (safari fires the button's click on keyup, so a focused "shortcut" button kept reopening its dialog)
document.addEventListener("keyup", (e) => {
  if (e.key !== " " || document.querySelector("dialog[open]")) return;
  if (e.target.closest?.("button, summary, [role=button]")) e.preventDefault();
});

// a closed dialog hands focus back to the button that opened it; drop it so later keys don't re-press it
document.addEventListener("close", (e) => {
  if (e.target.tagName === "DIALOG") setTimeout(() => document.activeElement?.closest?.("button")?.blur(), 0);
}, true);

// ------------------------------------------------------------------ instant tooltip
// the browser's native title= shows after a long delay and can't be restyled, so every title
// anywhere in the app (now or set later) is swapped for the fast, custom-styled [data-tip] tooltip

function tipify(el) {
  const t = el.getAttribute("title");
  if (t == null) return;
  el.removeAttribute("title");
  el.dataset.tip = t;
  // icon-only elements have no visible text to carry their accessible name, so title's text becomes it
  if (!el.hasAttribute("aria-label") && !el.textContent.trim()) el.setAttribute("aria-label", t);
  // only claim a positioning context if the element doesn't already have one of its own
  if (getComputedStyle(el).position === "static") el.classList.add("has-tip-anchor");
}
document.querySelectorAll("[title]").forEach(tipify);
new MutationObserver((muts) => {
  for (const m of muts) {
    if (m.type === "attributes") tipify(m.target);
    else for (const n of m.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.hasAttribute("title")) tipify(n);
      n.querySelectorAll?.("[title]").forEach(tipify);
    }
  }
}).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["title"] });

// the bubble itself is one element on the page, positioned from the hovered element's box: a bubble
// drawn inside the element would be cut off by scroll boxes (the playlist) and add scrollable space
const bubble = document.createElement("div");
bubble.className = "tip-bubble";
bubble.setAttribute("role", "tooltip");
// a popover lives in the top layer, so the bubble also shows above open dialogs
bubble.popover = "manual";
document.body.append(bubble);
let tipFor = null;

function hideTip() {
  tipFor = null;
  bubble.classList.remove("on");
  try { bubble.hidePopover(); } catch { /* not open, or no popover support */ }
}
function showTip(el) {
  tipFor = el;
  bubble.textContent = el.dataset.tip;
  bubble.classList.add("on");
  try { if (!bubble.matches(":popover-open")) bubble.showPopover(); } catch { /* no popover support: z-index is enough */ }
  // below the element by default, above it when there is no room; kept inside the window sideways
  const r = el.getBoundingClientRect();
  const b = bubble.getBoundingClientRect();
  const gap = 6;
  const below = r.bottom + gap + b.height <= innerHeight - 4;
  const top = below ? r.bottom + gap : Math.max(4, r.top - gap - b.height);
  const left = Math.min(Math.max(4, r.left + r.width / 2 - b.width / 2), innerWidth - b.width - 4);
  bubble.style.top = `${top}px`;
  bubble.style.left = `${left}px`;
}
document.addEventListener("pointerover", (e) => {
  if (e.pointerType === "touch") return;
  const el = e.target.closest?.("[data-tip]");
  if (el === tipFor) return;
  if (el) showTip(el); else hideTip();
});
document.addEventListener("focusin", (e) => {
  const el = e.target.closest?.("[data-tip]");
  if (el && el.matches(":focus-visible")) showTip(el);
});
document.addEventListener("focusout", hideTip);
document.addEventListener("pointerdown", hideTip, true);
document.addEventListener("scroll", hideTip, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
document.addEventListener("pointerleave", hideTip);
