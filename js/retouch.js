"use strict";
/* ============================================================
   EMBER retouch — cutout, masks, heal brush and lamps
   ============================================================ */

/* ============ the worker that does the heavy maths ============ */
const Vis = {
  n: 0, wait: new Map(), w: null, local: null,
  async call(msg, transfer) {
    if (!this.w && !this.local) {
      try {
        const w = new Worker("js/vision.js?v=3");
        await new Promise((res, rej) => { w.onerror = rej; w.onmessage = e => { if (e.data.id === 0) res(); }; w.postMessage({ op: "hello", id: 0 }); });
        w.onmessage = e => { const p = this.wait.get(e.data.id); if (!p) return; this.wait.delete(e.data.id); if (e.data.err) p[1](new Error(e.data.err)); else p[0](e.data.r); };
        w.onerror = () => { for (const p of this.wait.values()) p[1](new Error("worker stopped")); this.wait.clear(); this.w = null; };
        this.w = w;
      } catch (e) { // opened straight from the disk: browsers forbid workers there
        await new Promise((res, rej) => { const s = document.createElement("script"); s.src = "js/vision.js?v=3"; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
        this.local = self.Vision;
      }
    }
    if (this.local) {
      await new Promise(r => setTimeout(r, 30)); const V = this.local, q = msg;
      if (q.op === "cut") return V.cutout(q.full, q.W, q.H, q.med, q.mw, q.mh, q.small, q.sw, q.sh, q.seeds, q.opt);
      if (q.op === "heal") return { ok: V.heal(q.d, q.w, q.h, q.hole), d: q.d };
      return { h: V.height(q.d, q.w, q.h, q.mask || V.segment(q.d, q.w, q.h, null, true)) };
    }
    const id = ++this.n;
    return new Promise((a, b) => { this.wait.set(id, [a, b]); this.w.postMessage({ ...msg, id }, transfer || []); });
  }
};

const Busy = { n: 0, set(on, text) { this.n += on ? 1 : -1; const b = document.getElementById("busy"); if (!b) return; if (on) document.getElementById("busy-text").textContent = text; b.hidden = this.n <= 0; } };

function shrink(canvas, max) {
  const k = Math.min(1, max / Math.max(canvas.width, canvas.height)), c = makeCanvas(canvas.width * k, canvas.height * k), x = c.getContext("2d", { willReadFrequently: true });
  x.imageSmoothingQuality = "high"; x.drawImage(canvas, 0, 0, c.width, c.height); return { c, w: c.width, h: c.height, d: x.getImageData(0, 0, c.width, c.height).data };
}
const pixels = c => c.getContext("2d").getImageData(0, 0, c.width, c.height).data;

/* ============ masks: a canvas whose alpha says what is visible ============ */

function maskState(l) { return { mask: l.mask, fringe: l.fringe, on: l.maskOn }; }
function setMaskState(l, s) { l.mask = s.mask; l.fringe = s.fringe; l.maskOn = s.on; l._mrev++; if (!l.mask) l.maskEdit = false; bumpLayer(l); }
function swapMask(l, next, label) {
  const before = maskState(l); setMaskState(l, next); const after = maskState(l);
  commit(label, () => setMaskState(l, before), () => setMaskState(l, after)); refreshAll();
}
function newMask(l, visible) { const c = makeCanvas(l.canvas.width, l.canvas.height); if (visible) { const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); } return c; }
function paintable(l) { if (!l) { toast("Open an image first"); return false; } if (l.type === "text") { toast("This works on image layers, not on text"); return false; } return true; }

function addMask() {
  const l = activeLayer(); if (!l) return;
  if (l.mask) { l.maskEdit = !l.maskEdit; if (l.maskEdit) setTool("brush"); refreshAll(); return; }
  swapMask(l, { mask: newMask(l, true), fringe: null, on: true }, "Add mask"); l.maskEdit = true; setTool("eraser"); refreshAll();
  toast("Mask added. The eraser hides, the brush brings back.");
}
function invertMask() {
  const l = activeLayer(); if (!l || !l.mask) return;
  const c = newMask(l, true), x = c.getContext("2d"); x.globalCompositeOperation = "destination-out"; x.drawImage(l.mask, 0, 0);
  swapMask(l, { mask: c, fringe: null, on: true }, "Invert mask");
}
function removeMask() { const l = activeLayer(); if (l && l.mask) swapMask(l, { mask: null, fringe: null, on: true }, "Remove mask"); }
function toggleMask() { const l = activeLayer(); if (l && l.mask) swapMask(l, { mask: l.mask, fringe: l.fringe, on: !l.maskOn }, l.maskOn ? "Mask off" : "Mask on"); }

/* ============ cutout ============ */

const Cut = { mode: "keep", size: 36, soft: 100, holes: true, busy: false, again: false };

function cutInk(l) { if (!l._ink || l._ink.width !== l.canvas.width || l._ink.height !== l.canvas.height) { l._ink = makeCanvas(l.canvas.width, l.canvas.height); l._inkUsed = false; } return l._ink; }

async function runCutout() {
  const l = activeLayer(); if (!paintable(l)) return;
  if (Cut.busy) { Cut.again = true; return; }
  Cut.busy = true; Busy.set(true, "Finding the subject");
  try {
    const s = shrink(l.canvas, 320), m = shrink(l.canvas, 1000), full = pixels(l.canvas); let seeds = null;
    if (l._inkUsed) { const k = shrink(l._ink, 320).d; seeds = new Uint8Array(s.w * s.h); for (let i = 0; i < seeds.length; i++) if (k[i * 4 + 3] > 90) seeds[i] = k[i * 4 + 1] > k[i * 4] ? 1 : 2; }
    const W = l.canvas.width, H = l.canvas.height, rev = l._rev;
    const r = await Vis.call({ op: "cut", full, W, H, med: m.d, mw: m.w, mh: m.h, small: s.d, sw: s.w, sh: s.h, seeds, opt: { soft: Cut.soft / 100, fill: Cut.holes, prev: seeds && l._seg && l._segRev === l._rev && l.mask ? l._seg : null } }, [full.buffer]);
    if (!App.project || !App.project.layers.includes(l) || l._rev !== rev || l.canvas.width !== W) return;
    if (r.area < .002 || r.area > .995) { toast("No clear subject found. Paint over it with Keep."); return; }
    const seg = r.seg; const mask = makeCanvas(W, H), mi = new ImageData(W, H), fr = makeCanvas(W, H); for (let i = 0; i < r.alpha.length; i++) { mi.data[i * 4] = mi.data[i * 4 + 1] = mi.data[i * 4 + 2] = 255; mi.data[i * 4 + 3] = r.alpha[i]; }
    mask.getContext("2d").putImageData(mi, 0, 0); fr.getContext("2d").putImageData(new ImageData(r.fringe, W, H), 0, 0);
    swapMask(l, { mask, fringe: fr, on: true }, "Cut out"); l._seg = seg; l._segRev = l._rev;
  } catch (e) { console.error(e); toast("The cutout did not work on this picture"); }
  finally { Cut.busy = false; Busy.set(false); if (Cut.again) { Cut.again = false; runCutout(); } }
}

/* paint in the picture's own pixels, shown as coloured ink until it is used */
function inkDown(l, canvas, size, color, sx, sy, done) {
  const inv = layerMatrix(l).inverse(), x = canvas.getContext("2d"); x.save(); x.setTransform(inv.a, inv.b, inv.c, inv.d, inv.e, inv.f);
  x.lineCap = x.lineJoin = "round"; x.lineWidth = size; x.strokeStyle = x.fillStyle = color; x.globalCompositeOperation = "source-over";
  let p = screenToProject(sx, sy); x.beginPath(); x.arc(p.x, p.y, size / 2, 0, 7); x.fill(); Tools.ink = { l, canvas }; requestRender(false);
  Tools.gesture = { move(e, a, b) { const q = screenToProject(a, b); x.beginPath(); x.moveTo(p.x, p.y); x.lineTo(q.x, q.y); x.stroke(); p = q; requestRender(false); }, up() { x.restore(); done(); } };
}
function cutDown(e, sx, sy) {
  const l = activeLayer(); if (!paintable(l)) return; const keep = e.altKey ? Cut.mode !== "keep" : Cut.mode === "keep";
  inkDown(l, cutInk(l), Cut.size, keep ? "#28d26e" : "#ff3b30", sx, sy, () => { l._inkUsed = true; requestRender(false); runCutout(); });
}
function clearInk() { const l = activeLayer(); if (l && l._ink) { l._ink = null; l._inkUsed = false; l._seg = null; requestRender(false); } }

/* ============ heal brush ============ */

const Heal = { size: 40, busy: false };
function healDown(e, sx, sy) {
  const l = activeLayer(); if (!paintable(l)) return; if (Heal.busy) { toast("Still healing the last spot"); return; }
  const c = makeCanvas(l.canvas.width, l.canvas.height); inkDown(l, c, Heal.size, "#ff5c1a", sx, sy, () => healStroke(l, c));
}
async function healStroke(l, ink) {
  Heal.busy = true; Busy.set(true, "Healing"); const W = l.canvas.width, H = l.canvas.height;
  try {
    const a = pixels(ink); let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (a[(y * W + x) * 4 + 3] > 20) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) return;
    const pad = Math.round(Math.max(28, Math.max(x1 - x0, y1 - y0) * 1.1)); x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(W, x1 + pad + 1); y1 = Math.min(H, y1 + pad + 1);
    const cw = x1 - x0, ch = y1 - y0, k = Math.min(1, 620 / Math.max(cw, ch)), crop = makeCanvas(cw * k, ch * k), cx = crop.getContext("2d"); cx.imageSmoothingQuality = "high"; cx.drawImage(l.canvas, x0, y0, cw, ch, 0, 0, crop.width, crop.height);
    const hc = makeCanvas(crop.width, crop.height), hx = hc.getContext("2d"); hx.drawImage(ink, x0, y0, cw, ch, 0, 0, hc.width, hc.height);
    const d = cx.getImageData(0, 0, crop.width, crop.height), hp = pixels(hc), hole = new Uint8Array(crop.width * crop.height); for (let i = 0; i < hole.length; i++) hole[i] = hp[i * 4 + 3] > 20 ? 1 : 0;
    const r = await Vis.call({ op: "heal", d: d.data, w: crop.width, h: crop.height, hole }); if (!r.ok) { toast("Too big: leave some picture around the spot to copy from"); return; }
    if (!App.project || !App.project.layers.includes(l) || l.canvas.width !== W) return;
    cx.putImageData(new ImageData(r.d, crop.width, crop.height), 0, 0);
    // lay it in with a slightly soft edge
    const fill = makeCanvas(cw, ch), fx = fill.getContext("2d"); fx.imageSmoothingQuality = "high"; fx.drawImage(crop, 0, 0, cw, ch); fx.globalCompositeOperation = "destination-in"; fx.filter = "blur(" + Math.max(.6, 1 / k * .7) + "px)"; fx.drawImage(ink, -x0, -y0); fx.drawImage(ink, -x0, -y0);
    const rect = { x: x0, y: y0, w: cw, h: ch }, before = capturePatch(l.canvas, rect); l.canvas.getContext("2d").drawImage(fill, x0, y0); const after = capturePatch(l.canvas, rect); bumpLayer(l);
    commit("Heal", () => { applyPatch(l.canvas, before); bumpLayer(l); }, () => { applyPatch(l.canvas, after); bumpLayer(l); }); if (typeof refreshLayersPanel === "function") refreshLayersPanel();
  } catch (e) { console.error(e); toast("Healing did not work here"); }
  finally { Heal.busy = false; Tools.ink = null; Busy.set(false); requestRender(); }
}

