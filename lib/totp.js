'use strict';
// Owner TOTP self-enrolment helpers (Round 8 L-2). Pure
// functions; storage and routes live in server.js.
//
// Safety shape: enrolment is opt-in from an already signed-in
// owner session, the second factor is required only after a
// confirmed enrolment, and one-time recovery codes are issued
// at enrolment so a lost phone is not a lockout. The enrolled
// secret is stored encrypted (AES-256-GCM) under a key derived
// from the session/owner secret, never in plain text.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0; let val = 0; let out = '';
  for (const byte of buf) {
    val = (val << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str || '').replace(/[\s=-]+/g, '').toUpperCase();
  let bits = 0; let val = 0; const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) return null;
    val = (val << 5) | idx; bits += 5;
    if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(bytes);
}

// 160-bit secret, 32 base32 characters.
function generateSecret() { return base32Encode(crypto.randomBytes(20)); }

function totpCode(secret, counter) {
  const key = base32Decode(secret);
  if (!key || !key.length) return null;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const off = h[h.length - 1] & 15;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1000000).padStart(6, '0');
}
// Returns the matched counter (for replay protection) or -1.
// Window is one step either side for clock drift.
function verifyTotp(secret, code, nowMs = Date.now()) {
  const supplied = String(code || '').trim();
  if (!/^\d{6}$/.test(supplied) || !secret) return -1;
  const counter = Math.floor(nowMs / 30000);
  for (const c of [counter - 1, counter, counter + 1]) {
    const expected = totpCode(secret, c);
    if (expected && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))) return c;
  }
  return -1;
}

function otpauthUri(secret) {
  return `otpauth://totp/RateMyFather?secret=${secret}&issuer=RateMyFather`;
}
function groupedSecret(secret) {
  return String(secret).replace(/(.{4})/g, '$1 ').trim();
}

// Encryption at rest for the enrolled/pending secret and the
// removal confirmation code. Key is domain-separated from the
// session signing key. If the underlying secret rotates, old
// ciphertext no longer decrypts; callers treat that as "not
// enrolled" rather than locking the owner out (L-2).
function encKey(baseSecret) {
  return crypto.createHash('sha256').update('rmf-at-rest-v1:' + String(baseSecret || '')).digest();
}
function encryptText(plain, baseSecret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(baseSecret), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}
function decryptText(stored, baseSecret) {
  try {
    const [v, iv, tag, ct] = String(stored || '').split('.');
    if (v !== 'v1' || !iv || !tag || !ct) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey(baseSecret), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  } catch (e) { return null; }
}

// Recovery codes: 8 codes, shown once, stored as SHA-256 hashes.
function generateRecoveryCodes(n = 8) {
  const codes = [];
  for (let i = 0; i < n; i++) {
    const raw = base32Encode(crypto.randomBytes(10)); // 16 chars
    codes.push(`${raw.slice(0, 8)}-${raw.slice(8)}`);
  }
  return codes;
}
function recoveryCodeHash(code) {
  const clean = String(code || '').replace(/[^A-Za-z2-7]/g, '').toUpperCase();
  if (clean.length !== 16) return null;
  return crypto.createHash('sha256').update('rmf-recovery:' + clean).digest('hex');
}

module.exports = {
  base32Encode, base32Decode, generateSecret, totpCode, verifyTotp,
  otpauthUri, groupedSecret, encryptText, decryptText,
  generateRecoveryCodes, recoveryCodeHash,
};
