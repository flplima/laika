"""Is the task feasible? Run the sandbox's balance cascade inside the MJX environment.

    uv run python check_cascade.py

If this cannot stand for the whole run, the environment is wrong (actuation,
sign conventions, timestep), not the learner. The loops are control.js's,
reduced to what matters: pitch PD → wheel speed, body speed PI → lean
setpoint. Expected: survives the full 8 s, settling 6–10° nose-down.
"""

from __future__ import annotations

import jax
import jax.numpy as jnp
import numpy as np

from env_mjx import ACT_DIM, RobotEnv


def main() -> None:
    env = RobotEnv()
    step = jax.jit(lambda st, a: env.step(st, a, noise=False))
    reset = jax.jit(env.reset)
    radius = env.kin.wheel_radius
    kp, kd, kv, ki = 90.0, 4.0, 0.8, 0.8
    st = reset(jax.random.PRNGKey(3))._replace(command=jnp.array([0.0, 0.0, 0.30]), lag=jnp.array(1))
    integ = lean = 0.0
    survived = 0.0
    for i in range(800):
        obs = np.asarray(st.obs)
        pitch = float(np.arcsin(np.clip(obs[3], -1, 1)))
        rate = float(obs[1])
        v = (obs[19] + obs[20]) / 2 * radius + 0.18 * rate
        integ = float(np.clip(integ + ki * (0 - v) * env.control_dt, -0.28, 0.28))
        lean += (float(np.clip(kv * (0 - v) + integ, -0.28, 0.28)) - lean) * 0.1
        action = np.zeros(ACT_DIM, np.float32)
        action[4] = action[5] = (kp * (pitch - lean) + kd * rate) / 20.0
        st, _, term, _, info = step(st, jnp.asarray(action))
        survived = (i + 1) * env.control_dt
        if i % 100 == 99:
            print(f"t={survived:4.1f}s pitch={np.degrees(pitch):6.1f}° lean={np.degrees(lean):6.1f}° v={v:5.2f} m/s height={float(info['height']):.3f}")
        if bool(term):
            break
    print("FEASIBLE: the cascade stood for the whole run" if survived >= 7.9 else f"NOT FEASIBLE: fell at {survived:.2f} s")


if __name__ == "__main__":
    main()
