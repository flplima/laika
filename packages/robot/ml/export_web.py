"""Export a checkpoint for the sandbox: sim/policy/policy.json + policy.bin.

    uv run python export_web.py runs/balance/best.npz

The layout is the capoeira simulator's (sim/js/policy.js reads both): the
manifest lists each layer's shape and offset into the float32 blob, the
observation normaliser, the activation and the clip. It also writes
sim/policy/fixture.json — a handful of observations with the actions this
network gives them — which tools/check-policy.mjs replays through the
JavaScript reader to prove the port is exact.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import jax
import jax.numpy as jnp
import numpy as np

from env_mjx import ACT_DIM, OBS_DIM, ACTION_SCALE, RobotEnv
from train_nets import apply_mlp, apply_norm, load_checkpoint

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "sim" / "policy"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("checkpoint")
    parser.add_argument("--out", default=str(OUT))
    parser.add_argument("--samples", type=int, default=16)
    parser.add_argument("--urdf", default="", help="the body the checkpoint was trained on (default: the project's)")
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    params, norm, stats = load_checkpoint(args.checkpoint)
    layers, blobs, offset = [], [], 0
    for layer in params["actor"]:
        w = np.asarray(layer["w"], np.float32).T      # (out, in), row-major as policy.js expects
        b = np.asarray(layer["b"], np.float32)
        layers.append({"in": int(w.shape[1]), "out": int(w.shape[0]), "offset": offset})
        blobs += [w.ravel(), b]
        offset += w.size + b.size
    (out / "policy.bin").write_bytes(np.concatenate(blobs).tobytes())
    manifest = {
        "source": Path(args.checkpoint).as_posix(),
        "obs": OBS_DIM, "act": ACT_DIM,
        "network": "balance",
        "networks": {"balance": {
            "layers": layers,
            "mean": [float(x) for x in np.asarray(norm.mean)],
            "std": [float(x) for x in np.sqrt(np.asarray(norm.var) + 1e-8)],
            "training": stats,
        }},
        "activation": "elu", "clip": 10,
        "actionScale": [float(x) for x in np.asarray(ACTION_SCALE)],
        "controlHz": 100,
    }
    (out / "policy.json").write_text(json.dumps(manifest, separators=(",", ":")))

    # Parity fixture: real observations from the environment, and the actions the network gives them.
    env = RobotEnv(urdf=args.urdf or None)
    manifest["robot"] = env.robot                    # the sandbox refuses it on another body
    (out / "policy.json").write_text(json.dumps(manifest, separators=(",", ":")))
    reset = jax.jit(jax.vmap(env.reset))
    step = jax.jit(jax.vmap(lambda st, a: env.step(st, a, noise=False)))
    st = reset(jax.random.split(jax.random.PRNGKey(1), args.samples))
    samples = []
    for _ in range(3):
        obs = st.obs
        act = apply_mlp(params["actor"], apply_norm(norm, obs))
        for o, a in zip(np.asarray(obs), np.asarray(act)):
            samples.append({"obs": [float(x) for x in o], "action": [float(x) for x in a]})
        st, *_ = step(st, act)
    (out / "fixture.json").write_text(json.dumps(samples))
    size = sum(f.stat().st_size for f in out.iterdir())
    print(f"{offset} weights, {len(samples)} fixture samples, {size / 1e3:.1f} kB in {out}")


if __name__ == "__main__":
    main()
