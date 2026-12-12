import { KIND } from './streamDecoder.js';

// Stable, distinguishable shades. colorId 0 is reserved and never woven.
const PALETTE_RGB = [
  [242, 239, 232], // 0 reserved; used as the "unknown" paper tone
  [38, 96, 168],
  [178, 58, 72],
  [46, 139, 87],
  [214, 158, 46],
  [112, 78, 152],
  [44, 152, 168],
  [201, 98, 42],
  [92, 122, 58],
  [166, 78, 128],
  [70, 70, 78],
  [226, 196, 120],
  [96, 160, 200],
  [130, 96, 60],
  [180, 200, 150],
  [208, 140, 140],
];

// ABGR little-endian 0xAABBGGRR for ImageData / canvas putImageData.
function abgr(r, g, b, a = 255) {
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

export const PAPER_ABGR = abgr(242, 239, 232);
export const GROUND_ABGR = abgr(250, 246, 226);
export const MISSING_ABGR = abgr(24, 24, 28);
export const MARK_CROSS_ABGR = abgr(255, 72, 72);

export function colorAbgr(colorId) {
  const [r, g, b] = PALETTE_RGB[colorId % PALETTE_RGB.length];
  return abgr(r, g, b);
}

export function colorRgbCss(colorId) {
  const [r, g, b] = PALETTE_RGB[colorId % PALETTE_RGB.length];
  return `rgb(${r}, ${g}, ${b})`;
}

export function buildColorLut(maxColorId) {
  const lut = new Uint32Array(Math.max(1, maxColorId + 1));
  for (let c = 1; c < lut.length; c++) lut[c] = colorAbgr(c);
  return lut;
}

export const HIGHLIGHT = Object.freeze({
  NONE: 0,
  GROUND: 1,
  MISSING: 2,
});

// Fill one row band [rowStart, rowEnd) of an ABGR pixel buffer at cellSize 1.
// The buffer is a plain Uint32Array view so the same code runs in Node and in
// workers; ownership of each row band belongs to exactly one worker.
export function fillPixelBand(params) {
  const {
    width,
    rowStart,
    rowEnd,
    colors,
    kind,
    lut,
    pixels,
    highlight = HIGHLIGHT.NONE,
  } = params;
  const base = rowStart * width;
  let p = base;
  for (let y = rowStart; y < rowEnd; y++) {
    for (let x = 0; x < width; x++, p++) {
      const k = kind[p];
      if (k === KIND.WOVEN) {
        pixels[p] = lut[colors[p]];
      } else if (k === KIND.GROUND) {
        pixels[p] =
          highlight === HIGHLIGHT.GROUND ? MARK_CROSS_ABGR : GROUND_ABGR;
      } else if (k === KIND.MISSING) {
        pixels[p] =
          highlight === HIGHLIGHT.MISSING ? MARK_CROSS_ABGR : MISSING_ABGR;
      } else {
        // PENDING: never invent a fill for data that has not arrived.
        pixels[p] = PAPER_ABGR;
      }
    }
  }
}
