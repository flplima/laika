// The anatomy inspector: the robot's parts as a browsable list, and the edges
// between them drawn in the scene.
//
// Selecting an element does three things at once — it lights that element and
// x-rays the rest of the robot, it asks the camera to frame it, and it brings
// that element's power/data/command/mechanical edges to the front with a
// travelling dot showing which way things flow. Everything is anchored to live
// link transforms, so it all keeps working while the robot is driving around.
import * as THREE from 'three';
import { GROUPS, KINDS, ANATOMY } from './anatomy.js';

const ARC_SEGMENTS = 26;
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const para = (s) => s.trim().split(/\n\s*\n/).map((p) => `<p>${esc(p.replace(/\s+/g, ' '))}</p>`).join('');

export class Inspector {
  // onFocus(box) hands the framing job back to whoever owns the camera.
  // anatomy: the body's elements and relations (anatomy.js, anatomy-legged.js).
  constructor({ model, view, scene, dom, onFocus, anatomy = ANATOMY }) {
    this.anatomy = anatomy; this.byId = anatomy.byId; this.relationsOf = anatomy.relationsOf;
    this.model = model; this.view = view; this.scene = scene; this.dom = dom;
    this.onFocus = onFocus;
    this.selected = null;
    this.hovered = null;
    this.wiring = true;
    this.clock = 0;

    this.elements = this.anatomy.elements.filter((e) => e.links.some((l) => model.links[l]));
    this.has = (id) => this.elements.some((e) => e.id === id);
    this.#checkModel();

    // link name -> element id, so a click in the scene resolves to a part.
    this.linkToElement = new Map();
    for (const el of this.elements) for (const l of el.links) this.linkToElement.set(l, el.id);

    this.overlay = new THREE.Group();
    this.overlay.name = 'anatomy';
    scene.add(this.overlay);
    this.#buildEdges();

    // One outline per link, not one around the element: a box drawn around both
    // wheels at once is mostly the empty air between them.
    this.outlines = [];
    this.outlineHost = new THREE.Group();
    scene.add(this.outlineHost);

    this.#buildList();
    this.#renderCard(null);
    this.box = new THREE.Box3();
    this.tmp = new THREE.Vector3();
  }

