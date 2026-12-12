import { TAGS, parseHeader, HEADER_LENGTH } from './format.js';

// Cell kinds. 0 means "not decoded yet" and must never be rendered as a color.
export const KIND = Object.freeze({
  PENDING: 0,
  WOVEN: 1,
  GROUND: 2,
  MISSING: 3,
});

const VARINT_COUNTS = {
  [TAGS.COLOR]: 1,
  [TAGS.EMPTY]: 1,
  [TAGS.CELLS]: 1,
  [TAGS.MARK]: 3,
  [TAGS.ROW_END]: 0,
  [TAGS.BAND_END]: 0,
  [TAGS.RETRACT]: 2,
};

export class StreamBandDecoder {
  constructor() {
    this.header = null;
    this.width = 0;
    this.weftRows = 0;
    this.colors = null;
    this.kind = null;
    this.marks = [];
    this.retractions = [];
    this.completedRows = 0;
    this.done = false;

    this._headerBytes = [];
    this._tag = 0;
    this._need = -1;
    this._vars = [];
    // Varint accumulator.
    this._u32 = 0;
    this._shift = 0;
    this._varBytes = 0;
    this._cursor = 0; // column within the current weft row
    this._currentColor = 0;
    this._finished = false;
    // Per-cell memory of what a MARK overrode, so a later RETRACT can put the
    // run-record classification back. Keyed by cell index.
    this._overrides = new Map();
    // Outstanding mark per cell index; a cell holds at most one confirmed mark.
    this._markIndex = new Map();
  }

  get totalCellsPainted() {
    return this.completedRows * this.width;
  }

  write(chunk) {
    if (this._finished) throw new Error('decoder already finished');
    let i = 0;
    if (!this.header) {
      while (i < chunk.length && this._headerBytes.length < HEADER_LENGTH) {
        this._headerBytes.push(chunk[i++]);
      }
      if (this._headerBytes.length === HEADER_LENGTH) {
        this.header = parseHeader(Uint8Array.from(this._headerBytes), 0);
        this.width = this.header.width;
        this.weftRows = this.header.weftRows;
        const n = this.width * this.weftRows;
        this.colors = new Uint32Array(n);
        this.kind = new Uint8Array(n);
      } else {
        return this;
      }
    }

    while (i < chunk.length) {
      if (this._need < 0) {
        const tag = chunk[i++];
        if (!(tag in VARINT_COUNTS)) throw new Error(`unknown record tag 0x${tag.toString(16)}`);
        this._tag = tag;
        this._need = VARINT_COUNTS[tag];
        this._vars = [];
        this._u32 = 0;
        this._shift = 0;
        this._varBytes = 0;
        if (this._need === 0) {
          this._dispatch();
          continue;
        }
      }
      while (this._need > 0 && i < chunk.length) {
        const byte = chunk[i++];
        this._varBytes++;
        if (this._varBytes > 5) throw new Error('varint too long');
        this._u32 |= (byte & 0x7f) << this._shift;
        this._shift += 7;
        if ((byte & 0x80) === 0) {
          if (this._u32 > 0xffffffff) throw new Error('varint overflow');
          this._vars.push(this._u32 >>> 0);
          this._u32 = 0;
          this._shift = 0;
          this._varBytes = 0;
          this._need--;
        }
      }
      if (this._need === 0) this._dispatch();
    }
    return this;
  }

  finish() {
    if (this._finished) return this;
    if (!this.header || this._need !== -1) {
      throw new Error('truncated band: a record was cut mid-stream');
    }
    if (!this.done) throw new Error('truncated band: BAND_END missing');
    if (this.completedRows !== this.weftRows) {
      throw new Error('truncated band: not all weft rows received');
    }
    this._finished = true;
    return this;
  }

  _dispatch() {
    const tag = this._tag;
    const v = this._vars;
    this._tag = 0;
    this._need = -1;
    this._vars = [];

    if (tag === TAGS.COLOR) {
      // The new shade only takes effect once its whole id has arrived.
      this._currentColor = v[0];
      return;
    }
    if (tag === TAGS.EMPTY || tag === TAGS.CELLS) {
      const count = v[0];
      const isGround = tag === TAGS.EMPTY;
      if (!isGround && this._currentColor === 0) {
        throw new Error('CELLS record before any COLOR record');
      }
      if (this._cursor + count > this.width) {
        throw new Error(`row ${this.completedRows} overflowed width ${this.width}`);
      }
      const base = this.completedRows * this.width + this._cursor;
      const cellKind = isGround ? KIND.GROUND : KIND.WOVEN;
      for (let k = 0; k < count; k++) {
        const idx = base + k;
        this.kind[idx] = cellKind;
        if (!isGround) this.colors[idx] = this._currentColor;
      }
      this._cursor += count;
      return;
    }
    if (tag === TAGS.MARK) {
      const [warp, weft, colorId] = v;
      if (warp >= this.width || weft >= this.weftRows) {
        throw new Error(`mark out of range: warp=${warp} weft=${weft}`);
      }
      const idx = weft * this.width + warp;
      const existing = this._markIndex.get(idx);
      if (existing) {
        // Re-confirming an already broken lattice only updates the shade.
        existing.colorId = colorId;
        this.colors[idx] = colorId;
        return;
      }
      this._overrides.set(idx, { kind: this.kind[idx], color: this.colors[idx] });
      // Marks override whatever the row's run records put on the lattice.
      this.kind[idx] = KIND.MISSING;
      this.colors[idx] = colorId;
      const mark = { warp, weft, colorId };
      this._markIndex.set(idx, mark);
      this.marks.push(mark);
      return;
    }
    if (tag === TAGS.RETRACT) {
      const [warp, weft] = v;
      if (warp >= this.width || weft >= this.weftRows) {
        throw new Error(`retract out of range: warp=${warp} weft=${weft}`);
      }
      const idx = weft * this.width + warp;
      const mark = this._markIndex.get(idx);
      if (!mark) {
        throw new Error(`retract without a confirmed mark: warp=${warp} weft=${weft}`);
      }
      this._markIndex.delete(idx);
      this.marks.splice(this.marks.indexOf(mark), 1);
      const base = this._overrides.get(idx);
      this._overrides.delete(idx);
      this.kind[idx] = base.kind;
      this.colors[idx] = base.color;
      this.retractions.push({ warp, weft, colorId: mark.colorId });
      return;
    }
    if (tag === TAGS.ROW_END) {
      if (this._cursor !== this.width) {
        throw new Error(
          `row ${this.completedRows} ended with ${this._cursor} of ${this.width} cells`,
        );
      }
      this.completedRows++;
      this._cursor = 0;
      return;
    }
    if (tag === TAGS.BAND_END) {
      if (this.completedRows !== this.weftRows) {
        throw new Error('BAND_END before all rows arrived');
      }
      this.done = true;
    }
  }
}
