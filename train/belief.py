"""Learned enemy-position module (BeliefNet): a small recurrent network that reads only what the bot sees each
decision (its own state and the enemy tank, bullets, drones, minions and traps on its 16:9 screen) and keeps
its own memory. It is trained against the engine's true enemy position, which it never sees as an input.
Auxiliary targets from the geometry study (tools/enemy_inference_study.py) shape the path: the enemy mouse
(the drone heading lines meet there) and its button (left / right = repel / none).

    .venv/bin/python train/belief.py human [NAME --sessions FILE]   # player recordings -> runs/belief/data/human.* (NAME.*)
    .venv/bin/python train/belief.py train NAME [--human]   # engine sets (+ player train split) -> runs/belief/NAME.pt
    .venv/bin/python train/belief.py eval NAME        # error by time off screen vs the current belief / particle filter
"""
import argparse
import glob
import json
import math
import os
import sys
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
sys.path.insert(0, os.path.join(ROOT, "tools"))
DATA = os.path.join(ROOT, "runs", "belief", "data")
OBS_DIM, S_DIM, T_MAX, F_DIM = 1632, 96, 64, 24
LAB = ["ep", "side", "t", "sx", "sy", "ex", "ey", "evx", "evy", "emx", "emy", "eflags", "evis", "etank", "half", "ew", "eh", "ehp", "opp"]
L = {k: i for i, k in enumerate(LAB)}
TRAIN_SETS = ["self-argmax", "self-sampled", "ol-scripted", "bullets", "drones"]
TEST_SETS = ["heldout"]
# Per-token features kept: enemy types 1..5, dx dy dist, vx vy, size, hp, log max hp, opacity, cos sin, flashing.
TOK_COLS = [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 15, 16, 17, 18, 19, 20, 21]
N_TOK = 24
# Self features kept: everything before the hand-made belief (0..41) and the visible enemy's class (48..84).
SELF_COLS = list(range(42)) + list(range(48, 85))
N_SELF = len(SELF_COLS) + 4  # + absolute x, y (1000s), arena half (1000s), log steps since the enemy was seen
OL = 12


def compact(obs, since):
    """obs float16 [n, OBS_DIM] -> self [n, N_SELF], tokens [n, N_TOK, len(TOK_COLS)] (float16)."""
    n = len(obs)
    o = obs.astype(np.float32)
    half = o[:, 10] * 2.0  # in 1000s
    self_f = np.concatenate([o[:, SELF_COLS], (o[:, 4] * half)[:, None], (o[:, 5] * half)[:, None], half[:, None],
                             (np.log1p(since) / 5)[:, None]], 1)
    tok = o[:, S_DIM:].reshape(n, T_MAX, F_DIM)
    enemy = tok[:, :, 1:6].sum(-1) > 0.5
    # stable order: keep the original (by distance) order of the enemy tokens
    order = np.argsort(~enemy, axis=1, kind="stable")[:, :N_TOK]
    sel = np.take_along_axis(tok, order[:, :, None], 1)
    keep = np.take_along_axis(enemy, order, 1)
    sel = sel[:, :, TOK_COLS] * keep[:, :, None]
    return self_f.astype(np.float16), sel.astype(np.float16)


def steps_since_seen(evis, ep):
    out = np.zeros(len(evis), np.float32)
    c = 1e3
    for i in range(len(evis)):
        if i == 0 or ep[i] != ep[i - 1]:
            c = 1e3
        c = 0 if evis[i] > 0.5 else c + 1
        out[i] = min(c, 1e3)
    return out


def set_path(name, ext):
    return os.path.join(ROOT, "runs", "belief", name + ext) if "/" in name else os.path.join(DATA, name + ext)


def all_sets():
    """Every engine set except the held-out one: runs/belief/data/* and runs/belief/data2/*."""
    out = []
    for sub in ("data", "data2"):
        for f in sorted(glob.glob(os.path.join(ROOT, "runs", "belief", sub, "*.npz")) + glob.glob(os.path.join(ROOT, "runs", "belief", sub, "*.lab"))):
            n = os.path.splitext(os.path.basename(f))[0]
            n = n if sub == "data" else f"{sub}/{n}"
            if n not in out and n not in ("human", "heldout") and ".tmp" not in n:
                out.append(n)
    return out


# Big arrays are memory-mapped from <name>.cache/*.npy: the OS pages in what a batch touches, and parallel
# jobs share one copy (an .npz is read into each process whole: two jobs used to need 5 GB each).
MAPPED = ("self", "tok", "lab")


def _mapped_dir(name):
    return set_path(name, ".cache")


def _save_mapped(name, d):
    out = _mapped_dir(name)
    tmp = f"{out}.{os.getpid()}.tmp"
    os.makedirs(tmp, exist_ok=True)
    for k, v in d.items():
        if k != "mem":
            np.save(os.path.join(tmp, k + ".npy"), v)
    if os.path.isdir(out):
        import shutil
        shutil.rmtree(tmp)
    else:
        os.replace(tmp, out)


def _load_mapped(name):
    out = _mapped_dir(name)
    d = {}
    for f in os.listdir(out):
        k = f[:-4]
        d[k] = np.load(os.path.join(out, f), mmap_mode="r" if k in MAPPED else None)
    d["mem"] = memory(d)
    return d


