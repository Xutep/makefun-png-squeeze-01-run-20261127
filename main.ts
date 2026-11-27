// PNG squeezer for make.fun png-squeeze-01-run-20261127.
// Reads 8 screenshots (1280x720 RGBA stored PNGs) from /input/<id>/image.png and
// writes each losslessly as the smallest PNG it can, to /output/<id>/image.png.
// Strategy, all stdlib-only and deterministic:
//   1. analyse the image: palette (<=256 colours), grey, grey+alpha, RGB, RGBA, or a
//      single transparent key via tRNS;
//   2. filter every row (fixed filters, minimum-sum, fewest-pairs, and per-row brute
//      force weighed by zlib) and screen every form/filter choice by zlib level 6;
//   3. encode the winner with a from-scratch DEFLATE encoder (lazy LZ77 matching
//      over hash chains + dynamic Huffman blocks, fixed-Huffman fallback), and keep
//      whichever of that and zlib level 9 is smaller.
// Runs as: node main.ts (Node 22, type stripping; this file is plain JavaScript).
// Env overrides for local runs: MAKEFUN_INPUT_DIR, MAKEFUN_OUTPUT_DIR.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32 / Adler
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any 8-bit non-interlaced PNG of colour type 0, 2, 3, 4 or 6 to RGBA.
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0) throw new Error('unsupported IHDR');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
  }
  if (!ended || !header || idat.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- image analysis
// Words of the RGBA bytes, read back from bytes (never from the word) for colour.
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// Whether every pixel is opaque, every pixel grey, and the colours when <= 256.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an alpha
// channel: every non-opaque pixel is that exact value at alpha 0, and no opaque
// pixel uses the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette entries: transparent ones first (by alpha), then by `order`.
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The forms an image can be written in: each {colourType, bpp, samples, plte, trns, filters}.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'minsum', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

// ---------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filtered raw data of `samples` by `choice`: a fixed filter type, 'minsum',
// 'pairs' or 'brute' (each row the filter whose zlib of the row after the
// previous 32 KiB is smallest), the lower type on a tie.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const SCREEN = Object.freeze({ level: 6, memLevel: 8 });
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form/filter choice by zlib level 6; return the winner.
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- DEFLATE encoder
// From-scratch DEFLATE (RFC 1951): lazy LZ77 matching over hash chains, then
// per-block dynamic Huffman (length-limited, zlib-style overflow fix) or fixed
// Huffman, whichever is smaller. Deterministic: no clock, no randomness.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len) {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}
function distSymbol(dist) {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Build code lengths from frequencies, capped at maxBits (zlib-style overflow fix).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let nz = 0;
  let only = -1;
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) {
      nz++;
      only = i;
    }
  }
  if (nz === 0) return lengths;
  if (nz === 1) {
    lengths[only] = 1;
    return lengths;
  }
  // Huffman tree by heap over [freq, node]; node = symbol index or internal id.
  const heap = [];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      const t = heap[p];
      heap[p] = heap[i];
      heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        const t = heap[m];
        heap[m] = heap[i];
        heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  const nodes = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) push([freq[i], nodes.length, i]), nodes.push({ sym: i, left: -1, right: -1 });
  let next = nodes.length;
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    nodes.push({ sym: -1, left: a[1], right: b[1] });
    push([a[0] + b[0], next, -1]);
    next++;
  }
  const root = heap[0][1];
  const depth = new Uint8Array(nodes.length);
  const stack = [[root, 0]];
  let maxLen = 0;
  while (stack.length > 0) {
    const [id, d] = stack.pop();
    depth[id] = d;
    const node = nodes[id];
    if (node.sym >= 0) {
      lengths[node.sym] = d;
      if (d > maxLen) maxLen = d;
    } else {
      stack.push([node.left, d + 1]);
      stack.push([node.right, d + 1]);
    }
  }
  if (maxLen <= maxBits) return lengths;
  // Overflow: rebuild with the package-merge algorithm (length-limited Huffman),
  // which always yields a complete code (Kraft sum 1) with lengths <= maxBits.
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  const out = new Uint8Array(n);
  // Items are {w, s} with s the symbols the item packages.
  let prev = syms.map((s) => ({ w: freq[s], s: [s] }));
  prev.sort((a, b) => a.w - b.w || a.s[0] - b.s[0]);
  const singletons = prev;
  for (let round = 1; round < maxBits; round++) {
    const packaged = [];
    for (let j = 0; j < prev.length; j += 2) {
      if (j + 1 < prev.length) packaged.push({ w: prev[j].w + prev[j + 1].w, s: prev[j].s.concat(prev[j + 1].s) });
      else packaged.push(prev[j]);
    }
    const merged = packaged.concat(singletons);
    merged.sort((a, b) => a.w - b.w || a.s[0] - b.s[0]);
    prev = merged;
  }
  const final = prev.slice().sort((a, b) => a.w - b.w || a.s[0] - b.s[0]).slice(0, 2 * m - 2);
  for (const item of final) for (const s of item.s) out[s]++;
  return out;
}

