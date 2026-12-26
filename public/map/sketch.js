/* global L */
// A hand-drawn map renderer: OpenStreetMap vector tiles (OpenMapTiles schema,
// served by OpenFreeMap) drawn onto canvases with wobbly, sketched strokes.
// Streets are left out on purpose: the map is about countries, towns and cities.

import { decodeTile } from './mvt.js';

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const TILE_SIZE = 512;
const LAYERS = new Set(['water', 'waterway', 'boundary', 'place', 'landuse']);

export const PALETTE = {
  paper: '#fbf3e3',
  water: '#d3e7ee',
  coast: '#7fb0c3',
  river: '#93bfcf',
  border: '#9a8fb5',
  state: '#c5bcd6',
  clay: '#d4906f', // built-up areas of towns and cities
  ink: '#3b3355',
  inkSoft: '#6f6690',
};

// ------------------------------------------------------------------ noise
// Smooth 2D value noise. Every wobble is a function of *world* position, so a
// coastline that crosses a tile edge wobbles the same way on both tiles.

function hash(ix, iy, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h & 0xffff) / 0x8000 - 1;
}

// `period` makes the noise repeat every `period` cells along x, so the wobble
// wraps seamlessly around the globe at the date line.
function noise(x, y, seed, period) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const x0 = ((ix % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const a = hash(x0, iy, seed);
  const b = hash(x1, iy, seed);
  const c = hash(x0, iy + 1, seed);
  const d = hash(x1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

const WOBBLE_SCALE = 32; // px: how long one "wave" of the hand is (divides the tile size, so the noise can wrap)
const WOBBLE_AMP = 1.8; // px: how far the pen strays
const STEP = 4; // px: resample lines this densely so the wobble shows

function wobble(wx, wy, seed, period, amp = WOBBLE_AMP) {
  const nx = wx / WOBBLE_SCALE;
  const ny = wy / WOBBLE_SCALE;
  return [wx + amp * noise(nx, ny, seed, period), wy + amp * noise(nx, ny, seed + 101, period)];
}

// ------------------------------------------------------------------ geometry

// Tile units → tile pixels, dropping points closer than `minDist` px.
// Fewer points make for calmer, more hand-drawn looking lines.
function toPixels(part, k, minDist) {
  const out = [];
  let lx = Infinity;
  let ly = Infinity;
  for (let i = 0; i < part.length; i++) {
    const x = part[i][0] * k;
    const y = part[i][1] * k;
    const last = i === part.length - 1;
    if (last || Math.abs(x - lx) + Math.abs(y - ly) >= minDist) {
      out.push([x, y]);
      lx = x;
      ly = y;
    }
  }
  return out;
}

// Segments that lie along the tile's clipping edge are artifacts of tiling,
// not real coastline: never stroke them. Usually the clip edge is in the
// buffer outside the tile, but at the edge of the world (the date line, the
// poles) there is no buffer and the cut lies exactly on the tile border.
const EDGE = 0.5;
const isClipEdge = (a, b) =>
  (a[0] <= EDGE && b[0] <= EDGE) ||
  (a[1] <= EDGE && b[1] <= EDGE) ||
  (a[0] >= TILE_SIZE - EDGE && b[0] >= TILE_SIZE - EDGE) ||
  (a[1] >= TILE_SIZE - EDGE && b[1] >= TILE_SIZE - EDGE);

// Append a wobbly version of `pts` to a Path2D. With `skipEdges`, segments on
// the tile's clip edge are left out (for strokes of clipped polygons).
function sketch(path, pts, ox, oy, seed, period, { skipEdges = false, amp } = {}) {
  let penDown = false;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    if (skipEdges && isClipEdge(a, b)) {
      penDown = false;
      continue;
    }
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(len / STEP));
    for (let s = penDown ? 1 : 0; s <= n; s++) {
      const t = s / n;
      const [wx, wy] = wobble(ox + a[0] + (b[0] - a[0]) * t, oy + a[1] + (b[1] - a[1]) * t, seed, period, amp);
      if (s === 0) path.moveTo(wx - ox, wy - oy);
      else path.lineTo(wx - ox, wy - oy);
    }
    penDown = true;
  }
}

// ------------------------------------------------------------------ tile drawing

// Built-up land only. OpenMapTiles also puts `suburb`, `quarter` and
// `neighbourhood` in this layer, but those are district outlines (place=*
// areas) that often include the fields and forests around a village.
const SETTLEMENT = new Set(['residential', 'commercial', 'retail', 'industrial']);
// The mask is drawn with a margin around the tile, so closing near the edge
// sees the neighbouring shapes (they're in the tile's buffer) and tiles join
// without seams.
const MASK_MARGIN = 8;
const MASK_SIZE = TILE_SIZE + 2 * MASK_MARGIN;
let maskCanvas = null;

// Erode a binary image: keep a pixel only if its whole (2s+1)² square is set.
function erodeSquare(src, n, s) {
  if (s <= 0) return src;
  const w = 2 * s + 1;
  const horiz = new Uint8Array(n * n);
  for (let y = 0; y < n; y++) {
    const row = y * n;
    let run = 0;
    for (let x = 0; x < n; x++) {
      run += src[row + x];
      if (x >= w) run -= src[row + x - w];
      if (x >= w - 1 && run === w) horiz[row + x - s] = 1;
    }
  }
  const out = new Uint8Array(n * n);
  for (let x = 0; x < n; x++) {
    let run = 0;
    for (let y = 0; y < n; y++) {
      run += horiz[y * n + x];
      if (y >= w) run -= horiz[(y - w) * n + x];
      if (y >= w - 1 && run === w) out[(y - s) * n + x] = 1;
    }
  }
  return out;
}

// Erode by a diamond of radius d: d rounds of "keep if all 4 neighbours are set".
function erodeDiamond(src, n, d) {
  let cur = src;
  for (let k = 0; k < d; k++) {
    const out = new Uint8Array(n * n);
    for (let y = 1; y < n - 1; y++) {
      for (let x = 1; x < n - 1; x++) {
        const i = y * n + x;
        out[i] = cur[i] & cur[i - 1] & cur[i + 1] & cur[i - n] & cur[i + n];
      }
    }
    cur = out;
  }
  return cur;
}

// Morphological closing of the settlement shapes: grow by r (a round outline
// of width 2r), then shrink by r. Shrinking uses a square plus a diamond (an
// octagon, close to a circle) so shapes stay round instead of boxy.
function settlementMask(path, r, dpr) {
  const n = Math.round(MASK_SIZE * dpr);
  maskCanvas ??= document.createElement('canvas');
  maskCanvas.width = n; // also clears it
  maskCanvas.height = n;
  const mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
  mctx.scale(dpr, dpr);
  mctx.translate(MASK_MARGIN, MASK_MARGIN);
  mctx.fillStyle = mctx.strokeStyle = '#000';
  mctx.lineJoin = 'round';
  mctx.lineWidth = r * 2;
  mctx.fill(path, 'nonzero');
  mctx.stroke(path);

  const img = mctx.getImageData(0, 0, n, n);
  const px = img.data;
  let set = new Uint8Array(n * n);
  for (let i = 0; i < n * n; i++) set[i] = px[i * 4 + 3] > 127 ? 1 : 0;

  const rd = Math.round(r * dpr);
  const sq = Math.round(rd * 0.414);
  set = erodeDiamond(erodeSquare(set, n, sq), n, rd - sq);

  const [cr, cg, cb] = [1, 3, 5].map((i) => parseInt(PALETTE.clay.slice(i, i + 2), 16));
  for (let i = 0; i < n * n; i++) {
    const j = i * 4;
    if (set[i]) {
      px[j] = cr;
      px[j + 1] = cg;
      px[j + 2] = cb;
      px[j + 3] = 255;
    } else {
      px[j + 3] = 0;
    }
  }
  mctx.putImageData(img, 0, 0);
  return maskCanvas;
}

function drawTile(ctx, layers, coords) {
  const z = coords.z;
  const ox = coords.x * TILE_SIZE;
  const oy = coords.y * TILE_SIZE;
  const period = (TILE_SIZE / WOBBLE_SCALE) * 2 ** z; // noise cells around the world

  const polygons = (layer, keep) => {
    const l = layers[layer];
    if (!l) return [];
    const k = TILE_SIZE / l.extent;
    return l.features.filter((f) => f.type === 'polygon' && keep(f.props)).map((f) => f.geometry.map((r) => toPixels(r, k, 1.5)));
  };
  const lines = (layer, keep) => {
    const l = layers[layer];
    if (!l) return [];
    const k = TILE_SIZE / l.extent;
    return l.features.filter((f) => f.type === 'line' && keep(f.props)).flatMap((f) => f.geometry.map((p) => toPixels(p, k, 2)));
  };
  const fill = (rings, color, alpha = 1, rule = 'evenodd') => {
    const path = new Path2D();
    for (const ring of rings) sketch(path, ring, ox, oy, 1, period);
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fill(path, rule);
    ctx.globalAlpha = 1;
    return path;
  };
  const stroke = (parts, { color, width, alpha = 1, seed = 1, dash = null, skipEdges = false, amp }) => {
    const path = new Path2D();
    for (const p of parts) sketch(path, p, ox, oy, seed, period, { skipEdges, amp });
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash ?? []);
    ctx.stroke(path);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  };

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Settlements: the built-up area of towns and cities, as soft clay blobs.
  // At city zooms the data has gaps (streets between blocks, small blocks the
  // tiles leave out), so the patches are "closed": gaps narrower than a few
  // pixels are filled, while outer edges keep their real size.
  if (z >= 5) {
    const all = polygons('landuse', (p) => SETTLEMENT.has(p.class)).flat();
    if (all.length) {
      const path = new Path2D();
      for (const ring of all) sketch(path, ring, ox, oy, 1, period);
      const mask = settlementMask(path, z >= 9 ? 3 : z >= 7 ? 2 : 1, ctx.getTransform().a);
      ctx.save();
      ctx.globalAlpha = 0.55; // laid down once, so overlaps never stack up darker
      ctx.drawImage(mask, -MASK_MARGIN, -MASK_MARGIN, MASK_SIZE, MASK_SIZE);
      ctx.restore();
    }
  }

  // Water: a fill, a soft band just inside the shore, and a sketched shoreline
  // drawn twice with a different "hand" each time.
  for (const rings of polygons('water', (p) => p.brunnel !== 'tunnel')) {
    const path = fill(rings, PALETTE.water);
    ctx.save();
    ctx.clip(path, 'evenodd');
    stroke(rings, { color: PALETTE.coast, width: z < 4 ? 6 : 9, alpha: 0.18, skipEdges: true });
    ctx.restore();
    stroke(rings, { color: PALETTE.coast, width: 1.3, skipEdges: true });
    stroke(rings, { color: PALETTE.coast, width: 0.8, alpha: 0.45, seed: 7, skipEdges: true, amp: 2.6 });
  }

  if (z >= 5) {
    const rivers = lines('waterway', (p) => p.class === 'river' && p.brunnel !== 'tunnel');
    stroke(rivers, { color: PALETTE.river, width: z >= 8 ? 2 : 1.4 });
  }

  // Borders: states as a faint dotted line, countries as a hand-drawn dash.
  if (z >= 5) {
    stroke(lines('boundary', (p) => p.admin_level === 4 && !p.maritime), { color: PALETTE.state, width: 1.2, dash: [1, 5] });
  }
  const countries = lines('boundary', (p) => p.admin_level === 2 && !p.maritime);
  stroke(countries, { color: PALETTE.border, width: 1.6, dash: [7, 5] });
  stroke(countries, { color: PALETTE.border, width: 0.8, alpha: 0.4, seed: 9, amp: 2.4 });
}

