// playlist section (encore): youtube + google drive practice player with playlist, a-b loop, speed, pitch, offline drive audio

import { $, $$, el, icon, setIcon, store, fmtTime, textOverflows, parseLink, toast, confirmDialog, promptDialog, showMenu, server, media, onKeys, router } from "./core.js";
// waits for the first sync, so the state below already includes what the other page saved
import { onRemote, appBase } from "./sync.js";
import { pitchNode, fmtSemis, clampSemis } from "./pitch.js";
import { startShare, stopShare, share, shareUrl, qrSvg, receiveShare } from "./playlistshare.js";
import { cleanCode } from "./metrosync.js";

const audio = $("#audio");
let list = store.get("lp-playlist", []); // [{url,type,id,start,title,note,bad,marks:[{t,name}]}]; type yt | drive | file
// source label of a song
const srcName = (it) => (it.type === "yt" ? "YouTube" : it.type === "file" ? "File" : "Drive");
let idx = store.get("lp-index", -1);
let repeat = store.get("lp-repeat", "off"); // off | all | one
let shuffle = store.get("lp-shuffle", false);
let autonext = store.get("lp-autonext", true);
let resumeOn = store.get("lp-resume-on", true); // back to a song you left: continue where it was
const resumePos = store.get("lp-resume", {}); // song key -> seconds
let rate = store.get("lp-rate", 1);
let cur = null;
let yt = null, ytReady = false, ytApi = null, pendingYT = null;
let A = null, B = null, abOn = false, history = [], loadTok = 0;

function save() {
  store.set("lp-playlist", list); store.set("lp-index", idx);
  // the open playlist is a saved one: every change goes straight into it
  syncSaved();
}

// ------------------------------------------------------------------ chat / link parsing
// reads pasted text (e.g. a whatsapp song list): every link becomes a song; the numbered line above it
// ("1) Judul lagu") becomes its title, lines between that and the link become notes ("Chorus saja"),
// and the lines before the first song become the playlist name.
const URL_RE = /https?:\/\/[^\s<>"']+/g;
const clean = (l) => l.replace(/[*_~`]+/g, "").replace(/\s+/g, " ").trim();

export function extract(text) {
  const ok = [], bad = [];
  let block = [], name = null;
  for (const raw of text.split(/\r?\n/)) {
    const urls = raw.match(URL_RE);
    if (!urls) { const l = clean(raw); if (l) block.push(l); continue; }
    const before = clean(raw.slice(0, raw.indexOf(urls[0])));
    if (before) block.push(before);
    const numbered = block.findLastIndex((l) => /^\d{1,3}\s*[).:-]\s*\S/.test(l));
    let title = null, note = null;
    if (numbered >= 0) {
      title = block[numbered].replace(/^\d{1,3}\s*[).:-]\s*/, "");
      note = block.slice(numbered + 1).join(" · ") || null;
    } else if (block.length === 1 && block[0].length <= 120) title = block[0];
    if (title) title = title.replace(/[\s:\-–—>|]+$/, "") || null;
    if (name === null && !ok.length && !bad.length) name = block.slice(0, numbered >= 0 ? numbered : block.length).join(" · ") || "";
    for (const u of urls) {
      const url = u.replace(/[)*_.,;!]+$/, "");
      const p = parseLink(url);
      p ? ok.push({ url, ...p, title: urls.length === 1 ? title : null, note: urls.length === 1 ? note : null }) : bad.push(url);
    }
    block = [];
  }
  return { ok, bad, name: name || null };
}

// ------------------------------------------------------------------ titles
async function fetchTitle(item) {
  if (item.title || item.type === "file") return;
  try {
    const r = await fetch(`/title?type=${item.type}&id=${encodeURIComponent(item.id)}`);
    if (!r.ok) return;
    const j = await r.json();
    if (!j.title) return;
    item.title = j.title;
    save(); renderQueue();
    if (item === cur) { $("#title").textContent = j.title; updateMediaSession(); }
  } catch {}
}

// ------------------------------------------------------------------ editor sheet with live preview
const editor = $("#editor");
function openEditor() {
  $("#links").value = "";
  renderPreview();
  editor.showModal();
  setTimeout(() => $("#links").focus(), 30);
}
$("#openEditor").onclick = openEditor;
$$("[data-open-editor]").forEach((b) => (b.onclick = openEditor));
$("#links").addEventListener("input", renderPreview);

function renderPreview() {
  const box = $("#preview");
  const { ok, bad, name } = extract($("#links").value);
  box.replaceChildren();
  $("#add").disabled = $("#replace").disabled = !ok.length;
  if (!ok.length && !bad.length) return;
  box.append(el("div", "preview-head", `${ok.length} lagu terbaca${name ? ` · “${name}”` : ""}${bad.length ? ` · ${bad.length} link dilewati` : ""}`));
  for (const it of ok) {
    const row = el("div", "preview-item");
    row.append(el("span", "chip", it.type === "yt" ? "YT" : "Drive"), el("span", "t", it.title || it.url));
    if (it.note) row.append(el("span", "n", it.note));
    box.append(row);
  }
  for (const u of bad) {
    const row = el("div", "preview-item bad");
    row.append(el("span", "t", `Bukan YouTube/Drive: ${u}`));
    box.append(row);
  }
}

$("#add").onclick = () => addLinks(false);
$("#replace").onclick = async () => {
  if (list.length && !(await confirmDialog("Ganti seluruh playlist?", `${list.length} lagu sekarang akan diganti dengan yang baru.`, { ok: "Ganti", danger: true }))) return;
  addLinks(true);
};

function addLinks(replace) {
  const text = $("#links").value;
  const { ok, bad, name } = extract(text);
  if (!ok.length) return;
  if (replace) { stop(); list = []; idx = -1; cur = null; history = []; played = new Set(); setActiveSaved(null); }
  const wasEmpty = !list.length;
  if (wasEmpty) setName(name);
  list.push(...ok);
  save(); renderQueue();
  ok.forEach(fetchTitle);
  editor.close();
  const fromChat = ok.filter((x) => x.title).length;
  toast(`${ok.length} lagu ditambahkan` + (fromChat ? ` · ${fromChat} judul dari chat` : "") + (bad.length ? ` · ${bad.length} link dilewati` : ""));
  if (wasEmpty) playIndex(0, false);
  pruneCache(true); prefetchAll();
}

// add from another section (bass -> playlist)
// clip = {start, end} in seconds: the same link, but only that part plays
export function addToPlaylist(url, title, clip = null) {
  const p = parseLink(url);
  if (!p) return false;
  // a clip only counts as a duplicate of the same range; a full song only of another full song
  const exists = list.findIndex((x) => x.type === p.type && x.id === p.id && (x.end || 0) === (clip?.end || 0) && (!clip || (x.start || 0) === clip.start));
  if (exists >= 0) { toast(clip ? "Potongan ini sudah ada di playlist" : "Lagu ini sudah ada di playlist", { action: "Putar", onAction: () => { location.hash = "#/"; playIndex(exists, true); } }); return true; }
  const item = { url, ...p, title: title || null, note: null };
  if (clip) {
    item.start = Math.floor(clip.start);
    item.end = Math.ceil(clip.end);
    item.title = `${title || "Lagu"} · ${fmtTime(item.start)}–${fmtTime(item.end)}`;
  }
  list.push(item);
  save(); renderQueue(); fetchTitle(item);
  toast("Ditambahkan ke Playlist", { action: "Putar", onAction: () => { location.hash = "#/"; playIndex(list.length - 1, true); } });
  if (list.length === 1) playIndex(0, false);
  prefetchAll();
  return true;
}

// ------------------------------------------------------------------ local files (picker + drag & drop)
// the audio is kept in the same cache as offline drive songs (under its own id), so it survives a reload
// and is handed to the encore app like a drive song. video files play their sound track only.
const isMediaFile = (f) => /^(audio|video)\//.test(f.type) || /\.(mp3|wav|flac|m4a|ogg|oga|aac|opus|webm|mp4|m4v|mov|mkv|avi)$/i.test(f.name);
// check that this browser can decode the file before keeping it (mkv/avi often can't)
function playable(blob) {
  return new Promise((done) => {
    const a = new Audio(), u = URL.createObjectURL(blob);
    const end = (ok) => { clearTimeout(t); a.removeAttribute("src"); a.load(); URL.revokeObjectURL(u); done(ok); };
    const t = setTimeout(() => end(false), 8000);
    a.preload = "metadata";
    a.onloadedmetadata = () => end(true);
    a.onerror = () => end(false);
    a.src = u;
  });
}
const fileStem = (name) => name.replace(/\.[^.]+$/, "");
// keep a copy of the file on this device under a new id: the id, "unplayable" or "full"
async function storeFile(f) {
  if (!(await playable(f))) return "unplayable";
  const id = "file-" + newId();
  const type = f.type || "application/octet-stream";
  try {
    await (await caches.open(AUDIO_CACHE)).put(driveKey(id), new Response(f, { headers: { "Content-Type": type, "Content-Length": String(f.size) } }));
  } catch { return "full"; } // quota exceeded (or storage blocked): either way it can't be kept
  cached.add(id);
  return id;
}
// one toast per kind of failure
function fileFails(unplayable, full) {
  const what = (names) => (names.length === 1 ? `“${names[0]}”` : `${names.length} file`);
  if (unplayable.length) toast(`${what(unplayable)} tidak bisa diputar di browser ini. Pakai MP3, M4A, WAV, MP4, atau WebM.`, { error: true, ms: 8000 });
  if (full.length) toast(`Penyimpanan browser penuh, ${what(full)} tidak bisa disimpan. Hapus lagu dari file yang tidak dipakai lagi, lalu coba lagi.`, { error: true, ms: 10000 });
}
async function addFiles(files) {
  files = [...files];
  const picked = files.filter(isMediaFile);
  if (!picked.length) { toast("Itu bukan file audio atau video", { error: true }); return; }
  if (!hasCache) { toast("Browser ini tidak bisa menyimpan file lagu", { error: true }); return; }
  const added = [], unplayable = [], full = [];
  for (const f of picked) {
    const id = await storeFile(f);
    if (id === "unplayable") unplayable.push(f.name);
    else if (id === "full") full.push(f.name);
    else added.push({ url: "", type: "file", id, file: f.name, title: fileStem(f.name), note: null });
  }
  fileFails(unplayable, full);
  if (!added.length) return;
  const wasEmpty = !list.length;
  list.push(...added);
  save(); renderQueue();
  if (editor.open) editor.close();
  toast(`${added.length} lagu dari file ditambahkan`);
  if (wasEmpty) playIndex(0, false);
  // give the app a copy, so the other page (online / app) can play it too
  shareCached();
}
// pick the file again for a song (missing on this device, or swap it): keeps its spot, note and markers
function repickFile(i) {
  const it = list[i];
  if (!it || !hasCache) return;
  const inp = el("input");
  inp.type = "file"; inp.accept = $("#plFileInput").accept;
  inp.onchange = async () => {
    const f = inp.files[0];
    if (!f || list[i] !== it) return;
    if (!isMediaFile(f)) { toast("Itu bukan file audio atau video", { error: true }); return; }
    const id = await storeFile(f);
    if (id === "unplayable" || id === "full") { fileFails(id === "unplayable" ? [f.name] : [], id === "full" ? [f.name] : []); return; }
    if (list[i] !== it) return;
    // the user's own name stays; a name that came from the old file follows the new one
    if (!it.title || it.title === fileStem(it.file || "")) it.title = fileStem(f.name);
    it.id = id; it.file = f.name; it.bad = false;
    if (i === idx) playIndex(i, isPlaying());
    save(); renderQueue();
    toast(`File lagu #${i + 1} diganti`);
    // the old copy goes (here and in the app), the app gets the new one
    pruneCache(true); shareCached();
  };
  inp.click();
}
$("#plFileInput").addEventListener("change", (e) => {
  if (e.target.files.length) addFiles(e.target.files);
  e.target.value = "";
});
// drag files anywhere on the playlist page
let dropDepth = 0;
const onPlaylist = () => router.current === "playlist";
window.addEventListener("dragenter", (e) => {
  if (!onPlaylist() || !e.dataTransfer?.types.includes("Files")) return;
  dropDepth++;
  $("#plDropzone").hidden = false;
});
window.addEventListener("dragleave", () => { if (--dropDepth <= 0) { dropDepth = 0; $("#plDropzone").hidden = true; } });
window.addEventListener("dragover", (e) => { if (onPlaylist()) e.preventDefault(); });
window.addEventListener("drop", (e) => {
  if (!onPlaylist()) return;
  e.preventDefault();
  dropDepth = 0;
  $("#plDropzone").hidden = true;
  if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
});

function setName(n) {
  store.set("lp-name", n);
  $("#plName").textContent = n || "Playlist";
}

// rename the open playlist (header click); a saved one is renamed with it
$("#plNameBtn").onclick = async () => {
  const v = await promptDialog("Ganti nama playlist", store.get("lp-name", null) || "", { placeholder: "mis. Latihan Minggu" });
  if (!v) return;
  setName(v);
  if (activeSaved) renameSaved(activeSaved, v);
  paintState();
};

// ------------------------------------------------------------------ saved playlists (several daftar lagu: quick-switch letter slots, plus a dialog to manage them)
const savedDlg = $("#plSaved");
const switchDlg = $("#plSwitch");
let renamingSaved = null;
let activeSaved = store.get("lp-active-saved", null); // id of the saved playlist the active list was loaded from/saved as, or null

const getSaved = () => store.get("lp-playlists", []);
const setSaved = (arr) => store.set("lp-playlists", arr);
function setActiveSaved(id) { activeSaved = id; store.set("lp-active-saved", id); renderSlots(); paintState(); }
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

// the open playlist has songs but was never saved
const unsaved = () => !activeSaved && list.length > 0;

// keep the saved copy of the open playlist the same as the open list (called from save())
function syncSaved() {
  if (!activeSaved) return;
  const saved = getSaved(), i = saved.findIndex((x) => x.id === activeSaved);
  if (i < 0 || JSON.stringify(saved[i].list) === JSON.stringify(list)) return;
  saved[i] = { ...saved[i], list: list.map((x) => ({ ...x })) };
  setSaved(saved);
  renderSlots();
}

// under the name: "tersimpan otomatis", or "belum disimpan" with a save button
function paintState() {
  const p = $("#plState");
  p.hidden = !activeSaved && !list.length;
  if (p.hidden) return;
  if (activeSaved) {
    p.className = "pl-state ok";
    p.replaceChildren(icon("check"), "Perubahan tersimpan otomatis");
    return;
  }
  const b = el("button", "link-btn", "Simpan");
  b.type = "button";
  b.onclick = () => saveCurrentAsPlaylist();
  p.className = "pl-state";
  p.replaceChildren("Belum disimpan · ", b);
}

$("#plSavedBtn").onclick = () => { renamingSaved = null; renderSaved(); savedDlg.showModal(); };
$("#plNewBtn").onclick = () => newPlaylist();
$("#plSavedNew").onclick = () => newPlaylist();
$("#plSavedSave").onclick = () => saveCurrentAsPlaylist();

// save the open playlist as a new saved one, under its own name (asked when it has none)
async function saveCurrentAsPlaylist() {
  if (!list.length) { toast("Playlist ini masih kosong"); return false; }
  const saved = getSaved();
  let nm = store.get("lp-name", null);
  if (!nm) {
    nm = await promptDialog("Simpan playlist", `Playlist ${saved.length + 1}`, { placeholder: "mis. Latihan Minggu" });
    if (nm == null) return false;
    nm ||= `Playlist ${saved.length + 1}`;
    setName(nm);
  }
  const id = newId();
  setSaved([...getSaved(), { id, name: nm, list: list.map((x) => ({ ...x })) }]);
  setActiveSaved(id);
  if (savedDlg.open) renderSaved();
  toast(`"${nm}" disimpan. Perubahan berikutnya tersimpan otomatis.`, { ms: 3000 });
  return true;
}

// ask whether to save the open (never saved) playlist before leaving it: "save" | "discard" | "" (stay)
async function confirmLeave(text) {
  if (!unsaved()) return "discard";
  $("#plSwitchText").textContent = `“${store.get("lp-name", null) || "Playlist ini"}” belum disimpan. ${text}`;
  switchDlg.returnValue = "";
  switchDlg.showModal();
  const choice = await new Promise((resolve) => switchDlg.addEventListener("close", () => resolve(switchDlg.returnValue), { once: true }));
  if (choice === "save") return (await saveCurrentAsPlaylist()) ? "save" : "";
  return choice === "discard" ? "discard" : "";
}

// open another list in the player (a saved one, or a new empty one)
function openList(items, name, id) {
  stop(); list = items.map((x) => ({ ...x })); idx = -1; cur = null; history = []; played = new Set();
  setName(name);
  setActiveSaved(id);
  save(); renderQueue(); list.forEach(fetchTitle);
  if (list.length) playIndex(0, false); else showEmptyPlayer();
  pruneCache(true); prefetchAll();
}

async function switchTo(id) {
  const target = getSaved().find((x) => x.id === id);
  if (!target || id === activeSaved) { savedDlg.close(); return; }
  if (!(await confirmLeave(`Simpan dulu sebelum ganti ke “${target.name}”?`))) return;
  savedDlg.close();
  openList(target.list, target.name, target.id);
  toast(`"${target.name}" dibuka, ${list.length} lagu`);
}

// a new empty playlist, saved right away so whatever gets added is kept
async function newPlaylist() {
  if (!(await confirmLeave("Simpan dulu sebelum membuat playlist baru?"))) return;
  const n = getSaved().length + 1;
  const v = await promptDialog("Playlist baru", `Playlist ${n}`, { placeholder: "mis. Latihan Minggu", ok: "Buat" });
  if (v == null) return;
  const name = v || `Playlist ${n}`;
  const id = newId();
  setSaved([...getSaved(), { id, name, list: [] }]);
  savedDlg.close();
  openList([], name, id);
  openEditor();
}

// a copy of a saved playlist, right below it
function duplicateSaved(id) {
  const saved = getSaved(), i = saved.findIndex((x) => x.id === id);
  if (i < 0) return;
  saved.splice(i + 1, 0, { id: newId(), name: `${saved[i].name} (salinan)`, list: saved[i].list.map((x) => ({ ...x })) });
  setSaved(saved);
  renderSaved(); renderSlots();
}

function renameSaved(id, name) {
  if (!name.trim()) { renderSaved(); return; }
  setSaved(getSaved().map((x) => (x.id === id ? { ...x, name: name.trim() } : x)));
  if (id === activeSaved) setName(name.trim());
  renderSaved(); renderSlots();
}

// press on a row and move past a few pixels to start dragging it; a plain click still just clicks.
// touch keeps to the grip (a finger drag on the row has to scroll the list)
function armDrag(e, start) {
  if (e.pointerType === "touch" || e.button !== 0 || e.target.closest(".icon-btn, a, input")) return;
  const x = e.clientX, y = e.clientY;
  const stop = () => { removeEventListener("pointermove", check, true); removeEventListener("pointerup", stop, true); removeEventListener("pointercancel", stop, true); };
  const check = (ev) => {
    if (Math.hypot(ev.clientX - x, ev.clientY - y) < 5) return;
    stop();
    start(ev);
  };
  addEventListener("pointermove", check, true);
  addEventListener("pointerup", stop, true);
  addEventListener("pointercancel", stop, true);
}

// swallow the click that follows a drag so it doesn't also select a row (the list re-renders,
// so the click can land on a new row: catch it on the window instead)
function eatNextClick() {
  const eat = (ev) => { ev.stopImmediatePropagation(); ev.preventDefault(); };
  addEventListener("click", eat, { capture: true, once: true });
  setTimeout(() => removeEventListener("click", eat, true), 0);
}

// move one saved playlist to a new position (drag and drop)
function moveSavedAt(from, to) {
  const saved = getSaved();
  if (from === to || to < 0 || to >= saved.length) return;
  const [s] = saved.splice(from, 1);
  saved.splice(to, 0, s);
  setSaved(saved);
  renderSaved();
  renderSlots();
}

// drag a saved playlist row by its grip, same feel as the song queue
function startSavedDrag(e, i, li) {
  e.preventDefault();
  e.stopPropagation();
  const d = { from: i, to: i };
  const clear = () => $$(".pl-saved-item").forEach((x) => x.classList.remove("drop-before", "drop-after"));
  li.classList.add("dragging");
  li.setPointerCapture(e.pointerId);
  const move = (ev) => {
    clear();
    const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".pl-saved-item");
    if (!target || target === li || target.dataset.i == null) { d.to = d.from; return; }
    const j = +target.dataset.i;
    const r = target.getBoundingClientRect();
    const after = ev.clientY > r.top + r.height / 2;
    target.classList.add(after ? "drop-after" : "drop-before");
    let to = after ? j + 1 : j;
    if (to > d.from) to--;
    d.to = to;
  };
  const up = () => {
    li.removeEventListener("pointermove", move);
    li.removeEventListener("pointerup", up);
    li.removeEventListener("pointercancel", up);
    li.classList.remove("dragging");
    clear();
    eatNextClick();
    moveSavedAt(d.from, d.to);
  };
  li.addEventListener("pointermove", move);
  li.addEventListener("pointerup", up);
  li.addEventListener("pointercancel", up);
}

