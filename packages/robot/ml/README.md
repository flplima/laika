# Training a policy for the body

A second controller for the robot, beside the cascade in
[`../sim/js/control.js`](../sim/js/control.js): a small network trained by
reinforcement learning to balance, drive, turn and change ride height on
command, the way Beni (Mondo Robotics' wheel-legged camera robot, whose
model and training code are published under MIT) is controlled. The pipeline
is the capoeira simulator's, cut down: MuJoCo MJX for thousands of parallel
bodies, PPO in pure JAX, Modal for the GPU, and an export the browser reads.

```
urdf/two_wheel_leg_robot.urdf        the body — the only model there is
   │  robot_model.py   MuJoCo reads the URDF; adds a floor, a free base,
   │                   tyre-only collision and the knee springs
   ▼
env_mjx.py            the task: velocity + ride-height tracking at 100 Hz,
   │                   stepper torque curve, servo rate limit, command
   │                   latency, pushes, IMU noise
   │  train_mjx.py     PPO (local CPU, or any JAX device)
   │  modal_train.py   the same on an L4 — the default
   ▼
runs/<name>/best.npz, last.npz, log.jsonl
   │  export_web.py    → ../sim/policy/policy.json + policy.bin + fixture.json
   ▼
../sim                 Controller → "Trained policy"; tools/check-policy.mjs
                       proves the JavaScript reader matches the network
```

## Commands

