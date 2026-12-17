import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import RAPIER from 'rapier';
import { parseURDF } from './urdf.js';
import { RobotPhysics } from './physics.js';
import { RobotView } from './viz.js';
import { setLamp, EYES } from './details.js';
import { createEyes } from './eyes.js';
import { mountEyePanel } from './eyes-panel.js';
import { createHead } from './head.js';
import { mountHeadPanel } from './head-panel.js';
import { mountTabs } from './tabs.js';
import { TestWorld } from './world.js';
import { RobotController, POSES, armFK, ARM, LEG_RIDE } from './control.js';
import { ONE_LEG } from './one-leg.js';
import { Inspector } from './inspector.js';
import { KINDS } from './anatomy.js';
import { loadPolicy } from './policy.js';
import { BUILD_STEPS, partItems, PART_ITEMS, ITEM_NAMES, ITEM_PURPOSE } from './build.js';
import { makeAudit } from './audit.js';
import { ItemPreview } from './preview.js';
import { Sequencer } from './pick.js';
import { mountArmsPanel, MOVE_KEYS } from './arms-panel.js';
import { BODY, mountBodySwitch, changesHTML } from './body.js';

// The two cubes: the wheel module with the bank, the head with the mini PC,
// the eyes and the camera, the neck between them; on its two wheels, or
// (?body=v2) on two wheel-legs, a future upgrade, or (?body=v3) on those legs with
// two separate arms, a later one. See docs/07-no-legs.md.
const LEGGED = BODY.legged, TWO_ARMS = BODY.arms === 'two';
const URDF_URL = `../urdf/${BODY.urdf}`;
// A policy trained on this body would be exported here (ml/README.md).
const POLICY_DIR = './policy-cubes';
const FIXED_DT = 1 / 120;
const $ = (id) => document.getElementById(id);

const boot = $('boot');
function fail(msg, detail) {
  boot.classList.add('failed'); boot.classList.remove('done');
  $('boot-msg').textContent = msg;
  const err = $('boot-err');
  if (detail) { err.hidden = false; err.textContent = detail; }
}

