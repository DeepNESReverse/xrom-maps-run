// A run's take packed the way a cartridge keeps its data, and unpacked back into the plain take.
//
// The plain take (each game's take-pack, e.g. Terminator 2's src/take-pack.ts): "T2TK", u32 last
// frame, u16 state size, then per frame u16 count, count × (u16 index, u8 value) — the bytes of the
// state the page draws the frame from that changed — and u16 writes, writes × (u8 register - $4000 |
// owner, u8 value), the sound chip's. Most of it is the same things over and over: the sprites an
// object is made of, moved a pixel; the level's 2×2 blocks of tiles; the song's bars. So, kept apart:
//
//   background  nametables 2-3 are 0-1's copies (vertical mirroring, checked on every frame); with
//               the layout's `world` (area, map place, scroll) each tile is a place in the area's
//               world: a place seen before costs nothing, and the first look at a 2×2 block of the
//               world is one number from a dictionary of blocks
//   sprites     the visible ones (below the field the page draws none: those are written as
//               y = 255, 0, 0, 0 after the visible ones, which keep their order) against the last
//               frame's: runs kept, runs moved by one (dx, dy), a sprite moved with a new tile, else
//               its 4 bytes against its neighbour
//   sound       by owner (music, effects, else): a frame's writes as an earlier frame's, or bytes
//   the rest    changed bytes as (gap, xor)
//
// Each kind of number in a stream of its own, all gzipped once. `packTake` is the build's
// (Node); `unpackTake` the page's: it gives back the plain take, which the game's player reads as
// before. Lossless but for the hidden sprites (bench/take-codec-check.mjs checks every frame).

const MAGIC = [0x58, 0x54, 0x4b, 0x31]; // "XTK1"
const STREAMS = ['misc', 'ntgap', 'ntop', 'ntblock', 'ntlit', 'ntattr', 'sop', 'sarg', 'sdelta', 'stile', 'snew', 'aop', 'aorder', 'audio'];
const OWNERS = [0x00, 0x40, 0x80];

/**
 * A take's layout: where the sprite memory, palette and nametables lie in its state, the field's
 * height (sprites at or below it are hidden), and — when the game's take has them — the bytes the
 * world is found from: { area, mapX, mapY, scrollX, scrollY } (int16 map place, plane scroll x/y).
 */
const MIRRORS = [null, 'vertical', 'horizontal'];

/**
 * The layout's bytes in a packed take's header. `ntSize` is 4096 (four nametables, two of them
 * copies under the cartridge's mirroring) or 2048 (the two the console has); `field`, below which
 * no sprite is drawn, is 240 unless the page draws fewer lines.
 */
export function layoutBytes(l) {
  const w = l.world ?? { area: 255, mapX: 0, mapY: 0, scrollX: 0, scrollY: 0 };
  return [l.oam & 255, l.oam >> 8, l.pal & 255, l.pal >> 8, l.nt & 255, l.nt >> 8, l.field ?? 240, MIRRORS.indexOf(l.mirror ?? null),
    w.area, w.mapX, w.mapY, w.scrollX, w.scrollY, (l.ntSize ?? 4096) & 255, (l.ntSize ?? 4096) >> 8];
}
const LAYOUT_BYTES = 15;

function readLayout(b, o) {
  const u = (i) => b[o + i] | (b[o + i + 1] << 8);
  const world = b[o + 8] === 255 ? null : { area: b[o + 8], mapX: b[o + 9], mapY: b[o + 10], scrollX: b[o + 11], scrollY: b[o + 12] };
  return { oam: u(0), pal: u(2), nt: u(4), field: b[o + 6], mirror: MIRRORS[b[o + 7]], world, ntSize: u(13) };
}

