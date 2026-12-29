// The square face picture for the bubble, with the room blurred behind the person.
// It runs inside the recording clock, so it keeps going while the window is hidden. If it can't start, the face is drawn plain.
import { smallModel } from "./segment.js";

export const FACE = 512;
const HALF = 256, BLUR_PX = 7; // BLUR_PX is at half size
// willReadFrequently keeps these work canvases in plain memory. Don't drop it: Chrome parks graphics-card canvases
// while the window is hidden, and the face froze in the recording.
const mk = (n) => { const c = Object.assign(document.createElement("canvas"), { width: n, height: n }); return [c, c.getContext("2d", { willReadFrequently: true })]; };
const [srcC, sctx] = mk(FACE), [faceC, fctx] = mk(FACE), [cutC, cctx] = mk(FACE);
// The model works at 256 and a blur hides detail, so the mask and the whole background are made at half size.
const [segC, gctx] = mk(HALF), [maskC, mctx] = mk(HALF), [roomC, rctx] = mk(HALF), [softC, bctx] = mk(HALF), [backC, kctx] = mk(HALF);
let seg = null, loading = null, broken = false, maskImg = null, maskPrev = null, errors = 0, tick = 0;

export const blur = { on: false, get broken() { return broken; }, onfail: () => {} };
export function loadBlur() {
  if (seg || broken) return Promise.resolve();
  return loading ||= smallModel().then((s) => { seg = s; }, fail).finally(() => { loading = null; });
}
function fail() { seg = null; broken = true; blur.on = false; blur.onfail(); }

function onMask(res) {
  const mask = res.confidenceMasks[0], m = mask.getAsFloat32Array(); // 0 = room, 1 = person
  if (!maskImg || maskImg.width !== mask.width) {
    maskC.width = maskC.height = mask.width; maskImg = mctx.createImageData(mask.width, mask.height); maskPrev = null;
  }
  if (!maskPrev) maskPrev = Float32Array.from(m);
  const px = maskImg.data;
  for (let i = 0; i < m.length; i++) {
    const v = maskPrev[i] = maskPrev[i] * 0.3 + m[i] * 0.7;    // a little memory, so the edge does not flicker
    const t = v <= 0.3 ? 0 : v >= 0.7 ? 1 : (v - 0.3) / 0.4;   // firm edge
    px[i * 4 + 3] = t * t * (3 - 2 * t) * 255;
  }
  mctx.putImageData(maskImg, 0, 0);
}
// Always returns a FACE-sized square canvas for this frame, blurred or plain. Never mirrored.
export function faceTile(cam) {
  const vw = cam.videoWidth, vh = cam.videoHeight, s = Math.min(vw, vh);
  sctx.drawImage(cam, (vw - s) / 2, (vh - s) / 2, s, s, 0, 0, FACE, FACE);
  if (!blur.on) return srcC;
  if (!seg) return null;
  gctx.drawImage(srcC, 0, 0, HALF, HALF);
  if (tick++ % 2 === 0 || !maskImg) { // find the person every second frame (15 a second); the picture itself stays at 30
    try { seg.segmentForVideo(segC, performance.now(), onMask); errors = 0; }
    catch { if (++errors > 30) fail(); return null; }
  }
  if (!maskImg) return null;
  // 1. The room alone: cut the person out (a little fat) and blur what is left. Blurring the whole picture
  //    instead smears skin and shirt outward and the head gets a glow around it.
  bctx.globalCompositeOperation = "copy"; bctx.filter = "blur(3px)"; bctx.drawImage(maskC, 0, 0, HALF, HALF); bctx.filter = "none";
  rctx.globalCompositeOperation = "copy"; rctx.drawImage(segC, 0, 0);
  rctx.globalCompositeOperation = "destination-out";
  for (let i = 0; i < 3; i++) rctx.drawImage(softC, 0, 0);
  bctx.filter = `blur(${BLUR_PX}px)`; bctx.drawImage(roomC, 0, 0); bctx.filter = "none";
  // 2. Stack it over the plain picture, so the rim of the cut and the outer edge fill in solid.
  kctx.drawImage(segC, 0, 0);
  for (let i = 0; i < 4; i++) kctx.drawImage(softC, 0, 0);
  fctx.drawImage(backC, 0, 0, FACE, FACE);
  // 3. The person, sharp, on top (scaling the mask up softens its edge).
  cctx.globalCompositeOperation = "copy"; cctx.drawImage(maskC, 0, 0, FACE, FACE);
  cctx.globalCompositeOperation = "source-in"; cctx.drawImage(srcC, 0, 0);
  fctx.drawImage(cutC, 0, 0);
  return faceC;
}
