"""Pool of Node simulation workers (env/src/worker.ts) over binary pipes.

step()/reset() run every worker in lockstep (evaluation). Training drives workers one by one with
send_step()/recv_one() so a fast worker never waits for the slowest one (see ppo.py).

fleet=True starts the workers in fleet mode (env/src/fleet.ts): every reset/step also carries the
learner's and the self-play opponent's tank class per env, and infos report the classes played.

ambush=True adds the drone-lane Overlords to the workers' roster (env/src/roster.ts addAmbushScenarios);
otherwise they are never there, whatever the caller's environment says. episode_seeds=True (one env
per worker) reseeds every episode from the worker seed and its number, for paired evaluation."""
import fcntl
import json
import os
import subprocess

import numpy as np

CMD_STEP, CMD_RESET, CMD_QUIT = 1, 2, 3
F_SETPIPE_SZ = 1031  # Linux fcntl
PIPE_BYTES = 1 << 20  # default /proc/sys/fs/pipe-max-size
INFO_FIELDS = ("env", "opp", "outcome", "ticks", "dealt", "taken", "hp0", "hp1")
# Roster groups of the drone-lane Overlords: trained on (ppo.py --fleet-ambush-drill) and held out.
AMBUSH_GROUP, AMBUSH_HELDOUT_GROUP = "ambush", "ambush-x"
AMBUSH_TRAIN = ("ambush-push:Overlord", "ambush-feint:Overlord")
AMBUSH_HELDOUT = ("ambush-push-x:Overlord", "ambush-feint-x:Overlord")
# Seeds for evaluating the drone-lane course (evaluate.py --paired); --fleet-ambush-drill runs may not train on them.
AMBUSH_EVAL_SEEDS = (291129, 291130, 291131)


def _read_exact(f, view):
    got = 0
    n = len(view)
    while got < n:
        k = f.readinto(view[got:])
        if not k:
            raise EOFError("worker closed its pipe")
        got += k


def _write_all(f, data):
    view = memoryview(data)
    while len(view):
        k = f.write(view)
        view = view[k:]