/* ============ lamps ============ */

const LAMP_SETS = {
  candle: { room: 16, relief: 100, shadow: 80, lamps: [{ x: .3, y: .62, z: 32, c: "#ff9a3c", p: 100 }] },
  window: { room: 34, relief: 90, shadow: 70, lamps: [{ x: .02, y: .25, z: 60, c: "#e8f1ff", p: 130 }] },
  sunset: { room: 26, relief: 90, shadow: 60, lamps: [{ x: .95, y: .4, z: 38, c: "#ff6a2a", p: 130 }, { x: .05, y: .2, z: 70, c: "#5a6cff", p: 60 }] },
  stage: { room: 8, relief: 110, shadow: 70, lamps: [{ x: .12, y: .35, z: 34, c: "#ff2f6e", p: 120 }, { x: .88, y: .35, z: 34, c: "#22c7ff", p: 120 }] },
  moon: { room: 12, relief: 100, shadow: 70, lamps: [{ x: .6, y: .02, z: 60, c: "#9fc0ff", p: 115 }] }
};
const Lamps = { sel: 0, old: null };
const lightOf = l => l && l.filters.light;

/* depth map per picture, made once in the background */
function depthFor(l) {
  const key = l._rev + "|" + l._mrev; if (l._depth && l._depth.key === key) return l._depth;
  if (l._depthJob !== key) {
    l._depthJob = key; Busy.set(true, "Reading the shapes in the photo");
    l._depthDone = (async () => {
      try {
        const s = shrink(l.canvas, 420); let mask = null; if (l.mask && l.maskOn) { const m = shrink(l.mask, 420).d; mask = new Uint8Array(s.w * s.h); for (let i = 0; i < mask.length; i++) mask[i] = m[i * 4 + 3] > 127 ? 1 : 0; }
        const r = await Vis.call({ op: "height", d: s.d, w: s.w, h: s.h, mask }); if (l._depthJob !== key) return;
        l._depth = { key, w: s.w, h: s.h, tex(gl, G) { if (this.t && this.g === gl) return this.t; this.g = gl; this.t = G.tex(); const f = new Float32Array(this.w * this.h * 4); for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) f[((this.h - 1 - y) * this.w + x) * 4] = r.h[y * this.w + x]; gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.bindTexture(gl.TEXTURE_2D, this.t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, this.w, this.h, 0, gl.RGBA, gl.FLOAT, f); return this.t; } };
        l._fx = l._cache = null; requestRender();
      } catch (e) { console.error(e); } finally { Busy.set(false); }
    })();
  }
  return l._depth || null; // the old one keeps the light on while the new one is made
}
async function retouchReady() { if (!App.project) return; for (const l of App.project.layers) if (lightOf(l) && l.visible) { depthFor(l); await l._depthDone; } }

