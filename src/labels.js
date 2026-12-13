// Furniture vocabulary, size priors (metres) and ADE20K class handling.

// Prompt list for the open-vocabulary detector (Grounding DINO).
export const DETECT_PROMPTS = [
  'sofa', 'armchair', 'chair', 'stool', 'ottoman', 'bench', 'bed', 'coffee table', 'dining table',
  'side table', 'desk', 'dresser', 'cabinet', 'bookshelf', 'tv stand', 'floor lamp', 'table lamp',
  'potted plant', 'rug', 'television', 'speaker', 'basket', 'box', 'vase', 'cushion',
];

// ADE20K labels treated as movable furniture/items -> normalized name.
export const ADE_MOVABLE = {
  bed: 'bed', 'cabinet': 'cabinet', 'sofa': 'sofa', 'chair': 'chair', 'armchair': 'armchair',
  'table': 'table', 'desk': 'desk', 'lamp': 'lamp', 'chest of drawers': 'dresser', 'wardrobe': 'wardrobe',
  'bookcase': 'bookshelf', 'shelf': 'shelf', 'coffee table': 'coffee table', 'swivel chair': 'chair',
  'ottoman': 'ottoman', 'stool': 'stool', 'bench': 'bench', 'plant': 'potted plant', 'flowerpot': 'potted plant',
  'pot': 'potted plant', 'vase': 'vase', 'basket': 'basket', 'box': 'box', 'television receiver': 'television',
  'crt screen': 'television', 'monitor': 'monitor', 'computer': 'computer', 'fan': 'fan', 'radiator': 'radiator',
  'cushion': 'cushion', 'pillow': 'cushion', 'rug': 'rug', 'kitchen island': 'kitchen island', 'buffet': 'sideboard',
  'piano': 'piano', 'trade name': null,
};
export const ADE_FLOOR = new Set(['floor', 'rug', 'carpet']);
export const ADE_WALL = new Set(['wall', 'door', 'window', 'windowpane', 'curtain', 'blind', 'painting', 'mirror', 'fireplace', 'column']);

// Footprint depth prior (m) and typical height (m) for scale sanity checks.
export const PRIORS = {
  sofa: { d: 0.92, h: 0.85 }, armchair: { d: 0.85, h: 0.9 }, chair: { d: 0.55, h: 0.88 }, stool: { d: 0.4, h: 0.6 },
  ottoman: { d: 0.55, h: 0.42 }, bench: { d: 0.4, h: 0.45 }, bed: { d: 2.0, h: 0.6 }, 'coffee table': { d: 0.6, h: 0.45 },
  'dining table': { d: 0.9, h: 0.75 }, table: { d: 0.8, h: 0.75 }, 'side table': { d: 0.45, h: 0.55 }, desk: { d: 0.65, h: 0.75 },
  dresser: { d: 0.5, h: 0.85 }, cabinet: { d: 0.45, h: 0.9 }, wardrobe: { d: 0.6, h: 2.0 }, bookshelf: { d: 0.32, h: 1.8 },
  shelf: { d: 0.32, h: 1.2 }, 'tv stand': { d: 0.45, h: 0.5 }, sideboard: { d: 0.45, h: 0.8 }, 'floor lamp': { d: 0.35, h: 1.6 },
  lamp: { d: 0.35, h: 0.6 }, 'table lamp': { d: 0.3, h: 0.5 }, 'potted plant': { d: 0.45, h: 0.8 }, rug: { d: 2.0, h: 0.01 },
  television: { d: 0.25, h: 0.7 }, speaker: { d: 0.3, h: 0.9 }, basket: { d: 0.4, h: 0.4 }, box: { d: 0.4, h: 0.4 },
  vase: { d: 0.2, h: 0.35 }, cushion: { d: 0.2, h: 0.45 }, piano: { d: 0.6, h: 1.25 }, 'kitchen island': { d: 0.9, h: 0.9 },
};

export function normalizeLabel(label) {
  const l = String(label || '').toLowerCase().replace(/\.$/, '').trim();
  if (!l) return 'item';
  // Grounding DINO can return merged phrases like "coffee table side table"; keep the first known one.
  for (const p of DETECT_PROMPTS) if (l === p) return p;
  if (/\btable\b/.test(l) && !/(coffee|dining|side) table/.test(l)) return 'table';
  for (const p of [...DETECT_PROMPTS].sort((a, b) => b.length - a.length)) if (l.includes(p)) return p;
  if (/\btable\b/.test(l)) return 'table';
  return l.split(' ').slice(0, 2).join(' ');
}

export function depthPrior(label, width) {
  const p = PRIORS[label];
  if (p) return Math.min(p.d, Math.max(0.15, width * 1.2));
  return Math.max(0.2, Math.min(0.6, width * 0.6));
}

// Presets for "add furniture" boxes (cm): W × D × H
export const ADD_PRESETS = [
  { name: 'Sofa (3-seat)', w: 210, d: 92, h: 85, color: '#7a8ca3' },
  { name: 'Armchair', w: 85, d: 85, h: 90, color: '#a3887a' },
  { name: 'Coffee table', w: 110, d: 60, h: 45, color: '#9c7b5a' },
  { name: 'Dining table', w: 160, d: 90, h: 75, color: '#8d6e4f' },
  { name: 'Queen bed', w: 160, d: 210, h: 55, color: '#b7b2a8' },
  { name: 'Bookshelf', w: 80, d: 30, h: 180, color: '#6e5a48' },
  { name: 'Desk', w: 120, d: 60, h: 75, color: '#8a7560' },
  { name: 'TV stand', w: 160, d: 40, h: 50, color: '#5a5a5a' },
  { name: 'Rug', w: 200, d: 300, h: 1, color: '#c9b79c' },
];
