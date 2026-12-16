# Room Rearrange

Take a photo of a room on your phone and the app turns it into a 3D copy of that room, built from your own picture. Move and turn the furniture, look around, view it from above, and measure anything at real size.

**Live:** https://mrajaa-spec.github.io/room-rearrange/

## How it works

- **Your photo is the room.** The floor and walls are rebuilt in 3D from the photo (the floor/wall edge gives each wall's position; corners hidden behind furniture are recovered by intersecting the neighbouring walls) and the photo is projected back onto them. From the original viewpoint the 3D view reproduces the photo pixel for pixel (tested: mean difference under 1/255).
- **Furniture becomes 3D cut-outs.** On-device AI (Grounding DINO, SegFormer-B2 ADE20K, SlimSAM) finds each item; its pixels are pushed onto its measured shape, refined by a Depth Anything V2 depth map, so it has real relief and correct parallax when you look around.
- **Move, turn, stack.** Drag items across the floor, turn them 90°, lift them onto other furniture. Collisions, gravity and the room's real walls keep the layout physical. Pictures slide along their wall.
- **What was behind it.** The floor and wall behind a moved item are filled in (fast fill, or LaMa in Best mode), and furniture that was partly hidden behind another item is completed from its own colours.
- **Views.** Photo view, drag to look around (the camera stays inside the room), and a measured plan "From above" with sizes and gaps.
- **Measures.** Camera tilt comes from the phone's sensors (in-app camera) or Metric3D v2 (uploads); scale from phone height, a known length or a known item width. Every item gets W × D × H, and the measure tool works between any two points in 3D.
- **Sample room** to try without a camera: a real living-room photo ("IMG_0186" by Caz and Craig Makepeace, [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/), via Open Images, https://www.flickr.com/photos/teammakepeace/5243275759). Its masks are made by `tools/make-demo.py`.
- Add true-size boxes for furniture you are thinking of buying. Rooms are saved on the device; export the new layout as an image.

All AI runs in the browser (WebGPU where available, WASM otherwise). **No API keys are needed.** Models download from Hugging Face the first time and are cached by the browser. Your photos never leave your device.

## Optional upgrade: walk-around scan

- **Record** a guided walk-around video in the app (≤1080p, ≤3 min) or pick an existing video.
- It's uploaded to **KIRI Engine**, which builds a photoreal **3D Gaussian-splat** scan (usually 10–30 min). Jobs are tracked on the home screen; you can close the app meanwhile.
- The app then finds the **floor, walls and ceiling** (RANSAC), levels the scan, sets **real-world scale** (ceiling height, a measured length, or an item's known width), and splits out every piece of furniture as its own movable 3D object (voxel clustering + minimum-area footprints).
- **Edit in 3D**: drag on the floor, rotate (buttons or two-finger twist), collisions with oriented footprints and walls, gravity and stacking, add true-size boxes, measure anything, dollhouse/top/eye-level views. Floor under moved furniture is repainted from the surrounding floor.
- You can also open any splat file you already have (`.ply`, `.spz`, `.splat`, `.ksplat`, `.sog`, or a `.zip` containing one), e.g. exported from the KIRI, Scaniverse or Polycam apps. No key needed for that.

**Key needed:** a KIRI Engine API key (Settings → KIRI Engine API key). New accounts get 10 free scans; after that it's $1/scan (credits are bought in a 500-credit minimum). The key stays on your device.
If KIRI's API blocks browser calls (CORS), deploy `proxy/kiri-proxy.js` as a free Cloudflare Worker and put its URL in Settings.

## Develop

```bash
npm install
npm run dev      # https not required on localhost
npm run build
npm test         # phone-viewport end-to-end test: sample room + synthetic room with known sizes (needs Chrome)
node tests/analyze.test.mjs   # 3D segmentation accuracy on a synthetic splat scan
node tests/run3d.mjs          # scan editor end-to-end on a phone viewport
```

The synthetic room is rendered from known geometry so tests can check wall positions and item sizes against the truth without downloading models. The tests reach it through hidden buttons (`#btn-demo`, `#btn-demo3d`).

## Limits

- One photo only shows one side of things: the back of a turned item is a mirrored guess, and the area outside the photo's frame is a dimmed continuation. A walk-around scan has no such limit.
- The fast fill behind moved furniture is approximate; Best mode (LaMa) is cleaner.
- The camera must be on HTTPS for the in-app camera and tilt sensor (GitHub Pages is).
