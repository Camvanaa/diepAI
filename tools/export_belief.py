"""Export a BeliefNet checkpoint (train/belief.py) to the DPOL container read by env/src/beliefnet.ts.

    .venv/bin/python tools/export_belief.py runs/belief/NAME.pt OUT.dbel
"""
import json
import os
import struct
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "train"))
import belief as B  # noqa: E402


def main():
    src, out = sys.argv[1:3]
    ck = torch.load(src)
    net = B.make_net(ck.get("arch", 1))
    net.load_state_dict(ck["state"])
    tensors, blobs, off = {}, [], 0
    for k, v in net.state_dict().items():
        a = v.detach().numpy().astype("<f4").ravel()
        tensors[k] = {"offset": off, "shape": list(v.shape)}
        blobs.append(a)
        off += a.size
    header = {"version": 1, "arch": "beliefnet", "source": os.path.basename(src), "tensors": tensors,
              "self_cols": B.SELF_COLS, "tok_cols": B.TOK_COLS, "n_tok": B.N_TOK, "k": net.k, "d_h": net.d_h, "net_arch": net.arch, "bases": getattr(net, "bases", None),
              "trained_on_players": bool(ck.get("human")), "updates": ck.get("updates")}
    h = json.dumps(header).encode()
    with open(out, "wb") as f:
        f.write(b"DPOL" + struct.pack("<I", len(h)) + h)
        f.write(np.concatenate(blobs).tobytes())
    print(f"{out}: {off} weights")


if __name__ == "__main__":
    main()
