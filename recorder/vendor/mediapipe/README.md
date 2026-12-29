# vendor/mediapipe

Finds the person in the picture, so the room behind can be blurred (`../../ui/segment.js`). It is kept here so blur works
offline and no picture leaves the computer. Sources and licences: `../../THIRD_PARTY.md`.

- `vision_bundle.mjs`, `vision_wasm_internal.js`, `vision_wasm_internal.wasm`: `@mediapipe/tasks-vision` 0.10.14, unchanged.
- `selfie_segmenter.tflite`: float16, 256 by 256.
  sha256 `191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b`.
- `selfie_multiclass_256x256.tflite`: optional, not in the repo. The teleprompter uses it when it is here.
