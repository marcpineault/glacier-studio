// The full teleprompter picture, with the room blurred the way a camera lens does it (WebGL2).
// Runs off the recording clock and pushes frames by hand; see ticker.js for why.
import { bestModel } from "./segment.js";
import { onTick } from "./ticker.js";

const SEG_W = 512, BG_W = 640;
const LOOKS = {
  lens: { r: 0.015, bloom: 2.2, tint: 0 },
  deep: { r: 0.024, bloom: 3.0, tint: 0 },
  blue: { r: 0.018, bloom: 2.0, tint: 0.32 },
};
const TINT = [29 / 255, 78 / 255, 95 / 255];
const camEl = Object.assign(document.createElement("video"), { muted: true, playsInline: true });
const outC = document.createElement("canvas");
const gl = outC.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true, powerPreference: "high-performance" });
const segC = document.createElement("canvas"), gctx = segC.getContext("2d", { willReadFrequently: true });
const outStream = outC.captureStream(0), outTrack = outStream.getVideoTracks()[0];
let seg = null, loading = null, segIsMulticlass = false, segTick = 0, maskBytes = null, maskPrev = null, maskW = 0, maskH = 0;
let errors = 0, lastSegTs = 0, sw = 0, sh = 0, bw = 0, bh = 0, G = null;

// mode: off | lens | deep | blue. ready: the blurred picture can be used. onchange: that changed.
export const lens = {
  mode: "off", broken: false, onchange: () => {},
  get ready() { return this.mode !== "off" && !!seg && camEl.readyState >= 2 && !!outC.width; },
  get loading() { return !!loading; },
  stream: outStream, track: outTrack,
};
onTick(() => { if (lens.ready) draw(); });

export async function setCamera(stream) {
  camEl.srcObject = stream;
  if (!stream) return;
  await camEl.play().catch(() => {});
  const s = stream.getVideoTracks()[0].getSettings();
  sizeCanvases(camEl.videoWidth || s.width || 1280, camEl.videoHeight || s.height || 720);
}
export function loadLens() {
  if (seg || lens.broken || lens.mode === "off") return Promise.resolve();
  return loading ||= (async () => {
    try {
      if (!G) glSetup();
      const m = await bestModel();
      seg = m.seg; segIsMulticlass = m.many;
    } catch { fail(); }
    loading = null; lens.onchange();
  })();
}
function fail() { seg = null; lens.mode = "off"; lens.broken = true; lens.onchange(); }
export function draw() {
  if (camEl.readyState < 2 || !outC.width) return;
  if (gl.isContextLost()) { fail(); return; }
  // Keep the previous frame on transient errors. Never insert a clear view of the room.
  if (!blurFrame()) return;
  if (outTrack.requestFrame) outTrack.requestFrame();
}

const VS = `#version 300 es
in vec2 p; out vec2 uv; void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0., 1.); }`;
const FS_DOWN = `#version 300 es
precision highp float; in vec2 uv; out vec4 o;
uniform sampler2D vid, mask; uniform vec2 px, grow;
void main() {
  vec2 t = vec2(uv.x, 1. - uv.y);
  vec3 c = (texture(vid, t + px * vec2(-1., -1.)).rgb + texture(vid, t + px * vec2(1., -1.)).rgb
          + texture(vid, t + px * vec2(-1., 1.)).rgb + texture(vid, t + px * vec2(1., 1.)).rgb) * .25;
  float m = texture(mask, t).r;
  for (int i = 0; i < 8; i++) { float a = float(i) * .7853982; m = max(m, texture(mask, t + vec2(cos(a), sin(a)) * grow).r); }
  o = vec4(c, 1. - smoothstep(.12, .50, m));
}`;
const FS_DISC = `#version 300 es
precision highp float; in vec2 uv; out vec4 o;
uniform sampler2D src; uniform vec2 rad; uniform float rot, bloom; uniform int n;
void main() {
  vec3 acc = vec3(0.), acc_raw = vec3(0.); float W = 0., room = 0.;
  for (int i = 0; i < 128; i++) {
    if (i >= n) break;
    float a = float(i) * 2.39996323 + rot;
    vec4 s = texture(src, uv + vec2(cos(a), sin(a)) * sqrt((float(i) + .5) / float(n)) * rad);
    float l = dot(s.rgb, vec3(.2126, .7152, .0722));
    float w = s.a * (1. + bloom * smoothstep(.72, 1., l));
    acc += s.rgb * w; acc_raw += s.rgb; W += w; room += s.a;
  }
  vec3 col = W > 1e-4 ? acc / W : acc_raw / float(n);
  o = vec4(col, smoothstep(0., .12, room / float(n)));
}`;
const FS_OUT = `#version 300 es
precision highp float; in vec2 uv; out vec4 o;
uniform sampler2D vid, mask, bg; uniform vec2 mpx; uniform vec4 tint; uniform float on;
void main() {
  vec2 t = vec2(uv.x, 1. - uv.y);
  vec3 c = texture(vid, t).rgb;
  if (on < .5) { o = vec4(c, 1.); return; }
  float num = 0., den = 0.;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    vec2 q = t + vec2(float(i), float(j)) * mpx;
    vec3 g = texture(vid, q).rgb - c;
    float w = exp(-dot(g, g) * 26.) * exp(-float(i * i + j * j) * .25);
    num += w * texture(mask, q).r; den += w;
  }
  float a = smoothstep(.22, .78, num / max(den, 1e-5));
  vec3 b = texture(bg, uv).rgb;
  b = mix(b, tint.rgb, tint.a);
  float halo = smoothstep(.05, .25, a) * (1. - smoothstep(.25, .55, a)) * .22;
  vec3 fg = mix(c, b, halo);
  o = vec4(mix(b, fg, a), 1.);
}`;