// ---------------------------------------------------------------- bootstrap
let model;
try {
  $('boot-msg').textContent = 'Loading physics engine…';
  await RAPIER.init();
  $('boot-msg').textContent = 'Loading URDF…';
  const res = await fetch(URDF_URL + '?v=' + Date.now());
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${URDF_URL}`);
  model = parseURDF(await res.text());
} catch (e) {
  const hint = location.protocol === 'file:'
    ? '\n\nThis page was opened as a file:// URL, so the browser blocked the URDF fetch.\nServe it over HTTP instead — from the robot/ directory run:\n\n    ./bin/sim\n\nthen open http://localhost:8099/sim/'
    : '';
  fail('Could not start the simulator.', (e.stack || e.message) + hint);
  throw e;
}

$('hud-title').textContent = model.name;
$('body-sub').textContent = BODY.sub;
$('urdf-name').textContent = URDF_URL.split('/').pop();

// ---------------------------------------------------------------- rendering
const stage = $('stage');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
stage.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x11141a);
scene.fog = new THREE.Fog(0x11141a, 12, 30);

const camera = new THREE.PerspectiveCamera(55, 1, 0.02, 200);
camera.up.set(0, 0, 1);                        // Z-up, to match the URDF frame
camera.position.set(1.9, -2.1, 1.25);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true; controls.dampingFactor = 0.08;
controls.target.set(0, 0, BODY.look);
controls.maxPolarAngle = Math.PI * 0.495;

scene.add(new THREE.HemisphereLight(0x8fa6c4, 0x1a1d23, 1.1));
const sun = new THREE.DirectionalLight(0xffeedd, 2.1);
sun.position.set(4, -5, 7);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 0.5, far: 24 });
sun.shadow.bias = -0.0006;
scene.add(sun);

const grid = new THREE.GridHelper(24, 48, 0x3a4250, 0x232830);
grid.rotation.x = Math.PI / 2;                 // GridHelper is XZ; we need XY
grid.position.z = 0.002;
scene.add(grid);

const comMarker = new THREE.Mesh(
  new THREE.SphereGeometry(0.022, 20, 12),
  new THREE.MeshBasicMaterial({ color: 0xffd54a }),
);
comMarker.visible = false;
scene.add(comMarker);

// ---------------------------------------------------------------- simulation
const world = new RAPIER.World({ x: 0, y: 0, z: -9.81 });
world.timestep = FIXED_DT;
world.integrationParameters.numSolverIterations = 8;

const spawn = { pos: new THREE.Vector3(0, 0, 0.004), quat: new THREE.Quaternion() };
const testWorld = new TestWorld(RAPIER, world, scene);
const physics = new RobotPhysics(RAPIER, world, model, spawn);
const view = new RobotView(model, scene);
const controller = new RobotController(model, physics);
if (TWO_ARMS) { testWorld.addGraspables(); controller.auto = new Sequencer(controller, testWorld); }
const auto = controller.auto;                  // v3's pick up, put down and wave (pick.js)

// The anatomy inspector owns the element list, the highlight and the wiring
// overlay; the camera framing stays here, because this file owns the camera.
const inspector = new Inspector({
  model, view, scene,
  dom: { list: $('element-list'), card: $('element-card'), tags: $('tags') },
  onFocus: (box) => frameBox(box),
  anatomy: BODY.anatomy,
});
$('legend').innerHTML = Object.values(KINDS)
  .map((k) => `<span><i style="background:${k.css}"></i>${k.label}</span>`).join('');

// ---------------------------------------------------------------- UI
// The sidebar's tabs. A hash (#tab=head) or the last one used opens it.
const tabs = mountTabs(document.querySelector('.tabs'));
mountBodySwitch($('body-switch'), tabs);

const ui = {
  drive: $('c-drive'), turn: $('c-turn'), neck: $('c-neck'), pan: $('c-pan'), level: $('c-level'), lamp: $('c-lamp'), sunglasses: $('c-sunglasses'),
  shoulder: $('c-shoulder'), elbow: $('c-elbow'),
  balance: $('c-balance'), kp: $('c-kp'), kd: $('c-kd'), ki: $('c-ki'), kv: $('c-kv'),
  lean: $('c-lean'), torque: $('c-torque'), servo: $('c-servo'), slow: $('c-slow'),
  cam: $('c-cam'), collision: $('c-collision'), frames: $('c-frames'), com: $('c-com'),
  wiring: $('c-wiring'), latency: $('c-latency'), mode: $('c-mode'),
  caseOpacity: $('c-case'), cables: $('c-cables'), primitives: $('c-primitives'),
  ride: $('c-ride'), spring: $('c-spring'),
};
// The panel must not offer a speed the robot refuses to hold: the sliders and
// the keyboard are bounded by the controller's own envelope, so a held key ramps
// to the fastest safe speed instead of to a fall. The bounds move with the
// governor, which is why the slider visibly retreats when the robot backs off.
ui.drive.min = String(-controller.speedLimit);
ui.drive.max = String(controller.speedLimit);
ui.turn.min = String(-Math.min(2.5, controller.turnLimit));
ui.turn.max = String(Math.min(2.5, controller.turnLimit));

const deg = (r) => (r * 180 / Math.PI).toFixed(1) + '°';
const panText = (r) => (Math.abs(r) < 0.005 ? '0°' : `${Math.abs(r * 180 / Math.PI).toFixed(0)}° ${r > 0 ? 'left' : 'right'}`);
ui.kp.value = String(controller.gains.kp); ui.kd.value = String(controller.gains.kd); ui.lean.value = String(controller.gains.maxLean);   // the body picks its defaults
const stanceRide = controller.legged ? controller.rideFor(controller.stanceDrop) : 0;
if (LEGGED) {
  ui.kv.value = String(controller.gains.kv); ui.ki.value = String(controller.gains.ki);
  ui.ride.min = String(LEG_RIDE.min); ui.ride.max = String(LEG_RIDE.max); ui.ride.value = String(stanceRide);
}

// The arm sliders span the servos' own range, from the URDF.
for (const [el, j] of [[ui.shoulder, 'lift'], [ui.elbow, 'lift_elbow']]) {
  const lim = model.joints[j]?.limit;
  if (lim) { el.min = String(lim.lower); el.max = String(lim.upper); }
}
ui.shoulder.value = String(controller.cmd.shoulder ?? 0); ui.elbow.value = String(controller.cmd.elbow ?? 0);

let paused = false, timeScale = 1;

function readUI() {
  const g = controller.gains, c = controller.cmd;
  c.balance = ui.balance.checked;
  c.neck = +ui.neck.value;
  c.pan = +ui.pan.value;
  c.levelFace = ui.level.checked;
  c.shoulder = +ui.shoulder.value;
  c.elbow = +ui.elbow.value;
  g.kp = +ui.kp.value; g.kd = +ui.kd.value; g.ki = +ui.ki.value; g.kv = +ui.kv.value;
  g.maxLean = +ui.lean.value; g.wheelTorque = +ui.torque.value;
  g.servo.stiffness = +ui.servo.value; g.servo.damping = Math.max(1, +ui.servo.value / 14);
  g.latency = +ui.latency.value;
  timeScale = +ui.slow.value;
  if (LEGGED) {
    if (!auto?.running && !controller.oneLeg?.active) c.drop = controller.dropForRide(+ui.ride.value);   // a sequence, or one leg, sets its own
    g.springScale = +ui.spring.value;
    $('v-ride').textContent = `${(+ui.ride.value * 1000).toFixed(0)} mm`;
    $('v-spring').textContent = `${(g.springScale * 100).toFixed(0)} %`;
  }

  $('v-drive').textContent = (+ui.drive.value).toFixed(2) + ' m/s';
  $('v-turn').textContent = (+ui.turn.value).toFixed(1) + ' rad/s';
  $('v-neck').textContent = deg(c.neck);
  $('v-pan').textContent = panText(c.pan);
  $('v-shoulder').textContent = deg(c.shoulder);
  $('v-elbow').textContent = deg(c.elbow);
  {
    // Where that pose puts the hooks, robot upright: ahead of the axle, and up.
    const { pin } = armFK(c.shoulder, c.elbow), axle = LEGGED ? controller.axleX : model.joints.wheel_left.origin.xyz[0];
    const base = LEGGED ? +ui.ride.value : ARM.base;
    $('v-hooks').textContent = `Hooks ${((pin[0] - axle) * 1000).toFixed(0)} mm ahead of the axle, ${((base + pin[1] - ARM.hang) * 1000).toFixed(0)} mm off the floor.`;
  }
  $('v-kp').textContent = g.kp.toFixed(0);
  $('v-kv').textContent = g.kv.toFixed(2);
  $('v-kd').textContent = g.kd.toFixed(2);
  $('v-ki').textContent = g.ki.toFixed(2);
  $('v-lean').textContent = deg(g.maxLean);
  $('v-torque').textContent = g.wheelTorque.toFixed(1);
  $('v-servo').textContent = String(g.servo.stiffness);
  $('v-latency').textContent = (g.latency * 1000).toFixed(0) + ' ms';
  $('v-slow').textContent = timeScale.toFixed(2) + '×';
}
// Driving or the ride height by hand takes over from a sequence.
const takeOver = () => { if (auto?.running) auto.stop('Stopped: you took over.'); };
for (const el of [ui.drive, ui.turn, ui.ride]) el.addEventListener('input', takeOver);
for (const el of Object.values(ui)) el.addEventListener('input', readUI);

ui.collision.addEventListener('input', () => view.showCollision(ui.collision.checked));
ui.lamp.addEventListener('input', () => setLamp(ui.lamp.checked));
ui.sunglasses.addEventListener('input', () => view.setSunglasses(ui.sunglasses.checked));
const eyes = createEyes();
// What holds the eyes' light: bottle caps, or the printed cup and diffuser (?eyes=printed).
const EYE_NOTE = {
  cap: 'A taped bottle cap with a disc of baking paper: what the Build tab makes.',
  printed: 'Plan B: a black printed cup and a 0.8 mm white diffuser, about 9 mm in front of the LEDs. Files in print/. How even the light is here is a drawing, not a measurement.',
};
function setEyes(v = {}) {
  view.setEyes(v);
  for (const b of document.querySelectorAll('[data-eyes]')) b.setAttribute('aria-pressed', String(b.dataset.eyes === EYES.kind));
  $('eye-apart-row').hidden = EYES.kind !== 'printed';
  $('eye-apart').value = String(Math.round(EYES.apart * 100)); $('eye-apart-v').textContent = `${Math.round(EYES.apart * 100)} %`;
  $('eye-light-note').textContent = EYE_NOTE[EYES.kind];
  return { ...EYES };
}
for (const b of document.querySelectorAll('[data-eyes]')) b.addEventListener('click', () => setEyes({ kind: b.dataset.eyes }));
$('eye-apart').addEventListener('input', () => setEyes({ apart: +$('eye-apart').value / 100 }));
setEyes({ kind: new URLSearchParams(location.search).get('eyes') === 'printed' ? 'printed' : 'cap' });
eyes.paint = (i, r, g, b) => view.paintEyeLed(i, r, g, b);
view.onEyeGlow = () => eyes.repaint();
mountEyePanel($('eyes-panel'), eyes);

// The head's moves (head.js): tilt and pan presets and gestures, written to
// the two neck sliders and, only where a gesture asks for more pan than the
// joint has, to the balance controller's turn command, so the heading hold
// and the slew limit stay in charge.
const neckJoint = model.joints.neck_tilt?.limit ?? { lower: -0.44, upper: 0.52 };
const panJoint = model.joints.neck_pan?.limit;
if (panJoint) { ui.pan.min = String(panJoint.lower); ui.pan.max = String(panJoint.upper); }
else ui.pan.closest('.row').hidden = true;
const head = createHead({
  lo: neckJoint.lower, hi: neckJoint.upper, eyes,
  read: () => +ui.neck.value,
  write: (r) => { ui.neck.value = String(r); controller.cmd.neck = +ui.neck.value; $('v-neck').textContent = deg(controller.cmd.neck); },
  pan: panJoint && {
    lo: panJoint.lower, hi: panJoint.upper,
    read: () => +ui.pan.value,
    write: (r) => { ui.pan.value = String(r); controller.cmd.pan = +ui.pan.value; $('v-pan').textContent = panText(controller.cmd.pan); },
  },
  canYaw: () => controller.cmd.balance && !controller.gettingUp && !controller.waking,
  // "Keep the face level" would override the neck; a head move takes it over.
  onStart: () => { if (ui.level.checked) { ui.level.checked = false; readUI(); } },
});
mountHeadPanel($('head-panel'), head);
// Dragging a neck slider by hand is taking over.
ui.neck.addEventListener('input', () => head.stop());
ui.pan.addEventListener('input', () => head.stop());
eyes.update(performance.now() / 1000);
ui.caseOpacity.addEventListener('input', () => { view.setCaseOpacity(+ui.caseOpacity.value); $('v-case').textContent = (+ui.caseOpacity.value * 100).toFixed(0) + ' %'; });
ui.cables.addEventListener('input', () => { view.cablesOn = ui.cables.checked; view.showCables(ui.cables.checked && !ui.primitives.checked); });
ui.primitives.addEventListener('input', () => view.showPrimitives(ui.primitives.checked));
view.cablesOn = true;
ui.frames.addEventListener('input', () => view.showFrames(ui.frames.checked));
ui.com.addEventListener('input', () => { comMarker.visible = ui.com.checked; });
ui.wiring.addEventListener('input', () => inspector.setWiring(ui.wiring.checked));

// The trained policy is optional: the sandbox is complete without one, and a
// missing export must read as "none trained yet", not as a broken page.
const policyStatus = $('policy-status');
let policyLoad = null;
ui.mode.addEventListener('change', async () => {
  if (ui.mode.value === 'policy') {
    policyLoad ??= loadPolicy(POLICY_DIR).then((p) => {
      if (p.manifest.robot && p.manifest.robot !== model.name) throw new Error(`trained on ${p.manifest.robot}, this is ${model.name}`);
      controller.policy = p.run;
      const tr = p.manifest.networks[p.manifest.network ?? Object.keys(p.manifest.networks)[0]].training ?? {};
      policyStatus.textContent = `Policy loaded: ${p.manifest.source ?? 'policy.json'} · trained ${tr.minutes ?? '?'} min, ${tr.steps ?? '?'} steps, reward ${tr.reward ?? '?'}.`;
    }).catch((e) => {
      policyStatus.textContent = `No policy exported yet (${e.message}). Train one: see ml/README.md.`;
      ui.mode.value = 'pid'; policyLoad = null;
    });
    await policyLoad;
  }
  controller.cmd.mode = ui.mode.value;
  controller.reset();
});

$('panel-toggle').onclick = () => $('panel').classList.toggle('hidden');
$('b-reset').onclick = () => resetRobot();
// Stand / park: the balance controller on or off. Off parks the robot (the
// arms over the head, the plate on the floor behind); on wakes it.
const setBalance = (on) => { ui.balance.checked = on; readUI(); };
$('b-stand').onclick = () => setBalance(true);
$('b-park').onclick = () => setBalance(false);
$('b-getup').onclick = () => { controller.cmd.getUp = true; };
for (const b of document.querySelectorAll('[data-ride]')) b.onclick = () => { takeOver(); ui.ride.value = String({ ...LEG_RIDE, stance: stanceRide }[b.dataset.ride]); readUI(); };
// v3: stand on one wheel-leg, or back on both (one-leg.js).
const standButtons = controller.oneLeg ? [...document.querySelectorAll('[data-stand]')] : [];
const legNote = (t) => { if ($('leg-note').textContent !== t) $('leg-note').textContent = t; };
for (const b of standButtons) {
  b.onclick = () => {
    const leg = b.dataset.stand || null, no = leg ? controller.oneLeg.refusal() : '';
    legNote(no);
    if (!no) controller.oneLeg.stand(leg);
  };
  b.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); });      // Space presses it, and does not pause
}
const ON_ONE = { low: 'Crouching, to stand on one leg.', tip: 'Leaning over onto one leg.', settle: 'Leaning over onto one leg.', lift: 'Rising, then lifting the other wheel.', hold: 'Standing on one leg.', crouch: 'Crouching, to come back to both wheels.', ready: 'Crouching, to come back to both wheels.', back: 'Coming back to both wheels.', catch: 'Putting the foot down.', end: 'On both wheels.' };
const setPose = (name) => { waveT = 0; ui.shoulder.value = String(POSES[name].s); ui.elbow.value = String(POSES[name].e); readUI(); };
for (const b of document.querySelectorAll('[data-pose]')) b.onclick = () => setPose(b.dataset.pose);
// Wave: the upper arm forward and up, the forearm swinging, for three seconds.
let waveT = 0;
$('b-wave').onclick = () => { waveT = 3; };
function stepWave(dt) {
  if (waveT <= 0) return;
  waveT -= dt;
  ui.shoulder.value = '0.55';
  ui.elbow.value = String(waveT > 0 ? -0.45 + 0.33 * Math.sin((3 - waveT) * 2 * Math.PI * 1.1) : POSES.carry.e);
  if (waveT <= 0) ui.shoulder.value = String(POSES.carry.s);
  readUI();
}
const armsPanel = TWO_ARMS ? mountArmsPanel($('two-arms'), { controller, seq: auto }) : null;
$('b-knock').onclick = () => knock();
function knock() {
  // Enough forward to put it on its face: the test for Get up.
  const b = controller.baseLink, q = new THREE.Quaternion().copy(b.rotation());
  const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(q); fwd.z = 0; fwd.normalize().multiplyScalar(7);
  b.applyImpulse({ x: fwd.x, y: fwd.y, z: 0 }, true);
}
// What the robot is doing, in a line.
function controlState() {
  const c = controller, t = c.telemetry;
  const text = LEGGED ? (!c.cmd.balance ? 'Motors off — nothing holds it up: a real one goes on its stand first.' : Math.abs(t.pitch ?? 0) > 0.8 || (t.upright ?? 1) < 0.6 ? 'Fallen — press Reset.' : c.oneLeg?.active ? ON_ONE[c.oneLeg.state] : 'Balancing.')
    : c.gettingUp ? 'Getting up — the arms are levering it off the floor.'
    : !c.cmd.balance ? (c.parking ? 'Parking — balancing while the arms come over the head.' : 'Parked — on its wheels and the plate, unpowered.')
    : c.waking ? 'Waking — the arms swing up off the floor first.'
    : Math.abs(t.pitch ?? 0) > 0.6 ? 'Fallen — press Get up.'
    : 'Balancing.';
  if ($('ctl-state').textContent !== text) $('ctl-state').textContent = text;
  $('b-stand').classList.toggle('active', c.cmd.balance);
  $('b-park').classList.toggle('active', !c.cmd.balance);
  if (c.oneLeg) {
    const no = c.oneLeg.refusal(), want = c.oneLeg.want ?? '';
    for (const b of standButtons) {
      const on = want === b.dataset.stand;
      b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on));
      b.setAttribute('aria-disabled', String(!!no && b.dataset.stand !== ''));      // still pressable: it says why not
    }
    if (!no) legNote('');
    // Standing on one leg sets its own ride height.
    for (const e of [ui.ride, ...document.querySelectorAll('[data-ride]')]) e.disabled = c.oneLeg.active;
  }
  $('b-getup').classList.toggle('active', !!c.gettingUp || !!c.cmd.getUp);
}
$('b-pause').onclick = (e) => { paused = !paused; e.currentTarget.classList.toggle('active', paused); };
$('b-crate').onclick = () => {
  const b = controller.baseLink;
  const p = new THREE.Vector3().copy(b.translation());
  const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(new THREE.Quaternion().copy(b.rotation()));
  fwd.z = 0; fwd.normalize();
  testWorld.spawnCrate(p.clone().addScaledVector(fwd, 0.45).setZ(0.9));
};
$('b-nudge').onclick = () => {
  const b = controller.baseLink;
  const a = Math.random() * Math.PI * 2;
  const J = LEGGED ? 2.5 : 3.5;                    // N·s: on legs 3 is the most it takes at every height
  b.applyImpulse({ x: Math.cos(a) * J, y: Math.sin(a) * J, z: 0 }, true);
};

function resetRobot() {
  physics.reset(spawn);
  controller.reset();
  if (TWO_ARMS) testWorld.resetGraspables();
  ui.drive.value = '0'; ui.turn.value = '0'; waveT = 0;
  ui.pan.value = '0';
  ui.shoulder.value = String(controller.cmd.shoulder); ui.elbow.value = String(controller.cmd.elbow);
  if (LEGGED) ui.ride.value = String(stanceRide);
  ui.balance.checked = true; if (controller.oneLeg) legNote('');
  head.stop();
  readUI();
}

// keyboard: momentary, and it re-centres the sliders on release
const keys = new Set();
addEventListener('keydown', (e) => {
  if (e.target.matches('input,select,textarea')) return;
  const k = e.key.toLowerCase();
  if (k === 'escape') { inspector.clear(); return; }
  if (k === ' ') { e.preventDefault(); $('b-pause').click(); return; }
  if (k === 'r') { resetRobot(); return; }
  if (armsPanel && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (k in MOVE_KEYS) { keys.add(k); return; }
    if (e.repeat ? 'ohvb123'.includes(k) : armsPanel.key(k)) return;
  }
  if (TWO_ARMS && 'qezx456'.includes(k)) return;       // the joined arms' keys
  if (k === 'q' || k === 'e') { waveT = 0; ui.shoulder.value = String(+ui.shoulder.value + (k === 'q' ? -0.15 : 0.15)); readUI(); return; }
  if (k === 'z' || k === 'x') { waveT = 0; ui.elbow.value = String(+ui.elbow.value + (k === 'z' ? -0.15 : 0.15)); readUI(); return; }
  if (k === 'p') { setBalance(!ui.balance.checked); return; }
  if (k === 'g' && !LEGGED) { controller.cmd.getUp = true; return; }
  if (k === 'f') { ui.level.checked = !ui.level.checked; readUI(); return; }
  if (k === 'l') { ui.lamp.checked = !ui.lamp.checked; setLamp(ui.lamp.checked); return; }
  if (k >= '1' && k <= '6') {
    if (LEGGED && k === '3') return;                  // no pose reaches the floor on legs
    k === '6' ? $('b-wave').click() : setPose(['fold', 'carry', 'pick', 'reach', 'up'][+k - 1]); return; }
  keys.add(k === 'arrowup' ? 'w' : k === 'arrowdown' ? 's' : k === 'arrowleft' ? 'a' : k === 'arrowright' ? 'd' : k);
});
addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  keys.delete(k === 'arrowup' ? 'w' : k === 'arrowdown' ? 's' : k === 'arrowleft' ? 'a' : k === 'arrowright' ? 'd' : k);
});
addEventListener('blur', () => keys.clear());

function applyKeys(dt) {
  const kd = (keys.has('w') ? 1 : 0) - (keys.has('s') ? 1 : 0);
  const kt = (keys.has('a') ? 1 : 0) - (keys.has('d') ? 1 : 0);
  if (auto?.running) {
    if (!kd && !kt) { ui.drive.value = String(controller.cmd.drive); ui.turn.value = String(controller.cmd.turn); return; }
    takeOver();
  }
  // Live caps, not the slider's own bounds: when the governor sheds authority
  // the held key has to come back with it.
  const dCap = controller.telemetry.driveCap ?? controller.speedLimit;
  const tCap = Math.min(+ui.turn.max, controller.telemetry.turnCap ?? controller.turnLimit);
  if (kd) ui.drive.value = String(THREE.MathUtils.clamp(+ui.drive.value + kd * 1.6 * dt, -dCap, dCap));
  else if (+ui.drive.value !== 0) ui.drive.value = String(THREE.MathUtils.damp(+ui.drive.value, 0, 6, dt));
  if (kt) ui.turn.value = String(THREE.MathUtils.clamp(+ui.turn.value + kt * 4 * dt, -tCap, tCap));
  else if (+ui.turn.value !== 0) ui.turn.value = String(THREE.MathUtils.damp(+ui.turn.value, 0, 9, dt));
  // The slider can still be dragged past a shrinking cap; keep it honest.
  ui.drive.value = String(THREE.MathUtils.clamp(+ui.drive.value, -dCap, dCap));
  ui.turn.value = String(THREE.MathUtils.clamp(+ui.turn.value, -tCap, tCap));
  controller.cmd.drive = +ui.drive.value;
  controller.cmd.turn = +ui.turn.value + head.turn;
}

// ------------------------------------------------------- framing & picking
// Selecting a part flies the orbit camera to it. The approach direction is
// whatever you are already looking from, so a click reframes the shot without
// spinning the world out from under you.
const focus = {
  active: false, t: 0, dur: 0.75,
  fromPos: new THREE.Vector3(), fromTgt: new THREE.Vector3(),
  toPos: new THREE.Vector3(), toTgt: new THREE.Vector3(),
};
const sphere = new THREE.Sphere();

function frameBox(box) {
  if (ui.cam.value !== 'orbit') { ui.cam.value = 'orbit'; readUI(); }
  box.getBoundingSphere(sphere);
  const radius = Math.max(sphere.radius, 0.02);
  // The lower clamp is what keeps a 21 mm IMU legible: framed to fill the view
  // it would be a chip floating in nothing, with no robot around it for scale.
  const dist = THREE.MathUtils.clamp(radius / Math.sin(THREE.MathUtils.degToRad(camera.fov) / 2) * 2.1, 0.5, 3.2);

  const dir = camera.position.clone().sub(controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(1.2, -1.4, 0.7);
  dir.normalize();
  // Keep a three-quarter view: straight down or dead level both read badly.
  const pitch = THREE.MathUtils.clamp(Math.asin(dir.z), -0.15, 0.85);
  const yaw = Math.atan2(dir.y, dir.x);
  dir.set(Math.cos(pitch) * Math.cos(yaw), Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch));

  focus.fromPos.copy(camera.position); focus.fromTgt.copy(controls.target);
  focus.toTgt.copy(sphere.center);
  focus.toPos.copy(sphere.center).addScaledVector(dir, dist);
  focus.t = 0; focus.active = true;
}

controls.addEventListener('start', () => { focus.active = false; });

function stepFocus(dt) {
  if (!focus.active) return;
  focus.t = Math.min(1, focus.t + dt / focus.dur);
  const e = focus.t < 0.5 ? 4 * focus.t ** 3 : 1 - (-2 * focus.t + 2) ** 3 / 2;  // easeInOutCubic
  camera.position.lerpVectors(focus.fromPos, focus.toPos, e);
  controls.target.lerpVectors(focus.fromTgt, focus.toTgt, e);
  if (focus.t >= 1) focus.active = false;
}

// Click to select in the scene. A drag is an orbit, not a click, so the
// threshold is on distance and not just on the event.
{
  const ray = new THREE.Raycaster();
  const down = { x: 0, y: 0, t: 0 };
  const canvas = renderer.domElement;
  canvas.addEventListener('pointerdown', (e) => { down.x = e.clientX; down.y = e.clientY; down.t = performance.now(); });
  canvas.addEventListener('pointerup', (e) => {
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5 || performance.now() - down.t > 600) return;
    ray.setFromCamera(
      new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1),
      camera,
    );
    const hit = ray.intersectObjects(view.pickables(), false)[0];
    if (hit) { if (inspector.selectByLink(hit.object.userData.link)) tabs.select('inspect'); }
    else inspector.clear();
  });
}

// ---------------------------------------------------------------- model info
{
  const bodies = [...physics.bodies.keys()];
  const lumped = [...physics.owner.entries()].filter(([l, o]) => l !== o);
  const actuated = [...physics.joints.keys()];
  const mass = physics.totalMass();
  const lines = [
    `<b>${model.name}</b>`,
    `${Object.keys(model.links).length} links, ${Object.keys(model.joints).length} joints`,
    `${bodies.length} rigid bodies · ${actuated.length} actuated`,
    `${lumped.length} links lumped into their parent`,
    `total mass  <b>${mass.toFixed(3)} kg</b>`,
    `wheel radius  <b>${controller.wheelRadius} m</b>`,
    `track  <b>${(controller.track * 1000).toFixed(0)} mm</b> · CoM <b>${(controller.comHeight * 1000).toFixed(0)} mm</b> above the axle`,
    ...(LEGGED ? [
      `ride height  <b>${LEG_RIDE.min * 1000}–${LEG_RIDE.max * 1000} mm</b> · stance <b>${(stanceRide * 1000).toFixed(0)} mm</b>`,
      'trim  <b>0°</b> — the hips and knees keep the axle under the CoM',
      'no edge to sit on: switched off, it falls',
      ...(TWO_ARMS ? [
        'two arms, 5 servos each, nothing joining them · <b>100 g</b> a hand',
        `shoulder to pads  <b>${((controller.arms.geo.L1 + controller.arms.geo.L2 + controller.arms.geo.L3) * 1000).toFixed(0)} mm</b> · jaws open to <b>89 mm</b>`,
      ] : []),
      ...(controller.oneLeg ? [`stands on one leg leaning <b>${(controller.oneLeg.lean * 57.3).toFixed(0)}°</b>, on its wheel and the outrigger beside it`] : []),
      'a design, not a built robot: masses are estimates',
    ] : [`trim  <b>${(controller.trim * 57.3).toFixed(1)}°</b> nose-down — the CoM sits behind the axle so it sits down backward`]),
    controller.edges ? `edge stops  <b>${(controller.edges.front * 57.3).toFixed(1)}°</b> forward · <b>${(controller.edges.back * 57.3).toFixed(1)}°</b> back` : '',
  ];
  const warnings = [...physics.warnings, ...inspector.warnings];
  if (warnings.length) lines.push('', ...warnings.map((w) => `<span class="w">! ${w}</span>`));
  $('info-body').innerHTML = lines.join('\n');
  $('t-mass').textContent = mass.toFixed(2) + ' kg';
}

// ---------------------------------------------------------------- build
// The build tutorial (build.js). Every step but the last freezes the robot
// where it was spawned and draws only the parts fitted so far, the current
// step's lit, with its cables and its connections to what is already built.
// The last step is the finished robot, live — and the page opens on it.
const LAST_STEP = BUILD_STEPS.length - 1;
let step = LAST_STEP, building = false, userOpacity = +ui.caseOpacity.value;
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
$('c-step').innerHTML = BUILD_STEPS.map((st, i) => `<option value="${i}">${i + 1}. ${esc(st.title)}</option>`).join('');

function setOpacity(v) {
  ui.caseOpacity.value = String(v);
  ui.caseOpacity.dispatchEvent(new Event('input'));
}

function setStep(i, { fly = true } = {}) {
  if (LEGGED) return;                    // no tutorial: the Build tab lists what changes
  i = THREE.MathUtils.clamp(Math.round(i), 0, LAST_STEP);
  const was = building, st = BUILD_STEPS[i];
  step = i; building = i < LAST_STEP;
  $('c-step').value = String(i);
  $('b-prev').disabled = i === 0;
  $('b-next').disabled = i === LAST_STEP;
  // The parts lists: what this step adds (lit in the scene), and what is on
  // the robot already. The swatches are the scene's colours.
  const before = BUILD_STEPS.slice(0, i).flatMap((s) => s.parts);
  const now = partItems(st.parts), had = partItems(before).filter((x) => !now.some((y) => y.id === x.id));
  const list = (items, cls) => `<ul class="step-parts ${cls}">${items.map((x) => `<li data-item="${esc(x.id)}">${esc(x.name)}</li>`).join('')}</ul>`;
  $('build-step').innerHTML = `
    <p class="step-n">Step ${i + 1} of ${BUILD_STEPS.length}</p>
    <h3>${esc(st.title)}</h3>
    <p class="step-sum">${esc(st.summary)}</p>
    ${now.length ? `<h4 class="parts-h"><i style="background:var(--accent)"></i>This step</h4>${list(now, 'now')}` : ''}
    ${had.length
      ? `<details class="had-wrap"${had.length <= 4 || !building ? ' open' : ''}><summary class="parts-h"><i style="background:#5b6472"></i>${building ? 'Fitted already' : 'Everything fitted'} (${had.length})</summary>${list(had, 'had')}</details>`
      : '<h4 class="parts-h"><i style="background:#5b6472"></i>Fitted already</h4><p class="hint">Nothing yet: this is where it starts.</p>'}
    <h4 class="parts-h">What to do</h4>
    <ol>${st.todo.map((t) => `<li>${esc(t)}</li>`).join('')}</ol>
    ${st.warn ? `<p class="step-warn">${esc(st.warn)}</p>` : ''}
    ${st.tip ? `<p class="hint">${esc(st.tip)}</p>` : ''}`;

  inspector.clear();
  if (building) {
    if (!was) userOpacity = +ui.caseOpacity.value;
    const shown = new Set(), built = new Set();
    for (const s of BUILD_STEPS.slice(0, i + 1)) { s.parts.forEach((x) => shown.add(x)); s.elements.forEach((x) => built.add(x)); }
    resetRobot();
    paused = true;
    view.setBuild(shown, new Set(st.parts));
    inspector.setBuild(built, new Set(st.elements));
    setOpacity(st.xray ? 0.25 : userOpacity);
  } else {
    view.setBuild(null);
    inspector.setBuild(null);
    if (was) { setOpacity(userOpacity); resetRobot(); paused = false; $('b-pause').classList.remove('active'); }
  }
  document.body.classList.toggle('building', building);
  view.sync(physics);
  if (fly) {
    const box = building ? view.boxOfParts(new Set(st.parts)) : view.boxOf(Object.keys(model.links));
    if (!box.isEmpty()) frameBox(box);
  }
  const url = new URL(location.href);
  if (building) url.searchParams.set('step', String(i + 1)); else url.searchParams.delete('step');
  history.replaceState(null, '', url);
}
// Hovering an item in either list lights it in the scene, and shows it on
// its own, turning, in a popup left of the sidebar.
const preview = new ItemPreview();
const itemMeshes = (id) => [
  ...[...view.linkMeshes.values()].flat().filter((m) => m.userData.item === id && !m.userData.standIn),
  ...view.cables.items.filter((it) => it.def.item === id).flatMap((it) => {
    const tubes = it.meshes.map((m) => { m.userData.cableGeometry = true; return m; });
    return [...tubes, ...(it.rod ? [it.rod] : []), ...it.plugs.filter(Boolean).map((p) => p.mesh)];
  }),
];
let previewed = null;
$('build-step').addEventListener('pointerover', (e) => {
  const li = e.target.closest('li[data-item]'), id = li?.dataset.item ?? null;
  view.hoverItem(id);
  if (id === previewed) return;
  previewed = id;
  if (id) preview.show(itemMeshes(id), li.textContent, li, ITEM_PURPOSE[id]); else preview.hide();
});
$('build-step').addEventListener('pointerleave', () => { view.hoverItem(null); previewed = null; preview.hide(); });
$('panel').addEventListener('scroll', () => { if (previewed) { previewed = null; preview.hide(); } });
// Every item the scene draws needs a name in the lists, and every listed item
// something to light: say so in the Model panel if one does not.
if (!LEGGED) {
  // (the sunglasses are an accessory, never built; the printed eyes an option beside the caps)
  const drawn = new Set([...view.linkMeshes.values()].flat().filter((m) => !m.userData.standIn && m.userData.part !== 'sunglasses' && m.userData.eye !== 'printed').map((m) => m.userData.item));
  for (const it of view.cables.items) drawn.add(it.def.item);
  const listed = new Set(Object.values(PART_ITEMS).flat());
  const issues = [
    ...[...drawn].filter((i) => !ITEM_NAMES[i] || !listed.has(i)).map((i) => `build: item "${i}" is drawn but not in any step's list`),
    ...Object.keys(ITEM_NAMES).filter((i) => !ITEM_PURPOSE[i]).map((i) => `build: item "${i}" has no purpose text`),
    ...[...listed].filter((i) => !drawn.has(i)).map((i) => `build: item "${i}" is listed but nothing draws it`),
  ];
  if (issues.length) $('info-body').innerHTML += '\n' + issues.map((w) => `<span class="w">! ${esc(w)}</span>`).join('\n');
  globalThis.__buildIssues = issues;
}
$('b-prev').onclick = () => setStep(step - 1);
$('b-next').onclick = () => setStep(step + 1);
$('c-step').onchange = () => setStep(+$('c-step').value);
addEventListener('keydown', (e) => {
  if (e.target.matches('input,select,textarea')) return;
  if (e.key === '[') setStep(step - 1);
  if (e.key === ']') setStep(step + 1);
});
if (LEGGED) {
  $('changes').innerHTML = changesHTML();
  // Pointing at a part that is in the model lights it.
  $('changes').addEventListener('pointerover', (e) => view.hoverItem(e.target.closest('li[data-item]')?.dataset.item ?? null));
  $('changes').addEventListener('pointerleave', () => view.hoverItem(null));
} else {
  const asked = +new URLSearchParams(location.search).get('step');
  setStep(asked >= 1 ? asked - 1 : LAST_STEP, { fly: asked >= 1 && asked - 1 < LAST_STEP });
}

