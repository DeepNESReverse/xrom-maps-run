#!/usr/bin/env node
// Packs a take, unpacks it, and checks every frame against the original — the state (hidden
// sprites as the unpacker writes them) and the sound chip's writes — then prints the sizes.
//
//   node bench/take-codec-check.mjs <take.bin.gz> <layout.json>
//
// layout.json: { "oam": 96, "pal": 352, "nt": 384, "field": 220,
//                "world": { "area": 0, "mapX": 2, "mapY": 4, "scrollX": 8, "scrollY": 10 } }
import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { canonical, packTake, readPlainTake, unpackTake } from '../src/take-codec.js';

const [takePath, layoutPath] = process.argv.slice(2);
const plain = gunzipSync(readFileSync(takePath));
const layout = JSON.parse(readFileSync(layoutPath, 'utf8'));

let t = Date.now();
const { bytes, sizes } = packTake(plain, layout);
const packed = gzipSync(bytes, { level: 9 });
const packMs = Date.now() - t;
t = Date.now();
const back = unpackTake(gunzipSync(packed));
const unpackMs = Date.now() - t;

const a = readPlainTake(plain), b = readPlainTake(back);
if (a.frames.length !== b.frames.length) throw new Error(`frames: ${a.frames.length} → ${b.frames.length}`);
const sa = new Uint8Array(a.size), sb = new Uint8Array(b.size);
let bad = 0;
for (let f = 0; f < a.frames.length; f++) {
  for (const [i, v] of a.frames[f][0]) sa[i] = v;
  for (const [i, v] of b.frames[f][0]) sb[i] = v;
  const want = canonical(sa, layout);
  let same = want.every((v, i) => v === sb[i]);
  const wa = a.frames[f][1].flat().join(','), wb = b.frames[f][1].flat().join(',');
  if (!same || wa !== wb) {
    if (++bad <= 3) {
      const at = [...want].map((v, i) => (v === sb[i] ? -1 : i)).filter((i) => i >= 0).slice(0, 8);
      console.log(`frame ${f}: state differs at ${at.join(' ')}${wa === wb ? '' : ', sound differs'}`);
    }
  }
}
console.log(`${a.frames.length} frames, ${bad} differ`);
console.log(`plain take: ${(readFileSync(takePath).length / 1024) | 0} KB gzip → packed ${(packed.length / 1024) | 0} KB gzip (pack ${packMs} ms, unpack ${unpackMs} ms)`);
for (const [k, n] of Object.entries(sizes)) process.stdout.write(`${k} ${(n / 1024) | 0}K  `);
console.log();
process.exit(bad ? 1 : 0);
