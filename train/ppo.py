"""PPO trainer for the Overlord duel bot.

Opponents come from the worker roster: scripted tanks sampled by recent win rate (harder ones more
often), plus self-play against frozen copies of the policy once snapshots exist.
Stop gracefully with SIGTERM or by creating <run>/STOP; resume with --resume.

--fleet trains one policy on every terminal tank class (env/src/fleet.ts) instead of the Overlord only:
each episode the learner plays a sampled class (--fleet-ol-share for the Overlord, --fleet-weights for
the rest), self-play opponents a sampled class driven by this run's current or past fleet weights.
Start it with --init-from (e.g. an Overlord snapshot, widened by model.widen_state_dict); per-class
outcomes go to log.jsonl ("fleet"), status.json and <run>/episodes.csv. Without --fleet nothing changes.

--fleet-ambush-drill P (fleet, new run from a fleet --init-from): P of the scripted episodes with an
Overlord learner go to the paired drone-lane Overlords (env/src/scripted.ts Lane: straight push or
feint, half each); --fleet-ovo-drill then takes its share of the rest. The workers only have those
roster entries with it; the PFSP sampler never picks them, nor the held-out pair. A run keeps its
value for good: --resume with another one is refused, so the course never starts in a running baseline.
"""
import argparse
import collections
import concurrent.futures
import contextlib
import glob
import json
import os
import random
import re
import selectors
import signal
import time

import numpy as np
import torch

from envpool import AMBUSH_EVAL_SEEDS, AMBUSH_GROUP, AMBUSH_HELDOUT_GROUP, AMBUSH_TRAIN, EnvPool
from model import PoolNet, widen_state_dict

HERE = os.path.dirname(os.path.abspath(__file__))
# Observation and action layout (env/src/obs.ts, env/src/action.ts) that --teach relies on.
BELIEF_FLAG = 42  # self slot: enemy off screen, where it is believed to be is known
BELIEF_AGE = 45  # self slot: age of that belief, 1 = 60 s
BELIEF_DRONES = 88  # self slot: that belief only comes from its drones (rough, so not "located")
LAST_HP = 90  # self slot: the enemy's health when last seen (while it is off screen), 0 = never seen
SIGHT_AGE = 91  # self slot: time since that sighting, 1 = 60 s
BTN_RIGHT = 2
ANCHOR_ENEMY = 1


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--run", required=True)
    p.add_argument("--runs-dir", default=os.path.expanduser("~/diep/runs"))
    p.add_argument("--workers", type=int, default=20)
    p.add_argument("--envs", type=int, default=4, help="duels per worker process")
    p.add_argument("--node", default="node")
    p.add_argument("--worker-js", default=os.path.join(HERE, "..", "env", "out", "worker.js"))
    p.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    p.add_argument("--threads", type=int, default=2)
    p.add_argument("--infer-workers", type=int, default=0,
                   help="run the policy once this many workers wait for actions (0 = all of them, i.e. lockstep; "
                        "a quarter of the workers keeps them busier but loads the laptop much more)")
    p.add_argument("--overlap-update", action="store_true",
                   help="update in a helper thread while the next rollout runs (one update of policy lag, more load)")
    p.add_argument("--rollout", type=int, default=256)
    p.add_argument("--epochs", type=int, default=4)
    p.add_argument("--minibatch", type=int, default=8192)
    p.add_argument("--lr", type=float, default=3e-4,
                   help="learning rate; also on --resume / --fork-from (the optimizer state no longer brings back the saved one)")
    p.add_argument("--lr-schedule", default="",
                   help="instead of --lr: piecewise linear in the run's samples, SAMPLES:LR,... with increasing SAMPLES and "
                        "constant outside, e.g. 0:2e-5,2e6:2e-4,150e6:2e-4,450e6:5e-5 (warm-up, plateau, anneal)")
    p.add_argument("--ema-samples", type=float, default=0.0,
                   help="keep an exponential moving average of the weights with this time constant in samples (0 = off); it is "
                        "saved in latest.pt and as ema_*.pt snapshots in the snapshot format, for evaluation, deployment and "
                        "--league-ema (weight averages beat the single snapshots they come from, WEIGHT-AVG-2026-12-03.md)")
    p.add_argument("--ema-every", type=float, default=5e6, help="samples between ema_*.pt snapshots")
    p.add_argument("--gamma", type=float, default=0.995)
    p.add_argument("--lam", type=float, default=0.95)
    p.add_argument("--clip", type=float, default=0.2)
    p.add_argument("--vf", type=float, default=0.5)
    p.add_argument("--max-grad", type=float, default=0.5)
    p.add_argument("--target-kl", type=float, default=0.03)
    p.add_argument("--ent", type=float, default=0.006)
    p.add_argument("--ent-final", type=float, default=0.002)
    p.add_argument("--ent-anneal", type=float, default=5e8, help="samples over which entropy coef anneals")
    p.add_argument("--btn-ent-target", type=float, default=0.3,
                   help="extra entropy bonus on the button head, adapted to keep its entropy near this (nats, 0 = off); "
                        "without it the head collapses to always-left-click and never tries repel/auto drones. "
                        "While --teach is active, it covers and measures only the states the teacher does not")
    p.add_argument("--btn-ent-max", type=float, default=0.05, help="cap for the adaptive button entropy coefficient")
    p.add_argument("--teach", type=float, default=0.0,
                   help="guided exploration: weight of a pull towards right click on the enemy anchor while the enemy is "
                        "off screen and was located at most --teach-age ago (0 = off). Repel chasing only pays off when "
                        "held for seconds, which random exploration never does")
    p.add_argument("--teach-age", type=float, default=0.1, help="belief age limit for --teach (obs slot 45, 1 = 60 s)")
    p.add_argument("--teach-low", type=float, default=0.0,
                   help="if > 0, --teach (and the logged p_right_off) only where the enemy was below this health when last seen, "
                        "at most --teach-age ago (obs slots 90/91): finish off a nearly dead enemy that fled off screen (PLAN 11.27)")
    p.add_argument("--teach-start", type=float, default=0.0, help="samples until which --teach has its full weight")
    p.add_argument("--teach-end", type=float, default=0.0,
                   help="samples by which --teach has decayed linearly to 0 (<= --teach-start: no decay)")
    p.add_argument("--imitate", default="", help="dataset of recorded player Overlords (tools/player_data.py) to learn from")
    p.add_argument("--imitate-coef", type=float, default=0.0,
                   help="weight of the players' (weighted) negative log-likelihood added to every minibatch's loss (0 = off)")
    p.add_argument("--imitate-batch", type=int, default=1024, help="player samples per minibatch")
    p.add_argument("--shaping", type=float, default=1.0)
    p.add_argument("--shaping-final", type=float, default=0.25)
    p.add_argument("--shaping-start", type=float, default=5e7)
    p.add_argument("--shaping-end", type=float, default=3e8)
    p.add_argument("--max-ticks", type=int, default=3000)
    p.add_argument("--total", type=float, default=2e9)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--save-min", type=float, default=10)
    p.add_argument("--snapshot-every", type=float, default=2.5e7)
    p.add_argument("--selfplay-after", type=float, default=2.5e7)
    p.add_argument("--selfplay-frac", type=float, default=0.2)
    p.add_argument("--opp-refresh", type=int, default=10, help="updates between refreshes of the frozen self-play opponent")
    p.add_argument("--league", action="store_true",
                   help="pick self-play snapshots by how often the agent loses to them (PFSP over its own past versions and "
                        "--league-glob) instead of uniformly (PLAN 11.28)")
    p.add_argument("--league-latest", type=float, default=0.5, help="share of refreshes that take the current policy instead")
    p.add_argument("--league-glob", default="", help="more opponent checkpoints for the league, e.g. other runs' snapshots")
    p.add_argument("--league-recent", type=int, default=40, help="own snapshots in the league: the newest this many")
    p.add_argument("--league-ema", action="store_true",
                   help="fleet --league with --ema-samples: the run's own history in the pool is its newest ema_*.pt snapshots "
                        "(plus the first snap_, the warm start) instead of its raw snap_*.pt")
    p.add_argument("--league-peers-file", default="",
                   help="fleet --league: a file naming other runs (one per line, re-read at every opponent refresh) whose "
                        "newest --league-recent snapshots join the pool: a population of learners that play each other")
    p.add_argument("--league-anchor", default="",
                   help="fleet --league: a fixed opponent checkpoint taken at --league-anchor-share of the refreshes, "
                        "outside the hardest-first pick (e.g. the 690M reference)")
    p.add_argument("--league-anchor-share", type=float, default=0.0)
    p.add_argument("--exploit", default="",
                   help="exploiter run: the self-play opponent is always the newest checkpoint matching this glob (another run's "
                        "snapshots), never this run's own; with --selfplay-frac 1 it only learns to beat that run (PLAN 11.28)")
    p.add_argument("--corner-chance", type=float, default=None,
                   help="share of episodes (other than the corner scenarios) that start with the agent pinned against a wall, "
                        "the opponent up to 2600 away (default: env/src/duel.ts, 0.2). Players beat the bot that way (PLAN 11.21)")
    p.add_argument("--max-updates", type=int, default=0, help="stop after this many updates (0 = no limit), for smoke tests")
    p.add_argument("--resume", action="store_true")
    p.add_argument("--fleet", action="store_true",
                   help="train one policy on all terminal tank classes (env/src/fleet.ts, own run directory); see the module doc")
    p.add_argument("--init-from", default="",
                   help="fleet: starting weights for a new run (an Overlord-only checkpoint is widened, a fleet one loaded as is); "
                        "samples, optimizer and statistics start fresh. Ignored when --resume finds latest.pt")
    p.add_argument("--fork-from", default="",
                   help="fleet: a new run that carries on another run's full state (its latest.pt: weights, optimizer, samples, "
                        "schedules, opponent and league statistics) with something fixed per run changed, e.g. --belief. The "
                        "source's first and newest --league-recent snapshots are hard-linked into this run, so the league pool "
                        "carries over too. Ignored when --resume finds latest.pt")
    p.add_argument("--fleet-ol-share", type=float, default=0.25, help="fleet: share of episodes in which the learner plays the Overlord")
    p.add_argument("--fleet-ovo-drill", type=float, default=0.0,
                   help="fleet: share of scripted episodes with an OL learner reserved for strong, retreating or cornering Overlords")
    p.add_argument("--fleet-ambush-drill", type=float, default=0.0,
                   help="fleet: share of scripted episodes with an OL learner given to the drone-lane Overlords (push or feint, "
                        "half each) before --fleet-ovo-drill; new runs from a fleet --init-from only, kept on --resume (see the module doc)")
    p.add_argument("--fleet-sh-repel", type=float, default=0.0,
                   help="fraction of scripted OL resets given to the Shanghai short replay course; needs its staged worker")
    p.add_argument("--fleet-weights", default="", help="fleet: relative weights of the other learner classes, e.g. 'Predator=2,Spike=0.5' (default 1 each)")
    p.add_argument("--fleet-opp-ol-share", type=float, default=0.25, help="fleet: share of self-play opponents that play the Overlord")
    p.add_argument("--fleet-opp-weights", default="", help="fleet: relative weights of the other self-play opponent classes")
    p.add_argument("--fleet-keep-init", type=int, default=1,
                   help="fleet --league: keep the run's first snapshot (the --init-from weights) among the self-play opponents")
    p.add_argument("--fleet-log-every", type=int, default=10, help="fleet: updates between per-class summaries in log.jsonl")
    p.add_argument("--belief", default="",
                   help="learned enemy position (BeliefNet .dbel, tools/export_belief.py) for the learner's Overlord; fixed per run")
    p.add_argument("--partial-hp-chance", type=float, default=None,
                   help="chance of each tank to start with 35-100%% health (default: env/src/duel.ts, 0.3); fixed per run")
    p.add_argument("--belief-sides", default="0",
                   help="sides that use --belief: 0 the learner only (self-play opponents keep the hand-made one), 01 both")
    return p.parse_args()