// ------------------------------------------------------------------ tile layer

let tileUrlPromise = null;
function tileUrl() {
  tileUrlPromise ??= fetch(TILEJSON_URL)
    .then((r) => {
      if (!r.ok) throw new Error(`Map tiles unavailable (HTTP ${r.status})`);
      return r.json();
    })
    .then((tj) => tj.tiles[0]);
  return tileUrlPromise;
}

export const SketchTiles = L.GridLayer.extend({
  options: {
    tileSize: TILE_SIZE,
    maxNativeZoom: 15, // = vector tile zoom 14, the deepest OpenFreeMap serves
    updateWhenZooming: false,
    keepBuffer: 3,
    attribution:
      '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> · <a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> · <a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>',
  },

  initialize(options) {
    L.setOptions(this, options);
    this._data = new Map(); // wrapped tile key → { coords, layers, refs }
  },

  // The grid works in map zoom levels with 512px tiles; a 512px vector tile
  // covering the same area is one zoom level lower.
  _vectorCoords(c) {
    return { x: c.x, y: c.y, z: c.z - 1 };
  },

  createTile(gridCoords, done) {
    const coords = this._vectorCoords(gridCoords);
    const canvas = L.DomUtil.create('canvas', 'sketch-tile');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = TILE_SIZE * dpr;
    canvas.height = TILE_SIZE * dpr;
    const key = `${coords.z}/${coords.x}/${coords.y}`;

    tileUrl()
      .then((template) => fetch(template.replace('{z}', coords.z).replace('{x}', coords.x).replace('{y}', coords.y)))
      .then((res) => {
        if (!res.ok) throw new Error(`Tile ${key}: HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((buf) => {
        const layers = decodeTile(buf, LAYERS);
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);
        drawTile(ctx, layers, coords);
        // The same tile can be on screen twice (two copies of the world), so count.
        const entry = this._data.get(key);
        if (entry) entry.refs++;
        else this._data.set(key, { coords, layers, refs: 1 });
        done(null, canvas);
        this.fire('tiledata', { key });
      })
      .catch((err) => done(err, canvas));

    return canvas;
  },

  onAdd(map) {
    L.GridLayer.prototype.onAdd.call(this, map);
    this.on('tileunload', this._forget, this);
  },

  _forget(e) {
    // Unload events carry unwrapped coordinates; data is stored wrapped.
    const { z, x, y } = this._vectorCoords(this._wrapCoords(e.coords));
    const key = `${z}/${x}/${y}`;
    const entry = this._data.get(key);
    if (entry && --entry.refs <= 0) this._data.delete(key);
  },

  // Decoded data of the tiles currently on screen at tile zoom `z`.
  tilesAt(z) {
    return [...this._data.values()].filter((t) => t.coords.z === z);
  },
});

// ------------------------------------------------------------------ labels
// Place names live on one canvas over the whole map, so they're never cut off
// at tile edges and can avoid each other.

const LABEL_FONT = "'Patrick Hand', 'Comic Sans MS', cursive";
const PLACE_ORDER = { country: 0, city: 1, town: 2, village: 3 };
// Tiny countries and territories get a country label only once zoomed in;
// otherwise they crowd out their neighbours' names.
const SMALL_COUNTRIES = new Set(['Andorra', 'Monaco', 'San Marino', 'Vatican City', 'Liechtenstein', 'Gibraltar', 'Malta', 'Luxembourg']);

function placeName(p) {
  return p['name:en'] || p.name_en || p['name:latin'] || p.name;
}

function placeStyle(p, zoom) {
  switch (p.class) {
    case 'country':
      if (zoom > 6) return null;
      if (zoom < 6 && ((p.rank ?? 1) >= 6 || SMALL_COUNTRIES.has(placeName(p)))) return null;
      return { size: zoom <= 3 ? 11 : 13, color: PALETTE.inkSoft, caps: true, dot: false };
    case 'city': {
      if (zoom < 4 && (p.rank ?? 10) > 2) return null;
      if (zoom < 5 && (p.rank ?? 10) > 4) return null;
      const big = (p.rank ?? 10) <= 3 || p.capital === 2;
      return { size: big ? 16 : 14, color: PALETTE.ink, dot: big ? 3.2 : 2.6 };
    }
    case 'town':
      return zoom >= 7 ? { size: 13, color: PALETTE.ink, dot: 2 } : null;
    case 'village':
      return zoom >= 10 ? { size: 12, color: PALETTE.inkSoft, dot: 1.6 } : null;
    default:
      return null;
  }
}

export const SketchLabels = L.Layer.extend({
  initialize(tiles) {
    this._tiles = tiles;
  },

  onAdd(map) {
    if (!map.getPane('sketchLabels')) {
      map.createPane('sketchLabels');
      map.getPane('sketchLabels').style.zIndex = 350; // above tiles, below routes and pins
      map.getPane('sketchLabels').style.pointerEvents = 'none';
    }
    this._canvas = L.DomUtil.create('canvas', 'sketch-labels', map.getPane('sketchLabels'));
    map.on('moveend zoomend resize', this._schedule, this);
    map.on('zoomstart', this._hide, this);
    this._tiles.on('tiledata', this._schedule, this);
    // Canvas text needs the web font loaded before drawing. The font comes in
    // subsets (latin, latin-ext, vietnamese), so ask for characters from each.
    document.fonts?.load(`16px ${LABEL_FONT}`, 'Aaé ŁłőșĂ').then(() => this._schedule());
    document.fonts?.addEventListener('loadingdone', () => this._schedule());
    this._schedule();
  },

  onRemove(map) {
    map.off('moveend zoomend resize', this._schedule, this);
    map.off('zoomstart', this._hide, this);
    this._tiles.off('tiledata', this._schedule, this);
    this._canvas.remove();
  },

  _hide() {
    this._canvas.style.opacity = 0;
  },

  _schedule() {
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = null;
      this._draw();
    });
  },

  _collect(zoom) {
    // Use the tiles the grid is actually showing (it rounds fractional zooms).
    const tz = (this._tiles._tileZoom ?? Math.round(zoom)) - 1;
    const places = [];
    for (const { coords, layers } of this._tiles.tilesAt(tz)) {
      const layer = layers.place;
      if (!layer) continue;
      const k = TILE_SIZE / layer.extent;
      for (const f of layer.features) {
        const [x, y] = f.geometry[0]?.[0] ?? [];
        // Points in the tile's buffer also appear in the neighbour: skip them here.
        if (x === undefined || x < 0 || y < 0 || x >= layer.extent || y >= layer.extent) continue;
        const style = placeStyle(f.props, zoom);
        const name = placeName(f.props);
        if (!style || !name) continue;
        const world = L.point(coords.x * TILE_SIZE + x * k, coords.y * TILE_SIZE + y * k);
        places.push({
          name,
          style,
          latlng: this._map.unproject(world, tz + 1),
          order: PLACE_ORDER[f.props.class] ?? 9,
          rank: f.props.capital === 2 ? 0 : (f.props.rank ?? 10),
        });
      }
    }
    return places.sort((a, b) => a.order - b.order || a.rank - b.rank);
  },

  _draw() {
    const map = this._map;
    if (!map) return;
    const size = map.getSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = this._canvas;
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    canvas.width = size.x * dpr;
    canvas.height = size.y * dpr;
    canvas.style.width = `${size.x}px`;
    canvas.style.height = `${size.y}px`;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    const placed = [];
    const overlaps = (b) => placed.some((p) => b.x1 < p.x2 && b.x2 > p.x1 && b.y1 < p.y2 && b.y2 > p.y1);

    // Zoomed out, the world repeats sideways: label every copy that's in view.
    const copies = [];
    for (const place of this._collect(map.getZoom())) {
      for (const shift of [0, -360, 360]) {
        const latlng = L.latLng(place.latlng.lat, place.latlng.lng + shift);
        const pt = map.latLngToContainerPoint(latlng);
        if (pt.x < -50 || pt.y < -20 || pt.x > size.x + 50 || pt.y > size.y + 20) continue;
        copies.push({ ...place, pt });
      }
    }

    for (const place of copies) {
      const { style, pt } = place;

      const text = style.caps ? place.name.toUpperCase() : place.name;
      ctx.font = `${style.size}px ${LABEL_FONT}`;
      if ('letterSpacing' in ctx) ctx.letterSpacing = style.caps ? '3px' : '0px';
      const w = ctx.measureText(text).width;
      const h = style.size;
      const tx = style.dot ? pt.x + style.dot + 5 : pt.x - w / 2;
      const box = { x1: (style.dot ? pt.x - style.dot : tx) - 4, x2: tx + w + 4, y1: pt.y - h / 2 - 3, y2: pt.y + h / 2 + 3 };
      if (overlaps(box)) continue;
      placed.push(box);

      // A tiny tilt per name, so labels look written rather than typeset.
      const tilt = hash(Math.round(place.latlng.lat * 100), Math.round(place.latlng.lng * 100), 3) * 0.035;
      ctx.save();
      ctx.translate(pt.x, pt.y);
      ctx.rotate(tilt);
      ctx.translate(-pt.x, -pt.y);

      if (style.dot) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, style.dot, 0, Math.PI * 2);
        ctx.fillStyle = style.color;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = PALETTE.paper;
        ctx.stroke();
      }
      ctx.strokeStyle = PALETTE.paper;
      ctx.lineWidth = 4;
      ctx.strokeText(text, tx, pt.y + 1);
      ctx.fillStyle = style.color;
      ctx.fillText(text, tx, pt.y + 1);
      ctx.restore();
    }
    canvas.style.opacity = 1;
  },
});

// Resolves when the vector tiles can be reached, so the caller can fall back
// to something else if not.
export const checkTiles = () => tileUrl();
