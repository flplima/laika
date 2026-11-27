"""The balance-and-drive task for Laika's body, vectorised in MJX (MuJoCo XLA).

The shape of the task is Beni's (Mondo Robotics' open-sourced wheel-legged
robot): a velocity-tracking policy at 100 Hz that sees the IMU, the commands,
its joints and its own last action, trained with randomised command latency
and pushes. What is ours: the URDF, the stepper torque curve, hobby servos
with no feedback, and a ride-height command instead of a jump.

Observation and action layouts are shared with sim/js/control.js (OBS_LAYOUT,
ACTION_SCALE there); the exporter writes a fixture that checks the two agree.
"""

from __future__ import annotations

from typing import NamedTuple

import jax
import jax.numpy as jnp
import mujoco
from mujoco import mjx
import numpy as np

from robot_model import LEG_JOINTS, NECK_JOINT, STANCE_RIDE, WHEEL_JOINTS, Kinematics, build_model, leg_joints_for, read_urdf_extras, urdf_path

OBS_DIM = 34
ACT_DIM = 7
ACTION_SCALE = jnp.array([0.25, 0.25, 0.25, 0.25, 20.0, 20.0, 0.5])
DECIMATION = 5                     # 2 ms physics, 100 Hz control
MAX_LAG = 4                        # control ticks of command latency the policy must tolerate
EPISODE_S = 20.0

# The drive: see docs/03-hardware.md and RobotPhysics.driveWheel in the sandbox.
WHEEL_CHASE = 1.0                  # N·m per rad/s of step-rate error
WHEEL_EFFORT = 0.9                 # N·m at the wheel below the corner speed
WHEEL_CORNER = 8.7                 # rad/s, where the stepper's torque starts to fall
WHEEL_MAX = 20.0                   # rad/s, the step-rate ceiling
# The hobby servos: stiff position loops, 2.9 N·m, 4 rad/s, no feedback.
SERVO_KP, SERVO_KD, SERVO_EFFORT, SERVO_RATE = 30.0, 0.8, 2.9, 4.0
NECK_KP, NECK_KD = 2.0, 0.1

COMMAND = {"vx": 0.5, "wz": 1.5, "ride": (0.26, 0.36)}


class EnvState(NamedTuple):
    data: mjx.Data
    servo: jax.Array        # 5 slewed servo targets: hip L, hip R, knee L, knee R, neck
    servo_prev: jax.Array
    wheel_cmd: jax.Array    # 2 wheel speed targets after the delay line
    actions: jax.Array      # (MAX_LAG + 1, ACT_DIM) ring of recent actions, newest first
    last_action: jax.Array
    command: jax.Array      # vx, wz, ride
    anchor: jax.Array       # where the robot was when told to stand still: the station to keep
    lag: jax.Array          # int, ticks of latency this episode
    # Per-episode domain randomisation: servo stiffness scale, a position bias
    # on each servo (the real linkage is not the drawing: horn offsets, sag),
    # and the stepper chase-gain scale. The sandbox's Rapier servos sag 2-3°
    # under load where MuJoCo's hold; a policy trained on the exact geometry
    # read that as motion and drove off station.
    servo_kp: jax.Array
    servo_bias: jax.Array
    wheel_gain: jax.Array
    step: jax.Array
    until_resample: jax.Array
    rng: jax.Array
    obs: jax.Array


def _quat_rotate_inv(q, v):
    """Rotate world vector v into the frame of unit quaternion q (w, x, y, z)."""
    w, x, y, z = q[0], q[1], q[2], q[3]
    qv = jnp.array([x, y, z])
    t = 2.0 * jnp.cross(qv, v)
    return v - w * t + jnp.cross(qv, t)


def _quat_rotate(q, v):
    w, x, y, z = q[0], q[1], q[2], q[3]
    qv = jnp.array([x, y, z])
    t = 2.0 * jnp.cross(qv, v)
    return v + w * t + jnp.cross(qv, t)


