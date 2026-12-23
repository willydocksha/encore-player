"""audio pipeline: fetch -> separate -> transcribe bass -> detect chords/beats/key."""

from __future__ import annotations

import contextlib
import html
import io
import http.cookiejar
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Callable

import librosa
import numpy as np
import scipy.ndimage
import soundfile as sf

SR = 44100
# bump when the analysis changes enough that old results are worth redoing
PIPELINE_VERSION = 12
# stems saved for the player mixer, in display order
STEMS = ("drums", "bass", "vocals", "guitar", "piano", "other")
NOTE_NAMES_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
NOTE_NAMES_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]

Progress = Callable[[str, float], None]


# ---------------------------------------------------------------- fetch

def ffmpeg() -> str:
    """the ffmpeg bundled with the app (imageio-ffmpeg), else the one on PATH."""
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return shutil.which("ffmpeg") or "ffmpeg"


def device() -> str:
    """fastest torch device here: apple gpu, nvidia gpu, else cpu."""
    import torch

    if torch.backends.mps.is_available():
        return "mps"
    return "cuda" if torch.cuda.is_available() else "cpu"


def ffmpeg_to_wav(src: Path, dst: Path) -> None:
    subprocess.run(
        [ffmpeg(), "-y", "-loglevel", "error", "-i", str(src), "-ac", "2", "-ar", str(SR), str(dst)],
        check=True,
    )


# recordings longer than this are handled the memory-lean way (a full service, not a single song)
LONG_SONG = 600.0
# longest recording the sections model gets; longer ones use the audio heuristic
SECTIONS_MODEL_MAX = 1200.0


def load_mono(path: Path, sr: int) -> tuple[np.ndarray, int]:
    """librosa.load(path, sr=sr, mono=True), but a long file is read and resampled block by block.

    librosa reads the whole stereo file at 44.1 khz first: ~2 gb for a 1h45 recording, per call.
    """
    info = sf.info(path)
    if info.duration <= LONG_SONG:
        return librosa.load(path, sr=sr, mono=True)
    # librosa's own soxr (no new import, so the ai engine runtime stays the same)
    soxr = __import__("soxr")

    out = np.empty(int(np.ceil(info.frames * sr / info.samplerate)) + sr, dtype=np.float32)
    got = 0
    stream = soxr.ResampleStream(info.samplerate, sr, 1, dtype="float32", quality="HQ")
    with sf.SoundFile(path) as f:
        blocks = f.blocks(blocksize=info.samplerate * 30, dtype="float32", always_2d=True)
        for block in blocks:
            # same downmix as librosa: the mean of the channels
            y = stream.resample_chunk(block.mean(1), last=False)
            out[got:got + len(y)] = y
            got += len(y)
    y = stream.resample_chunk(np.zeros(0, dtype=np.float32), last=True)
    out[got:got + len(y)] = y
    got += len(y)
    return out[:got], sr


def ffmpeg_to_mp3(src: Path, dst: Path) -> None:
    subprocess.run(
        [ffmpeg(), "-y", "-loglevel", "error", "-i", str(src), "-b:a", "192k", str(dst)],
        check=True,
    )


def fetch_youtube(url: str, workdir: Path, on_progress: Callable[[float], None] | None = None) -> tuple[Path, str]:
    import time

    import yt_dlp

    def hook(d: dict) -> None:
        if on_progress and d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if total:
                on_progress(min(1.0, d.get("downloaded_bytes", 0) / total))

    opts = {
        "format": "bestaudio/best",
        "outtmpl": str(workdir / "download.%(ext)s"),
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "retries": 5,
        "progress_hooks": [hook],
    }
    # youtube needs a js runtime: use deno or node when this computer has one
    runtimes = {name: {"path": shutil.which(name)} for name in ("deno", "node") if shutil.which(name)}
    if runtimes:
        opts["js_runtimes"] = runtimes
    # opt-in: reuse the youtube login of a local browser when youtube asks to sign in
    browser = os.environ.get("DELVE_YT_COOKIES_BROWSER", "").strip()
    if browser:
        opts["cookiesfrombrowser"] = (browser,)

    # youtube randomly answers 403 on the first try; a fresh attempt usually works
    last: Exception | None = None
    for attempt in range(4):
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(url, download=True)
                path = Path(ydl.prepare_filename(info))
            return path, info.get("title") or "YouTube audio"
        except yt_dlp.utils.DownloadError as e:
            msg = str(e).lower()
            # login walls do not go away on retry
            if "sign in" in msg or "login" in msg or "members-only" in msg or "private video" in msg:
                raise RuntimeError(
                    "video ini butuh login YouTube (private, members-only, age-restricted, "
                    "atau YouTube sedang curiga bot). Coba video lain atau upload file audionya."
                ) from e
            if "unavailable" in msg and "country" in msg:
                raise RuntimeError("video ini tidak tersedia di negaramu") from e
            last = e
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"gagal download dari YouTube: {last}")


DRIVE_PRIVATE_MSG = ("File Google Drive tidak publik. Bagikan sebagai “Siapa saja yang memiliki link”, "
                     "lalu salin ulang link-nya dari tombol Bagikan.")


def drive_id(url: str) -> str | None:
    """drive link -> "<file id>" or "<file id>.<resource key>" (old files shared before 2021)."""
    q = urllib.parse.urlparse(url)
    m = re.search(r"/d/([\w-]{10,})", q.path)
    params = urllib.parse.parse_qs(q.query)
    fid = m.group(1) if m else (params.get("id") or [None])[0]
    rk = (params.get("resourcekey") or [None])[0]
    if fid and rk and re.fullmatch(r"[\w-]+", rk):
        return f"{fid}.{rk}"
    return fid


def open_drive(raw_id: str, rng: str | None = None):
    """open a public drive file (same flow as api/drive.js), following the virus-scan page of big files."""
    fid, _, rk = raw_id.partition(".")
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def req(params: dict):
        r = urllib.request.Request("https://drive.usercontent.google.com/download?" + urllib.parse.urlencode(params),
                                   headers={"User-Agent": "Mozilla/5.0", **({"Range": rng} if rng else {})})
        return opener.open(r, timeout=30)

    resp = req({"id": fid, "export": "download", **({"resourcekey": rk} if rk else {})})
    if resp.headers.get_content_type() == "text/html":
        page = resp.read().decode("utf-8", "ignore")
        fields = dict(re.findall(r'name="([^"]+)" value="([^"]*)"', page))
        if rk:
            fields.setdefault("resourcekey", rk)
        if "confirm" not in fields:
            raise PermissionError(DRIVE_PRIVATE_MSG)
        resp = req(fields)
    return resp


def drive_title(raw_id: str) -> str | None:
    fid, _, rk = raw_id.partition(".")
    try:
        url = f"https://drive.google.com/file/d/{fid}/view" + (f"?resourcekey={rk}" if rk else "")
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=10) as r:
            m = re.search(r"<title>(.*?)</title>", r.read(200000).decode("utf-8", "ignore"), re.S)
    except Exception:
        return None
    if not m:
        return None
    title = html.unescape(m.group(1)).removesuffix(" - Google Drive").strip()
    if not title or title.startswith("Google Drive"):
        return None
    return title.rsplit(".", 1)[0] if "." in title else title


def fetch_gdrive(url: str, workdir: Path, on_progress: Callable[[float], None] | None = None) -> tuple[Path, str]:
    raw_id = drive_id(url)
    if not raw_id:
        raise RuntimeError("link Google Drive tidak dikenali")
    try:
        resp = open_drive(raw_id)
    except urllib.error.HTTPError as e:
        raise RuntimeError(DRIVE_PRIVATE_MSG if e.code in (401, 403, 404) else f"gagal mengunduh dari Google Drive ({e.code})") from e
    total = int(resp.headers.get("Content-Length") or 0)
    path = workdir / "download"
    got = 0
    with resp, path.open("wb") as f:
        while chunk := resp.read(256 * 1024):
            f.write(chunk)
            got += len(chunk)
            if on_progress and total:
                on_progress(min(1.0, got / total))
    return path, drive_title(raw_id) or "Lagu dari Google Drive"


# ---------------------------------------------------------------- separation

# chunk overlap of demucs: 0.1 is ~18% faster than the default 0.25 with no audible change
SEP_OVERLAP = 0.1
# what a breakdown can contain; the user picks (the default is everything)
PARTS = ("bass", "vocals", "drums", "poly", "sections")  # poly = piano, guitar, and strings / synths


def parse_parts(raw) -> set[str]:
    """'bass,vocals' / list / None -> a set of known parts (None or empty = all)."""
    if isinstance(raw, str):
        raw = [x.strip() for x in raw.split(",")]
    got = {x for x in (raw or []) if x in PARTS}
    return got or set(PARTS)


# long recordings are separated in windows so memory stays flat (a 1h45 service needed tens of gb at once).
# each window gets extra context on both sides that is cut off again, so the seams don't show.
SEP_WINDOW = 300.0  # seconds; songs up to window + 2 * context run in one go, same as before
SEP_CONTEXT = 10.0
SEP_BLOCK = SR * 60  # frames per read when measuring the whole file


def separate(src_wav: Path, outdir: Path, on_progress: Callable[[float], None] | None = None,
             bass_ft: bool = True, with_six: bool = True) -> dict[str, Path]:
    """htdemucs for all stems, then the htdemucs_ft bass specialist for a cleaner, more complete bass."""
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    info = sf.info(src_wav)
    total = info.frames

    # loudness normalisation over the whole song, read block by block instead of all at once
    n = s1 = s2 = 0.0
    with sf.SoundFile(src_wav) as f:
        for block in f.blocks(blocksize=SEP_BLOCK, dtype="float64", always_2d=True):
            ref = block.mean(1)
            n += len(ref)
            s1 += ref.sum()
            s2 += (ref * ref).sum()
    mean = s1 / max(1.0, n)
    std = float(np.sqrt(max(0.0, s2 / max(1.0, n) - mean * mean))) + 1e-8

    # load the models once, they are reused for every window
    model = get_model("htdemucs")
    model.eval()
    spec = None
    try:
        if bass_ft:
            # the fine-tuned bag has one specialist per source; only the bass one is needed.
            # it keeps short bass accents that htdemucs tends to hand to "other".
            bag = get_model("htdemucs_ft")
            bi = bag.sources.index("bass")
            k = next(i for i, w in enumerate(bag.weights) if w[bi] > 0 and sum(w) == w[bi])
            spec = bag.models[k]
            spec.eval()
    except Exception:
        traceback.print_exc()
    six = None
    try:
        if with_six:
            # guitar and piano come from the 6-source model; the rest of "other" stays as pads/synths
            six = get_model("htdemucs_6s")
            six.eval()
    except Exception:
        traceback.print_exc()

    # window bounds (frames): what is kept, and what is read around it for context
    win, ctx = int(SEP_WINDOW * SR), int(SEP_CONTEXT * SR)
    if total <= win + 2 * ctx:
        windows = [(0, total)]
    else:
        windows = [(a, min(total, a + win)) for a in range(0, total, win)]

    def run(model, wav, lo: float, hi: float):
        n_samples = wav.shape[-1]

        def callback(info: dict) -> None:
            if on_progress and info.get("state") == "end":
                on_progress(lo + (hi - lo) * min(1.0, info.get("segment_offset", 0) / max(1, n_samples)))

        def go(device: str):
            with torch.no_grad():
                return apply_model(model, wav[None], device=device, shifts=1, split=True, overlap=SEP_OVERLAP,
                                   progress=False, callback=callback)[0]

        # try the gpu first, fall back to cpu
        try:
            out = go(device())
        except Exception:
            out = go("cpu")
        return (out * std + mean).cpu().numpy()

    # every stem is written straight to disk, window after window
    names = list(model.sources) + (["guitar", "piano"] if six else []) + ["other", "harmony"]
    names = list(dict.fromkeys(names))
    paths = {name: outdir / f"stem_{name}.wav" for name in names}
    outs = {name: sf.SoundFile(p, "w", samplerate=SR, channels=info.channels) for name, p in paths.items()}
    try:
        for w, (a, b) in enumerate(windows):
            # this window's share of the progress bar
            span = 1.0 / len(windows)
            base = w * span
            ra, rb = max(0, a - ctx), min(total, b + ctx)
            audio, _ = sf.read(src_wav, start=ra, stop=rb, dtype="float32", always_2d=True)
            wav = (torch.from_numpy(audio.T.copy()) - mean) / std
            keep = slice(a - ra, a - ra + (b - a))

            sources = run(model, wav, base, base + span * 0.5)
            stems = {name: sources[i].T[keep] for i, name in enumerate(model.sources)}
            try:
                if spec is not None:
                    # copy, so the rest of the specialist's output can be freed
                    stems["bass"] = run(spec, wav, base + span * 0.5, base + span * 0.7)[spec.sources.index("bass")].T[keep].copy()
            except Exception:
                traceback.print_exc()
            try:
                if six is not None:
                    out6 = run(six, wav, base + span * 0.7, base + span)
                    for name in ("guitar", "piano"):
                        stems[name] = out6[six.sources.index(name)].T[keep].copy()
                    del out6
            except Exception:
                traceback.print_exc()
            del wav

            # chords read all harmony instruments together (same as the old "other" stem)
            mix = audio[keep]
            harmony = mix - stems["bass"] - stems["drums"] - stems["vocals"]
            # "other" is whatever is left, so all stems always add up to the original mix
            stems["other"] = harmony - stems.get("guitar", 0) - stems.get("piano", 0)
            stems["harmony"] = harmony
            for name, out in outs.items():
                # a model that failed in a later window: silence keeps the stem in step with the others
                out.write(stems[name] if name in stems else np.zeros_like(mix))
            del sources, stems, audio, mix, harmony
    finally:
        for out in outs.values():
            out.close()

    return paths