  // A renamed link would otherwise drop a part out of the list in silence.
  #checkModel() {
    const missingLinks = this.elements.flatMap((e) => e.links).filter((l) => !this.model.links[l]);
    const missingJoints = this.elements.flatMap((e) => e.joints ?? []).filter((j) => !this.model.joints[j]);
    const unknown = this.anatomy.relations.flatMap((r) => [r.from, r.to]).filter((id) => !this.byId[id]);
    const covered = new Set(this.anatomy.elements.flatMap((e) => e.links));
    const uncovered = Object.keys(this.model.links).filter((l) => !covered.has(l));
    this.warnings = [
      ...missingLinks.map((l) => `anatomy: no such link "${l}"`),
      ...missingJoints.map((j) => `anatomy: no such joint "${j}"`),
      ...unknown.map((id) => `anatomy: relation names unknown element "${id}"`),
      ...uncovered.map((l) => `anatomy: link "${l}" is in no element`),
    ];
    for (const w of this.warnings) console.warn(w);
  }

  // ------------------------------------------------------------------ list
  #buildList() {
    const html = GROUPS.map((g) => {
      const items = this.elements.filter((e) => e.group === g.id).map((e) => `
        <button class="el" data-el="${e.id}">
          <span class="el-name">${esc(e.name)}</span>
          <span class="el-role">${esc(e.role)}</span>
        </button>`).join('');
      return `<div class="el-group"><h3>${esc(g.label)}</h3>${items}</div>`;
    }).join('');
    this.dom.list.innerHTML = html;

    for (const btn of this.dom.list.querySelectorAll('.el')) {
      btn.addEventListener('click', () => this.select(btn.dataset.el));
      btn.addEventListener('pointerenter', () => this.hover(btn.dataset.el));
      btn.addEventListener('pointerleave', () => this.hover(null));
    }
  }

  #syncList() {
    for (const btn of this.dom.list.querySelectorAll('.el')) {
      btn.classList.toggle('on', btn.dataset.el === this.selected);
      btn.classList.toggle('near', !!this.selected && btn.dataset.el !== this.selected
        && this.relationsOf(this.selected).some((r) => r.other === btn.dataset.el));
    }
  }

  // ----------------------------------------------------------------- edges
  #buildEdges() {
    this.edges = this.anatomy.relations.filter((rel) => this.has(rel.from) && this.has(rel.to)).map((rel) => {
      const color = new THREE.Color(KINDS[rel.kind].color);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(ARC_SEGMENTS * 3), 3));
      const line = new THREE.Line(geo, new THREE.LineBasicMaterial({
        color, transparent: true, opacity: 0.28, depthTest: false,
      }));
      line.renderOrder = 2;
      line.frustumCulled = false;
      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(0.011, 12, 8),
        new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }),
      );
      dot.renderOrder = 4;
      dot.visible = false;
      this.overlay.add(line, dot);
      return { rel, line, dot, pts: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] };
    });
  }

  // Element anchor in world space: the centre of its geometry, or the link
  // origin for the frames that have none.
  anchorOf(id) {
    const el = this.byId[id];
    const box = this.view.boxOf([el.anchor ?? el.links[0]], this.box);
    return box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3());
  }

  // ------------------------------------------------------------ selection
  select(id, { fly = true } = {}) {
    if (!id || !this.byId[id]) return this.clear();
    if (id === this.selected) { if (fly) this.#fly(id); return; }
    this.selected = id;
    this.view.setFocus(this.byId[id].links);
    this.#syncList();
    this.#renderCard(this.byId[id]);
    if (fly) this.#fly(id);
  }

  clear() {
    if (!this.selected) return;
    this.selected = null;
    this.view.setFocus(null);
    for (const o of this.outlines) o.visible = false;
    this.#syncList();
    this.#renderCard(null);
  }

  hover(id) { this.hovered = id && this.byId[id] ? id : null; }

  #fly(id) {
    const el = this.byId[id];
    const box = this.view.boxOf(el.links, new THREE.Box3());
    if (!box.isEmpty()) this.onFocus?.(box, el);
  }

  selectByLink(linkName) {
    const id = this.linkToElement.get(linkName);
    if (id) this.select(id);
    return !!id;
  }

  // The build tutorial: the elements on the robot so far, and the ones the
  // current step works on. With nothing selected, only the current ones'
  // edges to what is already built are drawn, lit, and named. null: off.
  setBuild(built, current) {
    this.build = built ? { built, current } : null;
  }

  setWiring(on) {
    this.wiring = on;
    if (!on) for (const e of this.edges) { e.line.visible = false; e.dot.visible = false; }
  }

  // ------------------------------------------------------------------ card
  #renderCard(el) {
    const card = this.dom.card;
    if (!el) { card.hidden = true; card.innerHTML = ''; return; }

    const group = GROUPS.find((g) => g.id === el.group);
    const rels = this.relationsOf(el.id).filter((r) => this.has(r.other)).map((r) => {
      const k = KINDS[r.kind];
      const arrow = r.bidir ? '&harr;' : r.out ? '&rarr;' : '&larr;';
      return `<li>
        <span class="rel-kind" style="--k:${k.css}" title="${esc(k.label)}"></span>
        <span class="rel-arrow">${arrow}</span>
        <button class="rel-to" data-el="${r.other}">${esc(this.byId[r.other].name)}</button>
        <span class="rel-label">${esc(r.label)}</span>
      </li>`;
    }).join('');

    const facts = (el.facts ?? []).map(([k, v]) =>
      `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('');

    const source = [
      el.links.join(' · '),
      el.joints?.length ? `joints: ${el.joints.join(' · ')}` : null,
    ].filter(Boolean).join('  |  ');

    card.hidden = false;
    card.innerHTML = `
      <header>
        <div>
          <h3>${esc(el.name)}</h3>
          <span class="card-group">${esc(group?.label ?? el.group)}</span>
        </div>
        <button class="card-close" title="Close (Esc)">&times;</button>
      </header>
      <p class="card-role">${esc(el.role)}</p>
      <div class="card-detail">${para(el.detail)}</div>
      ${facts ? `<table class="card-facts">${facts}</table>` : ''}
      ${el.mount ? `<p class="card-mount">${esc(el.mount)}</p>` : ''}
      <h4>Interacts with</h4>
      <ul class="card-rels">${rels || '<li class="rel-none">nothing — it is a pure reference frame</li>'}</ul>
      <footer>
        <code>${esc(source)}</code>
        ${el.doc ? `<a href="${el.doc}" target="_blank" rel="noopener">docs &rarr;</a>` : ''}
      </footer>`;

    card.querySelector('.card-close').onclick = () => this.clear();
    for (const b of card.querySelectorAll('.rel-to')) {
      b.onclick = () => this.select(b.dataset.el);
      b.onpointerenter = () => this.hover(b.dataset.el);
      b.onpointerleave = () => this.hover(null);
    }
  }

  // ----------------------------------------------------------------- frame
  update(camera, dt) {
    this.camPos = camera.position;
    this.clock += dt;
    const sel = this.selected;

    if (sel) {
      const links = this.byId[sel].links;
      while (this.outlines.length < links.length) {
        const o = new THREE.Box3Helper(new THREE.Box3(), new THREE.Color(0xd2603a));
        o.material.depthTest = false;
        o.material.transparent = true;
        o.renderOrder = 3;
        this.outlines.push(o);
        this.outlineHost.add(o);
      }
      const opacity = 0.55 + 0.25 * Math.sin(this.clock * 3.2);
      this.outlines.forEach((o, i) => {
        if (i >= links.length) { o.visible = false; return; }
        this.view.boxOf([links[i]], o.box);
        // Zero-size boxes (pure frames) would draw nothing at all.
        if (o.box.isEmpty()) { o.visible = false; return; }
        // Pad by a fraction of the part, or a 3 mm chip gets a 25 mm halo.
        const size = o.box.getSize(this.tmp).length();
        o.box.expandByScalar(THREE.MathUtils.clamp(size * 0.06, 0.004, 0.02));
        o.visible = true;
        o.material.opacity = opacity;
      });
    }

    if (!this.wiring) { this.#tags(camera); return; }

    const anchors = new Map();
    const anchor = (id) => {
      let a = anchors.get(id);
      if (!a) anchors.set(id, a = this.anchorOf(id));
      return a;
    };
    const centre = anchor('chassis');

    const build = !sel && this.build;
    for (const e of this.edges) {
      const { rel, line, dot } = e;
      let active = sel === rel.from || sel === rel.to;
      const near = this.hovered === rel.from || this.hovered === rel.to;
      if (build) active = build.built.has(rel.from) && build.built.has(rel.to) && (build.current.has(rel.from) || build.current.has(rel.to));
      line.visible = build ? active : !sel || active || near ? true : false;
      if (!line.visible) { dot.visible = false; continue; }

      const a = anchor(rel.from), b = anchor(rel.to);
      // Bow the arc away from the body, or a cable between two parts inside the
      // chassis is a line you cannot see.
      const mid = e.pts[1].copy(a).add(b).multiplyScalar(0.5);
      const out = this.tmp.copy(mid).sub(centre);
      if (out.lengthSq() < 1e-6) out.set(0.6, -0.8, 0);
      out.normalize().multiplyScalar(0.12 * a.distanceTo(b) + 0.035);
      const ctrl = mid.add(out);

      const pos = line.geometry.attributes.position;
      for (let i = 0; i < ARC_SEGMENTS; i++) {
        const t = i / (ARC_SEGMENTS - 1);
        const p = e.pts[2].set(0, 0, 0)
          .addScaledVector(a, (1 - t) * (1 - t))
          .addScaledVector(ctrl, 2 * (1 - t) * t)
          .addScaledVector(b, t * t);
        pos.setXYZ(i, p.x, p.y, p.z);
      }
      pos.needsUpdate = true;
      line.geometry.computeBoundingSphere();
      line.material.opacity = active ? 0.95 : near ? 0.7 : sel ? 0.3 : 0.26;

      // A travelling dot is the cheapest way to show which way it flows.
      dot.visible = active || near;
      if (dot.visible) {
        const raw = (this.clock * 0.55) % 1;
        const t = rel.bidir ? (raw < 0.5 ? raw * 2 : 2 - raw * 2) : raw;
        dot.position.set(0, 0, 0)
          .addScaledVector(a, (1 - t) * (1 - t))
          .addScaledVector(ctrl, 2 * (1 - t) * t)
          .addScaledVector(b, t * t);
        // Roughly constant on screen: a 11 mm bead is a boulder next to the IMU.
        const want = THREE.MathUtils.clamp(dot.position.distanceTo(this.camPos) * 0.007, 0.0035, 0.016);
        dot.scale.setScalar(want / 0.011);
      }
    }

    this.#tags(camera, anchors);
  }

  // Screen-space name tags: the selected element and whatever it talks to.
  #tags(camera, anchors = new Map()) {
    const host = this.dom.tags;
    const sel = this.selected;
    const build = !sel && this.build;
    const wanted = sel ? [sel, ...this.relationsOf(sel).filter((r) => this.has(r.other)).map((r) => r.other)]
      : build ? [...new Set([...build.current].filter((id) => this.has(id)).flatMap((id) => [id,
        ...this.relationsOf(id).filter((r) => this.has(r.other) && build.built.has(r.other)).map((r) => r.other)]))]
      : [];
    if (!wanted.length) { if (host.childElementCount) host.replaceChildren(); return; }
    const lead = sel ? new Set([sel]) : build.current;
    if (host.childElementCount !== wanted.length) {
      host.replaceChildren(...wanted.map(() => {
        const d = document.createElement('div');
        d.className = 'tag';
        return d;
      }));
    }
    const w = innerWidth, h = innerHeight;
    const placed = [];
    wanted.forEach((id, i) => {
      const node = host.children[i];
      const p = this.tmp.copy(anchors.get(id) ?? this.anchorOf(id)).project(camera);
      if (p.z > 1 || p.x < -1.2 || p.x > 1.2 || p.y < -1.2 || p.y > 1.2) { node.style.display = 'none'; return; }
      node.style.display = '';
      node.textContent = this.byId[id].name;
      node.classList.toggle('on', lead.has(id));

      // Parts of one assembly project on top of each other; stack colliding tags
      // downward rather than letting them pile up illegibly.
      const x = (p.x * 0.5 + 0.5) * w;
      let y = (-p.y * 0.5 + 0.5) * h;
      for (let guard = 0; guard < 8; guard++) {
        const clash = placed.find((q) => Math.abs(q.x - x) < 96 && Math.abs(q.y - y) < 19);
        if (!clash) break;
        y = clash.y + 19;
      }
      placed.push({ x, y });
      // Sit above the anchor: centred on it, the tag hides the very part it names.
      node.style.transform = `translate(-50%,-165%) translate(${x}px,${y}px)`;
    });
  }
}
