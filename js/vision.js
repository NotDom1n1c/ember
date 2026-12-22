"use strict";
/* ============================================================
   EMBER vision — cutout, healing and depth, all plain maths.
   Runs in a worker (and in node for the tests). No model, no
   download, nothing is sent anywhere.
   ============================================================ */
(function (root) {

/* ---------- small helpers ---------- */

function toLab(d, n) {
  const out = new Float32Array(n * 3), lin = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; lin[i] = c <= .04045 ? c / 12.92 : Math.pow((c + .055) / 1.055, 2.4); }
  for (let i = 0, j = 0, k = 0; i < n; i++, j += 4, k += 3) {
    const r = lin[d[j]], g = lin[d[j + 1]], b = lin[d[j + 2]];
    // OKLab, scaled so that distances feel like 0..100
    const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b), m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b), s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
    out[k] = 100 * (.2104542553 * l + .793617785 * m - .0040720468 * s);
    out[k + 1] = 180 * (1.9779984951 * l - 2.428592205 * m + .4505937099 * s);
    out[k + 2] = 180 * (.0259040371 * l + .7827717662 * m - .808675766 * s);
  }
  return out;
}

function box(src, w, h, r) { // mean filter, edges use the pixels that exist
  const t = new Float32Array(w * h), o = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0, c = 0; const q = y * w;
    for (let x = 0; x < Math.min(r, w); x++) { s += src[q + x]; c++; }
    for (let x = 0; x < w; x++) { if (x + r < w) { s += src[q + x + r]; c++; } if (x - r - 1 >= 0) { s -= src[q + x - r - 1]; c--; } t[q + x] = s / c; }
  }
  const S = new Float64Array(w); let c = 0;
  for (let y = 0; y < Math.min(r, h); y++) { for (let x = 0; x < w; x++) S[x] += t[y * w + x]; c++; }
  for (let y = 0; y < h; y++) {
    if (y + r < h) { for (let x = 0, q = (y + r) * w; x < w; x++) S[x] += t[q + x]; c++; }
    if (y - r - 1 >= 0) { for (let x = 0, q = (y - r - 1) * w; x < w; x++) S[x] -= t[q + x]; c--; }
    for (let x = 0, q = y * w; x < w; x++) o[q + x] = S[x] / c;
  }
  return o;
}

/* ---------- max-flow (Boykov-Kolmogorov) on an 8-connected grid ---------- */

const DX = [1, -1, 0, 0, 1, -1, 1, -1], DY = [0, 0, 1, -1, 1, -1, -1, 1]; // e ^ 1 = opposite direction

