"""The actor-critic for train_mjx.py: observation normaliser, MLPs, checkpoints.

Lifted from the capoeira simulator's trainer, minus PyTorch: checkpoints are
.npz files holding the same things its .pt files hold (actor, critic,
log_std, the normaliser's mean/var, stats), which export_web.py turns into
the policy.json + policy.bin the sandbox reads.
"""

from __future__ import annotations

from pathlib import Path
from typing import NamedTuple

import jax
import jax.numpy as jnp
import numpy as np

HIDDEN = (64, 64)   # small enough for a microcontroller: 34·64 + 64·64 + 64·7 ≈ 6.7k weights


class NormState(NamedTuple):
    mean: jax.Array
    var: jax.Array
    count: jax.Array


def init_norm(size: int) -> NormState:
    return NormState(mean=jnp.zeros(size, jnp.float32), var=jnp.ones(size, jnp.float32), count=jnp.full(size, 1e-4, jnp.float32))


def update_norm(norm: NormState, x: jax.Array) -> NormState:
    batch_mean, batch_var = jnp.mean(x, axis=0), jnp.var(x, axis=0)
    n = jnp.array(x.shape[0], jnp.float32)
    delta = batch_mean - norm.mean
    total = norm.count + n
    w_old, w_new = norm.count / total, n / total
    mean = norm.mean + delta * w_new
    var = norm.var * w_old + batch_var * w_new + (delta**2) * w_old * w_new
    return NormState(mean=mean, var=var, count=total)


def apply_norm(norm: NormState, x: jax.Array) -> jax.Array:
    return jnp.clip((x - norm.mean) / jnp.sqrt(norm.var + 1e-8), -10.0, 10.0)


def init_mlp(rng, in_size: int, out_size: int, hidden=HIDDEN, out_scale: float = 1.0) -> list[dict[str, jax.Array]]:
    sizes = [in_size, *hidden, out_size]
    keys = jax.random.split(rng, len(sizes) - 1)
    layers = []
    for i, (k, din, dout) in enumerate(zip(keys, sizes[:-1], sizes[1:])):
        bound = 1.0 / np.sqrt(din)
        kw, kb = jax.random.split(k)
        w = jax.random.uniform(kw, (din, dout), jnp.float32, minval=-bound, maxval=bound)
        b = jax.random.uniform(kb, (dout,), jnp.float32, minval=-bound, maxval=bound)
        if i == len(sizes) - 2 and out_scale != 1.0:
            w, b = w * out_scale, jnp.zeros_like(b)
        layers.append({"w": w, "b": b})
    return layers


def apply_mlp(layers: list[dict[str, jax.Array]], x: jax.Array) -> jax.Array:
    for layer in layers[:-1]:
        x = jax.nn.elu(x @ layer["w"] + layer["b"])
    last = layers[-1]
    return x @ last["w"] + last["b"]


def init_params(rng, obs_size: int, act_size: int, log_std: float = -1.0) -> dict:
    k_act, k_crit = jax.random.split(rng)
    return {
        "actor": init_mlp(k_act, obs_size, act_size, out_scale=0.01),
        "critic": init_mlp(k_crit, obs_size, 1, hidden=(256, 128)),
        "log_std": jnp.full((act_size,), log_std, jnp.float32),
    }


def gaussian_log_prob(mean, log_std, action):
    var = jnp.exp(log_std) ** 2
    return jnp.sum(-0.5 * ((action - mean) ** 2) / var - (log_std + 0.5 * jnp.log(2.0 * jnp.pi)), axis=-1)


def save_checkpoint(path: Path, params: dict, norm: NormState, stats: dict) -> None:
    import json

    arrays = {"log_std": np.asarray(params["log_std"]), "mean": np.asarray(norm.mean), "var": np.asarray(norm.var), "count": np.asarray(norm.count)}
    for net in ("actor", "critic"):
        for i, layer in enumerate(params[net]):
            arrays[f"{net}.{i}.w"] = np.asarray(layer["w"])
            arrays[f"{net}.{i}.b"] = np.asarray(layer["b"])
    np.savez(path, stats=json.dumps(stats), **arrays)


def load_checkpoint(path: str | Path, log_std: float | None = None) -> tuple[dict, NormState, dict]:
    import json

    z = np.load(path)
    nets = {}
    for net in ("actor", "critic"):
        layers = []
        for i in range(16):
            if f"{net}.{i}.w" not in z:
                break
            layers.append({"w": jnp.asarray(z[f"{net}.{i}.w"]), "b": jnp.asarray(z[f"{net}.{i}.b"])})
        nets[net] = layers
    params = {**nets, "log_std": jnp.asarray(z["log_std"]) if log_std is None else jnp.full_like(jnp.asarray(z["log_std"]), log_std)}
    norm = NormState(mean=jnp.asarray(z["mean"]), var=jnp.asarray(z["var"]), count=jnp.asarray(z["count"]))
    return params, norm, json.loads(str(z["stats"]))
