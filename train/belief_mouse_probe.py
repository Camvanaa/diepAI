"""Can a network read the enemy mouse off its drones in one frame? Same inputs as BeliefNet, no memory.
Compares token encoders: A = per-token MLP + pooling (BeliefNet today), B = A + self-attention between
tokens (drones can be compared pairwise, where heading lines meet), C = B + each token's line offset
(dx sin - dy cos, the perpendicular distance of its heading line from the bot: still raw geometry).

    .venv/bin/python train/belief_mouse_probe.py [UPDATES]
"""
import os
import sys
import time

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import belief as B  # noqa: E402

torch.set_num_threads(2)
torch.manual_seed(0)


def rows(d):
    lab = d["lab"]
    fl = lab[:, B.L["eflags"]].astype(int)
    nd = (d["tok"][:, :, 1].astype(np.float32) > 0.5).sum(1)
    k = (lab[:, B.L["evis"]] < 0.5) & (nd >= 2) & ((fl & 129) > 0)
    tgt = (lab[:, [B.L["emx"], B.L["emy"]]] - lab[:, [B.L["sx"], B.L["sy"]]]) / 1000
    return d["self"][k].astype(np.float32), d["tok"][k].astype(np.float32), tgt[k].astype(np.float32)


class Net(nn.Module):
    def __init__(self, attn, line):
        super().__init__()
        self.line = line
        nt = len(B.TOK_COLS) + (1 if line else 0)
        self.tok = nn.Sequential(nn.Linear(nt, 64), nn.ReLU(), nn.Linear(64, 64))
        self.attn = nn.TransformerEncoder(nn.TransformerEncoderLayer(64, 4, 128, 0.0, batch_first=True), 2) if attn else None
        self.self_enc = nn.Sequential(nn.Linear(B.N_SELF, 64), nn.ReLU())
        self.head = nn.Sequential(nn.Linear(64 * 3, 128), nn.ReLU(), nn.Linear(128, 2))

    def forward(self, s, t):
        mask = t[..., :5].abs().sum(-1) > 0
        if self.line:
            c = t[..., 5] * t[..., 15] - t[..., 6] * t[..., 14]
            t = torch.cat([t, c.unsqueeze(-1)], -1)
        h = self.tok(t)
        if self.attn is not None:
            h = self.attn(h, src_key_padding_mask=~mask)
        h = F.relu(h) * mask.unsqueeze(-1)
        mx = (h - (~mask).unsqueeze(-1) * 1e4).max(1).values
        mean = h.sum(1) / mask.sum(1, keepdim=True).clamp(min=1)
        return self.head(torch.cat([self.self_enc(s), mx, mean], -1)) * 3


def main():
    updates = int(sys.argv[1]) if len(sys.argv) > 1 else 1500
    tr = [rows(B.load_set(n)) for n in B.TRAIN_SETS]
    hu_tr, hu_te = B.split_human(B.load_set("human"))
    tr.append(rows(hu_tr))
    S, T, Y = (np.concatenate([x[i] for x in tr]) for i in range(3))
    te = [torch.from_numpy(x) for x in rows(hu_te)]
    print(f"train {len(S)} frames, test (player sessions) {len(te[0])}", flush=True)
    rng = np.random.default_rng(0)
    for name, attn, line in (("A pooling", False, False), ("B +attention", True, False), ("C +attention +line offset", True, True)):
        net = Net(attn, line)
        opt = torch.optim.Adam(net.parameters(), 1e-3)
        sch = torch.optim.lr_scheduler.CosineAnnealingLR(opt, updates)
        t0 = time.time()
        for u in range(updates):
            i = rng.integers(0, len(S), 512)
            loss = F.smooth_l1_loss(net(torch.from_numpy(S[i]), torch.from_numpy(T[i])), torch.from_numpy(Y[i]), beta=0.05)
            opt.zero_grad()
            loss.backward()
            opt.step()
            sch.step()
        with torch.no_grad():
            p = torch.cat([net(te[0][a:a + 4096], te[1][a:a + 4096]) for a in range(0, len(te[0]), 4096)])
        e = (p - te[2]).norm(dim=-1).numpy() * 1000
        print(f"{name:28s} player test: median {np.median(e):.0f}, p75 {np.percentile(e, 75):.0f}, <100 {np.mean(e < 100):.1%}, <300 {np.mean(e < 300):.1%}  ({time.time() - t0:.0f}s)", flush=True)


if __name__ == "__main__":
    main()
