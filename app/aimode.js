// breakdown modes: "classic" (built into the app, no ai) and "ai" (the separately downloaded engine)

import { $, store, server } from "./core.js";

export const getMode = () => (store.get("bd-mode", "classic") === "ai" && server.ai?.installed ? "ai" : "classic");
export const setMode = (m) => store.set("bd-mode", m);

const PARTS = ["bass", "vocals", "drums", "poly", "sections"];
// parts of the last choice, comma separated (all when never chosen)
const savedParts = () => (store.get("bd-parts", "") || PARTS.join(",")).split(",").filter((p) => PARTS.includes(p));
let chosen = PARTS.join(",");
// parts picked in the last pickMode() dialog, for the upload form
export const getParts = () => chosen;

// short labels for chips
export const MODE_LABEL = { classic: "Cepat", ai: "Detail (AI)" };

// ask which mode to use for one song; resolves "classic" | "ai", or null when closed.
// job: a song analyzed before, its own mode and parts are preselected instead of the last choice
export async function pickMode(title, job) {
  const d = $("#modeDialog");
  $("#modeSong").textContent = title || "";
  $("#modeSong").hidden = !title;
  $("#modeAiNote").textContent = server.ai?.installed
    ? "6 instrumen terpisah, not lebih akurat. Beberapa menit per lagu."
    : server.ai?.update
      ? "6 instrumen terpisah, not lebih akurat. Mesin AI versi baru tersedia, perlu download ulang."
      : "6 instrumen terpisah, not lebih akurat. Perlu download mesin AI sekali dulu.";
  // last choice (or the song's own) gets the primary look and keyboard focus
  const last = job?.result_mode ? (job.result_mode === "ai" && server.ai?.installed ? "ai" : "classic") : getMode();
  d.querySelectorAll(".mode-opt").forEach((b) => b.classList.toggle("last", b.value === last));
  // part checkboxes: restore the last choice; the mode buttons need at least one
  const boxes = [...d.querySelectorAll("#modeParts input")];
  const saved = job?.parts?.length ? job.parts : savedParts();
  boxes.forEach((b) => { b.checked = saved.includes(b.value); });
  const sync = () => d.querySelectorAll(".mode-opt").forEach((b) => { b.disabled = !boxes.some((x) => x.checked); });
  boxes.forEach((b) => { b.onchange = sync; });
  sync();
  d.returnValue = "";
  d.showModal();
  d.querySelector(`.mode-opt[value="${last}"]`).focus();
  const m = await new Promise((resolve) => d.addEventListener("close", () => resolve(d.returnValue), { once: true }));
  if (m !== "classic" && m !== "ai") return null;
  chosen = boxes.filter((b) => b.checked).map((b) => b.value).join(",");
  // detail needs the engine; installing it can be cancelled
  if (m === "ai" && !(await ensureAi())) return null;
  setMode(m);
  store.set("bd-parts", chosen);
  return m;
}

async function aiStatus() {
  try {
    const r = await fetch(server.url("/api/health"), { cache: "no-store" });
    server.ai = (await r.json()).ai;
  } catch { /* app closed */ }
  return server.ai || {};
}

const mb = (n) => `${Math.round(n / 1e6)} MB`;

// download speed, smoothed over the last few polls so it doesn't jump around
const speed = { got: 0, at: 0, bps: 0 };
function trackSpeed(got) {
  const at = performance.now();
  if (speed.at && got >= speed.got && at > speed.at) {
    const now = ((got - speed.got) * 1000) / (at - speed.at);
    speed.bps = speed.bps ? speed.bps * 0.7 + now * 0.3 : now;
  } else speed.bps = 0; // a new download (or the first poll after a refresh)
  speed.got = got;
  speed.at = at;
}
const rate = () => (speed.bps > 0 ? ` · ${(speed.bps / 1e6).toLocaleString("id-ID", { maximumFractionDigits: 1 })} MB/s` : "");

// first-install texts come from index.html; an app update that needs a newer engine says so instead
const FIRST = {};
const UPDATE = {
  aiTitle: "Mesin AI versi baru tersedia",
  aiIntro: "Update Encore App ini butuh mesin AI versi baru, jadi mesin yang lama tidak bisa dipakai lagi. Download ulang sekali saja, mode cepat tetap jalan selama menunggu:",
  aiInstallLabel: "Download ulang mesin AI",
};
function paintTexts(update) {
  for (const id of Object.keys(UPDATE)) {
    // keep the original markup (bold words) to put back
    FIRST[id] ??= $(`#${id}`).innerHTML;
    if (update) $(`#${id}`).textContent = UPDATE[id];
    else $(`#${id}`).innerHTML = FIRST[id];
  }
}

function paint(st) {
  paintTexts(!!st.update);
  const busy = st.state === "installing" || st.state === "unpacking";
  $("#aiProgress").hidden = !busy;
  $("#aiInstall").disabled = busy;
  // short label so both buttons fit; the hint lives in the progress text
  $("#aiLater").textContent = busy ? "Tutup" : "Nanti saja";
  $("#aiError").hidden = !st.error;
  $("#aiError").textContent = st.error || "";
  if (st.state === "unpacking") {
    $("#aiBar").style.width = "100%";
    $("#aiProgressText").textContent = "Memasang mesin AI…";
  } else if (busy) {
    const p = st.total ? st.got / st.total : 0;
    trackSpeed(st.got || 0);
    $("#aiBar").style.width = `${Math.round(p * 100)}%`;
    $("#aiProgressText").textContent = st.total
      ? `Mengunduh ${Math.round(p * 100)}% · ${mb(st.got)} dari ${mb(st.total)}${rate()}. Boleh ditutup atau di-refresh, download tetap jalan.`
      : "Menghubungi server…";
  }
}

// resolves true once the engine is installed, false if the dialog is closed first
export async function ensureAi() {
  if ((await aiStatus()).installed) return true;
  const d = $("#aiDialog");
  let timer = null;
  const watch = async () => {
    const st = await aiStatus();
    paint(st);
    if (st.installed) { d.close("ok"); return; }
    if (st.state === "installing" || st.state === "unpacking") timer = setTimeout(watch, 700);
  };
  $("#aiInstall").onclick = async () => {
    $("#aiError").hidden = true;
    try { await fetch(server.url("/api/ai/install"), { method: "POST" }); } catch { /* shown by watch */ }
    watch();
  };
  d.returnValue = "";
  paint(server.ai || {});
  d.showModal();
  watch();
  return new Promise((resolve) => d.addEventListener("close", () => { clearTimeout(timer); resolve(d.returnValue === "ok"); }, { once: true }));
}
