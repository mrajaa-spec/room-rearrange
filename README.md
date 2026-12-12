# Room Rearrange

Photograph a room on your phone, let on-device AI find the furniture, then drag things around to try a new layout, at real size.

**Live preview:** https://mrajaa-spec.github.io/room-rearrange/

## What it does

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
```

The demo room is rendered from known geometry so tests can check measurement accuracy (all items within 10% of true size) without downloading models.

## Limits

- Single-photo 2.5D: items can't be rotated (only mirrored), and hidden parts of a room can't be shown.
- The camera must be on HTTPS for the in-app camera and tilt sensor (GitHub Pages is).
