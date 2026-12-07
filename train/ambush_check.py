"""CPU checks for the drone-lane course (ppo.py --fleet-ambush-drill, env/src/scripted.ts Lane), in a temporary directory:

  python train/ambush_check.py --worker-js STAGE/env/out/worker.js --init FLEET_CKPT [--legacy-worker env/out/worker.js]
      [--legacy-train DIR] [--keep DIR]

1. ambushtest.js next to the worker (real engine: shared openings, separation, off-screen feints, the script's own-screen
   knowledge, mouse and buttons);
2. lanes off: handshake and every reply byte for byte as --legacy-worker's (fleet and Overlord-only, even with
   DUEL_AMBUSH=1 in the caller's environment); on: the same roster plus the 4 appended entries;
3. the PFSP sampler never draws a lane entry and is otherwise unchanged; refusals of unsafe starts;
4. a tiny course run from the fleet --init: lanes only for Overlord learners against scripts, about the requested share,
   never the held-out pair, self-play and other classes kept; resume only with the same value; a standard run has none;
5. with --legacy-train (the train/ directory before this change): a standard fleet run with the same seed gives the
   same episodes and weights as the old trainer with --legacy-worker;
6. paired evaluation of the held-out pair on a reserved seed: reproducible, matched pairs.
Exits 1 on the first failure.
"""
import argparse
import collections
import csv
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from envpool import AMBUSH_EVAL_SEEDS, AMBUSH_HELDOUT, AMBUSH_TRAIN, EnvPool  # noqa: E402
import ppo  # noqa: E402

PY = sys.executable
ENV = dict(os.environ, OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1", PYTHONDONTWRITEBYTECODE="1")
LANES = AMBUSH_TRAIN + AMBUSH_HELDOUT


def ok(cond, what):
    print(("ok   " if cond else "FAIL ") + what, flush=True)
    if not cond:
        sys.exit(1)


def run(cmd, expect_fail=False, cwd=HERE):
    r = subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True, text=True)
    if (r.returncode != 0) != expect_fail:
        print(r.stdout[-3000:], r.stderr[-3000:])
        ok(False, f"{'expected failure' if expect_fail else 'command'}: {' '.join(cmd)}")
    return (r.stdout + r.stderr).strip()


def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


def trace(worker, fleet, ambush=False, steps=300):
    """Digest of the handshake and of every reply over random actions, cycling through every opponent."""
    pool = EnvPool(1, 4, 7, "node", worker, fleet=fleet, ambush=ambush)
    spec = json.dumps(pool.spec)
    h = hashlib.sha256()
    n = len(pool.roster)
    rng = np.random.default_rng(3)
    heads = pool.spec["heads"]
    C = len(pool.catalog)

    def add(res):
        for k in ("obs", "rew", "done", "ext", "ext_idx", "ext_obs", "trunc_idx", "trunc_obs"):
            h.update(np.ascontiguousarray(res[k]).tobytes())
        h.update(json.dumps(res["infos"]).encode())

    opp = np.arange(4) % n
    cls = (lambda: rng.integers(0, C, 4)) if fleet else (lambda: None)
    add(pool.reset(opp, 1.0, 200, cls(), cls()))
    for k in range(steps):
        a = np.stack([rng.integers(0, hd, 4) for hd in heads], 1).astype(np.int32)
        b = np.stack([rng.integers(0, hd, 4) for hd in heads], 1).astype(np.int32)
        add(pool.step(a, b, (np.arange(4) + 4 * k + 1) % n, 1.0, 200, cls(), cls()))
    roster = pool.roster
    pool.close()
    return spec, h.hexdigest(), roster