function deleteSaved(id) {
  const saved = getSaved(), i = saved.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [gone] = saved.splice(i, 1);
  setSaved(saved);
  if (id === activeSaved) setActiveSaved(null); else renderSlots();
  if (savedDlg.open) paintUnsaved();
  renderSaved();
  let undone = false;
  toast(`"${gone.name}" dihapus`, {
    action: "Urungkan",
    onAction: () => { undone = true; const l = getSaved(); l.splice(i, 0, gone); setSaved(l); renderSaved(); renderSlots(); },
  });
  // give the undo toast a chance first, then drop cached audio no longer used by anything
  setTimeout(() => { if (!undone) pruneCache(true); }, 5200);
}

function savedRow(s, i) {
  const li = el("li", "pl-saved-item" + (s.id === activeSaved ? " on" : ""));
  li.dataset.i = i;
  // name being edited: a text field in place of the row
  if (renamingSaved === s.id) {
    const inp = el("input", "pl-saved-rename");
    inp.value = s.name; inp.maxLength = 60;
    inp.setAttribute("aria-label", "Nama playlist");
    let done = false;
    const finish = (doSave) => { if (done) return; done = true; renamingSaved = null; if (doSave) renameSaved(s.id, inp.value); else renderSaved(); };
    inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); finish(true); } else if (e.key === "Escape") { e.preventDefault(); finish(false); } };
    inp.onblur = () => finish(true);
    li.append(el("span", "pl-saved-n", String(i + 1)), inp);
    setTimeout(() => { inp.focus(); inp.select(); }, 0);
    return li;
  }
  const grip = el("span", "pl-saved-grip");
  grip.append(icon("grip"));
  grip.addEventListener("pointerdown", (e) => startSavedDrag(e, i, li));
  li.addEventListener("pointerdown", (e) => armDrag(e, (ev) => startSavedDrag(ev, i, li)));
  li.append(grip);
  const main = el("button", "pl-saved-main");
  main.type = "button";
  main.title = `Pakai playlist "${s.name}"`;
  const text = el("span", "pl-saved-text");
  text.append(el("span", "pl-saved-name", s.name), el("span", "pl-saved-meta", `${s.list.length} lagu` + (s.id === activeSaved ? " · sedang dibuka" : "")));
  main.append(el("span", "pl-saved-n", String(i + 1)), text);
  main.onclick = () => switchTo(s.id);
  li.append(main);
  const more = el("button", "icon-btn");
  more.type = "button"; more.title = "Lainnya"; more.append(icon("more"));
  more.onclick = (e) => {
    e.stopPropagation();
    showMenu(more, [
      { label: "Ganti nama", icon: "edit", onClick: () => { renamingSaved = s.id; renderSaved(); } },
      { label: "Duplikat", icon: "plus", onClick: () => duplicateSaved(s.id) },
      { label: "Hapus", icon: "trash", danger: true, onClick: () => deleteSaved(s.id) },
    ]);
  };
  li.append(more);
  return li;
}