def load_set(name):
    if os.path.isdir(_mapped_dir(name)):
        return _load_mapped(name)
    cache = set_path(name, ".npz")
    lab_path = set_path(name, ".lab")
    # a copied cache (another machine) may come without the raw files
    if os.path.exists(cache) and (not os.path.exists(lab_path) or os.path.getmtime(cache) > os.path.getmtime(lab_path)):
        z = np.load(cache)
        _save_mapped(name, {k: z[k] for k in z.files})
        return _load_mapped(name)
    lab = np.fromfile(lab_path, "<f4").reshape(-1, len(LAB))
    obs = np.memmap(set_path(name, ".obs"), "<f2", "r").reshape(-1, OBS_DIM)[: len(lab)]
    # one sequence per (episode, side)
    key = lab[:, L["ep"]] * 2 + lab[:, L["side"]]
    order = np.lexsort((np.arange(len(lab)), key))
    lab = lab[order]
    seq = (lab[:, L["ep"]] * 2 + lab[:, L["side"]]).astype(np.int64)
    since = steps_since_seen(lab[:, L["evis"]], seq)
    sf, tk, bl = [], [], []
    for a in range(0, len(lab), 20000):
        chunk = np.asarray(obs[order[a:a + 20000]])
        s, t = compact(chunk, since[a:a + 20000])
        sf.append(s)
        tk.append(t)
        bl.append(chunk[:, 42:45].astype(np.float32))
    d = {"self": np.concatenate(sf), "tok": np.concatenate(tk), "lab": lab, "seq": seq, "since": since, "belief": np.concatenate(bl)}
    _save_mapped(name, d)
    return _load_mapped(name)


def memory(d):
    """What a player remembers of the enemy, from the bot's own observations only: where it was last seen
    (offset from the bot now, 1000s / 3), its velocity then (/20 per tick), seconds since (/10, capped at 60 s)
    and whether it was ever seen. No estimate of where it went: that is for the network to learn."""
    s = d["self"]
    n = len(s)
    vis = s[:, 28].astype(np.float32) > 0.5
    own = s[:, OWN:OWN + 2].astype(np.float32)
    pos = own + s[:, 29:31].astype(np.float32)
    vel = s[:, 33:35].astype(np.float32) * 2
    idx = np.where(vis, np.arange(n), -1)
    last = np.maximum.accumulate(idx)
    seq = d["seq"]
    start = np.flatnonzero(np.r_[True, seq[1:] != seq[:-1]])
    first = np.repeat(start, np.diff(np.r_[start, n]))
    ok = last >= first
    li = np.where(ok, last, 0)
    sec = np.minimum(d["since"] * 2 / 25, 60) / 10
    m = np.zeros((n, 6), np.float32)
    m[:, 0:2] = (pos[li] - own) / 3 * ok[:, None]
    m[:, 2:4] = vel[li] * ok[:, None]
    m[:, 4] = np.where(ok, sec, 6.0)
    m[:, 5] = ok
    return m


def build_human(rec_dir, name="human", sessions=None):
    """Duel recordings vs level-45 player Overlords -> the engine set format, one sequence per fight.
    `sessions`: only these .jsonl.gz files (another set NAME, e.g. sessions recorded after the human set)."""
    import records as R
    W, H = 1920 / (0.55 * 0.9 / 1.01 ** 22) / 2, 1080 / (0.55 * 0.9 / 1.01 ** 22) / 2
    paths = sorted(p for p in (sessions or glob.glob(os.path.join(rec_dir, "**", "*-duel*.jsonl.gz"), recursive=True))
                   if os.path.exists(p.replace(".jsonl.gz", ".obs.gz")))
    obs_out, lab_out = [], []
    ep = 0
    for si, p in enumerate(paths):
        s = R.Session(p)
        c, h = s.c, s.h
        half = int(s.header["arena"].split("x")[0]) / 2
        ob = s.obs()
        prev = None
        for i, r in enumerate(s.rows):
            hu = [e for e in r[-1] if e[h["tank"]] == OL and e[h["level"]] == 45 and not ("pilot" in h and e[h["pilot"]])]
            if len(hu) != 1:
                prev = None
                continue
            e = hu[0]
            k = (r[c["life"]], e[h["pid"]])
            if prev is None or prev[0] != k or r[c["tick"]] - prev[1] != 2:
                ep += 1
            prev = (k, r[c["tick"]])
            lab_out.append([ep, 0, r[c["tick"]], r[c["x"]], r[c["y"]], e[h["x"]], e[h["y"]], e[h["vx"]], e[h["vy"]],
                            e[h["mouse_x"]], e[h["mouse_y"]], e[h["flags"]], float(ob[i, 28]), OL, half, W, H,
                            e[h["hp"]] / max(1, e[h["max_hp"]]), -1 - si])
            obs_out.append(ob[i])
    np.asarray(obs_out, "<f2").tofile(os.path.join(DATA, name + ".obs"))
    np.asarray(lab_out, "<f4").tofile(os.path.join(DATA, name + ".lab"))
    print(f"{name}: {len(paths)} sessions, {ep} fights, {len(lab_out)} rows")


