// The frames a run shows its level's field on — `shown` for mountRunPage's adapter (run-page.js,
// "Cutscenes") — by one rule for every game (the user, 2026-12-04: off, the black squares between
// the play go; nothing of the play may go with them):
//   1  the field on the map: the take's flag and the picture lit
//   2  the picture lit but not on the map, inside a span after its first field frame — the game
//      plays on somewhere the maps leave out or the take cannot place (Battletoads & Double Dragon's
//      space flight and rooms, TMNT III's sea, a shaking screen): never cut, the game's own picture
//   0  the rest — dark (PPUMASK's background off, or every background colour black), between the
//      spans, or before a span's first field frame (a level's card, its load): cut with the
//      cutscenes switch off, played with it on
//   shownOf({ frames, spans, flag, lit })   flag, lit: a byte per frame (1 or 0)

/** The NES colours that are black: columns $E-$F, and $0D, $1D ($2D, $3D are greys). */
export const isBlack = (c) => (c & 0x0f) >= 0x0e || (c & 0x2f) === 0x0d;
/** Lit: PPUMASK's background bit on and a background colour (the 16 bytes at `pal`) not black. */
export const litOf = (mask, palette) => (mask & 0x08 && !palette.every(isBlack) ? 1 : 0);

export function shownOf({ frames, spans, flag, lit }) {
  const shown = new Uint8Array(frames);
  for (let f = 0; f < frames; f++) shown[f] = flag[f] && lit[f] ? 1 : 0;
  for (const [, a, b] of spans) {
    let first = a;
    while (first <= b && !shown[first]) first++;
    for (let f = first; f <= b; f++) if (!shown[f] && lit[f]) shown[f] = 2;
  }
  return shown;
}
