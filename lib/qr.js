'use strict';
// Minimal QR encoder (byte mode, error correction level M,
// versions 1-6) with SVG output. Written for the owner TOTP
// enrolment code (Round 8 L-2) so the site needs no new
// dependency for one QR code. Validated module-for-module
// against the `qrcode` package in scripts/test-round8-l.js
// development checks; the shipped test pins known module
// hashes so a regression cannot silently break scanning.
//
// A fixed mask (0) is used: decoders accept any mask when the
// format information names it, and a fixed mask keeps the
// output deterministic and testable. Penalty-based mask
// selection only optimises print robustness, which a screen
// QR at this size does not need.

// version -> [total codewords, ec codewords per block,
//             [[block count, data codewords per block], ...],
//             alignment centres, remainder bits]
const VERSIONS = {
  1: [26, 10, [[1, 16]], [], 0],
  2: [44, 16, [[1, 28]], [6, 18], 7],
  3: [70, 26, [[1, 44]], [6, 22], 7],
  4: [100, 18, [[2, 32]], [6, 26], 7],
  5: [134, 24, [[2, 43]], [6, 30], 7],
  6: [172, 16, [[4, 27]], [6, 34], 7],
};
const MASK = 0;

function dataCapacity(version) {
  return VERSIONS[version][2].reduce((a, [n, d]) => a + n * d, 0);
}
function byteCapacity(version) {
  // mode (4) + length (8) bits of overhead.
  return dataCapacity(version) - 2;
}
function pickVersion(byteLen) {
  for (let v = 1; v <= 6; v++) if (byteLen <= byteCapacity(v)) return v;
  throw new Error('qr: text too long for version 6-M');
}

// Reed-Solomon over GF(256), primitive polynomial x^8+x^4+x^3+x^2+1.
const EXP = new Array(512);
const LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x; LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
function gfMul(a, b) { return a && b ? EXP[LOG[a] + LOG[b]] : 0; }
function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly; // coefficients, lowest degree first, leading 1 last
}
function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ res.shift();
    res.push(0);
    for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(gen[ecLen - 1 - i], factor);
  }
  return res;
}

function encodeDataCodewords(bytes, version) {
  const cap = dataCapacity(version);
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4); // byte mode
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  const capBits = cap * 8;
  push(0, Math.min(4, capBits - bits.length)); // terminator
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  for (let pad = 0xec; out.length < cap; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

function interleave(data, version) {
  const [, ecLen, groups] = VERSIONS[version];
  const blocks = [];
  let off = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i++) {
      const block = data.slice(off, off + len);
      off += len;
      blocks.push({ data: block, ec: rsRemainder(block, ecLen) });
    }
  }
  const out = [];
  const maxData = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
  for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.ec[i]);
  return out;
}

function formatBits(mask) {
  // EC level M indicator bits are 00.
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
}

function buildMatrix(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  const version = pickVersion(bytes.length);
  const size = version * 4 + 17;
  const mod = Array.from({ length: size }, () => new Array(size).fill(null));
  const set = (x, y, v) => { if (x >= 0 && x < size && y >= 0 && y < size) mod[y][x] = v; };

  // Finder patterns with separators.
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(cx + dx, cy + dy, d !== 2 && d !== 4 ? 1 : 0);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  // Timing.
  for (let i = 0; i < size; i++) {
    if (mod[6][i] === null) mod[6][i] = i % 2 === 0 ? 1 : 0;
    if (mod[i][6] === null) mod[i][6] = i % 2 === 0 ? 1 : 0;
  }
  // Alignment patterns.
  const centres = VERSIONS[version][3];
  for (const cy of centres) for (const cx of centres) {
    if (mod[cy][cx] !== null) continue; // overlaps a finder
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1 ? 1 : 0);
    }
  }
  // Reserve format information cells (filled after data).
  const reserve = (x, y) => { if (mod[y][x] === null) mod[y][x] = 0; };
  for (let i = 0; i < 9; i++) { reserve(8, i); reserve(i, 8); }
  for (let i = 0; i < 8; i++) { reserve(size - 1 - i, 8); reserve(8, size - 1 - i); }
  mod[size - 8][8] = 1; // dark module

  // Data placement, zig-zag from bottom right, mask 0 applied
  // to data modules only: flip when (row + col) is even.
  const codewords = interleave(encodeDataCodewords(bytes, version), version);
  const bits = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  for (let i = 0; i < VERSIONS[version][4]; i++) bits.push(0);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip timing column
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (mod[y][x] === null) {
          let bit = bitIdx < bits.length ? bits[bitIdx++] : 0;
          if ((x + y) % 2 === 0) bit ^= 1; // mask 0
          mod[y][x] = bit;
        }
      }
    }
  }

  // Format information, both copies.
  const fmt = formatBits(MASK);
  const bit = (i) => (fmt >>> (14 - i)) & 1; // MSB first
  for (let i = 0; i <= 5; i++) mod[8][i] = bit(i);
  mod[8][7] = bit(6); mod[8][8] = bit(7); mod[7][8] = bit(8);
  for (let i = 9; i < 15; i++) mod[14 - i][8] = bit(i);
  for (let i = 0; i < 8; i++) mod[8][size - 8 + i] = bit(7 + i);
  for (let i = 0; i < 7; i++) mod[size - 7 + i][8] = bit(6 - i);
  mod[size - 8][8] = 1;
  return { version, size, modules: mod };
}

function qrSvg(text, { scale = 6, quiet = 4, dark = '#2e0810', light = '#fffdf7', label = 'QR code' } = {}) {
  const { size, modules } = buildMatrix(text);
  const dim = (size + quiet * 2) * scale;
  let path = '';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (modules[y][x]) path += `M${(x + quiet) * scale} ${(y + quiet) * scale}h${scale}v${scale}h-${scale}z`;
  }
  return `<svg role="img" aria-label="${label}" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" xmlns="http://www.w3.org/2000/svg"><rect width="${dim}" height="${dim}" fill="${light}"/><path d="${path}" fill="${dark}"/></svg>`;
}

module.exports = { buildMatrix, qrSvg, byteCapacity, pickVersion };
