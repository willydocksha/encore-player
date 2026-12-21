// boot: routes, cross-section wiring, shortcuts, service worker

import { $, router, server, store, onlineSite } from "./core.js";
import { initPlaylist, onSendToBass, onSendFileToBass, importShared } from "./playlist.js";
import { initBass, enterBassHome, enterSong, leaveSong, submitLink, uploadFile } from "./bass.js";
import { startTour, maybeStartTour } from "./tour.js";
import { initEar, enterEar } from "./ear.js";
import { initTuner, enterTuner } from "./tuner.js";
import { initMetronome, enterMetronome } from "./metronome.js";
import { checkUiUpdate } from "./uiupdate.js";
import { checkAppUpdate } from "./appupdate.js";

router.add(/^#\/?(?:\?copy=(\w+))?$/, "playlist", (code) => {
  leaveSong();
  document.title = "Encore";
  // opened from a "copy to phone" qr: tidy the address, then fetch the shared list
  if (code) { history.replaceState(null, "", "#/"); importShared(code); }
});
router.add(/^#\/perfect-pitch\/?$/, "ear", () => { leaveSong(); enterEar(); document.title = "Perfect Pitch · Encore"; });
router.add(/^#\/tuner\/?$/, "tuner", () => { leaveSong(); enterTuner(); document.title = "Tuner · Encore"; });
router.add(/^#\/metronome\/?(?:\?sync=(\w+))?$/, "metro", (code) => { leaveSong(); enterMetronome(code); document.title = "Metronome · Encore"; });
router.add(/^#\/breakdown\/?$/, "bass", () => enterBassHome());
router.add(/^#\/breakdown\/(\w+)$/, "song", (id) => enterSong(id));
// older links (ngulik, bass section, delve)
router.add(/^#\/(?:bass|ngulik)\/?$/, "bass", () => router.go("#/breakdown"));
router.add(/^#\/(?:ngulik|bass\/song|song)\/(\w+)$/, "song", (id) => router.go(`#/breakdown/${id}`));

onSendToBass((url, title) => submitLink(url, title));
onSendFileToBass((file, title) => uploadFile(file, title));
$("#shortcutsBtn").onclick = () => $("#shortcuts").showModal();
$("#tourBtn").onclick = () => startTour();

// fold the sidebar down to icons (desktop), remembered per device
function setFolded(on) {
  document.querySelector(".shell").classList.toggle("nav-folded", on);
  const label = on ? "Buka menu" : "Lipat menu";
  $("#navFold").title = label;
  $("#navFold").setAttribute("aria-label", label);
  $("#navFold").setAttribute("aria-expanded", String(!on));
  store.set("nav-folded", on);
  // canvases size themselves on resize: once now, once after the width animation
  dispatchEvent(new Event("resize"));
  setTimeout(() => dispatchEvent(new Event("resize")), 250);
}
setFolded(store.get("nav-folded", false));
$("#navFold").onclick = () => setFolded(!document.querySelector(".shell").classList.contains("nav-folded"));

initBass();
initPlaylist();
initEar();
initTuner();
initMetronome();
// its first, synchronous part only saved the defaults; from here on saved changes count as the newest (sync.js)
store.booting = false;
// the bass pages depend on the local server, so learn whether it is there before routing
// opened by the app itself (?app=1): connect right away instead of waiting for a click, and tidy the address
const fromApp = onlineSite && /[?&]app=1\b/.test(location.search);
if (fromApp) history.replaceState(null, "", location.pathname + location.hash);
server.check({ prompt: fromApp }).then(() => { router.resolve(); maybeStartTour(); if (server.mode === "app") checkAppUpdate(); });
// each page shows its own tour the first time it is opened
addEventListener("hashchange", () => maybeStartTour());

// encore app: newer ui from the online site, applied with a reload
checkUiUpdate();

if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("/sw.js").catch(() => {});