function maxflow(w, h, tcap, cap) {
  const n = w * h, off = DX.map((x, i) => x + DY[i] * w);
  const tree = new Uint8Array(n), par = new Int8Array(n).fill(-2), ts = new Int32Array(n), dist = new Int32Array(n);
  const inQ = new Uint8Array(n), Q = new Int32Array(n + 1); let qh = 0, qt = 0, time = 0;
  const push = i => { if (!inQ[i]) { inQ[i] = 1; Q[qt] = i; qt = (qt + 1) % (n + 1); } };
  const ok = (i, e) => { const x = i % w + DX[e], y = (i / w | 0) + DY[e]; return x >= 0 && x < w && y >= 0 && y < h; };
  const orphans = [];
  for (let i = 0; i < n; i++) if (tcap[i]) { tree[i] = tcap[i] > 0 ? 1 : 2; par[i] = -1; dist[i] = 1; push(i); }
  let cur = -1;
  for (;;) {
    let i = cur;
    if (i < 0 || !tree[i]) { i = -1; while (qh !== qt) { const k = Q[qh]; qh = (qh + 1) % (n + 1); inQ[k] = 0; if (tree[k]) { i = k; break; } } if (i < 0) break; }
    cur = -1;
    // grow
    let a = -1, b = -1, be = 0; const T = tree[i];
    for (let e = 0; e < 8; e++) {
      if (!ok(i, e)) continue; const j = i + off[e];
      if (!(T === 1 ? cap[i * 8 + e] : cap[j * 8 + (e ^ 1)])) continue;
      if (!tree[j]) { tree[j] = T; par[j] = e ^ 1; ts[j] = ts[i]; dist[j] = dist[i] + 1; push(j); }
      else if (tree[j] !== T) { if (T === 1) { a = i; b = j; be = e; } else { a = j; b = i; be = e ^ 1; } break; }
      else if (ts[j] <= ts[i] && dist[j] > dist[i] && par[j] >= 0) { par[j] = e ^ 1; ts[j] = ts[i]; dist[j] = dist[i] + 1; }
    }
    if (a < 0) continue;
    cur = i; time++;
    // augment
    let f = cap[a * 8 + be], k = a;
    while (par[k] >= 0) { const p = k + off[par[k]]; f = Math.min(f, cap[p * 8 + (par[k] ^ 1)]); k = p; } f = Math.min(f, tcap[k]); k = b;
    while (par[k] >= 0) { f = Math.min(f, cap[k * 8 + par[k]]); k += off[par[k]]; } f = Math.min(f, -tcap[k]);
    cap[a * 8 + be] -= f; cap[b * 8 + (be ^ 1)] += f; k = a;
    while (par[k] >= 0) { const e = par[k], p = k + off[e]; cap[k * 8 + e] += f; if ((cap[p * 8 + (e ^ 1)] -= f) < 1e-6) { cap[p * 8 + (e ^ 1)] = 0; par[k] = -2; orphans.push(k); } k = p; }
    if ((tcap[k] -= f) < 1e-6) { tcap[k] = 0; par[k] = -2; orphans.push(k); } k = b;
    while (par[k] >= 0) { const e = par[k], p = k + off[e]; cap[p * 8 + (e ^ 1)] += f; if ((cap[k * 8 + e] -= f) < 1e-6) { cap[k * 8 + e] = 0; par[k] = -2; orphans.push(k); } k = p; }
    if ((tcap[k] += f) > -1e-6) { tcap[k] = 0; par[k] = -2; orphans.push(k); }
    // adopt
    while (orphans.length) {
      const o = orphans.pop(), Tt = tree[o]; let best = 1e9, bp = -2;
      for (let e = 0; e < 8; e++) {
        if (!ok(o, e)) continue; const j = o + off[e];
        if (tree[j] !== Tt || !(Tt === 1 ? cap[j * 8 + (e ^ 1)] : cap[o * 8 + e])) continue;
        let d = 0, q = j;
        for (;;) { if (ts[q] === time) { d += dist[q]; break; } const p = par[q]; d++; if (p === -1) { ts[q] = time; dist[q] = 1; break; } if (p === -2) { d = 1e9; break; } q += off[p]; }
        if (d < 1e9) { if (d < best) { best = d; bp = e; } let m = d; for (q = j; ts[q] !== time; q += off[par[q]]) { ts[q] = time; dist[q] = m--; } }
      }
      if (bp >= 0) { par[o] = bp; ts[o] = time; dist[o] = best + 1; continue; }
      for (let e = 0; e < 8; e++) {
        if (!ok(o, e)) continue; const j = o + off[e]; if (tree[j] !== Tt) continue;
        if (Tt === 1 ? cap[j * 8 + (e ^ 1)] : cap[o * 8 + e]) push(j);
        if (par[j] >= 0 && j + off[par[j]] === o) { par[j] = -2; orphans.push(j); }
      }
      tree[o] = 0; par[o] = -2; if (o === cur) cur = -1;
    }
  }
  return tree; // 1 = subject side
}

/* ---------- colour models: k gaussians per side ---------- */

function gmm(lab, idx, K, weight) {
  const n = idx.length, cen = new Float64Array(K * 3), own = new Uint8Array(n); if (!n) return null;
  // spread the start points (k-means++ without the dice)
  let far = idx[n >> 1]; const d2 = new Float32Array(n).fill(1e9);
  for (let k = 0; k < K; k++) {
    for (let c = 0; c < 3; c++) cen[k * 3 + c] = lab[far * 3 + c]; let bm = -1;
    for (let t = 0; t < n; t++) { const i = idx[t] * 3, v = (lab[i] - cen[k * 3]) ** 2 + (lab[i + 1] - cen[k * 3 + 1]) ** 2 + (lab[i + 2] - cen[k * 3 + 2]) ** 2; if (v < d2[t]) d2[t] = v; const q = Math.min(d2[t], 900) * ((t * 7919 % 101) / 101); if (q > bm) { bm = q; far = idx[t]; } }
  }
  for (let it = 0; it < 7; it++) {
    const s = new Float64Array(K * 4);
    for (let t = 0; t < n; t++) {
      const i = idx[t] * 3; let b = 1e18, bk = 0;
      for (let k = 0; k < K; k++) { const v = (lab[i] - cen[k * 3]) ** 2 + (lab[i + 1] - cen[k * 3 + 1]) ** 2 + (lab[i + 2] - cen[k * 3 + 2]) ** 2; if (v < b) { b = v; bk = k; } }
      own[t] = bk; const wt = weight ? weight[idx[t]] : 1; s[bk * 4] += lab[i] * wt; s[bk * 4 + 1] += lab[i + 1] * wt; s[bk * 4 + 2] += lab[i + 2] * wt; s[bk * 4 + 3] += wt;
    }
    for (let k = 0; k < K; k++) if (s[k * 4 + 3]) for (let c = 0; c < 3; c++) cen[k * 3 + c] = s[k * 4 + c] / s[k * 4 + 3];
  }
  const out = [];
  for (let k = 0; k < K; k++) {
    let W = 0; const C = [0, 0, 0, 0, 0, 0], m = [cen[k * 3], cen[k * 3 + 1], cen[k * 3 + 2]];
    for (let t = 0; t < n; t++) if (own[t] === k) { const i = idx[t] * 3, a = lab[i] - m[0], b = lab[i + 1] - m[1], c = lab[i + 2] - m[2], wt = weight ? weight[idx[t]] : 1; W += wt; C[0] += a * a * wt; C[1] += a * b * wt; C[2] += a * c * wt; C[3] += b * b * wt; C[4] += b * c * wt; C[5] += c * c * wt; }
    if (W < 4) continue; for (let c = 0; c < 6; c++) C[c] /= W; C[0] += 4; C[3] += 2.5; C[5] += 2.5;
    const [a, b, c, d, e, f] = C, det = a * (d * f - e * e) - b * (b * f - c * e) + c * (b * e - c * d);
    out.push({ m, iv: [(d * f - e * e) / det, (c * e - b * f) / det, (b * e - c * d) / det, (a * f - c * c) / det, (b * c - a * e) / det, (a * d - b * b) / det], g: Math.log(W / n) - .5 * Math.log(det) });
  }
  return out;
}
function score(G, l, a, b) { // -log likelihood
  let s = 0;
  for (const g of G) { const x = l - g.m[0], y = a - g.m[1], z = b - g.m[2], v = g.iv; s += Math.exp(g.g - .5 * (x * x * v[0] + y * y * v[3] + z * z * v[5] + 2 * (x * y * v[1] + x * z * v[2] + y * z * v[4]))); }
  return -Math.log(s + 1e-12);
}