def lerp_schedule(x, x0, x1, y0, y1):
    if x <= x0:
        return y0
    if x >= x1:
        return y1
    return y0 + (y1 - y0) * (x - x0) / (x1 - x0)


def parse_lr_schedule(text):
    """--lr-schedule SAMPLES:LR,... -> [(samples, lr), ...] (empty: constant --lr)."""
    if not text:
        return []
    try:
        points = [(float(x), float(y)) for x, y in (item.split(":") for item in text.split(","))]
    except ValueError:
        raise SystemExit(f"--lr-schedule {text!r}: expected SAMPLES:LR,SAMPLES:LR,...")
    if any(x1 <= x0 for (x0, _), (x1, _) in zip(points, points[1:])) or any(not 0 <= y < 1 for _, y in points):
        raise SystemExit(f"--lr-schedule {text!r}: samples must increase and learning rates lie in [0, 1)")
    return points


class OpponentSampler:
    """Samples roster entries; opponents the agent rarely beats are sampled more (PFSP-style)."""

    def __init__(self, roster, rng, selfplay_frac):
        self.roster = roster
        self.n = len(roster)
        self.rng = rng
        self.frac = selfplay_frac
        self.ema = np.zeros(self.n)
        self.games = np.zeros(self.n, np.int64)
        self.self_ids = [i for i, r in enumerate(roster) if r["ctrl"] == "external"]
        # Drone-lane Overlords only come from --fleet-ambush-drill, the held-out ones never.
        self.never = [i for i, r in enumerate(roster) if r["group"] in (AMBUSH_GROUP, AMBUSH_HELDOUT_GROUP, "sh-repel")]
        self.selfplay = False

    def probs(self):
        w = (1.0 - self.ema) ** 1.5 + 0.05
        w[self.self_ids] = 0
        w[self.never] = 0
        p = w / w.sum()
        if self.selfplay and self.self_ids:
            p *= 1 - self.frac
            p[self.self_ids] = self.frac / len(self.self_ids)
        return p

    def sample(self, k):
        return self.rng.choice(self.n, size=k, p=self.probs()).astype(np.int32)

    def record(self, opp, outcome):
        score = 1.0 if outcome > 0 else 0.0
        self.games[opp] += 1
        alpha = max(0.05, 1.0 / self.games[opp])
        self.ema[opp] += alpha * (score - self.ema[opp])

    def state(self):
        return {"ema": self.ema.tolist(), "games": self.games.tolist(), "selfplay": self.selfplay,
                "names": [r["name"] for r in self.roster]}

    def load(self, st):
        # The roster only grows by appending, so older statistics map by name (or by index as a prefix).
        names = st.get("names") or [r["name"] for r in self.roster[:len(st["ema"])]]
        index = {r["name"]: i for i, r in enumerate(self.roster)}
        for name, ema, games in zip(names, st["ema"], st["games"]):
            if name in index:
                self.ema[index[name]] = ema
                self.games[index[name]] = games
        self.selfplay = st.get("selfplay", False)


class SnapshotLeague:
    """Past versions (and other checkpoints) as self-play opponents, the ones the agent rarely beats more often."""

    def __init__(self, rng):
        self.rng = rng
        self.stats = {}  # file name -> [agent win ema, games]
        self.current = None

    def pick(self, paths):
        w = []
        for p in paths:
            ema, games = self.stats.get(self.key(p), (0.5, 0))
            w.append((1.0 - ema) ** 1.5 + 0.02)
        w = np.array(w) / np.sum(w)
        self.current = paths[int(self.rng.choice(len(paths), p=w))]
        return self.current

    @staticmethod
    def key(path):
        """run/snapshot name: runs/ov1x/ckpt/snap_x.pt -> ov1x/snap_x.pt (runs can have equally named snapshots)."""
        return os.path.join(os.path.basename(os.path.dirname(os.path.dirname(os.path.abspath(path)))), os.path.basename(path))

    def record(self, outcome):
        if self.current is None:
            return
        st = self.stats.setdefault(self.key(self.current), [0.5, 0])
        st[1] += 1
        st[0] += max(0.05, 1.0 / st[1]) * ((1.0 if outcome > 0 else 0.0) - st[0])

    def pick_newest(self, pattern):
        self.current = sorted(glob.glob(pattern))[-1]
        return self.current

    def hardest(self, k=6):
        items = sorted(self.stats.items(), key=lambda kv: kv[1][0])
        return [(name, round(ema, 2), games) for name, (ema, games) in items if games >= 20][:k]