class BeliefNet(nn.Module):
    def __init__(self, d_tok=64, d_self=64, d_h=128, k=3):
        super().__init__()
        self.k = k
        nt = len(TOK_COLS)
        self.tok = nn.Sequential(nn.Linear(nt, d_tok), nn.ReLU(), nn.Linear(d_tok, d_tok), nn.ReLU())
        self.self_enc = nn.Sequential(nn.Linear(N_SELF, d_self), nn.ReLU())
        self.gru = nn.GRUCell(d_self + 3 * d_tok, d_h)
        self.out = nn.Sequential(nn.Linear(d_h + d_self + 3 * d_tok, 128), nn.ReLU())
        self.pos = nn.Linear(128, k * 5)  # logits, mean xy, log std xy (absolute, 1000s)
        self.mouse = nn.Linear(128, 2)
        self.btn = nn.Linear(128, 3)
        self.vel = nn.Linear(128, 2)
        self.d_h = d_h

    def frame(self, s, t):
        mask = (t[..., :5].abs().sum(-1) > 0).unsqueeze(-1).float()
        ht = self.tok(t) * mask
        n = mask.sum(1).clamp(min=1)
        mx = (ht - (1 - mask) * 1e4).max(1).values * (mask.sum(1) > 0).float()
        x = torch.cat([self.self_enc(s), mx, ht.sum(1) / n, ht.sum(1) / 8], -1)
        return x

    def step(self, s, t, h):
        x = self.frame(s, t)
        h = self.gru(x, h)
        z = self.out(torch.cat([h, x], -1))
        p = self.pos(z).view(-1, self.k, 5)
        # means relative to the bot's own position (inputs carry it), so the net only learns the offset
        own = s[:, len(SELF_COLS):len(SELF_COLS) + 2].unsqueeze(1)
        return h, {"logit": p[..., 0], "mean": own + p[..., 1:3] * 3, "logstd": p[..., 3:5].clamp(-5, 2),
                   "mouse": s[:, len(SELF_COLS):len(SELF_COLS) + 2] + self.mouse(z) * 3, "btn": self.btn(z), "vel": self.vel(z)}

    @staticmethod
    def point(o):
        best = o["logit"].argmax(-1)
        return o["mean"][torch.arange(len(best)), best]

    arch = 1

    def tokens(self, t):
        return t  # v1 encodes tokens inside step()

    def recur(self, s, xt, h, prev, mem=None):
        return self.step(s, xt, h)


OWN = len(SELF_COLS)  # absolute own x, y (1000s) follow the kept self features
NEVER_IN = math.log1p(1e3) / 5


class BeliefNet2(nn.Module):
    """v2: the drones on screen are compared with each other (self-attention, so heading lines can be met)
    and every token also carries its heading line's offset from the bot (dx sin - dy cos). The memory gets
    its own previous estimate back and predicts the change (when the enemy shows up that is just its token
    minus the old guess; when it hides, the motion)."""
    arch = 2

    def __init__(self, d=64, d_self=64, d_h=128, k=3, layers=2, bases=None):
        super().__init__()
        self.k, self.d_h, self.d = k, d_h, d
        # where each mixture component's offset starts: 1 = own previous estimate, 0 = the bot itself
        self.bases = list(bases) if bases is not None else [1] * k
        self.tok = nn.Sequential(nn.Linear(len(TOK_COLS) + 1, d), nn.ReLU(), nn.Linear(d, d))
        self.attn = nn.TransformerEncoder(nn.TransformerEncoderLayer(d, 4, 2 * d, 0.0, batch_first=True), layers, enable_nested_tensor=False)
        self.self_enc = nn.Sequential(nn.Linear(N_SELF + 3, d_self), nn.ReLU())
        self.gru = nn.GRUCell(d_self + 3 * d, d_h)
        self.out = nn.Sequential(nn.Linear(d_h + d_self + 3 * d, 128), nn.ReLU())
        self.pos = nn.Linear(128, k * 5)
        self.mouse = nn.Linear(128, 2)
        self.btn = nn.Linear(128, 3)
        self.vel = nn.Linear(128, 2)

    def tokens(self, t):
        """[N, N_TOK, F] -> pooled [N, 3d] (max, mean, sum / 8 over the enemy tokens)."""
        mask = t[..., :5].abs().sum(-1) > 0
        line = t[..., 5] * t[..., 15] - t[..., 6] * t[..., 14]
        h = self.tok(torch.cat([t, line.unsqueeze(-1)], -1))
        any_ = mask.any(1)
        # a frame without enemy tokens still needs one key for attention; its output is masked out below
        keys = mask.clone()
        keys[~any_, 0] = True
        h = self.attn(h, src_key_padding_mask=~keys)
        m = mask.unsqueeze(-1).float()
        h = F.relu(h) * m
        mx = (h - (1 - m) * 1e4).max(1).values * any_.unsqueeze(-1).float()
        n = m.sum(1).clamp(min=1)
        return torch.cat([mx, h.sum(1) / n, h.sum(1) / 8], -1)

    def recur(self, s, xt, h, prev, mem=None):
        own = s[:, OWN:OWN + 2]
        known = (s[:, -1] < NEVER_IN - 1e-3).float().unsqueeze(-1)
        half = s[:, OWN + 2:OWN + 3]
        prev = torch.maximum(torch.minimum(prev, half), -half)  # a wild guess stays in the arena
        rel = (prev - own) * known
        hs = self.self_enc(torch.cat([s, rel / 3, known], -1))
        x = torch.cat([hs, xt], -1)
        h = self.gru(x, h)
        z = self.out(torch.cat([h, x], -1))
        p = self.pos(z).view(-1, self.k, 5)
        sel = torch.tensor(self.bases, dtype=s.dtype, device=s.device).view(1, -1, 1)
        base = own.unsqueeze(1) + rel.unsqueeze(1) * sel
        return h, {"logit": p[..., 0], "mean": base + p[..., 1:3] * 3, "logstd": p[..., 3:5].clamp(-5, 2),
                   "mouse": own + self.mouse(z) * 3, "btn": self.btn(z), "vel": self.vel(z)}

    point = staticmethod(BeliefNet.point)