function renderSaved() {
  const saved = getSaved();
  $("#plSavedList").replaceChildren(...saved.map(savedRow));
  $("#plSavedEmpty").hidden = saved.length > 0;
  paintUnsaved();
}
// the open playlist, when it was never saved, sits on top with a save button
function paintUnsaved() {
  $("#plSavedUnsaved").hidden = !unsaved();
  $("#plSavedUnsavedName").textContent = store.get("lp-name", null) || "Playlist ini";
}

// quick-switch row: one lettered slot per saved playlist, hover shows its name, click switches straight away
function slotBtn(s, i) {
  const b = el("button", "pl-slot" + (s.id === activeSaved ? " on" : ""), String.fromCharCode(65 + (i % 26)));
  b.type = "button";
  b.title = `${s.name} · ${s.list.length} lagu`;
  b.setAttribute("aria-label", `Ganti ke playlist ${s.name}, ${s.list.length} lagu`);
  b.onclick = () => switchTo(s.id);
  return b;
}
function renderSlots() {
  $("#plSlots").replaceChildren(...getSaved().map(slotBtn));
}

// ------------------------------------------------------------------ copy playlist between devices (qr or code, one-shot)

let plQrFor = "";
function renderShare() {
  $("#plShareCode").textContent = share.code || "…";
  $("#plShareStatus").textContent = share.status;
  const url = shareUrl();
  if (!share.code || plQrFor === url) return;
  plQrFor = url;
  $("#plShareLink").textContent = url.replace(/^https?:\/\//, "");
  qrSvg(url).then((svg) => { $("#plShareQr").innerHTML = svg; }).catch(() => { $("#plShareQr").textContent = "QR gagal dimuat"; });
}

$("#plShareBtn").onclick = async () => {
  plQrFor = "";
  $("#plShareQr").textContent = "";
  $("#plTakeCode").value = "";
  // empty playlist: nothing to offer, only receiving makes sense
  $("#plShareHost").hidden = !list.length;
  $("#plShare").showModal();
  if (!list.length) return;
  await startShare({ list, name: store.get("lp-name", null) }, renderShare);
  renderShare();
};
// receive a list another device (e.g. the phone it was updated on) is offering under its code
$("#plTakeBtn").onclick = () => {
  const code = cleanCode($("#plTakeCode").value);
  if (code.length < 4) { toast("Kode belum lengkap", { error: true }); return; }
  $("#plShare").close();
  importShared(code);
};
$("#plTakeCode").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); $("#plTakeBtn").click(); } };
$("#plShareCopy").onclick = async () => {
  try { await navigator.clipboard.writeText(shareUrl()); toast("Link disalin"); } catch { toast(shareUrl()); }
};
// camera-scanned qr closes the dialog itself once it opens on the phone; this device stops offering once closed
new MutationObserver(() => { if (!$("#plShare").open) stopShare(); })
  .observe($("#plShare"), { attributes: true, attributeFilter: ["open"] });

// receiving side: opened from the qr link above (#/?copy=code) or a typed code, fetch the list once and offer to add or replace
export async function importShared(code) {
  let data;
  try { data = await receiveShare(code); }
  catch (e) { toast("Gagal menyalin playlist. " + (e?.message || ""), { error: true }); return; }
  if (!data.list.length) { toast("Playlist yang dibagikan kosong"); return; }
  const add = data.list.filter((x) => !list.some((y) => y.type === x.type && y.id === x.id));
  $("#plImportMsg").textContent = `${data.list.length} lagu diterima` + (data.name ? ` dari “${data.name}”` : "")
    + (add.length < data.list.length ? ` · ${data.list.length - add.length} sudah ada di sini` : "");
  $("#plImportAdd").onclick = () => {
    $("#plImport").close();
    if (!add.length) { toast("Semua lagu sudah ada di playlist ini"); return; }
    const wasEmpty = !list.length;
    list.push(...add);
    save(); renderQueue(); add.forEach(fetchTitle); prefetchAll();
    toast(`${add.length} lagu ditambahkan`);
    if (wasEmpty) playIndex(0, false);
  };
  $("#plImportReplace").onclick = async () => {
    if (list.length && !(await confirmDialog("Ganti seluruh playlist?", `${list.length} lagu sekarang akan diganti dengan ${data.list.length} lagu yang diterima.`, { ok: "Ganti", danger: true }))) return;
    $("#plImport").close();
    stop(); list = data.list.map((x) => ({ ...x })); idx = -1; cur = null; history = []; played = new Set(); setActiveSaved(null);
    if (data.name) setName(data.name);
    save(); renderQueue(); list.forEach(fetchTitle);
    toast(`Playlist diganti, ${list.length} lagu`);
    playIndex(0, false);
    prefetchAll();
  };
  $("#plImport").showModal();
}

async function removeAt(i) {
  const playing = i === idx;
  list.splice(i, 1);
  if (i < idx) idx--;
  if (playing) {
    if (list.length) playIndex(Math.min(idx, list.length - 1), isPlaying());
    else { stop(); idx = -1; cur = null; showEmptyPlayer(); }
  }
  if (!list.length) setName(null);
  save(); renderQueue(); pruneCache(true);
}

// the user's own name for a song; empty goes back to the drive file name / youtube title.
// the name travels with the song (saved playlists, copy to a phone, breakdown)
async function renameItem(i) {
  const it = list[i];
  if (!it) return;
  const v = await promptDialog("Ganti nama lagu", it.title || "", { text: it.type === "file" ? "Kosongkan untuk pakai nama file." : "Kosongkan untuk pakai nama file di Google Drive atau judul YouTube." });
  if (v == null || list[i] !== it) return;
  it.title = v || (it.type === "file" ? it.file.replace(/\.[^.]+$/, "") : null);
  save(); renderQueue();
  if (!v) fetchTitle(it);
  if (it === cur) { $("#title").textContent = it.title || "…"; updateMediaSession(); }
}

// swap a song's link in place: keeps its spot and note, looks the title up again
const relinkBox = $("#relink");
function relinkDetect() {
  const v = $("#relinkUrl").value.trim();
  const p = v ? parseLink(v) : null;
  const d = $("#relinkDetect");
  d.hidden = !v;
  d.textContent = p ? (p.type === "yt" ? "YouTube" : "Drive") : "link tidak dikenali";
  d.classList.toggle("bad", !p);
  $("#relinkOk").disabled = !p;
}
$("#relinkUrl").addEventListener("input", relinkDetect);
// enter saves (the first button in the form is the close x)
for (const f of ["#relinkUrl", "#relinkName"]) {
  $(f).addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    if (!$("#relinkOk").disabled) relinkBox.close("ok");
  });
}

function relink(i) {
  const it = list[i];
  if (!it) return;
  $("#relinkTitle").textContent = `Ganti link lagu #${i + 1}`;
  $("#relinkUrl").value = it.url;
  $("#relinkName").value = "";
  $("#relinkName").placeholder = it.title ? `Kosongkan untuk ambil dari link (sekarang: ${it.title})` : "Kosongkan untuk ambil judul dari link";
  relinkDetect();
  relinkBox.returnValue = "";
  relinkBox.showModal();
  $("#relinkUrl").select();
  relinkBox.addEventListener("close", () => {
    if (relinkBox.returnValue !== "ok" || list[i] !== it) return;
    const url = $("#relinkUrl").value.trim();
    const p = parseLink(url);
    if (!p) return;
    const name = $("#relinkName").value.trim();
    const sameLink = p.type === it.type && p.id === it.id;
    if (sameLink && !name) return;
    const item = { url, ...p, title: name || (sameLink ? it.title : null), note: it.note, ...(sameLink && it.marks ? { marks: it.marks } : {}) };
    list[i] = item;
    if (i === idx) playIndex(i, isPlaying());
    save(); renderQueue();
    if (!item.title) fetchTitle(item);
    toast(`Link lagu #${i + 1} diganti`);
    pruneCache(true); prefetchAll();
  }, { once: true });
}

function moveItem(from, to) {
  if (from === to || to < 0 || to >= list.length) return;
  const [it] = list.splice(from, 1);
  list.splice(to, 0, it);
  if (idx === from) idx = to;
  else if (from < idx && to >= idx) idx--;
  else if (from > idx && to <= idx) idx++;
  save(); renderQueue();
}

// ------------------------------------------------------------------ queue rendering + drag to reorder
function renderQueue() {
  const ol = $("#queue");
  $("#qEmpty").hidden = list.length > 0;
  ol.hidden = !list.length;
  $("#offlineHint").hidden = !hasCache || !list.some((x) => x.type === "drive" && cached.has(x.id));
  $("#count").textContent = list.length ? `${list.length} lagu` : "";
  paintState();
  const playing = isPlaying();
  const rows = list.map((it, i) => {
    const li = el("li", "q-item" + (i === idx ? " cur" : "") + (it.bad ? " bad" : ""));
    li.dataset.i = i;
    li.title = it.url || it.file || "";
    const grip = el("span", "q-grip");
    grip.append(icon("grip"));
    grip.addEventListener("pointerdown", (e) => startDrag(e, i, li));
    li.addEventListener("pointerdown", (e) => armDrag(e, (ev) => startDrag(ev, i, li)));
    const num = el("span", "q-num");
    if (i === idx && playing) num.append(eqIcon()); else num.textContent = i + 1;
    const body = el("div", "q-body");
    body.append(el("span", "q-title", it.title || it.url || it.file));
    const sub = el("span", "q-sub");
    sub.append(el("span", null, srcName(it)));
    // a local file added on another device (or browser) has no audio here
    if (it.type === "file" && !cached.has(it.id) && !onApp.has(it.id)) {
      // click to pick the file again right away
      const miss = el("button", "link-btn q-note", "file tidak ada di perangkat ini · pilih lagi");
      miss.type = "button";
      miss.onclick = (e) => { e.stopPropagation(); repickFile(i); };
      sub.append(miss);
    }
    if (it.type === "drive" && hasCache) { const d = el("span", "q-dl"); d.dataset.dl = it.id; paintDl(d, it.id); sub.append(d); }
    if (it.note) sub.append(el("span", "q-note", it.note));
    body.append(sub);
    if (it.marks?.length) body.append(markChips(it, i));
    const acts = el("span", "q-acts");
    if (canBreakdown(it)) {
      const b = el("button", "icon-btn bass");
      b.type = "button"; b.title = "Breakdown lagu ini"; b.append(icon("bass"));
      b.onclick = (e) => { e.stopPropagation(); sendToBass(it); };
      acts.append(b);
    }
    // local files have no page to open
    if (it.url) {
      const open = el("a", "icon-btn");
      open.href = it.url; open.target = "_blank"; open.rel = "noopener noreferrer";
      open.title = it.type === "yt" ? "Buka di YouTube" : "Buka di Google Drive";
      open.append(icon("link"));
      open.onclick = (e) => e.stopPropagation();
      acts.append(open);
    }
    const more = el("button", "icon-btn");
    more.type = "button"; more.title = "Lainnya"; more.append(icon("more"));
    more.onclick = (e) => {
      e.stopPropagation();
      showMenu(more, [
        it.url && { label: it.type === "yt" ? "Buka di YouTube" : "Buka di Google Drive", icon: "link", href: it.url },
        { label: "Ganti nama", icon: "edit", onClick: () => renameItem(i) },
        it.url && { label: "Ganti link", icon: "refresh", onClick: () => relink(i) },
        it.type === "file" && { label: "Pilih file lagi", icon: "refresh", onClick: () => repickFile(i) },
        i > 0 && { label: "Pindah ke atas", icon: "up", onClick: () => moveItem(i, i - 1) },
        i < list.length - 1 && { label: "Pindah ke bawah", icon: "down", onClick: () => moveItem(i, i + 1) },
        canBreakdown(it) && { label: "Breakdown lagu ini", icon: "bass", onClick: () => sendToBass(it) },
        { label: "Hapus dari playlist", icon: "trash", danger: true, onClick: () => removeAt(i) },
      ]);
    };
    acts.append(more);
    li.append(grip, num, body, acts);
    li.onclick = () => playIndex(i, true);
    return li;
  });
  ol.replaceChildren(...rows);
  $("#pos").textContent = idx >= 0 && list.length ? `${idx + 1} / ${list.length}` : "";
  $("#prev").disabled = $("#next").disabled = !list.length;
  // on the web this button points to the encore app download
  $("#toBass").hidden = !(cur && (server.bass ? canBreakdown(cur) : server.checked));
}

