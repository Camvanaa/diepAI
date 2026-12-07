"""Plays fixed numbers of episodes of a checkpoint against roster opponents and prints a result matrix.

  python evaluate.py --ckpt runs/ov1/ckpt/latest.pt --episodes 20                 all scripted opponents
  python evaluate.py --ckpt A.pt --opps self --opp-ckpt B.pt --episodes 200       A (side 0) vs B (side 1)

With --opp-ckpt equal to --ckpt the result must be symmetric (wins ~= losses); that checks the env.

Fleet checkpoints (train/ppo.py --fleet) are evaluated per learner tank class:
  python evaluate.py --fleet --ckpt runs/fleet1/ckpt/latest.pt --classes all --opps 'gunner-hi:Penta Shot' \
      --episodes 8 --deterministic --aggression 0.8 --seed 777 --out per-class.json
  python evaluate.py --fleet --ckpt A.pt --opps self:Overlord --opp-ckpt B.pt --opp-classes Overlord ...
--opp-classes sets the self-play opponent's tank (mirror = the learner's class). An Overlord-only
checkpoint is only accepted with --widen (model.widen_state_dict, what --init-from starts from).

Drone-lane Overlords (--ambush adds them to the roster; ambush-*-x are never trained on), paired:
  python evaluate.py --fleet --ambush --paired --deterministic --ckpt A.pt --classes Overlord \
      --opps ambush-push-x:Overlord,ambush-feint-x:Overlord --episodes 64 --seed 291129 --out lanes.json
--paired plays every job in its own pool, one env per worker, every episode seeded from the worker
seed and its number: the k-th episodes of all jobs start alike (a push and a feint share the opening),
and "pairs" counts how matched episodes ended (win / not) for every two jobs of the same classes.
"""
import hashlib
import argparse
import collections
import json
import os
import sys
import time

import numpy as np
import torch

from envpool import EnvPool
from model import PoolNet, widen_state_dict

HERE = os.path.dirname(os.path.abspath(__file__))