class BeliefNet4(BeliefNet2):
    """v4: v3 plus the raw memory of the last sighting (memory()) as inputs, and components that start from
    the bot (0), the own previous estimate (1) or the last sighting (2). Trained after a first stage that
    only teaches its token encoder to read the enemy mouse off the drones (pretrain_mouse)."""
    arch = 4

    def __init__(self):
        super().__init__(k=4, bases=[0, 1, 1, 2])
        self.self_enc = nn.Sequential(nn.Linear(N_SELF + 3 + 6, 64), nn.ReLU())

    def recur(self, s, xt, h, prev, mem=None):
        own = s[:, OWN:OWN + 2]
        known = (s[:, -1] < NEVER_IN - 1e-3).float().unsqueeze(-1)
        half = s[:, OWN + 2:OWN + 3]
        prev = torch.maximum(torch.minimum(prev, half), -half)
        rel = (prev - own) * known
        hs = self.self_enc(torch.cat([s, rel / 3, known, mem], -1))
        x = torch.cat([hs, xt], -1)
        h = self.gru(x, h)
        z = self.out(torch.cat([h, x], -1))
        p = self.pos(z).view(-1, self.k, 5)
        b = torch.tensor(self.bases, device=s.device)
        last = mem[:, 0:2] * 3
        base = own.unsqueeze(1) + rel.unsqueeze(1) * (b == 1).view(1, -1, 1) + last.unsqueeze(1) * (b == 2).view(1, -1, 1)
        return h, {"logit": p[..., 0], "mean": base + p[..., 1:3] * 3, "logstd": p[..., 3:5].clamp(-5, 2),
                   "mouse": own + self.mouse(z) * 3, "btn": self.btn(z), "vel": self.vel(z)}


def pretrain_mouse(net, sets, updates, device, batch=1024, seed=2):
    """Stage 1: single frames, the token encoder (+ a throw-away head) learns where the enemy mouse is from
    the drones on screen while the enemy clicks. Only net.tok / net.attn are kept."""
    rng = np.random.default_rng(seed)
    pools = []
    for d in sets:
        lab = d["lab"]
        fl = lab[:, L["eflags"]].astype(int)
        nd = (d["tok"][:, :, 1].astype(np.float32) > 0.5).sum(1)
        idx = np.flatnonzero((nd >= 1) & ((fl & 129) > 0))
        if len(idx):
            pools.append((d, idx))
    w = np.array([len(i) for _, i in pools], float)
    w /= w.sum()
    head_s = nn.Sequential(nn.Linear(N_SELF, 64), nn.ReLU()).to(device)
    head = nn.Sequential(nn.Linear(64 + 3 * net.d, 128), nn.ReLU(), nn.Linear(128, 2)).to(device)
    params = list(net.tok.parameters()) + list(net.attn.parameters()) + list(head_s.parameters()) + list(head.parameters())
    opt = torch.optim.Adam(params, lr=1e-3)
    sch = torch.optim.lr_scheduler.CosineAnnealingLR(opt, updates)
    t0 = time.time()
    for u in range(updates):
        S, TK, Y = [], [], []
        for j, cnt in enumerate(rng.multinomial(batch, w)):
            if not cnt:
                continue
            d, idx = pools[j]
            r = idx[rng.integers(0, len(idx), cnt)]
            S.append(d["self"][r])
            TK.append(d["tok"][r])
            Y.append((d["lab"][r][:, [L["emx"], L["emy"]]] - d["lab"][r][:, [L["sx"], L["sy"]]]) / 1000)
        S = torch.from_numpy(np.concatenate(S).astype(np.float32)).to(device)
        TK = torch.from_numpy(np.concatenate(TK).astype(np.float32)).to(device)
        Y = torch.from_numpy(np.concatenate(Y).astype(np.float32)).to(device)
        pred = head(torch.cat([head_s(S), net.tokens(TK)], -1)) * 3
        loss = F.smooth_l1_loss(pred, Y, beta=0.05)
        opt.zero_grad()
        loss.backward()
        opt.step()
        sch.step()
        if u % 200 == 0 or u == updates - 1:
            e = (pred - Y).norm(dim=-1).detach().cpu().numpy() * 1000
            print(f"stage1 {u:5d} mouse median error (train batch) {np.median(e):.0f}  {time.time() - t0:.0f}s", flush=True)


class BeliefNet3(BeliefNet2):
    """v3: v2 with two kinds of components, offsets from the previous estimate (carry on after losing
    sight) and from the bot (lock onto what is on screen); v2 had only the first and lost a visible enemy."""
    arch = 3

    def __init__(self):
        super().__init__(k=4, bases=[0, 1, 0, 1])


def make_net(arch):
    return {4: BeliefNet4, 3: BeliefNet3, 2: BeliefNet2}.get(arch, BeliefNet)()