function eqIcon() {
  const s = el("span", "nav-eq");
  s.append(el("i"), el("i"), el("i"));
  return s;
}

let drag = null;
function startDrag(e, i, li) {
  e.preventDefault();
  e.stopPropagation();
  drag = { from: i, to: i, li };
  li.classList.add("dragging");
  li.setPointerCapture(e.pointerId);
  const move = (ev) => {
    const target = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".q-item");
    $$(".q-item").forEach((x) => x.classList.remove("drop-before", "drop-after"));
    if (!target || target === li) { drag.to = drag.from; return; }
    const j = +target.dataset.i;
    const r = target.getBoundingClientRect();
    const after = ev.clientY > r.top + r.height / 2;
    target.classList.add(after ? "drop-after" : "drop-before");
    let to = after ? j + 1 : j;
    if (to > drag.from) to--;
    drag.to = to;
  };
  const up = () => {
    li.removeEventListener("pointermove", move);
    li.removeEventListener("pointerup", up);
    li.removeEventListener("pointercancel", up);
    li.classList.remove("dragging");
    $$(".q-item").forEach((x) => x.classList.remove("drop-before", "drop-after"));
    const { from, to } = drag;
    drag = null;
    eatNextClick();
    if (from !== to) moveItem(from, to);
  };
  li.addEventListener("pointermove", move);
  li.addEventListener("pointerup", up);
  li.addEventListener("pointercancel", up);
}

// a server without youtube can still take google drive songs
// a local file needs its audio on this device (it gets uploaded)
const canBreakdown = (it) => server.bass && (it.type === "file" ? cached.has(it.id) : server.youtube || it.type === "drive");

// hand a song to the breakdown section (needs the encore server)
let bassSend = null, bassFile = null;
export function onSendToBass(fn) { bassSend = fn; }
export function onSendFileToBass(fn) { bassFile = fn; }
async function sendToBass(it) {
  // local file: upload the stored copy
  if (it.type === "file") {
    try {
      const r = await (await caches.open(AUDIO_CACHE)).match(driveKey(it.id));
      if (r) bassFile?.(new File([await r.blob()], it.file || "audio", { type: r.headers.get("content-type") || "" }), it.title);
    } catch {}
    return;
  }
  // a drive song cached here but not on the app yet: hand it over first, so breakdown doesn't download it again
  if (it.type === "drive" && cached.has(it.id) && !onApp.has(it.id) && appBase() != null) {
    try { const r = await (await caches.open(AUDIO_CACHE)).match(driveKey(it.id)); if (r) await giveToApp(it.id, await r.blob()); } catch {}
  }
  bassSend?.(it.url, it.title);
}
$("#toBass").onclick = () => cur && sendToBass(cur);

// ------------------------------------------------------------------ engine
const P = {
  play() {
    if (!cur) { if (list.length) playIndex(Math.max(idx, 0), true); return; }
    media.claim("playlist");
    if (cur.type !== "yt") eqWake();
    cur.type === "yt" ? ytReady && yt.playVideo() : audio.play().catch(() => {});
  },
  pause() { cur?.type === "yt" ? ytReady && yt.pauseVideo() : audio.pause(); },
  time() { return cur?.type === "yt" ? (ytReady ? yt.getCurrentTime() || 0 : 0) : audio.currentTime; },
  dur() { return cur?.type === "yt" ? (ytReady ? yt.getDuration() || 0 : 0) : isFinite(audio.duration) ? audio.duration : 0; },
  seek(t) {
    const d = P.dur();
    t = Math.max(0, d ? Math.min(t, d - 0.05) : t);
    cur?.type === "yt" ? ytReady && yt.seekTo(t, true) : (audio.currentTime = t);
  },
  setRate(r) { if (ytReady) yt.setPlaybackRate(r); audio.playbackRate = r; audio.defaultPlaybackRate = r; },
  setVol(v) {
    if (ytReady) yt.setVolume(Math.min(100, v)); // youtube player can't go past 100
    audio.volume = Math.min(1, Math.max(0, v / 100));
    const boost = v > 100 ? v / 100 : 1;
    if (boost > 1) eqWake(); // route through web audio so the extra gain actually applies
    if (boostGain) boostGain.gain.setTargetAtTime(boost, eqCtx.currentTime, 0.03);
  },
};
export const pausePlaylist = () => P.pause();
media.register("playlist", () => P.pause());

function isPlaying() {
  return cur?.type === "yt" ? ytReady && [1, 3].includes(yt.getPlayerState()) : cur && !audio.paused;
}
function showMsg(t) { const m = $("#msg"); m.textContent = t; m.hidden = !t; }

function showEmptyPlayer() {
  $("#title").textContent = "Belum ada lagu";
  $("#srcBadge").textContent = "—";
  $("#pos").textContent = "";
  $("#media").className = "media is-audio";
  $("#note").textContent = "Tambahkan lagu untuk mulai latihan";
  $("#nowNote").hidden = true;
  render();
}

// a few seconds of silence (looped until the real source is ready)
let silent = null;
function silentURL() {
  if (silent) return silent;
  const sr = 8000, n = sr, b = new DataView(new ArrayBuffer(44 + n));
  const w = (o, t) => [...t].forEach((c, k) => b.setUint8(o + k, c.charCodeAt(0)));
  w(0, "RIFF"); b.setUint32(4, 36 + n, true); w(8, "WAVEfmt "); b.setUint32(16, 16, true);
  b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, sr, true); b.setUint32(28, sr, true);
  b.setUint16(32, 1, true); b.setUint16(34, 8, true); w(36, "data"); b.setUint32(40, n, true);
  for (let k = 0; k < n; k++) b.setUint8(44 + k, 128);
  return (silent = URL.createObjectURL(new Blob([b.buffer], { type: "audio/wav" })));
}

// show failures on screen (with the reason), so a screenshot is enough to report them
function playFail(e) {
  if (e?.name === "AbortError") return; // a newer load replaced this one
  showMsg(`Tidak bisa memutar otomatis (${e?.name || "error"}: ${e?.message || ""}). Tekan Play.`);
}
function stepFail(e) { console.error(e); showMsg(`Error: ${String(e?.stack || e).split("\n").slice(0, 2).join(" ← ").slice(0, 220)}`); }

// resume positions: one per song (a clip of the same link counts as its own song)
const posKey = (it) => `${it.type}:${it.id}:${it.start || 0}`;
function rememberPos(it) {
  const d = P.dur(), t = P.time();
  if (!d) return; // not loaded yet: keep what we had
  const k = posKey(it), end = it.end || d;
  // near the start or the end there is nothing to continue
  if (t < (it.start || 0) + 3 || t > end - 5) delete resumePos[k];
  else resumePos[k] = Math.round(t * 10) / 10;
  // keep the list small: the 60 most recently left songs
  const keys = Object.keys(resumePos);
  if (keys.length > 60) keys.slice(0, keys.length - 60).forEach((x) => delete resumePos[x]);
  store.set("lp-resume", resumePos);
}

// at: start somewhere else than the song start (a marker)
export function playIndex(i, autoplay = true, at = null) {
  if (i < 0 || i >= list.length) return;
  if (idx >= 0 && idx !== i) history.push(idx);
  // remember where the song we leave was, so coming back can continue there
  if (cur) rememberPos(cur);
  idx = i; save();
  const it = list[i];
  cur = it;
  showMsg("");
  clipDone = false;
  A = B = null; updateAB();
  $("#srcBadge").textContent = srcName(it);
  $("#title").textContent = it.title || "Memuat…";
  $("#nowNote").textContent = it.note || "";
  $("#nowNote").hidden = !it.note;
  fetchTitle(it);
  loadSections(it);
  paintMarks();
  const back = at == null && resumeOn ? resumePos[posKey(it)] : null;
  const from = at ?? back ?? it.start ?? 0;
  if (back != null && autoplay) toast(`Lanjut dari ${fmtTime(back)}`, { ms: 3000, action: "Dari awal", onAction: () => { if (cur === it) P.seek(it.start || 0); } });
  if (autoplay) media.claim("playlist");
  const tok = ++loadTok;
  if (it.type === "yt") {
    audio.pause(); audio.removeAttribute("src"); audio.load();
    $("#media").className = "media";
    loadYT(it, autoplay, from);
  } else {
    if (ytReady) { try { yt.stopVideo(); } catch {} }
    $("#media").className = "media is-audio";
    const setSrc = (src, offline) => {
      if (tok !== loadTok) return;
      $("#note").textContent = it.type === "file" ? "File dari perangkat" : offline ? "Audio Google Drive · tersimpan offline" : "Audio Google Drive";
      audio.loop = false;
      audio.src = src;
      // a clip starts at its own start time (youtube takes it as a player option instead)
      if (from) audio.addEventListener("loadedmetadata", () => { audio.currentTime = from; }, { once: true });
      audio.preservesPitch = true;
      audio.playbackRate = rate; audio.defaultPlaybackRate = rate;
      // volume above 100% is a web audio boost: the element itself only takes 0..1
      P.setVol(vol());
      if (autoplay) {
        eqWake();
        // source loads async, so the click may no longer count: retry once the audio is ready
        const go = () => { if (tok === loadTok) audio.play().catch(playFail); };
        audio.play().catch(() => audio.addEventListener("canplay", go, { once: true }));
      }
    };
    const net = driveKey(it.id), ready = blobURLs.get(it.id);
    // the source needs an async load: play silence inside the click so the browser keeps allowing
    // this audio element to play (safari drops the click after async work); setSrc swaps it out
    if (autoplay && !ready) { audio.src = silentURL(); audio.loop = true; audio.play().catch(() => {}); }
    if (ready) setSrc(ready, true);
    else if (cached.has(it.id)) cachedURL(it.id).then((u) => { if (u) blobURLs.set(it.id, u); setSrc(u || net, !!u); });
    // the encore app has it: copy it over first (local, quick) instead of streaming from drive
    else if (onApp.has(it.id)) cacheDrive(it.id).then(async (ok) => { const u = ok ? await cachedURL(it.id) : null; if (u) blobURLs.set(it.id, u); setSrc(u || net, !!u); });
    // a local file that isn't on this device: nothing to stream
    else if (it.type === "file") { audio.pause(); audio.removeAttribute("src"); markBad("Audio file ini tidak ada di perangkat ini (ditambahkan di perangkat lain, atau data browser terhapus). Pilih lagi filenya lewat menu ⋯ → Pilih file lagi."); }
    else setSrc(net, false);
  }
  // one failing step must not leave the queue out of sync with the player
  for (const f of [prepareAround, paintEq, normTrack, paintPitch, applyPitch]) {
    try { const r = f(); if (r?.catch) r.catch(stepFail); } catch (e) { stepFail(e); }
  }
  renderQueue(); render(); updateMediaSession();
  $("#queue .q-item.cur")?.scrollIntoView({ block: "nearest" });
}