function glSetup() {
  if (!gl) throw new Error("this browser has no WebGL2");
  const sh2 = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = (fsSrc) => {
    const pr = gl.createProgram(); gl.attachShader(pr, sh2(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh2(gl.FRAGMENT_SHADER, fsSrc));
    gl.bindAttribLocation(pr, 0, "p"); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(pr));
    const u = {}; for (let i = 0, n = gl.getProgramParameter(pr, gl.ACTIVE_UNIFORMS); i < n; i++) { const name = gl.getActiveUniform(pr, i).name; u[name] = gl.getUniformLocation(pr, name); }
    return { pr, u };
  };
  const tex = () => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); return t; };
  const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const target = () => ({ t: tex(), f: gl.createFramebuffer() });
  G = { down: prog(FS_DOWN), disc: prog(FS_DISC), out: prog(FS_OUT), vid: tex(), mask: tex(), A: target(), B: target() };
  sizeTargets();
}
function sizeTargets() {
  if (!G || !bw) return;
  for (const x of [G.A, G.B]) {
    gl.bindTexture(gl.TEXTURE_2D, x.t); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, x.f); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.t, 0);
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}
function sizeCanvases(w, h) {
  if (!w || !h) return;
  outC.width = w; outC.height = h;
  sw = SEG_W; sh = Math.round(SEG_W * h / w); segC.width = sw; segC.height = sh;
  bw = BG_W; bh = Math.round(BG_W * h / w);
  maskBytes = maskPrev = null; sizeTargets();
}
function onMask(res) {
  const masks = res.confidenceMasks;
  if (!masks || !masks.length) return;
  const base = masks[0], len = base.width * base.height;
  if (!maskBytes || maskW !== base.width || maskH !== base.height) { maskW = base.width; maskH = base.height; maskBytes = new Uint8Array(len); maskPrev = null; }
  let fg;
  if (segIsMulticlass && masks.length >= 5) {
    const c1 = masks[1].getAsFloat32Array();
    const c2 = masks[2].getAsFloat32Array();
    const c3 = masks[3].getAsFloat32Array();
    const c4 = masks[4].getAsFloat32Array();
    fg = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const s = c1[i] + c2[i] + c3[i] + c4[i];
      fg[i] = s > 1 ? 1 : s < 0 ? 0 : s;
    }
  } else {
    fg = base.getAsFloat32Array();
  }
  if (!maskPrev) maskPrev = Float32Array.from(fg);
  for (let i = 0; i < len; i++) {
    const v = fg[i];
    const alpha = Math.abs(v - maskPrev[i]) > 0.25 ? 0.85 : 0.42;
    maskPrev[i] = maskPrev[i] * (1 - alpha) + v * alpha;
    maskBytes[i] = maskPrev[i] * 255;
  }
}
function pass(pg, target, w, h) { gl.bindFramebuffer(gl.FRAMEBUFFER, target); gl.viewport(0, 0, w, h); gl.useProgram(pg.pr); }
function bind(unit, t) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t); }
function uploadCamera() { bind(0, G.vid); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, camEl); }

function blurFrame() {
  if (!lens.ready || !G) return false;
  if (segTick++ % 2 === 0 || !maskBytes) {
    gctx.drawImage(camEl, 0, 0, sw, sh);
    const ts = Math.max(lastSegTs + 1, Math.round(performance.now()));
    lastSegTs = ts;
    try { seg.segmentForVideo(segC, ts, onMask); errors = 0; }
    catch { if (++errors > 30) fail(); return false; }
  }
  if (!maskBytes) return false;
  const W = outC.width, H = outC.height, asp = W / H, d = G.down.u, k = G.disc.u, f = G.out.u;
  const cfg = LOOKS[lens.mode] || LOOKS.lens;
  uploadCamera();
  bind(1, G.mask); gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, maskW, maskH, 0, gl.RED, gl.UNSIGNED_BYTE, maskBytes);
  pass(G.down, G.A.f, bw, bh);
  gl.uniform1i(d.vid, 0); gl.uniform1i(d.mask, 1); gl.uniform2f(d.px, 1 / W, 1 / H); gl.uniform2f(d.grow, 0.012, 0.012 * asp);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  pass(G.disc, G.B.f, bw, bh); bind(2, G.A.t);
  gl.uniform1i(k.src, 2); gl.uniform2f(k.rad, cfg.r, cfg.r * asp); gl.uniform1f(k.rot, 0); gl.uniform1f(k.bloom, cfg.bloom); gl.uniform1i(k.n, 96);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  pass(G.disc, G.A.f, bw, bh); bind(2, G.B.t);
  gl.uniform2f(k.rad, cfg.r * 0.4, cfg.r * 0.4 * asp); gl.uniform1f(k.rot, 1.3); gl.uniform1f(k.bloom, cfg.bloom); gl.uniform1i(k.n, 48);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  pass(G.out, null, W, H); bind(2, G.A.t);
  gl.uniform1i(f.vid, 0); gl.uniform1i(f.mask, 1); gl.uniform1i(f.bg, 2); gl.uniform1f(f.on, 1);
  gl.uniform2f(f.mpx, 1.15 / maskW, 1.15 / maskH); gl.uniform4f(f.tint, TINT[0], TINT[1], TINT[2], cfg.tint);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  return true;
}