def worker_checks(worker, legacy_worker):
    out = subprocess.run(["node", os.path.join(os.path.dirname(worker), "ambushtest.js")], capture_output=True, text=True)
    print("\n".join(line for line in (out.stdout + out.stderr).splitlines() if line.startswith(("ok", "FAIL", "ambushtest"))))
    ok(out.returncode == 0, "ambushtest.js (real engine)")
    os.environ["DUEL_AMBUSH"] = "1"  # a stray setting in the caller's environment must not reach a standard pool
    for fleet in (True, False):
        old = trace(legacy_worker, fleet)
        new = trace(worker, fleet)
        ok(old[0] == new[0] and old[1] == new[1],
           f"{'fleet' if fleet else 'Overlord-only'}, lanes off: handshake and 300 steps x 4 envs identical to {legacy_worker} ({new[1][:12]})")
    del os.environ["DUEL_AMBUSH"]
    spec, _, roster = trace(worker, True, ambush=True, steps=20)
    legacy = json.loads(old[0])["roster"]
    ok(roster[:len(legacy)] == legacy and tuple(r["name"] for r in roster[len(legacy):]) == LANES,
       f"lanes on: the {len(legacy)} roster entries unchanged, {len(roster) - len(legacy)} appended")
    try:
        EnvPool(1, 1, 1, "node", legacy_worker, fleet=True, ambush=True)
        ok(False, "a worker without lanes is refused for lane runs")
    except SystemExit:
        ok(True, "a worker without lanes is refused for lane runs")
    return roster, legacy


def sampler_checks(roster, legacy):
    lanes = [i for i, r in enumerate(roster) if r["name"] in LANES]
    s, s0 = ppo.OpponentSampler(roster, np.random.default_rng(5), 0.6), ppo.OpponentSampler(legacy, np.random.default_rng(5), 0.6)
    for i in range(len(legacy)):
        for k in range(i % 4):
            s.record(i, 1)
            s0.record(i, 1)
    for i in lanes:
        s.record(i, -1)  # never beaten: the most wanted opponents, if they could be drawn
    for selfplay in (False, True):
        s.selfplay = s0.selfplay = selfplay
        p, p0 = s.probs(), s0.probs()
        ok(np.all(p[lanes] == 0) and np.allclose(p[:len(legacy)], p0, rtol=1e-12, atol=0),
           f"PFSP{' with self-play' if selfplay else ''}: lane entries 0, every other probability as without them")
        ok(not np.isin(s.sample(200000), lanes).any(), "200000 PFSP draws: no lane entry")