/* how hard is it to walk from the picture's edge to this pixel without crossing an outline? */
function walkCost(lab, w, h, isSeed, grad) {
  const n = w * h, D = new Float32Array(n).fill(1e9), B = Array.from({ length: 2048 }, () => []), Q = 4;
  for (let i = 0; i < n; i++) if (isSeed(i)) { D[i] = 0; B[0].push(i); }
  let left = 1;
  for (let b = 0; b < 2048 * 6 && left; b++) {
    const q = B[b % 2048]; if (!q.length) { if (b % 2048 === 2047) left = B.some(z => z.length); continue; }
    for (let t = 0; t < q.length; t++) {
      const i = q[t]; if ((D[i] * Q | 0) !== b) continue; const x = i % w, y = i / w | 0;
      for (let e = 0; e < 8; e++) {
        const X = x + DX[e], Y = y + DY[e]; if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const j = Y * w + X;
        const c = Math.max(0, Math.hypot(lab[i * 3] - lab[j * 3], lab[i * 3 + 1] - lab[j * 3 + 1], lab[i * 3 + 2] - lab[j * 3 + 2]) - grad) + .02, v = D[i] + Math.min(c, 400);
        if (v < D[j] - 1e-4) { D[j] = v; B[(v * Q | 0) % 2048].push(j); }
      }
    }
    B[b % 2048] = [];
  }
  return D;
}

/* ---------- the cutout ----------
   d: small RGBA, seeds: 0 unknown, 1 keep, 2 remove. Returns 0/1 per pixel. */