// Canonical Huffman codes from lengths: {codes, lengths}.
function canonicalCodes(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Array(maxBits + 1).fill(0);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, lengths };
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  constructor(capacity) {
    this.out = new Uint8Array(Math.max(1024, capacity));
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow(need) {
    if (this.pos + need > this.out.length) {
      const bigger = new Uint8Array(Math.max(this.out.length * 2, this.pos + need));
      bigger.set(this.out.subarray(0, this.pos));
      this.out = bigger;
    }
  }
  writeBits(value, len) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.grow(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(reverseBits(code, len), len);
  }
  finish() {
    if (this.bitCnt > 0) {
      this.grow(1);
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.out.subarray(0, this.pos);
  }
}

// Lazy LZ77 parse of data[start, end) into symbol arrays. head/prev are shared
// across chunks so matches may reference earlier data (within the 32K window).
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MAX_CHAIN = 4096;
const NICE_LEN = 128;

function hash3(d, p) {
  return ((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK;
}

function findMatch(d, pos, end, head, prev) {
  const n = end;
  const maxLen = Math.min(258, n - pos);
  if (maxLen < 3) return null;
  const h = hash3(d, pos);
  let cand = head[h];
  if (cand >= pos) cand = prev[cand];
  const limit = Math.max(0, pos - WINDOW);
  let bestLen = 2;
  let bestDist = 0;
  let chain = 0;
  while (cand >= limit && cand >= 0 && chain++ < MAX_CHAIN) {
    if (d[cand + bestLen] === d[pos + bestLen] && d[cand] === d[pos] && d[cand + 1] === d[pos + 1]) {
      let len = 0;
      while (len < maxLen && d[cand + len] === d[pos + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = pos - cand;
        if (len >= NICE_LEN) break;
      }
    }
    cand = prev[cand];
  }
  if (bestLen < 3) return null;
  return { len: bestLen, dist: bestDist };
}

// Parse one chunk; returns {litlen, dist, extra, starts} parallel arrays.
// litlen: literal byte (0-255), length symbol (257-285) or 256 (end, appended by caller).
// dist: distance symbol for matches, -1 for literals. extra: extra-bits value.
function parseChunk(d, start, end, head, prev) {
  const litlen = [];
  const dist = [];
  const extra = [];
  const n = end;
  let insertedUpTo = start - 1;
  const insertUpTo = (p) => {
    for (let q = insertedUpTo + 1; q <= p; q++) {
      if (q + 2 < n) {
        const h = hash3(d, q);
        prev[q] = head[h];
        head[h] = q;
      }
    }
    if (p > insertedUpTo) insertedUpTo = p;
  };
  let pos = start;
  while (pos < end) {
    let m = pos + 3 <= end ? findMatch(d, pos, end, head, prev) : null;
    if (m !== null) {
      if (pos + 1 + 3 <= end) {
        insertUpTo(pos + 1);
        const m2 = findMatch(d, pos + 1, end, head, prev);
        if (m2 !== null && m2.len > m.len) {
          litlen.push(d[pos]);
          dist.push(-1);
          extra.push(0);
          pos++;
          continue;
        }
      }
      const ls = lenSymbol(m.len);
      const li = ls - 257;
      litlen.push(ls);
      dist.push(distSymbol(m.dist));
      extra.push(((m.len - LEN_BASE[li]) << 13) | (m.dist - DIST_BASE[distSymbol(m.dist)]));
      insertUpTo(pos + m.len - 1);
      pos += m.len;
    } else {
      litlen.push(d[pos]);
      dist.push(-1);
      extra.push(0);
      insertUpTo(pos);
      pos++;
    }
  }
  return { litlen, dist, extra };
}

// Fixed Huffman tables (RFC 1951 section 3.2.6).
function fixedTables() {
  const litLen = new Uint8Array(288);
  for (let i = 0; i < 144; i++) litLen[i] = 8;
  for (let i = 144; i < 256; i++) litLen[i] = 9;
  for (let i = 256; i < 280; i++) litLen[i] = 7;
  for (let i = 280; i < 288; i++) litLen[i] = 8;
  const distLen = new Uint8Array(30).fill(5);
  return { lit: canonicalCodes(litLen), dist: canonicalCodes(distLen) };
}
const FIXED = fixedTables();

// RLE-encode joined code lengths into [code-length symbol, repeat] pairs.
function rleCodeLengths(joined) {
  const out = [];
  let i = 0;
  while (i < joined.length) {
    const v = joined[i];
    let run = 1;
    while (i + run < joined.length && joined[i + run] === v) run++;
    if (v === 0) {
      while (run >= 11) {
        const take = Math.min(run, 138);
        out.push([18, take]);
        run -= take;
      }
      if (run >= 3) {
        out.push([17, run]);
        run = 0;
      }
      while (run > 0) {
        out.push([0, 1]);
        run--;
      }
    } else {
      out.push([v, 1]);
      run--;
      while (run >= 3) {
        const take = Math.min(run, 6);
        out.push([16, take]);
        run -= take;
      }
      while (run > 0) {
        out.push([v, 1]);
        run--;
      }
    }
    i += 1;
    // Advance past the run just consumed: the pairs above cover exactly the
    // run's items, so the total covered so far is the next position.
    let consumed = 0;
    for (const [, r] of out) consumed += r;
    i = consumed;
  }
  return out;
}

// Encode one block of symbols (litlen/dist/extra arrays, end symbol 256 already
// appended) into `bw` as either a fixed or a dynamic Huffman block, whichever
// costs fewer bits. `isFinal` sets BFINAL.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function encodeBlock(sym, bw, isFinal) {
  const n = sym.litlen.length;
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < n; i++) {
    litFreq[sym.litlen[i]]++;
    if (sym.dist[i] >= 0) distFreq[sym.dist[i]]++;
  }
  // Dynamic tables.
  const litLengths = buildLengths(litFreq, 15);
  let distLengths = buildLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) {
    distLengths = new Uint8Array(30);
    distLengths[0] = 1;
  }
  let hlit = 29;
  while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
  const litCount = 257 + hlit;
  let hdist = 29;
  while (hdist > 0 && distLengths[hdist] === 0) hdist--;
  const distCount = 1 + hdist;
  const joined = new Uint8Array(litCount + distCount);
  joined.set(litLengths.subarray(0, litCount), 0);
  joined.set(distLengths.subarray(0, distCount), litCount);
  const rle = rleCodeLengths(joined);
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLengths = buildLengths(clFreq, 7);
  let hclen = 18;
  while (hclen > 3 && clLengths[CL_ORDER[hclen]] === 0) hclen--;
  const clCount = hclen + 1;
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengths);
  let dynBits = 3 + 5 + 5 + 4 + clCount * 3;
  for (const [s] of rle) {
    dynBits += clLengths[s];
    if (s === 16) dynBits += 2;
    else if (s === 17) dynBits += 3;
    else if (s === 18) dynBits += 7;
  }
  for (let i = 0; i < n; i++) {
    const s = sym.litlen[i];
    dynBits += litLengths[s];
    if (s >= 257 && s <= 285) dynBits += LEN_EXTRA[s - 257];
    if (sym.dist[i] >= 0) dynBits += distLengths[sym.dist[i]] + DIST_EXTRA[sym.dist[i]];
  }
  let fixedBits = 3;
  for (let i = 0; i < n; i++) {
    const s = sym.litlen[i];
    fixedBits += FIXED.lit.lengths[s];
    if (s >= 257 && s <= 285) fixedBits += LEN_EXTRA[s - 257];
    if (sym.dist[i] >= 0) fixedBits += 5 + DIST_EXTRA[sym.dist[i]];
  }
  const writeSymbol = (tables, i) => {
    const s = sym.litlen[i];
    bw.writeCode(tables.lit.codes[s], tables.lit.lengths[s]);
    if (s >= 257 && s <= 285) {
      const li = s - 257;
      const lenVal = sym.extra[i] >> 13;
      if (LEN_EXTRA[li] > 0) bw.writeBits(lenVal, LEN_EXTRA[li]);
      const ds = sym.dist[i];
      bw.writeCode(tables.dist.codes[ds], tables.dist.lengths[ds]);
      const distVal = sym.extra[i] & 0x1fff;
      if (DIST_EXTRA[ds] > 0) bw.writeBits(distVal, DIST_EXTRA[ds]);
    }
  };
  if (fixedBits <= dynBits) {
    bw.writeBits(isFinal ? 1 : 0, 1);
    bw.writeBits(1, 2); // BTYPE = 01 fixed
    for (let i = 0; i < n; i++) writeSymbol(FIXED, i);
    return;
  }
  bw.writeBits(isFinal ? 1 : 0, 1);
  bw.writeBits(2, 2); // BTYPE = 10 dynamic
  bw.writeBits(litCount - 257, 5);
  bw.writeBits(distCount - 1, 5);
  bw.writeBits(clCount - 4, 4);
  for (let k = 0; k < clCount; k++) bw.writeBits(clLengths[CL_ORDER[k]], 3);
  for (const [s, r] of rle) {
    bw.writeCode(clCodes.codes[s], clLengths[s]);
    if (s === 16) bw.writeBits(r - 3, 2);
    else if (s === 17) bw.writeBits(r - 3, 3);
    else if (s === 18) bw.writeBits(r - 11, 7);
  }
  const dynTables = { lit: litCodes, dist: distCodes };
  for (let i = 0; i < n; i++) writeSymbol(dynTables, i);
}