def course_checks(worker, legacy_worker, init, tmp, roster, legacy):
    runs = os.path.join(tmp, "runs")
    common = ["--runs-dir", runs, "--fleet", "--workers", "2", "--envs", "4", "--rollout", "32", "--minibatch", "128", "--epochs", "1",
              "--device", "cpu", "--threads", "1", "--max-ticks", "40", "--selfplay-after", "0", "--selfplay-frac", "0.6", "--league",
              "--fleet-ol-share", "0.5", "--fleet-ovo-drill", "0.5", "--snapshot-every", "2000", "--opp-refresh", "2"]
    course = ["--worker-js", worker, "--fleet-ambush-drill", "0.5"]
    run([PY, "ppo.py", "--run", "x", "--runs-dir", runs, "--fleet-ambush-drill", "0.5", "--worker-js", worker, "--max-updates", "1"], expect_fail=True)
    ok(not os.path.exists(os.path.join(runs, "x")), "--fleet-ambush-drill without --fleet refused (creates nothing)")
    run([PY, "ppo.py", "--run", "x", "--init-from", init, *common, *course, "--seed", str(AMBUSH_EVAL_SEEDS[0]), "--max-updates", "1"], expect_fail=True)
    ok(not os.path.exists(os.path.join(runs, "x")), f"training on reserved evaluation seed {AMBUSH_EVAL_SEEDS[0]} refused (creates nothing)")
    ov = os.path.join(ROOT, "runs", "ov1", "ckpt", "snap_00690.0M.pt")
    if os.path.exists(ov):
        run([PY, "ppo.py", "--run", "x", "--init-from", ov, *common, *course, "--max-updates", "1"], expect_fail=True)
        ok(not os.path.exists(os.path.join(runs, "x")), "course from an Overlord-only checkpoint refused (creates nothing)")
    run([PY, "ppo.py", "--run", "y", "--init-from", init, *common, "--worker-js", legacy_worker, "--fleet-ambush-drill", "0.5", "--max-updates", "1"],
        expect_fail=True)
    ok(not os.path.exists(os.path.join(runs, "y", "ckpt", "latest.pt")), "course with a worker without lanes refused")

    # The course: a new run from the fleet checkpoint.
    out = run([PY, "ppo.py", "--run", "a", "--init-from", init, *common, *course, "--max-updates", "24"])
    ok("fleet run initialised from" in out and "widened" not in out, f"new course run --init-from {os.path.basename(init)} (fleet weights as is)")
    rd = os.path.join(runs, "a")
    cfg = json.load(open(os.path.join(rd, "config.json")))
    ok(cfg["args"]["fleet_ambush_drill"] == 0.5 and [r["name"] for r in cfg["roster"]] == [r["name"] for r in roster],
       "config.json: --fleet-ambush-drill 0.5 and the roster with lanes")
    eps = list(csv.DictReader(open(os.path.join(rd, "episodes.csv"))))
    lane = [e for e in eps if e["opponent"] in LANES]
    ol_script = [e for e in eps if e["learner"] == "Overlord" and not e["opp_class"]]
    ok(lane and all(e["learner"] == "Overlord" and not e["opp_class"] and not e["opp_policy"] for e in lane),
       f"{len(lane)} lane episodes, all with an Overlord learner against the script")
    ok(not any(e["opponent"] in AMBUSH_HELDOUT for e in eps), "held-out pair never trained on")
    share = len(lane) / len(ol_script)
    sd = math.sqrt(0.25 / len(ol_script))
    ok(abs(share - 0.5) < 4 * sd, f"lane share of Overlord scripted episodes {share:.3f} (n {len(ol_script)}, target 0.5 +- {4 * sd:.3f})")
    kinds = collections.Counter(e["opponent"] for e in lane)
    ok(set(kinds) == set(AMBUSH_TRAIN) and min(kinds.values()) >= 0.3 * len(lane), f"push / feint both played: {dict(kinds)}")
    drill = sum(e["opponent"] in ("drone-hi:Overlord", "retreat-drone:Overlord", "corner-drone:Overlord") for e in ol_script)
    self_ol = sum(e["learner"] == "Overlord" and e["opponent"] == "self:Overlord" for e in eps)
    learners = collections.Counter(e["learner"] for e in eps)
    ok(self_ol > 0 and drill > 0 and len(learners) >= 20,
       f"self-play kept ({self_ol} Overlord, {sum(e['opponent'] == 'self:Overlord' for e in eps)} all), OL drill {drill}, {len(learners)} learner classes")
    recs = [json.loads(line) for line in open(os.path.join(rd, "log.jsonl"))]
    ok(not any("fleet_mismatch" in r for r in recs) and "ambush" in recs[-1]["win"], "worker played what was requested; log has the lane win rate")
    latest = os.path.join(rd, "ckpt", "latest.pt")
    before = sha(latest)
    run([PY, "ppo.py", "--run", "a", *common, "--worker-js", worker, "--resume", "--max-updates", "34"], expect_fail=True)
    ok(sha(latest) == before, "course run cannot resume without its --fleet-ambush-drill (checkpoint untouched)")
    out = run([PY, "ppo.py", "--run", "a", *common, *course, "--resume", "--max-updates", "34"])
    eps2 = list(csv.DictReader(open(os.path.join(rd, "episodes.csv"))))
    ok("resumed from" in out and torch.load(latest, weights_only=False)["updates"] == 34
       and any(e["opponent"] in LANES for e in eps2[len(eps):]), f"resumed with the same value: lanes continue ({len(eps)} -> {len(eps2)} episodes)")

    # A standard run with the staged worker: no lanes, and the course cannot be switched on later.
    out = run([PY, "ppo.py", "--run", "s", "--init-from", init, *common, "--worker-js", worker, "--max-updates", "6"])
    rs = os.path.join(runs, "s")
    cfg = json.load(open(os.path.join(rs, "config.json")))
    eps = list(csv.DictReader(open(os.path.join(rs, "episodes.csv"))))
    ok(cfg["roster"] == legacy and not any(e["opponent"] in LANES for e in eps), f"standard run: legacy roster, no lane episodes in {len(eps)}")
    latest = os.path.join(rs, "ckpt", "latest.pt")
    before = sha(latest)
    run([PY, "ppo.py", "--run", "s", *common, *course, "--resume", "--max-updates", "8"], expect_fail=True)
    ok(sha(latest) == before, "standard run cannot be resumed into the course (checkpoint untouched)")
    return rd