def targets(lab):
    t = lab if torch.is_tensor(lab) else torch.from_numpy(lab)
    pos = t[:, [L["ex"], L["ey"]]] / 1000
    mouse = t[:, [L["emx"], L["emy"]]] / 1000
    fl = t[:, L["eflags"]].long()
    btn = torch.where(fl & 128 > 0, 2, torch.where(fl & 1 > 0, 1, 0))
    vel = t[:, [L["evx"], L["evy"]]] / 20
    return pos, mouse, btn, vel


def losses(o, pos, mouse, btn, vel, drones, beta=1.0, pos_weight=None):
    d = (pos.unsqueeze(1) - o["mean"]) / o["logstd"].exp()
    comp = -0.5 * (d ** 2).sum(-1) - o["logstd"].sum(-1) + F.log_softmax(o["logit"], -1)
    nll = -torch.logsumexp(comp, -1)
    ctrl = drones & (btn > 0)
    lm = (F.smooth_l1_loss(o["mouse"], mouse, reduction="none", beta=beta).sum(-1) * ctrl).sum() / ctrl.sum().clamp(min=1)
    lb = (F.cross_entropy(o["btn"], btn, reduction="none") * drones).sum() / drones.sum().clamp(min=1)
    lv = F.smooth_l1_loss(o["vel"], vel)
    nll = nll.mean() if pos_weight is None else (nll * pos_weight).sum() / pos_weight.sum().clamp(min=1)
    return nll, lm, lb, lv


def early_position_terms(o, pos, estimate, s, tok, mem):
    """Optimize the emitted point, not only mixture likelihood, where v5 can supply a position.

    After a sighting, the 0–2 / 2–6 / 6+ second position weights are 2 / 1.5 / 1. Retain ordinary
    NLL elsewhere. The detached soft target teaches the mode selector which component is close to
    truth, without requiring all four means to agree when the position is ambiguous.
    """
    seen = s[:, -1] < NEVER_IN - 1e-3
    evidence = tok[:, :, 1:5].sum(dim=(1, 2)) > 0
    eligible = (s[:, 28] <= 0.5) & (seen | evidence)
    sec = mem[:, 4] * 10
    early = seen & (sec < 2)
    mid = seen & (sec < 6)
    weight = 1.0 + 0.5 * (eligible & mid).float() + 0.5 * (eligible & early).float()
    use_weight = weight * eligible.float()
    den = use_weight.sum().clamp(min=1)
    point = F.smooth_l1_loss(estimate, pos, reduction="none", beta=0.12).sum(-1)
    d = (o["mean"].detach() - pos.unsqueeze(1)).norm(dim=-1)
    tau = torch.where(early, 0.12, 0.25).unsqueeze(-1)
    q = F.softmax(-d / tau, dim=-1)
    rank = -(q * F.log_softmax(o["logit"], dim=-1)).sum(-1)
    return weight, (point * use_weight).sum() / den, (rank * use_weight).sum() / den


def sequence_pool(sets):
    seqs = []
    for d in sets:
        starts = np.flatnonzero(np.r_[True, d["seq"][1:] != d["seq"][:-1]])
        ends = np.r_[starts[1:], len(d["seq"])]
        seqs.extend((d, a, b) for a, b in zip(starts, ends) if a < b)
    return seqs


def batches(sets, B, T, rng, human=None, human_share=0.0, recent=(), recent_share=0.0,
            aux_human=None, aux_human_share=0.0):
    """Endless stateful streams, each playing whole sequences back to back in chunks of T steps.

    Shares apply at sequence starts: first human/engine, then auxiliary human or recent engine within that pool.
    """
    seqs = sequence_pool(sets)
    hseqs = sequence_pool([human]) if human is not None else []
    rseqs = sequence_pool(recent)
    aseqs = sequence_pool([aux_human]) if aux_human is not None else []
    if not (seqs or hseqs or rseqs or aseqs):
        raise ValueError("no training sequences")
    cur = [None] * B
    while True:
        S = np.zeros((T, B, N_SELF), np.float32)
        TK = np.zeros((T, B, N_TOK, len(TOK_COLS)), np.float32)
        LB = np.zeros((T, B, len(LAB)), np.float32)
        MM = np.zeros((T, B, 6), np.float32)
        reset = np.zeros((T, B), bool)
        for b in range(B):
            t = 0
            while t < T:
                if cur[b] is None or cur[b][1] >= cur[b][2]:
                    if (hseqs or aseqs) and (not (seqs or rseqs) or rng.random() < human_share):
                        pool = aseqs if aseqs and (not hseqs or rng.random() < aux_human_share) else hseqs
                    else:
                        pool = rseqs if rseqs and (not seqs or rng.random() < recent_share) else seqs
                    d, a, e = pool[rng.integers(len(pool))]
                    cur[b] = [d, a, e]
                    reset[t, b] = True
                d, i, e = cur[b]
                k = min(T - t, e - i)
                S[t:t + k, b] = d["self"][i:i + k]
                TK[t:t + k, b] = d["tok"][i:i + k]
                LB[t:t + k, b] = d["lab"][i:i + k]
                MM[t:t + k, b] = d["mem"][i:i + k]
                cur[b][1] += k
                t += k
        yield torch.from_numpy(S), torch.from_numpy(TK), torch.from_numpy(LB), torch.from_numpy(reset), torch.from_numpy(MM)