// Exposed for automated checks and console poking.
globalThis.__sim = { model, head, tabs, world, physics, controller, view, testWorld, inspector, auto, armsPanel, ui, THREE, camera, controls, eyes,
  masses: () => Object.fromEntries([...physics.bodies].map(([k, b]) => [k, +b.mass().toFixed(4)])),
  settle: (seconds) => { for (let i = 0; i < seconds / FIXED_DT; i++) { controller.step(FIXED_DT); world.step(); } return controller.telemetry; },
  setPaused: (v) => { paused = v; },
  setStep, get step() { return step; }, BUILD_STEPS,
  // The adult sunglasses on (true) or off (false), as the sidebar's toggle; no argument reads it.
  sunglasses: (on) => { if (on !== undefined) { ui.sunglasses.checked = !!on; view.setSunglasses(!!on); } return ui.sunglasses.checked; },
  // { kind: 'cap' | 'printed', apart: 0-1 }: the eyes' holders, as the sidebar's switch; no argument reads it.
  eyeHolders: setEyes,
};
globalThis.__sim.audit = makeAudit(globalThis.__sim);   // await __sim.audit.parts() / .cables() — see audit.js

// ---------------------------------------------------------------- loop
const camPos = new THREE.Vector3(), camQuat = new THREE.Quaternion();
let rideBusy = false, acc = 0, last = performance.now(), fps = 60, hudAt = 0;