class Bytes {
  constructor() { this.a = new Uint8Array(1 << 16); this.n = 0; }
  push(v) { if (this.n === this.a.length) { const b = new Uint8Array(this.a.length * 2); b.set(this.a); this.a = b; } this.a[this.n++] = v; }
  varint(n) { while (n >= 128) { this.push((n & 127) | 128); n = Math.floor(n / 128); } this.push(n); }
  get bytes() { return this.a.subarray(0, this.n); }
}

class Reader {
  constructor(a) { this.a = a; this.p = 0; }
  byte() { return this.a[this.p++]; }
  varint() { let n = 0, m = 1, b; do { b = this.a[this.p++]; n += (b & 127) * m; m *= 128; } while (b & 128); return n; }
}

const zig = (n) => (n >= 0 ? n * 2 : -n * 2 - 1);
const unzig = (n) => (n & 1 ? -(n + 1) / 2 : n / 2);
const i16 = (lo, hi) => ((hi << 8) | lo) << 16 >> 16;

/** A nametable tile's place in its area's world (8-px cells) — a number key — or -1 without a world. */
function cellOf(state, addr, l) {
  const w = l.world;
  const n = (addr - l.nt) >> 10, o = (addr - l.nt) & 1023, row = o >> 5, col = o & 31;
  const mx = i16(state[w.mapX], state[w.mapX + 1]), my = i16(state[w.mapY], state[w.mapY + 1]);
  const sx = state[w.scrollX] | (state[w.scrollX + 1] << 8), sy = state[w.scrollY] | (state[w.scrollY + 1] << 8);
  let dx = (((n * 256 + col * 8 - sx) % 512) + 512) % 512;
  if (dx >= 384) dx -= 512;
  let dy = (((row * 8 - (sy % 240)) % 240) + 240) % 240;
  if (dy >= 232) dy -= 240;
  return { area: state[w.area], tx: (mx + dx) >> 3, ty: (my + dy) >> 3 };
}
const cellKey = (c) => (c.area * 65536 + (c.tx + 32768)) * 65536 + (c.ty + 32768);
const blockKey = (c) => (c.area * 65536 + ((c.tx >> 1) + 32768)) * 65536 + ((c.ty >> 1) + 32768);
const inBlock = (c) => (c.tx & 1) | ((c.ty & 1) << 1);
const cellInBlock = (c, j) => ({ area: c.area, tx: (c.tx & ~1) + (j & 1), ty: (c.ty & ~1) + (j >> 1) });

const isTile = (addr, l) => ((addr - l.nt) & 1023) < 960;
/** The nametables kept (by number), and the copies made of them: [from, to] under the mirroring. */
const kept = (l) => (l.ntSize === 2048 ? [0, 1] : l.mirror === 'vertical' ? [0, 1] : l.mirror === 'horizontal' ? [0, 2] : [0, 1, 2, 3]);
const copies = (l) => (l.ntSize === 2048 ? [] : l.mirror === 'vertical' ? [[0, 2], [1, 3]] : l.mirror === 'horizontal' ? [[0, 1], [2, 3]] : []);
/** Every kept nametable byte's index, in order. */
const ntIndices = (l) => kept(l).flatMap((n) => Array.from({ length: 1024 }, (_, i) => l.nt + n * 1024 + i));

/** The visible sprites, each as one number (y | tile << 8 | attr << 16 | x << 24, unsigned). */
function visibleSprites(state, l) {
  const out = [];
  for (let i = 0; i < 64; i++) {
    const p = l.oam + 4 * i;
    if (state[p] + 1 < (l.field ?? 240)) out.push((state[p] | (state[p + 1] << 8) | (state[p + 2] << 16) | (state[p + 3] << 24)) >>> 0);
  }
  return out;
}
function writeSprites(state, l, sprites) {
  for (let i = 0; i < 64; i++) {
    const p = l.oam + 4 * i, s = sprites[i];
    if (s === undefined) { state[p] = 255; state[p + 1] = 0; state[p + 2] = 0; state[p + 3] = 0; }
    else { state[p] = s & 255; state[p + 1] = (s >>> 8) & 255; state[p + 2] = (s >>> 16) & 255; state[p + 3] = s >>> 24; }
  }
}
const sy = (s) => s & 255, sTile = (s) => (s >>> 8) & 255, sAttr = (s) => (s >>> 16) & 255, sx = (s) => s >>> 24;
const look = (s) => (s >>> 8) & 0xffff;
const make = (y, tile, attr, x) => ((y & 255) | ((tile & 255) << 8) | ((attr & 255) << 16) | ((x & 255) << 24)) >>> 0;