function segment(d, w, h, seeds, fill, prev) {
  const n = w * h, raw = toLab(d, n), lab = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) { const p = new Float32Array(n); for (let i = 0; i < n; i++) p[i] = raw[i * 3 + c]; const q = box(p, w, h, 1); for (let i = 0; i < n; i++) lab[i * 3 + c] = (p[i] + q[i]) / 2; }
  const keep = [], drop = []; if (seeds) for (let i = 0; i < n; i++) if (seeds[i] === 1) keep.push(i); else if (seeds[i] === 2) drop.push(i);
  let gsum = 0, gn = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w - 1; x++) { const i = (y * w + x) * 3; gsum += (lab[i] - lab[i + 3]) ** 2 + (lab[i + 1] - lab[i + 4]) ** 2 + (lab[i + 2] - lab[i + 5]) ** 2; gn++; }
  const beta = 1 / (2 * gsum / gn + 1e-3), noise = Math.sqrt(gsum / gn) * .6;
  const M = Math.max(2, Math.round(Math.min(w, h) * .025)), prior = new Float32Array(n);
  // 1. first guess: what cannot be reached from the edge, and has a colour the edge does not have
  const inner = (x, y) => x >= M && x < w - M && y >= M;
  const rim = i => { const x = i % w, y = i / w | 0; return !inner(x, y) && !(y > h * .55 && x > w * .12 && x < w * .88) && !(seeds && seeds[i] === 1); };
  // a colour that is rare along the edge but common in the middle is the subject reaching the edge
  const rimIdx = []; for (let i = 0; i < n; i++) if (rim(i)) rimIdx.push(i);
  const G0 = gmm(lab, rimIdx, 6) || [], E = new Float64Array(G0.length), Cn = new Float64Array(G0.length); let cn = 0;
  const near = i => { let b = 1e9, k = -1; for (let q = 0; q < G0.length; q++) { const m = G0[q].m, v = (lab[i * 3] - m[0]) ** 2 + (lab[i * 3 + 1] - m[1]) ** 2 + (lab[i * 3 + 2] - m[2]) ** 2; if (v < b) { b = v; k = q; } } return b < 260 ? k : -1; };
  for (const i of rimIdx) { const k = near(i); if (k >= 0) E[k]++; }
  for (let y = h * .2 | 0; y < h; y++) for (let x = w * .28 | 0; x < w * .72; x++) { const k = near(y * w + x); cn++; if (k >= 0) Cn[k]++; }
  const own = G0.map((g, k) => E[k] / rimIdx.length < .34 && Cn[k] / cn > .1 && Cn[k] / cn > 1.7 * E[k] / rimIdx.length);
  if (own.every(Boolean)) own.fill(false);
  const edge = i => { if (!rim(i)) return false; const k = near(i); return k < 0 || !own[k]; };
  const D = walkCost(lab, w, h, i => edge(i) || (seeds && seeds[i] === 2), noise), bidx = [];
  for (let i = 0; i < n; i++) if (edge(i)) bidx.push(i);
  const B0 = gmm(lab, bidx, 6); let mx = 0;
  for (let i = 0; i < n; i++) {
    const x = (i % w + .5) / w - .5, y = ((i / w | 0) + .5) / h - .53, cen = Math.exp(-(x * x / .11 + y * y / .16));
    const s = Math.min(score(B0, lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]), 22) / 22;
    prior[i] = (Math.min(D[i], 60) / 60 * .55 + s * .45) * (.35 + .65 * cen); if (prior[i] > mx) mx = prior[i];
  }
  const sm = box(prior, w, h, Math.max(2, Math.round(w / 60))); let lo = 1e9, hi = 0; for (let i = 0; i < n; i++) { if (sm[i] < lo) lo = sm[i]; if (sm[i] > hi) hi = sm[i]; }
  const H = new Float64Array(128); for (let i = 0; i < n; i++) H[Math.min(127, (sm[i] - lo) / (hi - lo + 1e-6) * 128 | 0)]++;
  let bestT = 40, bv = -1, w0 = 0, s0 = 0, st = 0; for (let k = 0; k < 128; k++) st += k * H[k];
  for (let k = 0; k < 127; k++) { w0 += H[k]; s0 += k * H[k]; const w1 = n - w0; if (!w0 || !w1) continue; const v = w0 * w1 * (s0 / w0 - (st - s0) / w1) ** 2; if (v > bv) { bv = v; bestT = k; } }
  const thr = lo + (hi - lo) * (bestT + 1) / 128, P = new Float32Array(n), on = new Uint8Array(n);
  for (let i = 0; i < n; i++) { P[i] = Math.max(-1, Math.min(1, (sm[i] - thr) / ((hi - lo) * .3))); on[i] = sm[i] > thr ? 1 : 0; }
  if (keep.length) { // his strokes say which colours matter
    const K = walkCost(lab, w, h, i => seeds[i] === 1, noise);
    for (let i = 0; i < n; i++) { const a = K[i] + 4, b = D[i] + 4; P[i] = Math.max(-1, Math.min(1, .6 * P[i] + 1.2 * (b - a) / (a + b))); on[i] = P[i] > 0 ? 1 : 0; }
  }
  let hold = null;
  if (prev && (keep.length || drop.length)) { // a later line only changes its own neighbourhood
    const F = new Float32Array(n).fill(1e6); for (const i of keep) F[i] = 0; for (const i of drop) F[i] = 0;
    for (let k = 0; k < 2; k++) for (let a = 0; a < n; a++) { const i = k ? n - 1 - a : a, x = i % w, y = i / w | 0, s = k ? 1 : -1; if (x + s >= 0 && x + s < w) F[i] = Math.min(F[i], F[i + s] + 1); if (y + s >= 0 && y + s < h) F[i] = Math.min(F[i], F[i + s * w] + 1); }
    hold = new Float32Array(n); for (let i = 0; i < n; i++) { hold[i] = (prev[i] ? 1 : -1) * (1.5 + 14 * (1 - Math.exp(-F[i] / (w * .07)))); P[i] *= .35; on[i] = prev[i]; }
  }
  for (const i of keep) on[i] = 1; for (const i of drop) on[i] = 0;
  // 2. learn both colour sides, cut along the outlines, repeat
  let res = on;
  for (let it = 0; it < 5; it++) {
    const f = [], b = []; for (let i = 0; i < n; i++) (res[i] ? f : b).push(i); if (f.length < 30 || b.length < 30) break;
    const W = new Float32Array(n).fill(1); for (const i of keep) W[i] = 6; for (const i of drop) W[i] = 6;
    const F = gmm(lab, f, 6, W), B = gmm(lab, b, 7, W), t = new Float32Array(n), cap = new Float32Array(n * 8), gamma = 26, loc = [5, 4, 3, 2.2, 1.8][it];
    for (let i = 0; i < n; i++) {
      const x = i % w, y = i / w | 0, l = lab[i * 3], a = lab[i * 3 + 1], c = lab[i * 3 + 2];
      let v = Math.max(-9, Math.min(9, score(B, l, a, c) - score(F, l, a, c))) + P[i] * loc + (hold ? hold[i] : 0);
      if (edge(i) && y < h * .55) v -= 3; if (seeds && seeds[i]) v = seeds[i] === 1 ? 1e5 : -1e5; t[i] = v || 1e-5;
      for (let e = 0; e < 8; e++) { const X = x + DX[e], Y = y + DY[e]; if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const j = (Y * w + X) * 3; cap[i * 8 + e] = (gamma * Math.exp(-beta * ((l - lab[j]) ** 2 + (a - lab[j + 1]) ** 2 + (c - lab[j + 2]) ** 2)) + 1.2) * (e > 3 ? .707 : 1); }
    }
    const T = maxflow(w, h, t, cap), nx = new Uint8Array(n); let ch = 0; for (let i = 0; i < n; i++) { nx[i] = T[i] === 1 ? 1 : 0; if (nx[i] !== res[i]) ch++; }
    res = nx; if (ch < n * .0015) break;
  }
  // 3. drop crumbs, close pinholes (unless he painted there)
  const lab2 = new Int32Array(n).fill(-1), size = [], seedIn = [], val = []; const S = new Int32Array(n);
  for (let i = 0; i < n; i++) if (lab2[i] < 0) {
    const id = size.length, v = res[i]; let sp = 0, c = 0, sd = false; S[sp++] = i; lab2[i] = id;
    while (sp) { const k = S[--sp], x = k % w, y = k / w | 0; c++; if (seeds && seeds[k]) sd = true; for (let e = 0; e < 4; e++) { const X = x + DX[e], Y = y + DY[e]; if (X < 0 || Y < 0 || X >= w || Y >= h) continue; const j = Y * w + X; if (lab2[j] < 0 && res[j] === v) { lab2[j] = id; S[sp++] = j; } } }
    size.push(c); seedIn.push(sd); val.push(v);
  }
  let big = 0; size.forEach((c, k) => { if (val[k] && c > big) big = c; });
  for (let i = 0; i < n; i++) { const k = lab2[i]; if (seedIn[k]) continue; if (val[k] && size[k] < big * .06) res[i] = 0; else if (!val[k] && size[k] < n * .0012) res[i] = 1; }
  if (fill) { // everything the outside cannot reach belongs to the subject
    const out = new Uint8Array(n); let sp = 0; const go = i => { if (!out[i] && !res[i]) { out[i] = 1; S[sp++] = i; } };
    for (let x = 0; x < w; x++) { go(x); go((h - 1) * w + x); } for (let y = 0; y < h; y++) { go(y * w); go(y * w + w - 1); } if (seeds) for (const i of drop) go(i);
    while (sp) { const k = S[--sp], x = k % w, y = k / w | 0; if (x) go(k - 1); if (x < w - 1) go(k + 1); if (y) go(k - w); if (y < h - 1) go(k + w); }
    for (let i = 0; i < n; i++) if (!out[i]) res[i] = 1;
  }
  return res;
}

