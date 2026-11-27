// Squeeze screenshots into the smallest PNG: a lossless PNG recompressor.
//
// Reads each instance's stored RGBA PNG from /input/<id>/image.png and writes
// the same pixels back as the smallest PNG it can build: the narrowest colour
// type that stays lossless (grey, palette, grey+alpha, RGB or RGBA, with a
// tRNS chunk where a single transparent colour allows one), PNG filters chosen
// per row by an entropy estimate (an all-Paeth variant is tried too and the
// smaller deflate wins), and zlib at level 9. Deterministic: no clock, no
// randomness, no environment reads beyond the input/output directories.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- CRC32 ----
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, body, tail]);
}

// --------------------------------------------------------------- Paeth -----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// -------------------------------------------------------------- Decoding ---
// Expands any 8-bit non-interlaced PNG the checker accepts into RGBA pixels.
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const channels = colourType === 0 || colourType === 3 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = Buffer.alloc(width * height * 4);
  const trnsGrey = trns && colourType === 0 ? trns.readUInt16BE(0) : -1;
  const trnsR = trns && colourType === 2 ? trns.readUInt16BE(0) : -1;
  const trnsG = trns && colourType === 2 ? trns.readUInt16BE(2) : -1;
  const trnsB = trns && colourType === 2 ? trns.readUInt16BE(4) : -1;
  let prev = null;
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const row = Buffer.from(raw.subarray(rp, rp + stride));
    rp += stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? row[x - channels] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      row[x] = v;
    }
    let dp = y * width * 4;
    if (colourType === 6) {
      row.copy(rgba, dp);
    } else if (colourType === 2) {
      for (let x = 0, sp = 0; x < width; x++, sp += 3, dp += 4) {
        const r = row[sp];
        const g = row[sp + 1];
        const b = row[sp + 2];
        rgba[dp] = r;
        rgba[dp + 1] = g;
        rgba[dp + 2] = b;
        rgba[dp + 3] = r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
      }
    } else if (colourType === 0) {
      for (let x = 0; x < width; x++, dp += 4) {
        const g = row[x];
        rgba[dp] = g;
        rgba[dp + 1] = g;
        rgba[dp + 2] = g;
        rgba[dp + 3] = g === trnsGrey ? 0 : 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, sp = 0; x < width; x++, sp += 2, dp += 4) {
        const g = row[sp];
        rgba[dp] = g;
        rgba[dp + 1] = g;
        rgba[dp + 2] = g;
        rgba[dp + 3] = row[sp + 1];
      }
    } else {
      for (let x = 0; x < width; x++, dp += 4) {
        const idx = row[x] * 3;
        rgba[dp] = palette[idx];
        rgba[dp + 1] = palette[idx + 1];
        rgba[dp + 2] = palette[idx + 2];
        rgba[dp + 3] = trns && row[x] < trns.length ? trns[row[x]] : 255;
      }
    }
    prev = row;
  }
  return { width, height, rgba };
}

// -------------------------------------------------------------- Analysis ---
function analyse(rgba) {
  const counts = new Map();
  let allOpaque = true;
  let allGrey = true;
  let singleTransparent = true;
  let transparentRgb = -1;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) {
      allOpaque = false;
      if (a !== 0) {
        singleTransparent = false;
      } else {
        const rgb = (r << 16) | (g << 8) | b;
        if (transparentRgb === -1) transparentRgb = rgb;
        else if (transparentRgb !== rgb) singleTransparent = false;
      }
    }
  }
  return { counts, allOpaque, allGrey, singleTransparent, transparentRgb };
}