class GraphedActor:
    """net.act for batches of up to `batch` rows. On CUDA the forward pass is captured as CUDA graphs
    (under WSL every kernel launch is expensive and the eager pass is ~40 small kernels). With
    `all_sizes` there is one per power-of-two size, so a call for 64 envs does not pay for the full
    batch; otherwise one for the full batch, smaller calls padded."""

    def __init__(self, net, batch, dim, device, all_sizes=True):
        self.net = net
        self.batch = batch
        self.static = torch.zeros((batch, dim), device=device)
        self.staging = torch.zeros((batch, dim), pin_memory=device.type == "cuda")
        self.graphs = {}
        if device.type != "cuda":
            return
        sizes = sorted({min(batch, 8 << k) for k in range(16) if (8 << k) < 2 * batch}) if all_sizes else [batch]
        try:
            side = torch.cuda.Stream()
            side.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(side):
                for _ in range(3):
                    for s in sizes:
                        net.act(self.static[:s])
            torch.cuda.current_stream().wait_stream(side)
            for s in sizes:
                graph = torch.cuda.CUDAGraph()
                with torch.cuda.graph(graph):
                    out = net.act(self.static[:s])
                self.graphs[s] = (graph, out)
        except Exception as e:  # fall back to eager inference
            print(f"CUDA graph capture failed, using eager inference: {e}", flush=True)
            self.graphs = {}

    def enqueue(self, x):
        """Queues net.act on x (float32 numpy (n, dim), n <= batch) without waiting for the GPU.
        The outputs and the staging buffer are only valid until the caller synchronises and calls again."""
        n = x.shape[0]
        self.staging[:n].numpy()[...] = x
        self.static[:n].copy_(self.staging[:n], non_blocking=True)
        if not self.graphs:
            return self.net.act(self.static[:n])
        s = min(k for k in self.graphs if k >= n)
        if n < s:
            self.static[n:s].zero_()
        graph, (a, logp, v) = self.graphs[s]
        graph.replay()
        return a[:n], logp[:n], v[:n]


class ClassSampler:
    """Tank class per episode (fleet): the Overlord (catalog index 0) with probability ol_share, the
    other classes in proportion to `weights` ("Name=w,..."; 1 each by default)."""

    def __init__(self, names, rng, ol_share, weights=""):
        self.rng = rng
        w = np.ones(len(names))
        for item in filter(None, (x.strip() for x in weights.split(","))):
            name, _, val = item.rpartition("=")
            if name not in names or name == names[0]:
                raise SystemExit(f"--fleet-*weights: unknown or Overlord class {name!r} (classes: {', '.join(names)})")
            w[names.index(name)] = float(val)
        if not 0 <= ol_share <= 1 or w[1:].sum() <= 0 or (w < 0).any():
            raise SystemExit("--fleet-*-share must be in [0, 1] and the other classes' weights non-negative, not all 0")
        self.p = np.concatenate([[ol_share], (1 - ol_share) * w[1:] / w[1:].sum()])

    def sample(self, k):
        return self.rng.choice(len(self.p), size=k, p=self.p).astype(np.int32)


class FleetStats:
    """Per-class episode outcomes (fleet): learner class x opponent kind (scripted / self-play) x
    (win, loss, draw), learner x self-play opponent class, samples and a recent window per class."""

    def __init__(self, names):
        self.names = list(names)
        C = len(names)
        self.games = np.zeros((C, 2, 3), np.int64)
        self.vs = np.zeros((C, C, 3), np.int64)
        self.samples = np.zeros(C, np.int64)
        self.recent = [collections.deque(maxlen=200) for _ in range(C)]

    def record(self, cls0, cls1, outcome):
        k = 0 if outcome > 0 else 1 if outcome < 0 else 2
        self.games[cls0, int(cls1 >= 0), k] += 1
        if cls1 >= 0:
            self.vs[cls0, cls1, k] += 1
        self.recent[cls0].append(outcome)

    def state(self):
        return {"names": self.names, "games": self.games.tolist(), "vs": self.vs.tolist(), "samples": self.samples.tolist(),
                "recent": [list(d) for d in self.recent]}

    def load(self, st):
        index = {n: i for i, n in enumerate(self.names)}
        m = [index.get(n, -1) for n in st["names"]]
        for i, j in enumerate(m):
            if j < 0:
                continue
            self.games[j] = st["games"][i]
            self.samples[j] = st["samples"][i]
            self.recent[j].extend(st["recent"][i])
            for i2, j2 in enumerate(m):
                if j2 >= 0:
                    self.vs[j, j2] = st["vs"][i][i2]

    def compact(self):
        """name -> [episodes, recent win, recent loss, million samples] (log.jsonl)."""
        out = {}
        for c, n in enumerate(self.names):
            d = self.recent[c]
            out[n] = [int(self.games[c].sum()), round(float(np.mean([o > 0 for o in d])), 3) if d else None,
                      round(float(np.mean([o < 0 for o in d])), 3) if d else None, round(self.samples[c] / 1e6, 3)]
        return out

    def table(self):
        """status.json: per class totals against scripted and self-play opponents (win, loss, draw)."""
        return {n: {"script": self.games[c, 0].tolist(), "self": self.games[c, 1].tolist(), "recent": self.compact()[n][1:3],
                    "samples": int(self.samples[c])} for c, n in enumerate(self.names)}


def fleet_meta(spec):
    return {"version": spec["fleet"]["version"], "catalog": [c["name"] for c in spec["fleet"]["catalog"]], "x_dim": spec["x_dim"],
            "heads": list(spec["heads"])}


def check_fleet(ck, meta, path):
    """Raises unless checkpoint `ck` holds fleet weights for exactly this catalog and layout."""
    got = ck.get("fleet")
    if not got:
        raise SystemExit(f"{path} is not a fleet checkpoint (Overlord-only weights never drive fleet tanks; use --init-from to widen)")
    for k in ("catalog", "x_dim", "heads"):
        if (list(got[k]) if isinstance(got[k], (list, tuple)) else got[k]) != meta[k]:
            raise SystemExit(f"{path}: fleet {k} differs from this worker's ({got[k]} vs {meta[k]})")


def save_atomic(obj, path):
    tmp = path + ".tmp"
    torch.save(obj, tmp)
    os.replace(tmp, path)