/* soft edge: a guided filter lets the alpha follow hair and fur in the photo itself.
   Works on a medium copy and returns per-pixel lines (alpha = ar*r + ag*g + ab*b + c) */
function matte(d, w, h, seg, sw, sh, r, eps) {
  const n = w * h, p = new Float32Array(n), I = [0, 1, 2].map(c => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = d[i * 4 + c] / 255; return a; });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { // bilinear blow-up of the cut
    const X = Math.max(0, Math.min(sw - 1.001, (x + .5) * sw / w - .5)), Y = Math.max(0, Math.min(sh - 1.001, (y + .5) * sh / h - .5)), a = X | 0, b = Y | 0, u = X - a, v = Y - b, q = b * sw + a;
    p[y * w + x] = (seg[q] * (1 - u) + seg[q + 1] * u) * (1 - v) + (seg[q + sw] * (1 - u) + seg[q + sw + 1] * u) * v;
  }
  const mul = (a, b) => { const o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = a[i] * b[i]; return o; }, bx = a => box(a, w, h, r);
  const m = I.map(bx), mp = bx(p), mI = I.map(c => bx(mul(c, p))), V = [[0, 0], [0, 1], [0, 2], [1, 1], [1, 2], [2, 2]].map(([a, b]) => bx(mul(I[a], I[b])));
  const A = [0, 1, 2, 3].map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    const a = V[0][i] - m[0][i] ** 2 + eps, b = V[1][i] - m[0][i] * m[1][i], c = V[2][i] - m[0][i] * m[2][i], e = V[3][i] - m[1][i] ** 2 + eps, f = V[4][i] - m[1][i] * m[2][i], g = V[5][i] - m[2][i] ** 2 + eps;
    const x = mI[0][i] - m[0][i] * mp[i], y = mI[1][i] - m[1][i] * mp[i], z = mI[2][i] - m[2][i] * mp[i], det = a * (e * g - f * f) - b * (b * g - c * f) + c * (b * f - c * e);
    A[0][i] = ((e * g - f * f) * x + (c * f - b * g) * y + (b * f - c * e) * z) / det; A[1][i] = ((c * f - b * g) * x + (a * g - c * c) * y + (b * c - a * f) * z) / det; A[2][i] = ((b * f - c * e) * x + (b * c - a * f) * y + (a * e - b * b) * z) / det;
    A[3][i] = mp[i] - A[0][i] * m[0][i] - A[1][i] * m[1][i] - A[2][i] * m[2][i];
  }
  const near = box(p, w, h, r); // 0 or 1 = far from any edge
  return { lines: A.map(bx), near, p };
}

