// A minimal Mapbox Vector Tile (MVT) decoder.
// Spec: https://github.com/mapbox/vector-tile-spec/tree/master/2.1
//
// Only the layers you ask for are decoded; everything else is skipped by
// length, which keeps decoding cheap even for large tiles.

class Reader {
  constructor(buf, pos = 0, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  varint() {
    let result = 0;
    let shift = 0;
    let b;
    do {
      b = this.buf[this.pos++];
      // Avoid 32-bit overflow of bitwise ops for large values.
      result += (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b & 0x80);
    return result;
  }

  svarint() {
    const n = this.varint();
    return n % 2 === 1 ? (n + 1) / -2 : n / 2;
  }

  // Returns a sub-reader for a length-delimited field.
  sub() {
    const len = this.varint();
    const r = new Reader(this.buf, this.pos, this.pos + len);
    this.pos += len;
    return r;
  }

  string() {
    const len = this.varint();
    const s = textDecoder.decode(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  packed() {
    const r = this.sub();
    const out = [];
    while (r.pos < r.end) out.push(r.varint());
    return out;
  }

  skip(wireType) {
    if (wireType === 0) this.varint();
    else if (wireType === 1) this.pos += 8;
    else if (wireType === 2) this.pos += this.varint();
    else if (wireType === 5) this.pos += 4;
    else throw new Error(`Unsupported wire type ${wireType}`);
  }

  *fields() {
    while (this.pos < this.end) {
      const tag = this.varint();
      yield [tag >> 3, tag & 7];
    }
  }
}

const textDecoder = new TextDecoder();

function readValue(r) {
  const view = new DataView(r.buf.buffer, r.buf.byteOffset);
  let value = null;
  for (const [field, wire] of r.fields()) {
    if (field === 1) value = r.string();
    else if (field === 2) { value = view.getFloat32(r.pos, true); r.pos += 4; }
    else if (field === 3) { value = view.getFloat64(r.pos, true); r.pos += 8; }
    else if (field === 4 || field === 5) value = r.varint();
    else if (field === 6) value = r.svarint();
    else if (field === 7) value = Boolean(r.varint());
    else r.skip(wire);
  }
  return value;
}

// Geometry → array of rings/lines/points, each an array of [x, y] in tile units.
function decodeGeometry(cmds) {
  const parts = [];
  let part = null;
  let x = 0;
  let y = 0;
  let i = 0;
  while (i < cmds.length) {
    const cmd = cmds[i] & 7;
    const count = cmds[i] >> 3;
    i++;
    if (cmd === 7) {
      // ClosePath
      if (part?.length) part.push(part[0]);
      continue;
    }
    for (let n = 0; n < count; n++) {
      const dx = cmds[i++];
      const dy = cmds[i++];
      x += dx % 2 === 1 ? (dx + 1) / -2 : dx / 2;
      y += dy % 2 === 1 ? (dy + 1) / -2 : dy / 2;
      if (cmd === 1) {
        part = [];
        parts.push(part);
      }
      part.push([x, y]);
    }
  }
  return parts;
}

const TYPES = { 1: 'point', 2: 'line', 3: 'polygon' };

function readLayer(r, wanted) {
  let name = null;
  let extent = 4096;
  const keys = [];
  const values = [];
  const featureReaders = [];
  for (const [field, wire] of r.fields()) {
    if (field === 1) name = r.string();
    else if (field === 2) featureReaders.push(r.sub());
    else if (field === 3) keys.push(r.string());
    else if (field === 4) values.push(readValue(r.sub()));
    else if (field === 5) extent = r.varint();
    else r.skip(wire);
  }
  if (wanted && !wanted.has(name)) return null;

  const features = featureReaders.map((fr) => {
    let type = 0;
    let tags = [];
    let geometry = [];
    for (const [field, wire] of fr.fields()) {
      if (field === 2) tags = fr.packed();
      else if (field === 3) type = fr.varint();
      else if (field === 4) geometry = fr.packed();
      else fr.skip(wire);
    }
    const props = {};
    for (let i = 0; i < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
    return { type: TYPES[type], props, geometry: decodeGeometry(geometry) };
  });
  return { name, extent, features };
}

// Decode a tile. `wanted` is an optional Set of layer names to keep.
export function decodeTile(bytes, wanted = null) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const r = new Reader(buf);
  const layers = {};
  for (const [field, wire] of r.fields()) {
    if (field !== 3) {
      r.skip(wire);
      continue;
    }
    const layerReader = r.sub();
    // Peek at the name first so unwanted layers cost almost nothing.
    if (wanted) {
      const peek = new Reader(buf, layerReader.pos, layerReader.end);
      let name = null;
      for (const [f, w] of peek.fields()) {
        if (f === 1) { name = peek.string(); break; }
        peek.skip(w);
      }
      if (!wanted.has(name)) continue;
    }
    const layer = readLayer(layerReader, wanted);
    if (layer) layers[layer.name] = layer;
  }
  return layers;
}
