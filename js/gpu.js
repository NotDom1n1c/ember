"use strict";
/* ============================================================
   EMBER gpu — the filter stack and the lamps on the graphics
   card (WebGL2). Same maths as filters.js, which stays as the
   fallback when a browser has no WebGL2.
   ============================================================ */

const Gpu = {
  gl: null, off: false, max: 0, progs: {}, srcOf: new WeakMap(), fbos: [],
  init() {
    if (this.gl || this.off) return !!this.gl;
    const c = this.canvas = document.createElement("canvas");
    const gl = c.getContext("webgl2", { premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: false });
    if (!gl) { this.off = true; return false; }
    this.half = !!gl.getExtension("EXT_color_buffer_float") || !!gl.getExtension("EXT_color_buffer_half_float");
    this.max = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 8192);
    c.addEventListener("webglcontextlost", e => { e.preventDefault(); this.gl = null; this.progs = {}; this.srcOf = new WeakMap(); this.fbos = []; });
    c.addEventListener("webglcontextrestored", () => { this.init(); if (App.project) { App.project.layers.forEach(bumpLayer); requestRender(); } });
    this.gl = gl;
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    return true;
  },
  prog(name, fs) {
    if (this.progs[name]) return this.progs[name];
    const gl = this.gl, mk = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(name + ": " + gl.getShaderInfoLog(o)); return o; };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, "#version 300 es\nlayout(location=0) in vec2 p; out vec2 uv; void main(){ uv = p * .5 + .5; gl_Position = vec4(p, 0., 1.); }"));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; in vec2 uv; out vec4 o;\n" + fs));
    gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i).name; u[a.replace("[0]", "")] = gl.getUniformLocation(p, a); }
    return this.progs[name] = { p, u };
  },
  tex(w, h, half) {
    const gl = this.gl, t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    if (w) gl.texImage2D(gl.TEXTURE_2D, 0, half ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA, half ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    return t;
  },
  target(i, w, h) {
    const gl = this.gl, f = this.fbos[i];
    if (f && f.w === w && f.h === h) return f;
    if (f) { gl.deleteTexture(f.t); gl.deleteFramebuffer(f.f); }
    const t = this.tex(w, h, this.half), fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return this.fbos[i] = { t, f: fb, w, h };
  },
  source(canvas, rev) {
    const gl = this.gl; let s = this.srcOf.get(canvas);
    if (s && s.rev === rev) return s.t;
    if (!s) { s = { t: this.tex() }; this.srcOf.set(canvas, s); }
    gl.bindTexture(gl.TEXTURE_2D, s.t); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas); s.rev = rev;
    // only the few most recent photos stay on the card
    this.live = (this.live || []).filter(x => x !== s); this.live.push(s); while (this.live.length > 4) { const o = this.live.shift(); gl.deleteTexture(o.t); o.t = this.tex(); o.rev = null; }
    gl.bindTexture(gl.TEXTURE_2D, s.t);
    return s.t;
  },
  run(P, out, w, h, set) {
    const gl = this.gl; gl.useProgram(P.p); gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.f : null); gl.viewport(0, 0, w, h);
    let n = 0; const u = P.u;
    set({ t(name, t) { if (!u[name]) return; gl.activeTexture(gl.TEXTURE0 + n); gl.bindTexture(gl.TEXTURE_2D, t); gl.uniform1i(u[name], n++); },
      f(name, ...v) { if (u[name]) gl["uniform" + v.length + "f"](u[name], ...v); }, a(name, k, v) { if (u[name]) gl["uniform" + k + "fv"](u[name], v); } });
    gl.drawArrays(gl.TRIANGLES, 0, 3); gl.activeTexture(gl.TEXTURE0);
  },
  can(w, h) { return this.init() && w <= this.max && h <= this.max; },

  render(src, rev, f, scale, depth) {
    const w = Math.max(1, Math.round(src.width * scale)), h = Math.max(1, Math.round(src.height * scale));
    if (!this.can(Math.max(w, src.width), Math.max(h, src.height))) return null;
    const gl = this.gl, c = this.canvas; if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    let cur = this.source(src, rev);
    const lamps = f.light && depth ? f.light.lamps.slice(0, 4) : [];
    if (lamps.length) {
      const L = f.light, dt = depth.tex(gl, this), A = this.target(0, w, h), pos = [], col = [];
      for (const l of lamps) { pos.push(l.x, 1 - l.y, l.z / 100); const k = v => Math.pow(v / 255, 2.2) * l.p / 100 * 2.6; col.push(k(parseInt(l.c.slice(1, 3), 16)), k(parseInt(l.c.slice(3, 5), 16)), k(parseInt(l.c.slice(5, 7), 16))); }
      this.run(this.prog("light", FS_LIGHT), A, w, h, u => { u.t("src", cur); u.t("dep", dt); u.a("lp", 3, pos); u.a("lc", 3, col); u.f("n", lamps.length); u.f("room", L.room / 100); u.f("relief", L.relief / 100); u.f("shade", L.shadow / 100); u.f("asp", src.width / src.height); u.f("px", 1 / depth.w, 1 / depth.h); });
      cur = A.t;
    }
    const m = f.hue || f.saturation ? mat3mul(hueMatrix(f.hue || 0), satMatrix(1 + (f.saturation || 0) / 100)) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const c255 = (f.contrast || 0) * 2.55, B = this.target(1, w, h);
    const lut = curvesActive(f.curves) ? buildCurvesLUTs(f.curves) : null;
    if (lut) { const d = new Uint8Array(1024); for (let i = 0; i < 256; i++) { d[i * 4] = lut.r[i]; d[i * 4 + 1] = lut.g[i]; d[i * 4 + 2] = lut.b[i]; d[i * 4 + 3] = 255; } if (!this.lut) this.lut = this.tex(); gl.bindTexture(gl.TEXTURE_2D, this.lut); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, d); }
    this.run(this.prog("color", FS_COLOR), B, w, h, u => {
      u.t("src", cur); if (lut) u.t("lut", this.lut); u.f("useLut", lut ? 1 : 0); u.a("m", 3, [m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]]);
      u.f("cf", f.contrast ? (259 * (c255 + 255)) / (255 * (259 - c255)) : 1); u.f("br", (f.brightness || 0) * 1.5 / 255);
      u.f("tone", (f.temperature || 0) / 100, (f.shadows || 0) / 100, (f.highlights || 0) / 100); u.f("fx", f.grayscale ? 1 : 0, f.sepia ? 1 : 0, f.invert ? 1 : 0);
    }); cur = B.t;
    const blur = (r, a, b) => { // same strength as two box passes of radius r
      const s = Math.sqrt(((2 * r + 1) ** 2 - 1) / 6), P = this.prog("blur", FS_BLUR), X = this.target(a, w, h), Y = this.target(b, w, h);
      this.run(P, X, w, h, u => { u.t("src", cur); u.f("dir", 1 / w, 0); u.f("s", s); }); this.run(P, Y, w, h, u => { u.t("src", X.t); u.f("dir", 0, 1 / h); u.f("s", s); }); return Y.t;
    };
    if (f.blur > 0) cur = blur(Math.max(1, Math.round(f.blur * scale)), 2, 3);
    const soft = f.sharpen > 0 ? blur(1, 2, 4) : null;
    this.run(this.prog("final", FS_FINAL), null, w, h, u => { u.t("src", cur); if (soft) u.t("soft", soft); u.f("k", soft ? f.sharpen / 100 * 1.6 : 0); u.f("vig", (f.vignette || 0) / 100 * .85); u.f("size", w, h); u.f("grain", (f.grain || 0) / 100); });
    const out = makeCanvas(w, h); out.getContext("2d").drawImage(c, 0, 0); return out;
  }
};

