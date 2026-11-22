"""pure pytorch version of the natten ops the section model uses (neighborhood attention 1d / 2d)."""
import torch


def _window_start(i, length, k, nh, dil):
    # first neighbour position of query i (natten's rule: window shifts to stay inside)
    if dil <= 1:
        if i + nh >= length:
            return max(i - nh, 0) + (length - i - nh - 1)
        return max(i - nh, 0)
    ni = i - nh * dil
    if ni < 0:
        return i % dil
    if i + nh * dil >= length:
        imodd = i % dil
        a = (length // dil) * dil
        b = length - a
        if imodd < b:
            return length - b + imodd - 2 * nh * dil
        return a + imodd - k * dil
    return ni


def _pb_start(i, length, k, nh, dil):
    # first relative-position-bias index of query i
    if dil <= 1:
        if i < nh:
            return nh + (nh - i)
        if i + nh >= length:
            return nh + (length - i - 1 - nh)
        return nh
    if i - nh * dil < 0:
        return k - 1 - (i // dil)
    if i + nh * dil >= length:
        return (length - i - 1) // dil
    return nh


_cache = {}


def _idx(length, k, dil, device):
    # neighbour positions [L, k] and bias indices [L, k] for one axis
    key = (length, k, dil, str(device))
    if key not in _cache:
        nh = k // 2
        nbr = torch.empty(length, k, dtype=torch.long)
        pb = torch.empty(length, k, dtype=torch.long)
        ar = torch.arange(k)
        for i in range(length):
            nbr[i] = _window_start(i, length, k, nh, dil) + ar * dil
            pb[i] = _pb_start(i, length, k, nh, dil) + ar
        _cache[key] = (nbr.to(device), pb.to(device))
    return _cache[key]


def natten1dqkrpb(q, key, rpb, k, dil):
    # q, key: [B, heads, L, d]; rpb: [heads, 2k-1]; out: [B, heads, L, k]
    nbr, pb = _idx(q.shape[2], k, dil, q.device)
    kn = key[:, :, nbr]  # [B, h, L, k, d]
    s = torch.einsum("bhld,bhlkd->bhlk", q, kn)
    return s + rpb[:, pb].unsqueeze(0)


def natten1dav(attn, v, k, dil):
    # attn: [B, heads, L, k]; v: [B, heads, L, d]
    nbr, _ = _idx(v.shape[2], k, dil, v.device)
    vn = v[:, :, nbr]
    return torch.einsum("bhlk,bhlkd->bhld", attn, vn)


CHUNK = 1024  # time positions per step, keeps the gathered neighbours small


def natten2dqkrpb(q, key, rpb, k, dil):
    # q, key: [B, heads, H, W, d]; rpb: [heads, 2k-1, 2k-1]; out: [B, heads, H, W, k*k]
    h, w = q.shape[2], q.shape[3]
    nh_i, pb_h = _idx(h, k, dil, q.device)
    nw_i, pb_w = _idx(w, k, dil, q.device)
    out = []
    # chunk over the time axis so the [.., k, k, d] gather stays small
    for w0 in range(0, w, CHUNK):
        w1 = min(w, w0 + CHUNK)
        kn = key[:, :, nh_i[:, None, :, None], nw_i[None, w0:w1, None, :]]  # [B, hd, H, c, k, k, d]
        s = torch.einsum("bnhwd,bnhwxyd->bnhwxy", q[:, :, :, w0:w1], kn)
        bias = rpb[:, pb_h[:, None, :, None], pb_w[None, w0:w1, None, :]]  # [hd, H, c, k, k]
        s = s + bias.unsqueeze(0)
        out.append(s.reshape(*s.shape[:4], k * k))
    return torch.cat(out, dim=3)


def natten2dav(attn, v, k, dil):
    # attn: [B, heads, H, W, k*k]; v: [B, heads, H, W, d]
    h, w = v.shape[2], v.shape[3]
    nh_i, _ = _idx(h, k, dil, v.device)
    nw_i, _ = _idx(w, k, dil, v.device)
    out = []
    for w0 in range(0, w, CHUNK):
        w1 = min(w, w0 + CHUNK)
        vn = v[:, :, nh_i[:, None, :, None], nw_i[None, w0:w1, None, :]]
        a = attn[:, :, :, w0:w1].reshape(*attn.shape[:3], w1 - w0, k, k)
        out.append(torch.einsum("bnhwxy,bnhwxyd->bnhwd", a, vn))
    return torch.cat(out, dim=3)