/** The page's view of a state: the hidden sprites written as the unpacker writes them. */
export function canonical(state, l) {
  const out = state.slice();
  writeSprites(out, l, visibleSprites(state, l));
  return out;
}

/** Reads a plain take (already gunzipped) into frames: [writes [[index, value]…], sound [[reg, value]…]]. */
export function readPlainTake(t) {
  const field = t[4] | (t[5] << 8) | (t[6] << 16) | (t[7] * 0x1000000), size = t[8] | (t[9] << 8);
  // Most takes give the last frame's number, some (Circus Charlie, Spelunker, Cliffhanger) the count.
  const ends = (n) => {
    let o = 10;
    for (let f = 0; f < n && o <= t.length; f++) { o += 2 + 3 * (t[o] | (t[o + 1] << 8)); o += 2 + 2 * (t[o] | (t[o + 1] << 8)); }
    return o === t.length;
  };
  const last = ends(field + 1);
  if (!last && !ends(field)) throw new Error('not a plain take');
  const frames = last ? field + 1 : field;
  const out = [];
  let o = 10;
  for (let f = 0; f < frames; f++) {
    const c = t[o] | (t[o + 1] << 8);
    o += 2;
    const w = [];
    for (let k = 0; k < c; k++, o += 3) w.push([t[o] | (t[o + 1] << 8), t[o + 2]]);
    const ac = t[o] | (t[o + 1] << 8);
    o += 2;
    const a = [];
    for (let k = 0; k < ac; k++, o += 2) a.push([t[o], t[o + 1]]);
    out.push([w, a]);
  }
  return { magic: t.subarray(0, 4), size, frames: out, header: field };
}