def train(name, use_human, updates, sets_names=TRAIN_SETS, B=48, T=48, seed=1, arch=1, device="cpu", lr=1e-3, pretrain=0, human_frac=1.0,
          human_share=0.0, init=None, human_set=None, recent_names=(), recent_share=0.0,
          aux_human_set=None, aux_human_share=0.0, early_position=False):
    torch.manual_seed(seed)
    rng = np.random.default_rng(seed)
    sets = [load_set(n) for n in sets_names if any(os.path.exists(set_path(n, x)) for x in (".lab", ".npz", ".cache"))]
    recent = [load_set(n) for n in recent_names]
    aux = load_set(aux_human_set) if aux_human_set else None
    if use_human:
        # human_set: all of that player set (e.g. sessions up to a date); otherwise the even sessions of "human"
        tr = load_set(human_set) if human_set else split_human(load_set("human"))[0]
        if human_frac < 1:  # data-size study: keep the first fights of the training sessions
            fights = np.unique(tr["seq"])
            keep = np.isin(tr["seq"], fights[: max(1, int(len(fights) * human_frac))])
            tr = {k: v[keep] for k, v in tr.items()}
            print(f"player training rows kept: {keep.sum()} of {len(keep)}", flush=True)
        # players are what matters: weight their fights up by repetition
        if not human_share:
            sets += [tr] * 3
    net = make_net(arch).to(device)
    if init:
        net.load_state_dict(torch.load(os.path.join(ROOT, "runs", "belief", init + ".pt"))["state"])
        print(f"initialised from {init}", flush=True)
    beta, w_mouse = {1: (1.0, 0.5), 4: (0.05, 2.0)}.get(arch, (0.05, 1.0))
    if pretrain:
        pretrain_mouse(net, sets + recent, pretrain, device)
    opt = torch.optim.Adam(net.parameters(), lr=lr)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, updates)
    h = torch.zeros(B, net.d_h, device=device)
    prev = torch.zeros(B, 2, device=device)
    gen = batches(sets, B, T, rng, tr if use_human and human_share else None, human_share,
                  recent, recent_share, aux, aux_human_share)
    if early_position or recent or aux is not None:
        print(f"objective={'early-point' if early_position else 'v5'} batch={B} updates={updates} lr={lr:g} "
              f"device={device} seed={seed}; recent/engine={recent_share:g} human={human_share:g} "
              f"Shanghai/human={aux_human_share:g}", flush=True)
    t0 = time.time()
    log = []
    for u in range(updates):
        S, TK, LB, reset, MM = (x.to(device, non_blocking=True) for x in next(gen))
        h = h.detach()
        tot = [0.0] * (6 if early_position else 4)
        loss = 0
        XT = net.tokens(TK.view(T * B, N_TOK, -1))
        XT = XT.view(T, B, *XT.shape[1:])
        for t in range(T):
            keep = (~reset[t]).float().unsqueeze(-1)
            h = h * keep
            prev = prev * keep + S[t][:, OWN:OWN + 2] * (1 - keep)
            h, o = net.recur(S[t], XT[t], h, prev, MM[t])
            estimate = BeliefNet.point(o)
            prev = estimate.detach()
            pos, mouse, btn, vel = targets(LB[t])
            drones = TK[t][:, :, 1].sum(-1) > 0
            weight, point, rank = early_position_terms(o, pos, estimate, S[t], TK[t], MM[t]) if early_position else (None, None, None)
            ls = losses(o, pos, mouse, btn, vel, drones, beta, weight)
            l = ls[0] + w_mouse * ls[1] + 0.3 * ls[2] + 0.2 * ls[3]
            if early_position:
                l = l + 0.75 * point + 0.25 * rank
                ls += (point, rank)
            loss = loss + l / T
            for j, term in enumerate(ls):
                tot[j] += term.detach() / T
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        opt.step()
        sched.step()
        if u % 50 == 0 or u == updates - 1:
            tot = [float(x) for x in tot]
            log.append([u] + tot)
            extra = f" point {tot[4]:.3f} rank {tot[5]:.3f}" if early_position else ""
            print(f"{u:5d} nll {tot[0]:.3f} mouse {tot[1]:.3f} btn {tot[2]:.3f} vel {tot[3]:.3f}{extra}  {time.time() - t0:.0f}s", flush=True)
    torch.save({"state": {k: v.cpu() for k, v in net.state_dict().items()}, "arch": arch, "human": use_human, "batch": B, "lr": lr,
                "pretrain": pretrain, "human_frac": human_frac, "sets": sets_names, "human_share": human_share, "init": init, "updates": updates, "log": log,
                 "human_set": human_set,
                 "recent_sets": list(recent_names), "recent_share": recent_share, "aux_human_set": aux_human_set,
                 "aux_human_share": aux_human_share, "early_position": early_position, "seed": seed,
                "cols": {"self": SELF_COLS, "tok": TOK_COLS, "n_tok": N_TOK}}, os.path.join(ROOT, "runs", "belief", name + ".pt"))


def split_human(d):
    """Sessions with an even index train, odd ones test (opp = -1 - session index)."""
    sess = (-1 - d["lab"][:, L["opp"]]).astype(int)
    out = []
    for parity in (0, 1):
        k = sess % 2 == parity
        out.append({key: v[k] for key, v in d.items()})
    return out