function loadYT(it, autoplay, from = it.start || 0) {
  if (!window.YT || !YT.Player) {
    pendingYT = [it, autoplay, from];
    if (!ytApi) { ytApi = document.createElement("script"); ytApi.src = "https://www.youtube.com/iframe_api"; document.head.append(ytApi); }
    window.onYouTubeIframeAPIReady = () => { const [a, b, c] = pendingYT; pendingYT = null; loadYT(a, b, c); };
    return;
  }
  if (!yt) {
    yt = new YT.Player("yt", {
      videoId: it.id,
      playerVars: { start: Math.floor(from), rel: 0, playsinline: 1, autoplay: autoplay ? 1 : 0, disablekb: 1 },
      events: {
        onReady: () => { ytReady = true; P.setRate(rate); P.setVol(vol()); if (autoplay) yt.playVideo(); },
        onStateChange: (e) => {
          if (e.data === 0) onEnded();
          if (e.data === 1) { media.claim("playlist"); P.setRate(rate); ytTitle(); }
          renderQueue();
        },
        onError: (e) => {
          markBad({
            100: "Video tidak ditemukan atau privat.",
            101: "Pemilik video tidak mengizinkan diputar di luar YouTube.",
            150: "Pemilik video tidak mengizinkan diputar di luar YouTube.",
            153: "YouTube menolak memutar video ini di sini.",
          }[e.data] || "YouTube error " + e.data);
        },
      },
    });
    return;
  }
  const opts = { videoId: it.id, startSeconds: from };
  autoplay ? yt.loadVideoById(opts) : yt.cueVideoById(opts);
}
function ytTitle() {
  try {
    const t = yt.getVideoData().title;
    if (t && cur && !cur.title) { cur.title = t; save(); renderQueue(); $("#title").textContent = t; }
  } catch {}
}

function markBad(text) {
  if (!cur) return;
  cur.bad = true; save(); renderQueue();
  showMsg(text + ((autonext || repeat === "all") && list.length > 1 && list.some((x) => !x.bad) ? " Lanjut ke lagu berikutnya…" : ""));
  // skip only while some other song can still play, otherwise repeat all would loop forever
  if ((autonext || repeat === "all") && list.length > 1 && list.some((x) => !x.bad)) setTimeout(() => nextTrack(true), 2500);
}
audio.onerror = () => { if (audio.getAttribute("src")) markBad(cur?.type === "file" ? "File ini tidak bisa diputar di browser ini." : 'Audio Drive tidak bisa diputar. Pastikan file dibagikan "Siapa saja yang memiliki link" dan berupa audio, lalu salin ulang link-nya dari tombol Bagikan.'); };
audio.onplaying = () => { eqWake(); if (cur) cur.bad = false; media.claim("playlist"); renderQueue(); };
audio.onpause = renderQueue;
audio.onended = onEnded;

function onEnded() {
  if (repeat === "one") { P.seek(cur?.start || 0); P.play(); return; }
  // repeat all keeps the playlist going even when auto next is off
  if (autonext || repeat === "all") nextTrack(true);
}
// songs already played in this shuffle round, so shuffle plays each song once before repeating
let played = new Set();
function pickNext() {
  if (!list.length) return -1;
  if (shuffle && list.length > 1) {
    played.add(idx);
    let left = list.map((_, i) => i).filter((i) => !played.has(i));
    if (!left.length) {
      if (repeat !== "all") return -1;
      // new round: everything except the current song is available again
      played = new Set([idx]);
      left = list.map((_, i) => i).filter((i) => i !== idx);
    }
    return left[Math.floor(Math.random() * left.length)];
  }
  if (idx + 1 < list.length) return idx + 1;
  return repeat === "all" ? 0 : -1;
}
function nextTrack(auto = false) {
  const j = pickNext();
  if (j < 0) { played = new Set(); if (auto) { stop(); showMsg("Playlist selesai."); } else if (list.length) playIndex(0, true); return; }
  playIndex(j, true);
}
function prevTrack() {
  if (!list.length) return;
  if (P.time() > (cur?.start || 0) + 3) { P.seek(cur?.start || 0); return; } // first press restarts the song
  const j = shuffle && history.length ? history.pop() : idx > 0 ? idx - 1 : repeat === "all" ? list.length - 1 : 0;
  const h = history.length;
  playIndex(j, true);
  if (shuffle) history.length = h;
}
function stop() {
  if (cur) { delete resumePos[posKey(cur)]; store.set("lp-resume", resumePos); }
  P.pause();
  if (cur) P.seek(cur.start || 0);
  if (cur?.type === "yt" && ytReady) yt.stopVideo();
  A = B = null; updateAB(); renderQueue(); render();
}

// ------------------------------------------------------------------ controls
const togglePlay = () => (isPlaying() ? P.pause() : P.play());
$("#play").onclick = togglePlay;
$("#stop").onclick = stop;
$("#next").onclick = () => nextTrack(false);
$("#prev").onclick = prevTrack;
$$("[data-skip]").forEach((b) => (b.onclick = () => P.seek(P.time() + +b.dataset.skip)));

function paintModes() {
  const r = $("#repeat");
  r.classList.toggle("on", repeat !== "off");
  r.title = { off: "Tanpa ulang", one: "Ulang 1 lagu", all: "Ulang semua" }[repeat] + " (R)";
  $("#repeatOne").hidden = repeat !== "one";
  $("#shuffle").classList.toggle("on", shuffle);
  $("#shuffle").title = "Acak: " + (shuffle ? "nyala" : "mati");
  $("#autonext").classList.toggle("on", autonext);
  $("#resumeBtn").classList.toggle("on", resumeOn);
  $("#resumeBtn").setAttribute("aria-pressed", String(resumeOn));
  store.set("lp-resume-on", resumeOn);
  store.set("lp-repeat", repeat); store.set("lp-shuffle", shuffle); store.set("lp-autonext", autonext);
}
const cycleRepeat = () => {
  repeat = { off: "one", one: "all", all: "off" }[repeat];
  paintModes();
  toast({ off: "Tanpa ulang", one: "Ulang 1 lagu", all: "Ulang semua" }[repeat], { ms: 1500 });
};
$("#repeat").onclick = cycleRepeat;
$("#shuffle").onclick = () => { shuffle = !shuffle; history = []; played = new Set(); paintModes(); };
$("#autonext").onclick = () => { autonext = !autonext; paintModes(); };
$("#resumeBtn").onclick = () => {
  resumeOn = !resumeOn; paintModes();
  toast(resumeOn ? "Lagu yang ditinggal lanjut dari posisi terakhir" : "Lagu selalu mulai dari awal", { ms: 1800 });
};

function applyRate(r) {
  rate = Math.round(Math.min(2, Math.max(0.25, r)) * 100) / 100;
  P.setRate(rate);
  $("#rate").textContent = rate.toFixed(2) + "×";
  $$("#ratePresets [data-rate]").forEach((b) => b.classList.toggle("active", +b.dataset.rate === rate));
  store.set("lp-rate", rate);
}
$("#slower").onclick = () => applyRate(rate - 0.05);
$("#faster").onclick = () => applyRate(rate + 0.05);
$$("[data-rate]").forEach((b) => (b.onclick = () => applyRate(+b.dataset.rate)));
$("#vol").value = store.get("lp-vol", 100);
$("#volVal").textContent = $("#vol").value;
// mute keeps the slider where it is; moving the slider unmutes
let muted = false;
const vol = () => (muted ? 0 : +$("#vol").value);
function setMuted(m) {
  muted = m;
  P.setVol(vol());
  setIcon($("#volBtn"), muted ? "mute" : "volume");
  $("#volBtn").title = muted ? "Unmute (M)" : "Mute (M)";
  $("#volBtn").setAttribute("aria-pressed", String(muted));
  $("#volBtn").classList.toggle("on", muted);
  $("#volVal").textContent = muted ? "mute" : $("#vol").value;
}
$("#volBtn").onclick = () => setMuted(!muted);
$("#vol").oninput = (e) => { store.set("lp-vol", +e.target.value); setMuted(false); };
function nudgeVol(d) {
  const v = Math.min(200, Math.max(0, +$("#vol").value + d));
  $("#vol").value = v;
  store.set("lp-vol", v);
  setMuted(false);
}
// reset volume to 100: double-click the slider or click the number
function resetVol() {
  $("#vol").value = 100;
  store.set("lp-vol", 100);
  setMuted(false);
}
$("#vol").ondblclick = resetVol;
$("#volVal").onclick = resetVol;
$("#volVal").title = "Klik untuk reset ke 100";

