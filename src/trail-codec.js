// A run's path (cfg.trail: `{ levels: { n: { segments: [[[x, y, frame], …], …], frames, … } } }`)
// packed for the site. As JSON every point is written out whole, frame after frame: `[122,184,690],`
// for a player who moved one pixel — 3.7 MB for the Punisher's 220 000 points, 530 KB even
// compressed. Packed, a point is what changed since the one before it: x and y as small signed
// numbers, the frame as its step past the next one (0 when the frames follow each other) — 2 to 3
// bytes, most of them zeros, and ~1 % of the JSON once gzipped.
//
//   "XTR1", u32 length of the meta, the meta (JSON), then the points.
//   The meta: the file's JSON with each level's `segments` replaced by the segments' lengths, and
//   `scale`, the power of two the coordinates are multiplied by to be whole (1 but for paths drawn
//   at sub-pixels: Cliffhanger's are 1/256).
//   The points: level by level (the meta's order), segment by segment, three varints per point —
//   zigzag Δx, zigzag Δy, zigzag (Δframe − 1) — against the point before it in the segment (the
//   first against 0, 0, −1).
//
// Lossless: unpackTrail gives back the same JSON (packTrail checks it before it returns).

const MAGIC = [0x58, 0x54, 0x52, 0x31]; // XTR1

const zig = (v) => (v >= 0 ? 2 * v : -2 * v - 1);
const unzig = (u) => (u % 2 ? -(u + 1) / 2 : u / 2);

/** The smallest power of two that makes every coordinate whole. */
function scaleOf(levels) {
  for (let s = 1; s <= 1 << 16; s *= 2) {
    let ok = true;
    for (const l of Object.values(levels))
      for (const seg of l.segments ?? [])
        for (const p of seg)
          if (!Number.isInteger(p[0] * s) || !Number.isInteger(p[1] * s) || !Number.isInteger(p[2])) { ok = false; break; }
    if (ok) return s;
  }
  throw new Error('a path coordinate is no fraction of a power of two up to 1/65536');
}

/** Packs a path's JSON (the parsed object); returns the bytes to gzip. */
export function packTrail(trail) {
  const scale = scaleOf(trail.levels);
  const levels = {};
  const out = [];
  const put = (u) => {
    while (u >= 128) { out.push((u % 128) | 128); u = Math.floor(u / 128); }
    out.push(u);
  };
  for (const [n, l] of Object.entries(trail.levels)) {
    const meta = {};
    for (const [k, v] of Object.entries(l)) meta[k] = k === 'segments' ? v.map((s) => s.length) : v;
    levels[n] = meta;
    for (const seg of l.segments ?? []) {
      let x = 0, y = 0, f = -1;
      for (const p of seg) {
        if (p.length !== 3) throw new Error('a path point is not [x, y, frame]');
        const px = p[0] * scale, py = p[1] * scale;
        put(zig(px - x)); put(zig(py - y)); put(zig(p[2] - f - 1));
        x = px; y = py; f = p[2];
      }
    }
  }
  const meta = new TextEncoder().encode(JSON.stringify({ ...trail, levels, scale }));
  const bytes = new Uint8Array(8 + meta.length + out.length);
  bytes.set(MAGIC);
  new DataView(bytes.buffer).setUint32(4, meta.length, true);
  bytes.set(meta, 8);
  bytes.set(out, 8 + meta.length);
  if (JSON.stringify(unpackTrail(bytes)) !== JSON.stringify(trail)) throw new Error('the packed path does not unpack to the same JSON');
  return bytes;
}

/** The path's JSON (the object) back from packed bytes (already gunzipped). */
export function unpackTrail(bytes) {
  for (let i = 0; i < 4; i++) if (bytes[i] !== MAGIC[i]) throw new Error('not a packed path');
  const len = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true);
  const { scale, ...trail } = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + len)));
  let o = 8 + len;
  const get = () => {
    let u = 0, m = 1, b;
    do { b = bytes[o++]; u += (b & 127) * m; m *= 128; } while (b & 128);
    return u;
  };
  for (const l of Object.values(trail.levels)) {
    if (!l.segments) continue;
    l.segments = l.segments.map((count) => {
      const seg = new Array(count);
      let x = 0, y = 0, f = -1;
      for (let i = 0; i < count; i++) {
        x += unzig(get()); y += unzig(get()); f += unzig(get()) + 1;
        seg[i] = [x / scale, y / scale, f];
      }
      return seg;
    });
  }
  return trail;
}