class EnvPool:
    def __init__(self, n_workers, envs_per_worker, seed, node, script, log_dir=None, fleet=False, ambush=False, episode_seeds=False,
                 belief="", belief_sides="0"):
        """belief: a BeliefNet file (tools/export_belief.py) that replaces the hand-made enemy belief of the
        Overlord on belief_sides ("0" learner, "1" opponent, "01" both); see env/src/duel.ts."""
        self.W = n_workers
        self.E = envs_per_worker
        self.N = n_workers * envs_per_worker
        self.fleet = fleet
        self.procs = []
        for w in range(n_workers):
            env = dict(os.environ, N_ENVS=str(self.E), SEED=str(seed * 1000 + w + 1))
            for key in ("FLEET", "DUEL_AMBUSH", "DUEL_EPISODE_SEEDS", "BELIEF", "BELIEF_SIDES"):
                env.pop(key, None)
            if belief:
                env["BELIEF"] = os.path.abspath(belief)
                env["BELIEF_SIDES"] = belief_sides
            if fleet:
                env["FLEET"] = "1"
            if ambush:
                env["DUEL_AMBUSH"] = "1"
            if episode_seeds:
                env["DUEL_EPISODE_SEEDS"] = "1"
            if log_dir:
                os.makedirs(log_dir, exist_ok=True)
                stderr = open(os.path.join(log_dir, f"worker{w:02d}.log"), "ab")
            else:
                stderr = subprocess.DEVNULL
            p = subprocess.Popen([node, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, env=env, bufsize=0)
            # A reply is ~6.5 KB per env; with the default 64 KB pipe a worker blocks mid-write and
            # every reply costs several reads and context switches.
            try:
                fcntl.fcntl(p.stdout.fileno(), F_SETPIPE_SZ, PIPE_BYTES)
            except OSError:
                pass
            self.procs.append(p)
        self.spec = None
        for p in self.procs:
            line = bytearray()
            while not line.endswith(b"\n"):
                ch = p.stdout.read(1)
                if not ch:
                    raise EOFError("worker exited during handshake")
                line += ch
            spec = json.loads(line)
            if self.spec is None:
                self.spec = spec
        if bool(belief) != ("belief" in self.spec):
            self.close()
            raise SystemExit(f"{script} has no learned enemy position (rebuild env/out/worker.js)" if belief else "worker unexpectedly uses a learned belief")
        self.obs_dim = self.spec["obs_dim"]
        self.roster = self.spec["roster"]
        if fleet != ("fleet" in self.spec):
            raise RuntimeError(f"{script} does not support fleet mode (rebuild env/out/worker.js)" if fleet else "worker unexpectedly in fleet mode")
        lanes = tuple(r["name"] for r in self.roster if r["group"] in (AMBUSH_GROUP, AMBUSH_HELDOUT_GROUP))
        if lanes != (AMBUSH_TRAIN + AMBUSH_HELDOUT if ambush else ()):
            self.close()
            raise SystemExit(f"{script} has no drone-lane Overlords (stage a build with: node env/build.mjs OUT_DIR)" if ambush
                             else f"{script} unexpectedly has drone-lane Overlords")
        self.info_ints = self.spec.get("info_ints", 8)
        self.catalog = self.spec["fleet"]["catalog"] if fleet else []
        flag_bytes = (2 * self.E + 3) & ~3
        self.flags_at = 16 + 8 * self.E
        self.obs_at = self.flags_at + flag_bytes
        self.fixed_bytes = self.obs_at + 4 * self.E * self.obs_dim
        self.block_floats = 1 + self.obs_dim
        self.fixed = [np.empty(self.fixed_bytes, np.uint8) for _ in range(n_workers)]
        self.obs = np.empty((self.N, self.obs_dim), np.float32)
        self.rew = np.empty(self.N, np.float32)
        self.done = np.empty(self.N, np.uint8)
        self.ext = np.empty(self.N, bool)

    def _send(self, w, cmd, shaping, max_ticks, payload):
        header = np.array([cmd, int(round(shaping * 1000)), max_ticks, 0], np.int32)
        _write_all(self.procs[w].stdin, header.tobytes() + payload.tobytes())

    def recv_one(self, w):
        """Reads worker w's reply to a step or reset. Its slice of obs/rew/done/ext is updated in place;
        returns the variable parts with global env ids."""
        E = self.E
        p = self.procs[w]
        buf = self.fixed[w]
        _read_exact(p.stdout, memoryview(buf))
        n_ext, n_trunc, n_info, _ = buf[:16].view(np.int32)
        sl = slice(w * E, (w + 1) * E)
        self.rew[sl] = buf[16:16 + 4 * E].view(np.float32)
        self.done[sl] = buf[self.flags_at:self.flags_at + E]
        self.ext[sl] = buf[self.flags_at + E:self.flags_at + 2 * E] > 0
        self.obs[sl] = buf[self.obs_at:].view(np.float32).reshape(E, self.obs_dim)
        empty_ids = np.zeros(0, np.int64)
        empty_obs = np.zeros((0, self.obs_dim), np.float32)
        out = {"ext_idx": empty_ids, "ext_obs": empty_obs, "trunc_idx": empty_ids, "trunc_obs": empty_obs, "infos": []}
        var_bytes = 4 * self.block_floats * (n_ext + n_trunc) + 4 * self.info_ints * n_info
        if var_bytes:
            extra = np.empty(var_bytes, np.uint8)
            _read_exact(p.stdout, memoryview(extra))
            blocks = extra[:4 * self.block_floats * (n_ext + n_trunc)].view(np.float32).reshape(-1, self.block_floats)
            ids = blocks[:, 0].view(np.int32).astype(np.int64) + w * E
            out["ext_idx"], out["ext_obs"] = ids[:n_ext], blocks[:n_ext, 1:]
            out["trunc_idx"], out["trunc_obs"] = ids[n_ext:], blocks[n_ext:, 1:]
            recs = extra[4 * self.block_floats * (n_ext + n_trunc):].view(np.int32).reshape(-1, self.info_ints)
            for r in recs:
                f = r[4:8].view(np.float32)
                info = {"env": int(r[0]) + w * E, "opp": int(r[1]), "outcome": int(r[2]), "ticks": int(r[3]),
                        "dealt": float(f[0]), "taken": float(f[1]), "hp0": float(f[2]), "hp1": float(f[3])}
                if self.fleet:
                    info["cls0"], info["cls1"] = int(r[8]), int(r[9])
                out["infos"].append(info)
        return out

    def _recv(self):
        parts = [self.recv_one(w) for w in range(self.W)]
        return {
            "obs": self.obs, "rew": self.rew, "done": self.done, "ext": self.ext,
            "ext_idx": np.concatenate([r["ext_idx"] for r in parts]),
            "ext_obs": np.concatenate([r["ext_obs"] for r in parts]),
            "trunc_idx": np.concatenate([r["trunc_idx"] for r in parts]),
            "trunc_obs": np.concatenate([r["trunc_obs"] for r in parts]),
            "infos": [i for r in parts for i in r["infos"]],
        }

    def _step_msg(self, n, act0, act1, next_opp, next_cls0, next_cls1):
        msg = np.empty((n, 11 if self.fleet else 9), np.int32)
        msg[:, 0:4] = act0
        msg[:, 4:8] = act1
        msg[:, 8] = next_opp
        if self.fleet:
            msg[:, 9] = next_cls0
            msg[:, 10] = next_cls1
        return msg

    def send_step(self, w, act0, act1, next_opp, shaping=1.0, max_ticks=0, next_cls0=None, next_cls1=None):
        """Sends one step to worker w only; act0/act1 (E, 4) and next_opp (E,) are its envs' rows
        (fleet: next_cls0/next_cls1 (E,) the classes of the envs' next episodes)."""
        self._send(w, CMD_STEP, shaping, max_ticks, self._step_msg(self.E, act0, act1, next_opp, next_cls0, next_cls1))

    def stdout(self, w):
        return self.procs[w].stdout

    def reset(self, opp, shaping=1.0, max_ticks=0, cls0=None, cls1=None):
        opp = np.asarray(opp, np.int32).reshape(self.W, self.E)
        if self.fleet:
            opp = np.stack([opp, np.asarray(cls0, np.int32).reshape(self.W, self.E), np.asarray(cls1, np.int32).reshape(self.W, self.E)], -1)
            opp = opp.reshape(self.W, self.E * 3)
        for w in range(self.W):
            self._send(w, CMD_RESET, shaping, max_ticks, opp[w])
        return self._recv()

    def step(self, act0, act1, next_opp, shaping=1.0, max_ticks=0, next_cls0=None, next_cls1=None):
        msg = self._step_msg(self.N, act0, act1, next_opp, next_cls0, next_cls1)
        msg = msg.reshape(self.W, -1)
        for w in range(self.W):
            self._send(w, CMD_STEP, shaping, max_ticks, msg[w])
        return self._recv()

    def close(self):
        for w, p in enumerate(self.procs):
            try:
                self._send(w, CMD_QUIT, 0, 0, np.zeros(0, np.int32))
                p.stdin.close()
            except (BrokenPipeError, OSError, ValueError):
                pass
        for p in self.procs:
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                p.kill()