class RobotEnv:
    def __init__(self, impl: str = "jax", urdf: str | None = None):
        path = urdf_path(urdf)
        self.urdf = path
        self.robot = mujoco.MjSpec.from_file(str(path)).modelname
        self.m = build_model(path)
        self.extras = read_urdf_extras(path)
        self.kin = Kinematics(self.m, self.extras)
        self.mx = mjx.put_model(self.m, impl=impl)
        self.control_dt = float(self.m.opt.timestep * DECIMATION)
        self.max_steps = int(EPISODE_S / self.control_dt)
        m = self.m
        jid = lambda n: m.joint(n).id
        # The policy's five servo slots (four leg slots + neck) onto this
        # body's joints. A slot this body does not have points at the neck's
        # address with a zero mask: it gets no torque, is clipped to zero and
        # reads zero, so the layout the sandbox shares stays the same.
        self.slots = leg_joints_for(self.extras)
        servo_names = [self.slots.get(s) for s in LEG_JOINTS] + [NECK_JOINT]
        joints = [n for n in servo_names if n] + list(WHEEL_JOINTS)
        self.qadr = {n: int(m.jnt_qposadr[jid(n)]) for n in joints}
        self.vadr = {n: int(m.jnt_dofadr[jid(n)]) for n in joints}
        self.servo_active = jnp.array([1.0 if n else 0.0 for n in servo_names])
        self.servo_q = jnp.array([self.qadr[n or NECK_JOINT] for n in servo_names])
        self.servo_v = jnp.array([self.vadr[n or NECK_JOINT] for n in servo_names])
        self.wheel_v = jnp.array([self.vadr[n] for n in WHEEL_JOINTS])
        lim = self.extras["limits"]
        self.servo_lo = jnp.array([lim[n]["lower"] if n else 0.0 for n in servo_names])
        self.servo_hi = jnp.array([lim[n]["upper"] if n else 0.0 for n in servo_names])
        self.base_body = int(m.body("base_footprint").id)
        self.obs_size, self.act_size = OBS_DIM, ACT_DIM
        hip, knee = self.kin.stance(STANCE_RIDE)
        self.stance = jnp.array([hip, hip, knee, knee, 0.0])
        self.stance_ride = STANCE_RIDE
        self.base_z = self.kin.base_z
        self.ride_range = self.kin.ride_range or COMMAND["ride"]
        # The leg IK is a bisection; tabulate it once so reset() can interpolate under jit.
        rides = np.linspace(self.ride_range[0] - 0.02, self.ride_range[1] + 0.02, 64)
        hk = np.array([self.kin.stance(r) for r in rides])
        self._ride_table, self._hip_table, self._knee_table = jnp.asarray(rides), jnp.asarray(hk[:, 0]), jnp.asarray(hk[:, 1])

    def reset(self, rng: jax.Array) -> EnvState:
        rng, k1, k2, k3, k4, k5, k6, k7, k8, k9 = jax.random.split(rng, 10)
        ride = jax.random.uniform(k1, (), minval=self.ride_range[0], maxval=self.ride_range[1])
        # Leg angles for that ride height: the IK is a bisection, so tabulate it once and interpolate.
        hip = jnp.interp(ride, self._ride_table, self._hip_table)
        knee = jnp.interp(ride, self._ride_table, self._knee_table)
        yaw = jax.random.uniform(k2, (), minval=-jnp.pi, maxval=jnp.pi)
        pitch = jax.random.uniform(k3, (), minval=-0.05, maxval=0.05)
        quat = jnp.array([jnp.cos(yaw / 2) * jnp.cos(pitch / 2), -jnp.sin(yaw / 2) * jnp.sin(pitch / 2),
                          jnp.cos(yaw / 2) * jnp.sin(pitch / 2), jnp.sin(yaw / 2) * jnp.cos(pitch / 2)])
        qpos = jnp.zeros(self.m.nq)
        qpos = qpos.at[2].set(ride - self.base_z + 0.002).at[3:7].set(quat)
        for slot, v in zip(LEG_JOINTS, (hip, hip, knee, knee)):
            if slot in self.slots:
                qpos = qpos.at[self.qadr[self.slots[slot]]].set(v)
        qvel = jax.random.uniform(k4, (self.m.nv,), minval=-0.1, maxval=0.1)
        data = mjx.make_data(self.mx).replace(qpos=qpos, qvel=qvel)
        data = mjx.forward(self.mx, data)
        servo = jnp.array([hip, hip, knee, knee, 0.0])
        command = self._sample_command(k5, ride)
        lag = jax.random.randint(k6, (), 1, MAX_LAG + 1)
        st = EnvState(
            data=data, servo=servo, servo_prev=servo, wheel_cmd=jnp.zeros(2),
            actions=jnp.zeros((MAX_LAG + 1, ACT_DIM)), last_action=jnp.zeros(ACT_DIM),
            command=command, anchor=qpos[0:2], lag=lag,
            servo_kp=jax.random.uniform(k7, (), minval=0.8, maxval=1.25),
            servo_bias=jax.random.uniform(k8, (5,), minval=-0.03, maxval=0.03),
            wheel_gain=jax.random.uniform(k9, (), minval=0.85, maxval=1.15),
            step=jnp.array(0, jnp.int32),
            until_resample=self._resample_time(rng), rng=rng, obs=jnp.zeros(OBS_DIM),
        )
        return st._replace(obs=self._observe(st, noise=None))

    def _sample_command(self, key, ride):
        k1, k2, k3, k4 = jax.random.split(key, 4)
        standing = jax.random.uniform(k4, ()) < 0.2
        vx = jnp.where(standing, 0.0, jax.random.uniform(k1, (), minval=-COMMAND["vx"], maxval=COMMAND["vx"]))
        wz = jnp.where(standing, 0.0, jax.random.uniform(k2, (), minval=-COMMAND["wz"], maxval=COMMAND["wz"]))
        new_ride = jax.random.uniform(k3, (), minval=self.ride_range[0], maxval=self.ride_range[1])
        return jnp.array([vx, wz, new_ride])

    def _resample_time(self, key):
        return jax.random.randint(key, (), int(3.0 / self.control_dt), int(8.0 / self.control_dt))

    # ----------------------------------------------------------- actuation
    def _torques(self, data: mjx.Data, servo, wheel_cmd, st: EnvState):
        q, v = data.qpos, data.qvel
        tau = jnp.zeros(self.m.nv)
        # Servos: PD to the slewed target (plus this episode's bias), torque-limited.
        sq, sv = q[self.servo_q], v[self.servo_v]
        kp = jnp.array([SERVO_KP] * 4 + [NECK_KP]) * st.servo_kp * self.servo_active
        kd = jnp.array([SERVO_KD] * 4 + [NECK_KD]) * self.servo_active
        t_servo = jnp.clip(kp * (servo + st.servo_bias - sq) - kd * sv, -SERVO_EFFORT, SERVO_EFFORT)
        tau = tau.at[self.servo_v].add(t_servo)          # add: empty slots alias the neck with zero torque
        # Steppers: a velocity source under a torque ceiling that falls as 1/speed.
        w = v[self.wheel_v]
        cap = WHEEL_EFFORT * jnp.minimum(1.0, WHEEL_CORNER / jnp.maximum(jnp.abs(w), 1e-6))
        t_wheel = jnp.clip(WHEEL_CHASE * st.wheel_gain * (wheel_cmd - w), -cap, cap)
        tau = tau.at[self.wheel_v].set(t_wheel)
        return tau

    def step(self, st: EnvState, action: jax.Array, noise: bool = True):
        rng, k_push, k_noise, k_cmd, k_res = jax.random.split(st.rng, 5)
        # The delay line: the newest action goes in, the one `lag` ticks old comes out.
        actions = jnp.roll(st.actions, 1, axis=0).at[0].set(action)
        applied = actions[st.lag]
        leg_t = jnp.clip(jnp.concatenate([self.stance[:4] + ACTION_SCALE[:4] * applied[:4], ACTION_SCALE[6:7] * applied[6:7]]), self.servo_lo, self.servo_hi)
        # Hobby servos slew to the target at their rated speed.
        servo = st.servo + jnp.clip(leg_t - st.servo, -SERVO_RATE * self.control_dt, SERVO_RATE * self.control_dt)
        wheel_cmd = jnp.clip(ACTION_SCALE[4:6] * applied[4:6], -WHEEL_MAX, WHEEL_MAX)

        # An occasional shove: a horizontal force on the chassis for this control step.
        push_on = jax.random.uniform(k_push, ()) < self.control_dt / 4.0
        push = jnp.where(push_on, jax.random.uniform(k_push, (2,), minval=-20.0, maxval=20.0), 0.0)
        xfrc = jnp.zeros((self.m.nbody, 6)).at[self.base_body, 0:2].set(push)

        def substep(data, _):
            tau = self._torques(data, servo, wheel_cmd, st)
            data = data.replace(qfrc_applied=tau, xfrc_applied=xfrc)
            return mjx.step(self.mx, data), None

        data, _ = jax.lax.scan(substep, st.data, None, length=DECIMATION)

        step = st.step + 1
        until = st.until_resample - 1
        resample = until <= 0
        command = jnp.where(resample, self._sample_command(k_cmd, st.command[2]), st.command)
        until = jnp.where(resample, self._resample_time(k_res), until)
        # A new "stand still" command anchors the station where the robot is now.
        anchor = jnp.where(resample, data.qpos[0:2], st.anchor)
        nst = st._replace(data=data, servo=servo, servo_prev=st.servo, wheel_cmd=wheel_cmd, actions=actions,
                          last_action=action, command=command, anchor=anchor, step=step, until_resample=until, rng=rng)
        obs = self._observe(nst, noise=k_noise if noise else None)
        nst = nst._replace(obs=obs)

        reward, info = self._reward(nst, st)
        fell = self._fallen(data)
        term = fell
        trunc = step >= self.max_steps
        # Beni charges -100 per step below the minimum height; one fall here
        # costs what ~40 good steps earn.
        reward = reward - 100.0 * fell.astype(jnp.float32)
        done = term | trunc

        # Auto-reset into a fresh episode, keeping the final observation for bootstrapping.
        fresh = self.reset(rng)
        out = jax.tree.map(lambda a, b: jnp.where(done, a, b), fresh, nst)
        info = {**info, "final_obs": obs, "episode_steps": step, "fell": fell}
        return out, reward, term, trunc, info

    # ------------------------------------------------------------ sensing
    def _base(self, data):
        quat = data.qpos[3:7]
        gyro = data.qvel[3:6]                             # free joint: angular velocity in the body frame
        gravity = _quat_rotate_inv(quat, jnp.array([0.0, 0.0, -1.0]))
        return quat, gyro, gravity

    def _observe(self, st: EnvState, noise):
        data = st.data
        quat, gyro, gravity = self._base(data)
        neck = data.qpos[self.qadr[NECK_JOINT]]
        neck_v = data.qvel[self.vadr[NECK_JOINT]]
        # The phone's gyro: the base's, seen from the head, plus the neck's own rate.
        c, s = jnp.cos(neck), jnp.sin(neck)
        head_gyro = jnp.array([c * gyro[0] - s * gyro[2], gyro[1] + neck_v, s * gyro[0] + c * gyro[2]])
        if noise is not None:
            k1, k2, k3, k4 = jax.random.split(noise, 4)
            gyro = gyro + jax.random.uniform(k1, (3,), minval=-0.2, maxval=0.2)
            gravity = gravity + jax.random.uniform(k2, (3,), minval=-0.05, maxval=0.05)
            head_gyro = head_gyro + jax.random.uniform(k3, (3,), minval=-0.2, maxval=0.2)
            wheel_noise = jax.random.uniform(k4, (2,), minval=-1.5, maxval=1.5)
        else:
            wheel_noise = jnp.zeros(2)
        # Legs: the robot knows only what it commanded. Order as the sandbox: hip L, hip R, neck, knee L, knee R.
        srv, prev = st.servo, st.servo_prev
        pos = jnp.array([srv[0] - self.stance[0], srv[1] - self.stance[1], srv[4], srv[2] - self.stance[2], srv[3] - self.stance[3]])
        rate = (jnp.array([srv[0], srv[1], srv[4], srv[2], srv[3]]) - jnp.array([prev[0], prev[1], prev[4], prev[2], prev[3]])) / self.control_dt
        wheels = data.qvel[self.wheel_v] + wheel_noise
        cmd = st.command
        return jnp.concatenate([
            gyro, gravity,
            jnp.array([cmd[0], 0.0, cmd[1]]),
            pos, rate, wheels,
            st.last_action,
            jnp.array([0.0, 0.0, cmd[2]]),
            head_gyro,
        ])

    def _chassis(self, data):
        quat = data.qpos[3:7]
        return data.qpos[0:3] + _quat_rotate(quat, jnp.array([0.0, 0.0, self.base_z]))

    def _fallen(self, data):
        quat, _, gravity = self._base(data)
        upright = -gravity[2]
        return (upright < 0.6) | (self._chassis(data)[2] < 0.15)

    def _reward(self, st: EnvState, prev: EnvState):
        data = st.data
        quat, gyro, gravity = self._base(data)
        cmd = st.command
        # Forward speed of the chassis in its own yaw frame; yaw rate from the gyro.
        v_world = data.qvel[0:3]
        fwd = _quat_rotate(quat, jnp.array([1.0, 0.0, 0.0]))
        fwd = fwd.at[2].set(0.0); fwd = fwd / jnp.maximum(jnp.linalg.norm(fwd), 1e-6)
        vx = jnp.dot(v_world, fwd)
        wz = gyro[2]
        pitch = jnp.arcsin(jnp.clip(gravity[0], -1, 1))     # nose down positive, as the sandbox
        roll = jnp.arcsin(jnp.clip(-gravity[1], -1, 1))
        height = self._chassis(data)[2]
        standing = (jnp.abs(cmd[0]) < 0.05) & (jnp.abs(cmd[1]) < 0.05)

        track_v = jnp.exp(-((vx - cmd[0]) / 0.25) ** 2)
        track_v_sharp = jnp.exp(-((vx - cmd[0]) / 0.08) ** 2)
        # Standing still is a position, not a velocity: a policy that balances
        # by creeping backward at 0.3 m/s scores 0.24 on track_v and never
        # learns better. Hold the spot it was told to stand on.
        station = jnp.exp(-(jnp.sum((data.qpos[0:2] - st.anchor) ** 2) / 0.1 ** 2))
        track_w = jnp.exp(-((wz - cmd[1]) / 0.5) ** 2)
        track_h = jnp.exp(-((height - cmd[2]) / 0.03) ** 2)
        # Wide: the body balances 6-10° nose-down unless the hips are trimmed,
        # which the policy may or may not choose to do.
        level = jnp.exp(-(pitch / 0.25) ** 2 - (roll / 0.15) ** 2)
        rates = -(gyro[0] ** 2 + gyro[1] ** 2)
        leg_rate = -jnp.sum((st.last_action[:4] - prev.last_action[:4]) ** 2)
        wheel_rate = -jnp.sum((st.last_action[4:6] - prev.last_action[4:6]) ** 2)
        posture = jnp.exp(-jnp.sum((st.servo[:4] - self.stance[:4]) ** 2) / 0.1 ** 2)
        reward = (
            2.0 * track_v + 1.0 * track_v_sharp + 1.0 * track_w + 0.5 * track_h + 0.3 * level
            + 1.0 * jnp.where(standing, station, 0.0)
            + 0.05 * rates + 0.02 * leg_rate + 0.005 * wheel_rate
            + 0.2 * jnp.where(standing, posture, 0.0) + 0.1
        )
        info = {"track_v": track_v, "track_w": track_w, "track_h": track_h, "level": level, "station": jnp.where(standing, station, 1.0), "vx": vx, "height": height}
        return reward, info


if __name__ == "__main__":
    import time

    import sys
    env = RobotEnv(urdf=sys.argv[1] if len(sys.argv) > 1 else None)
    print(f"{env.robot}: obs {env.obs_size}, act {env.act_size}, control {env.control_dt * 1000:.0f} ms, stance {np.asarray(env.stance)}, slots {env.slots}, ride {env.ride_range}")
    reset = jax.jit(jax.vmap(env.reset))
    step = jax.jit(jax.vmap(env.step, in_axes=(0, 0)))
    n = 8
    st = reset(jax.random.split(jax.random.PRNGKey(0), n))
    t0 = time.time()
    for i in range(200):
        st, r, term, trunc, info = step(st, jnp.zeros((n, ACT_DIM)))
        if i % 50 == 0:
            print(f"step {i}: reward {float(r.mean()):.3f} height {float(info['height'].mean()):.3f} fell {int(info['fell'].sum())}")
    print(f"{200 * n / (time.time() - t0):.0f} env-steps/s on {jax.devices()[0].platform}")