/** Packs a plain take (gunzipped) with its layout; returns the bytes to gzip. */
export function packTake(plain, layout) {
  const { magic, size, frames, header } = readPlainTake(plain);
  const base = { field: 240, ntSize: 4096, ...layout };
  const l = { ...base, mirror: base.ntSize === 2048 ? null : layout.mirror ?? detectMirror(frames, size, base) };
  if (l.mirror !== 'vertical') l.world = null;
  const s = Object.fromEntries(STREAMS.map((k) => [k, new Bytes()]));

  // The world's 2×2 blocks as the run first shows them: what a block number stands for.
  const blocks = new Map();
  if (l.world) {
    const st = new Uint8Array(size);
    const seen = new Map();
    for (const [w] of frames) {
      for (const [i, v] of w) st[i] = v;
      for (const [i, v] of w) {
        if (i < l.nt || i >= l.nt + 2048 || !isTile(i, l)) continue;
        const c = cellOf(st, i, l), k = cellKey(c);
        if (seen.has(k)) continue;
        seen.set(k, v);
        const b = blockKey(c);
        if (!blocks.has(b)) blocks.set(b, [-1, -1, -1, -1]);
        blocks.get(b)[inBlock(c)] = v;
      }
    }
  }
  const world = new Map(), introduced = new Set(), dictionary = new Map();
  const audioSeen = OWNERS.map(() => new Map());
  const ntAll = ntIndices(l);

  let prev = new Uint8Array(size);
  let prevSprites = [];
  const cur = new Uint8Array(size);
  for (let f = 0; f < frames.length; f++) {
    const [w, a] = frames[f];
    cur.set(prev);
    for (const [i, v] of w) cur[i] = v;
    for (const [a, b] of copies(l)) for (let i = 0; i < 1024; i++) if (cur[l.nt + b * 1024 + i] !== cur[l.nt + a * 1024 + i]) throw new Error(`frame ${f}: nametable ${b} is not ${a}'s copy`);

    // the rest: every byte but the sprites and nametables
    const misc = [];
    for (let i = 0; i < size; i++) {
      if ((i >= l.oam && i < l.oam + 256) || (i >= l.nt && i < l.nt + l.ntSize)) continue;
      if (cur[i] !== prev[i]) misc.push(i);
    }
    s.misc.varint(misc.length);
    let last = -1;
    for (const i of misc) { s.misc.varint(i - last - 1); s.misc.push(cur[i] ^ prev[i]); last = i; }

    // background
    const nt = ntAll.filter((i) => cur[i] !== prev[i]);
    s.ntgap.varint(nt.length);
    last = l.nt - 1;
    for (const i of nt) {
      s.ntgap.varint(i - last - 1);
      last = i;
      if (!isTile(i, l) || !l.world) { (isTile(i, l) ? s.ntlit : s.ntattr).push(cur[i] ^ prev[i]); continue; }
      const c = cellOf(cur, i, l), k = cellKey(c);
      if (world.get(k) === cur[i]) { s.ntop.push(0); continue; }
      const b = blockKey(c), content = blocks.get(b);
      if (!introduced.has(b) && content && content[inBlock(c)] === cur[i]) {
        introduced.add(b);
        const id = content.join(',');
        if (!dictionary.has(id)) {
          dictionary.set(id, dictionary.size);
          s.ntop.push(1);
          for (const t of content) s.ntblock.push(t & 255);
          s.ntblock.push(content.reduce((m, t, j) => m | (t < 0 ? 1 << j : 0), 0));
        } else {
          s.ntop.push(2);
          s.ntblock.varint(dictionary.get(id));
        }
        for (let j = 0; j < 4; j++) if (content[j] >= 0) world.set(cellKey(cellInBlock(c, j)), content[j]);
        continue;
      }
      s.ntop.push(3);
      s.ntlit.push(cur[i]);
      world.set(k, cur[i]);
    }

    // sprites
    const sprites = visibleSprites(cur, l);
    packSprites(s, prevSprites, sprites);
    prevSprites = sprites;

    // sound
    const parts = OWNERS.map(() => []);
    const order = [];
    for (const [r, v] of a) {
      const o = OWNERS.indexOf(r & 0xc0);
      parts[o].push(r, v);
      order.push(o);
    }
    s.aorder.varint(order.length);
    for (let i = 0; i < order.length;) {
      let n = 1;
      while (i + n < order.length && order[i + n] === order[i] && n < 63) n++;
      s.aorder.push((order[i] << 6) | n);
      i += n;
    }
    for (let o = 0; o < 3; o++) {
      if (!parts[o].length) continue;
      const key = parts[o].join(',');
      const src = audioSeen[o].get(key);
      if (src !== undefined) { s.aop.push(1); s.aop.varint(f - src); }
      else { s.aop.push(0); s.audio.varint(parts[o].length / 2); for (const x of parts[o]) s.audio.push(x); }
      audioSeen[o].set(key, f);
    }
    prev = cur.slice();
  }

  const head = [...MAGIC, ...magic, frames.length & 255, (frames.length >> 8) & 255, (frames.length >> 16) & 255, frames.length >>> 24,
    size & 255, size >> 8, ...layoutBytes(l), header & 255, (header >> 8) & 255, (header >> 16) & 255, header >>> 24];
  const parts = STREAMS.map((k) => s[k].bytes);
  const out = new Uint8Array(head.length + 4 * parts.length + parts.reduce((n, p) => n + p.length, 0));
  out.set(head);
  let o = head.length;
  for (const p of parts) { out[o] = p.length & 255; out[o + 1] = (p.length >> 8) & 255; out[o + 2] = (p.length >> 16) & 255; out[o + 3] = p.length >>> 24; o += 4; }
  for (const p of parts) { out.set(p, o); o += p.length; }
  return { bytes: out, sizes: Object.fromEntries(STREAMS.map((k, i) => [k, parts[i].length])) };
}