def _band(freqs: np.ndarray, lo: float, hi: float, soft: float = 0.5) -> np.ndarray:
    """weight 1 inside lo..hi hz, fading out over `soft` octaves on each side."""
    f = np.maximum(freqs, 1.0)
    below = np.clip(1 + np.log2(f / lo) / soft, 0, 1)
    above = np.clip(1 - np.log2(f / hi) / soft, 0, 1)
    return np.minimum(below, above)[:, None]


def separate_classic(src_wav: Path, outdir: Path, on_progress: Callable[[float], None] | None = None) -> dict[str, Path]:
    """fast separation without ai: soft spectral masks, so the stems still add up to the mix.

    drums: percussive part (hpss). vocals: harmonic, centre-panned, non-repeating sound in the
    voice band (repet-sim). bass: low harmonic rest. other: everything left.
    """
    audio, _ = sf.read(src_wav, dtype="float32", always_2d=True)
    n_fft, hop = 4096, 1024
    tick = on_progress or (lambda p: None)
    spec = [librosa.stft(audio[:, ch], n_fft=n_fft, hop_length=hop) for ch in range(2)]
    L, R = spec
    freqs = librosa.fft_frequencies(sr=SR, n_fft=n_fft)
    mag = (np.abs(L) + np.abs(R)) / 2
    tick(0.1)

    harm, perc = librosa.decompose.hpss(mag, kernel_size=31, mask=True, margin=1.0)
    tick(0.35)

    # how alike left and right are per bin: 1 = centre (lead vocal), 0 = panned to a side
    centre = 2 * np.abs(L * np.conj(R)) / (np.abs(L) ** 2 + np.abs(R) ** 2 + 1e-10)
    # repet-sim: the backing repeats across the song, the voice does not. chunks keep memory small
    sh = mag * harm
    fg = np.zeros_like(sh)
    chunk = int(60 * SR / hop)
    width = int(2 * SR / hop)
    for i, a in enumerate(range(0, sh.shape[1], chunk)):
        part = sh[:, a:a + chunk]
        if part.shape[1] <= 2 * width + 1:
            fg[:, a:a + chunk] = 0.5
            continue
        bg = np.minimum(part, librosa.decompose.nn_filter(part, aggregate=np.median, metric="cosine", width=width))
        fg[:, a:a + chunk] = librosa.util.softmask(part - bg, 2 * bg, power=2)
        tick(0.35 + 0.4 * min(1.0, (a + chunk) / sh.shape[1]))

    m_drums = perc * _band(freqs, 30, 16000, soft=1.0)
    m_vocals = harm * fg * centre ** 2 * _band(freqs, 180, 6000, soft=1.0)
    m_bass = (harm - m_vocals) * _band(freqs, 30, 180, soft=0.6)
    tick(0.8)

    n = audio.shape[0]
    istft = lambda m: np.stack([librosa.istft(S * m, hop_length=hop, length=n) for S in spec], 1)
    stems = {"drums": istft(m_drums), "vocals": istft(m_vocals), "bass": istft(m_bass)}
    # same split as the ai path: harmony for chords, "other" is the exact rest of the mix
    harmony = audio - stems["bass"] - stems["drums"] - stems["vocals"]
    stems["other"] = harmony

    paths: dict[str, Path] = {}
    for name, data in stems.items():
        paths[name] = outdir / f"stem_{name}.wav"
        sf.write(paths[name], data, SR)
    paths["harmony"] = outdir / "stem_harmony.wav"
    sf.write(paths["harmony"], harmony, SR)
    tick(1.0)
    return paths


# ---------------------------------------------------------------- bass transcription

PYIN_SR, PYIN_HOP, PYIN_FRAME = 11025, 64, 1024
_pool = None


def _exit_with_parent(parent_pid: int) -> None:
    # worker initializer: quit when the server dies, even on kill -9 or a closed terminal
    import threading

    def watch():
        while os.getppid() == parent_pid:
            time.sleep(2)
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def shutdown_pool() -> None:
    """stop the pyin worker processes (called on app shutdown)."""
    global _pool
    if _pool is not None:
        _pool.shutdown(wait=False, cancel_futures=True)
        _pool = None


BASS_RANGE = ("B0", "G4")
VOCAL_RANGE = ("C2", "C6")


def _pyin_chunk(y: np.ndarray, rng: tuple[str, str] = BASS_RANGE) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    f0, voiced, vprob = librosa.pyin(
        y,
        fmin=librosa.note_to_hz(rng[0]),
        fmax=librosa.note_to_hz(rng[1]),
        sr=PYIN_SR,
        frame_length=PYIN_FRAME,
        hop_length=PYIN_HOP,
    )
    return f0, voiced, vprob


