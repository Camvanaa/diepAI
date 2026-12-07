"""Exports a PoolNet checkpoint for the in-server bot (bot/src/policy.ts).

  python tools/export_policy.py CKPT OUT.dpol [--test OUT.test.bin]

.dpol layout: b"DPOL", uint32 header length, JSON header (space padded to 4 bytes), float32 tensors.
--test also writes observations from the real env plus the PyTorch outputs, for bot/out/paritytest.js.
"""
import argparse
import json
import os
import struct
import sys

import numpy as np
import torch

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "train"))
from model import PoolNet  # noqa: E402


def pack(header, arrays):
    blob = json.dumps(header).encode()
    blob += b" " * (-len(blob) % 4)
    out = bytearray(b"DPOL" + struct.pack("<I", len(blob)) + blob)
    for a in arrays:
        out += np.ascontiguousarray(a, dtype="<f4").tobytes()
    return bytes(out)


def collect_obs(n, seed, fleet=False):
    from envpool import EnvPool
    pool = EnvPool(1, 8, seed, "node", os.path.join(ROOT, "env", "out", "worker.js"), fleet=fleet)
    rng = np.random.default_rng(seed)
    heads = pool.spec["heads"]
    roster = pool.roster
    obs = []
    ol = np.zeros(8, np.int32)
    classes = (ol, ol) if fleet else ()
    res = pool.reset(rng.integers(0, len(roster), 8), 1.0, 0, *classes)
    step = 0
    while len(obs) < n:
        a0 = np.stack([rng.integers(0, h, 8) for h in heads], 1).astype(np.int32)
        a1 = np.stack([rng.integers(0, h, 8) for h in heads], 1).astype(np.int32)
        res = pool.step(a0, a1, rng.integers(0, len(roster), 8).astype(np.int32), 1.0, 0, *classes)
        step += 1
        if step % 7 == 0:
            obs.extend(res["obs"][rng.integers(0, 8, 2)])
            obs.extend(res["ext_obs"][:1])
    pool.close()
    return np.stack(obs[:n]).astype(np.float32), pool.spec


def fleet_layout(ck, spec):
    # The optional game slot drives an Overlord. Pin the exact trained feature and button layouts,
    # and the meaning of class zero, before discarding the full training roster from the header.
    f = ck["spec"].get("fleet") or {}
    meta = ck.get("fleet") or {}
    catalog = f.get("catalog", [])
    if not (
        f.get("version") == meta.get("version") == 1 and f.get("x_classes") == 32
        and ck["spec"].get("x_dim") == meta.get("x_dim") == f.get("x_dim") == 64
        and meta.get("heads") == spec["heads"] == [9, 4, 3, 113] and ck["spec"].get("frameskip") == 2
        and [spec[k] for k in ("s_dim", "t_max", "f_dim", "n_types", "obs_dim")] == [96, 64, 24, 8, 1696]
        and len(catalog) == 31 and [c.get("name") for c in catalog] == meta.get("catalog")
        and catalog[0].get("name") == "Overlord" and catalog[0].get("id") == 12
        and catalog[0].get("build") == "0/2/3/7/7/7/0/7"
    ):
        raise ValueError("unsupported fleet observation/action layout or Overlord build")
    return {"x_dim": 64, "fleet": {"version": 1, "ol_index": 0, "ol_build": catalog[0]["build"]}}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("ckpt")
    p.add_argument("out")
    p.add_argument("--test", default=None)
    p.add_argument("--test-n", type=int, default=256)
    slots = p.add_mutually_exclusive_group()
    slots.add_argument("--classic-only", action="store_true", help="refuse a fleet checkpoint for a classic-only deployment slot")
    slots.add_argument("--fleet-room", action="store_true", help="require a fleet checkpoint and export its full ordered training catalog")
    args = p.parse_args()

    ck = torch.load(args.ckpt, map_location="cpu", weights_only=False)
    spec = {k: ck["spec"][k] for k in ("s_dim", "t_max", "f_dim", "n_types", "heads", "obs_dim")}
    fleet = bool(ck["spec"].get("x_dim") or "fleet" in ck or "fleet" in ck["spec"])
    if args.fleet_room and not fleet:
        p.error("Spec 1v1 needs a fleet policy")
    if fleet:
        if args.classic_only:
            p.error("the default slot takes a classic OL policy; install a fleet snapshot as an optional model")
        try:
            spec.update(fleet_layout(ck, spec))
        except ValueError as e:
            p.error(str(e))
        if args.fleet_room:
            spec["fleet"]["catalog"] = ck["spec"]["fleet"]["catalog"]
    net = PoolNet(ck["spec"])
    net.load_state_dict(ck["model"])
    net.eval()

    tensors, arrays, offset = {}, [], 0
    for name, t in net.state_dict().items():
        a = t.detach().float().numpy()
        tensors[name] = {"offset": offset, "shape": list(a.shape)}
        arrays.append(a.reshape(-1))
        offset += a.size
    header = {"version": 1, "arch": "poolnet", "spec": spec, "samples": int(ck.get("samples", 0)),
              "source": os.path.basename(args.ckpt), "tensors": tensors}
    with open(args.out, "wb") as f:
        f.write(pack(header, arrays))
    print(f"wrote {args.out}: {offset} floats, {ck.get('samples', 0) / 1e6:.1f}M samples")

    if args.test:
        obs, _ = collect_obs(args.test_n, 7, fleet=fleet)
        with torch.no_grad():
            x = torch.from_numpy(obs)
            h = net.trunk_features(x)
            lm, lb, la = net.move(h), net.btn(h), net.anchor(h)
            anchor = la.argmax(-1)
            lo = net._logits(h, anchor)
            v = net.value(h).squeeze(-1)
        outs = [lm, lb, la, lo, v[:, None]]
        th = {"n": len(obs), "obs_dim": obs.shape[1], "widths": [o.shape[1] for o in outs]}
        with open(args.test, "wb") as f:
            f.write(pack(th, [obs] + [o.numpy() for o in outs]))
        s, t, f = spec["s_dim"], spec["t_max"], spec["f_dim"]
        tokens = obs[:, s:s + t * f].reshape(len(obs), t, f)
        print(f"wrote {args.test}: {len(obs)} observations, mean tokens {(tokens[..., :spec['n_types']].sum(-1) > 0.5).sum(1).mean():.1f}")


if __name__ == "__main__":
    main()