def load_net(path, spec, dev):
    ck = torch.load(path, map_location=dev, weights_only=False)
    net = PoolNet(spec).to(dev)
    net.load_state_dict(ck["model"])
    net.eval()
    return net, ck.get("samples", 0)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--ckpt", required=True)
    p.add_argument("--opp-ckpt", default=None, help="policy for the self-play slot (default: --ckpt)")
    p.add_argument("--opps", default="scripted", help="'scripted', 'all', 'self', or comma-separated roster names/indices")
    p.add_argument("--episodes", type=int, default=20, help="episodes per opponent")
    p.add_argument("--workers", type=int, default=2)
    p.add_argument("--envs", type=int, default=8)
    p.add_argument("--deterministic", action="store_true", help="argmax actions for side 0")
    p.add_argument("--opp-deterministic", action="store_true", help="argmax actions for the self-play opponent")
    p.add_argument("--max-ticks", type=int, default=3000)
    p.add_argument("--seed", type=int, default=12345)
    p.add_argument("--device", default="cpu")
    p.add_argument("--threads", type=int, default=1)
    p.add_argument("--node", default="node")
    p.add_argument("--worker-js", default=os.path.join(HERE, "..", "env", "out", "worker.js"))
    p.add_argument("--out", default=None, help="write the results as JSON here")
    p.add_argument("--aggression", type=float, default=None,
                   help="aggression index of both sides in every duel (default: random per episode, as in training)")
    p.add_argument("--corner", type=float, default=None,
                   help="share of duels that start with side 0 pinned against a wall, opponent up to 2600 away (default 0.2)")
    p.add_argument("--fleet", action="store_true", help="fleet checkpoint: results per learner tank class (see the module doc)")
    p.add_argument("--classes", default="all", help="fleet: learner classes, 'all' or comma-separated catalog names / indices")
    p.add_argument("--opp-classes", default="mirror", help="fleet: self-play opponent classes, 'mirror', 'all' or names / indices")
    p.add_argument("--widen", action="store_true", help="fleet: accept Overlord-only checkpoints, widened as by ppo.py --init-from")
    p.add_argument("--ambush", action="store_true", help="add the drone-lane Overlords to the roster (a worker built with them)")
    p.add_argument("--belief", default="", help="learned enemy position (.dbel) for the Overlord on --belief-sides (ppo.py --belief)")
    p.add_argument("--belief-sides", default="0", help="0 = --ckpt's seat, 1 = the opponent's seat, 01 = both")
    p.add_argument("--paired", action="store_true", help="fleet: matched episodes across jobs (see the module doc); needs --deterministic")
    args = p.parse_args()
    if args.paired and not (args.fleet and args.deterministic):
        raise SystemExit("--paired needs --fleet and --deterministic (and --opp-deterministic against self-play)")
    if args.fleet:
        return main_fleet(args)

    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    dev = torch.device(args.device)
    if args.aggression is not None:
        os.environ["DUEL_AGGRESSION"] = str(args.aggression)  # read by env/src/worker.ts
    if args.corner is not None:
        os.environ["DUEL_CORNER"] = str(args.corner)
    pool = EnvPool(args.workers, args.envs, args.seed, args.node, args.worker_js, ambush=args.ambush)
    roster = pool.roster
    spec = pool.spec
    names = [r["name"] for r in roster]
    self_ids = [i for i, r in enumerate(roster) if r["ctrl"] == "external"]

    if args.opps == "scripted":
        opps = [i for i in range(len(roster)) if i not in self_ids]
    elif args.opps == "all":
        opps = list(range(len(roster)))
    elif args.opps == "self":
        opps = self_ids
    else:
        opps = [int(x) if x.isdigit() else names.index(x) for x in args.opps.split(",")]

    net, samples = load_net(args.ckpt, spec, dev)
    opp_net, opp_samples = load_net(args.opp_ckpt or args.ckpt, spec, dev)

    # Episode queue: interleave opponents so every opponent finishes at about the same time.
    queue = collections.deque(o for _ in range(args.episodes) for o in opps)
    total = len(queue)
    N = pool.N
    filler = opps[0]
    counted = np.zeros(N, bool)

    def take():
        if queue:
            return queue.popleft(), True
        return filler, False

    cur = np.zeros(N, np.int32)
    for i in range(N):
        cur[i], counted[i] = take()
    nxt = np.zeros(N, np.int32)
    nxt_counted = np.zeros(N, bool)
    for i in range(N):
        nxt[i], nxt_counted[i] = take()

    res = pool.reset(cur, 0.0, args.max_ticks)
    results = collections.defaultdict(list)
    done_eps = 0
    t0 = time.perf_counter()
    last_print = t0
    with torch.no_grad():
        while done_eps < total:
            obs = torch.from_numpy(res["obs"]).to(dev)
            a0, _, _ = net.act(obs, deterministic=args.deterministic)
            a0 = a0.cpu().numpy().astype(np.int32)
            a1 = np.zeros((N, 4), np.int32)
            if len(res["ext_idx"]):
                ae, _, _ = opp_net.act(torch.from_numpy(res["ext_obs"]).to(dev), deterministic=args.opp_deterministic)
                a1[res["ext_idx"]] = ae.cpu().numpy()
            res = pool.step(a0, a1, nxt, 0.0, args.max_ticks)
            for info in res["infos"]:
                env = info["env"]
                if counted[env]:
                    results[info["opp"]].append(info)
                    done_eps += 1
                cur[env], counted[env] = nxt[env], nxt_counted[env]
                nxt[env], nxt_counted[env] = take()
            now = time.perf_counter()
            if now - last_print > 30:
                last_print = now
                print(f"  {done_eps}/{total} episodes, {now - t0:.0f}s", file=sys.stderr, flush=True)
    pool.close()

    rows = []
    for opp in opps:
        eps = results[opp]
        n = len(eps)
        w = sum(e["outcome"] > 0 for e in eps)
        l = sum(e["outcome"] < 0 for e in eps)
        win_ticks = [e["ticks"] for e in eps if e["outcome"] > 0]
        rows.append({
            "opp": names[opp], "group": roster[opp]["group"], "n": n, "win": w / n, "loss": l / n, "draw": (n - w - l) / n,
            "ticks": float(np.mean([e["ticks"] for e in eps])), "dealt": float(np.mean([e["dealt"] for e in eps])),
            "taken": float(np.mean([e["taken"] for e in eps])), "hp_left": float(np.mean([e["hp0"] for e in eps])),
            "win_ticks": float(np.mean(win_ticks)) if win_ticks else None,
        })
    rows.sort(key=lambda r: (r["win"], -r["loss"]))
    print(f"ckpt {args.ckpt} ({samples / 1e6:.1f}M) {'argmax' if args.deterministic else 'sampled'}"
          f" | self-play opponent {args.opp_ckpt or args.ckpt} ({opp_samples / 1e6:.1f}M)")
    print(f"{'opponent':28s} {'n':>4} {'win':>6} {'loss':>6} {'draw':>6} {'sec':>6} {'win sec':>7} {'hp left':>7}")
    for r in rows:
        win_sec = f"{r['win_ticks'] / 25:7.1f}" if r["win_ticks"] is not None else f"{'-':>7}"
        print(f"{r['opp']:28s} {r['n']:4d} {r['win']:6.2f} {r['loss']:6.2f} {r['draw']:6.2f} {r['ticks'] / 25:6.1f} {win_sec} {r['hp_left']:7.2f}")
    groups = collections.defaultdict(list)
    for r in rows:
        groups[r["group"]].append(r)
    print("groups: " + ", ".join(f"{g} {np.mean([r['win'] for r in rs]):.2f}/{np.mean([r['loss'] for r in rs]):.2f}" for g, rs in sorted(groups.items()))
          + "  (win/loss)")
    allw = np.mean([r["win"] for r in rows])
    alll = np.mean([r["loss"] for r in rows])
    print(f"overall win {allw:.3f} loss {alll:.3f} draw {1 - allw - alll:.3f}, {total} episodes in {time.perf_counter() - t0:.0f}s")
    if args.out:
        # The settings too, as in the fleet results: without them two result files cannot be compared.
        opp_path = args.opp_ckpt or args.ckpt
        out = {"ckpt": args.ckpt, "ckpt_sha256": sha256(args.ckpt), "samples": samples, "opp_ckpt": opp_path,
               "opp_ckpt_sha256": sha256(opp_path), "opp_samples": opp_samples, "deterministic": args.deterministic,
               "opp_deterministic": args.opp_deterministic, "seed": args.seed, "aggression": args.aggression, "corner": args.corner,
               "episodes": args.episodes, "max_ticks": args.max_ticks, "workers": args.workers, "envs": args.envs,
               "worker_sha256": sha256(args.worker_js), "rows": rows}
        tmp = args.out + ".tmp"
        with open(tmp, "w") as f:
            json.dump(out, f, indent=1)
        os.replace(tmp, args.out)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_fleet_net(path, spec, dev, widen):
    ck = torch.load(path, map_location=dev, weights_only=False)
    net = PoolNet(spec).to(dev)
    names = [c["name"] for c in spec["fleet"]["catalog"]]
    meta = ck.get("fleet")
    if meta:
        if list(meta["catalog"]) != names or meta["x_dim"] != spec["x_dim"] or list(meta["heads"]) != list(spec["heads"]):
            raise SystemExit(f"{path}: fleet catalog / layout differs from the worker's")
        net.load_state_dict(ck["model"])
    elif widen:
        net.load_state_dict(widen_state_dict(ck["model"], ck.get("spec"), net))
    else:
        raise SystemExit(f"{path} is an Overlord-only checkpoint: pass --widen to play it as a fleet policy")
    net.eval()
    return net, ck.get("samples", 0), bool(meta)