@torch.no_grad()
def run(net, d):
    """Sequential pass over every sequence; returns the point estimate and the button guess per row."""
    n = len(d["seq"])
    est = np.zeros((n, 2), np.float32)
    mouse = np.zeros((n, 2), np.float32)
    btn = np.zeros(n, np.int64)
    starts = np.flatnonzero(np.r_[True, d["seq"][1:] != d["seq"][:-1]])
    ends = np.r_[starts[1:], n]
    # batch sequences of similar length together
    order = np.argsort(ends - starts)
    for g in range(0, len(order), 256):
        idx = order[g:g + 256]
        a, e = starts[idx], ends[idx]
        Lmax = int((e - a).max())
        h = torch.zeros(len(idx), net.d_h)
        prev = torch.zeros(len(idx), 2)
        for t in range(Lmax):
            live = np.flatnonzero(a + t < e)
            rows = a[live] + t
            s = torch.from_numpy(d["self"][rows].astype(np.float32))
            if t == 0:
                prev[live] = s[:, OWN:OWN + 2]
            hh, o = net.recur(s, net.tokens(torch.from_numpy(d["tok"][rows].astype(np.float32))), h[live], prev[live], torch.from_numpy(d["mem"][rows]))
            h[live] = hh
            prev[live] = BeliefNet.point(o)
            est[rows] = BeliefNet.point(o).numpy() * 1000
            mouse[rows] = o["mouse"].numpy() * 1000
            btn[rows] = o["btn"].argmax(-1).numpy()
    return est, mouse, btn


def particle_filter(d, rows_ok):
    import enemy_inference_study as S
    rng = np.random.default_rng(1)
    out = np.full((len(d["seq"]), 2), np.nan, np.float32)
    lab = d["lab"]
    trk = None
    for i in range(len(lab)):
        if i == 0 or d["seq"][i] != d["seq"][i - 1]:
            trk = None
        r = lab[i]
        if r[L["evis"]] > 0.5:
            trk = S.Tracker(r[L["ex"]], r[L["ey"]], r[L["evx"]], r[L["evy"]], rng, kappa=1.5, n=300)
            continue
        if trk is None or not rows_ok[i]:
            continue
        tok = d["tok"][i].astype(np.float32)
        dr = tok[tok[:, 1] > 0.5]
        p = np.stack([r[L["sx"]] + dr[:, 5] * 1000, r[L["sy"]] + dr[:, 6] * 1000], 1)
        dd = dr[:, 14:16] / np.maximum(np.linalg.norm(dr[:, 14:16], axis=1, keepdims=True), 1e-6)
        t = S.triangulate(p, dd)
        m = t[0] if t is not None and t[2] < 40 else None
        out[i] = trk.step(r[L["sx"]], r[L["sy"]], r[L["half"]], list(zip(p[:8], dd[:8])), m)
    return out


def evaluate(name, with_pf):
    ck = torch.load(os.path.join(ROOT, "runs", "belief", name + ".pt"))
    net = make_net(ck.get("arch", 1))
    net.load_state_dict(ck["state"])
    net.eval()
    tests = [(n, load_set(n)) for n in TEST_SETS if any(os.path.exists(os.path.join(DATA, n + x)) for x in (".lab", ".npz"))]
    hu = load_set("human")
    tests.append(("players (test sessions)", split_human(hu)[1]))
    if not ck["human"]:
        tests.append(("players (all sessions)", hu))
    report = {}
    for lab_name, d in tests:
        est, mouse, btn = run(net, d)
        lab = d["lab"]
        truth = lab[:, [L["ex"], L["ey"]]]
        own = lab[:, [L["sx"], L["sy"]]]
        off = (lab[:, L["evis"]] < 0.5) & (d["since"] < 1e3)
        has_b = d["belief"][:, 0] > 0.5
        old = own + d["belief"][:, 1:3] * 1000
        e_new = np.hypot(*(est - truth).T)
        e_old = np.hypot(*(old - truth).T)
        k = off & has_b
        ol = lab[:, L["etank"]] == OL
        pf = particle_filter(d, k & ol) if with_pf else None
        e_pf = np.hypot(*(pf - truth).T) if with_pf else None
        sec = d["since"] * 2 / 25
        print(f"\n{lab_name}: {len(lab)} rows, enemy off screen with a current belief {k.sum()}  (median error)")
        print("  time off screen      n | current | learned" + (" | particle filter (OL)" if with_pf else ""))
        rep = []
        for lo, hi in ((0, 1), (1, 2), (2, 4), (4, 8), (8, 1e9)):
            kk = k & (sec >= lo) & (sec < hi)
            if not kk.any():
                continue
            row = [lo, int(kk.sum()), float(np.median(e_old[kk])), float(np.median(e_new[kk]))]
            line = f"  {lo:>3}-{('%g' % hi) if hi < 1e8 else '+':<3}s      {kk.sum():6d} | {row[2]:7.0f} | {row[3]:7.0f}"
            if with_pf:
                kp = kk & ol & ~np.isnan(e_pf)
                row.append(float(np.median(e_pf[kp])) if kp.any() else None)
                line += f" | {row[4]:7.0f}" if kp.any() else " |       -"
            print(line)
            rep.append(row)
        tot = f"  all {k.sum():6d}: current {np.median(e_old[k]):.0f} (p75 {np.percentile(e_old[k], 75):.0f}), learned {np.median(e_new[k]):.0f} (p75 {np.percentile(e_new[k], 75):.0f})"
        if with_pf:
            kp = k & ol & ~np.isnan(e_pf)
            tot += f"; OL rows: current {np.median(e_old[kp]):.0f}, learned {np.median(e_new[kp]):.0f}, filter {np.median(e_pf[kp]):.0f}"
        print(tot)
        vis = lab[:, L["evis"]] > 0.5
        steps = " ".join(f"{s_}:{np.median(e_new[d['since'] == s_]):.0f}/{np.median(e_old[(d['since'] == s_) & has_b]):.0f}" for s_ in (1, 2, 5, 12, 25))
        print(f"  enemy on screen: learned median {np.median(e_new[vis]):.0f}; decisions since lost learned/current {steps}")
        dr = d["tok"][:, :, 1].astype(np.float32).sum(-1) > 0
        fl = lab[:, L["eflags"]].astype(int)
        ctrl = off & dr & ((fl & 129) > 0)
        me = np.hypot(*(mouse - lab[:, [L["emx"], L["emy"]]]).T)
        bt = np.where(fl & 128, 2, np.where(fl & 1, 1, 0))
        print(f"  enemy mouse (off screen, drones visible, clicking; n={ctrl.sum()}): median error {np.median(me[ctrl]):.0f}, <100 {np.mean(me[ctrl] < 100):.1%};"
              f" button right {np.mean(btn[off & dr] == bt[off & dr]):.1%}")
        report[lab_name] = {"bins": rep, "all_current": float(np.median(e_old[k])), "all_learned": float(np.median(e_new[k])),
                            "mouse_median": float(np.median(me[ctrl])) if ctrl.any() else None}
    with open(os.path.join(ROOT, "runs", "belief", name + ".eval.json"), "w") as f:
        json.dump(report, f, indent=1)


