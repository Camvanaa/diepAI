"""Tiny CPU checks for fleet training (ppo.py --fleet), all in a temporary directory:

  python train/fleet_check.py [--init runs/ov1/ckpt/snap_00690.0M.pt] [--keep DIR]

1. env/out/fleettest.js (catalog, builds, every class on both sides, controls, Overlord equivalence);
2. unit checks: class sampling shares, widen_state_dict (the widened Overlord gives the same outputs),
   fleet statistics save/load, checkpoint metadata checks;
3. a short fleet run from --init: coverage of every learner class, both sides spawned as requested,
   self-play with history snapshots (warm start kept), resume, refusal of unsafe starts;
4. per-class evaluation of the restored checkpoint on a held-out seed, twice: identical results.
Exits 1 on the first failure.
"""
import argparse
import collections
import csv
import json
import os
import subprocess
import sys
import tempfile

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from envpool import EnvPool  # noqa: E402
from model import BOTH_INIT_RATIO, PoolNet, widen_state_dict  # noqa: E402
import ppo  # noqa: E402

PY = sys.executable
WORKER = os.path.join(ROOT, "env", "out", "worker.js")
ENV = dict(os.environ, OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1", PYTHONDONTWRITEBYTECODE="1")


def ok(cond, what):
    print(("ok   " if cond else "FAIL ") + what, flush=True)
    if not cond:
        sys.exit(1)


def run(cmd, expect_fail=False):
    r = subprocess.run(cmd, cwd=HERE, env=ENV, capture_output=True, text=True)
    if (r.returncode != 0) != expect_fail:
        print(r.stdout[-3000:], r.stderr[-3000:])
        ok(False, f"{'expected failure' if expect_fail else 'command'}: {' '.join(cmd)}")
    return (r.stdout + r.stderr).strip()


def unit_checks(init):
    pool = EnvPool(1, 4, 9, "node", WORKER, fleet=True)
    spec, names = pool.spec, [c["name"] for c in pool.catalog]
    ok(len(names) == 31 and names[0] == "Overlord" and spec["heads"][1] == 4 and spec["obs_dim"] == 1632 + spec["x_dim"],
       f"fleet handshake: {len(names)} classes, heads {spec['heads']}, obs_dim {spec['obs_dim']}")

    s = ppo.ClassSampler(names, np.random.default_rng(0), 0.25, "Predator=3")
    x = np.bincount(s.sample(200000), minlength=31) / 200000
    ok(abs(x[0] - 0.25) < 0.005 and abs(x[names.index("Predator")] - 0.75 * 3 / 32) < 0.003 and abs(x[1] - 0.75 / 32) < 0.002,
       f"class shares: Overlord {x[0]:.3f}, Predator {x[names.index('Predator')]:.3f}, others ~{x[1]:.3f}")
    for bad in ("Nope=1", "Overlord=2"):
        try:
            ppo.ClassSampler(names, np.random.default_rng(0), 0.25, bad)
            ok(False, f"rejects --fleet-weights {bad}")
        except SystemExit:
            ok(True, f"rejects --fleet-weights {bad}")

    # Widened Overlord weights: identical outputs for the Overlord on the same observations.
    ck = torch.load(init, map_location="cpu", weights_only=False)
    old = PoolNet(ck["spec"])
    old.load_state_dict(ck["model"])
    new = PoolNet(spec)
    new.load_state_dict(widen_state_dict(ck["model"], ck.get("spec"), new))
    sid = [i for i, r in enumerate(pool.roster) if r["ctrl"] == "external"][0]
    res = pool.reset(np.full(4, sid), 1.0, 0, np.zeros(4), np.arange(4))
    obs = [res["obs"].copy()]
    rng = np.random.default_rng(1)
    for _ in range(40):
        a = np.stack([rng.integers(0, h, 4) for h in [9, 3, 3, 113]], 1)
        res = pool.step(a, a, np.full(4, sid), 1.0, 0, np.zeros(4), np.arange(4))
        obs.append(res["obs"].copy())
    pool.close()
    o = torch.from_numpy(np.concatenate(obs))
    with torch.no_grad():
        ho, hn = old.trunk_features(o[:, :1632]), new.trunk_features(o)
        lb_o, lb_n = old.btn(ho), new.btn(hn)
        same = max(float((f(ho) - g(hn)).abs().max()) for f, g in ((old.move, new.move), (old.anchor, new.anchor), (old.value, new.value)))
        same = max(same, float((lb_o - lb_n[:, :3]).abs().max()), float((ho - hn).abs().max()))
        both = float((lb_n[:, 3] - (lb_o[:, 2] + np.log(BOTH_INIT_RATIO))).abs().max())
    ok(same < 1e-4 and both < 1e-4, f"widened Overlord = original on {len(o)} observations (max diff {same:.1e}, both-button {both:.1e})")

    st = ppo.FleetStats(names)
    st.record(3, 5, 1)
    st.record(3, -1, -1)
    st.samples[3] = 7
    st2 = ppo.FleetStats(names[:1] + names[1:][::-1])
    st2.load(json.loads(json.dumps(st.state())))
    j = st2.names.index(names[3])
    ok(st2.games[j].tolist() == st.games[3].tolist() and st2.samples[j] == 7 and st2.vs[j, st2.names.index(names[5]), 0] == 1,
       "fleet statistics save/load (mapped by class name)")
    meta = ppo.fleet_meta(spec)
    for ck_bad, why in (({"model": {}}, "Overlord-only"), ({"fleet": {**meta, "catalog": names[::-1]}}, "other catalog"),
                        ({"fleet": {**meta, "x_dim": 1}}, "other layout")):
        try:
            ppo.check_fleet(ck_bad, meta, why)
            ok(False, f"rejects {why} checkpoint")
        except SystemExit:
            ok(True, f"rejects {why} checkpoint")
    return names


def training_checks(init, tmp, names):
    runs = os.path.join(tmp, "runs")
    common = ["--runs-dir", runs, "--fleet", "--workers", "2", "--envs", "4", "--rollout", "32", "--minibatch", "128", "--epochs", "2",
              "--device", "cpu", "--threads", "1", "--max-ticks", "40", "--selfplay-after", "0", "--selfplay-frac", "0.6", "--league",
              "--league-latest", "0.3", "--league-recent", "2", "--snapshot-every", "1000", "--opp-refresh", "1", "--fleet-log-every", "5"]
    out = run([PY, "ppo.py", "--run", "f", "--init-from", init, *common, "--max-updates", "14"])
    ok("widened from Overlord-only" in out, "new fleet run from an Overlord-only checkpoint (widened)")
    rd = os.path.join(runs, "f")
    snaps = sorted(os.listdir(os.path.join(rd, "ckpt")))
    ok(snaps[0] == "latest.pt" and snaps[1] == "snap_00000.000M.pt" and len(snaps) >= 5, f"snapshots: {snaps}")
    first = torch.load(os.path.join(rd, "ckpt", "snap_00000.000M.pt"), map_location="cpu", weights_only=False)
    ok(first["samples"] == 0 and first["fleet"]["init_from"]["widened"], "first snapshot = the warm start, with fleet metadata")
    lat = torch.load(os.path.join(rd, "ckpt", "latest.pt"), map_location="cpu", weights_only=False)
    ok(lat["updates"] == 14 and lat["samples"] == 14 * 256 and lat["fleet"]["catalog"] == names, "latest.pt counters and catalog")

    eps = list(csv.DictReader(open(os.path.join(rd, "episodes.csv"))))
    learners = collections.Counter(e["learner"] for e in eps)
    selfplay = [e for e in eps if e["opponent"] == "self:Overlord"]
    ok(set(learners) == set(names), f"every learner class played ({len(eps)} episodes, Overlord {learners['Overlord']})")
    ok(0.4 < len(selfplay) / len(eps) < 0.8 and len({e["opp_class"] for e in selfplay}) >= 20 and all(e["opp_class"] in names for e in selfplay)
       and not any(e["opp_class"] for e in eps if e["opponent"] != "self:Overlord"),
       f"self-play {len(selfplay) / len(eps):.2f} of episodes, {len({e['opp_class'] for e in selfplay})} opponent classes; scripted ones have none")
    recs = [json.loads(line) for line in open(os.path.join(rd, "log.jsonl"))]
    ok(not any("fleet_mismatch" in r for r in recs), "worker spawned exactly the requested classes and opponents")
    pol = collections.Counter(e["opp_policy"] for e in selfplay)
    hist = [p for p in pol if p != "latest"]
    ok("latest" in pol and "f/snap_00000.000M.pt" in pol and len(hist) >= 2, f"self-play opponents current + history: {dict(pol)}")
    # --league-recent 2: only the warm start and the 2 newest snapshots at the time are candidates.
    for r in recs:
        p = r.get("opp_policy", "latest")
        if p in ("latest", "f/snap_00000.000M.pt"):
            continue
        k = float(p.split("_")[1][:-4]) * 1e6
        newest = (r["samples"] - 256) // 1000 * 1000
        ok(newest - 1000 <= k <= newest, f"update {r['update']}: history pick {p} within the newest 2 snapshots")
    ok(sum("fleet" in r for r in recs) == 3 and len(recs[0]["fleet"]) == 31, "per-class summaries in log.jsonl")
    st = json.load(open(os.path.join(rd, "status.json")))
    ok(len(st["fleet"]) == 31 and sum(sum(v["script"]) + sum(v["self"]) for v in st["fleet"].values()) > 0, "per-class table in status.json")
    games = np.array(lat["fleet"]["stats"]["games"]).sum()
    ok(games == len(eps), f"checkpoint statistics count every episode ({games})")

    run([PY, "ppo.py", "--run", "f", "--init-from", init, *common, "--max-updates", "2"], expect_fail=True)
    ok(True, "refuses to start over an existing fleet run without --resume")
    run([PY, "ppo.py", "--run", "g", *common, "--resume", "--max-updates", "2"], expect_fail=True)
    ok(not os.path.exists(os.path.join(runs, "g")), "refuses a new fleet run without --init-from (creates nothing)")
    run([PY, "ppo.py", "--run", "f", "--runs-dir", runs, "--resume", "--workers", "1", "--envs", "2", "--device", "cpu", "--max-updates", "1"],
        expect_fail=True)
    ok(True, "Overlord-only trainer refuses to resume a fleet checkpoint")
    out = run([PY, "ppo.py", "--run", "f", "--init-from", init, *common, "--resume", "--max-updates", "18"])
    lat2 = torch.load(os.path.join(rd, "ckpt", "latest.pt"), map_location="cpu", weights_only=False)
    eps2 = list(csv.DictReader(open(os.path.join(rd, "episodes.csv"))))
    ok("resumed from" in out and lat2["updates"] == 18 and lat2["samples"] == 18 * 256
       and np.array(lat2["fleet"]["stats"]["games"]).sum() == len(eps2) > len(eps) and lat2["fleet"]["init_from"] == lat["fleet"]["init_from"],
       f"resume continues counters, statistics and metadata ({len(eps)} -> {len(eps2)} episodes)")
    out = run([PY, "ppo.py", "--run", "h", "--init-from", os.path.join(rd, "ckpt", "snap_00000.000M.pt"), *common, "--max-updates", "1"])
    ok("widened" not in out, "a fleet checkpoint can be the --init-from of another fleet run")
    return rd


def eval_checks(rd, names):
    ck = os.path.join(rd, "ckpt", "latest.pt")
    outs = []
    for i in range(2):
        path = os.path.join(rd, f"eval{i}.json")
        run([PY, "evaluate.py", "--fleet", "--ckpt", ck, "--opp-ckpt", os.path.join(rd, "ckpt", "snap_00000.000M.pt"), "--classes", "all",
             "--opps", "gunner-hi:Penta Shot,self:Overlord", "--opp-classes", "mirror", "--episodes", "1", "--workers", "2", "--envs", "8",
             "--deterministic", "--opp-deterministic", "--aggression", "0.8", "--corner", "0", "--max-ticks", "300", "--seed", "20261129",
             "--out", path])
        outs.append(json.load(open(path)))
    a, b = outs
    ok(a["rows"] == b["rows"] and list(a["classes"]) == names and len(a["rows"]) == 62,
       "per-class evaluation on a held-out seed is reproducible and covers every class")
    ok(all(r["opp_class"] == r["class"] for r in a["rows"] if r["opp"] == "self:Overlord"), "self-play evaluation mirrors the learner's class")
    run([PY, "evaluate.py", "--fleet", "--ckpt", os.path.join(ROOT, "runs", "ov1", "ckpt", "snap_00690.0M.pt"), "--classes", "Overlord",
         "--opps", "idle:Tank", "--episodes", "1", "--workers", "1", "--envs", "1"], expect_fail=True)
    ok(True, "evaluation refuses an Overlord-only checkpoint without --widen")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--init", default=os.path.join(ROOT, "runs", "ov1", "ckpt", "snap_00690.0M.pt"))
    p.add_argument("--keep", default="", help="run directory to keep (default: a deleted temporary one)")
    args = p.parse_args()
    out = subprocess.run(["node", os.path.join(ROOT, "env", "out", "fleettest.js")], capture_output=True, text=True)
    print("\n".join((out.stdout + out.stderr).strip().splitlines()[-3:]))  # console goes to stderr (engine.ts)
    ok(out.returncode == 0, "env/out/fleettest.js")
    names = unit_checks(args.init)
    with tempfile.TemporaryDirectory(dir="/tmp/opencode" if os.path.isdir("/tmp/opencode") else None) as tmp:
        rd = training_checks(args.init, args.keep or tmp, names)
        eval_checks(rd, names)
    print("fleet_check OK")


if __name__ == "__main__":
    main()
