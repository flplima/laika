"""Train on Modal's serverless GPUs — the default way to train, as in the capoeira simulator.

First-time setup (once per machine):
    uv run modal setup

Start a run on an L4. `--detach` keeps it going after this shell returns and
`--no-wait` makes the entrypoint start it and exit; the run commits best.npz,
last.npz and log.jsonl to the Modal Volume `laika-robot-runs` every 3 minutes:
    uv run modal run --detach modal_train.py --no-wait --minutes 20 --out runs/balance

Without --no-wait the entrypoint blocks and saves the checkpoints to runs/<out>/ itself.

Watch a run and bring its checkpoints home:
    uv run modal run modal_train.py::tail --run balance
    uv run modal run modal_train.py::fetch --run balance

Stop one: `uv run modal app list`, then `uv run modal app stop <app-id>`.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
URDF_DIR = HERE.parent / "urdf"

image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install("jax[cuda12]>=0.4.35", "mujoco==3.15.0", "mujoco-mjx==3.15.0", "optax>=0.2.4", "numpy>=1.26,<2.3")
    .add_local_dir(URDF_DIR, "/workspace/urdf")           # every body: --urdf picks one
    .add_local_file(HERE / "robot_model.py", "/workspace/ml/robot_model.py")
    .add_local_file(HERE / "env_mjx.py", "/workspace/ml/env_mjx.py")
    .add_local_file(HERE / "train_nets.py", "/workspace/ml/train_nets.py")
    .add_local_file(HERE / "train_mjx.py", "/workspace/ml/train_mjx.py")
)

vol = modal.Volume.from_name("laika-robot-runs", create_if_missing=True)
app = modal.App("laika-robot-mjx", image=image)
RUN_FILES = ("best.npz", "last.npz", "log.jsonl")


@app.function(gpu="L4", timeout=60 * 60 * 4, volumes={"/runs": vol})
def remote_train(run_name: str, steps: float, envs: int, horizon: int, minutes: float, lr: float, log_std: float, epochs: int, minibatches: int, init_bytes: bytes | None, urdf: str = "") -> dict[str, bytes]:
    import os
    import time

    os.chdir("/workspace/ml")
    cache_dir = Path("/runs/.jax_cache")
    cache_dir.mkdir(parents=True, exist_ok=True)
    out_dir = Path("/runs") / run_name
    out_dir.mkdir(parents=True, exist_ok=True)
    last, log = out_dir / "last.npz", out_dir / "log.jsonl"
    if last.exists() and log.exists():
        # A preempted container starts again with the run's own files on the volume: go on from them.
        lines = log.read_text().splitlines()
        done = json.loads(lines[-1])["minutes"] if lines else 0.0
        init_bytes = last.read_bytes()
        minutes = max(minutes - done, 1.0)
        print(f"resuming {run_name} from its last.npz after {done:.1f} min, {minutes:.1f} to go", flush=True)

    cmd = [sys.executable, "train_mjx.py", "--steps", str(steps), "--envs", str(envs), "--horizon", str(horizon), "--minutes", str(minutes),
           "--lr", str(lr), "--log-std", str(log_std), "--epochs", str(epochs), "--minibatches", str(minibatches), "--cache-dir", str(cache_dir), "--out", str(out_dir)]
    if urdf:
        cmd += ["--urdf", f"/workspace/urdf/{Path(urdf).name}"]
    if init_bytes is not None:
        init_path = Path("/tmp/init.npz")
        init_path.write_bytes(init_bytes)
        cmd += ["--init", str(init_path)]

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    assert proc.stdout is not None
    last_commit = time.time()
    for line in proc.stdout:
        print(line, end="", flush=True)
        if time.time() - last_commit >= 180.0:
            vol.commit()
            last_commit = time.time()
    rc = proc.wait()
    vol.commit()
    if rc != 0:
        raise RuntimeError(f"train_mjx.py exited with status {rc}")
    return {name: (out_dir / name).read_bytes() for name in RUN_FILES if (out_dir / name).exists()}


@app.local_entrypoint()
def main(steps: float = 1e9, envs: int = 4096, horizon: int = 32, minutes: float = 20.0, out: str = "runs/balance", init: str = "",
         lr: float = 3e-4, log_std: float = -0.5, epochs: int = 4, minibatches: int = 4, wait: bool = True, urdf: str = "") -> None:
    init_bytes = None
    if init:
        init_path = Path(init)
        init_bytes = (init_path if init_path.is_absolute() else HERE / init_path).read_bytes()
    local_out = Path(out)
    run_name = local_out.name
    train_args = dict(run_name=run_name, steps=steps, envs=envs, horizon=horizon, minutes=minutes, lr=lr, log_std=log_std, epochs=epochs, minibatches=minibatches, init_bytes=init_bytes, urdf=urdf)
    if not wait:
        call = remote_train.spawn(**train_args)
        print(f"Started {run_name} on Modal (call {call.object_id}); `modal_train.py::fetch --run {run_name}` brings it home.")
        return
    artifacts = remote_train.remote(**train_args)
    if not local_out.is_absolute():
        local_out = HERE / local_out
    local_out.mkdir(parents=True, exist_ok=True)
    for name, data in artifacts.items():
        (local_out / name).write_bytes(data)
    print(f"Saved {', '.join(artifacts)} to {local_out}")


def _read_volume_file(path: str) -> bytes:
    return b"".join(vol.read_file(path))


@app.local_entrypoint()
def fetch(run: str, out: str = "") -> None:
    """Copy a run's checkpoints and log from the volume into runs/<run>/."""
    local_out = Path(out) if out else HERE / "runs" / run
    local_out.mkdir(parents=True, exist_ok=True)
    saved = []
    for name in RUN_FILES:
        try:
            (local_out / name).write_bytes(_read_volume_file(f"{run}/{name}"))
        except FileNotFoundError:
            continue
        saved.append(name)
    if not saved:
        raise SystemExit(f"Nothing for run {run!r} in volume laika-robot-runs")
    print(f"Saved {', '.join(saved)} to {local_out}")


@app.local_entrypoint()
def tail(run: str, lines: int = 5) -> None:
    """Print the last lines of a run's log.jsonl straight from the volume."""
    try:
        log = _read_volume_file(f"{run}/log.jsonl").decode()
    except FileNotFoundError:
        raise SystemExit(f"No log.jsonl for run {run!r} in volume laika-robot-runs")
    print("\n".join(log.strip().splitlines()[-lines:]))