// ------------------------------------------------------- Channel packing ---
// Returns { colourType, bpp, rows, plte, trns } where rows is the unpacked
// per-scanline channel data (no filter bytes yet).
function pack(rgba, width, height, info) {
  const pixels = width * height;
  if (info.allGrey && info.allOpaque) {
    const rows = Buffer.alloc(pixels);
    for (let p = 0, i = 0; p < pixels; p++, i += 4) rows[p] = rgba[i];
    return { colourType: 0, bpp: 1, rows, plte: null, trns: null };
  }
  if (info.counts.size <= 256) {
    const entries = [...info.counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const plte = Buffer.alloc(entries.length * 3);
    const indexOf = new Map();
    let lastAlpha = -1;
    entries.forEach(([key], idx) => {
      plte[idx * 3] = key >>> 24;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      indexOf.set(key, idx);
      if ((key & 0xff) !== 255) lastAlpha = idx;
    });
    let trns = null;
    if (lastAlpha >= 0) {
      trns = Buffer.alloc(lastAlpha + 1, 255);
      entries.forEach(([key], idx) => {
        if (idx <= lastAlpha) trns[idx] = key & 0xff;
      });
    }
    const rows = Buffer.alloc(pixels);
    for (let p = 0, i = 0; p < pixels; p++, i += 4) {
      const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
      rows[p] = indexOf.get(key);
    }
    return { colourType: 3, bpp: 1, rows, plte, trns };
  }
  if (info.allGrey) {
    if (info.singleTransparent) {
      const rows = Buffer.alloc(pixels);
      for (let p = 0, i = 0; p < pixels; p++, i += 4) rows[p] = rgba[i];
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE((info.transparentRgb >> 16) & 0xff, 0);
      return { colourType: 0, bpp: 1, rows, plte: null, trns };
    }
    const rows = Buffer.alloc(pixels * 2);
    for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 4, o += 2) {
      rows[o] = rgba[i];
      rows[o + 1] = rgba[i + 3];
    }
    return { colourType: 4, bpp: 2, rows, plte: null, trns: null };
  }
  if (info.allOpaque) {
    const rows = Buffer.alloc(pixels * 3);
    for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 4, o += 3) {
      rows[o] = rgba[i];
      rows[o + 1] = rgba[i + 1];
      rows[o + 2] = rgba[i + 2];
    }
    return { colourType: 2, bpp: 3, rows, plte: null, trns: null };
  }
  if (info.singleTransparent) {
    const rows = Buffer.alloc(pixels * 3);
    for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 4, o += 3) {
      rows[o] = rgba[i];
      rows[o + 1] = rgba[i + 1];
      rows[o + 2] = rgba[i + 2];
    }
    const trns = Buffer.alloc(6);
    trns.writeUInt16BE((info.transparentRgb >> 16) & 0xff, 0);
    trns.writeUInt16BE((info.transparentRgb >> 8) & 0xff, 2);
    trns.writeUInt16BE(info.transparentRgb & 0xff, 4);
    return { colourType: 2, bpp: 3, rows, plte: null, trns };
  }
  return { colourType: 6, bpp: 4, rows: Buffer.from(rgba), plte: null, trns: null };
}

// -------------------------------------------------------------- Filtering --
// The entropy estimate favours the filter whose output bytes are most skewed;
// deflate's Huffman stage then spends the fewest bits on that row.
// clog[i] = i * log2(i), for entropy estimates of a filtered row.
const CLOG = new Float64Array(8192);
for (let i = 2; i < CLOG.length; i++) CLOG[i] = i * Math.log2(i);

function filterCost(row, prev, bpp, filter, scratch, hist) {
  hist.fill(0);
  const n = row.length;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = row[x];
    if (filter === 1) v = (v - a) & 0xff;
    else if (filter === 2) v = (v - b) & 0xff;
    else if (filter === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else if (filter === 4) v = (v - paeth(a, b, c)) & 0xff;
    scratch[x] = v;
    hist[v]++;
  }
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += CLOG[hist[v]];
  return sum;
}

function applyFilter(row, prev, bpp, filter, out, outPos) {
  const n = row.length;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v = row[x];
    if (filter === 1) v = (v - a) & 0xff;
    else if (filter === 2) v = (v - b) & 0xff;
    else if (filter === 3) v = (v - ((a + b) >> 1)) & 0xff;
    else if (filter === 4) v = (v - paeth(a, b, c)) & 0xff;
    out[outPos + x] = v;
  }
}

function filteredStream(rows, width, height, bpp, mode) {
  const rowBytes = width * bpp;
  const out = Buffer.alloc(height * (rowBytes + 1));
  const scratch = Buffer.alloc(rowBytes);
  const hist = new Int32Array(256);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * rowBytes, (y + 1) * rowBytes);
    const outPos = y * (rowBytes + 1);
    let filter = 4;
    if (mode === 'adaptive') {
      let best = -Infinity;
      filter = 0;
      for (let f = 0; f < 5; f++) {
        const cost = filterCost(row, prev, bpp, f, scratch, hist);
        if (cost > best) {
          best = cost;
          filter = f;
        }
      }
    }
    out[outPos] = filter;
    applyFilter(row, prev, bpp, filter, out, outPos + 1);
    prev = row;
  }
  return out;
}

// --------------------------------------------------------------- Encoding --
function encodePng(width, height, packed) {
  const { colourType, bpp, rows, plte, trns } = packed;
  const adaptive = filteredStream(rows, width, height, bpp, 'adaptive');
  const paethOnly = filteredStream(rows, width, height, bpp, 'paeth');
  let best = deflateSync(adaptive, { level: 9 });
  const alt = deflateSync(adaptive, { level: 9, strategy: constants.Z_FILTERED });
  if (alt.length < best.length) best = alt;
  const alt2 = deflateSync(paethOnly, { level: 9 });
  if (alt2.length < best.length) best = alt2;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', best));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ------------------------------------------------------------------ Main ---
for (const id of readdirSync(INPUT_DIR).sort()) {
  const src = readFileSync(join(INPUT_DIR, id, 'image.png'));
  const { width, height, rgba } = decodePng(src);
  const packed = pack(rgba, width, height, analyse(rgba));
  const out = encodePng(width, height, packed);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
