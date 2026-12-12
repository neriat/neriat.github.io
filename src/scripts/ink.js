/**
 * Ink: drops of fountain-pen ink landing on warm paper and bleeding into the
 * fibres. Background layer for a typewriter-themed page.
 *
 * Contract: initInk(canvas, options?) -> { destroy(), drop(x, y, size?) }
 *
 * How a blot is made
 * - Shape: ink wicks through paper whose permeability varies from place to
 *   place, so each blot is an arrival-time field. A seeded, lumpy,
 *   anisotropic speed field (lobes, fibre direction) is laid on a coarse grid
 *   and a 16-neighbour Dijkstra front is run out from the drop's splash
 *   footprint plus a few satellite spatters and a short spatter tail. The
 *   time at which the front reaches a cell, normalised so the main stain ends
 *   at 1, is the blot.
 * - Texture: per device pixel the field is upsampled and roughened with fine
 *   noise, and a mask of real stroked paper fibres lets ink run a little
 *   further along fibres (feathered edge) and sit darker in them.
 * - Time: the front advances along an ease-out curve; wet ink is dark and
 *   concentrated at the core, then dries to a pale wash with a darker
 *   coffee-ring rim. Live blots are re-shaded per frame into their own
 *   ImageData; dried blots are kept as offscreen bitmaps and only blitted.
 *
 * - Seep: a resting mouse/pen grows a stain from a pinpoint (its own field,
 *   with a tiny source, whose satellites only appear as the front reaches
 *   them) for as long as it rests; moving on freezes and dries it.
 *
 * drop(x, y) takes viewport (client) coordinates, like a pointer event; the
 * stain is stored in document coordinates and scrolls with the page.
 */

const DEFAULT_IGNORE =
  'a, button, input, textarea, select, label, summary, [role="tab"], [contenteditable], [data-ink-ignore]';
const DEFAULT_AVOID = 'h1, h2, h3, p, li, a, button, textarea, pre, label, [data-ink-avoid]';

const DEFAULTS = {
  color: '#1f1b16', // ink colour
  opacity: 0.09, // dried wash scale (0.13 = body ~0.09, core and rim ~0.16)
  maxStains: 10, // oldest fades out when exceeded
  intro: true, // drops on load, placed clear of text
  introDelays: [900, 2400], // ms, one drop per entry
  size: null, // base stain radius in CSS px; null = from viewport
  interactive: true, // seep under a resting pointer, drop on click / tap
  seep: true, // resting mouse/pen soaks a stain into the paper
  restDelay: 350, // ms the pointer must stay within 10px before it seeps
  seepDuration: 8000, // ms for a seep to reach full size
  ambient: 'auto', // 'auto' (only without hover) | true | false
  ambientInterval: [9000, 14000], // ms between ambient drops
  ignore: DEFAULT_IGNORE, // targets that never receive ink from the pointer
  avoid: DEFAULT_AVOID, // text that intro and ambient drops keep clear of
  reducedMotion: 'auto', // 'auto' | true | false
  maxDpr: 2,
  seed: null, // number for repeatable blots; null = random
};

const IMPACT_MS = 150;
const DRY_TAIL_MS = 1300;
const FADE_MS = 600;
const RESIZE_DEBOUNCE_MS = 150;
const MAX_BITMAP_PX = 1_000_000;

/* ------------------------------------------------------------------ noise */

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x, y, s) {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ s;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// Smooth value noise in [0, 1].
function vnoise(x, y, s) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, s);
  const b = hash2(xi + 1, yi, s);
  const c = hash2(xi, yi + 1, s);
  const d = hash2(xi + 1, yi + 1, s);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

