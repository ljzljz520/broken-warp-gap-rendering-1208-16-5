import { TAGS, parseHeader } from './format.js';
import { KIND } from './streamDecoder.js';

// Independent reference implementation: a straight offset walk over the complete
// band, sharing no parsing code with the streaming state machine.
export function decodeBand(bytes) {
  const header = parseHeader(bytes, 0);
  if (!header) throw new Error('band shorter than header');
  const { width, weftRows } = header;
  const colors = new Uint32Array(width * weftRows);
  const kind = new Uint8Array(width * weftRows);
  const marks = [];
  let off = header.headerLength;
  let row = 0;
  let cursor = 0;
  let currentColor = 0;
  let rowEnds = 0;

  function readVarint() {
    let result = 0;
    let shift = 0;
    let varBytes = 0;
    for (;;) {
      if (off >= bytes.length) throw new Error('unexpected end of band inside varint');
      const b = bytes[off++];
      varBytes++;
      if (varBytes > 5) throw new Error('varint too long');
      result |= (b & 0x7f) << shift;
      shift += 7;
      if ((b & 0x80) === 0) return result >>> 0;
    }
  }
  while (off < bytes.length) {
    const tag = bytes[off++];
    if (tag === TAGS.COLOR) {
      currentColor = readVarint();
    } else if (tag === TAGS.EMPTY || tag === TAGS.CELLS) {
      const count = readVarint();
      const cellKind = tag === TAGS.EMPTY ? KIND.GROUND : KIND.WOVEN;
      if (cellKind === KIND.WOVEN && currentColor === 0) {
        throw new Error('CELLS record before any COLOR record');
      }
      if (cursor + count > width) throw new Error(`row ${row} overflowed width`);
      const base = row * width + cursor;
      for (let k = 0; k < count; k++) {
        kind[base + k] = cellKind;
        if (cellKind === KIND.WOVEN) colors[base + k] = currentColor;
      }
      cursor += count;
    } else if (tag === TAGS.MARK) {
      const warp = readVarint();
      const weft = readVarint();
      const colorId = readVarint();
      if (warp >= width || weft >= weftRows) throw new Error('mark out of range');
      const idx = weft * width + warp;
      kind[idx] = KIND.MISSING;
      colors[idx] = colorId;
      marks.push({ warp, weft, colorId });
    } else if (tag === TAGS.ROW_END) {
      if (cursor !== width) throw new Error(`row ${row} incomplete at ROW_END`);
      row++;
      cursor = 0;
      rowEnds++;
    } else if (tag === TAGS.BAND_END) {
      if (rowEnds !== weftRows) throw new Error('BAND_END before all rows arrived');
      marks.sort((a, b) => a.weft - b.weft || a.warp - b.warp);
      return { header, width, weftRows, colors, kind, marks, length: bytes.length };
    } else {
      throw new Error(`unknown record tag 0x${tag.toString(16)} at offset ${off - 1}`);
    }
  }
  throw new Error('band ended without BAND_END');
}