const FS_COLOR = `uniform sampler2D src, lut; uniform float useLut, cf, br; uniform vec3 m[3], tone, fx;
void main(){ vec4 t = texture(src, uv); vec3 c = t.rgb;
  if (tone.x != 0.) c *= vec3(1. + .22 * tone.x, 1. + .03 * tone.x, 1. - .26 * tone.x);
  if (tone.y != 0. || tone.z != 0.) { float l = dot(c, vec3(.2126, .7152, .0722)); float a = (1. - smoothstep(0., .55, l)) * tone.y * .38, b = smoothstep(.45, 1., l) * tone.z * .38; float n = clamp(l + a * (l + .12) * 1.6 + b * l, 0., 1.4); c *= n / max(l, .004); }
  c = vec3(dot(m[0], c), dot(m[1], c), dot(m[2], c)); c = (c - 128. / 255.) * cf + 128. / 255. + br;
  if (fx.x > 0.) c = vec3(dot(c, vec3(.2126, .7152, .0722)));
  if (fx.y > 0.) c = vec3(dot(c, vec3(.393, .769, .189)), dot(c, vec3(.349, .686, .168)), dot(c, vec3(.272, .534, .131)));
  if (fx.z > 0.) c = 1. - c; c = clamp(c, 0., 1.);
  if (useLut > 0.) { vec3 q = (c * 255. + .5) / 256.; c = vec3(texture(lut, vec2(q.r, .5)).r, texture(lut, vec2(q.g, .5)).g, texture(lut, vec2(q.b, .5)).b); }
  o = vec4(c, t.a); }`;