def main():
    args = parse_args()
    if not 0 <= args.fleet_sh_repel <= 1:
        raise SystemExit("--fleet-sh-repel must be in [0,1]")
    if args.fleet_sh_repel and (not args.fleet or args.fleet_ol_share != 1 or args.fleet_ambush_drill or args.fleet_ovo_drill):
        raise SystemExit("--fleet-sh-repel needs --fleet --fleet-ol-share 1 and no other drills")
    run_dir = os.path.join(args.runs_dir, args.run)
    ckpt_dir = os.path.join(run_dir, "ckpt")
    latest = os.path.join(ckpt_dir, "latest.pt")
    if args.fleet:
        # Never write over another run's checkpoints, nor start one from scratch by accident.
        if args.exploit:
            raise SystemExit("--exploit targets Overlord-only snapshots; not available with --fleet")
        if os.path.exists(latest) and not args.resume:
            raise SystemExit(f"{latest} exists: pass --resume to continue it, or choose a new --run")
        if args.init_from and args.fork_from:
            raise SystemExit("--init-from and --fork-from both start a new run: pass one")
        if not os.path.exists(latest) and not (args.init_from or args.fork_from):
            raise SystemExit(f"no {latest} to resume: a new fleet run needs --init-from or --fork-from")
        if args.fork_from and not os.path.exists(latest) and os.path.realpath(os.path.dirname(args.fork_from)) == os.path.realpath(ckpt_dir):
            raise SystemExit("--fork-from is another run's latest.pt")
        if not os.path.exists(latest) and glob.glob(os.path.join(ckpt_dir, "snap_*.pt")):
            raise SystemExit(f"{ckpt_dir} has snapshots but no latest.pt: not starting a new fleet run over them")
        # The drone-lane course is fixed per run: it starts as a new run from a frozen fleet checkpoint.
        if not 0 <= args.fleet_ambush_drill <= 1:
            raise SystemExit("--fleet-ambush-drill must be in [0,1]")
        if args.fleet_ambush_drill and args.seed in AMBUSH_EVAL_SEEDS:
            raise SystemExit(f"--seed {args.seed} is reserved for evaluating the drone-lane course")
        if os.path.exists(latest):
            had = torch.load(latest, map_location="cpu", weights_only=False).get("args", {}).get("fleet_ambush_drill", 0.0)
            if had != args.fleet_ambush_drill:
                raise SystemExit(f"{latest} was trained with --fleet-ambush-drill {had}: resume it with that value "
                                 "(another course starts as a new run with --init-from)")
        elif args.fork_from:
            had = torch.load(args.fork_from, map_location="cpu", weights_only=False).get("args", {}).get("fleet_ambush_drill", 0.0)
            if had != args.fleet_ambush_drill:
                raise SystemExit(f"{args.fork_from} was trained with --fleet-ambush-drill {had}: fork it with that value")
        elif args.fleet_ambush_drill and "fleet" not in torch.load(args.init_from, map_location="cpu", weights_only=False):
            raise SystemExit(f"--fleet-ambush-drill starts from a fleet checkpoint, not the Overlord-only {args.init_from}")
    elif args.init_from or args.fork_from:
        raise SystemExit("--init-from and --fork-from are for --fleet runs")
    elif args.fleet_ambush_drill:
        raise SystemExit("--fleet-ambush-drill is for --fleet runs")
    elif args.resume and not os.path.exists(latest):
        # It used to start from scratch here and write a fresh config over the run (AUDIT-2026-11-28.md, item 1).
        raise SystemExit(f"--resume: there is no {latest} (a new run starts without --resume)")
    elif os.path.exists(latest) and not args.resume:
        raise SystemExit(f"{latest} exists: pass --resume to continue it, or choose a new --run")
    if args.ema_samples < 0 or (args.ema_samples and args.ema_every <= 0):
        raise SystemExit("--ema-samples must be >= 0, --ema-every > 0")
    if args.league_ema and not (args.fleet and args.league and args.ema_samples > 0):
        raise SystemExit("--league-ema is for --fleet --league runs with --ema-samples")
    lr_points = parse_lr_schedule(args.lr_schedule)
    os.makedirs(ckpt_dir, exist_ok=True)
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    rng = np.random.default_rng(args.seed)
    random.seed(args.seed)
    dev = torch.device(args.device)
    if dev.type == "cuda":
        torch.cuda.set_per_process_memory_fraction(0.8)

    stop = {"flag": False}
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.update(flag=True))

    if args.corner_chance is not None:
        os.environ["DUEL_CORNER"] = str(args.corner_chance)  # read by env/src/worker.ts
    os.environ.pop("DUEL_PARTIAL_HP", None)
    if args.partial_hp_chance is not None:
        if not 0 <= args.partial_hp_chance <= 1:
            raise SystemExit("--partial-hp-chance must be in [0,1]")
        os.environ["DUEL_PARTIAL_HP"] = str(args.partial_hp_chance)  # read by env/src/worker.ts
    if os.path.exists(latest):
        had = torch.load(latest, map_location="cpu", weights_only=False).get("args", {}).get("partial_hp_chance")
        if had != args.partial_hp_chance:
            raise SystemExit(f"{latest} was trained with --partial-hp-chance {had}: resume it with that value")
    args.belief_sha256 = ""
    if args.belief:
        import hashlib
        with open(args.belief, "rb") as f:
            args.belief_sha256 = hashlib.sha256(f.read()).hexdigest()
    if (args.league_peers_file or args.league_anchor) and not (args.fleet and args.league):
        raise SystemExit("--league-peers-file and --league-anchor are for --fleet --league runs")
    if not 0 <= args.league_anchor_share <= 1 or bool(args.league_anchor) != (args.league_anchor_share > 0):
        raise SystemExit("--league-anchor needs --league-anchor-share in (0, 1]")
    if args.belief and not re.fullmatch(r"0|1|01", args.belief_sides):
        raise SystemExit("--belief-sides is 0, 1 or 01")
    belief_id = (args.belief_sha256, args.belief_sides if args.belief else "")
    if os.path.exists(latest):
        saved = torch.load(latest, map_location="cpu", weights_only=False).get("args", {})
        had = (saved.get("belief_sha256", ""), saved.get("belief_sides", "0") if saved.get("belief_sha256") else "")
        if had != belief_id:
            raise SystemExit(f"{latest} was trained with belief {had[0] or 'hand-made'} on sides {had[1] or '-'}: "
                              "resume it with the same --belief and --belief-sides (another one is a new run, e.g. --fork-from)")
        if saved.get("fleet_sh_repel", 0.0) != args.fleet_sh_repel:
            raise SystemExit(f"{latest}: resume with the original --fleet-sh-repel fraction")
    pool = EnvPool(args.workers, args.envs, args.seed, args.node, args.worker_js, log_dir=os.path.join(run_dir, "workers"),
                   fleet=args.fleet, ambush=args.fleet_ambush_drill > 0, belief=args.belief, belief_sides=args.belief_sides)
    spec = pool.spec
    roster = pool.roster
    sh_replay_ids = [i for i, r in enumerate(roster) if r["group"] == "sh-repel"]
    if ((args.fleet_sh_repel and (len(sh_replay_ids) != 1 or roster[sh_replay_ids[0]]["name"] != "sh-repel:Overlord"
                                or roster[sh_replay_ids[0]]["ctrl"] != "drone")) or
        (not args.fleet_sh_repel and sh_replay_ids)):
        pool.close()
        raise SystemExit("the Shanghai replay worker and --fleet-sh-repel must be used together")
    if spec.get("partial_hp") != args.partial_hp_chance:
        pool.close()
        raise SystemExit(f"{args.worker_js} plays partial-health starts at {spec.get('partial_hp', 'its default')}, "
                         f"not --partial-hp-chance {args.partial_hp_chance} (rebuild env/out/worker.js)")
    N = pool.N
    policy = PoolNet(spec).to(dev)
    opp_net = PoolNet(spec).to(dev)
    opp_net.load_state_dict(policy.state_dict())
    opp_net.eval()
    opt = torch.optim.Adam(policy.parameters(), lr=args.lr, eps=1e-5)
    sampler = OpponentSampler(roster, rng, args.selfplay_frac)
    league = SnapshotLeague(rng)
    fmeta = fleet_meta(spec) if args.fleet else None
    cls_names = fmeta["catalog"] if args.fleet else []
    fstats = FleetStats(cls_names) if args.fleet else None
    fleet_init = None  # where the run's weights came from (--init-from), kept in its checkpoints
    fork = None  # the run and state a --fork-from run carried on from, kept in its checkpoints

    samples = 0
    updates = 0
    btn_coef = 0.0
    fresh_fleet = False
    resuming = args.resume and os.path.exists(latest)
    forking = args.fleet and bool(args.fork_from) and not os.path.exists(latest)
    if resuming or forking:
        src = latest if resuming else args.fork_from
        ck = torch.load(src, map_location=dev, weights_only=False)
        if forking and not all(k in ck for k in ("model", "opp_model", "opt", "sampler", "league", "fleet", "updates", "samples")):
            raise SystemExit(f"{src} is not a full fleet checkpoint (latest.pt)")
        fork = ck.get("fork")
        if args.fleet:
            check_fleet(ck, fmeta, src)
            fstats.load(ck["fleet"]["stats"])
            fleet_init = ck["fleet"].get("init_from")
            saved = ck.get("args", {})
            if saved.get("selfplay_frac") == 0:
                # A scripts-only phase never silently turns into league training on resume. The
                # league must start in its own run from a qualified merged checkpoint.
                if args.league or args.league_glob:
                    raise SystemExit("cannot resume a scripts-only fleet as a league; start a new run after the merge")
                args.selfplay_frac = sampler.frac = 0.
                for key in ("fleet_ol_share", "fleet_ovo_drill", "fleet_weights"):
                    if key in saved:
                        setattr(args, key, saved[key])
        elif "fleet" in ck:
            raise SystemExit(f"{latest} is a fleet checkpoint: resume it with --fleet")
        policy.load_state_dict(ck["model"])
        opt.load_state_dict(ck["opt"])
        samples = ck["samples"]
        updates = ck["updates"]
        sampler.load(ck["sampler"])
        if args.fleet and args.selfplay_frac == 0:
            sampler.selfplay = False
        opp_net.load_state_dict(ck.get("opp_model", ck["model"]))
        btn_coef = ck.get("btn_coef", 0.0)
        league.stats = {k: list(v) for k, v in ck.get("league", {}).items()}
        if forking:
            fork = {"path": os.path.abspath(src), "samples": int(samples), "updates": int(updates),
                    "belief_sha256": ck.get("args", {}).get("belief_sha256", ""), "linked": []}
            # The league pool carries over: the source's first snapshot (the --fleet-keep-init one) and its newest
            # --league-recent, under the same names, with their statistics (keyed run/name).
            src_dir = os.path.dirname(os.path.abspath(src))
            src_run = os.path.basename(os.path.dirname(src_dir))
            snaps = sorted(glob.glob(os.path.join(src_dir, "snap_*.pt")))
            linked = snaps[:1] + snaps[-args.league_recent:]
            if args.league_ema:
                linked += sorted(glob.glob(os.path.join(src_dir, "ema_*.pt")))[-args.league_recent:]
            for path in sorted(set(linked)):
                dst = os.path.join(ckpt_dir, os.path.basename(path))
                try:
                    os.link(path, dst)
                except OSError:
                    import shutil
                    shutil.copy2(path, dst)
                fork["linked"].append(os.path.basename(path))
                if f"{src_run}/{os.path.basename(path)}" in league.stats:
                    league.stats[f"{args.run}/{os.path.basename(path)}"] = list(league.stats[f"{src_run}/{os.path.basename(path)}"])
            print(f"forked from {src}: {samples / 1e6:.1f}M samples, {updates} updates; {len(fork['linked'])} league snapshots linked",
                  flush=True)
        else:
            print(f"resumed from {latest}: {samples / 1e6:.1f}M samples, {updates} updates", flush=True)
    elif args.fleet:
        # Warm start: weights only; samples, optimizer, sampler and league statistics start fresh.
        ck = torch.load(args.init_from, map_location="cpu", weights_only=False)
        if "fleet" in ck:
            check_fleet(ck, fmeta, args.init_from)
            sd = ck["model"]
        else:
            sd = widen_state_dict(ck["model"], ck.get("spec"), policy)
        policy.load_state_dict(sd)
        opp_net.load_state_dict(policy.state_dict())
        fleet_init = {"path": os.path.abspath(args.init_from), "samples": int(ck.get("samples", 0)), "widened": "fleet" not in ck}
        fresh_fleet = True
        print(f"fleet run initialised from {args.init_from} ({fleet_init['samples'] / 1e6:.1f}M samples"
              f"{', widened from Overlord-only' if fleet_init['widened'] else ''})", flush=True)
    if args.fleet:
        crng = np.random.default_rng([args.seed, 4517])
        learner_cls = ClassSampler(cls_names, crng, args.fleet_ol_share, args.fleet_weights)
        opp_cls = ClassSampler(cls_names, crng, args.fleet_opp_ol_share, args.fleet_opp_weights)

    def lr_now():
        if not lr_points:
            return args.lr
        for (x0, y0), (x1, y1) in zip(lr_points, lr_points[1:]):
            if samples < x1:
                return lerp_schedule(samples, x0, x1, y0, y1)
        return lr_points[-1][1]

    def apply_lr():
        # opt.load_state_dict() restores the learning rate a run was saved with (PyTorch keeps it in param_groups):
        # without this, --lr on --resume / --fork-from was silently ignored. Set before every update.
        lr = lr_now()
        for g in opt.param_groups:
            g["lr"] = lr
        return lr

    apply_lr()
    # Moving average of the weights (--ema-samples), continued from the checkpoint when it has one.
    ema = None
    if args.ema_samples > 0:
        src_ema = ck.get("ema") if (resuming or forking) else None
        ema = {k: (src_ema[k] if src_ema is not None and k in src_ema else v).detach().to(dev, torch.float32).clone()
               for k, v in policy.state_dict().items()}
        print(f"weight EMA: time constant {args.ema_samples / 1e6:.1f}M samples, "
              f"{'continued from the checkpoint' if src_ema is not None else 'starting at the current weights'}", flush=True)
    elif (resuming or forking) and ck.get("ema") is not None:
        print(f"the weight EMA in {src} is dropped (no --ema-samples)", flush=True)
    config = {"args": vars(args), "spec": {k: v for k, v in spec.items() if k != "roster"}, "roster": roster}
    if args.fleet:
        config["fleet_init"] = fleet_init
        config["fork"] = fork
    with open(os.path.join(run_dir, "config.json"), "w") as f:
        json.dump(config, f, indent=1)

    def fleet_ck():
        return {**fmeta, "stats": fstats.state(), "init_from": fleet_init}

    def checkpoint():
        ck = {"model": policy.state_dict(), "opt": opt.state_dict(), "opp_model": opp_net.state_dict(), "samples": samples,
              "updates": updates, "sampler": sampler.state(), "args": vars(args), "spec": spec, "btn_coef": btn_coef,
              "league": league.stats}
        if args.fleet:
            ck["fleet"] = fleet_ck()
        if fork:
            ck["fork"] = fork
        if ema is not None:
            ck["ema"] = ema
        save_atomic(ck, latest)

    def snapshot():
        snap = {"model": policy.state_dict(), "samples": samples, "spec": spec}
        if not args.fleet:
            save_atomic(snap, os.path.join(ckpt_dir, f"snap_{samples / 1e6:07.1f}M.pt"))
            return
        # Fleet: finer names (still sorted by samples) and never replace one, above all not the warm start.
        snap["fleet"] = {**fmeta, "init_from": fleet_init}
        if args.belief:  # it plays the Overlord with this learned enemy position (evaluate.py --belief)
            snap["belief_sha256"] = args.belief_sha256
        path = os.path.join(ckpt_dir, f"snap_{samples / 1e6:09.3f}M.pt")
        if not os.path.exists(path):
            save_atomic(snap, path)

    def ema_snapshot():
        """The weight EMA in the snapshot format (evaluate.py, export_policy.py and the league read it like any snapshot)."""
        snap = {"model": {k: v.detach().cpu().clone() for k, v in ema.items()}, "samples": samples, "spec": spec,
                "ema_samples": args.ema_samples}
        if args.fleet:
            snap["fleet"] = {**fmeta, "init_from": fleet_init}
            if args.belief:
                snap["belief_sha256"] = args.belief_sha256
            path = os.path.join(ckpt_dir, f"ema_{samples / 1e6:09.3f}M.pt")
        else:
            path = os.path.join(ckpt_dir, f"ema_{samples / 1e6:07.1f}M.pt")
        if not os.path.exists(path):
            save_atomic(snap, path)

    fleet_ok = {}  # checkpoint path -> holds fleet weights for this catalog (league candidates)

    def load_opp(path):
        """Weights of a self-play opponent checkpoint; in fleet runs only matching fleet checkpoints."""
        ck = torch.load(path, map_location=dev, weights_only=False)
        if args.fleet:
            check_fleet(ck, fmeta, path)
        return ck["model"]

    def peer_snapshots():
        """The newest --league-recent snapshots of every run named in --league-peers-file (but this one)."""
        if not args.league_peers_file:
            return []
        try:
            with open(args.league_peers_file) as f:
                peers = f.read().split()
        except OSError:
            return []
        out = []
        for peer in peers:
            d = os.path.join(args.runs_dir, peer, "ckpt")
            if os.path.realpath(d) != os.path.realpath(ckpt_dir):
                out += sorted(glob.glob(os.path.join(d, "snap_*.pt")))[-args.league_recent:]
        return out

    def fleet_compatible(paths):
        out = []
        for p in paths:
            if p not in fleet_ok:
                try:
                    check_fleet(torch.load(p, map_location="cpu", weights_only=False), fmeta, p)
                    fleet_ok[p] = True
                except SystemExit as e:
                    print(f"league: skipping {p}: {e}", flush=True)
                    fleet_ok[p] = False
            if fleet_ok[p]:
                out.append(p)
        return out

    if fresh_fleet:
        # The warm start is the run's first snapshot: self-play history from the beginning.
        snapshot()
        checkpoint()
    elif forking:
        checkpoint()  # the linked snapshots now have their latest.pt: a restart resumes the fork

    def shaping_now():
        return lerp_schedule(samples, args.shaping_start, args.shaping_end, args.shaping, args.shaping_final)

    def teach_now():
        if args.teach <= 0 or args.teach_end <= args.teach_start:
            return max(0.0, args.teach)
        return lerp_schedule(samples, args.teach_start, args.teach_end, args.teach, 0.0)

    def to_dev(x):
        return torch.from_numpy(np.ascontiguousarray(x)).to(dev, copy=True)

    imit = None
    if args.imitate and args.imitate_coef > 0:
        z = np.load(args.imitate)
        if z["obs"].shape[1] != pool.obs_dim or int(z["pointers"]) != spec["heads"][2] * spec["heads"][3]:
            raise SystemExit(f"{args.imitate} does not match the observation / action layout")
        # Kept in (pinned) host memory, a minibatch is uploaded at a time: 3.3 KB per sample.
        imit = {k: torch.from_numpy(z[k]) for k in ("obs", "move", "btn", "pointer_bits", "weight")}
        if dev.type == "cuda":
            imit = {k: v.pin_memory() for k, v in imit.items()}
        print(f"imitating {len(imit['btn'])} player samples from {args.imitate}, coef {args.imitate_coef}", flush=True)
    bit_shifts = torch.arange(7, -1, -1, device=dev, dtype=torch.uint8)

    def imitation_loss():
        """Weighted negative log-likelihood of a random batch of player samples, and the button accuracy."""
        j = torch.randint(len(imit["btn"]), (args.imitate_batch,))
        g = {k: v[j].to(dev, non_blocking=True) for k, v in imit.items()}
        n_anchor, n_off = spec["heads"][2], spec["heads"][3]
        ok = ((g["pointer_bits"].unsqueeze(-1) >> bit_shifts) & 1).flatten(1)[:, : n_anchor * n_off].bool().view(-1, n_anchor, n_off)
        lm, lb, lp, best = policy.imitation_logp(g["obs"].float(), g["move"], g["btn"], ok)
        w = g["weight"]
        nll = -(w * (lm + lb + lp)).sum() / w.sum().clamp(min=1e-6)
        return nll, (best[:, 1] == g["btn"]).float().mean()

    T = args.rollout
    D = pool.obs_dim
    cuda = dev.type == "cuda"
    obs_buf = torch.zeros((T, N, D), device=dev)
    act_buf = torch.zeros((T, N, 4), dtype=torch.long, device=dev)
    logp_buf = torch.zeros((T, N), device=dev)
    val_buf = torch.zeros((T, N), device=dev)
    lockstep = not args.infer_workers or args.infer_workers >= args.workers
    # Actions, log-probs and values are collected on the CPU and uploaded once per rollout: small
    # synchronous copies are slow under WSL. Observations too when workers step at different times
    # or the update overlaps the next rollout (pinned, T*N*D*4 bytes, ~210 MB of laptop RAM); in
    # lockstep they go straight from the actor's input buffer into obs_buf on the GPU.
    obs_host = None if lockstep and not args.overlap_update else torch.zeros((T, N, D), pin_memory=cuda)
    obs_host_np = obs_host.numpy() if obs_host is not None else None
    act_host = np.zeros((T, N, 4), np.int64)
    logp_host = np.zeros((T, N), np.float32)
    val_host = np.zeros((T, N), np.float32)
    out_host = torch.zeros((N, 6), pin_memory=cuda)
    ext_host = torch.zeros((N, 4), dtype=torch.long, pin_memory=cuda)
    rew_np = np.zeros((T, N), np.float32)
    done_np = np.zeros((T, N), np.float32)
    # Rollouts use a copy of the policy, so the next rollout can run while the update changes `policy`
    # (one update of policy lag; the stored behaviour log-probs keep the PPO ratio exact).
    actor_net = PoolNet(spec).to(dev)
    actor_net.load_state_dict(policy.state_dict())
    actor_net.eval()
    actor = GraphedActor(actor_net, N, D, dev, all_sizes=not lockstep)
    opp_actor = GraphedActor(opp_net, N, D, dev, all_sizes=not lockstep)
    # --overlap-update runs the update in a helper thread on its own CUDA stream. PyTorch caches GPU
    # memory per stream, so that costs extra VRAM; the default sequential update stays on the main one.
    update_stream = torch.cuda.Stream() if cuda and args.overlap_update else None
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=1) if args.overlap_update else None

    def ppo_update(b_obs, b_act, b_logp, b_adv, b_ret, ent_coef, btn_coef, teach_coef):
        """One PPO update (with --overlap-update in the helper thread, on its own CUDA stream)."""
        t_start_upd = clock()
        with torch.cuda.stream(update_stream) if update_stream is not None else contextlib.nullcontext():
            policy.train()
            B = b_obs.shape[0]
            chunks = max(1, round(B / args.minibatch))
            acc = torch.zeros(11, device=dev)
            acc_heads = torch.zeros(4, device=dev)
            n_mb = 0
            stopped_early = False
            for epoch in range(args.epochs):
                kl_epoch = torch.zeros((), device=dev)
                k = 0
                for idx in torch.randperm(B, device=dev).chunk(chunks):
                    o_mb = b_obs[idx]
                    logp, ents, v, lps = policy.evaluate(o_mb, b_act[idx], head_logp=True)
                    ratio = torch.exp(logp - b_logp[idx])
                    a_mb = b_adv[idx]
                    a_mb = (a_mb - a_mb.mean()) / (a_mb.std() + 1e-8)
                    pg = -torch.min(ratio * a_mb, ratio.clamp(1 - args.clip, 1 + args.clip) * a_mb).mean()
                    vloss = 0.5 * (v - b_ret[idx]).pow(2).mean()
                    ent = ents.sum(-1).mean()
                    # Enemy off screen, located recently: where --teach pulls towards right click on it (always logged).
                    if args.teach_low > 0:
                        off = ((o_mb[:, BELIEF_FLAG] > 0.5) & (o_mb[:, SIGHT_AGE] <= args.teach_age) & (o_mb[:, LAST_HP] > 0)
                               & (o_mb[:, LAST_HP] < args.teach_low)).float()
                    else:
                        off = ((o_mb[:, BELIEF_FLAG] > 0.5) & (o_mb[:, BELIEF_AGE] <= args.teach_age) & (o_mb[:, BELIEF_DRONES] < 0.5)).float()
                    if teach_coef > 0:
                        # The button entropy bonus would fight the teacher there and, to keep the average up,
                        # randomise the other states: while teaching it only covers (and measures) the rest.
                        rest = 1 - off
                        btn_ent = (ents[:, 1] * rest).sum() / rest.sum().clamp(min=1)
                    else:
                        btn_ent = ents[:, 1].mean()
                    loss = pg + args.vf * vloss - ent_coef * ent - btn_coef * btn_ent
                    if teach_coef > 0:
                        loss = loss - teach_coef * ((lps[1][:, BTN_RIGHT] + lps[2][:, ANCHOR_ENEMY]) * off).mean()
                    if imit is not None:
                        imit_nll, imit_btn = imitation_loss()
                        loss = loss + args.imitate_coef * imit_nll
                    else:
                        imit_nll = imit_btn = torch.zeros((), device=dev)
                    opt.zero_grad(set_to_none=True)
                    loss.backward()
                    gn = torch.nn.utils.clip_grad_norm_(policy.parameters(), args.max_grad)
                    opt.step()
                    with torch.no_grad():
                        kl = ((ratio - 1) - torch.log(ratio)).mean()
                        clipfrac = ((ratio - 1).abs() > args.clip).float().mean()
                        p_right = (lps[1][:, BTN_RIGHT].exp() * off).sum() / off.sum().clamp(min=1)
                        acc += torch.stack([pg.detach(), vloss.detach(), ent.detach(), kl, clipfrac, gn.detach(), off.mean(), p_right,
                                            btn_ent.detach(), imit_nll.detach(), imit_btn])
                        acc_heads += ents.detach().mean(0)
                        kl_epoch += kl
                    n_mb += 1
                    k += 1
                if (kl_epoch / k).item() > args.target_kl:
                    stopped_early = True
                    break
            st = (acc / max(n_mb, 1)).tolist()
            heads = (acc_heads / max(n_mb, 1)).tolist()
        return st, heads, stopped_early, clock() - t_start_upd

    cur_opp = sampler.sample(N)
    next_opp = sampler.sample(N)
    if args.fleet:
        if not 0 <= args.fleet_ovo_drill <= 1:
            raise SystemExit("--fleet-ovo-drill must be in [0,1]")
        drill_rng = np.random.default_rng(args.seed + 53007)
        drill_ids = [i for i, r in enumerate(roster) if r['name'] in
                     ('drone-hi:Overlord', 'retreat-drone:Overlord', 'corner-drone:Overlord')]
        if args.fleet_ovo_drill and len(drill_ids) != 3:
            raise SystemExit("OL drill needs all three scripted Overlord scenarios")
        # Its own stream, so that the OL drill draws exactly as before when the drone lanes are off.
        ambush_rng = np.random.default_rng([args.seed, 29112026])
        ambush_ids = [i for i, r in enumerate(roster) if r["name"] in AMBUSH_TRAIN]
        sh_rng = np.random.default_rng([args.seed, 5122026])
        use_drill = bool(args.fleet_ovo_drill or args.fleet_ambush_drill or args.fleet_sh_repel)

        def drill(opp, cls):
            if cls != 0 or roster[opp]['ctrl'] == 'external':
                return opp
            if args.fleet_sh_repel and sh_rng.random() < args.fleet_sh_repel:
                return sh_replay_ids[0]
            if args.fleet_ambush_drill and ambush_rng.random() < args.fleet_ambush_drill:
                return int(ambush_rng.choice(ambush_ids))
            if args.fleet_ovo_drill and drill_rng.random() < args.fleet_ovo_drill:
                return int(drill_rng.choice(drill_ids))
            return opp
        # Learner and self-play opponent class of every env's current and next episode.
        cur_cls0, next_cls0 = learner_cls.sample(N), learner_cls.sample(N)
        cur_cls1, next_cls1 = opp_cls.sample(N), opp_cls.sample(N)
        if use_drill:
            for e in range(N):
                cur_opp[e] = drill(cur_opp[e], cur_cls0[e])
                next_opp[e] = drill(next_opp[e], next_cls0[e])
        res = pool.reset(cur_opp, shaping_now(), args.max_ticks, cur_cls0, cur_cls1)
    else:
        res = pool.reset(cur_opp, shaping_now(), args.max_ticks)
    obs_np = pool.obs
    W, E = pool.W, pool.E
    # Self-play envs whose opponent the frozen net drives: global env ids and opponent obs, per worker.
    ext_by_worker = [(res["ext_idx"][res["ext_idx"] // E == w], res["ext_obs"][res["ext_idx"] // E == w]) for w in range(W)]
    sel = selectors.DefaultSelector()
    for w in range(W):
        sel.register(pool.stdout(w), selectors.EVENT_READ, w)
    infer_k = W if lockstep else args.infer_workers

    def act_for(ws, steps):
        """Actions for every env of workers `ws` (each at its own rollout step); sends them their step."""
        ws = sorted(ws)
        env_ids = np.concatenate([np.arange(w * E, (w + 1) * E) for w in ws])
        n = len(env_ids)
        x = obs_np[env_ids]
        # Queue both forward passes and both downloads, then wait once.
        a, logp, v = actor.enqueue(x)
        if obs_host is None:  # lockstep: all envs, in order, at the same step
            obs_buf[steps[ws[0]]].copy_(actor.static[:n])
        out_host[:n].copy_(torch.cat([a.float(), logp[:, None], v[:, None]], 1), non_blocking=True)
        ext_ids = np.concatenate([ext_by_worker[w][0] for w in ws])
        m = len(ext_ids)
        if m:
            ext_host[:m].copy_(opp_actor.enqueue(np.concatenate([ext_by_worker[w][1] for w in ws]))[0], non_blocking=True)
        if cuda:
            torch.cuda.current_stream().synchronize()
        out = out_host[:n].numpy()
        ti = np.repeat(steps[ws], E)
        if obs_host is not None:
            obs_host_np[ti, env_ids] = x
        act_host[ti, env_ids] = out[:, :4]
        logp_host[ti, env_ids] = out[:, 4]
        val_host[ti, env_ids] = out[:, 5]
        a0 = out[:, :4].astype(np.int32)
        a1 = np.zeros((n, 4), np.int32)
        if m:
            slot = {w: k for k, w in enumerate(ws)}
            pos = np.array([slot[g // E] * E + g % E for g in ext_ids])
            a1[pos] = ext_host[:m].numpy()
        shaping = shaping_now()
        for k, w in enumerate(ws):
            if args.fleet:
                sl = slice(w * E, (w + 1) * E)
                pool.send_step(w, a0[k * E:(k + 1) * E], a1[k * E:(k + 1) * E], next_opp[sl], shaping, args.max_ticks,
                               next_cls0[sl], next_cls1[sl])
            else:
                pool.send_step(w, a0[k * E:(k + 1) * E], a1[k * E:(k + 1) * E], next_opp[w * E:(w + 1) * E], shaping, args.max_ticks)

    groups = sorted({r["group"] for r in roster})
    recent = {g: collections.deque(maxlen=300) for g in groups}
    recent_ticks = collections.deque(maxlen=500)
    clock = time.perf_counter
    last_save = clock()
    next_snapshot = (samples // args.snapshot_every + 1) * args.snapshot_every
    next_ema = (samples // args.ema_every + 1) * args.ema_every
    log_f = open(os.path.join(run_dir, "log.jsonl"), "a")
    opp_name = "latest"  # what drives the self-play opponents now (episodes.csv)
    fleet_mismatch = 0
    if args.fleet:
        ep_path = os.path.join(run_dir, "episodes.csv")
        ep_new = not os.path.exists(ep_path)
        ep_f = open(ep_path, "a")
        if ep_new:
            ep_f.write("samples,update,learner,opponent,opp_class,opp_policy,outcome,ticks,dealt,taken,hp0,hp1\n")
    t_start = clock()
    samples_at_start = samples

    pending = None  # the update running in the helper thread, with what its bookkeeping needs
    t_cycle = clock()
    while True:
        # In fleet mode, count the completed rollout waiting to be booked below before scheduling another.
        booked = int(args.fleet and pending is not None)
        go = (samples + (pending["B"] if booked else 0) < args.total and not stop["flag"]
              and not (args.max_updates and updates + booked >= args.max_updates))
        t_roll = t_act = t_env = 0.0
        episodes = 0
        if go:
            if (not args.fleet or args.selfplay_frac > 0) and not sampler.selfplay and samples >= args.selfplay_after and glob.glob(args.exploit or os.path.join(ckpt_dir, "snap_*.pt")):
                sampler.selfplay = True
                if args.exploit:
                    opp_net.load_state_dict(torch.load(league.pick_newest(args.exploit), map_location=dev, weights_only=False)["model"])
            t0 = clock()
            # Every worker runs its own T steps: whenever at least `infer_k` workers are waiting (or no
            # worker is still stepping), they get actions in one batched forward pass and step again.
            steps = np.zeros(W, np.int64)
            waiting = list(range(W))
            stepping = 0
            while waiting or stepping:
                if waiting and (len(waiting) >= infer_k or stepping == 0):
                    ta = clock()
                    act_for(waiting, steps)
                    stepping += len(waiting)
                    waiting = []
                    t_act += clock() - ta
                tb = clock()
                ready = [key.data for key, _ in sel.select()]
                t_env += clock() - tb
                for w in ready:
                    r = pool.recv_one(w)
                    stepping -= 1
                    t = steps[w]
                    sl = slice(w * E, (w + 1) * E)
                    rew_np[t, sl] = pool.rew[sl]
                    done_np[t, sl] = pool.done[sl] > 0
                    if args.fleet:
                        fstats.samples += np.bincount(cur_cls0[sl], minlength=len(cls_names))
                    if len(r["trunc_idx"]):
                        vt = actor_net.values(to_dev(r["trunc_obs"])).cpu().numpy()
                        rew_np[t, r["trunc_idx"]] += args.gamma * vt
                    for info in r["infos"]:
                        env = info["env"]
                        opp = int(cur_opp[env])
                        sampler.record(opp, info["outcome"])
                        external = roster[opp]["ctrl"] == "external"
                        if external:
                            league.record(info["outcome"])
                        recent[roster[opp]["group"]].append(info["outcome"])
                        recent_ticks.append(info["ticks"])
                        if args.fleet:
                            c0, c1 = info["cls0"], info["cls1"]
                            # The worker reports what it actually spawned; it must be what was sent.
                            if c0 != cur_cls0[env] or c1 != (cur_cls1[env] if external else -1) or info["opp"] != opp:
                                fleet_mismatch += 1
                            fstats.record(c0, c1, info["outcome"])
                            ep_f.write(f"{samples},{updates},{cls_names[c0]},{roster[opp]['name']},{cls_names[c1] if c1 >= 0 else ''},"
                                       f"{opp_name if external else ''},{info['outcome']},{info['ticks']},{info['dealt']:.0f},"
                                       f"{info['taken']:.0f},{info['hp0']:.3f},{info['hp1']:.3f}\n")
                            cur_cls0[env], cur_cls1[env] = next_cls0[env], next_cls1[env]
                            next_cls0[env], next_cls1[env] = learner_cls.sample(1)[0], opp_cls.sample(1)[0]
                        cur_opp[env] = next_opp[env]
                        next_opp[env] = sampler.sample(1)[0]
                        if args.fleet and use_drill:
                            next_opp[env] = drill(next_opp[env], next_cls0[env])
                        episodes += 1
                    ext_by_worker[w] = (r["ext_idx"], r["ext_obs"])
                    steps[w] += 1
                    if steps[w] < T:
                        waiting.append(w)
            t_roll = clock() - t0

        if pending is not None:
            t_wait = clock()
            st, heads, stopped_early, t_upd = pending["future"].result()
            t_wait = clock() - t_wait
            if args.btn_ent_target > 0:
                # multiplicative steps: from 0 to the cap in ~70 updates, back down as fast once above target
                if st[8] < args.btn_ent_target:
                    btn_coef = min(args.btn_ent_max, max(btn_coef, 1e-4) * 1.1)
                else:
                    btn_coef = btn_coef / 1.1 if btn_coef > 1e-4 else 0.0
            B = pending["B"]
            samples += B
            updates += 1
            if ema is not None:
                # The update is complete here (its results were read back), and the next one starts further down.
                decay = float(np.exp(-B / args.ema_samples))
                with torch.no_grad():
                    for k, v in policy.state_dict().items():
                        ema[k].mul_(decay).add_(v, alpha=1.0 - decay)

            if updates % args.opp_refresh == 0 and args.exploit:
                if glob.glob(args.exploit):
                    opp_net.load_state_dict(torch.load(league.pick_newest(args.exploit), map_location=dev, weights_only=False)["model"])
            elif updates % args.opp_refresh == 0 and (not args.fleet or args.selfplay_frac > 0):
                snaps = sorted(glob.glob(os.path.join(ckpt_dir, "snap_*.pt")))
                if args.league:
                    if args.fleet:
                        # --league-ema: the run's own history is its weight EMA instead of the noisy raw snapshots.
                        own = (sorted(glob.glob(os.path.join(ckpt_dir, "ema_*.pt"))) if args.league_ema else snaps)[-args.league_recent:]
                        if args.fleet_keep_init and snaps and snaps[0] not in own:
                            own = [snaps[0]] + own
                        snaps = own + (fleet_compatible(sorted(glob.glob(args.league_glob))) if args.league_glob else [])
                        snaps += fleet_compatible(peer_snapshots())
                    else:
                        snaps = snaps[-args.league_recent:] + (sorted(glob.glob(args.league_glob)) if args.league_glob else [])
                    if args.league_anchor and random.random() < args.league_anchor_share:
                        league.current = args.league_anchor
                        opp_net.load_state_dict(load_opp(args.league_anchor))
                        opp_name = league.key(args.league_anchor)
                    elif snaps and random.random() >= args.league_latest:
                        opp_net.load_state_dict(load_opp(league.pick(snaps)))
                        opp_name = league.key(league.current)
                    else:
                        league.current = None
                        opp_net.load_state_dict(policy.state_dict())
                        opp_name = "latest"
                elif snaps and random.random() < 0.5:
                    pick = random.choice(snaps)
                    opp_net.load_state_dict(load_opp(pick))
                    opp_name = league.key(pick)
                else:
                    opp_net.load_state_dict(policy.state_dict())
                    opp_name = "latest"

            teach_used = pending["teach"]
            lr_used = pending["lr"]
            with torch.no_grad():
                b_ret, b_val = pending["b_ret"], pending["b_val"]
                var_y = b_ret.var()
                ev = (1 - (b_ret - b_val).var() / var_y).item() if var_y > 0 else 0.0
            pending = None
            win = {g: round(float(np.mean([o > 0 for o in d])), 3) for g, d in recent.items() if d}
            loss_rate = {g: round(float(np.mean([o < 0 for o in d])), 3) for g, d in recent.items() if d}
            now = clock()
            cycle, t_cycle = now - t_cycle, now
            elapsed = now - t_start
            rec = {
                "time": round(time.time(), 1), "update": updates, "samples": samples,
                "sps": round(B / max(cycle, 1e-6)), "sps_avg": round((samples - samples_at_start) / max(elapsed, 1e-6)),
                "roll_s": round(t_roll, 2), "upd_s": round(t_upd, 2), "wait_s": round(t_wait, 2), "act_s": round(t_act, 2),
                "env_s": round(t_env, 2),
                "pg": round(st[0], 4), "vf": round(st[1], 4), "ent": round(st[2], 3), "ent_heads": [round(x, 3) for x in heads],
                "kl": round(st[3], 4), "clip": round(st[4], 3), "gn": round(st[5], 3), "ev": round(ev, 3), "early_stop": stopped_early,
                "episodes": episodes, "ep_ticks": round(float(np.mean(recent_ticks))) if recent_ticks else 0,
                "win": win, "loss": loss_rate, "shaping": round(shaping_now(), 3), "ent_coef": round(ent_coef, 4),
                "btn_coef": round(btn_coef, 5), "selfplay": sampler.selfplay,
                "teach": round(teach_used, 4), "off_frac": round(st[6], 3), "p_right_off": round(st[7], 3),
                "btn_ent": round(st[8], 3), "lr": float(f"{lr_used:.4g}"),
            }
            if imit is not None:
                rec["imit_nll"] = round(st[9], 3)
                rec["imit_btn_acc"] = round(st[10], 3)
            if args.fleet:
                rec["opp_policy"] = opp_name
                if fleet_mismatch:
                    # Episodes not played with the requested classes: a worker / protocol bug, stop (with a checkpoint).
                    rec["fleet_mismatch"] = fleet_mismatch
                    print(f"fleet: {fleet_mismatch} episodes played other classes than requested, stopping", flush=True)
                    stop["flag"] = True
                if updates % args.fleet_log_every == 0 or updates == 1:
                    rec["fleet"] = fstats.compact()
                ep_f.flush()
            log_f.write(json.dumps(rec) + "\n")
            log_f.flush()
            if updates % 10 == 1:
                print(f"u{updates} {samples / 1e6:.2f}M sps={rec['sps']} roll={t_roll:.2f}s upd={t_upd:.2f}s wait={t_wait:.2f}s "
                      f"ent={rec['ent']} kl={rec['kl']} ev={rec['ev']} ep_ticks={rec['ep_ticks']} "
                      f"p_right_off={rec['p_right_off']} teach={rec['teach']} win={win}", flush=True)
                order = np.argsort(sampler.ema)
                hardest = [(roster[i]["name"], round(float(sampler.ema[i]), 2), int(sampler.games[i])) for i in order[:8] if sampler.games[i] > 0]
                easiest = [(roster[i]["name"], round(float(sampler.ema[i]), 2), int(sampler.games[i])) for i in order[::-1][:5] if sampler.games[i] > 0]
                status = {**rec, "hardest": hardest, "easiest": easiest, "league_hardest": league.hardest(),
                          "league_opponent": os.path.basename(league.current) if league.current else "latest",
                          "elapsed_h": round(elapsed / 3600, 2)}
                if args.fleet:
                    status["fleet"] = fstats.table()
                with open(os.path.join(run_dir, "status.json.tmp"), "w") as f:
                    json.dump(status, f)
                os.replace(os.path.join(run_dir, "status.json.tmp"), os.path.join(run_dir, "status.json"))

            if samples >= next_snapshot:
                snapshot()
                next_snapshot += args.snapshot_every
            if ema is not None and samples >= next_ema:
                ema_snapshot()
                next_ema = (samples // args.ema_every + 1) * args.ema_every
            if clock() - last_save > args.save_min * 60:
                checkpoint()
                last_save = clock()
            if os.path.exists(os.path.join(run_dir, "STOP")):
                stop["flag"] = True
        if not go:
            break

        # Upload the rollout, compute GAE with the behaviour net, then start its update in the background.
        if obs_host is not None:
            obs_buf.copy_(obs_host, non_blocking=True)
        act_buf.copy_(torch.from_numpy(act_host))
        logp_buf.copy_(torch.from_numpy(logp_host))
        val_buf.copy_(torch.from_numpy(val_host))
        # GAE in numpy: a few hundred tiny GPU ops per rollout are slow under WSL.
        val_np = val_host
        next_v = actor_net.values(to_dev(obs_np)).cpu().numpy()
        adv_np = np.zeros((T, N), np.float32)
        gae = np.zeros(N, np.float32)
        for t in reversed(range(T)):
            nonterm = 1.0 - done_np[t]
            nv = next_v if t == T - 1 else val_np[t + 1]
            delta = rew_np[t] + args.gamma * nv * nonterm - val_np[t]
            gae = delta + args.gamma * args.lam * nonterm * gae
            adv_np[t] = gae
        adv = to_dev(adv_np)
        ret = adv + val_buf
        actor_net.load_state_dict(policy.state_dict())
        ent_coef = lerp_schedule(samples, 0, args.ent_anneal, args.ent, args.ent_final)
        teach_coef = teach_now()
        lr = apply_lr()
        batch = (obs_buf.reshape(T * N, D), act_buf.reshape(T * N, 4), logp_buf.reshape(-1), adv.reshape(-1), ret.reshape(-1),
                 ent_coef, btn_coef, teach_coef)
        if executor is not None:
            if update_stream is not None:
                update_stream.wait_stream(torch.cuda.current_stream())
            future = executor.submit(ppo_update, *batch)
        else:
            # Sequential: update now and act with the new weights (no policy lag).
            future = concurrent.futures.Future()
            future.set_result(ppo_update(*batch))
            actor_net.load_state_dict(policy.state_dict())
        pending = {"future": future, "B": T * N, "b_ret": ret.reshape(-1), "b_val": val_buf.reshape(-1), "teach": teach_coef, "lr": lr}

    if executor is not None:
        executor.shutdown()

    checkpoint()
    pool.close()
    log_f.close()
    if args.fleet:
        ep_f.close()
    print(f"stopped at {samples / 1e6:.1f}M samples, {updates} updates", flush=True)


if __name__ == "__main__":
    main()