// ------------------------------------------------------------------ equalizer (drive audio only)
// the <audio> element is routed through web audio filters. youtube plays inside its own iframe, so it can't be touched.
// the graph is only built once the eq leaves flat: a routed element goes silent while its context is suspended.
// 10 octave bands, shelves at both ends
const EQ_BANDS = [
  [31, "31"], [62, "62"], [125, "125"], [250, "250"], [500, "500"],
  [1000, "1k"], [2000, "2k"], [4000, "4k"], [8000, "8k"], [16000, "16k"],
].map(([f, label], i, all) => ({ f, label, type: i === 0 ? "lowshelf" : i === all.length - 1 ? "highshelf" : "peaking" }));
const EQ_PRESETS = {
  flat: { name: "Flat", g: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  bassUp: { name: "Bass +", g: [6, 6, 4, 2, 0, 0, 0, 0, 0, 0] },
  bassCut: { name: "Tanpa bass", g: [-12, -12, -10, -6, -2, 0, 0, 0, 0, 0] },
  vocal: { name: "Vokal", g: [-3, -3, -2, -1, 1, 3, 4, 3, 1, 0] },
};
// old saves had 5 bands (80, 250, 1k, 4k, 12k): take the nearest old band for each new one
function eqLoad() {
  const g = store.get("lp-eq", EQ_PRESETS.flat.g);
  if (Array.isArray(g) && g.length === EQ_BANDS.length) return g;
  if (!Array.isArray(g) || g.length !== 5) return EQ_PRESETS.flat.g;
  // an old preset becomes the same preset in 10 bands
  const oldPresets = { bassUp: [6, 3, 0, 0, 0], bassCut: [-12, -8, 0, 0, 0], vocal: [-3, -1, 3, 4, 1] };
  const k = Object.keys(oldPresets).find((p) => oldPresets[p].every((x, i) => x === g[i]));
  if (k) return EQ_PRESETS[k].g;
  const old = [80, 250, 1000, 4000, 12000];
  return EQ_BANDS.map(({ f }) => {
    const d = old.map((o) => Math.abs(Math.log2(f / o)));
    return g[d.indexOf(Math.min(...d))];
  });
}
let eqGains = eqLoad();
let eqCtx = null, eqNodes = null, eqPre = null, normGain = null, limiter = null, meter = null, shifter = null, boostGain = null;
const eqFlat = () => eqGains.every((g) => !g);

// build the filter chain on first use
function eqGraph() {
  if (eqCtx) return true;
  try {
    eqCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = eqCtx.createMediaElementSource(audio);
    eqPre = eqCtx.createGain();
    eqNodes = EQ_BANDS.map((b) => {
      const n = eqCtx.createBiquadFilter();
      n.type = b.type; n.frequency.value = b.f; n.Q.value = 1.4;
      return n;
    });
    // auto volume: per-song gain, then a limiter so boosted songs don't clip
    normGain = eqCtx.createGain();
    limiter = eqCtx.createDynamicsCompressor();
    limiter.knee.value = 0; limiter.attack.value = 0.003; limiter.release.value = 0.25;
    // manual volume boost (>100%) sits after the limiter: louder than normal on purpose, clipping included
    boostGain = eqCtx.createGain();
    boostGain.gain.value = vol() > 100 ? vol() / 100 : 1;
    [src, eqPre, ...eqNodes, normGain, limiter, boostGain].reduce((a, b) => (a.connect(b), b)).connect(eqCtx.destination);
    // side branch that measures the raw level for the live estimate
    meter = eqCtx.createAnalyser(); meter.fftSize = 8192;
    src.connect(meter);
    applyGains(); applyNorm(true); applyPitch();
    return true;
  } catch { eqCtx = null; return false; }
}
// push the current gains into the filters
function applyGains() {
  const t = eqCtx.currentTime;
  eqNodes.forEach((n, i) => n.gain.setTargetAtTime(eqGains[i], t, 0.03));
  // pull the level down on boosts so they don't clip
  const boost = Math.max(0, ...eqGains);
  eqPre.gain.setTargetAtTime(Math.pow(10, -boost / 2 / 20), t, 0.03);
}
// make sure the context runs before (or while) audio plays
function eqWake() {
  if (!eqCtx && (!eqFlat() || norm || songPitch() || vol() > 100)) eqGraph();
  if (eqCtx?.state === "suspended") eqCtx.resume().catch(() => {});
}
function setEq(g) {
  eqGains = g.map((x) => Math.max(-12, Math.min(12, Math.round(x))));
  store.set("lp-eq", eqGains);
  if (eqCtx) applyGains();
  eqWake(); paintEq();
}
// band sliders
const eqInputs = EQ_BANDS.map((b, i) => {
  const wrap = el("label", "eq-band");
  const val = el("b");
  const inp = el("input");
  inp.type = "range"; inp.min = -12; inp.max = 12; inp.step = 1;
  inp.setAttribute("aria-label", `EQ ${b.label} Hz`);
  inp.oninput = () => { const g = [...eqGains]; g[i] = +inp.value; setEq(g); };
  // double click resets one band
  inp.ondblclick = () => { const g = [...eqGains]; g[i] = 0; setEq(g); };
  wrap.append(val, inp, el("span", null, b.label));
  $("#eqBands").append(wrap);
  return { inp, val };
});
$$("[data-eq]").forEach((b) => (b.onclick = () => setEq(EQ_PRESETS[b.dataset.eq].g)));
function paintEq() {
  eqInputs.forEach(({ inp, val }, i) => { inp.value = eqGains[i]; val.textContent = (eqGains[i] > 0 ? "+" : "") + eqGains[i]; });
  const key = Object.keys(EQ_PRESETS).find((k) => EQ_PRESETS[k].g.every((x, i) => x === eqGains[i]));
  $("#eqName").textContent = key ? EQ_PRESETS[key].name : "Custom";
  $$("[data-eq]").forEach((b) => b.classList.toggle("active", b.dataset.eq === key));
  const isYT = cur?.type === "yt";
  $("#eqHint").hidden = !isYT;
  $(".tool.eq").classList.toggle("off", isYT);
}
paintEq();

// ------------------------------------------------------------------ pitch (drive audio only)
// semitones up/down without changing speed, saved per song (a song tuned to eb stays shifted).
// a worklet before the limiter does it; at 0 it passes audio through untouched.
const pitches = store.get("lp-pitch", {}); // song id -> semitones
const songPitch = () => (cur && cur.type !== "yt" ? pitches[cur.id] || 0 : 0);
let shifterLoading = false;
// make sure the shifter is in the graph when needed, then send it the current value
async function applyPitch() {
  const s = songPitch();
  if (shifter) { shifter.setSemitones(s); return; }
  if (!s || !eqCtx || shifterLoading) return;
  shifterLoading = true;
  const node = await pitchNode(eqCtx);
  shifterLoading = false;
  if (!node) { toast("Browser ini belum bisa mengubah nada", { ms: 2500 }); return; }
  // before the limiter, so a shifted song can't clip
  normGain.disconnect();
  normGain.connect(node).connect(limiter);
  shifter = node;
  shifter.setSemitones(songPitch());
}
function setPitch(v) {
  if (!cur || cur.type === "yt") return;
  const s = clampSemis(v);
  if (s) pitches[cur.id] = s; else delete pitches[cur.id];
  store.set("lp-pitch", pitches);
  eqWake(); applyPitch(); paintPitch();
}
function paintPitch() {
  const s = songPitch(), isYT = cur?.type === "yt";
  $("#pitchVal").textContent = fmtSemis(s);
  $("#pitchReset").disabled = !s;
  $("#pitchHint").hidden = !isYT;
  $(".pitch-note").hidden = isYT;
  $(".tool.pitch").classList.toggle("off", isYT);
}
$("#pitchDown").onclick = () => setPitch(songPitch() - 1);
$("#pitchUp").onclick = () => setPitch(songPitch() + 1);
$("#pitchReset").onclick = () => setPitch(0);
paintPitch();

// ------------------------------------------------------------------ auto volume (drive audio only, off by default)
// evens out loud and quiet songs. each song is measured once from its offline copy and gets its own gain;
// until then a live meter estimates the level while it plays.
const NORM_TARGET = -16; // average level (dB rms) every song is moved to
const NORM_MIN = -12, NORM_MAX = 9;
let norm = store.get("lp-norm", false);
const loud = store.get("lp-loud", {}); // drive id -> measured level in dB
const measuring = new Set();
let live = [];
const mbuf = new Float32Array(8192);

// loudness of a list of mean-square blocks, gated like lufs (no k-weighting)
function gatedDb(ms) {
  let g = ms.filter((x) => x > 1e-7);
  if (!g.length) return null;
  const rel = g.reduce((a, b) => a + b) / g.length / 10;
  g = g.filter((x) => x > rel);
  return 10 * Math.log10(g.reduce((a, b) => a + b) / g.length);
}
// 400 ms blocks over the whole decoded song
function levelOf(b) {
  const block = Math.round(b.sampleRate * 0.4), ch = Array.from({ length: b.numberOfChannels }, (_, i) => b.getChannelData(i));
  const ms = [];
  for (let s = 0; s + block <= b.length; s += block) {
    let sum = 0;
    for (const c of ch) for (let i = s; i < s + block; i++) sum += c[i] * c[i];
    ms.push(sum / (block * ch.length));
  }
  return gatedDb(ms);
}
// decode the offline copy at a low sample rate (enough for level, light on memory) and store its level
async function measure(id) {
  if (id in loud || measuring.has(id) || !hasCache) return;
  measuring.add(id);
  try {
    const r = await (await caches.open(AUDIO_CACHE)).match(driveKey(id));
    if (!r) return;
    const data = await new OfflineAudioContext(1, 1, 11025).decodeAudioData(await r.arrayBuffer());
    const db = levelOf(data);
    if (db == null) return;
    loud[id] = Math.round(db * 10) / 10;
    store.set("lp-loud", loud);
    if (cur?.id === id) applyNorm(true);
  } catch {} finally { measuring.delete(id); }
}
// gain for the current song: measured level first, live estimate otherwise
function normDb() {
  if (!norm || !cur || cur.type === "yt") return null;
  const L = cur.id in loud ? loud[cur.id] : live.length >= 12 ? gatedDb(live) : null;
  return L == null ? null : Math.max(NORM_MIN, Math.min(NORM_MAX, NORM_TARGET - L));
}
// push the gain and limiter settings into the graph; jumps fast on a new song, glides on live updates
function applyNorm(fast) {
  const d = normDb();
  if (normGain) {
    const t = eqCtx.currentTime;
    normGain.gain.setTargetAtTime(Math.pow(10, (d || 0) / 20), t, fast ? 0.05 : 1.5);
    limiter.threshold.value = norm ? -1 : 0;
    limiter.ratio.value = norm ? 20 : 1;
  }
  paintNorm(d);
}
// sample the raw level a few times a second while an unmeasured song plays
setInterval(() => {
  if (!norm || !meter || !cur || cur.type === "yt" || cur.id in loud || audio.paused) return;
  meter.getFloatTimeDomainData(mbuf);
  let sum = 0;
  for (const x of mbuf) sum += x * x;
  // the element volume is applied before the meter, undo it
  const v = audio.volume;
  if (v > 0.01) live.push(sum / mbuf.length / (v * v));
  if (live.length >= 12) applyNorm(false);
}, 250);
// called on every song change
function normTrack() {
  live = [];
  if (norm && cur && cur.type !== "yt" && cached.has(cur.id)) measure(cur.id);
  applyNorm(true);
}
function paintNorm(d = normDb()) {
  const b = $("#normBtn");
  b.classList.toggle("on", norm);
  b.setAttribute("aria-pressed", String(norm));
  $("#normVal").textContent = !norm ? "" : cur?.type === "yt" ? "tidak untuk YouTube"
    : d == null ? "mengukur…" : (d > 0 ? "+" : d < 0 ? "−" : "") + Math.abs(d).toFixed(1) + " dB";
}
$("#normBtn").onclick = () => {
  norm = !norm;
  store.set("lp-norm", norm);
  if (norm) { eqWake(); prepareAround(); }
  normTrack();
  toast(norm ? "Ratakan volume aktif" : "Ratakan volume mati", { ms: 1500 });
};
paintNorm();

// ------------------------------------------------------------------ a-b loop (buttons + draggable handles on the seek bar)
function updateAB() {
  const z = $("#loopzone"), d = P.dur();
  // the loop can only be on while both points exist
  if (A == null || B == null) abOn = false;
  // same buttons as the breakdown dock: the time sits on the button once a point is set
  $("#setA").textContent = A != null ? `A ${fmtTime(A)}` : "A";
  $("#setB").textContent = B != null ? `B ${fmtTime(B)}` : "B";
  $("#setA").classList.toggle("on", A != null);
  $("#setB").classList.toggle("on", B != null);
  $("#abToggle").textContent = abOn ? "On" : "Off";
  $("#abToggle").classList.toggle("on", abOn);
  // tombol pindah ke A hanya muncul kalau A sudah ada
  $("#gotoA").hidden = A == null;
  if (A != null && B != null && d) {
    z.style.display = "block";
    z.style.left = (A / d) * 100 + "%";
    z.style.width = ((B - A) / d) * 100 + "%";
    z.style.opacity = abOn ? "" : ".45";
  } else z.style.display = "none";
}
function setA() { if (!cur) return; A = P.time(); if (B != null && B <= A) B = null; updateAB(); }
function setB() { if (!cur) return; const t = P.time(); if (A == null) A = 0; if (t > A) { B = t; abOn = true; } updateAB(); if (B != null) P.seek(A); }
function toggleAB() { if (A != null && B != null) { abOn = !abOn; updateAB(); } }
function clearAB() { A = B = null; abOn = false; updateAB(); }
$("#setA").onclick = setA;
$("#setB").onclick = setB;
$("#abToggle").onclick = toggleAB;
$("#clearAB").onclick = clearAB;
// pindah playhead ke titik A tanpa mengubah loop
$("#gotoA").onclick = () => { if (A != null) P.seek(A); };

// ------------------------------------------------------------------ song parts (from a breakdown in the encore app)
const secBox = $("#lpSections");
const secCache = new Map(); // song key -> {duration, sections}
let secSong = null, secIdx = -1;
const secKey = (it) => (it.type === "yt" ? "yt_" : "gd_") + it.id;
const secParts = () => secSong?.sections || [];
const secEnd = (i) => secParts()[i + 1]?.t ?? secSong.duration;
const secAt = (t) => { let i = -1; secParts().forEach((p, j) => { if (p.t <= t + 1e-6) i = j; }); return i; };
// ask the encore app for the parts of the current song; quietly hides when it has none
async function loadSections(it) {
  secSong = null; paintSections();
  if (!it || appBase() == null) return;
  const key = secKey(it);
  if (!secCache.has(key)) {
    try {
      const r = await fetch(appBase() + "/api/sections/" + encodeURIComponent(key), { signal: AbortSignal.timeout(60000) });
      // only remember found parts; a song may be broken down later
      const s = r.ok ? await r.json() : null;
      if (s?.sections?.length) secCache.set(key, s);
    } catch {}
  }
  if (cur !== it) return;
  const s = secCache.get(key);
  secSong = s?.sections?.length && s.duration ? s : null;
  paintSections();
}
function paintSections() {
  secIdx = -1;
  secBox.replaceChildren();
  secBox.hidden = !secParts().length;
  const D = secSong?.duration || 1;
  secParts().forEach((p, i) => {
    const b = el("button", `sec sec-${p.kind}`, p.label);
    b.type = "button";
    b.title = `${p.label} · ${fmtTime(p.t)}–${fmtTime(secEnd(i))} (klik dua kali untuk loop A–B)`;
    b.style.left = `${(p.t / D) * 100}%`;
    b.style.width = `${((secEnd(i) - p.t) / D) * 100}%`;
    b.dataset.full = p.label;
    // click jumps to the part, double click turns it into the a-b loop
    b.onclick = () => { P.seek(p.t); render(); };
    b.ondblclick = () => { A = p.t; B = secEnd(i); abOn = true; updateAB(); P.seek(A); };
    secBox.append(b);
  });
  fitSections();
}
// narrow parts get a short label (chorus 2 -> c2)
const SEC_SHORT = { intro: "In", verse: "V", prechorus: "PC", chorus: "C", bridge: "Br", interlude: "Int", outro: "Out" };
function fitSections() {
  secParts().forEach((p, i) => {
    const b = secBox.children[i];
    if (!b) return;
    b.textContent = b.dataset.full;
    if (textOverflows(b)) b.textContent = SEC_SHORT[p.kind] + (p.label.match(/\d+$/)?.[0] || "");
  });
}
// refit when the strip changes width (window resize, or the playlist page becoming visible)
new ResizeObserver(fitSections).observe(secBox);
// highlight the part that is playing
function updateSections(t) {
  if (!secParts().length) return;
  const i = secAt(t);
  if (i === secIdx) return;
  secBox.children[secIdx]?.classList.remove("playing");
  secBox.children[i]?.classList.add("playing");
  secIdx = i;
}

// ------------------------------------------------------------------ markers (a, b, c... inside one recording, e.g. a full rehearsal)
// stored on the playlist item as marks: [{t, name}], sorted by time, so they travel with saved/shared playlists
const marksBox = $("#lpMarks");
const letter = (i) => String.fromCharCode(65 + (i % 26));
const markName = (m, i) => m.name || `Lagu ${i + 1}`;
const curMarks = () => cur?.marks || [];
const markAt = (marks, t) => { let i = -1; marks.forEach((m, j) => { if (m.t <= t + 0.05) i = j; }); return i; };
let marksDur = 0, markNow = -1, focusMark = -1;

// write a changed marker list back to the current song
function setMarks(marks) {
  if (!cur) return;
  marks.sort((a, b) => a.t - b.t);
  if (marks.length) cur.marks = marks; else delete cur.marks;
  save(); renderQueue(); paintMarks();
}
function addMark() {
  if (!cur) return;
  const t = Math.round(P.time() * 10) / 10;
  const marks = [...curMarks()];
  if (marks.some((m) => Math.abs(m.t - t) < 1)) { toast("Sudah ada penanda di sini"); return; }
  marks.push({ t, name: "" });
  marks.sort((a, b) => a.t - b.t);
  focusMark = marks.findIndex((m) => m.t === t);
  setMarks(marks);
  toast(`Penanda ${letter(focusMark < 0 ? marks.length - 1 : focusMark)} di ${fmtTime(t)}, ketik namanya`, { ms: 2000 });
}
$("#addMark").onclick = addMark;

// jump to a marker; another song first loads and starts right there
function playMark(i, t) {
  if (i === idx && cur) { P.seek(t); P.play(); render(); }
  else playIndex(i, true, t);
}

// small letter chips under a song in the queue (hover shows the name)
function markChips(it, i) {
  const box = el("div", "q-marks");
  it.marks.forEach((m, j) => {
    const b = el("button", "q-mark", letter(j));
    b.type = "button";
    b.title = `${markName(m, j)} · ${fmtTime(m.t)}`;
    b.setAttribute("aria-label", `Putar ${markName(m, j)} mulai ${fmtTime(m.t)}`);
    b.onclick = (e) => { e.stopPropagation(); playMark(i, m.t); };
    box.append(b);
  });
  return box;
}

// strip above the seek bar plus the editable list in the card
function paintMarks() {
  const marks = curMarks(), d = P.dur();
  marksDur = d; markNow = -1;
  marksBox.replaceChildren();
  marksBox.hidden = !marks.length || !d;
  if (d) marks.forEach((m, j) => {
    const b = el("button", "mark", letter(j));
    b.type = "button";
    b.title = `${markName(m, j)} · ${fmtTime(m.t)}`;
    b.style.left = `${(m.t / d) * 100}%`;
    b.onclick = () => { P.seek(m.t); render(); };
    marksBox.append(b);
  });
  // card list: letter, time, name field, move to now, delete
  const rows = marks.map((m, j) => {
    const li = el("li", "mark-row");
    const go = el("button", "pl-slot", letter(j));
    go.type = "button"; go.title = `Lompat ke ${fmtTime(m.t)}`;
    go.onclick = () => { P.seek(m.t); P.play(); render(); };
    const time = el("span", "mark-time", fmtTime(m.t));
    const inp = el("input", "mark-name");
    inp.value = m.name; inp.placeholder = `Lagu ${j + 1}`; inp.maxLength = 60;
    inp.setAttribute("aria-label", `Nama penanda ${letter(j)}`);
    // typing a name must not trigger the player shortcuts
    inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter" || e.key === "Escape") inp.blur(); };
    inp.onchange = () => { const l = curMarks().map((x) => ({ ...x })); if (!l[j]) return; l[j].name = inp.value.trim(); setMarks(l); };
    const now = el("button", "icon-btn");
    now.type = "button"; now.title = "Pindah ke posisi sekarang"; now.append(icon("refresh"));
    now.onclick = () => { const l = curMarks().map((x) => ({ ...x })); l[j].t = Math.round(P.time() * 10) / 10; setMarks(l); };
    const del = el("button", "icon-btn");
    del.type = "button"; del.title = "Hapus penanda"; del.append(icon("x"));
    del.onclick = () => {
      const old = curMarks(), it = cur;
      setMarks(old.filter((_, k) => k !== j));
      toast(`Penanda ${letter(j)} dihapus`, { action: "Urungkan", onAction: () => { if (cur === it) setMarks([...old]); } });
    };
    li.append(go, time, inp, now, del);
    return li;
  });
  $("#markList").replaceChildren(...rows);
  $("#markList").hidden = !marks.length;
  $("#markHint").hidden = marks.length > 0;
  $("#addMark").disabled = !cur;
  if (focusMark >= 0) { $$("#markList .mark-name")[focusMark]?.focus(); focusMark = -1; }
}
// repaint once the duration is known, and highlight the marker that is playing
function updateMarks(t, d) {
  if (!curMarks().length) return;
  if (d && d !== marksDur) { paintMarks(); return; }
  const i = markAt(curMarks(), t);
  if (i === markNow) return;
  marksBox.children[markNow]?.classList.remove("playing");
  marksBox.children[i]?.classList.add("playing");
  $$("#markList .mark-row")[markNow]?.classList.remove("playing");
  $$("#markList .mark-row")[i]?.classList.add("playing");
  $$("#queue .q-item.cur .q-mark").forEach((b, k) => b.classList.toggle("playing", k === i));
  markNow = i;
}

// ------------------------------------------------------------------ seek bar
const bar = $("#bar");
let dragging = false, abDrag = null;
const posAt = (e) => { const r = bar.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
function seekFromEvent(e) { const p = posAt(e); P.seek(p * P.dur()); render(p); }
bar.addEventListener("pointerdown", (e) => {
  if (!cur) return;
  const h = e.target.closest(".ab-handle");
  bar.setPointerCapture(e.pointerId);
  if (h) { abDrag = h.dataset.h; return; }
  dragging = true;
  bar.classList.add("drag");
  seekFromEvent(e);
});
bar.addEventListener("pointermove", (e) => {
  const d = P.dur();
  const tip = $("#seekTip");
  if (d) { const p = posAt(e); tip.hidden = false; tip.style.left = p * 100 + "%"; tip.textContent = fmtTime(p * d); }
  if (abDrag && d) {
    const t = posAt(e) * d;
    if (abDrag === "A") A = Math.min(t, B - 0.2);
    else B = Math.max(t, A + 0.2);
    updateAB();
  } else if (dragging) seekFromEvent(e);
});
bar.addEventListener("pointerleave", () => { if (!dragging && !abDrag) $("#seekTip").hidden = true; });
bar.addEventListener("pointerup", () => {
  if (abDrag) P.seek(A);
  dragging = false; abDrag = null;
  bar.classList.remove("drag");
  $("#seekTip").hidden = true;
});
bar.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); P.seek(P.time() - 5); }
  if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); P.seek(P.time() + 5); }
});

