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

// ask which mode to use for one song; resolves "classic" | "ai", or null when closed
export async function pickMode(title) {
  const d = $("#modeDialog");
  $("#modeSong").textContent = title || "";
  $("#modeSong").hidden = !title;
  $("#modeAiNote").textContent = server.ai?.installed
    ? "6 instrumen terpisah, not lebih akurat. Beberapa menit per lagu."
    : server.ai?.update
      ? "6 instrumen terpisah, not lebih akurat. Mesin AI versi baru tersedia, perlu download ulang."
      : "6 instrumen terpisah, not lebih akurat. Perlu download mesin AI sekali dulu.";
  // last choice gets the primary look and keyboard focus
  const last = getMode();
  d.querySelectorAll(".mode-opt").forEach((b) => b.classList.toggle("last", b.value === last));
  // part checkboxes: restore the last choice; the mode buttons need at least one
  const boxes = [...d.querySelectorAll("#modeParts input")];
  const saved = savedParts();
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
    $("#aiBar").style.width = `${Math.round(p * 100)}%`;
    $("#aiProgressText").textContent = st.total ? `Mengunduh ${mb(st.got)} dari ${mb(st.total)}. Boleh ditutup, download tetap jalan.` : "Menghubungi server…";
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
