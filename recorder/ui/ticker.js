// The one clock everything runs on while recording.
//
// Don't "simplify" this to requestAnimationFrame or captureStream(30): both stall once the Studio window is hidden,
// which it nearly always is while another app is being shown, and the file comes out frozen or empty. A Web Worker
// timer keeps going, and each tick pushes one frame by hand (captureStream(0) + track.requestFrame()).
export const FPS = 30;
const subs = new Set();
let worker = null;
export function onTick(fn) {
  if (!worker) {
    worker = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${Math.round(1000 / FPS)});`], { type: "text/javascript" })));
    worker.onmessage = () => { for (const f of [...subs]) f(); };
  }
  subs.add(fn);
  return () => subs.delete(fn);
}
// setTimeout is slowed to once a minute in a window that has been hidden for a while. This is not.
export function sleep(ms) {
  return new Promise((done) => {
    const end = performance.now() + ms;
    const off = onTick(() => { if (performance.now() >= end) { off(); done(); } });
  });
}