function fbm(x, y, s, oct) {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  for (let i = 0; i < oct; i++) {
    sum += amp * vnoise(x, y, s + i * 1013);
    norm += amp;
    // rotate between octaves so lattice axes never line up
    const nx = (x * 0.8 - y * 0.6) * 2.03 + 17.1;
    y = (x * 0.6 + y * 0.8) * 2.03 - 9.7;
    x = nx;
    amp *= 0.5;
  }
  return sum / norm;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOutCubic = (x) => 1 - (1 - x) ** 3;
const smooth = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

function parseColor(hex) {
  let h = String(hex).trim().replace('#', '');
  if (h.length === 3) h = h.replace(/./g, '$&$&');
  const n = parseInt(h.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [31, 27, 22];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/* ------------------------------------------------------------ blot field */

const NB = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
  [1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1],
];

/**
 * Arrival-time field on a coarse grid. Returns normalised arrival `a` per
 * cell (0 = splash, 1 = final edge of whichever source got there first).
 */
function growField(R, rng, seed, seep) {
  const cell = Math.max(1.4, R / 38);
  const E = R * 2.9; // half extent in CSS px
  const n = Math.ceil((2 * E) / cell) + 1;
  const N = n * n;

  // Speed field: lognormal permeability (lobes + mid-scale), polar lobes,
  // and directional preference along the paper's machine direction.
  const speed = new Float32Array(N);
  const lobeScale = R * (0.5 + rng() * 0.25);
  const midScale = R * 0.17;
  const harmonics = [];
  for (let k = 2; k <= 7; k++) {
    harmonics.push([k, (rng() - 0.5) * (1.2 / k), rng() * Math.PI * 2]);
  }
  const rot = rng() * Math.PI * 2;
  const rc = Math.cos(rot);
  const rs = Math.sin(rot);
  const s1 = seed ^ 0x9e37;
  const s2 = seed ^ 0x51ed;
  for (let gy = 0; gy < n; gy++) {
    const y = gy * cell - E;
    for (let gx = 0; gx < n; gx++) {
      const x = gx * cell - E;
      const r = Math.hypot(x, y);
      const th = Math.atan2(y, x);
      let polar = 0;
      for (let i = 0; i < harmonics.length; i++) {
        const h = harmonics[i];
        polar += h[1] * Math.cos(h[0] * th + h[2]);
      }
      const rx = x * rc - y * rs;
      const ry = x * rs + y * rc;
      const lobe = fbm(rx / lobeScale, ry / lobeScale, s1, 3);
      const mid = vnoise((ry - rx * 0.4) / midScale, (rx + ry * 0.4) / midScale, s2);
      const g = Math.min(1, r / (R * 0.35));
      speed[gy * n + gx] =
        Math.exp(1.9 * (lobe - 0.5) + 0.9 * (mid - 0.5) + 0.9 * (hash2(gx, gy, s2 ^ 0x77) - 0.5)) *
        Math.max(0.3, 1 + polar * g * 1.1);
    }
  }

  const fibreAngle = rng() * Math.PI;
  const aniso = 0.18 + rng() * 0.2;
  const stepLen = new Float32Array(NB.length);
  const stepDir = new Float32Array(NB.length);
  for (let i = 0; i < NB.length; i++) {
    const [dx, dy] = NB[i];
    stepLen[i] = Math.hypot(dx, dy) * cell;
    const c = Math.cos(Math.atan2(dy, dx) - fibreAngle);
    stepDir[i] = 1 / (1 + aniso * c * c);
  }

  // Calibrate Tmax so the main stain's mean radius lands near R.
  let meanSpeed = 0;
  let cnt = 0;
  for (let i = 0; i < N; i += 7) {
    meanSpeed += speed[i];
    cnt++;
  }
  meanSpeed /= cnt;
  // A seep starts from a pinpoint under the pen; a drop from a splash.
  const r0 = seep ? R * (0.045 + rng() * 0.02) : R * (0.26 + rng() * 0.06);
  const Tmax = ((R - r0) / meanSpeed) * 1.08;

  // Sources: [cx, cy, Ti] in CSS px; source 0 is the splash footprint.
  const sources = [[0, 0, 0]];
  const dist = new Float32Array(N).fill(Infinity);
  const label = new Uint8Array(N);

  const heap = { k: new Float32Array(N * 2), v: new Int32Array(N * 2), n: 0 };
  const push = (key, val) => {
    if (heap.n >= heap.k.length) {
      const k = new Float32Array(heap.k.length * 2);
      const v = new Int32Array(heap.v.length * 2);
      k.set(heap.k);
      v.set(heap.v);
      heap.k = k;
      heap.v = v;
    }
    let i = heap.n++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap.k[p] <= key) break;
      heap.k[i] = heap.k[p];
      heap.v[i] = heap.v[p];
      i = p;
    }
    heap.k[i] = key;
    heap.v[i] = val;
  };
  const pop = () => {
    const topV = heap.v[0];
    const lastK = heap.k[--heap.n];
    const lastV = heap.v[heap.n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= heap.n) break;
      if (c + 1 < heap.n && heap.k[c + 1] < heap.k[c]) c++;
      if (heap.k[c] >= lastK) break;
      heap.k[i] = heap.k[c];
      heap.v[i] = heap.v[c];
      i = c;
    }
    heap.k[i] = lastK;
    heap.v[i] = lastV;
    return topV;
  };
  const seedCell = (x, y, t, lab) => {
    const gx = Math.round((x + E) / cell);
    const gy = Math.round((y + E) / cell);
    if (gx < 2 || gy < 2 || gx >= n - 2 || gy >= n - 2) return;
    const i = gy * n + gx;
    if (t < dist[i]) {
      dist[i] = t;
      label[i] = lab;
      push(t, i);
    }
  };

  // Splash footprint: a lobed disc, slightly uneven in time.
  const fp = [];
  for (let k = 2; k <= 6; k++) fp.push([k, rng() * 0.16 / (k * 0.5), rng() * 6.283]);
  for (let gy = 0; gy < n; gy++) {
    const y = gy * cell - E;
    if (Math.abs(y) > r0 * 1.6) continue;
    for (let gx = 0; gx < n; gx++) {
      const x = gx * cell - E;
      const r = Math.hypot(x, y);
      const th = Math.atan2(y, x);
      let m = 1;
      for (const [k, a, p] of fp) m += a * Math.cos(k * th + p);
      if (r < r0 * m) seedCell(x, y, (r / (r0 * m)) * Tmax * 0.04, 0);
    }
  }

  // Spatter thrown on impact, biased to one side (the drop fell at an angle).
  // A seep has no impact: only a few nearby fibre clusters that the front
  // wicks into late (they appear as it arrives, see normalisation below).
  const bias = rng() * Math.PI * 2;
  const nSat = seep ? 1 + Math.floor(rng() * 4) : 3 + Math.floor(rng() * 6);
  for (let i = 0; i < nSat && sources.length < 250; i++) {
    const wide = rng() < 0.3;
    const th = bias + (rng() - 0.5) * (wide ? 5.5 : 1.9);
    const d = R * (seep ? 0.92 + rng() * 0.35 : 0.95 + rng() * rng() * 1.15);
    const reach = seep ? 0.03 + rng() * 0.06 : 0.035 + rng() * rng() * 0.17;
    sources.push([Math.cos(th) * d, Math.sin(th) * d, Tmax * (1 - reach)]);
  }
  // A tapering tail of beads along the throw direction.
  if (!seep && rng() < 0.7) {
    const len = R * (0.45 + rng() * 0.6);
    const beads = 3 + Math.floor(rng() * 4);
    const th = bias + (rng() - 0.5) * 0.5;
    for (let b = 0; b < beads; b++) {
      const u = b / (beads - 1);
      const d = R * 0.9 + len * u;
      const reach = 0.13 * (1 - u) + 0.035;
      const jitter = (rng() - 0.5) * R * 0.08;
      sources.push([
        Math.cos(th) * d - Math.sin(th) * jitter,
        Math.sin(th) * d + Math.cos(th) * jitter,
        Tmax * (1 - reach),
      ]);
    }
  }
  // Fine mist: tiny specks.
  const nMist = seep ? 0 : Math.floor(rng() * 7);
  for (let i = 0; i < nMist; i++) {
    const th = bias + (rng() - 0.5) * 3.2;
    const d = R * (1.2 + rng() * 0.95);
    sources.push([Math.cos(th) * d, Math.sin(th) * d, Tmax * (1 - 0.02 - rng() * 0.02)]);
  }
  for (let s = 1; s < sources.length; s++) {
    seedCell(sources[s][0], sources[s][1], sources[s][2], s);
  }

  const limit = Tmax * 1.2;
  while (heap.n > 0) {
    const key = heap.k[0];
    const i = pop();
    if (key > dist[i]) continue;
    if (key > limit) break;
    const gx = i % n;
    const gy = (i - gx) / n;
    const si = speed[i];
    const lab = label[i];
    for (let k = 0; k < 16; k++) {
      const nx = gx + NB[k][0];
      const ny = gy + NB[k][1];
      if (nx < 0 || ny < 0 || nx >= n || ny >= n) continue;
      const j = ny * n + nx;
      const t = key + (stepLen[k] * 2 * stepDir[k]) / (si + speed[j]);
      if (t < dist[j]) {
        dist[j] = t;
        label[j] = lab;
        push(t, j);
      }
    }
  }

  const a = new Float32Array(N);
  let minX = n, minY = n, maxX = 0, maxY = 0;
  for (let i = 0; i < N; i++) {
    const t = dist[i];
    if (!(t <= limit)) {
      a[i] = 9;
      continue;
    }
    const Ti = sources[label[i]][2];
    // Drop satellites start at impact (own clock); seep satellites appear
    // only when the spreading front gets near them (shared clock).
    a[i] = label[i] === 0 || seep ? t / Tmax : (t - Ti) / (Tmax - Ti);
    if (a[i] < 1.15) {
      const gx = i % n;
      const gy = (i - gx) / n;
      if (gx < minX) minX = gx;
      if (gx > maxX) maxX = gx;
      if (gy < minY) minY = gy;
      if (gy > maxY) maxY = gy;
    }
  }
  return { a, n, cell, E, minX, minY, maxX, maxY };
}

