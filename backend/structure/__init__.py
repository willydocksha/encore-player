"""song structure (intro, verse, chorus, ...) from the separated stems.

the model is All-In-One (Kim & Nam, MIT license): four small fold models, run one at a time and averaged.
it needs torch, so it only runs in the ai engine; callers fall back to the audio heuristic when it can't.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import numpy as np

HERE = Path(__file__).parent
SR = 44100
HOP = 441.0  # 100 frames per second
FRAME = 2048
BLOCK = 2048  # frames per block in the conv front end
HALO = 2  # time receptive field of the front end (two 3x3 convs)


def _ns(d):
    # nested dict -> attribute access
    return SimpleNamespace(**{k: _ns(v) if isinstance(v, dict) else v for k, v in d.items()})


def _load_mono(path: Path) -> np.ndarray:
    import librosa

    y, _ = librosa.load(str(path), sr=SR, mono=True)
    return y


def spectrogram(x: np.ndarray, fb: np.ndarray) -> np.ndarray:
    """log-filtered magnitude spectrogram (numpy port of the madmom one the model was trained on)."""
    x = np.clip(np.round(x * 32767.0), -32768, 32767).astype(np.int16)
    n = int(np.ceil(len(x) / HOP))
    win = np.hanning(FRAME).astype(np.float32) / np.iinfo(np.int16).max
    pad = FRAME // 2
    xp = np.concatenate([np.zeros(pad, np.int16), x, np.zeros(FRAME + pad, np.int16)])
    out = np.empty((n, fb.shape[1]), np.float32)
    for a in range(0, n, BLOCK):
        b = min(n, a + BLOCK)
        idx = np.round(np.arange(a, b) * HOP).astype(np.int64)[:, None] + np.arange(FRAME)[None, :]
        mag = np.abs(np.fft.rfft(xp[idx] * win, axis=1)).astype(np.float32)
        out[a:b] = np.log10(mag[:, :fb.shape[0]] @ fb + 1.0)
    return out


def stem_specs(stem_paths: dict[str, Path]) -> np.ndarray:
    """[4, T, 81] for bass, drums, other (with guitar and piano) and vocals."""
    fb = np.load(HERE / "fb.npy")
    specs = []
    for parts in (("bass",), ("drums",), ("other", "guitar", "piano"), ("vocals",)):
        ys = [_load_mono(stem_paths[p]) for p in parts if p in stem_paths]
        n = max(len(y) for y in ys)
        mix = sum(np.pad(y, (0, n - len(y))) for y in ys)
        specs.append(spectrogram(mix, fb))
    t = min(len(s) for s in specs)
    return np.stack([s[:t] for s in specs])


def _patch_front_end() -> None:
    """run the conv front end per time block (exact, with a 2 frame halo): peak RAM 6.5 GB -> ~1 GB."""
    import torch

    from . import net

    cls = net.AllInOneEmbeddings
    if getattr(cls, "_blocked", False):
        return
    orig = cls.forward

    def forward(self, x):
        t = x.shape[2]
        outs = []
        for a in range(0, t, BLOCK):
            b = min(t, a + BLOCK)
            lo, hi = max(0, a - HALO), min(t, b + HALO)
            e = orig(self, x[:, :, lo:hi])
            outs.append(e[:, a - lo:a - lo + (b - a)])
        return torch.cat(outs, dim=1)

    cls.forward = forward
    cls._blocked = True


def segments(stem_paths: dict[str, Path]) -> list[tuple[float, float, str]]:
    """[(start, end, label)] with the model's labels (intro, verse, chorus, bridge, inst, solo, break, outro)."""
    import torch

    from . import net, post

    _patch_front_end()
    spec = torch.from_numpy(stem_specs(stem_paths)).unsqueeze(0)
    blob = torch.load(HERE / "folds.pt", map_location="cpu", weights_only=True)
    cfg = _ns(blob["config"])
    threads = torch.get_num_threads()
    torch.set_num_threads(min(4, threads))
    sec = fun = None
    try:
        with torch.inference_mode():
            for state in blob["folds"]:
                m = net.AllInOne(cfg)
                m.load_state_dict(state)
                m.eval()
                o = m(spec)
                s, f = o.logits_section.clone(), o.logits_function.clone()
                sec = s if sec is None else sec + s
                fun = f if fun is None else fun + f
                del o, m
    finally:
        torch.set_num_threads(threads)
    n = len(blob["folds"])
    out = net.AllInOneOutput(logits_section=sec / n, logits_function=fun / n)
    return [(float(s.start), float(s.end), s.label) for s in post.postprocess_functional_structure(out, cfg)]