function detectMirror(frames, size, l) {
  const st = new Uint8Array(size);
  let vertical = true, horizontal = true;
  for (const [w] of frames) {
    for (const [i, v] of w) st[i] = v;
    for (let i = 0; i < 1024 && (vertical || horizontal); i++) {
      if (st[l.nt + 2048 + i] !== st[l.nt + i] || st[l.nt + 3072 + i] !== st[l.nt + 1024 + i]) vertical = false;
      if (st[l.nt + 1024 + i] !== st[l.nt + i] || st[l.nt + 3072 + i] !== st[l.nt + 2048 + i]) horizontal = false;
    }
    if (!vertical && !horizontal) return null;
  }
  return vertical ? 'vertical' : 'horizontal';
}

function packSprites(s, prev, cur) {
  s.sop.varint(cur.length);
  const where = new Map(), byLook = new Map();
  prev.forEach((p, j) => {
    if (!where.has(p)) where.set(p, []);
    where.get(p).push(j);
    const k = look(p);
    if (!byLook.has(k)) byLook.set(k, []);
    byLook.get(k).push(j);
  });
  const used = new Uint8Array(prev.length);
  let at = 0;
  for (let i = 0; i < cur.length;) {
    const c = cur[i];
    // a run kept
    let run = 0;
    while (i + run < cur.length && at + run < prev.length && !used[at + run] && cur[i + run] === prev[at + run]) run++;
    if (run) {
      s.sop.push(0); s.sarg.varint(run);
      used.fill(1, at, at + run); at += run; i += run;
      continue;
    }
    // a run moved by one delta
    const starts = at < prev.length ? [at] : [];
    for (const j of byLook.get(look(c)) ?? []) if (!used[j] && j !== at) starts.push(j);
    let best = null;
    for (const j0 of starts) {
      const p = prev[j0];
      if (look(p) !== look(c)) continue;
      const dy = (sy(c) - sy(p)) & 255, dx = (sx(c) - sx(p)) & 255;
      if (!dx && !dy) continue;
      let n = 0;
      while (i + n < cur.length && j0 + n < prev.length && !used[j0 + n] && look(cur[i + n]) === look(prev[j0 + n])
        && ((sy(cur[i + n]) - sy(prev[j0 + n])) & 255) === dy && ((sx(cur[i + n]) - sx(prev[j0 + n])) & 255) === dx) n++;
      if (n >= 2 && (!best || n > best.n)) best = { n, j0, dx, dy };
    }
    if (best) {
      s.sop.push(6); s.sarg.varint(best.n); s.sarg.varint(zig(best.j0 - at)); s.sdelta.push(best.dx); s.sdelta.push(best.dy);
      used.fill(1, best.j0, best.j0 + best.n); at = best.j0 + best.n; i += best.n;
      continue;
    }
    // the same sprite from elsewhere in the last frame's list
    const same = (where.get(c) ?? []).find((j) => !used[j]);
    if (same !== undefined) {
      s.sop.push(1); s.sarg.varint(zig(same - at));
      used[same] = 1; at = same + 1; i++;
      continue;
    }
    // moved, maybe with a new tile (and attributes)
    let near = null;
    for (let j = 0; j < prev.length; j++) {
      if (used[j]) continue;
      const p = prev[j];
      const dy = (sy(c) - sy(p) + 128) & 255, dx = (sx(c) - sx(p) + 128) & 255;
      if (Math.abs(dx - 128) > 16 || Math.abs(dy - 128) > 16) continue;
      const cost = Math.abs(dx - 128) + Math.abs(dy - 128) + (j === at ? 0 : 1) + (sTile(p) === sTile(c) ? 0 : 2) + (sAttr(p) === sAttr(c) ? 0 : 4);
      if (!near || cost < near.cost) near = { cost, j, dx, dy };
    }
    if (near) {
      const p = prev[near.j];
      const sameAttr = sAttr(p) === sAttr(c);
      s.sop.push(sameAttr ? 4 : 5); s.sarg.varint(zig(near.j - at)); s.sdelta.push(near.dx); s.sdelta.push(near.dy);
      s.stile.push(sTile(c) ^ sTile(p));
      if (!sameAttr) s.stile.push(sAttr(c) ^ sAttr(p));
      used[near.j] = 1; at = near.j + 1; i++;
      continue;
    }
    const r = i ? cur[i - 1] : 0;
    s.sop.push(3);
    s.snew.push((sy(c) - sy(r)) & 255); s.snew.push((sTile(c) - sTile(r)) & 255); s.snew.push(sAttr(c) ^ sAttr(r)); s.snew.push((sx(c) - sx(r)) & 255);
    i++;
  }
}