/** Stroke short, slightly curved paper fibres into an alpha mask. */
function fibreMask(pw, ph, scale, rng, R) {
  const c = document.createElement('canvas');
  c.width = pw;
  c.height = ph;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.scale(scale, scale);
  g.lineCap = 'round';
  const w = pw / scale;
  const h = ph / scale;
  const count = Math.round((w * h) / 55);
  const machine = rng() * Math.PI;
  for (let i = 0; i < count; i++) {
    const x = rng() * w;
    const y = rng() * h;
    const th = rng() < 0.45 ? machine + (rng() - 0.5) * 0.9 : rng() * Math.PI;
    const len = 3 + rng() * rng() * Math.min(18, R * 0.28);
    const bend = (rng() - 0.5) * len * 0.5;
    const dx = Math.cos(th) * len * 0.5;
    const dy = Math.sin(th) * len * 0.5;
    g.globalAlpha = 0.25 + rng() * 0.6;
    g.lineWidth = 0.3 + rng() * rng() * 0.8;
    g.strokeStyle = '#fff';
    g.beginPath();
    g.moveTo(x - dx, y - dy);
    g.quadraticCurveTo(x - dy * bend * 0.08, y + dx * bend * 0.08, x + dx, y + dy);
    g.stroke();
  }
  const data = g.getImageData(0, 0, pw, ph).data;
  const out = new Float32Array(pw * ph);
  for (let i = 0, j = 3; i < out.length; i++, j += 4) out[i] = data[j] / 255;
  return out;
}

