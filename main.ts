// png-squeeze-01 — a lossless PNG optimizer, written from the PNG specification
// (RFC 2083 / ISO 15948) and the zlib manual. No third-party code: the decoder,
// the five PNG row filters, the colour-type reduction, the filter search and the
// PNG writer below are all original work by this entry's author.
//
// What it does, per screenshot (1280x720 RGBA, 8-bit):
//   1. Decodes the input PNG to raw RGBA.
//   2. Analyses the pixels: how many distinct colours (a palette form when at
//      most 256), whether every pixel is grey, whether every pixel is opaque,
//      and whether one transparent value can be keyed with tRNS instead of an
//      alpha channel.
//   3. Screens every form the analysis allows (palette by count, by luminance
//      and by first appearance; grey, grey+alpha, RGB, RGBA) under each filter
//      strategy (one fixed filter, minimum-sum, fewest-distinct-pairs, and
//      per-row brute force weighed by a real deflate of the row against the
//      32 KiB written before it), compressing each candidate at zlib level 6
//      and keeping the smallest, PLTE/tRNS chunk bytes counted.
//   4. Re-compresses the winner at zlib level 9 under a few settings and keeps
//      the smallest stream, then writes a minimal PNG (IHDR, PLTE, tRNS, one
//      IDAT, IEND).
// Every decision is a function of the image data only, so two runs write the
// same bytes. No wall clock, no randomness, no network, no files outside
// /input, /output and this program's own directory.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zc, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the polynomial PNG uses), table built at startup.
// ---------------------------------------------------------------------------
const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let value = 0; value < 256; value++) {
    let remainder = value;
    for (let bit = 0; bit < 8; bit++) {
      remainder = remainder & 1 ? 0xedb88320 ^ (remainder >>> 1) : remainder >>> 1;
    }
    table[value] = remainder;
  }
  return table;
})();

function crc32(bytes: Uint8Array, from: number, to: number): number {
  let crc = 0xffffffff;
  for (let i = from; i < to; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunks.
// ---------------------------------------------------------------------------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** One chunk (length, type, data, CRC) as its own byte array. */
function encodeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(ascii(type), 4);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** A PNG file: the signature, then each chunk in order. */
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  const parts = [SIGNATURE, ...chunks.map(([type, data]) => encodeChunk(type, data))];
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** IHDR's 13 data bytes, assembled from the fields' big-endian bytes. */
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  return new Uint8Array([
    width >>> 24, (width >>> 16) & 255, (width >>> 8) & 255, width & 255,
    height >>> 24, (height >>> 16) & 255, (height >>> 8) & 255, height & 255,
    8, colourType, 0, 0, 0,
  ]);
}

// ---------------------------------------------------------------------------
// PNG row filters (spec section 12.8). bpp = bytes per pixel of the form.
// ---------------------------------------------------------------------------
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const da = Math.abs(p - a);
  const db = Math.abs(p - b);
  const dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

/** One row filtered by `type` into out (length = stride). */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    return;
  }
  if (type === 2) {
    if (prev === null) {
      out.set(cur);
      return;
    }
    for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
    return;
  }
  if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(left, up, upLeft);
  }
}

/**
 * All five filtered versions of one row, computed in a single pass over the
 * row (every filter reads the same unfiltered neighbours). attempts[t] receives
 * filter t's bytes, each of length stride.
 */
function filterRowAll(cur: Uint8Array, prev: Uint8Array | null, bpp: number, attempts: Uint8Array[]): void {
  const n = cur.length;
  const none = attempts[0];
  const sub = attempts[1];
  const upF = attempts[2];
  const avg = attempts[3];
  const paethF = attempts[4];
  for (let i = 0; i < n; i++) {
    const v = cur[i];
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    none[i] = v;
    sub[i] = v - left;
    upF[i] = v - up;
    avg[i] = v - ((left + up) >> 1);
    paethF[i] = v - paeth(left, up, upLeft);
  }
}

/** Sum of |signed byte| over a filtered row: the minimum-sum heuristic cost. */
function signedSum(row: Uint8Array): number {
  let total = 0;
  for (const byte of row) total += byte > 127 ? 256 - byte : byte;
  return total;
}