def main_fleet(args):
    """Per-class evaluation: every (learner class, opponent, opponent class) job plays --episodes duels."""
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    dev = torch.device(args.device)
    if args.aggression is not None:
        os.environ["DUEL_AGGRESSION"] = str(args.aggression)
    if args.corner is not None:
        os.environ["DUEL_CORNER"] = str(args.corner)
    pool = EnvPool(args.workers, 1 if args.paired else args.envs, args.seed, args.node, args.worker_js, fleet=True, ambush=args.ambush,
                   episode_seeds=args.paired, belief=args.belief, belief_sides=args.belief_sides)
    roster = pool.roster
    spec = pool.spec
    names = [r["name"] for r in roster]
    classes = [c["name"] for c in pool.catalog]
    self_ids = [i for i, r in enumerate(roster) if r["ctrl"] == "external"]

    def pick(text, universe):
        if text == "all":
            return list(range(len(universe)))
        return [int(x) if x.isdigit() else universe.index(x) for x in text.split(",")]

    if args.opps == "scripted":
        opps = [i for i in range(len(roster)) if i not in self_ids]
    elif args.opps == "all":
        opps = list(range(len(roster)))
    elif args.opps == "self":
        opps = self_ids
    else:
        opps = pick(args.opps, names)
    learners = pick(args.classes, classes)
    jobs = []
    for c0 in learners:
        for o in opps:
            if roster[o]["ctrl"] != "external":
                jobs.append((o, c0, -1))
            else:
                for c1 in ([c0] if args.opp_classes == "mirror" else pick(args.opp_classes, classes)):
                    jobs.append((o, c0, c1))

    net, samples, _ = load_fleet_net(args.ckpt, spec, dev, args.widen)
    opp_path = args.opp_ckpt or args.ckpt
    opp_net, opp_samples, _ = load_fleet_net(opp_path, spec, dev, args.widen)
    t0 = time.perf_counter()
    if args.paired:
        results, mismatch = play_paired(args, pool, jobs, net, opp_net, dev)
        total = sum(len(v) for v in results.values())
    else:
        results, mismatch, total = play_queue(args, pool, jobs, net, opp_net, dev)
    if mismatch:
        raise SystemExit(f"{mismatch} episodes were not played as requested (worker / protocol mismatch)")

    rows = []
    for job in jobs:
        o, c0, c1 = job
        eps = results[job]
        n = len(eps)
        w = sum(e["outcome"] > 0 for e in eps)
        l = sum(e["outcome"] < 0 for e in eps)
        rows.append({"class": classes[c0], "opp": names[o], "opp_class": classes[c1] if c1 >= 0 else None, "group": roster[o]["group"],
                     "n": n, "win": w / n, "loss": l / n, "draw": (n - w - l) / n,
                     "ticks": float(np.mean([e["ticks"] for e in eps])), "dealt": float(np.mean([e["dealt"] for e in eps])),
                     "taken": float(np.mean([e["taken"] for e in eps])), "hp_left": float(np.mean([e["hp0"] for e in eps]))})
    pairs = []
    if args.paired:
        for i, a in enumerate(jobs):
            for b in jobs[i + 1:]:
                if a[1:] != b[1:]:
                    continue
                ra = {tuple(e["pair"]): e["outcome"] > 0 for e in results[a]}
                rb = {tuple(e["pair"]): e["outcome"] > 0 for e in results[b]}
                keys = sorted(set(ra) & set(rb))
                t = collections.Counter((ra[k], rb[k]) for k in keys)
                pairs.append({"a": names[a[0]], "b": names[b[0]], "class": classes[a[1]], "opp_class": classes[a[2]] if a[2] >= 0 else None,
                              "n": len(keys), "both_won": t[True, True], "a_only": t[True, False], "b_only": t[False, True],
                              "neither": t[False, False]})
    per_class = {}
    for c0 in learners:
        rs = [r for r in rows if r["class"] == classes[c0]]
        per_class[classes[c0]] = {"n": sum(r["n"] for r in rs), "win": float(np.mean([r["win"] for r in rs])),
                                  "loss": float(np.mean([r["loss"] for r in rs])), "draw": float(np.mean([r["draw"] for r in rs]))}
    print(f"ckpt {args.ckpt} ({samples / 1e6:.1f}M) {'argmax' if args.deterministic else 'sampled'} | self-play opponent {opp_path} "
          f"({opp_samples / 1e6:.1f}M), seed {args.seed}{', paired' if args.paired else ''}")
    print(f"{'class':16s} {'opponent':28s} {'opp class':16s} {'n':>4} {'win':>6} {'loss':>6} {'draw':>6} {'sec':>6} {'hp left':>7}")
    for r in rows:
        print(f"{r['class']:16s} {r['opp']:28s} {r['opp_class'] or '-':16s} {r['n']:4d} {r['win']:6.2f} {r['loss']:6.2f} {r['draw']:6.2f} "
              f"{r['ticks'] / 25:6.1f} {r['hp_left']:7.2f}")
    for q in pairs:
        print(f"paired {q['class']}: {q['a']} / {q['b']}: {q['n']} pairs, won both {q['both_won']}, only the first {q['a_only']}, "
              f"only the second {q['b_only']}, neither {q['neither']}")
    print("per class (win/loss): " + ", ".join(f"{k} {v['win']:.2f}/{v['loss']:.2f}" for k, v in per_class.items()))
    allw = np.mean([v["win"] for v in per_class.values()])
    alll = np.mean([v["loss"] for v in per_class.values()])
    print(f"class-averaged win {allw:.3f} loss {alll:.3f}, {total} episodes in {time.perf_counter() - t0:.0f}s")
    if args.out:
        out = {"ckpt": args.ckpt, "ckpt_sha256": sha256(args.ckpt), "samples": samples, "opp_ckpt": opp_path,
               "opp_ckpt_sha256": sha256(opp_path), "opp_samples": opp_samples, "deterministic": args.deterministic,
               "opp_deterministic": args.opp_deterministic, "seed": args.seed, "aggression": args.aggression, "corner": args.corner,
               "episodes": args.episodes, "max_ticks": args.max_ticks, "workers": args.workers, "envs": 1 if args.paired else args.envs,
               "widen": args.widen, "worker_sha256": sha256(args.worker_js), "catalog": classes, "opps": [names[o] for o in opps],
               "classes": per_class, "rows": rows}
        if args.ambush or args.paired:
            out.update(ambush=args.ambush, paired=args.paired, pairs=pairs)
        if args.belief:
            out.update(belief_sha256=sha256(args.belief), belief_sides=args.belief_sides)
        tmp = args.out + ".tmp"
        with open(tmp, "w") as f:
            json.dump(out, f, indent=1)
        os.replace(tmp, args.out)


