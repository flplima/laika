// A small turntable of one item, floating left of the sidebar while its line
// in a build step's parts list is hovered: the item's own meshes (or its
// cable), as they sit on the robot now, spinning about the vertical axis.
//
// A second renderer with its own scene. The part meshes are re-wrapped, not
// copied: they share geometry and material with the main view (always the
// base material, never the step's orange or the hover blue). A cable's tube
// is cloned, because the main view rebuilds and disposes it every frame.
import * as THREE from 'three';

const SIZE = 200;

export class ItemPreview {
  constructor() {
    this.el = document.createElement('div');
    this.el.id = 'item-preview';
    this.el.innerHTML = '<div class="ip-stage"></div><p class="ip-name"></p><p class="ip-purpose"></p>';
    document.body.appendChild(this.el);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.setSize(SIZE, SIZE);
    this.el.querySelector('.ip-stage').appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.add(new THREE.HemisphereLight(0xb7c6da, 0x20242b, 1.5));
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(2, -3, 4);
    this.scene.add(key);
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.001, 10);
    this.camera.up.set(0, 0, 1);                // Z up, like the robot's frame
    this.spin = new THREE.Group();              // turns about Z
    this.scene.add(this.spin);
    this.owned = [];                            // cloned cable geometry to free
    this.raf = 0;
    this.last = 0;
  }

  // meshes: the item's meshes in the main scene (current world matrices).
  // anchor: the hovered list element, to line the popup up with it.
  // purpose: a sentence on what it is for, under its name.
  show(meshes, name, anchor, purpose = '') {
    this.clear();
    if (!meshes.length) return this.hide();
    const content = new THREE.Group();
    const box = new THREE.Box3();
    for (const src of meshes) {
      src.updateWorldMatrix(true, false);
      const cable = src.userData.cableGeometry;
      const geo = cable ? src.geometry.clone() : src.geometry;
      if (cable) this.owned.push(geo);
      const m = new THREE.Mesh(geo, this.#material(src.userData.base ?? src.material));
      m.matrixAutoUpdate = false;
      m.matrix.copy(src.matrixWorld);
      content.add(m);
      // A clear panel is mostly its edges, a plug has its shell and strain
      // relief as children: bring those along.
      src.traverse((ch) => {
        if (ch === src || !(ch.isLineSegments || ch.isMesh)) return;
        ch.updateWorldMatrix(true, false);
        const l = ch.isMesh ? new THREE.Mesh(ch.geometry, this.#material(ch.userData.base ?? ch.material)) : new THREE.LineSegments(ch.geometry, ch.material);
        l.matrixAutoUpdate = false; l.matrix.copy(ch.matrixWorld);
        content.add(l);
      });
      geo.computeBoundingBox();
      box.union(geo.boundingBox.clone().applyMatrix4(src.matrixWorld));
    }
    // Centre it on the turntable's axis and frame its bounding sphere.
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    content.position.copy(sphere.center).negate();
    content.matrixAutoUpdate = true;
    this.spin.add(content);
    this.spin.rotation.set(0, 0, 0);
    const r = Math.max(sphere.radius, 0.004);
    const dist = r / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.12;
    this.camera.position.set(0, -dist * Math.cos(0.42), dist * Math.sin(0.42));
    this.camera.near = dist / 100; this.camera.far = dist * 10;
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(0, 0, 0);

    this.el.querySelector('.ip-name').textContent = name;
    this.el.querySelector('.ip-purpose').textContent = purpose;
    const panel = document.getElementById('panel');
    const pr = panel.getBoundingClientRect(), ar = anchor.getBoundingClientRect();
    const h = this.el.offsetHeight || SIZE + 40;
    const top = THREE.MathUtils.clamp(ar.top + ar.height / 2 - h / 2, 8, innerHeight - h - 8);
    this.el.style.right = `${innerWidth - pr.left + 12}px`;
    this.el.style.top = `${top}px`;
    this.el.classList.add('on');
    if (!this.raf) { this.last = performance.now(); this.raf = requestAnimationFrame((t) => this.#tick(t)); }
  }

  // See-through materials get more body on their own: the smoked acrylic
  // at half opacity is a shadow against the popup's dark background.
  #material(mat) {
    if (!mat.transparent || mat.opacity >= 0.7 || mat.isMeshBasicMaterial) return mat;
    let m = (this.mats ??= new Map()).get(mat);
    if (!m) { m = mat.clone(); m.opacity = 0.7; m.depthWrite = true; this.mats.set(mat, m); }
    return m;
  }

  hide() {
    this.el.classList.remove('on');
    cancelAnimationFrame(this.raf); this.raf = 0;
    this.clear();
  }

  clear() {
    this.spin.clear();
    for (const g of this.owned) g.dispose();
    this.owned = [];
  }

  #tick(now) {
    const dt = Math.min((now - this.last) / 1000, 0.1);
    this.last = now;
    this.spin.rotation.z += dt * 0.9;           // about one turn in 7 s
    this.renderer.render(this.scene, this.camera);
    this.raf = requestAnimationFrame((t) => this.#tick(t));
  }
}
