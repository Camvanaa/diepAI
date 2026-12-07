"""PoolNet policy: per-entity MLP with masked max/mean pooling, self encoder, factorized action heads.

Action = (move, button, anchor, offset); the offset head is conditioned on the sampled anchor.
Fleet specs (env/src/fleet.ts) have x_dim > 0: a block of extra self features after the tokens, fed to
the self encoder together with the usual self features.
"""
import math

import torch
import torch.nn as nn
import torch.nn.functional as F


def mlp(*dims, last_act=True):
    layers = []
    for i in range(len(dims) - 1):
        layers.append(nn.Linear(dims[i], dims[i + 1]))
        if i < len(dims) - 2 or last_act:
            layers.append(nn.ReLU())
    return nn.Sequential(*layers)


class PoolNet(nn.Module):
    def __init__(self, spec, d_tok=128, d_self=128, d_ctx=32, d_hid=256):
        super().__init__()
        self.S = spec["s_dim"]
        self.T = spec["t_max"]
        self.F = spec["f_dim"]
        self.NT = spec["n_types"]
        self.X = spec.get("x_dim", 0)
        self.heads = list(spec["heads"])
        n_move, n_btn, n_anchor, n_off = self.heads
        self.self_enc = mlp(self.S + self.X, d_self, d_self)
        self.ctx = nn.Linear(d_self, d_ctx)
        self.tok = mlp(self.F + d_ctx, d_tok, d_tok)
        self.trunk = mlp(d_self + 2 * d_tok, d_hid, d_hid)
        self.move = nn.Linear(d_hid, n_move)
        self.btn = nn.Linear(d_hid, n_btn)
        self.anchor = nn.Linear(d_hid, n_anchor)
        self.offset = mlp(d_hid + n_anchor, 128, n_off, last_act=False)
        self.value = mlp(d_hid, 128, 1, last_act=False)
        for head in (self.move, self.btn, self.anchor, self.offset[-1]):
            nn.init.orthogonal_(head.weight, 0.01)
            nn.init.zeros_(head.bias)

    def trunk_features(self, obs):
        B = obs.shape[0]
        if self.X:
            end = self.S + self.T * self.F
            s = torch.cat([obs[:, :self.S], obs[:, end:]], -1)
            tok = obs[:, self.S:end].reshape(B, self.T, self.F)
        else:
            s = obs[:, :self.S]
            tok = obs[:, self.S:].view(B, self.T, self.F)
        mask = tok[..., :self.NT].sum(-1) > 0.5
        hs = self.self_enc(s)
        ctx = self.ctx(hs).unsqueeze(1).expand(B, self.T, -1)
        ht = self.tok(torch.cat([tok, ctx], -1))
        m = mask.unsqueeze(-1)
        mx = ht.masked_fill(~m, -1e9).max(1).values
        mx = torch.where(mask.any(1, keepdim=True), mx, torch.zeros_like(mx))
        mean = (ht * m).sum(1) / m.sum(1).clamp(min=1)
        return self.trunk(torch.cat([hs, mx, mean], -1))

    def _logits(self, h, anchor):
        n_anchor = self.heads[2]
        off = self.offset(torch.cat([h, F.one_hot(anchor, n_anchor).to(h.dtype)], -1))
        return off

    @staticmethod
    def _sample(logits):
        u = torch.rand_like(logits).clamp_(1e-9, 1 - 1e-9)
        return (logits - torch.log(-torch.log(u))).argmax(-1)

    @torch.no_grad()
    def act(self, obs, deterministic=False):
        h = self.trunk_features(obs)
        lm, lb, la = self.move(h), self.btn(h), self.anchor(h)
        pick = (lambda l: l.argmax(-1)) if deterministic else self._sample
        m, b, a = pick(lm), pick(lb), pick(la)
        lo = self._logits(h, a)
        o = pick(lo)
        logp = (F.log_softmax(lm, -1).gather(-1, m[:, None]) + F.log_softmax(lb, -1).gather(-1, b[:, None])
                + F.log_softmax(la, -1).gather(-1, a[:, None]) + F.log_softmax(lo, -1).gather(-1, o[:, None])).squeeze(-1)
        v = self.value(h).squeeze(-1)
        return torch.stack([m, b, a, o], -1), logp, v

    @torch.no_grad()
    def values(self, obs):
        return self.value(self.trunk_features(obs)).squeeze(-1)

    def evaluate(self, obs, actions, head_logp=False):
        """Log-prob of `actions`, per-head entropies and values; with head_logp also every head's log-softmax."""
        h = self.trunk_features(obs)
        m, b, a, o = actions.unbind(-1)
        logits = [self.move(h), self.btn(h), self.anchor(h), self._logits(h, a)]
        logp = torch.zeros(obs.shape[0], device=obs.device)
        ents = []
        lps = []
        for l, x in zip(logits, (m, b, a, o)):
            lp = F.log_softmax(l, -1)
            lps.append(lp)
            logp = logp + lp.gather(-1, x[:, None]).squeeze(-1)
            ents.append(-(lp.exp() * lp).sum(-1))
        v = self.value(h).squeeze(-1)
        if head_logp:
            return logp, torch.stack(ents, -1), v, lps
        return logp, torch.stack(ents, -1), v

    def imitation_logp(self, obs, move, btn, pointer_ok):
        """Log-probs of a player's move and button, and of putting the mouse where it was: the summed
        probability of every (anchor, offset) in pointer_ok (bool [B, n_anchor, n_offset], tools/player_data.py).
        Rows without any allowed pointer get 0 there. Also returns the logits' argmaxes (move, btn, anchor, offset)."""
        h = self.trunk_features(obs)
        B = obs.shape[0]
        n_anchor = self.heads[2]
        lm = F.log_softmax(self.move(h), -1)
        lb = F.log_softmax(self.btn(h), -1)
        la = F.log_softmax(self.anchor(h), -1)
        anchors = torch.arange(n_anchor, device=obs.device).repeat(B)
        lo = F.log_softmax(self._logits(h.repeat_interleave(n_anchor, 0), anchors), -1).view(B, n_anchor, -1)
        joint = (la.unsqueeze(-1) + lo).masked_fill(~pointer_ok, -1e9)
        has = pointer_ok.flatten(1).any(-1)
        lp = torch.where(has, torch.logsumexp(joint.flatten(1), -1), torch.zeros((), device=obs.device))
        a_best = la.argmax(-1)
        o_best = lo.gather(1, a_best[:, None, None].expand(-1, 1, lo.shape[-1])).squeeze(1).argmax(-1)
        best = torch.stack([lm.argmax(-1), lb.argmax(-1), a_best, o_best], -1)
        return lm.gather(-1, move[:, None]).squeeze(-1), lb.gather(-1, btn[:, None]).squeeze(-1), lp, best


