"""Builds the real-photo demo room in public/demo from a CC BY 2.0 photo (see CREDIT).

Usage: python3 tools/make-demo.py path/to/2e3ff32cd2fe4db9.jpg
The photo is Open Images validation image 2e3ff32cd2fe4db9. The cut-outs are made here with
colour thresholds inside hand-drawn regions, standing in for what the in-app AI models do.
"""
import json, sys
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi

CREDIT = 'Photo: "IMG_0186" by Caz and Craig Makepeace, CC BY 2.0 (flickr.com/photos/teammakepeace/5243275759)'
src = Image.open(sys.argv[1]).convert('RGB')
W, H = src.size
rgb = np.asarray(src).astype(np.float32) / 255
hsv = np.asarray(src.convert('HSV')).astype(np.float32) / 255
hue, sat, val = hsv[..., 0] * 360, hsv[..., 1], hsv[..., 2]

def poly(pts):
    m = Image.new('L', (W, H), 0); ImageDraw.Draw(m).polygon(pts, fill=1); return np.asarray(m).astype(bool)

def clean(m, close=3, open_=1):
    m = ndi.binary_closing(m, iterations=close)
    if open_: m = ndi.binary_opening(m, iterations=open_)
    lab, n = ndi.label(m)
    if n > 1: m = lab == (1 + np.argmax(ndi.sum(m, lab, range(1, n + 1))))
    return ndi.binary_fill_holes(m)

red = ((hue < 18) | (hue > 340)) & (sat > 0.55) & (val > 0.35)
blue = (hue > 200) & (hue < 250) & (sat > 0.45)
ottoman = clean(red & poly([(420, 470), (690, 470), (690, 650), (420, 650)]))
sofa = clean((blue | (red & poly([(275, 360), (415, 360), (415, 495), (275, 495)]))) & poly([(195, 335), (740, 335), (740, 580), (195, 580)]) & ~ottoman)
plant_region = poly([(0, 252), (208, 252), (208, 362), (166, 362), (166, 566), (70, 566), (70, 362), (0, 345)])
plant = clean(((val < 0.6) | (sat > 0.22)) & plant_region, close=2)
picture = poly([(574, 267), (636, 267), (636, 331), (574, 331)])
rug = poly([(255, 583), (718, 518), (947, 633), (452, 768), (332, 768)]) & ~ndi.binary_dilation(ottoman, iterations=2) & ~ndi.binary_dilation(sofa, iterations=2)
items = [('rug', rug), ('sofa', sofa), ('ottoman', ottoman), ('potted plant', plant), ('painting', picture)]

floor = poly([(22, 530), (700, 438), (1024, 592), (1024, 768), (0, 768), (0, 715)])
for _, m in items: floor &= ~ndi.binary_dilation(m, iterations=3)

lab = np.zeros((H, W), np.uint8)
lab[floor] = 255
for i, (_, m) in enumerate(items): lab[m] = i + 1
out = 'public/demo/'
src.save(out + 'room.jpg', quality=90)
Image.fromarray(lab).save(out + 'masks.png')
json.dump({'credit': CREDIT, 'name': 'Sample living room', 'camera': {'f': 650, 'h': 1.4, 'pitch': 8.7, 'roll': 0}, 'items': [n for n, _ in items]}, open(out + 'room.json', 'w'), indent=1)
ov = rgb.copy()
cols = [(1, 1, 0), (0, 1, 1), (0, 1, 0), (1, 0, 1), (1, .5, 0)]
for (n, m), c in zip(items, cols): ov[m] = ov[m] * 0.45 + np.array(c) * 0.55
ov[floor] = ov[floor] * 0.7 + np.array([0, 0, 1]) * 0.3
if len(sys.argv) > 2:  # optional: a colour overlay to check the masks by eye
    Image.fromarray((ov * 255).astype(np.uint8)).save(sys.argv[2], quality=85)
print({n: int(m.sum()) for n, m in items})