function setLight(next, label) {
  const l = activeLayer(); if (!paintable(l)) return; if (!Gpu.init()) { toast("Lamps need WebGL2, which this browser does not have"); return; }
  const old = JSON.parse(JSON.stringify(l.filters)); l.filters.light = next ? JSON.parse(JSON.stringify(next)) : null; commitFilterChange(l, old, label); Lamps.sel = 0; refreshPropsPanel(); requestRender();
}
function lampScreen(l, p) { const q = transformPoint(layerMatrix(l), p.x * l.canvas.width, p.y * l.canvas.height); return projectToScreen(q.x, q.y); }
function lampDown(e, sx, sy) {
  const l = activeLayer(); if (!paintable(l)) return; if (!Gpu.init()) { toast("Lamps need WebGL2, which this browser does not have"); return; }
  const old = JSON.parse(JSON.stringify(l.filters)), inv = layerMatrix(l).inverse(), at = (a, b) => { const q = screenToProject(a, b), r = transformPoint(inv, q.x, q.y); return { x: clamp(r.x / l.canvas.width, -.25, 1.25), y: clamp(r.y / l.canvas.height, -.25, 1.25) }; };
  let L = l.filters.light, label = "Move lamp"; if (!L) { L = l.filters.light = { room: 24, relief: 100, shadow: 70, lamps: [] }; }
  let i = L.lamps.findIndex(p => { const s = lampScreen(l, p); return Math.hypot(s.x - sx, s.y - sy) < 26; });
  if (i < 0) { if (L.lamps.length >= 4) i = Lamps.sel; else { const c = L.lamps.length ? ["#5aa8ff", "#ff5c8a", "#ffe3a8"][L.lamps.length - 1] : "#ffb46b"; L.lamps.push({ ...at(sx, sy), z: 36, c, p: 100 }); i = L.lamps.length - 1; label = "Add lamp"; } Object.assign(L.lamps[i], at(sx, sy)); }
  Lamps.sel = i; App.draft = true; refreshPropsPanel(); requestRender();
  Tools.gesture = { move(e2, a, b) { Object.assign(L.lamps[i], at(a, b)); requestRender(); }, up() { App.draft = false; commitFilterChange(l, old, label); requestRender(); } };
}
function drawLamps(ctx) {
  const l = activeLayer(), L = lightOf(l); if (!L) return;
  L.lamps.forEach((p, i) => {
    const s = lampScreen(l, p), r = 9 + p.z * .13; ctx.save(); ctx.translate(s.x, s.y); // the higher the lamp hangs, the wider its ring
    ctx.lineWidth = 3.5; ctx.strokeStyle = "rgba(0,0,0,.65)"; ctx.beginPath(); ctx.arc(0, 0, r, 0, 7); ctx.stroke(); ctx.lineWidth = i === Lamps.sel ? 2.2 : 1.2; ctx.strokeStyle = "#fff"; ctx.stroke();
    ctx.fillStyle = p.c; ctx.beginPath(); ctx.arc(0, 0, 6.5, 0, 7); ctx.fill(); ctx.lineWidth = 1.5; ctx.strokeStyle = "#fff"; ctx.stroke();
    ctx.restore();
  });
}
function removeLamp() { const l = activeLayer(), L = lightOf(l); if (!L || !L.lamps.length) return; const n = JSON.parse(JSON.stringify(L)); n.lamps.splice(Lamps.sel, 1); setLight(n.lamps.length ? n : null, "Remove lamp"); }