LAYOUT_KEYS = ("s_dim", "t_max", "f_dim", "n_types")
# Initial probability of the fleet's left+right button relative to right click (OL: the same as right).
BOTH_INIT_RATIO = 0.25


def widen_state_dict(old, old_spec, net):
    """Weights of an Overlord-only checkpoint for a fleet PoolNet `net`: the new self inputs (x_dim)
    get zero input weights and the left+right button starts as a copy of right click with
    BOTH_INIT_RATIO of its probability. Greedy actions initially match the old policy; when sampling,
    both-button exploration adds some probability to the effective Overlord repel action."""
    new = net.state_dict()
    if old_spec is not None:
        for k in LAYOUT_KEYS:
            if old_spec[k] != getattr(net, {"s_dim": "S", "t_max": "T", "f_dim": "F", "n_types": "NT"}[k]):
                raise ValueError(f"checkpoint layout {k}={old_spec[k]} does not match")
        oh = list(old_spec["heads"])
        if oh[0] != net.heads[0] or oh[2:] != net.heads[2:] or oh[1] > net.heads[1]:
            raise ValueError(f"checkpoint heads {oh} cannot be widened to {net.heads}")
    out = {}
    for k, v in new.items():
        o = old[k]
        if o.shape == v.shape:
            out[k] = o.clone()
        elif k == "self_enc.0.weight" and o.shape[0] == v.shape[0] and o.shape[1] == net.S and v.shape[1] == net.S + net.X:
            w = torch.zeros_like(v)
            w[:, :net.S] = o
            out[k] = w
        elif k in ("btn.weight", "btn.bias") and o.shape[0] == 3 and v.shape[0] == 4 and o.shape[1:] == v.shape[1:]:
            w = torch.cat([o, o[2:3].clone()], 0)
            if k == "btn.bias":
                w[3] += math.log(BOTH_INIT_RATIO)
            out[k] = w
        else:
            raise ValueError(f"cannot widen {k}: {tuple(o.shape)} -> {tuple(v.shape)}")
    extra = set(old) - set(new)
    if extra:
        raise ValueError(f"unexpected tensors {sorted(extra)}")
    return out