const BINS = 48;
const BIN_MAX = 1.2;

/**
 * Build everything a blot needs: per-pixel arrival (A), tone multiplier (G),
 * fibre strength (F), the bitmap canvas and per-arrival bounding boxes.
 */
function buildBlot(R, seed, dpr, docX, docY, seep = false) {
  const rng = mulberry32(seed);
  const field = growField(R, rng, seed, seep);
  const { a, n, cell, E } = field;

  const pad = 2 * cell + 4;
  const x0 = field.minX * cell - E - pad;
  const y0 = field.minY * cell - E - pad;
  const w = (field.maxX - field.minX) * cell + pad * 2;
  const h = (field.maxY - field.minY) * cell + pad * 2;
  let scale = dpr;
  if (w * h * scale * scale > MAX_BITMAP_PX) scale = Math.sqrt(MAX_BITMAP_PX / (w * h));
  const pw = Math.max(1, Math.ceil(w * scale));
  const ph = Math.max(1, Math.ceil(h * scale));
  const P = pw * ph;

  const F = fibreMask(pw, ph, scale, rng, R);
  const A = new Float32Array(P);
  const G = new Float32Array(P);
  const gs = seed ^ 0x2545f491;
  const bx0 = new Int32Array(BINS).fill(pw);
  const by0 = new Int32Array(BINS).fill(ph);
  const bx1 = new Int32Array(BINS).fill(-1);
  const by1 = new Int32Array(BINS).fill(-1);

  const inv = 1 / scale;
  const rough = 0.05;
  for (let py = 0; py < ph; py++) {
    const ly = y0 + (py + 0.5) * inv; // relative to drop centre, CSS px
    const gyf = (ly + E) / cell;
    const gy = Math.floor(gyf);
    const fy = gyf - gy;
    const rowOut = gy < 0 || gy > n - 2;
    const dy = docY + ly;
    for (let px = 0; px < pw; px++) {
      const p = py * pw + px;
      const lx = x0 + (px + 0.5) * inv;
      const gxf = (lx + E) / cell;
      const gx = Math.floor(gxf);
      if (rowOut || gx < 0 || gx > n - 2) {
        A[p] = 9;
        continue;
      }
      const fx = gxf - gx;
      const i = gy * n + gx;
      const c00 = a[i];
      const c10 = a[i + 1];
      const c01 = a[i + n];
      const c11 = a[i + n + 1];
      const m = Math.min(c00, c10, c01, c11);
      if (m > 1.3) {
        A[p] = 9;
        continue;
      }
      let v;
      if (c00 > 3 || c10 > 3 || c01 > 3 || c11 > 3) v = m + 0.25;
      else {
        const top = c00 + (c10 - c00) * fx;
        const bot = c01 + (c11 - c01) * fx;
        v = top + (bot - top) * fy;
      }
      const dx = docX + lx;
      const n1 = vnoise(dx / 2.1, dy / 2.1, gs);
      const n2 = vnoise(dx / 7.5, dy / 7.5, gs ^ 77);
      const fib = F[p];
      // Rough edge, and fibres carry ink a little past it.
      const av = v + rough * (n1 - 0.5) + 0.07 * (n2 - 0.5) * v - fib * 0.04;
      A[p] = av;
      G[p] = 0.76 + 0.3 * n2 + 0.12 * n1 + fib * 0.12;
      if (av < BIN_MAX) {
        const b = Math.max(0, Math.floor((av / BIN_MAX) * BINS));
        if (px < bx0[b]) bx0[b] = px;
        if (px > bx1[b]) bx1[b] = px;
        if (py < by0[b]) by0[b] = py;
        if (py > by1[b]) by1[b] = py;
      }
    }
  }
  // Cumulative boxes: box[b] bounds every pixel with A below bin b's top.
  for (let b = 1; b < BINS; b++) {
    bx0[b] = Math.min(bx0[b], bx0[b - 1]);
    by0[b] = Math.min(by0[b], by0[b - 1]);
    bx1[b] = Math.max(bx1[b], bx1[b - 1]);
    by1[b] = Math.max(by1[b], by1[b - 1]);
  }

  const canvas = document.createElement('canvas');
  canvas.width = pw;
  canvas.height = ph;
  return {
    A, G, F, pw, ph, scale,
    ox: x0, oy: y0, w: pw / scale, h: ph / scale,
    boxes: { bx0, by0, bx1, by1 },
    canvas,
    ctx: canvas.getContext('2d'),
    img: null,
    spread: 2000 + rng() * 1600,
  };
}

/* --------------------------------------------------------------- shading */

const FRINGE = 0.06;
const WET_CEIL = 0.55;