/* ============ panel wiring ============ */

function refreshRetouch() {
  const $ = id => document.getElementById(id), l = activeLayer();
  document.querySelectorAll("#cut-mode [data-cut]").forEach(b => b.classList.toggle("active", b.dataset.cut === Cut.mode));
  $("cut-size").value = $("cut-size-val").textContent = Cut.size; $("cut-soft").value = $("cut-soft-val").textContent = Cut.soft; $("cut-holes").checked = Cut.holes; $("heal-size").value = $("heal-size-val").textContent = Heal.size;
  const has = !!(l && l.mask); for (const id of ["mask-invert", "mask-remove", "mask-toggle"]) $(id).disabled = !has; $("mask-add").disabled = !l; $("mask-add").textContent = !has ? "Add mask" : l.maskEdit ? "Paint the photo" : "Paint the mask"; $("mask-toggle").textContent = has && !l.maskOn ? "Mask on" : "Mask off";
  const L = lightOf(l), p = L && L.lamps[Lamps.sel = Math.min(Lamps.sel, L.lamps.length - 1)] || null; $("lamp-one").hidden = !p; $("lamp-room").hidden = !L; if (!L) return;
  for (const k of ["room", "relief", "shadow"]) $("light-" + k).value = $("light-" + k + "-val").textContent = L[k];
  if (p) { $("lamp-c").value = p.c; for (const k of ["p", "z"]) $("lamp-" + k).value = $("lamp-" + k + "-val").textContent = p[k]; $("lamp-name").textContent = "Lamp " + (Lamps.sel + 1) + " of " + L.lamps.length; }
}
function initRetouch() {
  const $ = id => document.getElementById(id), on = (id, ev, fn) => $(id).addEventListener(ev, fn);
  document.querySelectorAll("#cut-mode [data-cut]").forEach(b => b.addEventListener("click", () => { Cut.mode = b.dataset.cut; refreshRetouch(); }));
  on("btn-cutout", "click", runCutout); on("cut-clear", "click", clearInk); on("cut-size", "input", e => { Cut.size = +e.target.value; refreshRetouch(); }); on("cut-soft", "input", e => { Cut.soft = +e.target.value; refreshRetouch(); });
  const redo = () => { const l = activeLayer(); if (l && l.mask && l.fringe) runCutout(); }; on("cut-soft", "change", redo); on("cut-holes", "change", e => { Cut.holes = e.target.checked; redo(); });
  on("heal-size", "input", e => { Heal.size = +e.target.value; refreshRetouch(); });
  on("mask-add", "click", addMask); on("mask-invert", "click", invertMask); on("mask-remove", "click", removeMask); on("mask-toggle", "click", toggleMask);
  document.querySelectorAll("#lamp-sets [data-set]").forEach(b => b.addEventListener("click", () => setLight(LAMP_SETS[b.dataset.set], "Light: " + b.textContent.trim())));
  on("lamp-del", "click", removeLamp); on("light-off", "click", () => setLight(null, "Lights off"));
  const slide = (id, put) => { const el = $(id); el.addEventListener("input", () => { const l = activeLayer(), L = lightOf(l); if (!L) return; if (!Lamps.old) Lamps.old = JSON.parse(JSON.stringify(l.filters)); App.draft = true; put(L, el.type === "color" ? el.value : +el.value); refreshRetouch(); requestRender(); }); el.addEventListener("change", () => { const l = activeLayer(); App.draft = false; if (l && Lamps.old) commitFilterChange(l, Lamps.old, "Light"); Lamps.old = null; requestRender(); }); };
  for (const k of ["room", "relief", "shadow"]) slide("light-" + k, (L, v) => { L[k] = v; });
  slide("lamp-p", (L, v) => { L.lamps[Lamps.sel].p = v; }); slide("lamp-z", (L, v) => { L.lamps[Lamps.sel].z = v; }); slide("lamp-c", (L, v) => { L.lamps[Lamps.sel].c = v; });
}

