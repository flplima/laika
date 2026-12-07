// URDF -> three.js. Builds one Object3D per link so poses can be written
// straight from the physics read-back each frame.
import * as THREE from 'three';
import { quatFromRPY } from './urdf.js';
import { buildDetails, Cables, CASE_MATS, EYE_LEDS, EYE_GLOW, SUNGLASSES, PHONE_ON, paintEyeLed } from './details.js';

const CYL_FIX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

function geoFor(g) {
  if (g.type === 'box') return new THREE.BoxGeometry(...g.size);
  if (g.type === 'cylinder') return new THREE.CylinderGeometry(g.radius, g.radius, g.length, 40);
  if (g.type === 'sphere') return new THREE.SphereGeometry(g.radius, 32, 20);
  return null;
}

// A textured board has one material per face: its variant is the same
// array, each face's material swapped for its own variant.
function perFace(cache, base, of) {
  let m = cache.get(base);
  if (!m) { m = base.map(of); cache.set(base, m); }
  return m;
}

export class RobotView {
  constructor(model, scene) {
    this.model = model;
    this.linkGroups = new Map();
    this.linkMeshes = new Map();   // link name -> visual meshes only (no collision, no helpers)
    this.root = new THREE.Group();
    this.root.name = 'robot';
    this.collisionMeshes = [];
    this.frameHelpers = [];
    this.primitives = [];          // the URDF's own visual boxes, kept for the "primitives" view
    scene.add(this.root);
    this.cables = new Cables(scene);
    this.caseOpacity = 1;

    const mats = {};
    for (const [name, m] of Object.entries(model.materials)) {
      mats[name] = new THREE.MeshStandardMaterial({
        color: m.color, roughness: 0.45, metalness: 0.25,
        transparent: m.opacity < 1, opacity: m.opacity,
      });
    }
    const fallback = new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.5, metalness: 0.2 });
    const collisionMat = new THREE.MeshBasicMaterial({ color: 0x22e6a0, wireframe: true, transparent: true, opacity: 0.9 });

    // Focus mode swaps materials rather than editing them: the URDF materials
    // are shared across links, so editing one would repaint half the robot.
    // Both variants are cloned per base material, so the x-rayed robot keeps
    // its own colours instead of collapsing into one grey silhouette.
    this.hiMats = new Map();       // base material -> highlighted clone
    this.dimMats = new Map();      // base material -> x-rayed clone
    this.focused = null;

    for (const link of Object.values(model.links)) {
      const g = new THREE.Group();
      g.name = link.name;
      const meshes = [];
      // The detailed parts stand in for the URDF primitives where a builder
      // exists; the primitives stay in the scene, hidden, for the plain view.
      const detail = buildDetails(link, model);
      if (detail) { g.add(detail.group); meshes.push(...detail.meshes); }
      for (const v of link.visuals) {
        const geo = geoFor(v.geometry); if (!geo) continue;
        const mesh = new THREE.Mesh(geo, mats[v.material] ?? fallback);
        mesh.castShadow = true; mesh.receiveShadow = true;
        mesh.position.set(...v.origin.xyz);
        mesh.quaternion.copy(quatFromRPY(v.origin.rpy));
        if (v.geometry.type === 'cylinder') mesh.quaternion.multiply(CYL_FIX);
        mesh.userData.link = link.name;
        mesh.userData.base = mesh.material;
        mesh.userData.primitive = true;
        mesh.userData.part = link.name;
        mesh.userData.standIn = !!detail;     // hidden behind the parts unless the primitives view is on
        mesh.visible = !detail;
        g.add(mesh); meshes.push(mesh);
        if (detail) { this.primitives.push({ mesh, detail: detail.group }); }
      }
      for (const c of link.collisions) {
        const geo = geoFor(c.geometry); if (!geo) continue;
        const mesh = new THREE.Mesh(geo, collisionMat);
        mesh.position.set(...c.origin.xyz);
        mesh.quaternion.copy(quatFromRPY(c.origin.rpy));
        if (c.geometry.type === 'cylinder') mesh.quaternion.multiply(CYL_FIX);
        mesh.visible = false;
        g.add(mesh); this.collisionMeshes.push(mesh);
      }
      const axes = new THREE.AxesHelper(0.06);
      axes.visible = false;
      g.add(axes); this.frameHelpers.push(axes);

      this.linkGroups.set(link.name, g);
      this.linkMeshes.set(link.name, meshes);
      this.root.add(g);
    }
  }

  showCollision(on) { for (const m of this.collisionMeshes) m.visible = on; }
  showFrames(on) { for (const a of this.frameHelpers) a.visible = on; }
  showCables(on) { this.cables.setVisible(on); }
  // The URDF's boxes instead of the parts — what the physics and the checker see.
  showPrimitives(on) {
    for (const p of this.primitives) { p.mesh.visible = on; p.detail.visible = !on; }
    this.cables.setVisible(!on && this.cablesOn);
  }
  // One LED of the eyes, painted in place (no allocation), on the part and
  // on the x-rayed or build-step copies of its materials already made.
  paintEyeLed(i, r, g, b) {
    paintEyeLed(i, r, g, b);
    const { lit, glow } = EYE_LEDS[i];
    for (const cache of [this.dimMats, this.hiMats, this.hoverMats]) {
      const l = cache?.get(lit), w = cache?.get(glow);
      if (l) l.emissive.copy(lit.emissive);
      if (w) w.color.copy(glow.color);
    }
  }

  // The adult sunglasses on the head, or not: an accessory, drawn only on the
  // whole robot (never in a build step), outside the physics.
  setSunglasses(on) {
    SUNGLASSES.on = !!on;
    for (const mesh of this.linkMeshes.get('head_link') ?? []) {
      if (mesh.userData.part === 'sunglasses') mesh.visible = SUNGLASSES.on && !this.build;
    }
  }

  // The phone in the head's slot, or not: drawn only on the whole robot (never
  // in a build step). Its mass is the physics' (RobotPhysics.setPayload).
  setPhone(on) {
    PHONE_ON.on = !!on;
    for (const mesh of this.linkMeshes.get('head_link') ?? []) {
      if (mesh.userData.part === 'phone') mesh.visible = PHONE_ON.on && !this.build;
    }
  }

  // See-through cases: the module's walls, the head's shell and the face.
  setCaseOpacity(v) {
    this.caseOpacity = v;
    for (const m of CASE_MATS) {
      // The face's acrylic is tinted glass at full opacity too: scale it.
      const o = (m.userData.baseOpacity ?? 1) * v;
      m.transparent = o < 0.999; m.opacity = o; m.depthWrite = o >= 0.999;
      m.needsUpdate = true;
    }
    // The light through the face fades as the face goes see-through.
    EYE_GLOW.gain = 0.6 * v;
    this.onEyeGlow?.();
  }

  // Every visual mesh, for picking.
  pickables() { return [...this.linkMeshes.values()].flat().filter((m) => m.visible); }

  #highlightOf(base) {
    if (Array.isArray(base)) return perFace(this.hiMats, base, (b) => this.#highlightOf(b));
    let m = this.hiMats.get(base);
    if (!m) {
      m = base.clone();
      m.emissive = new THREE.Color(0xd2603a);
      m.emissiveIntensity = 0.5;
      m.roughness = Math.max(0.25, base.roughness - 0.15);
      this.hiMats.set(base, m);
    }
    return m;
  }

  #dimOf(base) {
    if (Array.isArray(base)) return perFace(this.dimMats, base, (b) => this.#dimOf(b));
    let m = this.dimMats.get(base);
    if (!m) {
      m = base.clone();
      m.transparent = true; m.opacity = 0.2; m.depthWrite = false;
      m.roughness = 0.85; m.metalness = 0;
      this.dimMats.set(base, m);
    }
    return m;
  }

  // The build tutorial (build.js): only the parts on the robot so far are
  // drawn, and the ones the current step adds are lit. null shows it all.
  setBuild(shown, current) {
    this.build = shown ? { shown, current } : null;
    for (const meshes of this.linkMeshes.values()) {
      for (const mesh of meshes) {
        const p = mesh.userData.part, extra = p === 'sunglasses' ? SUNGLASSES : p === 'phone' ? PHONE_ON : null;
        if (!mesh.userData.standIn) mesh.visible = extra ? !shown && extra.on : !shown || shown.has(p);
        if (!this.focused) mesh.material = this.#restingMaterial(mesh);
      }
    }
    this.cables.setBuild(shown, current);
  }

  #restingMaterial(mesh) {
    if (this.hovered && mesh.userData.item === this.hovered) return this.#hoverOf(mesh.userData.base);
    return this.build?.current.has(mesh.userData.part) ? this.#highlightOf(mesh.userData.base) : mesh.userData.base;
  }

  // One item lit, bright and cool against the step's orange — what the parts
  // list is pointing at. null lets go.
  hoverItem(id) {
    if (id === this.hovered) return;
    this.hovered = id;
    if (!this.focused) for (const meshes of this.linkMeshes.values()) for (const mesh of meshes) mesh.material = this.#restingMaterial(mesh);
    this.cables.setHover(id);
  }

  #hoverOf(base) {
    if (Array.isArray(base)) return perFace(this.hoverMats ??= new Map(), base, (b) => this.#hoverOf(b));
    let m = (this.hoverMats ??= new Map()).get(base);
    if (!m) {
      m = base.clone();
      m.emissive = new THREE.Color(0x4fd0ff); m.emissiveIntensity = 0.9;
      if (m.transparent) { m.opacity = Math.max(m.opacity, 0.55); }
      this.hoverMats.set(base, m);
    }
    return m;
  }

  // World box around the meshes and cables of the given build parts.
  boxOfParts(parts, target = new THREE.Box3()) {
    target.makeEmpty();
    const v = new THREE.Vector3();
    for (const meshes of this.linkMeshes.values()) {
      for (const mesh of meshes) {
        if (!mesh.visible || !parts.has(mesh.userData.part)) continue;
        mesh.updateWorldMatrix(true, false);
        const g = mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        const bb = g.boundingBox;
        for (let i = 0; i < 8; i++) {
          v.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y : bb.min.y, i & 4 ? bb.max.z : bb.min.z).applyMatrix4(mesh.matrixWorld);
          target.expandByPoint(v);
        }
      }
    }
    return this.cables.boxOf(parts, target);
  }

  // Light the named links and x-ray everything else; null restores the model.
  setFocus(names) {
    const set = names?.length ? new Set(names) : null;
    this.focused = set;
    for (const [name, meshes] of this.linkMeshes) {
      for (const mesh of meshes) {
        if (!set) { mesh.material = this.#restingMaterial(mesh); mesh.castShadow = true; continue; }
        const on = set.has(name);
        mesh.material = on ? this.#highlightOf(mesh.userData.base) : this.#dimOf(mesh.userData.base);
        mesh.castShadow = on;
      }
    }
  }

  // World-space box of a set of links, from their VISUAL meshes only — collision
  // shapes and axis helpers would otherwise inflate it.
  boxOf(names, target = new THREE.Box3()) {
    target.makeEmpty();
    const v = new THREE.Vector3();
    for (const name of names) {
      const meshes = this.linkMeshes.get(name) ?? [];
      for (const mesh of meshes) {
        mesh.updateWorldMatrix(true, false);
        const g = mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        const bb = g.boundingBox;
        for (let i = 0; i < 8; i++) {
          v.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y : bb.min.y, i & 4 ? bb.max.z : bb.min.z)
            .applyMatrix4(mesh.matrixWorld);
          target.expandByPoint(v);
        }
      }
      // Pure frames (camera_link, base_footprint) have no geometry at all: the
      // link origin is the only thing there is to point at.
      if (!meshes.length) {
        const g = this.linkGroups.get(name);
        if (g) { g.updateWorldMatrix(true, false); target.expandByPoint(v.setFromMatrixPosition(g.matrixWorld)); }
      }
    }
    return target;
  }

  sync(physics) {
    const p = new THREE.Vector3(), q = new THREE.Quaternion();
    for (const [name, g] of this.linkGroups) {
      physics.linkTransform(name, p, q);
      g.position.copy(p); g.quaternion.copy(q);
    }
    this.root.updateMatrixWorld(true);
    this.cables.update(this.linkGroups);
  }
}