let lastPlaying = null;
function render(pOverride) {
  const t = P.time(), d = P.dur(), p = pOverride ?? (d ? t / d : 0);
  $("#fill").style.width = p * 100 + "%";
  $("#knob").style.left = p * 100 + "%";
  $("#cur").textContent = fmtTime(pOverride != null ? pOverride * d : t);
  $("#dur").textContent = fmtTime(d);
  updateSections(pOverride != null ? pOverride * d : t);
  updateMarks(pOverride != null ? pOverride * d : t, d);
  const pl = !!isPlaying();
  if (pl !== lastPlaying) {
    lastPlaying = pl;
    setIcon($("#play"), pl ? "pause" : "play");
    $("#player").classList.toggle("playing", pl);
    $("#navEq").hidden = !pl;
    if (list.length) renderQueue();
    updateMediaSession();
  }
}
// a clip ends at its own end time, like the song ending; clipDone stops it firing again until the playhead is back inside
let clipDone = false;
function checkClipEnd() {
  if (!cur?.end || !isPlaying()) return;
  if (P.time() < cur.end) { clipDone = false; return; }
  if (clipDone) return;
  clipDone = true;
  if (repeat === "one" || autonext || repeat === "all") onEnded();
  else { P.pause(); P.seek(cur.start || 0); }
}
setInterval(() => {
  if (!cur) return;
  checkClipEnd();
  if (abOn && A != null && B != null && P.time() >= B) P.seek(A);
  if (!dragging) render();
}, 150);
audio.onloadedmetadata = () => { updateAB(); render(); };