def legacy_train_checks(legacy_train, worker, legacy_worker, init, tmp):
    """The pre-change trainer with the old worker and this one with the staged worker: same episodes and weights.
    One worker: with several, episodes are booked (and next opponents drawn) in the order replies arrive."""
    common = ["--run", "eq", "--fleet", "--init-from", init, "--workers", "1", "--envs", "8", "--rollout", "32", "--minibatch", "128",
              "--epochs", "1", "--device", "cpu", "--threads", "1", "--max-ticks", "40", "--selfplay-after", "0", "--selfplay-frac", "0.6",
              "--league", "--fleet-ol-share", "0.5", "--fleet-ovo-drill", "0.5", "--snapshot-every", "2000", "--opp-refresh", "2",
              "--max-updates", "8"]
    for name, cwd, w in (("old", legacy_train, legacy_worker), ("new", HERE, worker)):
        run([PY, "ppo.py", "--runs-dir", os.path.join(tmp, "eq-" + name), *common, "--worker-js", w], cwd=cwd)
    e_old, e_new = (open(os.path.join(tmp, "eq-" + n, "eq", "episodes.csv")).read() for n in ("old", "new"))
    m_old, m_new = (torch.load(os.path.join(tmp, "eq-" + n, "eq", "ckpt", "latest.pt"), weights_only=False)["model"] for n in ("old", "new"))
    same = m_old.keys() == m_new.keys() and all(torch.equal(m_old[k], m_new[k]) for k in m_old)
    ok(e_old == e_new, f"standard fleet run, same seed: old trainer + old worker played the same {e_new.count(chr(10)) - 1} episodes as the new ones")
    ok(same, "... and ended with bit-identical weights")


def eval_checks(worker, init, tmp):
    common = ["evaluate.py", "--fleet", "--ambush", "--worker-js", worker, "--ckpt", init, "--classes", "Overlord", "--episodes", "4", "--workers", "2",
              "--max-ticks", "400", "--aggression", "0.8", "--seed", str(AMBUSH_EVAL_SEEDS[0])]
    run([PY, *common, "--opps", ",".join(AMBUSH_HELDOUT), "--paired"], expect_fail=True)
    ok(True, "--paired without --deterministic refused")
    outs = []
    for i in range(2):
        path = os.path.join(tmp, f"paired{i}.json")
        run([PY, *common, "--opps", ",".join(AMBUSH_HELDOUT), "--paired", "--deterministic", "--out", path])
        outs.append(json.load(open(path)))
    a, b = outs
    ok(a["rows"] == b["rows"] and a["pairs"] == b["pairs"] and a["pairs"][0]["n"] == 4 and [r["n"] for r in a["rows"]] == [4, 4],
       f"paired held-out evaluation on reserved seed {AMBUSH_EVAL_SEEDS[0]} reproducible: {a['pairs'][0]}")
    run([PY, "evaluate.py", "--fleet", "--worker-js", worker, "--ckpt", init, "--classes", "Overlord", "--opps", AMBUSH_TRAIN[0],
         "--episodes", "1", "--workers", "1", "--envs", "1"], expect_fail=True)
    ok(True, "without --ambush the lane entries do not exist")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--worker-js", required=True, help="staged worker built from this tree (ambushtest.js next to it)")
    p.add_argument("--legacy-worker", default=os.path.join(ROOT, "env", "out", "worker.js"))
    p.add_argument("--init", required=True, help="fleet checkpoint to start the tiny course run from")
    p.add_argument("--legacy-train", default="", help="train/ directory before the change: also compare a standard run end to end")
    p.add_argument("--keep", default="", help="directory to keep the runs in (default: a deleted temporary one)")
    args = p.parse_args()
    worker, legacy_worker, init = (os.path.abspath(x) for x in (args.worker_js, args.legacy_worker, args.init))
    ok(sha(worker) != sha(legacy_worker), f"staged {worker} is not {legacy_worker}")
    roster, legacy = worker_checks(worker, legacy_worker)
    sampler_checks(roster, legacy)
    with tempfile.TemporaryDirectory(dir="/tmp/opencode" if os.path.isdir("/tmp/opencode") else None) as tmp:
        tmp = args.keep or tmp
        course_checks(worker, legacy_worker, init, tmp, roster, legacy)
        if args.legacy_train:
            legacy_train_checks(os.path.abspath(args.legacy_train), worker, legacy_worker, init, tmp)
        eval_checks(worker, init, tmp)
    print("ambush_check OK")


if __name__ == "__main__":
    main()