/* full-size alpha + repaired edge colours (no halo of the old background) */
function cutout(full, W, H, med, mw, mh, small, sw, sh, seeds, opt) {
  opt = opt || {}; const seg = opt.seg || segment(small, sw, sh, seeds, opt.fill, opt.prev), r = Math.max(3, Math.round(Math.max(mw, mh) / 110 * (opt.soft || 1)));
  const { lines: A, near } = matte(med, mw, mh, seg, sw, sh, r, 2e-4), alpha = new Uint8ClampedArray(W * H);
  let any = 0; const kx = mw / W, ky = mh / H;
  for (let y = 0; y < H; y++) {
    const Y = Math.max(0, Math.min(mh - 1.001, (y + .5) * ky - .5)), b = Y | 0, v = Y - b;
    for (let x = 0; x < W; x++) {
      const X = Math.max(0, Math.min(mw - 1.001, (x + .5) * kx - .5)), a = X | 0, u = X - a, q = b * mw + a, i = y * W + x;
      const w0 = (1 - u) * (1 - v), w1 = u * (1 - v), w2 = (1 - u) * v, w3 = u * v, at = z => z[q] * w0 + z[q + 1] * w1 + z[q + mw] * w2 + z[q + mw + 1] * w3, nr = at(near);
      let al; if (nr < .004) al = 0; else if (nr > .996) al = 1; else { al = at(A[0]) * full[i * 4] / 255 + at(A[1]) * full[i * 4 + 1] / 255 + at(A[2]) * full[i * 4 + 2] / 255 + at(A[3]); al = (al - .12) / .76; const g = Math.min(1, Math.min(nr, 1 - nr) / .06); al = Math.max(0, Math.min(1, al)); al = al * g + (nr > .5 ? 1 : 0) * (1 - g); }
      alpha[i] = al * 255; if (alpha[i] > 8) any++;
    }
  }
  // edge colours: take the subject's own colour from just inside the outline
  const n = mw * mh, a = new Float32Array(n), C = [0, 1, 2].map(() => new Float32Array(n));
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) { const i = y * mw + x, z = alpha[Math.min(H - 1, (y + .5) / ky | 0) * W + Math.min(W - 1, (x + .5) / kx | 0)] / 255, s = z > .97 ? 1 : z > .9 ? .05 : 0; a[i] = s; for (let c = 0; c < 3; c++) C[c][i] = med[i * 4 + c] * s; }
  const rr = Math.max(3, r), bw = box(a, mw, mh, rr), bc = C.map(c => box(c, mw, mh, rr)), wide = box(a, mw, mh, rr * 4), wc = C.map(c => box(c, mw, mh, rr * 4));
  const fringe = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, z = alpha[i] / 255; if (z <= 0 || z >= .985) continue; const q = Math.min(mh - 1, y * ky | 0) * mw + Math.min(mw - 1, x * kx | 0);
    const t = bw[q] > .02 ? bw : wide, tc = bw[q] > .02 ? bc : wc; if (t[q] < 1e-4) continue; const k = Math.pow(1 - z, .7);
    for (let c = 0; c < 3; c++) fringe[i * 4 + c] = full[i * 4 + c] * (1 - k) + tc[c][q] / t[q] * k; fringe[i * 4 + 3] = 255;
  }
  return { alpha, fringe, seg, area: any / (W * H) };
}

/* ---------- healing: fill a hole with patches that really exist nearby ----------
   d RGBA (changed in place), hole 0/1. Coarse to fine PatchMatch with voting. */