def parallel_pyin(y: np.ndarray, on_progress: Callable[[float], None] | None = None,
                  rng: tuple[str, str] = BASS_RANGE) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """pyin on overlapping 20 s chunks across cpu cores, stitched back on the global frame grid."""
    import os
    from concurrent.futures import ProcessPoolExecutor

    global _pool
    hop = PYIN_HOP
    chunk = (20 * PYIN_SR // hop) * hop
    ctx = (PYIN_SR // hop) * hop  # ~1 s of context each side
    n_frames = 1 + len(y) // hop
    if _pool is None:
        # spawn everywhere: linux forks by default, and a fork while the beat / piano threads run deadlocks
        # (mac and windows already spawn). no new import, so the ai engine runtime stays the same
        spawn = __import__("multiprocessing").get_context("spawn")
        _pool = ProcessPoolExecutor(max_workers=max(1, min(6, (os.cpu_count() or 2) - 2)), mp_context=spawn,
                                    initializer=_exit_with_parent, initargs=(os.getpid(),))

    jobs = []
    for s0 in range(0, len(y), chunk):
        a = max(0, s0 - ctx)
        jobs.append((s0, a, _pool.submit(_pyin_chunk, y[a:s0 + chunk + ctx], rng)))

    f0 = np.full(n_frames, np.nan)
    voiced = np.zeros(n_frames, dtype=bool)
    vprob = np.zeros(n_frames)
    for k, (s0, a, fut) in enumerate(jobs):
        cf0, cv, cp = fut.result()
        skip = (s0 - a) // hop
        dst0 = s0 // hop
        take = min(chunk // hop, n_frames - dst0, len(cf0) - skip)
        f0[dst0:dst0 + take] = cf0[skip:skip + take]
        voiced[dst0:dst0 + take] = cv[skip:skip + take]
        vprob[dst0:dst0 + take] = cp[skip:skip + take]
        if on_progress:
            on_progress((k + 1) / len(jobs))
    return f0, voiced, vprob


def transcribe_bass(bass_wav: Path, on_progress: Callable[[float], None] | None = None, ai: bool = True) -> list[dict]:
    sr, hop, frame = PYIN_SR, PYIN_HOP, PYIN_FRAME
    y, _ = load_mono(bass_wav, sr)
    if not np.any(y):
        return []

    f0, voiced, vprob = parallel_pyin(y, on_progress)
    rms = librosa.feature.rms(y=y, frame_length=frame, hop_length=hop)[0]
    n = min(len(f0), len(rms))
    f0, voiced, vprob, rms = f0[:n], voiced[:n], vprob[:n], rms[:n]
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)
    frame_t = hop / sr

    active = voiced & (rms_db > -38) & np.isfinite(f0)
    midi = librosa.hz_to_midi(np.nan_to_num(f0, nan=1.0))
    q = np.where(active, np.round(midi), -1).astype(int)

    # attacks: onset detector + starts of voiced regions + re-plucks of a ringing string
    onsets = librosa.onset.onset_detect(
        y=y, sr=sr, hop_length=hop, backtrack=False, units="frames", delta=0.08, wait=int(0.06 / frame_t)
    )
    starts = np.flatnonzero(active & ~np.r_[False, active[:-1]])
    is_reattack, reattacks = reattack_evidence(y, hop, n, active, frame_t)
    bounds = sorted(set(onsets.tolist()) | set(starts.tolist()) | set(reattacks.tolist()) | {n})

    min_frames = max(1, int(0.05 / frame_t))
    stable = max(1, int(0.03 / frame_t))
    notes: list[dict] = []
    for s, e in zip(bounds, bounds[1:]):
        seg = q[s:e]
        # pitch runs inside this attack segment; split on legato pitch changes
        runs: list[list[int]] = []
        for i, p in enumerate(seg):
            if runs and runs[-1][0] == p:
                runs[-1][2] = i + 1
            else:
                runs.append([p, i, i + 1])
        runs = [r for r in runs if r[0] >= 0 and r[2] - r[1] >= stable]
        # merge adjacent runs of the same pitch separated by glitches
        merged_runs: list[list[int]] = []
        for r in runs:
            if merged_runs and merged_runs[-1][0] == r[0]:
                merged_runs[-1][2] = r[2]
            else:
                merged_runs.append(r)
        for k, (p, rs, re_) in enumerate(merged_runs):
            # first run of an attack starts at the attack itself
            start = s if k == 0 and rs * frame_t < 0.12 else s + rs
            end = s + re_
            if end - start < min_frames:
                continue
            notes.append({
                "t": round(start * frame_t, 3),
                "d": round((end - start) * frame_t, 3),
                "midi": int(p),
                "v": round(float(np.clip(np.max(rms[start:end]) / (np.max(rms) + 1e-9), 0, 1)), 3),
                "c": round(float(np.mean(vprob[start:end])), 3),
                "_f": int(start),
            })

    # same pitch back to back: keep the split only if there is real re-pluck evidence
    start_set = set(starts.tolist())
    kept: list[dict] = []
    for nt in notes:
        if kept:
            last = kept[-1]
            gap = nt["t"] - (last["t"] + last["d"])
            f = nt["_f"]
            if last["midi"] == nt["midi"] and gap < 0.03 and f not in start_set and not is_reattack(f):
                last["d"] = round(nt["t"] + nt["d"] - last["t"], 3)
                last["v"] = max(last["v"], nt["v"])
                continue
        kept.append(nt)
    for nt in kept:
        nt.pop("_f", None)
    notes = absorb_blips(kept)

    # sections where pyin is unsure (slap, pops, dead notes): use basic pitch there instead
    weak = weak_sections(vprob, rms_db, frame_t)
    if ai and weak.any():
        try:
            alt = basic_pitch_notes(bass_wav)
            in_weak = lambda t: weak[min(len(weak) - 1, int(t / SECTION_SEC))]
            alt_weak = [nt for nt in alt if in_weak(nt["t"])]
            # basic pitch is deaf below ~E1; keep pyin notes where it left a gap
            gap_fill = [nt for nt in notes if in_weak(nt["t"]) and nt["d"] >= 0.1
                        and all(overlap(nt, b) < 0.3 * nt["d"] and abs(nt["t"] - b["t"]) > 0.08 for b in alt_weak)]
            notes = sorted([nt for nt in notes if not in_weak(nt["t"])] + alt_weak + gap_fill,
                           key=lambda nt: nt["t"])
        except Exception:
            traceback.print_exc()
    for nt in notes:
        nt.pop("c", None)
    return notes


VOCAL_GATE_SEC = 2.0
VOCAL_GATE_DB = -20.0  # on a test song: drops half the intro / interlude bleed, keeps 97% of sung notes


def transcribe_vocals(vocals_wav: Path, on_progress: Callable[[float], None] | None = None) -> dict:
    """sung melody: notes plus the continuous pitch contour (vibrato, slides) for display."""
    sr, hop, frame = PYIN_SR, PYIN_HOP, PYIN_FRAME
    y, _ = load_mono(vocals_wav, sr)
    frame_t = hop / sr
    if not np.any(y):
        return {"notes": [], "contour": {"t0": 0.0, "step": frame_t, "midi": []}}

    f0, voiced, vprob = parallel_pyin(y, on_progress, VOCAL_RANGE)
    rms = librosa.feature.rms(y=y, frame_length=frame, hop_length=hop)[0]
    n = min(len(f0), len(rms))
    f0, voiced, vprob, rms = f0[:n], voiced[:n], vprob[:n], rms[:n]
    rms_db = librosa.amplitude_to_db(rms, ref=np.max)
    active = voiced & (rms_db > -35) & np.isfinite(f0)
    # stretches far below the sung level (2 s average) are other instruments leaking into the
    # vocal stem, e.g. an instrumental intro: no notes there
    local = scipy.ndimage.uniform_filter1d(rms_db, max(1, int(VOCAL_GATE_SEC / frame_t)))
    active &= local > np.percentile(rms_db, 95) + VOCAL_GATE_DB
    midi = np.where(active, librosa.hz_to_midi(np.nan_to_num(f0, nan=1.0)), np.nan)

    # contour for drawing: light smoothing, ~23 ms resolution
    step = 4
    smooth = scipy.ndimage.median_filter(np.nan_to_num(midi, nan=0.0), size=5)
    contour = [round(float(v), 2) if a else None for v, a in zip(smooth[::step], active[::step])]

    # a new syllable on the same pitch shows up as a dip in loudness: treat deep dips as breaks.
    # a short 23 ms window is needed, the pitch window smooths the dip away.
    env = librosa.amplitude_to_db(librosa.feature.rms(y=y, frame_length=256, hop_length=hop)[0], ref=np.max)
    env = np.pad(env[:n], (0, max(0, n - len(env))), constant_values=-80.0)
    w = max(1, int(0.1 / frame_t))
    lmax = scipy.ndimage.maximum_filter1d(env, size=w)
    left = np.r_[np.full(w, -80.0), lmax[:-w]] if n > w else lmax
    right = np.r_[lmax[w:], np.full(w, -80.0)] if n > w else lmax
    is_min = env <= scipy.ndimage.minimum_filter1d(env, size=2 * w + 1)
    dip = is_min & (left - env >= 6) & (right - env >= 6)
    active = active & ~dip

    # notes: a new note starts when the pitch settles more than ~0.6 semitone away for 50 ms
    settle = max(1, int(0.05 / frame_t))
    notes: list[dict] = []
    i = 0
    while i < n:
        if not active[i]:
            i += 1
            continue
        start, ref, j, away = i, smooth[i], i, 0
        vals = []
        while j < n and active[j]:
            if abs(smooth[j] - ref) > 0.6:
                away += 1
                if away >= settle:
                    j -= away - 1
                    break
            else:
                away = 0
                vals.append(smooth[j])
                ref = float(np.median(vals[-20:]))
            j += 1
        end = j
        if (end - start) * frame_t >= 0.08 and vals:
            notes.append({
                "t": round(start * frame_t, 3),
                "d": round((end - start) * frame_t, 3),
                "midi": int(round(float(np.median(vals)))),
                "v": round(float(np.clip(np.max(rms[start:end]) / (np.max(rms) + 1e-9), 0, 1)), 3),
            })
        i = max(end, start + 1)

    # join same-pitch notes split by a breath shorter than 60 ms
    merged: list[dict] = []
    for nt in notes:
        gap = nt["t"] - (merged[-1]["t"] + merged[-1]["d"]) if merged else 1.0
        gap_frames = range(int(round((nt["t"] - gap) / frame_t)), int(round(nt["t"] / frame_t)))
        if merged and merged[-1]["midi"] == nt["midi"] and gap < 0.06 and not any(dip[k] for k in gap_frames if k < n):
            merged[-1]["d"] = round(nt["t"] + nt["d"] - merged[-1]["t"], 3)
        else:
            merged.append(nt)
    return {"notes": merged, "contour": {"t0": 0.0, "step": round(frame_t * step, 5), "midi": contour}}


def overlap(a: dict, b: dict) -> float:
    return max(0.0, min(a["t"] + a["d"], b["t"] + b["d"]) - max(a["t"], b["t"]))


SECTION_SEC = 2.0
WEAK_CONFIDENCE = 0.2  # median pyin confidence on loud frames; slap sections sit around 0.1-0.15


def weak_sections(vprob: np.ndarray, rms_db: np.ndarray, frame_t: float) -> np.ndarray:
    per = int(SECTION_SEC / frame_t)
    n_sec = int(np.ceil(len(vprob) / per))
    weak = np.zeros(n_sec, dtype=bool)
    for k in range(n_sec):
        sl = slice(k * per, (k + 1) * per)
        loud = rms_db[sl] > -30
        if loud.sum() > 10:
            weak[k] = float(np.mean(vprob[sl][loud])) < WEAK_CONFIDENCE
    return weak


_quiet_lock = threading.Lock()
_quiet_depth = 0
_quiet_saved = None


@contextlib.contextmanager
def quiet_stdout():
    """silence stdout; safe with threads (redirect_stdout is not: it can leave stdout swapped)."""
    global _quiet_depth, _quiet_saved
    with _quiet_lock:
        if _quiet_depth == 0:
            _quiet_saved = sys.stdout
            sys.stdout = io.StringIO()
        _quiet_depth += 1
    try:
        yield
    finally:
        with _quiet_lock:
            _quiet_depth -= 1
            if _quiet_depth == 0:
                sys.stdout = _quiet_saved


def basic_pitch_events(path: Path, model_path, **kw) -> list:
    """basic pitch predict() events; a long file goes through in windows (its frame matrices grow with length)."""
    from basic_pitch.inference import predict

    info = sf.info(path)
    if info.duration <= LONG_SONG:
        return list(predict(str(path), model_path, **kw)[2])
    win, ctx = int(SEP_WINDOW * info.samplerate), int(2 * info.samplerate)
    events = []
    # each window goes through a scratch file next to the stem (predict only takes a path)
    part = path.with_name(f".{path.stem}.part.wav")
    try:
        for a in range(0, info.frames, win):
            b = min(info.frames, a + win)
            ra = max(0, a - ctx)
            y, _ = sf.read(path, start=ra, stop=min(info.frames, b + ctx), dtype="float32", always_2d=True)
            sf.write(part, y, info.samplerate)
            del y
            off, lo, hi = ra / info.samplerate, a / info.samplerate, b / info.samplerate
            # keep the notes that start inside this window, on the song's own clock
            for e in predict(str(part), model_path, **kw)[2]:
                if lo <= e[0] + off < hi:
                    events.append((e[0] + off, e[1] + off, *e[2:]))
    finally:
        part.unlink(missing_ok=True)
    return events


def basic_pitch_notes(bass_wav: Path) -> list[dict]:
    """note-level transcription with spotify basic pitch, reduced to a single line."""
    from basic_pitch import FilenameSuffix, build_icassp_2022_model_path

    # always the onnx model: no tensorflow / coreml needed (and none exist for python 3.14)
    model_path = build_icassp_2022_model_path(FilenameSuffix.onnx)

    with quiet_stdout():
        events = basic_pitch_events(
            bass_wav, model_path,
            onset_threshold=0.5, frame_threshold=0.3, minimum_note_length=50,
            minimum_frequency=29, maximum_frequency=400, melodia_trick=True,
        )
    events = sorted(events, key=lambda e: (e[0], -e[3]))
    peak = max((e[3] for e in events), default=1.0) or 1.0
    out: list[dict] = []
    for start, end, pitch, amp, _ in events:
        nt = {"t": round(float(start), 3), "d": round(float(end - start), 3), "midi": int(pitch),
              "v": round(float(min(1.0, amp / peak)), 3)}
        if out and nt["t"] < out[-1]["t"] + out[-1]["d"] - 0.03:
            prev = out[-1]
            louder = amp / peak > prev["v"] * 1.2
            if not louder:
                continue  # overlapping weaker note (harmonic / octave ghost)
            prev["d"] = round(nt["t"] - prev["t"], 3)
            if prev["d"] < 0.05:
                out.pop()
        out.append(nt)
    return out  # no blip folding: short slap notes are real


REATTACK_RISE_DB = 2.5      # level jump within ~50 ms of the attack
REATTACK_SUSTAIN_DB = 1.5   # level still higher ~100 ms later (kick bleed decays, a pluck does not)


def reattack_evidence(y: np.ndarray, hop: int, n: int, active: np.ndarray, frame_t: float):
    """detect re-plucks of the same note from the short-time level of the bass stem."""
    env = librosa.amplitude_to_db(librosa.feature.rms(y=y, frame_length=256, hop_length=hop)[0], ref=np.max)
    env = np.pad(env[:n], (0, max(0, n - len(env))), constant_values=-80.0)
    pad = 32
    e = np.pad(env, (pad, pad), mode="edge")
    win = np.lib.stride_tricks.sliding_window_view
    idx = np.arange(n) + pad
    pre = win(e, 6)[idx - 7].mean(axis=1)    # ~-40..-6 ms
    peak = win(e, 9)[idx].max(axis=1)        # 0..50 ms
    post = win(e, 11)[idx + 15].mean(axis=1)  # ~90..150 ms
    # decay trend over ~-80..-6 ms, extrapolated: a fast re-pluck of a still-ringing
    # note barely raises the level, but it does stop the decay
    trend_w = win(e, 13)[idx - 14]
    xs = np.arange(13) - 6.0
    slope = (trend_w - trend_w.mean(axis=1, keepdims=True)) @ xs / (xs @ xs)
    expected = pre + slope * 24
    rise = peak - pre
    sust = np.maximum(post - pre, post - expected)
    ok = (rise >= REATTACK_RISE_DB) & (sust >= REATTACK_SUSTAIN_DB) & active

    # one peak per attack: local max of rise, at least 90 ms apart
    spacing = max(1, int(0.09 / frame_t))
    local_max = rise == scipy.ndimage.maximum_filter1d(rise, size=2 * 7 + 1)
    cand = np.flatnonzero(ok & local_max)
    picks: list[int] = []
    for c in cand:
        if not picks or c - picks[-1] >= spacing:
            picks.append(int(c))

    def is_reattack(f: int) -> bool:
        lo, hi = max(0, f - 4), min(n, f + 5)
        return bool(np.any(ok[lo:hi]))

    return is_reattack, np.array(picks, dtype=int)


def absorb_blips(notes: list[dict], max_len: float = 0.08, max_gap: float = 0.03) -> list[dict]:
    """fold short pitch blips (attack scoops, slides, octave glitches) into the neighbouring note."""
    out = [dict(n) for n in notes]
    changed = True
    while changed:
        changed = False
        for i, n in enumerate(out):
            if n["d"] >= max_len:
                continue
            nxt = out[i + 1] if i + 1 < len(out) else None
            prv = out[i - 1] if i > 0 else None
            close = lambda a, b: abs(a["midi"] - b["midi"]) <= 2 or abs(a["midi"] - b["midi"]) == 12
            # scoop into the next note: next note takes over the attack time
            if nxt and nxt["t"] - (n["t"] + n["d"]) < max_gap and close(n, nxt) and nxt["d"] > n["d"]:
                end = nxt["t"] + nxt["d"]
                nxt["t"] = n["t"]
                nxt["d"] = round(end - n["t"], 3)
                nxt["v"] = max(nxt["v"], n["v"])
            # tail wobble of the previous note
            elif prv and n["t"] - (prv["t"] + prv["d"]) < max_gap and close(n, prv):
                prv["d"] = round(n["t"] + n["d"] - prv["t"], 3)
            else:
                continue
            out.pop(i)
            changed = True
            break
    return out


# ---------------------------------------------------------------- beats / key / chords

def guess_downbeats(y: np.ndarray, sr: int, beats: np.ndarray) -> np.ndarray:
    """4/4 guess without ai: the beat phase where low (kick / bass) onsets hit hardest starts the bar."""
    if len(beats) < 8:
        return np.array([])
    onset = librosa.onset.onset_strength(y=y, sr=sr, hop_length=512, fmax=200, n_mels=32)
    idx = np.clip(librosa.time_to_frames(beats, sr=sr, hop_length=512), 0, len(onset) - 1)
    phase = max(range(4), key=lambda k: onset[idx[k::4]].mean())
    return beats[phase::4]


# beat_this checkpoint: the official jku host first, then encore's own copy of the same file
# (same name, so torch hub caches it once). jku was down (503) on 2026-10-22.
BEAT_THIS_CHECKPOINTS = ("final0", "https://huggingface.co/willydocksha/encore-models/resolve/main/beat_this-final0.ckpt")


def beat_this_model():
    from beat_this.inference import Audio2Beats

    last = None
    for ckpt in BEAT_THIS_CHECKPOINTS:
        try:
            return Audio2Beats(checkpoint_path=ckpt, device=device(), dbn=False)
        except Exception as e:
            last = e
    raise RuntimeError(f"checkpoint beat_this tidak bisa diunduh: {last}")


def detect_beats(mix_wav: Path, ai: bool = True) -> tuple[float, list[float], list[float]]:
    """returns (bpm, beats, downbeats). uses beat_this, librosa without ai (downbeats guessed)."""
    y, sr = load_mono(mix_wav, 22050)
    try:
        if not ai:
            raise ImportError("classic mode")
        beats, downs = beat_this_model()(y, sr)
        beats, downs = np.asarray(beats), np.asarray(downs)
    except Exception:
        if ai:
            traceback.print_exc()
        _, frames = librosa.beat.beat_track(y=y, sr=sr, hop_length=512)
        beats = librosa.frames_to_time(frames, sr=sr, hop_length=512)
        downs = guess_downbeats(y, sr, beats)
    else:
        # beat_this without its dbn misses and doubles beats, and its downbeats jump around
        beats = regular_beats(beats)
        downs = bar_grid(beats, downs)
    r = lambda a: [round(float(t), 3) for t in a]
    return round(bpm_of(beats), 1), r(beats), r(downs)


def bpm_of(beats: np.ndarray) -> float:
    """tempo from the mean of the regular beat gaps.

    the median alone is stuck on beat_this's 20 ms frames (0.36 / 0.38 s = 166.7 / 157.9 bpm).
    """
    if len(beats) < 2:
        return 0.0
    gaps = np.diff(beats)
    med = float(np.median(gaps))
    ok = gaps[(gaps > 0.75 * med) & (gaps < 1.33 * med)]
    return 60.0 / float(ok.mean() if len(ok) else med)


def regular_beats(beats: np.ndarray) -> np.ndarray:
    """drop doubled beats (much closer than one beat) and fill single missed beats inside a steady pulse."""
    if len(beats) < 4:
        return beats
    med = float(np.median(np.diff(beats)))
    # doubled beats: keep the first of a too-close pair
    kept = [float(beats[0])]
    for b in beats[1:]:
        if b - kept[-1] >= 0.6 * med:
            kept.append(float(b))
    # missed beats: a gap of about 2 or 3 beats gets the beats in between
    out = [kept[0]]
    for b in kept[1:]:
        gap = b - out[-1]
        k = int(round(gap / med))
        if 2 <= k <= 3 and abs(gap / k - med) < 0.15 * med:
            out.extend(out[-1] + gap * i / k for i in range(1, k))
        out.append(b)
    return np.array(out)


def bar_grid(beats: np.ndarray, downs: np.ndarray) -> np.ndarray:
    """steady bars from noisy downbeat guesses: viterbi over the position of each beat in its bar.

    the meter is the most common bar length; a bar may end early (a real 2/4 bar) only when
    several downbeats in a row agree, so single wrong guesses don't break the grid.
    """
    if len(beats) < 8 or len(downs) < 2:
        return downs
    # downbeat evidence per beat
    hit = np.zeros(len(beats), dtype=bool)
    for d in downs:
        j = int(np.argmin(np.abs(beats - d)))
        if abs(beats[j] - d) < 0.1:
            hit[j] = True
    idx = np.flatnonzero(hit)
    lens = np.diff(idx)
    lens = lens[(lens >= 2) & (lens <= 7)]
    if not len(lens):
        return downs
    meter = int(np.bincount(lens).argmax())
    # 2-beat bars are mostly half bars: read them as 4
    if meter == 2:
        meter = 4
    # emissions: a downbeat guess is likely on beat 1, rare elsewhere
    p_on = np.where(hit, np.log(0.7), np.log(0.3))
    p_off = np.where(hit, np.log(0.05), np.log(0.95))
    stay, cut = np.log(0.997), np.log(0.003)
    n = len(beats)
    score = np.full(meter, -np.inf)
    score[0] = p_on[0]
    score[1:] = p_off[0] + np.log(1.0 / meter)
    back = np.zeros((n, meter), dtype=np.int16)
    for i in range(1, n):
        new = np.full(meter, -np.inf)
        for pos in range(meter):
            nxt = (pos + 1) % meter
            # normal step to the next beat of the bar
            if score[pos] + stay > new[nxt]:
                new[nxt] = score[pos] + stay
                back[i, nxt] = pos
            # early bar end: jump to beat 1
            if nxt != 0 and score[pos] + cut > new[0]:
                new[0] = score[pos] + cut
                back[i, 0] = pos
        new += np.where(np.arange(meter) == 0, p_on[i], p_off[i])
        score = new
    pos = int(np.argmax(score))
    path = np.zeros(n, dtype=int)
    for i in range(n - 1, -1, -1):
        path[i] = pos
        pos = back[i, pos]
    return beats[path == 0]


# krumhansl-kessler key profiles
KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
FLAT_KEYS = {(5, "maj"), (10, "maj"), (3, "maj"), (8, "maj"), (1, "maj"), (6, "maj"),
             (2, "min"), (7, "min"), (0, "min"), (5, "min"), (10, "min"), (3, "min")}


def detect_key(chroma_mean: np.ndarray) -> tuple[int, str]:
    best = (-np.inf, 0, "maj")
    for tonic in range(12):
        for mode, prof in (("maj", KK_MAJOR), ("min", KK_MINOR)):
            r = np.corrcoef(chroma_mean, np.roll(prof, tonic))[0, 1]
            if r > best[0]:
                best = (r, tonic, mode)
    return best[1], best[2]


def chord_templates() -> tuple[np.ndarray, list[tuple[int, str]]]:
    temps, labels = [], []
    for root in range(12):
        for qual, ivs in (("maj", (0, 4, 7)), ("min", (0, 3, 7))):
            t = np.zeros(12)
            t[[(root + i) % 12 for i in ivs]] = 1
            t[root] += 0.3  # root a bit stronger
            temps.append(t / np.linalg.norm(t))
            labels.append((root, qual))
    return np.array(temps), labels


# thresholds relative to the chord core (mean of root and fifth), tuned on a synthetic chord set
# chosen as the most conservative values that still read the synthetic set right (95% exact, no false
# extensions on plain triads); on a real worship song this marks ~1/4 of the time with 7/9/sus.
EXT = {"third_max": 0.45, "sus": 0.8, "seventh": 0.75, "add9": 0.8, "dim": 0.6}


def chord_extension(c: np.ndarray, root: int, qual: str) -> str:
    """suffix from the averaged chroma of the harmony stem: '', 'm', '7', 'maj7', 'm7', 'sus4', 'sus2', 'add9', 'dim'."""
    c = c / (c.max() + 1e-9)
    at = lambda iv: c[(root + iv) % 12]
    core = (at(0) + at(7)) / 2 + 1e-9
    if qual == "min":
        if at(6) >= EXT["dim"] * core and at(6) > at(7) * 1.1:
            return "dim"
        return "m7" if at(10) >= EXT["seventh"] * core else "m"
    if at(4) < EXT["third_max"] * core and max(at(5), at(2)) >= EXT["sus"] * core:
        return "sus4" if at(5) >= at(2) else "sus2"
    if at(11) >= EXT["seventh"] * core and at(11) > at(10):
        return "maj7"
    if at(10) >= EXT["seventh"] * core:
        return "7"
    if at(2) >= EXT["add9"] * core:
        return "add9"
    return ""


def bass_reading(c: np.ndarray, root: int, qual: str, bass_pc: int | None) -> tuple[int, str] | None:
    """re-read a triad over a foreign bass note as the seventh / sus chord of that bass note."""
    if bass_pc is None or bass_pc == root:
        return None
    iv = (root - bass_pc) % 12
    if qual == "maj" and iv == 3:
        return bass_pc, "min"  # c over a = am7
    if qual == "min" and iv == 4:
        return bass_pc, "maj"  # em over c = cmaj7
    c = c / (c.max() + 1e-9)
    at = lambda k: c[(bass_pc + k) % 12]
    core = (at(0) + at(7)) / 2 + 1e-9
    if at(7) > 0.5 and at(4) < EXT["third_max"] * core and at(3) < EXT["third_max"] * core and max(at(5), at(2)) >= EXT["sus"] * core:
        return bass_pc, "maj"  # sus chord on the bass note (e.g. g over d = dsus4)
    return None


def chord_viterbi(chroma_n: np.ndarray, silent: np.ndarray, bias: np.ndarray | None = None) -> np.ndarray:
    """best chord state per frame (24 triads + no chord); bias adds per-frame, per-chord score."""
    temps, _ = chord_templates()
    scores = temps @ chroma_n  # (24, frames)
    if bias is not None:
        scores = scores + bias
    # "no chord" state for silent / noisy frames
    n_score = np.where(silent, 1.0, 0.55)
    scores = np.vstack([scores, n_score])
    probs = np.exp(scores * 12)
    probs /= probs.sum(axis=0, keepdims=True)
    trans = librosa.sequence.transition_loop(probs.shape[0], 0.97)
    return librosa.sequence.viterbi_discriminative(probs, trans)


# chords of a major key as (interval from tonic, quality); index 0 is the tonic chord
DIATONIC = ((0, "maj"), (2, "min"), (4, "min"), (5, "maj"), (7, "maj"), (9, "min"))
KEY_BIAS = 0.05  # score bonus for chords that belong to the local key (scores are ~0.6-0.95)
KEY_SWITCH = 25.0  # cost of a key change, in seconds of evidence against the old key
KEY_MIN_SEC = 16.0  # shorter key sections are merged into their neighbours
BASS_BIAS = 0.1  # score bonus for chords whose root is the bass note sounding then
BASS_HOLD_BEATS = 4.0  # a short bass note holds the harmony this long after it ends (or until the next note)


def key_fit(root: int, qual: str) -> np.ndarray:
    """how well one chord fits each of the 24 keys (0-11 major, 12-23 minor)."""
    fit = np.full(24, -0.5)
    for tonic in range(12):
        for k, (iv, q) in enumerate(DIATONIC):
            if (tonic + iv) % 12 == root and q == qual:
                fit[tonic] = 1.0 + (0.5 if k == 0 else 0.2 if k == 4 else 0.0)
                # the relative minor shares the chords, its own tonic (vi) gets the bonus; its bVII
                # (the major key's V) says little, a major-key song leaning on vi must stay major
                rel = 12 + (tonic + 9) % 12
                fit[rel] = 1.0 + (0.5 if k == 5 else -0.2 if k == 4 else 0.0)
    # the major V of a minor key (harmonic minor) is strong minor evidence
    if qual == "maj":
        fit[12 + (root + 5) % 12] = max(fit[12 + (root + 5) % 12], 1.2)
    return fit


def key_sections(path: np.ndarray, labels: list[tuple[int, str]], frame_t: float) -> list[tuple[int, int]]:
    """local key per frame from the chord path: viterbi over 24 keys with a cost per change.

    returns [(first frame, key index)] per section; key index 0-11 major, 12-23 minor.
    """
    n_state = len(labels)
    fits = np.array([key_fit(*lab) for lab in labels] + [np.zeros(24)])
    ev = fits[path] * frame_t  # (frames, 24) evidence in chord-seconds
    n = len(path)
    score = ev[0].copy()
    back = np.zeros((n, 24), dtype=np.int8)
    for i in range(1, n):
        best = int(np.argmax(score))
        switch = score[best] - KEY_SWITCH
        keep = score >= switch
        back[i] = np.where(keep, np.arange(24), best)
        score = np.where(keep, score, switch) + ev[i]
    k = int(np.argmax(score))
    keys = np.zeros(n, dtype=int)
    for i in range(n - 1, -1, -1):
        keys[i] = k
        k = back[i, k]
    # sections, short ones merged into the previous (or next) section
    secs = [[0, int(keys[0]), 0]]
    for i in range(1, n):
        if keys[i] != secs[-1][1]:
            secs[-1][2] = i
            secs.append([i, int(keys[i]), 0])
    secs[-1][2] = n
    min_frames = KEY_MIN_SEC / frame_t
    out: list[list[int]] = []
    for sec in secs:
        if out and (sec[2] - sec[0] < min_frames or sec[1] == out[-1][1]):
            out[-1][2] = sec[2]
        else:
            out.append(sec)
    if len(out) > 1 and out[0][2] - out[0][0] < min_frames:
        out[1][0] = 0
        out.pop(0)
    return [(a, k) for a, k, _ in out]


def key_name(k: int) -> str:
    tonic, minor = k % 12, k >= 12
    names = NOTE_NAMES_FLAT if (tonic, "min" if minor else "maj") in FLAT_KEYS else NOTE_NAMES_SHARP
    return f"{names[tonic]} {'minor' if minor else 'major'}"


def detect_chords(other_wav: Path, bass_wav: Path, beats: list[float],
                  bass_notes: list[dict], downbeats: list[float] | None = None) -> tuple[list[dict], str, list[dict]]:
    """chords per segment, the song's key, and the key sections [{t, key}] (more than one on a modulation)."""
    sr, hop = 22050, 2048
    y_o, _ = load_mono(other_wav, sr)
    y_b, _ = load_mono(bass_wav, sr)
    n = min(len(y_o), len(y_b))
    y = y_o[:n] + 0.6 * y_b[:n]

    chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop, norm=None)
    # harmony-only chroma (no bass) to judge 7ths, 9ths and sus notes
    chroma_h = librosa.feature.chroma_cqt(y=y_o[:n], sr=sr, hop_length=hop, norm=None)
    energy = chroma.sum(axis=0)
    chroma_n = chroma / (np.linalg.norm(chroma, axis=0, keepdims=True) + 1e-9)
    silent = energy < (0.05 * np.percentile(energy, 95) + 1e-9)
    frame_t = hop / sr

    # pass 1: chords alone, read the local key from them
    _, labels = chord_templates()
    n_state = len(labels)
    path = chord_viterbi(chroma_n, silent)
    sections = key_sections(path, labels, frame_t)
    if not np.any(path != n_state):
        # no chords at all: fall back to the chroma key profile
        tonic, mode = detect_key(chroma.mean(axis=1))
        sections = [(0, tonic + (12 if mode == "min" else 0))]

    beat_arr = np.array(beats) if beats else None
    beat = float(np.median(np.diff(beat_arr))) if beat_arr is not None and len(beat_arr) > 1 else 0.5
    times = librosa.frames_to_time(np.arange(chroma.shape[1] + 1), sr=sr, hop_length=hop)
    held = held_bass(bass_notes, beat)
    bass_at = bass_frames(held, times[:-1] + frame_t / 2)

    # pass 2: chords that belong to the local key get a small bonus, so a borrowed chord
    # still wins when the audio clearly says so but noise no longer picks one.
    # the bass decides where a chord changes: cmaj7 and em7 share three notes, only the
    # bass moving from c to e tells them apart
    bias = np.zeros((n_state, chroma.shape[1]))
    in_key = np.zeros((n_state + 1, chroma.shape[1]), dtype=bool)
    bounds = [a for a, _ in sections[1:]] + [chroma.shape[1]]
    for (a, k), b in zip(sections, bounds):
        major_tonic = k % 12 if k < 12 else (k + 3) % 12
        for iv, q in DIATONIC:
            st = labels.index(((major_tonic + iv) % 12, q))
            bias[st, a:b] = KEY_BIAS
            in_key[st, a:b] = True
            # bass bonus only for chords of the key: a wrong bass note must not invent a foreign chord
            on_root = np.flatnonzero(bass_at[a:b] == (major_tonic + iv) % 12) + a
            bias[st, on_root] += BASS_BIAS
    path = chord_viterbi(chroma_n, silent, bias)

    segs: list[dict] = []
    for i, st in enumerate(path):
        if segs and segs[-1]["state"] == st:
            segs[-1]["e"] = times[i + 1]
        else:
            segs.append({"state": int(st), "s": times[i], "e": times[i + 1]})

    # snap boundaries to nearby beats
    if beat_arr is not None and len(beat_arr):
        for sg in segs[1:]:
            j = np.argmin(np.abs(beat_arr - sg["s"]))
            if abs(beat_arr[j] - sg["s"]) < 0.2:
                sg["s"] = float(beat_arr[j])
        for a, b in zip(segs, segs[1:]):
            a["e"] = b["s"]

    # the bass sets the beat of a change: a chord starts on the beat where the bass reaches its
    # root (pads that push the next chord early wait for it, a quick approach note pulls it in)
    # runs of one bass pitch (repeated notes count as one), each run is an arrival on that note
    arrivals: list[list] = []
    for hs, he, pc in held:
        if arrivals and arrivals[-1][2] == pc and hs - arrivals[-1][1] <= beat:
            arrivals[-1][1] = he
        else:
            arrivals.append([hs, he, pc])
    # a run starts at its first note, also a blip too short to hold the harmony
    blips = sorted((nt["t"], nt["t"] + nt["d"], nt["midi"] % 12) for nt in bass_notes)
    for r in arrivals:
        for bs, be, pc in reversed(blips):
            if pc == r[2] and r[0] - beat < bs < r[0] and be >= r[0] - 0.06:
                r[0] = bs
    downs = np.array(downbeats or [])
    if beat_arr is not None and len(beat_arr) > 1:
        for a, b in zip(segs, segs[1:]):
            if b["state"] == n_state:
                continue
            # a change already on a bar line stays there (a blip still moves)
            if b["e"] > b["s"] and downs.size and np.min(np.abs(downs - b["s"])) < 0.05:
                continue
            root = labels[b["state"]][0]
            # a passing note (shorter than about a beat) does not move a change
            near = [r for r in arrivals if r[2] == root and abs(r[0] - b["s"]) <= 1.3 * beat
                    and r[1] - r[0] >= 0.65 * beat]
            if not near:
                continue
            on, off, _ = min(near, key=lambda r: abs(r[0] - b["s"]))
            # the beat the arrival belongs to (a hair early still counts as that beat); a note
            # pushed ahead of the beat that rings on past it belongs to that next beat
            j = int(np.searchsorted(beat_arr, on + 0.1)) - 1
            if j + 1 < len(beat_arr) and on - beat_arr[j] > 0.5 * beat and off - beat_arr[j + 1] >= 0.5 * beat:
                j += 1
            if j < 0:
                continue
            t = float(beat_arr[j])
            # stay inside the neighbours (a zero-length blip may only move earlier)
            if a["s"] < t and (t < b["e"] or t <= b["s"]) and abs(t - b["s"]) <= 1.05 * beat:
                b["s"] = a["e"] = t
        segs = [sg for sg in segs if sg["e"] > sg["s"]]
        for a, b in zip(segs, segs[1:]):
            a["e"] = b["s"]

    # merge short segments into the previous one: under 1.5 beats is a passing note, not a chord
    # (slow songs keep chords of about one beat). a chord of the key on its own bass note is
    # real down to one beat (e.g. g | cmaj7 em7 | d, or a gm7 am7 bbmaj7 walk-up)
    min_len = max(0.35, min(1.5 * beat, max(0.6, 0.9 * beat)))
    min_bassed = max(0.3, 0.8 * beat)

    def keep(sg: dict) -> bool:
        ln = sg["e"] - sg["s"]
        if ln >= min_len:
            return True
        if sg["state"] == n_state or ln < min_bassed:
            return False
        f = min(len(bass_at) - 1, int(np.searchsorted(times, (sg["s"] + sg["e"]) / 2)))
        if not in_key[sg["state"], f]:
            return False
        # the bass reaches the root early in the segment and stays a while (an eighth-note
        # walk-up c f | am is a passing note, a g held into the bar line is a chord)
        root = labels[sg["state"]][0]
        return any(pc == root and sg["s"] - 0.1 <= s <= sg["s"] + 0.75 * ln and e - s >= 0.65 * beat
                   for s, e, pc in arrivals) or bass_at[f] == root

    cleaned: list[dict] = []
    for sg in segs:
        if cleaned and (not keep(sg) or cleaned[-1]["state"] == sg["state"]):
            cleaned[-1]["e"] = sg["e"]
        else:
            cleaned.append(dict(sg))
    # a short first segment joins the next one
    if len(cleaned) > 1 and not keep(cleaned[0]):
        cleaned[1]["s"] = cleaned[0]["s"]
        cleaned.pop(0)

    # key sections in seconds; chord spelling follows the local key
    key_list = [{"t": round(float(times[a]), 3), "key": key_name(k)} for a, k in sections]
    starts = [kl["t"] for kl in key_list]

    def key_at(t: float) -> int:
        return sections[max(0, int(np.searchsorted(starts, t + 1e-6)) - 1)][1]

    def names_at(t: float) -> list[str]:
        k = key_at(t)
        tonic, mode = k % 12, ("min" if k >= 12 else "maj")
        return NOTE_NAMES_FLAT if (tonic, mode) in FLAT_KEYS else NOTE_NAMES_SHARP

    out: list[dict] = []
    for sg in cleaned:
        names = names_at(sg["s"])
        if sg["state"] == n_state:
            label = "N"
        else:
            root, qual = labels[sg["state"]]
            f0 = int(np.searchsorted(times, sg["s"]))
            f1 = max(f0 + 1, int(np.searchsorted(times, sg["e"])))
            c = chroma_h[:, f0:f1].mean(axis=1)
            bass_pc = dominant_bass_pc(held, sg["s"], sg["e"])
            alt = bass_reading(c, root, qual, bass_pc)
            if alt:
                root, qual = alt
            # a minor chord on the 7th degree of a major key is the v chord over its third
            # (e - b/d# - c#m walk-down): b and d#m share d# and f#
            k = key_at(sg["s"])
            if k < 12 and qual == "min" and root == (k + 11) % 12 and bass_pc in (None, root):
                root, qual = (k + 7) % 12, "maj"
                bass_pc = (k + 11) % 12
            suffix = chord_extension(c, root, qual)
            label = names[root] + suffix
            third = (root + (3 if qual == "min" else 4)) % 12
            fifth = (root + 7) % 12
            if bass_pc is not None and bass_pc in (third, fifth) and not suffix.startswith("sus"):
                label += "/" + names[bass_pc]
        if out and out[-1]["label"] == label:
            out[-1]["d"] = round(sg["e"] - out[-1]["t"], 3)
            continue
        out.append({"t": round(float(sg["s"]), 3), "d": round(float(sg["e"] - sg["s"]), 3), "label": label})
    return out, key_list[0]["key"], key_list


def held_bass(notes: list[dict], beat: float) -> list[tuple[float, float, int]]:
    """bass notes as the harmony hears them: each one lasts until the next note (short, staccato
    playing still holds the chord), up to BASS_HOLD_BEATS past its own end. blips are skipped."""
    ns = sorted((nt for nt in notes if nt["d"] >= 0.08), key=lambda nt: nt["t"])
    out = []
    for i, nt in enumerate(ns):
        end = nt["t"] + nt["d"] + BASS_HOLD_BEATS * beat
        if i + 1 < len(ns):
            end = min(end, ns[i + 1]["t"])
        out.append((nt["t"], max(end, nt["t"] + nt["d"]), nt["midi"] % 12))
    return out


def bass_frames(held: list[tuple[float, float, int]], t: np.ndarray) -> np.ndarray:
    """pitch class of the held bass note at each time, -1 where none."""
    pcs = np.full(len(t), -1)
    for s, e, pc in held:
        pcs[(t >= s) & (t < e)] = pc
    return pcs


def dominant_bass_pc(held: list[tuple[float, float, int]], s: float, e: float) -> int | None:
    weights = np.zeros(12)
    for a, b, pc in held:
        ov = min(e, b) - max(s, a)
        if ov > 0:
            weights[pc] += ov
    if weights.sum() < 0.25 * (e - s):
        return None
    return int(np.argmax(weights))


# ---------------------------------------------------------------- piano / guitar (polyphonic)

# other = strings, synths, pads and brass: whatever is not a separate stem
POLY_RANGE = {"piano": (27.5, 4200.0), "guitar": (80.0, 1400.0), "other": (80.0, 2100.0)}


def transcribe_poly(stem_path: Path, part: str) -> list[dict]:
    """all notes of a chordal part with basic pitch; quiet bleed from other instruments is dropped."""
    from basic_pitch import FilenameSuffix, build_icassp_2022_model_path

    lo, hi = POLY_RANGE[part]
    with quiet_stdout():
        events = basic_pitch_events(
            stem_path, build_icassp_2022_model_path(FilenameSuffix.onnx),
            onset_threshold=0.5, frame_threshold=0.3, minimum_note_length=70,
            minimum_frequency=lo, maximum_frequency=hi, melodia_trick=True,
        )
    if not events:
        return []
    # loudness of the stem itself: a note only counts where this part is actually playing
    sr, hop = 11025, 110
    y, _ = load_mono(stem_path, sr)
    db = librosa.amplitude_to_db(librosa.feature.rms(y=y, frame_length=hop * 2, hop_length=hop)[0], ref=np.max)
    peak = max(e[3] for e in events) or 1.0
    out = []
    for start, end, pitch, amp, _ in sorted(events, key=lambda e: (e[0], e[2])):
        f0, f1 = int(start * sr / hop), max(int(start * sr / hop) + 1, int(end * sr / hop))
        if amp / peak < 0.2 or float(np.max(db[f0:f1], initial=-80.0)) < -32:
            continue
        out.append({"t": round(float(start), 3), "d": round(float(end - start), 3), "midi": int(pitch),
                    "v": round(float(min(1.0, amp / peak)), 3)})
    # a line over sustained strings often sits on their overtones, so nothing is dropped there
    return out if part == "other" else drop_harmonics(out, HARMONIC_RATIO)


OTHER_ONLY = "other"  # parts value for reading only the "other" stem of a finished song
OTHER_FILE = "other.notes.json"


def read_other(job_dir: Path) -> dict:
    """notes of the saved "other" stem, for songs analyzed before it was transcribed.

    written to its own file: the app merges it into analysis.json, which it may be changing meanwhile."""
    data = json.loads((job_dir / "analysis.json").read_text())
    notes = transcribe_poly(job_dir / "other.mp3", "other")
    (job_dir / OTHER_FILE).write_text(json.dumps(notes))
    # the engine reports these fields for every run; old results may miss some
    return {k: data.get(k) for k in ("title", "duration", "key", "keys", "bpm", "version", "mode")}


HARMONIC_STEPS = (12, 19, 24, 28)  # octave, octave+fifth, two octaves, two octaves+third
HARMONIC_RATIO = 0.65  # overtones quieter than this vs their fundamental are dropped (keeps 99% of real chord tones on the test set)


def drop_harmonics(notes: list[dict], ratio: float = HARMONIC_RATIO) -> list[dict]:
    """an overtone of a sounding note shows up as a quieter note 12/19/24/28 semitones higher: remove it."""
    keep = []
    by_start = sorted(range(len(notes)), key=lambda i: notes[i]["t"])
    for i in by_start:
        n = notes[i]
        end = n["t"] + n["d"]
        ghost = False
        for j in by_start:
            m = notes[j]
            if m["t"] > end:
                break
            if j == i or (n["midi"] - m["midi"]) not in HARMONIC_STEPS:
                continue
            if overlap(n, m) >= 0.5 * n["d"] and n["v"] <= ratio * m["v"]:
                ghost = True
                break
        if not ghost:
            keep.append(n)
    return keep


# ---------------------------------------------------------------- multitrack layers

# bands (hz) used to tell drum voices apart
DRUM_BANDS = {"sub": (35, 90), "low": (90, 350), "crack": (1500, 6000), "air": (7000, 11000)}
# thresholds on band energy relative to this song's strong hits (90th percentile), plus shape ratios
DRUM_TH = {"kick": 0.2, "snare": 0.2, "hat": 0.12, "tom": 0.25,
           "kick_sub_vs_low": 0.6,   # after the attack a kick lives below 90 hz
           "tom_low_vs_sub": 1.5,    # a tom keeps ringing at its pitch, 90-350 hz
           "tom_max_crack": 0.15,    # ...without snare wires
           "snare_crack_vs_air": 0.6,  # snare wires sit lower than hi-hats
           "snare_max_decay": 0.15,    # wire energy 120-250 ms after the hit, relative to its peak
           "snare_vs_click": 2.6,      # with a kick: crack vs the song's typical kick click
           "snare_body": 0.15,         # without a kick: some drum body at 150-350 hz
           "hat_air_vs_crack": 1.2}
DRUM_VOICES = ("kick", "snare", "hat", "tom")
DRUM_VERSION = 3  # bump to rebuild drum hits of saved songs from their drum stem


def drum_hits(drums_path: Path) -> dict[str, list[float]]:
    """find every drum hit on the drum stem, then label it (kick, snare, hi-hat, tom) from its spectral shape."""
    sr, hop = 22050, 128
    y, _ = load_mono(drums_path, sr)
    empty = {k: [] for k in DRUM_VOICES}
    if not np.any(y):
        return empty
    S = np.abs(librosa.stft(y, n_fft=1024, hop_length=hop)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=1024)
    fr = lambda sec: max(1, int(round(sec * sr / hop)))
    onsets = librosa.onset.onset_detect(y=y, sr=sr, hop_length=hop, units="frames", backtrack=False,
                                        delta=0.04, wait=fr(0.045))
    level = librosa.power_to_db(S.sum(axis=0), ref=np.max)
    onsets = onsets[level[np.minimum(onsets, len(level) - 1)] > -45]
    if not len(onsets):
        return empty
    band = {k: S[(freqs >= lo) & (freqs < hi)].sum(axis=0) for k, (lo, hi) in {**DRUM_BANDS, "body": (150, 350)}.items()}
    n = S.shape[1]
    # the onset peak lags the hit a little; a hi-hat is almost gone by then, so start slightly earlier
    lead, post = fr(0.012), fr(0.05)

    # summed frame-to-frame increases: a ringing crash only decays, so it cannot hide a new hit
    flux = {k: np.maximum(0.0, np.diff(b, prepend=b[0])) for k, b in band.items()}

    def rise(b, f):
        a = max(0, f - lead)
        return float(b[a:min(n, f + post + 1)].sum())

    def tail(b, f, t0, t1):
        return b[min(n - 1, f + fr(t0)):min(n, f + fr(t1))].mean() if f + fr(t0) < n else 0.0

    R = {k: np.array([rise(flux[k], f) for f in onsets]) for k in band}
    N = {k: v / (np.percentile(v, 90) + 1e-12) for k, v in R.items()}
    # body 30-120 ms after the hit: where does the low end ring?
    sub_t = np.array([tail(band["sub"], f, 0.03, 0.12) for f in onsets])
    low_t = np.array([tail(band["low"], f, 0.03, 0.12) for f in onsets])

    th = DRUM_TH
    kick = (N["sub"] > th["kick"]) & (sub_t > th["kick_sub_vs_low"] * low_t)
    # snare wires sit lower than hi-hats, die out fast (cymbals keep ringing) and come with a drum body.
    # a live kick's beater click looks like wires too, so with a kick the crack must clearly beat the
    # usual click level of this song's kicks
    crack_peak = np.array([band["crack"][f:min(n, f + fr(0.05))].max() + 1e-12 for f in onsets])
    crack_decay = np.array([tail(band["crack"], f, 0.12, 0.25) for f in onsets]) / crack_peak
    body = np.array([rise(flux["body"], f) for f in onsets])
    body_n = body / (np.percentile(body, 90) + 1e-12)
    with_kick = N["sub"] > 0.4
    clicky = with_kick & (N["crack"] > 0.05)  # kicks that have an audible beater click
    # the kick sound can change between sections (e.g. a clicky intro kick), so judge each hit
    # against the kicks around it: in a kick-only passage every kick clicks about the same
    times = librosa.frames_to_time(onsets, sr=sr, hop_length=hop)
    song_click = np.percentile(R["crack"][clicky], 25) if clicky.sum() >= 8 else 0.0
    click = np.full(len(onsets), song_click)
    for i, t0 in enumerate(times):
        near = clicky & (np.abs(times - t0) <= 6.0)
        if near.sum() >= 6:
            click[i] = max(song_click, np.percentile(R["crack"][near], 25))
    snare_shape = (N["crack"] > th["snare"]) & (R["crack"] > th["snare_crack_vs_air"] * R["air"]) & (crack_decay < th["snare_max_decay"])
    snare = snare_shape & np.where(with_kick, R["crack"] > th["snare_vs_click"] * click, body_n > th["snare_body"])
    # hi-hats are quiet next to snares and crashes: size them against other hi-hat-shaped hits
    hat_shape = (R["air"] > th["hat_air_vs_crack"] * R["crack"]) & ~snare
    hat = np.zeros(len(onsets), dtype=bool)
    if hat_shape.any():
        ref = np.percentile(R["air"][hat_shape], 90) + 1e-12
        hat = hat_shape & (R["air"] / ref > th["hat"])
        # a hi-hat played with a kick picks up the kick's click in the snare band: use the clear ones as yardstick
        if hat.sum() >= 4:
            typical = float(np.median(R["air"][hat]))
            hat |= ~snare & (R["air"] >= 0.4 * typical) & (R["air"] > 0.3 * R["crack"])
    tom = (N["low"] > th["tom"]) & (low_t > th["tom_low_vs_sub"] * sub_t) & (N["crack"] < th["tom_max_crack"]) & ~snare
    to_t = lambda mask: [round(float(t), 3) for t in librosa.frames_to_time(onsets[mask], sr=sr, hop_length=hop)]
    return {"kick": to_t(kick), "snare": to_t(snare), "hat": to_t(hat), "tom": to_t(tom)}


LAYER_STEP = 0.1


def stem_layers(stem_paths: dict[str, Path], hits: bool = True) -> dict:
    """per-stem loudness (0-100, every 100 ms) to show when each part plays, plus drum hits."""
    sr = 11025
    hop = int(sr * LAYER_STEP)
    activity = {}
    for name, p in stem_paths.items():
        if not Path(p).exists():
            continue
        y, _ = load_mono(p, sr)
        rms = librosa.feature.rms(y=y, frame_length=hop * 2, hop_length=hop)[0]
        db = librosa.amplitude_to_db(rms, ref=np.max(rms) + 1e-9)
        activity[name] = [int(np.clip(100 + d * 100 / 50, 0, 100)) for d in db]  # -50..0 db -> 0..100
    layers = {"step": LAYER_STEP, "activity": activity}
    if hits and "drums" in stem_paths and Path(stem_paths["drums"]).exists():
        layers["drums"] = drum_hits(stem_paths["drums"])
        layers["drums_v"] = DRUM_VERSION
    return layers


# ---------------------------------------------------------------- song sections (intro, verse, chorus, ...)

SECTIONS_VERSION = 1  # bump to rebuild the sections of saved songs from their stems
SEC_SR = 11025
SEC_HOP = 512
SEC_GROUPS = 4  # kinds of repeating parts the clustering looks for
SEC_MEMORY = 8  # bars of context per bar when comparing (a phrase, not a single bar)
SEC_SMOOTH = 5  # bars, smooths the cluster features so parts don't flicker
SEC_MIN_BARS = 3  # shorter parts join a neighbour
VOCAL_ON_DB = -22.0  # vocal frames above this (vs the loud vocal level) count as singing
VOCAL_BAR = 0.3  # a bar or part sings when this share of its frames does
INSTR_RUN = 3  # this many bars in a row without singing inside a part become their own part
# bars and seconds without singing in a row that a finished result still splits off: intro / outro at the
# song edges, interlude in between (longer, so a breath between two sung lines stays in its part)
INSTR_EDGE = (2, 5.0)
INSTR_MID = (4, 6.0)
SECTION_NAMES = {"intro": "Intro", "verse": "Verse", "prechorus": "Pre-Chorus", "chorus": "Chorus",
                 "bridge": "Bridge", "interlude": "Interlude", "outro": "Outro"}


def key_tonic(key: str) -> int:
    # "Bb major" -> 10
    name = key.split()[0]
    return NOTE_NAMES_FLAT.index(name) if name in NOTE_NAMES_FLAT else NOTE_NAMES_SHARP.index(name)


def section_features(stem_paths: dict[str, Path], bars: np.ndarray, keys: list[dict]) -> dict[str, np.ndarray]:
    """per-bar features from the stems: harmony + vocal chroma in the local key, timbre, singing, loudness."""
    ys = {}
    for name, p in stem_paths.items():
        if Path(p).exists():
            ys[name], _ = load_mono(p, SEC_SR)
    n = min(len(y) for y in ys.values())
    ys = {k: y[:n] for k, y in ys.items()}
    mix = sum(ys.values())
    band = [y for k, y in ys.items() if k not in ("drums", "vocals")]
    harm = sum(band) if band else mix
    vox = ys.get("vocals", np.zeros(n))
    # frame features
    chroma_h = librosa.feature.chroma_cqt(y=harm, sr=SEC_SR, hop_length=SEC_HOP)
    chroma_v = librosa.feature.chroma_cqt(y=vox, sr=SEC_SR, hop_length=SEC_HOP)
    mfcc = librosa.feature.mfcc(y=mix, sr=SEC_SR, hop_length=SEC_HOP, n_mfcc=13)
    vrms = librosa.feature.rms(y=vox, hop_length=SEC_HOP)[0]
    mrms = librosa.feature.rms(y=mix, hop_length=SEC_HOP)[0]
    nf = min(chroma_h.shape[1], chroma_v.shape[1], mfcc.shape[1], len(vrms), len(mrms))
    # singing per frame: vocal level near its own loud level, not just bleed
    vdb = librosa.amplitude_to_db(vrms[:nf] + 1e-9)
    sing = (vdb > np.percentile(vdb, 95) + VOCAL_ON_DB).astype(float)
    mdb = librosa.amplitude_to_db(mrms[:nf] + 1e-9)
    # median per bar (robust to fills and hits)
    edges = np.clip(librosa.time_to_frames(bars, sr=SEC_SR, hop_length=SEC_HOP), 0, nf - 1)
    spans = [(a, max(b, a + 1)) for a, b in zip(edges[:-1], edges[1:])]
    per_bar = lambda f, agg=np.median: np.array([agg(f[..., a:b], axis=-1) for a, b in spans]).T
    ch, cv = per_bar(chroma_h[:, :nf]), per_bar(chroma_v[:, :nf])
    # chroma relative to the local key, so a chorus after a key change still matches
    for i, t in enumerate(bars[:-1]):
        here = [k for k in keys if k["t"] <= t + 1e-6] or keys[:1]
        shift = key_tonic(here[-1]["key"]) if here else 0
        ch[:, i], cv[:, i] = np.roll(ch[:, i], -shift), np.roll(cv[:, i], -shift)
    return {"chroma_h": ch, "chroma_v": cv, "mfcc": per_bar(mfcc[:, :nf]),
            "sing": per_bar(sing[:nf], np.mean), "loud": per_bar(mdb[:nf], np.mean)}


def kmeans(x: np.ndarray, k: int, iters: int = 100, tries: int = 10) -> np.ndarray:
    """plain k-means (k-means++ starts, fixed seed), returns a label per row."""
    rng = np.random.default_rng(0)
    best, best_cost = None, np.inf
    for _ in range(tries):
        # k-means++ starts
        cent = [x[rng.integers(len(x))]]
        for _ in range(1, k):
            d = np.min(((x[:, None, :] - np.array(cent)[None]) ** 2).sum(-1), axis=1)
            cent.append(x[rng.choice(len(x), p=d / d.sum())] if d.sum() > 0 else x[rng.integers(len(x))])
        cent = np.array(cent)
        for _ in range(iters):
            lab = ((x[:, None, :] - cent[None]) ** 2).sum(-1).argmin(1)
            new = np.array([x[lab == j].mean(0) if np.any(lab == j) else cent[j] for j in range(k)])
            if np.allclose(new, cent):
                break
            cent = new
        cost = ((x - cent[lab]) ** 2).sum()
        if cost < best_cost:
            best, best_cost = lab, cost
    return best


def bar_clusters(f: dict[str, np.ndarray], k: int = SEC_GROUPS) -> np.ndarray:
    """repeating-part id per bar: laplacian segmentation (mcfee & ellis 2014) on bar features.

    recurrence (bars whose next few bars sound alike, by harmony and melody) plus continuity
    (neighbour bars with similar timbre) form a graph; its smoothest eigenvectors are clustered.
    """
    n = f["chroma_h"].shape[1]
    feat = np.vstack([librosa.util.normalize(f["chroma_h"], axis=0), 0.7 * librosa.util.normalize(f["chroma_v"], axis=0)])
    stacked = librosa.feature.stack_memory(feat, n_steps=SEC_MEMORY)
    rec = librosa.segment.recurrence_matrix(stacked, width=3, mode="affinity", sym=True)
    rec = librosa.segment.timelag_filter(scipy.ndimage.median_filter)(rec, size=(1, 5))
    # neighbour bars with similar timbre stay together
    step = np.sum(np.diff(f["mfcc"], axis=1) ** 2, axis=0)
    path = np.exp(-step / (np.median(step) + 1e-9))
    seq = np.diag(path, 1) + np.diag(path, -1)
    deg_s, deg_r = seq.sum(1), rec.sum(1)
    mu = deg_s.dot(deg_s + deg_r) / (np.sum((deg_s + deg_r) ** 2) + 1e-9)
    graph = mu * rec + (1 - mu) * seq
    # normalized graph laplacian: I - D^-1/2 A D^-1/2
    inv = 1 / np.sqrt(np.maximum(graph.sum(1), 1e-9))
    lap = np.eye(n) - inv[:, None] * graph * inv[None, :]
    _, vecs = np.linalg.eigh(lap)
    vecs = scipy.ndimage.median_filter(vecs, size=(SEC_SMOOTH, 1))
    k = min(k, n)
    x = vecs[:, :k] / (np.sqrt(np.cumsum(vecs ** 2, axis=1))[:, k - 1:k] + 1e-9)
    return kmeans(x, k)


def bar_runs(lab: np.ndarray, sing: np.ndarray) -> list[list[int]]:
    """parts as [first bar, end bar, group]: cluster runs, instrumental stretches split out, tiny parts merged."""
    n = len(lab)
    # runs of the same cluster
    runs = []
    for i in range(n):
        if runs and lab[i] == runs[-1][2]:
            runs[-1][1] = i + 1
        else:
            runs.append([i, i + 1, int(lab[i])])
    # bars without singing, several in a row, are their own (instrumental) part
    quiet = sing < VOCAL_BAR
    out = []
    for a, b, g in runs:
        i = a
        while i < b:
            j = i
            while j < b and quiet[j] == quiet[i]:
                j += 1
            if quiet[i] and j - i >= INSTR_RUN and (j - i < b - a):
                out.append([i, j, -1])  # -1: instrumental
            elif out and out[-1][2] == g and out[-1][1] == i:
                out[-1][1] = j
            else:
                out.append([i, j, g])
            i = j
    # tiny parts join the previous part (the first one joins the next), instrumental edges stay
    merged = True
    while merged and len(out) > 1:
        merged = False
        for i, (a, b, g) in enumerate(out):
            edge_instr = g == -1 and (i == 0 or i == len(out) - 1) and b - a >= 2
            if b - a < SEC_MIN_BARS and not edge_instr:
                if i > 0:
                    out[i - 1][1] = b
                else:
                    out[1][0] = a
                out.pop(i)
                merged = True
                break
        # neighbours of the same group are one part
        for i in range(len(out) - 1, 0, -1):
            if out[i][2] == out[i - 1][2]:
                out[i - 1][1] = out[i][1]
                out.pop(i)
    return out


def label_parts(parts: list[list[int]], sing: np.ndarray, loud: np.ndarray) -> list[str]:
    """section kind per part, from singing, repetition, loudness and position."""
    n = len(parts)
    vocal = [g != -1 and sing[a:b].mean() >= VOCAL_BAR for a, b, g in parts]
    first_v = next((i for i in range(n) if vocal[i]), n)
    last_v = max((i for i in range(n) if vocal[i]), default=-1)
    # parts without singing: intro, interlude, outro by position
    kinds = ["" if vocal[i] else "intro" if i < first_v else "outro" if i > last_v else "interlude" for i in range(n)]
    groups = {}
    for i, (a, b, g) in enumerate(parts):
        if vocal[i]:
            groups.setdefault(g, []).append(i)
    if not groups:
        return kinds
    # chorus: the sung part that repeats most, fills the most bars and is loudest
    level = {g: float(np.mean([loud[parts[i][0]:parts[i][1]].mean() for i in idx])) for g, idx in groups.items()}
    lo, hi = min(level.values()), max(level.values())
    bars = lambda g: sum(parts[i][1] - parts[i][0] for i in groups[g])
    score = lambda g: len(groups[g]) + bars(g) / 16 + 2 * (level[g] - lo) / (hi - lo + 1e-9)
    chorus = max(groups, key=score)
    # verse: the other sung part that repeats and fills the most bars (else the earliest one)
    others = [g for g in groups if g != chorus]
    repeat = [g for g in others if len(groups[g]) > 1]
    verse = max(repeat, key=bars) if repeat else min(others, key=lambda g: groups[g][0], default=None)
    late = parts[min(n - 1, max(0, int(0.4 * n)))][0]  # a bridge comes in the later part of the song
    for g, idx in groups.items():
        for i in idx:
            if g == chorus:
                kinds[i] = "chorus"
            elif g == verse:
                kinds[i] = "verse"
            elif all(j + 1 < n and parts[j + 1][2] == chorus for j in idx) and \
                    all(parts[j][1] - parts[j][0] <= 8 for j in idx):
                kinds[i] = "prechorus"  # short, always right before a chorus
            elif len(idx) <= 2 and parts[idx[0]][0] >= late and groups[g][0] > groups[chorus][0]:
                kinds[i] = "bridge"  # once (or twice), late, after a chorus
            else:
                kinds[i] = "verse"
    return kinds


def song_bars(downbeats: list[float], duration: float) -> np.ndarray:
    """bar start times plus the song end; a pickup joins the first bar, half bars join the previous one."""
    downs = np.asarray([d for d in downbeats if d < duration - 1.0])
    if len(downs) < 2:
        return np.array([0.0, duration])
    med = float(np.median(np.diff(downs)))
    kept = [float(downs[0])]
    for d in downs[1:]:
        if d - kept[-1] >= 0.6 * med:
            kept.append(float(d))
    if kept[0] < 0.6 * med:
        kept[0] = 0.0
    else:
        kept.insert(0, 0.0)
    return np.array(kept + [duration])


def numbered(parts: list[dict]) -> list[dict]:
    """[{t, kind}] -> [{t, kind, label}]: verse 1, verse 2, ... (a kind that occurs once has no number)."""
    total = {k: sum(m["kind"] == k for m in parts) for k in SECTION_NAMES}
    seen = dict.fromkeys(SECTION_NAMES, 0)
    out = []
    for m in parts:
        k = m["kind"]
        seen[k] += 1
        out.append({"t": round(float(m["t"]), 3), "kind": k, "label": SECTION_NAMES[k] + (f" {seen[k]}" if total[k] > 1 else "")})
    return out


def bar_singing(vocal_path: Path, bars: np.ndarray) -> np.ndarray:
    """share of each bar with singing, from the vocal stem alone (the same measure section_features uses)."""
    y, _ = load_mono(vocal_path, SEC_SR)
    vdb = librosa.amplitude_to_db(librosa.feature.rms(y=y, hop_length=SEC_HOP)[0] + 1e-9)
    sing = (vdb > np.percentile(vdb, 95) + VOCAL_ON_DB).astype(float)
    edges = np.clip(librosa.time_to_frames(bars, sr=SEC_SR, hop_length=SEC_HOP), 0, len(sing) - 1)
    return np.array([sing[a:max(b, a + 1)].mean() for a, b in zip(edges[:-1], edges[1:])])


def split_instrumental(parts: list[dict], bars: np.ndarray, sing: np.ndarray) -> list[dict]:
    """bars without singing that a part swallowed become their own part: intro before the first sung bar,
    outro after the last one, interlude in between (both detectors miss a short 2 bar intro)."""
    n = min(len(bars) - 1, len(sing))
    if not parts or n < 2:
        return parts
    starts = np.array([p["t"] for p in parts])
    # kind per bar: the part playing in the middle of the bar
    kind = [parts[max(0, int(np.searchsorted(starts, (bars[i] + bars[i + 1]) / 2, side="right")) - 1)]["kind"]
            for i in range(n)]
    quiet = sing[:n] < VOCAL_BAR
    if quiet.all():
        return parts
    added = [False] * n
    i = 0
    while i < n:
        j = i
        while j < n and quiet[j] == quiet[i]:
            j += 1
        edge = i == 0 or j == n
        min_bars, min_sec = INSTR_EDGE if edge else INSTR_MID
        if quiet[i] and j - i >= min_bars and bars[j] - bars[i] >= min_sec:
            new = "intro" if i == 0 else "outro" if j == n else "interlude"
            for b in range(i, j):
                kind[b], added[b] = new, True
        i = j
    # a sliver (under 2 bars) left of a part next to a split-off run joins that run
    i = 0
    while i < n:
        j = i
        while j < n and kind[j] == kind[i] and added[j] == added[i]:
            j += 1
        if not added[i] and j - i < 2:
            side = i - 1 if i > 0 and added[i - 1] else j if j < n and added[j] else None
            if side is not None:
                for b in range(i, j):
                    kind[b], added[b] = kind[side], True
        i = j
    # where a part started inside a bar, kept when that part still starts there (the model's own time)
    own = {}
    for p in parts:
        b = int(np.searchsorted(bars, p["t"], side="right")) - 1
        if 0 <= b < n:
            own[b] = p
    # runs of one kind are one part; the first part starts the song
    out = []
    for i, k in enumerate(kind):
        if not out or out[-1]["kind"] != k:
            t = own[i]["t"] if i in own and own[i]["kind"] == k else float(bars[i])
            out.append({"t": 0.0 if not out else t, "kind": k})
    return out


def detect_sections(stem_paths: dict[str, Path], downbeats: list[float], duration: float,
                    keys: list[dict] | None = None) -> list[dict]:
    """song parts [{t, kind, label}] in time order; each part runs until the next one (or the song end)."""
    bars = song_bars(downbeats, duration)
    if len(bars) < 24:
        return []
    f = section_features(stem_paths, bars, keys or [])
    parts = bar_runs(bar_clusters(f), f["sing"])
    kinds = label_parts(parts, f["sing"], f["loud"])
    # neighbours of the same kind become one part (two choruses in a row are one chorus)
    merged = []
    for (a, _, g), k in zip(parts, kinds):
        if merged and merged[-1]["kind"] == k:
            continue
        merged.append({"bar": a, "kind": k, "group": g})
    parts = [{"t": float(bars[m["bar"]]), "kind": m["kind"]} for m in merged]
    return numbered(split_instrumental(parts, bars, f["sing"]))


# model labels -> the app's section kinds (breaks, instrumentals and solos are interludes)
MODEL_KINDS = {"start": "intro", "intro": "intro", "verse": "verse", "chorus": "chorus", "bridge": "bridge",
               "break": "interlude", "inst": "interlude", "solo": "interlude", "outro": "outro", "end": "outro"}


def detect_sections_model(stem_paths: dict[str, Path], downbeats: list[float], duration: float) -> list[dict]:
    """song parts from the All-In-One model (needs torch: the ai engine); raises when it can't run."""
    from structure import segments

    # its attention grows with the length: a whole service would not fit in memory, the heuristic takes it
    if duration > SECTIONS_MODEL_MAX:
        raise RuntimeError(f"too long for the sections model ({duration:.0f} s)")

    bars = song_bars(downbeats, duration)
    merged: list[dict] = []
    for start, end, label in segments(stem_paths):
        kind = MODEL_KINDS.get(label)
        if kind is None or end - start < 2.0:
            continue  # a sliver belongs to its neighbours
        if merged and merged[-1]["kind"] == kind:
            continue  # same kind in a row is one part
        # parts start on a bar line of the beat grid
        t = float(bars[np.abs(bars - start).argmin()]) if len(bars) > 2 and abs(bars - start).min() < 1.5 else start
        merged.append({"t": 0.0 if not merged else t, "kind": kind})
    if not merged:
        raise RuntimeError("model found no sections")
    # the model folds a short instrumental intro / interlude into its neighbour: split it off by the vocal stem
    vocals = stem_paths.get("vocals")
    if vocals and Path(vocals).exists() and len(bars) > 2:
        try:
            merged = split_instrumental(merged, bars, bar_singing(Path(vocals), bars))
        except Exception:
            traceback.print_exc()
    return numbered(merged)


def detect_sections_best(stem_paths: dict[str, Path], downbeats: list[float], duration: float,
                         keys: list[dict] | None = None) -> tuple[list[dict], str]:
    """(sections, source): the model when it can run, else the audio heuristic."""
    try:
        return detect_sections_model(stem_paths, downbeats, duration), "model"
    except Exception:
        traceback.print_exc()
        return detect_sections(stem_paths, downbeats, duration, keys), "heuristic"


# ---------------------------------------------------------------- midi export

def write_midi(notes: list[dict], bpm: float, path: Path, program: int = 33, channel: int = 0) -> None:
    """program is 0-based: 33 = electric bass (finger), 53 = voice oohs, 0 = piano, 25 = steel guitar."""
    ppq = 480
    bpm = bpm or 120.0
    tick = lambda sec: int(round(sec * bpm / 60.0 * ppq))

    events = []
    for nt in notes:
        vel = int(40 + 87 * nt.get("v", 0.8))
        events.append((tick(nt["t"]), 1, nt["midi"], vel))
        events.append((tick(nt["t"] + nt["d"]), 0, nt["midi"], 0))
    events.sort(key=lambda e: (e[0], e[1]))

    def vlq(v: int) -> bytes:
        buf = [v & 0x7F]
        v >>= 7
        while v:
            buf.append((v & 0x7F) | 0x80)
            v >>= 7
        return bytes(reversed(buf))

    track = bytearray()
    us_per_beat = int(60_000_000 / bpm)
    track += b"\x00\xff\x51\x03" + us_per_beat.to_bytes(3, "big")
    track += bytes([0x00, 0xC0 | channel, program])
    last = 0
    for t, on, pitch, vel in events:
        track += vlq(t - last) + bytes([(0x90 if on else 0x80) | channel, pitch, vel])
        last = t
    track += b"\x00\xff\x2f\x00"

    data = b"MThd" + (6).to_bytes(4, "big") + (0).to_bytes(2, "big") + (1).to_bytes(2, "big") + ppq.to_bytes(2, "big")
    data += b"MTrk" + len(track).to_bytes(4, "big") + bytes(track)
    path.write_bytes(data)


def write_drum_midi(drums: dict[str, list[float]], bpm: float, path: Path) -> None:
    """general midi drums on channel 10: kick 36, snare 38, closed hi-hat 42, mid tom 47."""
    keys = {"kick": 36, "snare": 38, "hat": 42, "tom": 47}
    notes = [{"t": t, "d": 0.1, "midi": keys[k], "v": 0.85 if k != "hat" else 0.6}
             for k, ts in (drums or {}).items() if k in keys for t in ts]
    notes.sort(key=lambda n: n["t"])
    write_midi(notes, bpm, path, program=0, channel=9)


# ---------------------------------------------------------------- orchestration

def safe_name(s: str) -> str:
    return re.sub(r"[^\w\-. ]+", "_", s).strip()[:80] or "audio"


def source_key(source: dict) -> str | None:
    """stable cache key for a link: the youtube video id or the drive file id."""
    url = source.get("url") or ""
    if source["type"] == "youtube":
        m = re.search(r"(?:v=|youtu\.be/|/shorts/|/live/|/embed/)([A-Za-z0-9_-]{11})", url)
        return f"yt_{m.group(1)}" if m else None
    if source["type"] == "gdrive":
        m = re.search(r"(?:/d/|[?&]id=)([A-Za-z0-9_-]{10,})", url)
        return f"gd_{m.group(1)}" if m else None
    return None


def cached_download(key: str, cache_dir: Path) -> tuple[Path, str] | None:
    meta = cache_dir / f"{key}.json"
    if not meta.exists():
        return None
    info = json.loads(meta.read_text())
    path = cache_dir / info["file"]
    return (path, info["title"]) if path.exists() else None


def store_download(key: str, cache_dir: Path, raw: Path, title: str) -> Path:
    """keep the original downloaded file untouched (no re-encode) for later re-analysis."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    dst = cache_dir / f"{key}{raw.suffix}"
    shutil.move(str(raw), dst)
    (cache_dir / f"{key}.json").write_text(json.dumps({"title": title, "file": dst.name, "saved": time.time()}))
    return dst


def local_drive_copy(url: str, local_dir: Path | None, workdir: Path) -> tuple[Path, str] | None:
    """the playlist already downloaded this drive song into the app (/api/audio): copy it instead of downloading."""
    raw_id = drive_id(url) if local_dir else None
    f = local_dir / raw_id if raw_id else None
    if not f or not f.is_file():
        return None
    # copy, the playlist keeps its own file
    path = workdir / "download"
    shutil.copyfile(f, path)
    return path, drive_title(raw_id) or "Lagu dari Google Drive"


def fetch_audio(job_dir: Path, source: dict, on_progress: Callable[[float], None] | None = None,
                cache_dir: Path | None = None, local_dir: Path | None = None) -> dict:
    """download (or reuse the cached download, or the playlist's copy) and convert to tmp/source.wav."""
    tmp = job_dir / "tmp"
    tmp.mkdir(exist_ok=True)
    key = source_key(source) if cache_dir else None
    hit = cached_download(key, cache_dir) if key else None
    from_cache = hit is not None
    if hit:
        raw, title = hit
    elif source["type"] == "youtube":
        raw, title = fetch_youtube(source["url"], tmp, on_progress)
    elif source["type"] == "gdrive":
        raw, title = local_drive_copy(source["url"], local_dir, tmp) or fetch_gdrive(source["url"], tmp, on_progress)
    else:
        raw, title = Path(source["path"]), source.get("title") or Path(source["path"]).stem
    if key and not from_cache:
        raw = store_download(key, cache_dir, raw, title)
    src_wav = tmp / "source.wav"
    ffmpeg_to_wav(raw, src_wav)
    if raw.parent == tmp:
        raw.unlink(missing_ok=True)
    return {"title": title, "duration": round(float(sf.info(src_wav).duration), 3), "from_cache": from_cache}


class SkipSections(Exception):
    """the user left the song parts out."""


def analyze(job_dir: Path, title: str, progress: Progress, mode: str = "ai", parts=None) -> dict:
    """heavy part: expects tmp/source.wav from fetch_audio.

    mode "ai": demucs, beat_this, basic pitch (the ai engine). "classic": no ai models at all.
    """
    ai = mode == "ai"
    if parts == OTHER_ONLY:
        return read_other(job_dir)
    want = parse_parts(parts)
    tmp = job_dir / "tmp"
    src_wav = tmp / "source.wav"
    duration = float(sf.info(src_wav).duration)

    sep_stage = "Memisahkan instrumen (Demucs)" if ai else "Memisahkan instrumen (mode cepat)"
    progress(sep_stage, 0.0)
    prog = lambda p: progress(sep_stage, 0.45 * p)
    if ai:
        stems = separate(src_wav, tmp, prog, bass_ft="bass" in want, with_six="poly" in want)
    else:
        stems = separate_classic(src_wav, tmp, prog)

    # independent jobs run in the background while bass and vocals are transcribed here
    from concurrent.futures import ThreadPoolExecutor

    # a long recording runs these one at a time beside the main thread, so they don't all hold it in memory at once
    pool = ThreadPoolExecutor(max_workers=1 if duration > LONG_SONG else 4)
    try:
        # beats only need the mix
        beat_job = pool.submit(detect_beats, src_wav, ai)
        # piano, guitar and the rest (onnx releases the gil)
        poly_jobs = {part: pool.submit(transcribe_poly, stems[part], part)
                     for part in ("piano", "guitar", "other") if ai and part in stems and "poly" in want}
        # mp3 encode of every final stem (ffmpeg is a subprocess)
        mp3_jobs = [pool.submit(ffmpeg_to_mp3, stems[name], job_dir / f"{name}.mp3")
                    for name in STEMS if name in stems]

        progress("Transkripsi bass", 0.45)
        notes = transcribe_bass(stems["bass"], lambda p: progress("Transkripsi bass", 0.45 + 0.13 * p), ai=ai) \
            if "bass" in want else []

        progress("Transkripsi melodi vokal", 0.58)
        vocals = transcribe_vocals(stems["vocals"], lambda p: progress("Transkripsi melodi vokal", 0.58 + 0.12 * p)) \
            if "vocals" in want else {"notes": [], "contour": {"t0": 0.0, "step": 0.01, "midi": []}}

        if ai:
            progress("Transkripsi piano & gitar", 0.7)
        poly = {part: job.result() for part, job in poly_jobs.items()}

        progress("Deteksi tempo & beat", 0.78)
        bpm, beats, downbeats = beat_job.result()

        progress("Deteksi chord & kunci", 0.85)
        chords, key, keys = detect_chords(stems["harmony"], stems["bass"], beats, notes, downbeats)

        progress("Menyiapkan audio player", 0.9)
        for job in mp3_jobs:
            job.result()  # re-raises an encode failure
    finally:
        pool.shutdown(wait=True)
    (job_dir / "rest.mp3").unlink(missing_ok=True)  # replaced by the separate stems
    progress("Menyiapkan tampilan multitrack", 0.97)
    layers = stem_layers({name: stems[name] for name in STEMS if name in stems}, hits="drums" in want)
    # song parts (intro, verse, chorus, ...); a failure here must not lose the whole analysis
    sections, sections_src = [], None
    try:
        if "sections" not in want:
            raise SkipSections
        found = {name: stems[name] for name in STEMS if name in stems}
        sections, sections_src = detect_sections_best(found, downbeats, duration, keys) if ai \
            else (detect_sections(found, downbeats, duration, keys), "heuristic")
    except SkipSections:
        pass
    except Exception:
        traceback.print_exc()
    # a midi file only for the parts that were transcribed (a leftover from an earlier run goes away)
    for name in ("bass", "vocals", "drums", "piano", "guitar"):
        if not (job_dir / f"{name}.mid").exists():
            continue
        if (name == "bass" and "bass" not in want) or (name == "vocals" and "vocals" not in want) \
                or (name == "drums" and "drums" not in want) or (name in ("piano", "guitar") and name not in poly):
            (job_dir / f"{name}.mid").unlink()
    if "bass" in want:
        write_midi(notes, bpm, job_dir / "bass.mid")
    if "vocals" in want:
        write_midi(vocals["notes"], bpm, job_dir / "vocals.mid", program=53)
    for part, program in (("piano", 0), ("guitar", 25)):
        if part in poly:
            write_midi(poly[part], bpm, job_dir / f"{part}.mid", program=program)
    if "drums" in want:
        write_drum_midi(layers.get("drums"), bpm, job_dir / "drums.mid")

    result = {
        "title": title,
        "duration": round(duration, 3),
        "bpm": bpm,
        "key": key,
        "keys": keys,
        "beats": beats,
        "downbeats": downbeats,
        "notes": notes,
        "vocals": vocals,
        **{part: {"notes": ns} for part, ns in poly.items()},
        "chords": chords,
        "layers": layers,
        "sections": sections,
        "sections_v": SECTIONS_VERSION,
        "sections_src": sections_src,
        "audio": {name: f"{name}.mp3" for name in STEMS if name in stems},
        "version": PIPELINE_VERSION,
        "mode": mode,
        "parts": sorted(want),
    }
    (job_dir / "analysis.json").write_text(json.dumps(result))
    shutil.rmtree(tmp, ignore_errors=True)
    return result