def _prep(n):
    return n, len(load_set(n)["seq"])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["human", "train", "eval", "prep"])
    ap.add_argument("name", nargs="?")
    ap.add_argument("--human", action="store_true", help="also train on the even player sessions")
    ap.add_argument("--updates", type=int, default=3000)
    ap.add_argument("--pf", action="store_true", help="also run the particle filter (slow)")
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--arch", type=int, default=1, choices=[1, 2, 3, 4])
    ap.add_argument("--pretrain", type=int, default=0, help="stage-1 updates (mouse from drones, single frames) before training")
    ap.add_argument("--human-frac", type=float, default=1.0)
    ap.add_argument("--human-share", type=float, default=0.0, help="share of new sequences drawn from the player fights")
    ap.add_argument("--init", help="start from runs/belief/INIT.pt (fine-tuning)")
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--batch", type=int, default=48, help="parallel sequence streams per update")
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--sets", default=",".join(TRAIN_SETS), help="engine sets to train on (comma list, may be empty)")
    ap.add_argument("--sessions", help="human: a file listing the recordings (.jsonl.gz) to use instead of all of runs/records")
    ap.add_argument("--human-set", help="train: all of this player set (see human NAME) instead of the even sessions of human")
    ap.add_argument("--recent-sets", default="", help="train: new engine sets (comma separated)")
    ap.add_argument("--recent-share", type=float, default=0.0, help="share of engine sequences drawn from --recent-sets")
    ap.add_argument("--aux-human-set", help="second player set, split by full session upstream")
    ap.add_argument("--aux-human-share", type=float, default=0.0, help="fraction of human sequences drawn from --aux-human-set")
    ap.add_argument("--early-position", action="store_true", help="weight early off-screen positions and train the emitted point/mode")
    args = ap.parse_args()
    if not all(0 <= r <= 1 for r in (args.human_share, args.recent_share, args.aux_human_share)):
        ap.error("sequence shares must be in [0, 1]")
    if bool(args.recent_sets) != bool(args.recent_share):
        ap.error("--recent-sets requires a positive --recent-share and vice versa")
    if bool(args.aux_human_set) != bool(args.aux_human_share) or (args.aux_human_set and not (args.human_set and args.human_share)):
        ap.error("--aux-human-set requires positive --aux-human-share, --human-set and --human-share")
    if args.early_position and args.arch != 4:
        ap.error("--early-position currently requires --arch 4")
    torch.set_num_threads(args.threads)
    if args.cmd == "human":
        sessions = [l.strip() for l in open(args.sessions) if l.strip()] if args.sessions else None
        build_human(os.path.join(ROOT, "runs", "records"), args.name or "human", sessions)
    elif args.cmd == "train":
        names = all_sets() if args.sets == "all" else [n for n in args.sets.split(",") if n]
        train(args.name, args.human or bool(args.human_set), args.updates, names, B=args.batch, arch=args.arch, device=args.device, lr=args.lr,
              pretrain=args.pretrain, human_frac=args.human_frac, human_share=args.human_share, init=args.init, human_set=args.human_set,
              recent_names=tuple(n for n in args.recent_sets.split(",") if n), recent_share=args.recent_share,
              aux_human_set=args.aux_human_set, aux_human_share=args.aux_human_share, early_position=args.early_position)
    elif args.cmd == "prep":
        from multiprocessing import Pool
        names = all_sets() + ["heldout", "human"]
        with Pool(args.threads) as pool:
            for n, rows in pool.imap_unordered(_prep, names):
                print(n, rows, flush=True)
    else:
        evaluate(args.name, args.pf)


if __name__ == "__main__":
    main()