const FS_BLUR = `uniform sampler2D src; uniform vec2 dir; uniform float s;
void main(){ vec4 a = vec4(0.); float w = 0.; int R = int(ceil(s * 3.)); for (int i = -R; i <= R; i++) { float k = exp(-float(i * i) / (2. * s * s)); vec4 t = texture(src, uv + dir * float(i)); a += vec4(t.rgb * t.a, t.a) * k; w += k; } o = vec4(a.a > 0. ? a.rgb / a.a : vec3(0.), a.a / w); }`;
const FS_FINAL = `uniform sampler2D src, soft; uniform float k, vig, grain; uniform vec2 size;
float h(vec2 p){ p = fract(p * vec2(.1031, .1030)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x); }
void main(){ vec4 t = texture(src, uv); vec3 c = t.rgb; if (k > 0.) c = clamp(c + k * (c - texture(soft, uv).rgb), 0., 1.);
  if (vig > 0.) { vec2 d = (uv - .5) * size; float r = dot(d, d) / dot(size * .5, size * .5); c *= max(0., 1. - vig * r * r * 1.6); }
  if (grain > 0.) { vec2 q = floor(uv * size / max(1., size.x / 1800.)); float g = h(q) + h(q + 17.) - 1.; float l = dot(c, vec3(.3, .6, .1)); c += g * grain * .22 * (1. - .6 * abs(l * 2. - 1.)); }
  c = clamp(c, 0., 1.); o = vec4(c * t.a, t.a); }`;
/* lamps: the depth guess gives every pixel a direction, each lamp lights it and throws a soft shadow */
const FS_LIGHT = `uniform sampler2D src, dep; uniform vec3 lp[4], lc[4]; uniform float n, room, relief, shade, asp; uniform vec2 px;
float H(vec2 p){ return texture(dep, p).r; }
void main(){ vec4 t = texture(src, uv); vec3 base = pow(t.rgb, vec3(2.2)); float z = H(uv) * .34;
  vec2 e = px * 1.5; float gx = (H(uv + vec2(e.x, 0.)) - H(uv - vec2(e.x, 0.))) / (2. * e.x * asp), gy = (H(uv + vec2(0., e.y)) - H(uv - vec2(0., e.y))) / (2. * e.y);
  vec3 N = normalize(vec3(-vec2(gx, gy) * .34 * relief * 1.7, 1.)); vec3 P = vec3(uv.x * asp, uv.y, z), sum = vec3(room), spec = vec3(0.);
  for (int i = 0; i < 4; i++) { if (float(i) >= n) break; vec3 L = vec3(lp[i].x * asp, lp[i].y, lp[i].z) - P; float d = length(L); L /= d;
    float a = 1. / (1. + 7. * d * d), nl = clamp((dot(N, L) + .12) / 1.12, 0., 1.), s = 1.;
    if (shade > 0.) { float occ = 0., j = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715)))); for (int k = 0; k < 26; k++) { float q = (float(k) + j) / 26. * min(d, .75); vec3 S = P + L * (q + .012); vec2 su = vec2(S.x / asp, S.y); if (su.x < 0. || su.x > 1. || su.y < 0. || su.y > 1.) break; occ = max(occ, smoothstep(.004, .07 + q * .22, H(su) * .34 - S.z)); } s = 1. - occ * shade; }
    sum += lc[i] * nl * a * s; vec3 V = normalize(L + vec3(0., 0., 1.)); spec += lc[i] * pow(max(dot(N, V), 0.), 42.) * a * s * .10; }
  vec3 c = base * sum + spec * smoothstep(.02, .35, dot(base, vec3(.33))); c = c / (1. + max(vec3(0.), c - .75) * .8); o = vec4(pow(clamp(c, 0., 1.), vec3(1. / 2.2)), t.a); }`;