// ------------------------------------------------------------------ keyboard
// clicking the youtube video moves focus into its iframe, where youtube's own shortcuts would take over.
// hand focus straight back so encore's shortcuts keep working.
window.addEventListener("blur", () => setTimeout(() => {
  if (document.activeElement?.tagName === "IFRAME") { document.activeElement.blur(); window.focus(); }
}, 0));
onKeys("playlist", (e) => {
  const act = {
    " ": togglePlay, k: togglePlay,
    n: () => nextTrack(false), r: cycleRepeat, p: prevTrack, s: stop,
    arrowleft: () => P.seek(P.time() - 5), arrowright: () => P.seek(P.time() + 5),
    j: () => P.seek(P.time() - 10), l: () => P.seek(P.time() + 10),
    "[": () => applyRate(rate - 0.05), "]": () => applyRate(rate + 0.05),
    "-": () => setPitch(songPitch() - 1), "=": () => setPitch(songPitch() + 1), "+": () => setPitch(songPitch() + 1),
    a: setA, b: setB, c: clearAB, t: addMark, m: () => setMuted(!muted),
    arrowup: () => nudgeVol(5), arrowdown: () => nudgeVol(-5),
  }[e.key.toLowerCase()];
  // a focused range slider already handles its own arrows
  if (e.target.type === "range" && e.key.startsWith("Arrow")) return;
  if (act) { e.preventDefault(); act(); }
});

// ------------------------------------------------------------------ offline copies of drive audio
// each drive song is downloaded once into cache storage, then played from the device: no data on replay,
// works offline, instant seeking. songs are fetched one by one in playlist order, from the current one.
const AUDIO_CACHE = "encore-audio-v1";
const hasCache = "caches" in window;
const driveKey = (id) => "/drive?id=" + encodeURIComponent(id);
const cached = new Set(), failed = new Set(), progress = new Map(), blobURLs = new Map();
let prefetching = false;

function paintDl(e, id) {
  e.className = "q-dl" + (cached.has(id) ? " ok" : "");
  e.textContent = cached.has(id) ? "✓ offline" : progress.has(id) ? `${progress.get(id)}%` : "";
}
const repaintDl = (id) => $$(`[data-dl="${id}"]`).forEach((e) => paintDl(e, id));

async function loadCachedIds() {
  if (!hasCache) return;
  try { (await (await caches.open(AUDIO_CACHE)).keys()).forEach((r) => { const id = new URL(r.url).searchParams.get("id"); if (id) cached.add(id); }); } catch {}
}
async function cachedURL(id) {
  try { const r = await (await caches.open(AUDIO_CACHE)).match(driveKey(id)); if (r) return URL.createObjectURL(await r.blob()); } catch {}
  return null;
}
// songs the encore app on this computer already holds: taken from there instead of drive
const onApp = new Set();
const appURL = (id) => appBase() + "/api/audio/" + encodeURIComponent(id);
async function loadAppIds(timeout = 3000) {
  if (appBase() == null) return;
  try {
    const r = await fetch(appBase() + "/api/audio", { signal: AbortSignal.timeout(timeout) });
    if (r.ok) (await r.json()).forEach((id) => onApp.add(id));
  } catch {}
}
// hand a copy to the app so the other page doesn't download it again
async function giveToApp(id, blob) {
  if (appBase() == null || onApp.has(id)) return;
  try {
    const r = await fetch(appURL(id), { method: "PUT", headers: { "content-type": blob.type || "application/octet-stream" }, body: blob });
    if (r.ok) onApp.add(id);
  } catch {}
}
// delete the app's copies of songs no longer in the playlist (older apps without delete just say no)
async function pruneApp(keep) {
  if (appBase() == null) return;
  await loadAppIds();
  for (const id of [...onApp]) {
    if (keep.has(id)) continue;
    try { const r = await fetch(appURL(id), { method: "DELETE" }); if (r.ok) onApp.delete(id); } catch {}
  }
}
// songs cached here before the app had them: pass them over one by one in the background
async function shareCached() {
  if (appBase() == null || !hasCache) return;
  for (const id of [...cached]) {
    if (onApp.has(id)) continue;
    try { const r = await (await caches.open(AUDIO_CACHE)).match(driveKey(id)); if (r) await giveToApp(id, await r.blob()); } catch {}
  }
}
// one download per song, even when the player and the background fetch ask at the same time
const inFlight = new Map();
function cacheDrive(id) {
  if (cached.has(id)) return Promise.resolve(true);
  if (!inFlight.has(id)) inFlight.set(id, downloadDrive(id).finally(() => inFlight.delete(id)));
  return inFlight.get(id);
}
async function downloadDrive(id) {
  const fromApp = onApp.has(id);
  try {
    let r = fromApp ? await fetch(appURL(id)).catch(() => null) : null;
    if (!r?.ok) r = await fetch(driveKey(id));
    const type = r.headers.get("content-type") || "";
    if (!r.ok || !/^(audio|video)\/|octet-stream/.test(type)) return false;
    const total = +r.headers.get("content-length") || 0, reader = r.body.getReader(), chunks = [];
    let got = 0, shown = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct !== shown) { shown = pct; progress.set(id, pct); repaintDl(id); }
    }
    const blob = new Blob(chunks, { type });
    await (await caches.open(AUDIO_CACHE)).put(driveKey(id), new Response(blob, { headers: { "Content-Type": type, "Content-Length": String(blob.size) } }));
    cached.add(id);
    giveToApp(id, blob);
    return true;
  } catch { return false; }
  finally { progress.delete(id); repaintDl(id); }
}
async function prefetchAll() {
  if (!hasCache || prefetching || navigator.connection?.saveData) return;
  prefetching = true;
  try {
    await loadAppIds(); // see what the app already holds before asking drive
    for (;;) {
      const start = Math.max(idx, 0), order = [...list.slice(start), ...list.slice(0, start)];
      // local files only come from the app (added on the other page)
      const it = order.find((x) => (x.type === "drive" || (x.type === "file" && onApp.has(x.id))) && !cached.has(x.id) && !failed.has(x.id));
      if (!it) break;
      if (await cacheDrive(it.id)) { prepareAround(); renderQueue(); } else failed.add(it.id);
    }
    await shareCached();
  } finally { prefetching = false; }
}
// drive ids worth keeping cached: the active list, plus every saved playlist (so switching
// between saved playlists reuses what's already downloaded instead of fetching it again)
function keepCachedIds() {
  const ids = new Set(list.filter((x) => x.type !== "yt").map((x) => x.id));
  for (const s of getSaved()) for (const x of s.list) if (x.type !== "yt") ids.add(x.id);
  return ids;
}
// drop downloads of songs that left the playlist AND aren't in any saved playlist either;
// songs still referenced anywhere are kept and reused. fromEdit: the user changed the playlist
// here, so the app's copies go too (not on boot or sync, where this page's list may still be stale)
async function pruneCache(fromEdit = false) {
  const keep = keepCachedIds();
  if (fromEdit) pruneApp(keep);
  if (!hasCache) return;
  // forget levels of songs that left the playlist
  Object.keys(loud).forEach((id) => { if (!keep.has(id)) delete loud[id]; });
  store.set("lp-loud", loud);
  try {
    const c = await caches.open(AUDIO_CACHE);
    for (const r of await c.keys()) {
      const id = new URL(r.url).searchParams.get("id");
      if (!keep.has(id)) { await c.delete(r); cached.delete(id); }
    }
  } catch {}
}
// keep ready-to-play copies of the current, next and previous songs so playback starts instantly,
// even from the lock screen.
async function prepareAround() {
  if (!hasCache || idx < 0 || !list.length) return;
  const n = list.length;
  const want = new Set([idx, (idx + 1) % n, (idx - 1 + n) % n].map((i) => list[i]).filter((x) => x && x.type !== "yt").map((x) => x.id));
  for (const [id, u] of blobURLs) if (!want.has(id) && audio.src !== u) { URL.revokeObjectURL(u); blobURLs.delete(id); }
  for (const id of want) if (cached.has(id) && !blobURLs.has(id)) { const u = await cachedURL(id); if (u) blobURLs.set(id, u); }
  // measure the current and neighbouring songs so their gain is ready when they start
  if (norm) for (const id of want) if (cached.has(id)) await measure(id);
}

// ------------------------------------------------------------------ lock-screen & headphone controls
function updateMediaSession() {
  if (!("mediaSession" in navigator) || !cur) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: cur.title || "Encore", artist: cur.type === "drive" ? "Google Drive" : srcName(cur),
      album: `Playlist · ${idx + 1}/${list.length}`, artwork: [{ src: "/icon-512.png", sizes: "512x512", type: "image/png" }],
    });
    navigator.mediaSession.playbackState = isPlaying() ? "playing" : "paused";
  } catch {}
}
if ("mediaSession" in navigator) {
  const h = {
    play: () => P.play(), pause: () => P.pause(), stop, nexttrack: () => nextTrack(false), previoustrack: prevTrack,
    seekbackward: (d) => P.seek(P.time() - (d.seekOffset || 10)), seekforward: (d) => P.seek(P.time() + (d.seekOffset || 10)),
    seekto: (d) => P.seek(d.seekTime),
  };
  for (const [k, fn] of Object.entries(h)) { try { navigator.mediaSession.setActionHandler(k, fn); } catch {} }
}

// the online site or the app changed the playlist: take it over, the song that is playing keeps playing
onRemote((keys) => {
  if (!keys.some((k) => k.startsWith("lp-"))) return;
  const playing = cur && `${cur.type}:${cur.id}`;
  list = store.get("lp-playlist", []);
  repeat = store.get("lp-repeat", "off");
  shuffle = store.get("lp-shuffle", false);
  autonext = store.get("lp-autonext", true);
  paintModes();
  setName(store.get("lp-name", null));
  const same = list.findIndex((x) => `${x.type}:${x.id}` === playing);
  // same song keeps playing, but take its new data (markers edited on the other page)
  if (same >= 0) { idx = same; cur = list[same]; paintMarks(); }
  else {
    idx = Math.min(Math.max(store.get("lp-index", 0), 0), list.length - 1);
    if (!list.length) showEmptyPlayer();
    else if (!isPlaying()) playIndex(idx, false);
  }
  list.forEach(fetchTitle);
  renderQueue();
  activeSaved = store.get("lp-active-saved", null);
  renderSlots(); paintState();
  if (savedDlg.open) renderSaved();
});

// ------------------------------------------------------------------ boot
export async function initPlaylist() {
  paintModes(); applyRate(rate); setName(store.get("lp-name", null)); renderQueue(); renderSlots();
  list.forEach(fetchTitle);
  await loadCachedIds();
  await loadAppIds(1500); // so the first song can come from the app
  if (list.length) { idx = Math.min(Math.max(idx, 0), list.length - 1); await prepareAround(); playIndex(idx, false); }
  else showEmptyPlayer();
  renderQueue(); pruneCache(); prefetchAll();
  try { navigator.storage?.persist?.(); } catch {}
  server.onChange(() => renderQueue());
  // just connected to the encore app: take its songs and give it the ones cached here
  addEventListener("encore-connected", () => { prefetchAll(); loadSections(cur); });
}
