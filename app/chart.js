// angka (nashville number) chord chart: made from a breakdown, then edited as plain text.
// one line per row: "Label | 6m . . . | 4 . . . |", a line without "|" is a title or a note.

// pitch class of a note name like "F#" or "Bb"
const NATURAL = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function pc(name) {
  let p = NATURAL[name?.[0]];
  if (p == null) return null;
  for (const c of name.slice(1)) p += c === "#" ? 1 : c === "b" ? -1 : 0;
  return ((p % 12) + 12) % 12;
}

// scale degree above do, sharps for the notes in between (6# like on church charts)
const DEG = ["1", "1#", "2", "2#", "3", "4", "4#", "5", "5#", "6", "6#", "7"];
// degrees whose chord is minor in the key; a major chord there is written "Maj" so it stands out (3Maj)
const MINOR_DEG = new Set([2, 4, 9]);

// pitch class of do for a key like "A minor" (do of a minor key is its relative major: Am -> C)
export function doOf(key) {
  const [root, mode] = (key || "C major").split(" ");
  const p = pc(root) ?? 0;
  return mode === "minor" ? (p + 3) % 12 : p;
}

// chord label ("Am7", "C/E", "N") as a number relative to do ("6m7", "1/3", "N.C.")
export function numberOf(label, doPc) {
  if (!label || label === "N") return "N.C.";
  const m = /^([A-G][#b]?)(.*?)(?:\/([A-G][#b]?))?$/.exec(label);
  if (!m) return label;
  const deg = (n) => DEG[(pc(n) - doPc + 12) % 12];
  const d = (pc(m[1]) - doPc + 12) % 12;
  const q = m[2] === "" && MINOR_DEG.has(d) ? "Maj" : m[2];
  return DEG[d] + q + (m[3] ? "/" + deg(m[3]) : "");
}

// chart text from sheet bars ({s, e, slots: [{t, label}]}); 4 bars per row, a new row on every new part.
// o.sectionAt(t) names the part, o.doAt(t) is do's pitch class, o.keyText(t) the "Do = C (Am)" line.
// returns the text and each bar's time, in the order the bars appear in the text
export function generateChart(bars, o) {
  const first = bars[0]?.s ?? 0;
  let key = o.keyText(first);
  const lines = [`${o.title || "Tanpa judul"}    ${key}`];
  const times = [];
  let row = [], label = "", sec = null;
  // write the row being built
  const flush = () => {
    if (row.length) lines.push(`${label.padEnd(14)}| ${row.join(" | ")} |`);
    row = [];
    label = "";
  };
  for (const bar of bars) {
    const s = o.sectionAt(bar), k = o.keyText(bar.s);
    // a new part (or a key change) starts a new block, with its name on the first row
    if (s !== sec || k !== key) {
      flush();
      lines.push("");
      if (k !== key) { lines.push(k); key = k; }
      // a key change inside a part keeps going without its name again
      label = s !== sec ? s : "";
      sec = s;
    }
    if (row.length === 4) flush();
    // the number at the start of a bar and where the chord changes, a dot on every beat it holds
    const doPc = o.doAt(bar.s);
    let prev = null;
    row.push(bar.slots.map((x) => {
      const changed = x.label !== prev;
      prev = x.label;
      return changed ? numberOf(x.label, doPc) : ".";
    }).join(" "));
    times.push({ s: bar.s, e: bar.e, beats: bar.slots.map((x) => x.t) });
  }
  flush();
  return { text: lines.join("\n"), times };
}

// chart text as lines: title (first text line), note, row (label + bar texts) or gap
export function parseChart(text) {
  let titled = false;
  return String(text || "").split("\n").map((raw) => {
    const line = raw.trimEnd();
    if (!line.trim()) return { type: "gap" };
    const i = line.indexOf("|");
    if (i < 0) {
      const type = titled ? "note" : "title";
      titled = true;
      return { type, text: line.trim() };
    }
    titled = true;
    const bars = line.slice(i + 1).split("|").map((b) => b.trim());
    if (bars.at(-1) === "") bars.pop();
    return { type: "row", label: line.slice(0, i).trim(), bars };
  });
}
