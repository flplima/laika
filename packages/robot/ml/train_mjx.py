"""Train the balance-and-drive policy with PPO in pure JAX + MJX.

    uv run python train_mjx.py [--minutes 20] [--envs 2048] [--out runs/balance] [--init runs/old/last.npz]

The whole rollout (T steps across N environments), the GAE advantages and the
PPO minibatch updates run on the accelerator. The loop is the capoeira
simulator's train_mjx.py with the curriculum stripped out; the checkpoints
(best.npz, last.npz, log.jsonl) are what export_web.py and modal_train.py read.
"""

from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

import jax
import jax.numpy as jnp
import numpy as np
import optax

from env_mjx import RobotEnv
from train_nets import (NormState, apply_mlp, apply_norm, gaussian_log_prob, init_norm, init_params, load_checkpoint, save_checkpoint, update_norm)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--steps", type=float, default=100e6)
    parser.add_argument("--envs", type=int, default=0, help="parallel envs (default: 4096 on GPU, 32 on CPU)")
    parser.add_argument("--horizon", type=int, default=32)
    parser.add_argument("--minutes", type=float, default=20.0)
    parser.add_argument("--out", default="runs/balance")
    parser.add_argument("--init", help=".npz checkpoint to warm-start from")
    parser.add_argument("--lr", type=float, default=3e-4)
    parser.add_argument("--log-std", type=float, default=-0.5)
    parser.add_argument("--epochs", type=int, default=4)
    parser.add_argument("--minibatches", type=int, default=4)
    parser.add_argument("--cache-dir", default="", help="persistent JAX compilation cache")
    parser.add_argument("--impl", default="jax", choices=["jax", "warp"])
    parser.add_argument("--urdf", default="", help="body to train: a URDF path or file name in ../urdf (default: the project's)")
    args = parser.parse_args()

    cache_dir = args.cache_dir or os.environ.get("JAX_COMPILATION_CACHE_DIR", "")
    if cache_dir:
        Path(cache_dir).mkdir(parents=True, exist_ok=True)
        jax.config.update("jax_compilation_cache_dir", str(cache_dir))
        jax.config.update("jax_persistent_cache_min_entry_size_bytes", -1)
        jax.config.update("jax_persistent_cache_min_compile_time_secs", 0.5)

    on_gpu = any(d.platform == "gpu" for d in jax.devices())
    num_envs = args.envs if args.envs > 0 else (4096 if on_gpu else 32)
    horizon = args.horizon
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    env = RobotEnv(impl=args.impl, urdf=args.urdf or None)
    print(f"body: {env.robot} ({env.urdf.name}), leg slots {env.slots}, ride {env.ride_range}", flush=True)
    obs_size, act_size = env.obs_size, env.act_size

    rng = jax.random.PRNGKey(0)
    rng, k_init, k_envs = jax.random.split(rng, 3)
    if args.init:
        params, norm, _ = load_checkpoint(args.init, args.log_std)
    else:
        params = init_params(k_init, obs_size, act_size, log_std=args.log_std)
        norm = init_norm(obs_size)

    tx = optax.chain(optax.clip_by_global_norm(1.0), optax.scale_by_adam(), optax.scale(-1.0))
    opt_state = tx.init(params)

    v_reset = jax.jit(jax.vmap(env.reset))
    v_step = jax.vmap(env.step, in_axes=(0, 0))
    env_state = v_reset(jax.random.split(k_envs, num_envs))

    # 0.99: a fall one second ahead must still be visible (0.97^100 is 5 %).
    gamma, lam, clip_eps = 0.99, 0.95, 0.2
    batch_size = horizon * num_envs
    num_minibatches = min(args.minibatches, batch_size)
    minibatch_size = batch_size // num_minibatches

    @jax.jit
    def train_iteration(params, opt_state, norm, env_state, rng, lr):
        def rollout_step(carry, _):
            st, nrm, key = carry
            nrm = update_norm(nrm, st.obs)
            o_norm = apply_norm(nrm, st.obs)
            mean = apply_mlp(params["actor"], o_norm)
            val = jnp.squeeze(apply_mlp(params["critic"], o_norm), axis=-1)
            key, k_act = jax.random.split(key)
            action = mean + jax.random.normal(k_act, mean.shape) * jnp.exp(params["log_std"])
            logp = gaussian_log_prob(mean, params["log_std"], action)
            next_st, rew, term, trunc, info = v_step(st, action)
            done = term | trunc
            final_val = jnp.squeeze(apply_mlp(params["critic"], apply_norm(nrm, info["final_obs"])), axis=-1)
            boot = jnp.where(trunc & (~term), final_val, 0.0)
            return (next_st, nrm, key), (o_norm, action, logp, rew, done.astype(jnp.float32), val, boot, info)

        (env_state, norm, rng), traj = jax.lax.scan(rollout_step, (env_state, norm, rng), None, length=horizon)
        b_obs, b_act, b_logp, b_rew, b_done, b_val, b_boot, b_info = traj
        next_value = jnp.squeeze(apply_mlp(params["critic"], apply_norm(norm, env_state.obs)), axis=-1)

        def gae_step(carry, t_inputs):
            last_gae, following = carry
            rew_t, done_t, val_t, boot_t = t_inputs
            nonterminal = 1.0 - done_t
            delta = rew_t + gamma * (following * nonterminal + boot_t) - val_t
            gae = delta + gamma * lam * nonterminal * last_gae
            return (gae, val_t), gae

        _, advantages = jax.lax.scan(gae_step, (jnp.zeros(num_envs, jnp.float32), next_value), (b_rew, b_done, b_val, b_boot), reverse=True)
        returns = advantages + b_val
        flat_obs = b_obs.reshape((batch_size, obs_size))
        flat_act = b_act.reshape((batch_size, act_size))
        flat_logp = b_logp.reshape((batch_size,))
        flat_adv = advantages.reshape((batch_size,))
        flat_ret = returns.reshape((batch_size,))
        flat_adv = (flat_adv - jnp.mean(flat_adv)) / (jnp.std(flat_adv) + 1e-8)

        def epoch_step(carry, _):
            p, ost, key = carry
            key, k_perm = jax.random.split(key)
            perm = jax.random.permutation(k_perm, batch_size)[: num_minibatches * minibatch_size].reshape((num_minibatches, minibatch_size))

            def mb_step(p_ost, idx):
                p_cur, ost_cur = p_ost
                mb_o, mb_a, mb_lp, mb_adv, mb_ret = flat_obs[idx], flat_act[idx], flat_logp[idx], flat_adv[idx], flat_ret[idx]

                def loss_fn(prms):
                    mean = apply_mlp(prms["actor"], mb_o)
                    logp = gaussian_log_prob(mean, prms["log_std"], mb_a)
                    ratio = jnp.exp(logp - mb_lp)
                    p_loss = -jnp.mean(jnp.minimum(ratio * mb_adv, jnp.clip(ratio, 1.0 - clip_eps, 1.0 + clip_eps) * mb_adv))
                    val = jnp.squeeze(apply_mlp(prms["critic"], mb_o), axis=-1)
                    v_loss = jnp.mean((val - mb_ret) ** 2)
                    entropy = jnp.sum(prms["log_std"])
                    # The approximate KL to the rollout policy, for the adaptive learning rate.
                    kl = jnp.mean((ratio - 1.0) - (logp - mb_lp))
                    return p_loss + 0.5 * v_loss - 0.002 * entropy, kl

                (_, kl), grads = jax.value_and_grad(loss_fn, has_aux=True)(p_cur)
                updates, ost_next = tx.update(grads, ost_cur, p_cur)
                p_next = optax.apply_updates(p_cur, jax.tree.map(lambda u: u * lr, updates))
                return (p_next, ost_next), kl

            (p, ost), kls = jax.lax.scan(mb_step, (p, ost), perm)
            return (p, ost, key), jnp.mean(kls)

        (params, opt_state, rng), kls = jax.lax.scan(epoch_step, (params, opt_state, rng), None, length=args.epochs)
        metrics = {
            "reward": jnp.mean(b_rew),
            "track_v": jnp.mean(b_info["track_v"]), "track_w": jnp.mean(b_info["track_w"]),
            "track_h": jnp.mean(b_info["track_h"]), "level": jnp.mean(b_info["level"]), "station": jnp.mean(b_info["station"]),
            "done": b_done, "episode_steps": b_info["episode_steps"], "fell": b_info["fell"],
            "kl": kls[-1],
        }
        return params, opt_state, norm, env_state, rng, metrics

    total_steps, iteration, start = 0, 0, time.time()
    # Adaptive learning rate on the policy's KL step, as rsl_rl (and so Beni)
    # does: a run that found balance at a third of its time and wandered off
    # it afterwards was taking steps too large for the policy it had.
    lr_scale, desired_kl = 1.0, 0.01
    log = open(out / "log.jsonl", "a")
    best = -1e9
    finished: list[float] = []
    falls = 0.0
    while total_steps < args.steps and (time.time() - start) < args.minutes * 60:
        iteration += 1
        # The learning rate decays with the time budget, to a tenth by the end:
        # the second Modal run found balance at a third of its time and PPO
        # then wandered off it at full rate.
        elapsed = max(total_steps / args.steps, (time.time() - start) / (args.minutes * 60))
        frac = max(1.0 - 0.9 * elapsed, 0.1)
        params, opt_state, norm, env_state, rng, m = train_iteration(params, opt_state, norm, env_state, rng, jnp.array(args.lr * frac * lr_scale, jnp.float32))
        jax.block_until_ready(m["reward"])
        kl = float(m["kl"])
        if kl > desired_kl * 2.0:
            lr_scale = max(lr_scale / 1.5, 0.02)
        elif 0.0 < kl < desired_kl / 2.0:
            lr_scale = min(lr_scale * 1.5, 1.0)
        total_steps += batch_size
        done_np = np.asarray(m["done"]) > 0.5
        if np.any(done_np):
            finished.extend((np.asarray(m["episode_steps"])[done_np] * env.control_dt).tolist())
            finished = finished[-500:]
            falls = 0.9 * falls + 0.1 * float(np.mean(np.asarray(m["fell"])[done_np]))
        stats = {
            "iteration": iteration, "steps": total_steps, "minutes": round((time.time() - start) / 60, 2),
            "sps": int(total_steps / max(time.time() - start, 1e-3)),
            "reward": round(float(m["reward"]), 4),
            "episode_s": round(float(np.mean(finished[-100:])), 2) if finished else None,
            "fell": round(falls, 3),
            "std": round(float(jnp.mean(jnp.exp(params["log_std"]))), 3),
            "track_v": round(float(m["track_v"]), 3), "track_w": round(float(m["track_w"]), 3),
            "track_h": round(float(m["track_h"]), 3), "level": round(float(m["level"]), 3),
            "station": round(float(m["station"]), 3), "kl": round(kl, 4), "lr": round(args.lr * frac * lr_scale, 6),
        }
        print(json.dumps(stats), flush=True)
        log.write(json.dumps(stats) + "\n"); log.flush()
        score = stats["reward"] * (stats["episode_s"] or 1.0)
        if iteration == 1 or score >= best:
            best = max(best, score)
            save_checkpoint(out / "best.npz", params, norm, stats)
        if iteration % 10 == 0:
            save_checkpoint(out / "last.npz", params, norm, stats)
    save_checkpoint(out / "last.npz", params, norm, stats)
    log.close()


if __name__ == "__main__":
    main()