Everything runs from this folder with [uv](https://docs.astral.sh/uv/):

| Want | Do |
|---|---|
| The model and the stance pose | `uv run python robot_model.py` |
| A smoke test of the env | `uv run python env_mjx.py` |
| Is the task feasible? | `uv run python check_cascade.py` — the PID cascade must stand |
| Train on Modal (default) | `uv run modal run --detach modal_train.py --no-wait --minutes 20 --out runs/balance` |
| Watch / fetch a Modal run | `uv run modal run modal_train.py::tail --run balance` · `::fetch --run balance` |
| Train locally (CPU, slow) | `uv run python train_mjx.py --minutes 5 --out runs/local` |
| Export for the sandbox | `uv run python export_web.py runs/balance/best.npz` |
| Another body | add `--urdf two_cube_robot.urdf` (or any file in `../urdf`) to train, `modal_train.py::main` and `export_web.py --out ../sim/policy-cubes`; the sandbox loads `sim/policy-<model>/` for `?model=<model>` and refuses a policy trained on another body |
| Check the export | `node ../tools/check-policy.mjs` |

First time on a machine: `uv run modal setup`. Runs land in `runs/`
(gitignored) and on the Modal Volume `laika-robot-runs`; the export goes to
`../sim/policy/`, which is committed so the deployed sandbox carries the
policy.

## What the policy sees and does

Only what the real robot can measure. The observation (34 values, laid out
in `OBS_LAYOUT` in `control.js` and `_observe` here) is the chassis gyro,
gravity in the chassis frame, the command (forward speed, 0, yaw rate), the
five leg/neck positions and rates **as commanded** (the servos have no
feedback), the two wheel rates from the step counters, the last action, the
pose command (pitch 0, roll 0, ride height) and the phone's gyro. The action
is seven numbers: hip and knee offsets from the stance pose (×0.25 rad),
wheel speeds (×20 rad/s) and neck tilt (×0.5 rad).

The environment applies the same actuator limits the sandbox does: servos at
2.9 N·m slewing at 4 rad/s, steppers with 0.9 N·m that falls as 1/ω above
8.7 rad/s and a 20 rad/s step-rate ceiling, the URDF's knee springs. Each
episode draws a command latency of 1–4 control ticks (10–40 ms), a shove of
up to 20 N arrives every ~4 s, and the IMU readings carry Beni's noise
bands. Commands (±0.5 m/s, ±1.5 rad/s, 0.26–0.36 m) resample every 3–8 s;
one episode in five is "stand still".

Reward: exponential tracking of forward speed, yaw rate and ride height, a
level-body term, penalties on angular rates and on action rate, a posture
term when standing, −10 for a fall (tilt past 53° or chassis below 0.15 m).

## Runs so far

| Run | Where | Result |
|---|---|---|
| `local`, 4 min, 32 envs | this Mac, CPU, 3.4k steps/s | pipeline check only; falls in 1.3 s |
| `balance`, 20 min, 2048 envs | Modal L4, 29k steps/s, 35M steps | **did not learn to balance**: episodes stayed at ~1 s while the tracking terms rose. Diagnosis: γ = 0.97 hides a fall one second ahead (0.97^100 ≈ 5 %), and the level-body term pulled toward a pitch the body cannot hold without full hip trim. The sandbox's own cascade, ported into this environment, balances for the full episode, so the task itself is feasible. |
| `balance2`, 30 min, 2048 envs | Modal L4, 29k steps/s, 53M steps | γ 0.99, fall −100 (Beni's weight), level term widened, more exploration. **Learned to balance**: episodes went from 1 s to 15–19 s by iteration 180 (falls 33 %), then degraded to 7 s by the end — PPO drifting off a good policy, so `best.npz` (iteration 177) is what is exported. Velocity tracking stayed weak (0.3). |
| `station1`, 30 min, 4096 envs | Modal L4, 43k steps/s | station-keeping and sharp-velocity terms, lr decay, adaptive-KL lr. Best at iteration 172: 18.3 s episodes, station 0.85. In Rapier it stands 30 s and takes a 3 N·s shove, but creeps backward at 0.29 m/s — a sim-to-sim gap from Rapier's leg sag. This is the policy in `sim/policy/`. |
| `station2`, 180 min, 4096 envs | Modal L4, 47k steps/s, 507M steps | warm start from `station1`, plus domain randomisation (servo stiffness 0.4–1.5×, joint bias ±0.06 rad, wheel gain 0.7–1.3×). **Never beat its warm start**: best at iteration 125 (20 s), then 4–9 s episodes with 75–95 % falls for the remaining 170 min. The stiffness range was too wide — at 0.4× the legs sag past what any posture can recover — so the DR is now 0.8–1.25×, ±0.03 rad, 0.85–1.15×. |
| `body2`, 90 min, 4096 envs | Modal L4 | the **new body** (cabin 85 × 96 × 210, bank on end, motors at the knee, 4.18 kg; URDF commit `a68f485`), warm start from `station1`, the narrower DR above, 245M steps. **Same shape as `station2`**: best at iteration 125 (6.5 min, 19.8 s episodes, 74 % falls), then 4–11 s with 72–99 % falls for the remaining 83 min. Worse, the best checkpoint learned a **twisted stance**: hip L 0.84 rad / hip R 0.17, knee L −0.4 / knee R −0.9, and it does this in MJX too (noise off, DR off), so it is the policy, not a sandbox mismatch. In Rapier it stands on stalled steppers (stall 92 %) and never drives. Not exported; `sim/policy/` stays `station1`. Two runs in a row peaking at minute 6 and then decaying point at the training, not the body: next run should add a left/right symmetry term and a wheel-saturation penalty before spending more credit. |
| `base1`, 90 min, 4096 envs | Modal L4 | the **wheel-module body** (`urdf/two_wheel_base_robot.urdf`: wheels on a beam, body on one waist servo, 3.63 kg), from scratch, `--urdf two_wheel_base_robot.urdf`. The waist fills the policy's first leg slot, the other three are masked. **The best run so far**: at iteration 883 (36 min) episodes last the full 20 s with 1.6 % falls, station 0.83, track_v 0.49 — `station1` (the legged best) had 50 % falls and track_v 0.23. Then the same post-peak decay as every run: 13–16 % falls from minute 45 on, so the decay is the trainer's, not the body's. (That body was dropped on 2026-10-24 for the two cubes; its URDF and the `sim/policy-base/` export are in the git history.) Exported to `sim/policy-base/`; in Rapier it stands (7° nose-down, waist −1.6°, 4 mm/s creep), takes 2 N·s, drives and stops, but slowly, with the steppers in the stall band most of the time. Two launches collided on this run name for its first minutes (one was stopped); the log is interleaved up to iteration ~50. |

The exported `balance2` policy in the sandbox (Rapier, not MuJoCo): stands
the full 30 s test with a level body (pitch within ±2°) at 0, 10 and 30 ms of
latency, from a reset and from a hand-over mid-stand — and creeps backward at
0.25–0.6 m/s the whole time, in MuJoCo too. It balances; it does not yet hold
station or track a command. Beni trains for 15 000 iterations; this is 800.
Two things it needed to work in the browser at all, both now in
`control.js`: the leg targets slewed at the servo's rated 4 rad/s (the policy
leans on that filter; a position motor that jumps twists it over in a second),
and the command delay line cleared on a controller switch.

Before changing the environment, run `uv run python check_cascade.py`: the
sandbox's cascade inside this environment. If the cascade cannot stand, the
environment is wrong, not the learner.

## Honest caveats

- The sandbox is Rapier, the training is MuJoCo. A policy that balances in
  both has crossed one sim-to-sim gap already, which is a point in its
  favour, but neither is the floor.
- Friction is not randomised (MJX cannot vary model fields per environment
  without batching the model); pushes, latency and noise are.
- The network is 64×64 so it could run on a microcontroller at 100 Hz; the
  Arduino UNO cannot, a Pico or an ESP32 can. On the mini PC it runs
  anywhere, at the cost of the serial round trip the latency band covers.
