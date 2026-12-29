# Files from other people

Everything else in this folder was written for Studio, including the icons drawn in `ui/core.js`, `assets/mark.svg` and
`studio.ico`.

| Files | What | Source | Licence | Changed? |
|---|---|---|---|---|
| `assets/fonts/DMSans.ttf` | DM Sans, variable font | `ofl/dmsans` in https://github.com/google/fonts | SIL Open Font License 1.1, `assets/fonts/DMSans-OFL.txt` | No, byte for byte |
| `assets/fonts/DMSerifDisplay-Regular.ttf` | DM Serif Display | `ofl/dmserifdisplay` in https://github.com/google/fonts | SIL Open Font License 1.1, `assets/fonts/DMSerifDisplay-OFL.txt` | No, byte for byte |
| `vendor/mediapipe/vision_bundle.mjs`, `vision_wasm_internal.js`, `vision_wasm_internal.wasm` | MediaPipe Tasks Vision 0.10.14 | npm package `@mediapipe/tasks-vision`, https://github.com/google-ai-edge/mediapipe | Apache License 2.0, `vendor/mediapipe/LICENSE` | No |
| `vendor/mediapipe/selfie_segmenter.tflite` | MediaPipe selfie segmentation model | `storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/` | Apache License 2.0, stated in Google's model card "MediaPipe Selfie Segmentation" | No |

Not included: `selfie_multiclass_256x256.tflite`, an optional bigger model that also tells chairs and plants from the person.
The teleprompter uses it when it is in `vendor/mediapipe`. Its licence has not been confirmed, so check that before you
pass the file on.
