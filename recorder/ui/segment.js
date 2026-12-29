// Finds the person in a picture, on this computer. The library and the model sit in vendor/mediapipe, so it works
// offline and no picture ever leaves the computer.
const DIR = new URL("../vendor/mediapipe/", import.meta.url).href;
let lib = null;
async function make(model, delegate) {
  lib ||= import(DIR + "vision_bundle.mjs");
  const { ImageSegmenter } = await lib;
  return ImageSegmenter.createFromOptions(
    { wasmLoaderPath: DIR + "vision_wasm_internal.js", wasmBinaryPath: DIR + "vision_wasm_internal.wasm" },
    { baseOptions: { modelAssetPath: DIR + model, delegate }, runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false });
}
// The small model runs on the CPU first: measured faster there than on the graphics card, which has to wait to read
// every mask back.
export async function smallModel() {
  try { return await make("selfie_segmenter.tflite", "CPU"); } catch { return make("selfie_segmenter.tflite", "GPU"); }
}
// The bigger model (optional file) also tells chairs and plants from the person. Graphics card first for this one.
export async function bestModel() {
  const big = "selfie_multiclass_256x256.tflite";
  let there = false;
  try { there = (await fetch(DIR + big, { method: "HEAD" })).ok; } catch { /* use the small one */ }
  if (there) {
    for (const d of ["GPU", "CPU"]) try { return { seg: await make(big, d), many: true }; } catch { /* next */ }
  }
  return { seg: await smallModel(), many: false };
}