function tick(now) {
  requestAnimationFrame(tick);
  const real = Math.min((now - last) / 1000, 0.1);
  last = now;
  fps += (1 / Math.max(real, 1e-4) - fps) * 0.08;

  if (!paused && !building) head.update(real * timeScale);
  applyKeys(real);
  stepWave(real);
  armsPanel?.step(real, keys);
  if (auto?.running || rideBusy) {                     // the ride slider follows a sequence
    rideBusy = !!auto.running; ui.ride.value = String(controller.rideFor(controller.cmd.drop)); $('v-ride').textContent = `${(+ui.ride.value * 1000).toFixed(0)} mm`;
  }
  controlState();

  if (!paused && !building) {
    acc += real * timeScale;
    let steps = 0;
    while (acc >= FIXED_DT && steps < 8) {
      controller.step(FIXED_DT);
      world.step();
      acc -= FIXED_DT; steps++;
    }
    if (steps === 8) acc = 0;
  }

  eyes.update(now / 1000);
  view.sync(physics);
  testWorld.sync();
  inspector.update(camera, real);

  const t = controller.telemetry;
  if (ui.com.checked) comMarker.position.copy(physics.centerOfMass());

  // camera
  const mode = ui.cam.value;
  controls.enabled = mode === 'orbit';
  if (mode === 'orbit') {
    stepFocus(real);
    controls.update();
  } else if (mode === 'chase') {
    physics.linkTransform('base_link', camPos, camQuat);
    const yaw = Math.atan2(
      new THREE.Vector3(1, 0, 0).applyQuaternion(camQuat).y,
      new THREE.Vector3(1, 0, 0).applyQuaternion(camQuat).x,
    );
    const back = new THREE.Vector3(-Math.cos(yaw), -Math.sin(yaw), 0).multiplyScalar(1.5);
    camera.position.lerp(camPos.clone().add(back).setZ(camPos.z + 0.65), 0.12);
    camera.lookAt(camPos);
  } else {
    physics.linkTransform('camera_link', camPos, camQuat);
    camera.position.copy(camPos);
    // link frame is x-forward/z-up; a three camera is -z-forward/+y-up
    camera.quaternion.copy(camQuat).multiply(ONBOARD);
  }

  if (now - hudAt > 90) {
    hudAt = now;
    $('t-pitch').textContent = deg(t.pitch ?? 0);
    $('t-roll').textContent = deg(t.roll ?? 0);
    $('t-speed').textContent = (t.speed ?? 0).toFixed(2) + ' m/s';
    $('t-yaw').textContent = (t.yawRate ?? 0).toFixed(2);
    $('t-height').textContent = (t.height ?? 0).toFixed(3) + ' m';
    $('t-neck').textContent = `${deg(physics.jointAngle('neck_tilt'))} · ${deg(physics.jointAngle('neck_pan'))}`;
    $('t-lean').textContent = deg(t.lean ?? 0);
    $('t-trim').textContent = deg(controller.integ);
    // Share of the last half second the drive wanted more torque than the
    // stepper has. On hardware that is lost steps, and the odometry lying.
    $('t-stall').textContent = ((t.stall ?? 0) * 100).toFixed(0) + ' %';
    $('t-posture').textContent = deg(controller.trim);
    $('t-wl').textContent = (t.wheelL ?? 0).toFixed(1);
    $('t-wr').textContent = (t.wheelR ?? 0).toFixed(1);
    $('t-fps').textContent = fps.toFixed(0);
    if (TWO_ARMS) for (const s of ['left', 'right']) $(`t-hand-${s}`).textContent = controller.arms.state(s);
    if (LEGGED) {
      const L = controller.oneLeg, stood = L?.only && controller.prevLeg?.[L.only];
      const two = controller.legLoad(0.5), one = stood ? controller.legLoad(1, stood) : controller.legLoad(1), f = (v) => Math.abs(v).toFixed(2);
      const line = stood ? `On one leg, by statics: its knee needs ${f(one.knee)} N·m, the spring gives ${f(one.spring)}, the servo ${f(one.servo)}. A servo like this is rated for ${ONE_LEG.rated} for long. Hip ${f(one.hip)}.`
        : `Holding still, by statics: each knee needs ${f(two.knee)} N·m, the spring gives ${f(two.spring)}, the servo ${f(two.servo)}; all the weight on one leg, its servo ${f(one.servo)} of ${model.joints.knee_left.limit.effort}${L ? ` (${ONE_LEG.rated} for long)` : ''}. Hip ${f(two.hip)}.`;
      if ($('v-legload').textContent !== line) $('v-legload').textContent = line;
    }
    const st = $('t-state');
    const up = t.upright ?? 1;
    st.className = 'state ' + (up > 0.8 ? 'ok' : up > 0.35 ? 'warn' : 'bad');
    st.textContent = paused ? 'paused' : up > 0.8 ? 'upright' : up > 0.35 ? 'tipping' : 'down';
  }

  renderer.render(scene, camera);
}

const ONBOARD = new THREE.Quaternion().setFromRotationMatrix(
  new THREE.Matrix4().makeBasis(
    new THREE.Vector3(0, -1, 0),   // camera +X  = link -Y (right)
    new THREE.Vector3(0, 0, 1),    // camera +Y  = link +Z (up)
    new THREE.Vector3(-1, 0, 0),   // camera +Z  = link -X (back)
  ),
);

function resize() {
  const w = innerWidth, h = innerHeight;
  camera.aspect = w / h; camera.updateProjectionMatrix();
  renderer.setSize(w, h);
}
addEventListener('resize', resize);
resize();
readUI();
boot.classList.add('done');
requestAnimationFrame(tick);