def play_paired(args, pool, jobs, net, opp_net, dev):
    """Each job in its own pool (one env per worker, per-episode seeds, see the module doc); episode
    k of worker w gets "pair" [w, k], matched across jobs. `pool` is used for the first job."""
    W = args.workers
    quota = [args.episodes // W + (w < args.episodes % W) for w in range(W)]
    results, mismatch = {}, 0
    for k, job in enumerate(jobs):
        if k:
            pool = EnvPool(W, 1, args.seed, args.node, args.worker_js, fleet=True, ambush=args.ambush, episode_seeds=True)
        opp, cls0, cls1 = (np.full(W, v, np.int32) for v in job)
        res = pool.reset(opp, 0.0, args.max_ticks, cls0, cls1)
        count = [0] * W
        got = []
        with torch.no_grad():
            while any(c < q for c, q in zip(count, quota)):
                a0, _, _ = net.act(torch.from_numpy(res["obs"]).to(dev), deterministic=True)
                a0 = a0.cpu().numpy().astype(np.int32)
                a1 = np.zeros((W, 4), np.int32)
                if len(res["ext_idx"]):
                    ae, _, _ = opp_net.act(torch.from_numpy(res["ext_obs"]).to(dev), deterministic=args.opp_deterministic)
                    a1[res["ext_idx"]] = ae.cpu().numpy()
                res = pool.step(a0, a1, opp, 0.0, args.max_ticks, cls0, cls1)
                for info in res["infos"]:
                    w = info["env"]
                    if (info["opp"], info["cls0"], info["cls1"]) != job:
                        mismatch += 1
                    if count[w] < quota[w]:
                        got.append({**info, "pair": [w, count[w]]})
                    count[w] += 1
        pool.close()
        print(f"  paired job {k + 1}/{len(jobs)} done", file=sys.stderr, flush=True)
        results[job] = sorted(got, key=lambda e: e["pair"])
    return results, mismatch


def play_queue(args, pool, jobs, net, opp_net, dev):
    """Plays --episodes of every job, interleaved over all envs; returns results per job, mismatches, total."""
    queue = collections.deque(j for _ in range(args.episodes) for j in jobs)
    total = len(queue)
    N = pool.N
    filler = jobs[0]

    def take():
        if queue:
            return queue.popleft(), True
        return filler, False

    cur = [take() for _ in range(N)]
    nxt = [take() for _ in range(N)]
    col = lambda lst, k: np.array([j[0][k] for j in lst], np.int32)  # noqa: E731
    res = pool.reset(col(cur, 0), 0.0, args.max_ticks, col(cur, 1), col(cur, 2))
    results = collections.defaultdict(list)
    done_eps = 0
    mismatch = 0
    t0 = time.perf_counter()
    last_print = t0
    with torch.no_grad():
        while done_eps < total:
            a0, _, _ = net.act(torch.from_numpy(res["obs"]).to(dev), deterministic=args.deterministic)
            a0 = a0.cpu().numpy().astype(np.int32)
            a1 = np.zeros((N, 4), np.int32)
            if len(res["ext_idx"]):
                ae, _, _ = opp_net.act(torch.from_numpy(res["ext_obs"]).to(dev), deterministic=args.opp_deterministic)
                a1[res["ext_idx"]] = ae.cpu().numpy()
            res = pool.step(a0, a1, col(nxt, 0), 0.0, args.max_ticks, col(nxt, 1), col(nxt, 2))
            for info in res["infos"]:
                env = info["env"]
                job, counted = cur[env]
                if (info["opp"], info["cls0"], info["cls1"]) != job:
                    mismatch += 1
                if counted:
                    results[job].append(info)
                    done_eps += 1
                cur[env] = nxt[env]
                nxt[env] = take()
            now = time.perf_counter()
            if now - last_print > 30:
                last_print = now
                print(f"  {done_eps}/{total} episodes, {now - t0:.0f}s", file=sys.stderr, flush=True)
    pool.close()
    return results, mismatch, total


if __name__ == "__main__":
    main()