/* ============ start screen: the ember mark in metal, lit by the lamp you hold ============ */
function initBench() {
  const cv = document.getElementById("bench"); if (!cv || !Gpu.init()) { if (cv) cv.hidden = true; return; }
  const W = 1120, H = 560, src = makeCanvas(W, H), x = src.getContext("2d"), w = 560, h = 280, D = new Float32Array(w * h);
  x.fillStyle = "#77736c"; x.fillRect(0, 0, W, H); // brushed slab
  for (let y = 0; y < H; y++) { const v = 100 + Math.random() * 34; x.fillStyle = `rgba(${v},${v - 3},${v - 8},.55)`; x.fillRect(0, y, W, 1); }
  x.save(); x.translate(W / 2, H / 2); x.rotate(Math.PI / 4); x.fillStyle = "#ff6a26"; x.beginPath(); x.roundRect(-118, -118, 236, 236, 34); x.fill(); x.restore();
  for (let y = 0; y < h; y++) for (let q = 0; q < w; q++) {
    const a = (q - w / 2) * .7071 + (y - h / 2) * .7071, b = -(q - w / 2) * .7071 + (y - h / 2) * .7071, e = 59 - 17, dx = Math.max(Math.abs(a) - e, 0), dy = Math.max(Math.abs(b) - e, 0), d = 17 - Math.hypot(dx, dy) - Math.min(0, Math.max(Math.abs(a) - e, Math.abs(b) - e));
    const t = Math.min(1, Math.max(0, d / 26)), rim = Math.min(q, y, w - q, h - y), edge = Math.min(1, rim / 9);
    D[y * w + q] = .1 * edge + .42 * Math.sqrt(1 - (1 - t) * (1 - t)) + Math.random() * .0012;
  }
  const depth = { w, h, tex(gl, G) { if (this.t) return this.t; this.t = G.tex(); const f = new Float32Array(w * h * 4); for (let y = 0; y < h; y++) for (let q = 0; q < w; q++) f[((h - 1 - y) * w + q) * 4] = D[y * w + q]; gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.bindTexture(gl.TEXTURE_2D, this.t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.FLOAT, f); return this.t; } };
  const f = defaultFilters(), lamp = { x: .3, y: .25, z: 34, c: "#ffd9a8", p: 170 }; f.light = { room: 5, relief: 90, shadow: 85, lamps: [lamp] };
  const c2 = cv.getContext("2d"); let mouse = 0, last = 0; const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const wrap = document.getElementById("welcome");
  wrap.addEventListener("pointermove", e => { const r = cv.getBoundingClientRect(); mouse = performance.now(); lamp.x = clamp((e.clientX - r.left) / r.width, -.1, 1.1); lamp.y = clamp((e.clientY - r.top) / r.height, -.1, 1.1); });
  const draw = t => {
    if (App.project || !cv.isConnected) return; // gone as soon as a photo is open
    requestAnimationFrame(draw); if (t - last < 15) return; last = t;
    if (!calm && t - mouse > 2500) { lamp.x += (.5 + .42 * Math.cos(t / 1700) - lamp.x) * .04; lamp.y += (.5 + .5 * Math.sin(t / 1100) - lamp.y) * .04; }
    const o = Gpu.render(src, 1, f, 1, depth); if (!o) return; c2.clearRect(0, 0, W, H); c2.drawImage(o, 0, 0);
    const X = lamp.x * W, Y = lamp.y * H; c2.lineWidth = 6; c2.strokeStyle = "rgba(0,0,0,.6)"; c2.beginPath(); c2.arc(X, Y, 26, 0, 7); c2.stroke(); c2.lineWidth = 3; c2.strokeStyle = "#fff"; c2.stroke(); c2.fillStyle = "#ffd9a8"; c2.beginPath(); c2.arc(X, Y, 11, 0, 7); c2.fill();
  };
  requestAnimationFrame(draw);
}
