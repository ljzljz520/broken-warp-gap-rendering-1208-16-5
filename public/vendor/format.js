// Binary band format (little-endian; integers use unsigned LEB128 except the header).
//
// Header: "FAB1" | u16 bandId | u16 width | u32 weftRows
// Records:
//   COLOR      0x01  colorId(leb)                         select fill color for subsequent cells
//   EMPTY      0x02  count(leb)                           long empty shuttle run: bare ground cells
//   CELLS      0x03  count(leb)                           `count` cells in the selected color
//   MARK       0x04  warp(leb) weft(leb) colorId(leb)     broken-warp mark; the cell at (warp, weft)
//                                                         is a missing-yarn lattice, not a ground cell
//   ROW_END    0x05                                      terminates one weft row
//   BAND_END   0x06                                      terminates the band
//   RETRACT    0x07  warp(leb) weft(leb)                  withdraws a previously confirmed mark;
//                                                         the lattice cell returns to whatever the
//                                                         row's run records had put there
export const TAGS = Object.freeze({
  COLOR: 0x01,
  EMPTY: 0x02,
  CELLS: 0x03,
  MARK: 0x04,
  ROW_END: 0x05,
  BAND_END: 0x06,
  RETRACT: 0x07,
});

export const MAGIC = 0x31424146; // "FAB1" little-endian
export const HEADER_LENGTH = 12;

export function encodeLeb128(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`LEB128 value out of range: ${value}`);
  }
  const out = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

export function leb128ByteLength(value) {
  return encodeLeb128(value).length;
}

export class BandEncoder {
  constructor(bandId, width, weftRows) {
    if (!Number.isInteger(width) || width <= 0 || width > 0xffff) {
      throw new RangeError(`bad width: ${width}`);
    }
    if (!Number.isInteger(weftRows) || weftRows <= 0 || weftRows > 0xffffffff) {
      throw new RangeError(`bad weftRows: ${weftRows}`);
    }
    this.bandId = bandId;
    this.width = width;
    this.weftRows = weftRows;
    this.chunks = [];
    const header = new Uint8Array(HEADER_LENGTH);
    const view = new DataView(header.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint16(4, bandId, true);
    view.setUint16(6, width, true);
    view.setUint32(8, weftRows, true);
    this.chunks.push(header);
    // Byte offsets at which each record starts, relative to the whole band.
    this.recordOffsets = [];
  }

  _push(parts) {
    const size = parts.reduce((n, p) => n + p.length, 0);
    const buf = new Uint8Array(size);
    let off = 0;
    for (const p of parts) {
      buf.set(p, off);
      off += p.length;
    }
    this.chunks.push(buf);
  }

  _recordStart() {
    // Offset of the next record = bytes emitted so far.
    let total = 0;
    for (const c of this.chunks) total += c.length;
    this.recordOffsets.push(total);
  }

  color(colorId) {
    this._recordStart();
    this._push([Uint8Array.of(TAGS.COLOR), Uint8Array.from(encodeLeb128(colorId))]);
    return this;
  }

  empty(count) {
    if (count <= 0) throw new RangeError(`empty count must be positive: ${count}`);
    this._recordStart();
    this._push([Uint8Array.of(TAGS.EMPTY), Uint8Array.from(encodeLeb128(count))]);
    return this;
  }

  cells(count) {
    if (count <= 0) throw new RangeError(`cells count must be positive: ${count}`);
    this._recordStart();
    this._push([Uint8Array.of(TAGS.CELLS), Uint8Array.from(encodeLeb128(count))]);
    return this;
  }

  mark(warp, weft, colorId) {
    this._recordStart();
    this._push([
      Uint8Array.of(TAGS.MARK),
      Uint8Array.from(encodeLeb128(warp)),
      Uint8Array.from(encodeLeb128(weft)),
      Uint8Array.from(encodeLeb128(colorId)),
    ]);
    return this;
  }

  rowEnd() {
    this._recordStart();
    this._push([Uint8Array.of(TAGS.ROW_END)]);
    return this;
  }

  retract(warp, weft) {
    this._recordStart();
    this._push([
      Uint8Array.of(TAGS.RETRACT),
      Uint8Array.from(encodeLeb128(warp)),
      Uint8Array.from(encodeLeb128(weft)),
    ]);
    return this;
  }

  finish() {
    this._recordStart();
    this._push([Uint8Array.of(TAGS.BAND_END)]);
    let total = 0;
    for (const c of this.chunks) total += c.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

export function parseHeader(bytes, offset = 0) {
  if (bytes.length - offset < HEADER_LENGTH) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, HEADER_LENGTH);
  if (view.getUint32(0, true) !== MAGIC) {
    throw new Error('bad band magic');
  }
  return {
    bandId: view.getUint16(4, true),
    width: view.getUint16(6, true),
    weftRows: view.getUint32(8, true),
    headerLength: HEADER_LENGTH,
  };
}
