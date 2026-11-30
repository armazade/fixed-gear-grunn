// A minimal Mapbox Vector Tile reader: just enough to list one layer's point features with their properties.

function reader(buf) {
  let pos = 0;
  const varint = () => {
    let v = 0, shift = 0, b;
    do { b = buf[pos++]; v += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80);
    return v;
  };
  return {
    done: () => pos >= buf.length,
    varint,
    /** Next field as [number, wire type, value]: a number for varints, bytes for length-delimited fields. */
    field() {
      const key = varint(), num = Math.floor(key / 8), type = key & 7;
      if (type === 0) return [num, type, varint()];
      if (type === 2) { const len = varint(); pos += len; return [num, type, buf.subarray(pos - len, pos)]; }
      if (type === 5) { pos += 4; return [num, type, buf.readFloatLE(pos - 4)]; }
      if (type === 1) { pos += 8; return [num, type, buf.readDoubleLE(pos - 8)]; }
      throw new Error(`unsupported wire type ${type}`);
    },
  };
}

const zigzag = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);

function value(buf) {
  const r = reader(buf);
  let v;
  while (!r.done()) {
    const [num, , x] = r.field();
    if (num === 1) v = Buffer.from(x).toString('utf8');
    else if (num === 6) v = zigzag(x);
    else if (num === 7) v = x !== 0;
    else v = x; // float, double, int64, uint64
  }
  return v;
}

/**
 * The point features of layer `name` in a tile: `{ x, y, props }` with x, y in 0..1 across the tile
 * (x eastwards, y southwards).
 */
export function pointsOf(tile, name) {
  const out = [], top = reader(tile);
  while (!top.done()) {
    const [num, , layerBuf] = top.field();
    if (num !== 3) continue;
    const keys = [], values = [], features = [];
    let layerName = '', extent = 4096;
    const r = reader(layerBuf);
    while (!r.done()) {
      const [n, , x] = r.field();
      if (n === 1) layerName = Buffer.from(x).toString('utf8');
      else if (n === 2) features.push(x);
      else if (n === 3) keys.push(Buffer.from(x).toString('utf8'));
      else if (n === 4) values.push(value(x));
      else if (n === 5) extent = x;
    }
    if (layerName !== name) continue;
    for (const f of features) {
      const fr = reader(f);
      let tags, geom, type = 0;
      while (!fr.done()) {
        const [n, , x] = fr.field();
        if (n === 2) tags = x; else if (n === 3) type = x; else if (n === 4) geom = x;
      }
      if (type !== 1 || !geom) continue; // points only
      const g = reader(geom);
      g.varint(); // MoveTo, count 1
      const x = zigzag(g.varint()), y = zigzag(g.varint()), props = {};
      if (tags) { const t = reader(tags); while (!t.done()) { const k = t.varint(), v = t.varint(); props[keys[k]] = values[v]; } }
      out.push({ x: x / extent, y: y / extent, props });
    }
  }
  return out;
}