function heal(d, w, h, hole) {
  let seed = 7; const rnd = n => (seed = (seed * 1103515245 + 12345) & 0x7fffffff, (seed >> 8) % n), R = 3;
  const L = [{ w, h, d: Float32Array.from(d), m: hole }];
  for (;;) { // smaller copies; a pixel is known if any of its four parents is
    const p = L[L.length - 1], W = p.w >> 1, H = p.h >> 1; if (Math.min(W, H) < 18) break; let c = 0;
    const q = { w: W, h: H, d: new Float32Array(W * H * 4), m: new Uint8Array(W * H) };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let k = 0; const o = (y * W + x) * 4; for (let e = 0; e < 4; e++) { const i = (y * 2 + (e >> 1)) * p.w + x * 2 + (e & 1); if (p.m[i]) continue; k++; for (let z = 0; z < 4; z++) q.d[o + z] += p.d[i * 4 + z]; } if (k) for (let z = 0; z < 4; z++) q.d[o + z] /= k; else { q.m[y * W + x] = 1; c++; } }
    L.push(q); if (!c) break;
  }
  let nn = null, pw = 0, ph = 0;
  for (let lv = L.length - 1; lv >= 0; lv--) {
    const { w, h, d, m } = L[lv], n = w * h, bad = new Uint8Array(n), tgt = [], src = [];
    const I = new Int32Array((w + 1) * (h + 1)); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) I[(y + 1) * (w + 1) + x + 1] = m[y * w + x] + I[y * (w + 1) + x + 1] + I[(y + 1) * (w + 1) + x] - I[y * (w + 1) + x];
    for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) { const c = I[(y + R + 1) * (w + 1) + x + R + 1] - I[(y - R) * (w + 1) + x + R + 1] - I[(y + R + 1) * (w + 1) + x - R] + I[(y - R) * (w + 1) + x - R]; const i = y * w + x; if (c) { bad[i] = 1; tgt.push(i); } else src.push(i); }
    for (let i = 0; i < n; i++) { const x = i % w, y = i / w | 0; if (x < R || y < R || x >= w - R || y >= h - R) bad[i] = 1; }
    if (src.length < 40) { if (lv === 0) return false; continue; } if (!tgt.length) { nn = null; continue; }
    const NN = new Int32Array(n).fill(-1), cost = new Float32Array(n), conf = new Float32Array(n);
    const far = new Float32Array(n); { let f = 1; const q = []; for (let i = 0; i < n; i++) if (!m[i]) far[i] = 0; else { far[i] = 1e6; } for (let k = 0; k < 2; k++) for (let a = 0; a < n; a++) { const i = k ? n - 1 - a : a, x = i % w, y = i / w | 0, s = k ? 1 : -1; if (far[i]) { if (x + s >= 0 && x + s < w) far[i] = Math.min(far[i], far[i + s] + 1); if (y + s >= 0 && y + s < h) far[i] = Math.min(far[i], far[i + s * w] + 1); } } for (let i = 0; i < n; i++) conf[i] = Math.pow(1.3, -Math.min(far[i], 24)); }
    if (nn) { // carry the guess over from the smaller copy
      for (const i of tgt) { const x = i % w, y = i / w | 0, X = Math.min(pw - 1, x >> 1), Y = Math.min(ph - 1, y >> 1), s = nn[Y * pw + X]; if (s < 0) continue; const a = (s % pw) * 2 + (x & 1), b = (s / pw | 0) * 2 + (y & 1), j = b * w + a; if (a < w && b < h && !bad[j]) NN[i] = j; }
      for (let i = 0; i < n; i++) if (m[i]) { const s = NN[i] >= 0 ? NN[i] : src[rnd(src.length)]; for (let z = 0; z < 4; z++) d[i * 4 + z] = d[s * 4 + z]; }
    } else { // start: the average of the rim, walked inwards
      const o = tgt.filter(i => m[i]).concat([]); for (let i = 0; i < n; i++) if (m[i] && !o.includes(i)) o.push(i); const done = Uint8Array.from(m, v => 1 - v); let left = o;
      while (left.length) { const nx = [], put = []; for (const i of left) { const x = i % w, y = i / w | 0; let c = 0; const v = [0, 0, 0, 0]; for (let e = 0; e < 8; e++) { const X = x + DX[e], Y = y + DY[e]; if (X < 0 || Y < 0 || X >= w || Y >= h || !done[Y * w + X]) continue; c++; for (let z = 0; z < 4; z++) v[z] += d[(Y * w + X) * 4 + z]; } if (c) put.push(i, v.map(t => t / c)); else nx.push(i); } if (!put.length) break; for (let k = 0; k < put.length; k += 2) { done[put[k]] = 1; for (let z = 0; z < 4; z++) d[put[k] * 4 + z] = put[k + 1][z]; } left = nx; }
    }
    const D = (i, j, lim) => { let s = 0; for (let y = -R; y <= R; y++) { let a = (i + y * w - R) * 4, b = (j + y * w - R) * 4, c = i + y * w - R; for (let x = 0; x <= 2 * R; x++, a += 4, b += 4, c++) { const r = d[a] - d[b], g = d[a + 1] - d[b + 1], u = d[a + 2] - d[b + 2]; s += (r * r + g * g + u * u) * conf[c]; } if (s > lim) return s; } return s; };
    const EM = lv === 0 ? 3 : lv === 1 ? 5 : 9, near = Math.max(w, h);
    for (let em = 0; em < EM; em++) {
      for (const i of tgt) { if (NN[i] < 0) NN[i] = src[rnd(src.length)]; cost[i] = D(i, NN[i], 1e12); }
      for (let it = 0; it < 4; it++) {
        const s = it & 1 ? 1 : -1;
        for (let t = 0; t < tgt.length; t++) {
          const i = tgt[it & 1 ? tgt.length - 1 - t : t]; let best = cost[i], bj = NN[i]; const tryJ = j => { if (j < 0 || j >= n || bad[j] || j === bj) return; const c = D(i, j, best); if (c < best) { best = c; bj = j; } };
          if (NN[i + s] >= 0) tryJ(NN[i + s] - s); if (i + s * w >= 0 && i + s * w < n && NN[i + s * w] >= 0) tryJ(NN[i + s * w] - s * w);
          for (let r = near; r >= 1; r >>= 1) { const X = bj % w + rnd(2 * r + 1) - r, Y = (bj / w | 0) + rnd(2 * r + 1) - r; if (X >= R && Y >= R && X < w - R && Y < h - R) tryJ(Y * w + X); }
          cost[i] = best; NN[i] = bj;
        }
      }
      // every patch votes for the pixels it covers
      const acc = new Float32Array(n * 5), tight = lv === 0 && em === EM - 1; let av = 0; for (const i of tgt) av += cost[i]; av = av / tgt.length + 1;
      for (const i of tgt) { const j = NN[i], v = Math.exp(-cost[i] / (2 * av * .35)); for (let y = -R; y <= R; y++) for (let x = -R; x <= R; x++) { const p = i + y * w + x; if (!m[p]) continue; const q = (j + y * w + x) * 4, k = (v + 1e-6) * conf[i] * (tight ? Math.exp(-(x * x + y * y) / 1.2) : 1); acc[p * 5] += d[q] * k; acc[p * 5 + 1] += d[q + 1] * k; acc[p * 5 + 2] += d[q + 2] * k; acc[p * 5 + 3] += d[q + 3] * k; acc[p * 5 + 4] += k; } }
      for (let i = 0; i < n; i++) if (m[i] && acc[i * 5 + 4] > 0) for (let z = 0; z < 4; z++) d[i * 4 + z] = acc[i * 5 + z] / acc[i * 5 + 4];
    }
    nn = NN; pw = w; ph = h;
  }
  const o = L[0].d; for (let i = 0; i < w * h; i++) if (hole[i]) for (let z = 0; z < 4; z++) d[i * 4 + z] = o[i * 4 + z];
  return true;
}