/** Front, dryness and impact of a falling drop, t ms after it lands. */
function dropState(blot, t) {
  const impact = easeOutCubic(clamp01(t / IMPACT_MS));
  const a0 = 0.3;
  const spreadT = clamp01((t - 60) / blot.spread);
  return {
    f: a0 * impact + (1 - a0) * (1 - (1 - spreadT) ** 2.6),
    dry: smooth(blot.spread * 0.45, blot.spread + DRY_TAIL_MS, t),
    impact,
  };
}

/** Shade a blot with front f (normalised arrival), dryness 0..1, impact 0..1. */
function shade(blot, f, dry, impact, rgb, opacity) {
  const wet = 1 - dry;
  const k = opacity / 0.13;

  // Wet ink: a flat dark film, a touch heavier in the core and at the meniscus.
  const wetCore = 0.16 * impact;
  const wetFront = 0.4 * impact;
  // Dried: pale wash, a little darker in the core, coffee-ring rim.
  const wash = 0.085;
  const core = 0.05;
  const rim = 0.085 * dry;
  const rimW = 0.055;
  const edgeW = 0.012 + 0.012 * wet;
  const invRimW = 1 / rimW;
  // paper grain shows through as the ink dries, not while it is a wet film
  const gMix = 0.3 + 0.7 * dry;
  // dried peak stays a pale wash; wet ink never gets dark enough to bury text
  const ceil = 0.165 * k + wet * (WET_CEIL - 0.165 * k);

  const lim = f + FRINGE;
  const b = Math.min(BINS - 1, Math.floor((lim / BIN_MAX) * BINS));
  const { bx0, by0, bx1, by1 } = blot.boxes;
  if (bx1[b] < 0) return;
  const xa = bx0[b];
  const xb = bx1[b];
  const ya = by0[b];
  const yb = by1[b];
  const pw = blot.pw;
  if (!blot.img) blot.img = blot.ctx.createImageData(pw, blot.ph);
  const u32 = new Uint32Array(blot.img.data.buffer);
  const rgbBits = rgb[0] | (rgb[1] << 8) | (rgb[2] << 16);
  const { A, G, F } = blot;
  const invF = 1 / Math.max(f, 1e-3);
  const inv2E = 1 / (2 * edgeW);

  for (let y = ya; y <= yb; y++) {
    let p = y * pw + xa;
    for (let x = xa; x <= xb; x++, p++) {
      const av = A[p];
      if (av > lim) continue;
      const d = f - av; // > 0 inside the front
      let alpha;
      if (d > -edgeW) {
        let cov = (d + edgeW) * inv2E;
        if (cov > 1) cov = 1;
        cov = cov * cov * (3 - 2 * cov);
        let r = av * invF;
        if (r < 0) r = 0;
        else if (r > 1) r = 1;
        const ir = 1 - r;
        let rr = d * invRimW;
        rr = rr < 1 ? 1 - rr * rr : 0;
        // wet ink: a flat dark body, a touch heavier in the core and at the meniscus
        const wetTone = wetFront + wetCore * ir * ir + 0.08 * rr;
        const dryTone = wash + core * ir * ir + rim * rr * rr;
        alpha = (wetTone * wet + dryTone * dry) * cov;
        // fibres just past the edge drink a little ink
        if (cov < 1) alpha += F[p] * (1 - cov) * 0.05;
      } else {
        alpha = F[p] * (1 + d / FRINGE) * 0.05;
      }
      alpha *= (1 + (G[p] - 1) * gMix) * k;
      if (alpha > ceil) alpha = ceil;
      const a8 = alpha >= 1 ? 255 : (alpha * 255 + 0.5) | 0;
      u32[p] = (a8 << 24) | rgbBits;
    }
  }
  blot.ctx.putImageData(blot.img, 0, 0, xa, ya, xb - xa + 1, yb - ya + 1);
}

/* ------------------------------------------------------------------ main */

const SEEP_F0 = 0.05; // the wet dot a resting pen leaves at once
const SEEP_FADE_IN_MS = 250;
const SEEP_DRY_MS = 1600;
const FINISH_MS = 900; // a click on a seeping spot completes it this fast
const REST_RADIUS = 10;
const CANDIDATES = 24;