/** Distinct adjacent byte pairs in a row, via a stamp table shared by caller. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let distinct = 0;
  let prev = row[0];
  for (let i = 1; i < row.length; i++) {
    const cur = row[i];
    const pair = (prev << 8) | cur;
    prev = cur;
    if (seen[pair] === stamp) continue;
    seen[pair] = stamp;
    distinct++;
  }
  return distinct;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (colour types 0, 2, 3, 4, 6, bit depth 8, no interlace).
// ---------------------------------------------------------------------------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** One inflated row unfiltered into out, given the row above (or null). */
function unfilterRow(ft: number, rawRow: Uint8Array, prevRow: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = rawRow.length;
  if (ft === 0) {
    out.set(rawRow);
    return;
  }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? out[x - bpp] : 0;
    const above = prevRow === null ? 0 : prevRow[x];
    const aboveLeft = prevRow !== null && x >= bpp ? prevRow[x - bpp] : 0;
    if (ft === 1) out[x] = rawRow[x] + left;
    else if (ft === 2) out[x] = rawRow[x] + above;
    else if (ft === 3) out[x] = rawRow[x] + ((left + above) >> 1);
    else out[x] = rawRow[x] + paeth(left, above, aboveLeft);
  }
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC on ${type}`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported bit depth / interlace');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`colour type ${colourType}`);
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND / no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length}, want ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    unfilterRow(ft, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), prev, bpp, samples.subarray(y * stride, (y + 1) * stride));
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    const kr = (key >>> 16) & 255;
    const kg = (key >>> 8) & 255;
    const kb = key & 255;
    for (let px = 0, s = 0; px < n; px++, s += 3) {
      const dst = px * 4;
      const r = samples[s];
      const g = samples[s + 1];
      const b = samples[s + 2];
      rgba[dst] = r;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = key >= 0 && r === kr && g === kg && b === kb ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let px = 0; px < n; px++) {
      const g = samples[px];
      const dst = px * 4;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let px = 0; px < n; px++) {
      const dst = px * 4;
      rgba[dst] = samples[px * 2];
      rgba[dst + 1] = samples[px * 2];
      rgba[dst + 2] = samples[px * 2];
      rgba[dst + 3] = samples[px * 2 + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      const alpha = trns !== null && e < trns.length ? trns[e] : 255;
      lut.set([palette[e * 3], palette[e * 3 + 1], palette[e * 3 + 2], alpha], e * 4);
    }
    for (let px = 0; px < n; px++) {
      const e = samples[px];
      if (e >= entries) throw new Error(`palette index ${e} of ${entries}`);
      rgba.set(lut.subarray(e * 4, e * 4 + 4), px * 4);
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis.
// ---------------------------------------------------------------------------
type Colour = { word: number; r: number; g: number; b: number; a: number; count: number; first: number };

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const counts = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  let opaque = true;
  let grey = true;
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = r | (g << 8) | (b << 16) | (a << 24);
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else {
          counts.set(word, 1);
          firstSeen.set(word, counts.size - 1);
        }
      } else counts.set(word, k + 1);
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [word, count] of counts) {
    colours.push({ word, r: word & 0xff, g: (word >>> 8) & 0xff, b: (word >>> 16) & 0xff, a: (word >>> 24) & 0xff, count, first: firstSeen.get(word) as number });
  }
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample, or RGB triple) the image may
 * key with tRNS instead of carrying an alpha channel: every non-opaque pixel
 * is exactly that value at alpha 0, and no opaque pixel holds that value.
 * -1 when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  if (ct === 0) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = rgba[i * 4];
    return out;
  }
  if (ct === 4) {
    const out = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      out[i * 2] = rgba[i * 4];
      out[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return out;
  }
  const out = new Uint8Array(n * 3);
  for (let i = 0; i < n; i++) {
    out[i * 3] = rgba[i * 4];
    out[i * 3 + 1] = rgba[i * 4 + 1];
    out[i * 3 + 2] = rgba[i * 4 + 2];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms.
// ---------------------------------------------------------------------------
function paletteOrder(colours: Colour[], order: 'count' | 'luminance' | 'first'): Colour[] {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    // Transparent entries first (ascending alpha), so tRNS stays short.
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(
  rgba: Uint8Array,
  colours: Colour[],
  order: 'count' | 'luminance' | 'first',
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
    indices[i] = index.get(word) as number;
  }
  return { plte, trns, indices };
}

/** A palette form's screening record, from its built palette. */
function paletteAsForm(
  p: { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array },
  filters: FilterChoice[],
): Form {
  return { colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters };
}

type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
};
// choice: a fixed filter 0..4, or 'minsum' (least signed-sum per row), 'pairs'
// (fewest distinct adjacent byte pairs per row), or 'brute' (per row, the
// filter whose deflate at level 6 against the 32 KiB written before it is
// smallest). Returns the filtered data: each row behind its filter byte.
// ---------------------------------------------------------------------------
type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at: 6 ranks rows the way the final level-9 stream does. */
const BRUTE_LEVEL = 6;

function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    // One fixed filter for every row: a single pass, no trials.
    for (let y = 0; y < height; y++) {
      const rowStart = y * stride;
      raw[y * (stride + 1)] = choice;
      filterRow(
        choice,
        samples.subarray(rowStart, rowStart + stride),
        y === 0 ? null : samples.subarray(rowStart - stride, rowStart),
        bpp,
        raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)),
      );
    }
    return raw;
  }
  const attempts: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) attempts.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let mark = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    const cur = samples.subarray(rowStart, rowStart + stride);
    const prev = y === 0 ? null : samples.subarray(rowStart - stride, rowStart);
    const at = y * (stride + 1);
    filterRowAll(cur, prev, bpp, attempts);
    const costs: number[] = [];
    if (choice === 'minsum') {
      for (let t = 0; t < 5; t++) costs.push(signedSum(attempts[t]));
    } else if (choice === 'pairs') {
      for (let t = 0; t < 5; t++) costs.push(pairsOf(attempts[t], seen, ++mark));
    } else {
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        const row = new Uint8Array(stride + 1);
        row[0] = t;
        row.set(attempts[t], 1);
        costs.push(deflateSync(row, { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length);
      }
    }
    let type = 0;
    for (let t = 1; t < 5; t++) if (costs[t] < costs[type]) type = t;
    raw[at] = type;
    raw.set(attempts[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening: every form the image allows, every filter strategy it is tried
// with, weighed by one zlib run at level 6 plus its PLTE/tRNS chunk bytes.
// ---------------------------------------------------------------------------
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zc.Z_DEFAULT_STRATEGY });

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    const orders: ['count' | 'luminance' | 'first', FilterChoice[]][] = [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
      ['first', [0]],
    ];
    for (const [order, filters] of orders) {
      forms.push(paletteAsForm(paletteForm(rgba, colours, order), filters));
    }
    // A palette holds a grey image in a third of the bytes of RGB, so when the
    // image is not grey the palette forms are the whole screen; a grey image
    // also tries its grey form below.
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

type Screened = { form: Form; choice: string; data: Uint8Array; zlib: Uint8Array; bytes: number };

function screen(rgba: Uint8Array, width: number, height: number): Screened {
  let best: Screened | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (process.env.MAKEFUN_DEBUG) {
        console.error(`  form ct=${form.colourType} bpp=${form.bpp} filter=${String(choice)} bytes=${bytes}`);
      }
      if (best === null || bytes < best.bytes) {
        best = { form, choice: String(choice), data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      }
    }
  }
  if (best === null) throw new Error('no form screened');
  return best;
}

// ---------------------------------------------------------------------------
// Final compression of the winning form: level 9 under a few settings, keep
// the smallest stream (the level-6 screen stream included as a fallback).
// ---------------------------------------------------------------------------
function bestDeflate(data: Uint8Array, fallback: Uint8Array): Uint8Array {
  let best = fallback;
  for (const opts of [
    { level: 9, memLevel: 9, strategy: zc.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: zc.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: zc.Z_DEFAULT_STRATEGY },
  ]) {
    const out = deflateSync(data, opts);
    if (out.length < best.length) best = out;
  }
  return best;
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [
    ['IHDR', ihdrOf(width, height, form.colourType)],
    ...(form.plte !== null ? [['PLTE', form.plte] as [string, Uint8Array][]] : []),
    ...(form.trns !== null ? [['tRNS', form.trns] as [string, Uint8Array][]] : []),
    ['IDAT', idat],
    ['IEND', new Uint8Array(0)],
  ];
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Entry point: one run answers every instance of the set.
// ---------------------------------------------------------------------------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const win = screen(rgba, width, height);
  const idat = bestDeflate(win.data, win.zlib);
  if (process.env.MAKEFUN_DEBUG) {
    console.error(`${id}: ct=${win.form.colourType} filter=${win.choice} final=${idat.length + 45 + (win.form.plte ? 12 + win.form.plte.length : 0) + (win.form.trns ? 12 + win.form.trns.length : 0)}`);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(width, height, win.form, idat));
}