function unpackSprites(r, prev) {
  const n = r.sop.varint();
  const cur = [];
  let at = 0;
  while (cur.length < n) {
    const op = r.sop.byte();
    if (op === 0) {
      const run = r.sarg.varint();
      for (let k = 0; k < run; k++) cur.push(prev[at + k]);
      at += run;
    } else if (op === 6) {
      const run = r.sarg.varint(), j0 = at + unzig(r.sarg.varint()), dx = r.sdelta.byte(), dy = r.sdelta.byte();
      for (let k = 0; k < run; k++) { const p = prev[j0 + k]; cur.push(make(sy(p) + dy, sTile(p), sAttr(p), sx(p) + dx)); }
      at = j0 + run;
    } else if (op === 1) {
      const j = at + unzig(r.sarg.varint());
      cur.push(prev[j]); at = j + 1;
    } else if (op === 4 || op === 5) {
      const j = at + unzig(r.sarg.varint()), dx = r.sdelta.byte(), dy = r.sdelta.byte(), p = prev[j];
      const tile = sTile(p) ^ r.stile.byte(), attr = op === 4 ? sAttr(p) : sAttr(p) ^ r.stile.byte();
      cur.push(make(sy(p) + dy - 128, tile, attr, sx(p) + dx - 128)); at = j + 1;
    } else {
      const q = cur.length ? cur[cur.length - 1] : 0;
      const d0 = r.snew.byte(), d1 = r.snew.byte(), d2 = r.snew.byte(), d3 = r.snew.byte();
      cur.push(make(sy(q) + d0, sTile(q) + d1, sAttr(q) ^ d2, sx(q) + d3));
    }
  }
  return cur;
}