export function initInk(canvas, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const noop = { destroy() {}, drop() {} };
  if (!canvas || typeof window === 'undefined') return noop;
  const ctx = canvas.getContext('2d');
  if (!ctx) return noop;

  const rgb = parseColor(opts.color);
  const seedRng = mulberry32(
    Number.isFinite(opts.seed) ? opts.seed : (Math.random() * 2 ** 32) >>> 0,
  );
  const nextSeed = () => (seedRng() * 2 ** 32) >>> 0;

  const mm = (q) => (window.matchMedia ? window.matchMedia(q) : null);
  const mqReduce = mm('(prefers-reduced-motion: reduce)');
  const mqNoHover = mm('(hover: none)');
  const isReduced = () =>
    opts.reducedMotion === 'auto' ? !!(mqReduce && mqReduce.matches) : !!opts.reducedMotion;
  let reduced = isReduced();
  const ambientWanted = () =>
    !reduced &&
    (opts.ambient === 'auto' ? !!(mqNoHover && mqNoHover.matches) : !!opts.ambient);

  let vw = 0;
  let vh = 0;
  let dpr = 1;
  let raf = 0;
  let hidden = document.visibilityState === 'hidden';
  let hiddenAt = 0;
  let destroyed = false;
  let resizeTimer = 0;
  let ambientTimer = 0;
  let ambientDone = false;
  const introTimers = new Set();
  /**
   * kind: 'drop' | 'seep'
   * phase: 'drop' (falling, time-driven) | 'grow' (seeping under the pointer)
   *   | 'finish' (seep completed by a click) | 'dry' | 'done' (static bitmap)
   *   | 'fading' (evicted by the cap)
   */
  const stains = [];
  let seeping = null; // the stain growing under the resting pointer
  let rest = null; // { x, y, timer } where the pointer settled

  function measure() {
    // The viewport, not the element: a canvas with only `inset: 0` keeps its
    // intrinsic size, so size it explicitly.
    const de = document.documentElement;
    vw = Math.max(1, de.clientWidth || window.innerWidth);
    vh = Math.max(1, window.innerHeight || de.clientHeight);
    dpr = Math.min(opts.maxDpr, window.devicePixelRatio || 1);
    canvas.style.width = vw + 'px';
    canvas.style.height = vh + 'px';
    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);
  }

  function baseRadius() {
    if (opts.size) return opts.size;
    return Math.max(38, Math.min(88, Math.min(vw, vh * 1.3) * 0.075));
  }
  const randomRadius = () => baseRadius() * (0.8 + seedRng() * 0.4);

  const live = () => stains.some((s) => s.phase !== 'done');
  const kept = () => stains.filter((s) => s.phase !== 'fading').length;

  function bake(s) {
    const f = s.kind === 'seep' ? s.f : 1;
    shade(s.blot, f, 1, 1, rgb, opts.opacity);
    s.phase = 'done';
    if (s === seeping) seeping = null;
    // Release per-pixel fields; the bitmap stays.
    s.blot.A = s.blot.G = s.blot.F = s.blot.img = null;
  }

  function render(now) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sx = window.scrollX;
    const sy = window.scrollY;
    for (const s of stains) {
      const b = s.blot;
      const x = s.x - sx + b.ox;
      const y = s.y - sy + b.oy;
      if (x > vw || y > vh || x + b.w < 0 || y + b.h < 0) continue;
      let alpha = 1;
      if (s.phase === 'fading') alpha = 1 - easeOutCubic(clamp01((now - s.fadeStart) / FADE_MS));
      if (alpha <= 0) continue;
      ctx.globalAlpha = alpha;
      ctx.drawImage(b.canvas, x, y, b.w, b.h);
    }
    ctx.globalAlpha = 1;
  }

  function step(s, now) {
    const b = s.blot;
    const o = opts.opacity;
    switch (s.phase) {
      case 'drop': {
        const t = now - s.start;
        if (t >= b.spread + DRY_TAIL_MS) bake(s);
        else {
          const st = dropState(b, t);
          shade(b, st.f, st.dry, st.impact, rgb, o);
        }
        break;
      }
      case 'grow': {
        const u = (now - s.start) / opts.seepDuration;
        if (u >= 1) {
          // Fully soaked: stop feeding it and let it dry, so a pointer left
          // resting never keeps the loop alive.
          s.f = 1;
          s.phase = 'dry';
          s.dryStart = now;
          if (s === seeping) seeping = null;
        } else {
          s.f = SEEP_F0 + (1 - SEEP_F0) * (1 - (1 - u) ** 2.4);
        }
        const fadeIn = easeOutCubic(clamp01((now - s.start) / SEEP_FADE_IN_MS));
        shade(b, s.f, 0, fadeIn, rgb, o);
        break;
      }
      case 'finish': {
        const v = clamp01((now - s.finishStart) / FINISH_MS);
        s.f = s.fFrom + (1 - s.fFrom) * easeOutCubic(v);
        shade(b, s.f, 0, 1, rgb, o);
        if (v >= 1) {
          s.phase = 'dry';
          s.dryStart = now;
        }
        break;
      }
      case 'dry': {
        const d = (now - s.dryStart) / SEEP_DRY_MS;
        if (d >= 1) bake(s);
        else shade(b, s.f, smooth(0, 1, d), 1, rgb, o);
        break;
      }
      default:
        break;
    }
  }

  function frame(now) {
    raf = 0;
    if (destroyed) return;
    for (let i = stains.length - 1; i >= 0; i--) {
      const s = stains[i];
      if (s.phase === 'fading') {
        if (now - s.fadeStart >= FADE_MS) stains.splice(i, 1);
      } else step(s, now);
    }
    render(now);
    if (live() && !hidden) raf = requestAnimationFrame(frame);
  }

  function schedule() {
    if (!raf && !hidden && !destroyed) raf = requestAnimationFrame(frame);
  }

  function enforceCap(now) {
    let n = kept();
    for (const s of [...stains]) {
      if (n <= opts.maxStains) break;
      if (s.phase === 'fading') continue;
      if (reduced) stains.splice(stains.indexOf(s), 1);
      else {
        if (s.phase !== 'done') bake(s);
        s.phase = 'fading';
        s.fadeStart = now;
      }
      n--;
    }
  }

  function add(s, now) {
    stains.push(s);
    enforceCap(now);
  }

  function place(docX, docY, size, instant) {
    const R = size || randomRadius();
    const blot = buildBlot(R, nextSeed(), dpr, docX, docY);
    const now = performance.now();
    const s = { x: docX, y: docY, R, blot, kind: 'drop', phase: 'drop', start: now, f: 0 };
    add(s, now);
    if (instant) bake(s);
    if (instant && !live()) render(now);
    else schedule();
  }

  function drop(x, y, size) {
    if (destroyed || !Number.isFinite(x) || !Number.isFinite(y)) return;
    place(x + window.scrollX, y + window.scrollY, size, reduced);
  }

  /* seeping under a resting pointer */

  function startSeep(x, y) {
    const docX = x + window.scrollX;
    const docY = y + window.scrollY;
    // a nib bleeding is smaller than a falling drop
    const R = randomRadius() * 0.8;
    const blot = buildBlot(R, nextSeed(), dpr, docX, docY, true);
    const now = performance.now();
    const s = { x: docX, y: docY, R, blot, kind: 'seep', phase: 'grow', start: now, f: SEEP_F0 };
    seeping = s;
    add(s, now);
    schedule();
  }

  function stopSeep() {
    const s = seeping;
    seeping = null;
    if (s && s.phase === 'grow') {
      s.phase = 'dry';
      s.dryStart = performance.now();
      schedule();
    }
  }

  function cancelRest() {
    if (rest && rest.timer) clearTimeout(rest.timer);
    if (rest) rest.timer = 0;
  }

  function onRest() {
    if (!rest) return;
    rest.timer = 0;
    if (destroyed || reduced || hidden || !opts.seep) return;
    const el = document.elementFromPoint(rest.x, rest.y);
    if (ignored(el)) return;
    startSeep(rest.x, rest.y);
  }

  function ignored(target) {
    return target instanceof Element && !!target.closest(opts.ignore);
  }

  /* placing drops away from text */

  function avoidRects() {
    const out = [];
    for (const el of document.querySelectorAll(opts.avoid)) {
      if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true })) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      out.push(r);
    }
    return out;
  }

  /**
   * Viewport point farthest from text (and from stains already there, so
   * drops spread out instead of piling up), or null if none is R clear.
   */
  function clearSpot(R) {
    const rects = avoidRects();
    const sx = window.scrollX;
    const sy = window.scrollY;
    const blots = stains
      .filter((s) => s.phase !== 'fading')
      .map((s) => [s.x - sx, s.y - sy, s.R * 0.9]);
    let best = null;
    let bestD = -1;
    for (let i = 0; i < CANDIDATES; i++) {
      const x = vw * (0.04 + 0.92 * seedRng());
      const y = vh * (0.05 + 0.9 * seedRng());
      let d = Infinity;
      for (const r of rects) {
        const dx = Math.max(r.left - x, 0, x - r.right);
        const dy = Math.max(r.top - y, 0, y - r.bottom);
        d = Math.min(d, Math.hypot(dx, dy));
      }
      for (const [bx, by, br] of blots) d = Math.min(d, Math.hypot(x - bx, y - by) - br);
      if (d > bestD) {
        bestD = d;
        best = [x, y];
      }
    }
    return bestD >= R ? best : null;
  }

  function dropClear() {
    const R = randomRadius();
    const spot = clearSpot(R);
    if (spot) drop(spot[0], spot[1], R);
  }

  /* intro */

  function startIntro() {
    if (!opts.intro) return;
    for (const delay of opts.introDelays) {
      if (reduced) {
        dropClear();
        continue;
      }
      const id = setTimeout(() => {
        introTimers.delete(id);
        dropClear();
      }, delay);
      introTimers.add(id);
    }
  }

  /* ambient drops on devices without hover; finite by construction */

  function scheduleAmbient() {
    if (ambientTimer || ambientDone || destroyed || !ambientWanted()) return;
    if (kept() >= opts.maxStains) {
      ambientDone = true;
      return;
    }
    const [lo, hi] = opts.ambientInterval;
    ambientTimer = setTimeout(() => {
      ambientTimer = 0;
      if (!hidden && ambientWanted()) dropClear();
      scheduleAmbient();
    }, lo + seedRng() * (hi - lo));
  }

  function stopAmbient() {
    clearTimeout(ambientTimer);
    ambientTimer = 0;
  }

  /* pointer */

  let touch = null;
  function onPointerMove(e) {
    if (e.pointerType === 'touch' || !e.isPrimary) return;
    const x = e.clientX;
    const y = e.clientY;
    if (rest && Math.hypot(x - rest.x, y - rest.y) <= REST_RADIUS) {
      if (e.buttons) cancelRest(); // a drag or a selection, not a rest
      return;
    }
    // The pointer moved on: whatever was seeping stops where it is.
    stopSeep();
    cancelRest();
    rest = { x, y, timer: 0 };
    if (!e.buttons && !reduced && opts.seep && !ignored(e.target)) {
      rest.timer = setTimeout(onRest, opts.restDelay);
    }
  }

  function onPointerDown(e) {
    if (!e.isPrimary) return;
    cancelRest();
    if (ignored(e.target)) return;
    if (e.pointerType === 'touch') {
      touch = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
      return;
    }
    if (e.button !== 0) return;
    // A click on the spot that is seeping completes that stain quickly.
    const s = seeping;
    if (s && s.phase === 'grow' && !reduced) {
      const d = Math.hypot(e.clientX + window.scrollX - s.x, e.clientY + window.scrollY - s.y);
      if (d <= Math.max(24, s.blot.w * 0.25)) {
        seeping = null;
        s.phase = 'finish';
        s.fFrom = s.f;
        s.finishStart = performance.now();
        schedule();
        return;
      }
    }
    stopSeep();
    drop(e.clientX, e.clientY);
  }

  function onPointerUp(e) {
    if (!touch || e.pointerId !== touch.id) return;
    const moved = Math.hypot(e.clientX - touch.x, e.clientY - touch.y);
    const quick = performance.now() - touch.t < 600;
    touch = null;
    if (moved < 10 && quick) drop(e.clientX, e.clientY);
  }

  function onPointerCancel() {
    touch = null;
  }

  function onPointerOut(e) {
    if (e.relatedTarget) return; // still inside the page
    stopSeep();
    cancelRest();
    rest = null;
  }

  function onScroll() {
    // The paper moved under a resting pen: that stain stops growing.
    if (seeping) stopSeep();
    if (stains.length) schedule();
  }

  function onResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      measure();
      if (live()) schedule();
      else render(performance.now());
    }, RESIZE_DEBOUNCE_MS);
  }

  function onVisibility() {
    const now = performance.now();
    if (document.visibilityState === 'hidden') {
      hidden = true;
      hiddenAt = now;
      stopSeep();
      cancelRest();
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    } else if (hidden) {
      hidden = false;
      const shift = now - hiddenAt;
      for (const s of stains) {
        if (s.start) s.start += shift;
        if (s.dryStart) s.dryStart += shift;
        if (s.finishStart) s.finishStart += shift;
        if (s.fadeStart) s.fadeStart += shift;
      }
      if (live()) schedule();
      else render(now);
    }
  }

  function onMotionChange() {
    const next = isReduced();
    if (next === reduced) return;
    reduced = next;
    if (!reduced) {
      scheduleAmbient();
      return;
    }
    // Settle everything now: no motion from here on.
    const pending = introTimers.size;
    for (const id of introTimers) clearTimeout(id);
    introTimers.clear();
    stopAmbient();
    cancelRest();
    seeping = null;
    for (let i = stains.length - 1; i >= 0; i--) {
      const s = stains[i];
      if (s.phase === 'fading') stains.splice(i, 1);
      else if (s.phase !== 'done') bake(s);
    }
    for (let i = 0; i < pending; i++) dropClear();
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    render(performance.now());
  }

  function onHoverChange() {
    if (ambientWanted()) scheduleAmbient();
    else stopAmbient();
  }

  measure();
  const passive = { passive: true };
  if (opts.interactive) {
    window.addEventListener('pointermove', onPointerMove, passive);
    window.addEventListener('pointerdown', onPointerDown, passive);
    window.addEventListener('pointerup', onPointerUp, passive);
    window.addEventListener('pointercancel', onPointerCancel, passive);
    document.addEventListener('pointerout', onPointerOut, passive);
  }
  window.addEventListener('scroll', onScroll, passive);
  window.addEventListener('resize', onResize, passive);
  document.addEventListener('visibilitychange', onVisibility);
  const listen = (mq, fn, on) => {
    if (!mq) return;
    if (mq.addEventListener) mq[on ? 'addEventListener' : 'removeEventListener']('change', fn);
    else if (mq.addListener) mq[on ? 'addListener' : 'removeListener'](fn);
  };
  if (opts.reducedMotion === 'auto') listen(mqReduce, onMotionChange, true);
  if (opts.ambient === 'auto') listen(mqNoHover, onHoverChange, true);
  startIntro();
  scheduleAmbient();

  return {
    drop,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      for (const id of introTimers) clearTimeout(id);
      introTimers.clear();
      stopAmbient();
      cancelRest();
      rest = null;
      seeping = null;
      clearTimeout(resizeTimer);
      window.removeEventListener('pointermove', onPointerMove, passive);
      window.removeEventListener('pointerdown', onPointerDown, passive);
      window.removeEventListener('pointerup', onPointerUp, passive);
      window.removeEventListener('pointercancel', onPointerCancel, passive);
      document.removeEventListener('pointerout', onPointerOut, passive);
      window.removeEventListener('scroll', onScroll, passive);
      window.removeEventListener('resize', onResize, passive);
      document.removeEventListener('visibilitychange', onVisibility);
      listen(mqReduce, onMotionChange, false);
      listen(mqNoHover, onHoverChange, false);
      stains.length = 0;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    },
  };
}