/* ---------- depth guess for relighting: the subject is blown up like a balloon,
   and light/dark structure in the photo adds folds and pores. 0..1 */
function height(d, w, h, mask) {
  const n = w * h, lum = new Float32Array(n), M = Float32Array.from(mask); for (let i = 0; i < n; i++) lum[i] = (d[i * 4] * .3 + d[i * 4 + 1] * .59 + d[i * 4 + 2] * .11) / 255;
  const solve = (m, w, h) => { // -laplace(u) = 1 inside, coarse to fine
    let u; if (Math.min(w, h) > 24) { const W = w >> 1, H = h >> 1, q = new Float32Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) q[y * W + x] = m[Math.min(h - 1, y * 2) * w + Math.min(w - 1, x * 2)]; const c = solve(q, W, H); u = new Float32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) u[y * w + x] = 4 * c[Math.min(H - 1, y >> 1) * W + Math.min(W - 1, x >> 1)]; } else u = new Float32Array(w * h);
    for (let it = 0; it < 50; it++) for (let c = 0; c < 2; c++) for (let y = 0; y < h; y++) for (let x = (y + c) & 1; x < w; x += 2) { const i = y * w + x; if (m[i] < .5) { u[i] = 0; continue; } u[i] = ((x ? u[i - 1] : u[i]) + (x < w - 1 ? u[i + 1] : u[i]) + (y ? u[i - w] : 0) + (y < h - 1 ? u[i + w] : u[i]) + 1) / 4; }
    return u;
  };
  const u = solve(M, w, h); let mx = 1e-6; for (let i = 0; i < n; i++) { u[i] = Math.sqrt(Math.max(0, u[i])); if (u[i] > mx) mx = u[i]; }
  const s1 = Math.max(1, Math.round(w / 220)), a = box(box(lum, w, h, s1), w, h, s1), b = box(box(lum, w, h, s1 * 6), w, h, s1 * 6), c = box(box(lum, w, h, s1 * 22), w, h, s1 * 22), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { const fold = (a[i] - b[i]) * .10 + (b[i] - c[i]) * .2; out[i] = M[i] > .5 ? .18 + .62 * Math.pow(u[i] / mx, .8) + fold : fold * .35 + .02; }
  return box(box(out, w, h, 1), w, h, 1);
}

root.Vision = { toLab, box, maxflow, segment, matte, cutout, walkCost, heal, height };
if (typeof module !== "undefined") module.exports = root.Vision;
if (typeof WorkerGlobalScope !== "undefined" && root instanceof WorkerGlobalScope) root.onmessage = e => {
  const q = e.data; let r, t = [];
  try {
    if (q.op === "cut") { r = cutout(q.full, q.W, q.H, q.med, q.mw, q.mh, q.small, q.sw, q.sh, q.seeds, q.opt); t = [r.alpha.buffer, r.fringe.buffer]; }
    if (q.op === "heal") { const ok = heal(q.d, q.w, q.h, q.hole); r = { ok, d: q.d }; t = [q.d.buffer]; }
    if (q.op === "height") { const m = q.mask || segment(q.d, q.w, q.h, null, true); r = { h: height(q.d, q.w, q.h, m) }; }
    root.postMessage({ id: q.id, r }, t);
  } catch (err) { root.postMessage({ id: q.id, err: String(err) }); }
};
})(typeof self !== "undefined" ? self : globalThis);