/** Unpacks (gunzipped) packed bytes back into the plain take the players read. */
export function unpackTake(b) {
  for (let i = 0; i < 4; i++) if (b[i] !== MAGIC[i]) throw new Error('not a packed take');
  const frames = b[8] | (b[9] << 8) | (b[10] << 16) | (b[11] * 0x1000000), size = b[12] | (b[13] << 8);
  const l = readLayout(b, 14);
  let o = 14 + LAYOUT_BYTES;
  const header = b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] * 0x1000000);
  o += 4;
  const lengths = STREAMS.map((_, i) => b[o + 4 * i] | (b[o + 4 * i + 1] << 8) | (b[o + 4 * i + 2] << 16) | (b[o + 4 * i + 3] * 0x1000000));
  o += 4 * STREAMS.length;
  const r = {};
  STREAMS.forEach((k, i) => { r[k] = new Reader(b.subarray(o, o + lengths[i])); o += lengths[i]; });

  // the plain take, grown as it is written
  let out = new Uint8Array(1 << 20), n = 0;
  const put = (v) => { if (n === out.length) { const g = new Uint8Array(out.length * 2); g.set(out); out = g; } out[n++] = v; };
  for (let i = 0; i < 4; i++) put(b[4 + i]);
  put(header & 255); put((header >> 8) & 255); put((header >> 16) & 255); put(header >>> 24); put(size & 255); put(size >> 8);

  const state = new Uint8Array(size);
  writeSprites(state, l, []);
  const prev = new Uint8Array(size);
  const touched = new Uint8Array(size);
  const changed = [];
  const touch = (i) => { if (!touched[i]) { touched[i] = 1; changed.push(i); } };
  const world = new Map(), dictionary = [];
  const audioParts = OWNERS.map(() => new Map());
  let prevSprites = [];
  let first = true;
  for (let f = 0; f < frames; f++) {
    prev.set(state);
    let m = r.misc.varint(), at = -1;
    for (let k = 0; k < m; k++) { at += r.misc.varint() + 1; state[at] ^= r.misc.byte(); touch(at); }
    m = r.ntgap.varint(); at = l.nt - 1;
    const gaps = [];
    for (let k = 0; k < m; k++) { at += r.ntgap.varint() + 1; gaps.push(at); }
    for (const i of gaps) {
      touch(i);
      if (!isTile(i, l)) { state[i] ^= r.ntattr.byte(); continue; }
      if (!l.world) { state[i] ^= r.ntlit.byte(); continue; }
      const c = cellOf(state, i, l), k = cellKey(c), op = r.ntop.byte();
      if (op === 0) state[i] = world.get(k);
      else if (op === 1 || op === 2) {
        let content;
        if (op === 1) {
          const t = [r.ntblock.byte(), r.ntblock.byte(), r.ntblock.byte(), r.ntblock.byte()], holes = r.ntblock.byte();
          content = t.map((v, j) => (holes >> j & 1 ? -1 : v));
          dictionary.push(content);
        } else content = dictionary[r.ntblock.varint()];
        for (let j = 0; j < 4; j++) if (content[j] >= 0) world.set(cellKey(cellInBlock(c, j)), content[j]);
        state[i] = world.get(k);
      } else { state[i] = r.ntlit.byte(); world.set(k, state[i]); }
    }
    for (const [a, c] of copies(l)) for (const i of gaps) if (((i - l.nt) >> 10) === a) { state[i + (c - a) * 1024] = state[i]; touch(i + (c - a) * 1024); }
    const sprites = unpackSprites(r, prevSprites);
    prevSprites = sprites;
    writeSprites(state, l, sprites);
    for (let i = l.oam; i < l.oam + 256; i++) if (state[i] !== prev[i] || first) touch(i);
    first = false;

    // this frame's changed bytes, as the plain take has them
    const list = changed.filter((i) => state[i] !== prev[i] || f === 0).sort((x, y) => x - y);
    put(list.length & 255); put(list.length >> 8);
    for (const i of list) { put(i & 255); put(i >> 8); put(state[i]); }
    for (const i of changed) touched[i] = 0;
    changed.length = 0;

    // sound
    const count = r.aorder.varint(), order = [];
    while (order.length < count) { const c = r.aorder.byte(); for (let k = 0; k < (c & 63); k++) order.push(c >> 6); }
    const parts = [null, null, null];
    for (let o = 0; o < 3; o++) {
      if (!order.includes(o)) continue;
      if (r.aop.byte()) parts[o] = audioParts[o].get(f - r.aop.varint());
      else { const len = r.audio.varint(); parts[o] = []; for (let k = 0; k < 2 * len; k++) parts[o].push(r.audio.byte()); }
      audioParts[o].set(f, parts[o]);
    }
    put(count & 255); put(count >> 8);
    const pos = [0, 0, 0];
    for (const o of order) { put(parts[o][pos[o]]); put(parts[o][pos[o] + 1]); pos[o] += 2; }
  }
  return out.subarray(0, n);
}
