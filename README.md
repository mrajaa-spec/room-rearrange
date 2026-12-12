# Room Rearrange

Photograph a room on your phone, let on-device AI find the furniture, then drag things around to try a new layout, at real size.

**Live preview:** https://mrajaa-spec.github.io/room-rearrange/

## 3D mode (cloud reconstruction)

- **Record** a guided walk-around video in the app (≤1080p, ≤3 min) or pick an existing video.
- It's uploaded to **KIRI Engine**, which builds a photoreal **3D Gaussian-splat** scan (usually 10–30 min). Jobs are tracked on the home screen; you can close the app meanwhile.
- The app then finds the **floor, walls and ceiling** (RANSAC), levels the scan, sets **real-world scale** (ceiling height, a measured length, or an item's known width), and splits out every piece of furniture as its own movable 3D object (voxel clustering + minimum-area footprints).
- **Edit in 3D**: drag on the floor, rotate (buttons or two-finger twist), collisions with oriented footprints and walls, gravity and stacking, add true-size boxes, measure anything, dollhouse/top/eye-level views. Floor under moved furniture is repainted from the surrounding floor.
- You can also open any splat file you already have (`.ply`, `.spz`, `.splat`, `.ksplat`, `.sog`, or a `.zip` containing one), e.g. exported from the KIRI, Scaniverse or Polycam apps. No key needed for that.

**Key needed:** a KIRI Engine API key (Settings → KIRI Engine API key). New accounts get 10 free scans; after that it's $1/scan (credits are bought in a 500-credit minimum). The key stays on your device.
If KIRI's API blocks browser calls (CORS), deploy `proxy/kiri-proxy.js` as a free Cloudflare Worker and put its URL in Settings.

## 2D mode (single photos)



- **Guided capture**: up to 4 photos per room (one per wall) with a live level so the phone's tilt is recorded. Or upload photos from the gallery (EXIF focal length is used).
- **Finds movable items**: Grounding DINO (open-vocabulary detector) + SegFormer-B2 ADE20K (floor, walls, furniture classes) + SlimSAM for crisp cut-outs. "Select missed" lets you tap anything the detector skipped.
- **Measures**: a pinhole camera model over the floor plane. Camera tilt comes from the phone's sensors (in-app capture) or from Metric3D v2 metric depth (uploaded photos); scale from phone height, a known length, or a known item width. Every item gets W × D × H in cm.
- **Rearranges with physics**: items slide on the floor with perspective-correct scaling, collide with each other and the room's edges, can be lifted onto other furniture (gravity, stacking, things on a table move with it), and show live gap distances while you drag.
- **Fills the hole** an item leaves behind: instant local fill, then LaMa (big-hole inpainting model) repaints it in Best mode.
- **Add true-size boxes** for furniture you're thinking of buying (sofa, bed, table presets or custom).
- Rooms are saved on the device (IndexedDB); export/share the new layout as an image.

All AI runs in the browser (WebGPU where available, WASM otherwise). **No API keys are needed.** Models download from Hugging Face the first time (~600 MB in Best mode, ~70 MB in Fast) and are cached by the browser.

## Develop

```bash
npm install
npm run dev      # https not required on localhost
npm run build
npm test         # phone-viewport end-to-end test on the synthetic demo room (needs Chrome)
node tests/analyze.test.mjs   # 3D segmentation accuracy on a synthetic splat scan
node tests/run3d.mjs          # 3D editor end-to-end on a phone viewport
```

The demo room is rendered from known geometry so tests can check measurement accuracy (all items within 10% of true size) without downloading models.

## Limits

- 2D mode: items can't be rotated (only mirrored), and hidden parts of a room can't be shown. Use 3D mode for that.
- The camera must be on HTTPS for the in-app camera and tilt sensor (GitHub Pages is).