// Raw DEFLATE stream of `data` (no zlib wrapper): split into blocks of at most
// 262144 input bytes, each parsed with the shared hash chains.
function deflateRaw(data) {
  const bw = new BitWriter(data.length + 1024);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(data.length).fill(-1);
  const BLOCK = 262144;
  const chunks = [];
  for (let start = 0; start < data.length; start += BLOCK) {
    chunks.push(parseChunk(data, start, Math.min(data.length, start + BLOCK), head, prev));
  }
  if (chunks.length === 0) chunks.push({ litlen: [], dist: [], extra: [] });
  chunks.forEach((c, ci) => {
    c.litlen.push(256);
    c.dist.push(-1);
    c.extra.push(0);
    encodeBlock(c, bw, ci === chunks.length - 1);
  });
  return bw.finish();
}

// A whole zlib stream of `data` from the from-scratch encoder.
function deflateZlib(data) {
  const raw = deflateRaw(data);
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[2 + raw.length] = (ad >>> 24) & 0xff;
  out[2 + raw.length + 1] = (ad >>> 16) & 0xff;
  out[2 + raw.length + 2] = (ad >>> 8) & 0xff;
  out[2 + raw.length + 3] = ad & 0xff;
  return out;
}

// The smaller of the from-scratch encoder and zlib level 9 for `data`.
function bestZlib(data) {
  const mine = deflateZlib(data);
  const zlib = deflateSync(data, { level: 9, memLevel: 9 });
  return mine.length <= zlib.length ? mine : new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  const idat = bestZlib(best.data);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, idat));
}
