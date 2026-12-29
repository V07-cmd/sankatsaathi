'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const rawMaxPhoto = Number(process.env.MAX_PHOTO_BYTES);
const MAX_PHOTO_BYTES = Number.isFinite(rawMaxPhoto) && rawMaxPhoto > 0
  ? rawMaxPhoto
  : 5 * 1024 * 1024; // 5 MB

const MAX_IMAGE_DIM = 8192;
const MAX_IMAGE_PIXELS = 40_000_000; // 40 MP anti-decompression-bomb guard

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_EXTS = new Set(['jpg', 'png', 'webp']);
const MIME_TO_EXT = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
});
const SAFE_STORAGE_NAME_RE = /^[0-9a-f-]{36}\.(jpg|png|webp)$/i;

function getPrivatePhotoDir() {
  if (process.env.PRIVATE_PHOTO_DIR) return path.resolve(process.env.PRIVATE_PHOTO_DIR);
  return process.env.VERCEL
    ? path.join('/tmp', 'sankatsaathi', 'storage', 'private_photos')
    : path.join(__dirname, '..', 'storage', 'private_photos');
}

function ensurePrivatePhotoDir() {
  const dir = getPrivatePhotoDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function detectMimeByMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'image/png';
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp';
  return null;
}

function assertSafeDimensions(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    const err = new Error('Invalid image dimensions.');
    err.statusCode = 400;
    throw err;
  }
  if (width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM || width * height > MAX_IMAGE_PIXELS) {
    const err = new Error('Image dimensions exceed safe processing limits.');
    err.statusCode = 413;
    throw err;
  }
}

// Fail-closed JPEG metadata stripper:
// - Allowlists only rendering segments (APP0 JFIF header only, APP14 Adobe color transform, DQT, DHT, DRI, SOF*, SOS, RST*, TEM)
// - Drops APP1-APP13, APP15, COM, and ALL trailing bytes after EOI (FF D9)
// - Scans through entropy-coded scan data handling FF 00 stuffing, RST markers, and multi-scan progressive JPEGs
function stripJpegMetadata(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    throw new Error('Malformed JPEG header (missing SOI).');
  }
  const parts = [buffer.subarray(0, 2)]; // SOI
  let offset = 2;
  let strippedCount = 0;
  let sawSos = false;
  let sawEoi = false;

  while (offset + 2 <= buffer.length) {
    if (buffer[offset] !== 0xff) throw new Error('Malformed JPEG marker alignment.');
    let markerStart = offset;
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) throw new Error('Truncated JPEG marker.');
    const marker = buffer[offset];
    offset += 1;

    if (marker === 0x00 || marker === 0xd8) {
      throw new Error('Unexpected marker byte in JPEG header.');
    }
    // EOI: emit exactly 2 bytes and discard ANY trailing payloads (e.g. Motion Photo / XMP trailers)
    if (marker === 0xd9) {
      parts.push(Buffer.from([0xff, 0xd9]));
      sawEoi = true;
      if (offset < buffer.length) strippedCount += 1;
      break;
    }
    // Standalone markers without length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(buffer.subarray(markerStart, offset));
      continue;
    }
    if (offset + 2 > buffer.length) throw new Error('Truncated JPEG segment length.');
    const segLen = buffer.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buffer.length) {
      throw new Error('Invalid JPEG segment length.');
    }

    // Check SOF0-SOF15 (except DHT 0xC4, JPG 0xC8, DAC 0xCC) for decompression-bomb dims
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && segLen >= 7) {
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      assertSafeDimensions(width, height);
    }

    if (marker === 0xda) {
      // SOS header + entropy-coded scan data up to next non-stuffed/non-RST marker
      sawSos = true;
      parts.push(buffer.subarray(markerStart, offset + segLen));
      let scanPos = offset + segLen;
      let scanStart = scanPos;
      while (scanPos < buffer.length) {
        if (buffer[scanPos] !== 0xff) {
          scanPos += 1;
          continue;
        }
        let next = scanPos + 1;
        while (next < buffer.length && buffer[next] === 0xff) next += 1;
        if (next >= buffer.length) throw new Error('Truncated JPEG entropy scan.');
        const b = buffer[next];
        if (b === 0x00 || (b >= 0xd0 && b <= 0xd7)) {
          scanPos = next + 1;
          continue;
        }
        parts.push(buffer.subarray(scanStart, scanPos));
        offset = scanPos;
        scanStart = -1;
        break;
      }
      if (scanStart !== -1) throw new Error('JPEG missing EOI marker.');
      continue;
    }

    // Strict allowlist of safe rendering segments
    const isJpegTableOrFrame =
      marker === 0xc4 || marker === 0xcc || marker === 0xdb || marker === 0xdd ||
      (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8);
    const isSafeApp0 = marker === 0xe0 && segLen >= 7 &&
      buffer.subarray(offset + 2, offset + 7).toString('ascii') === 'JFIF\0';
    const isSafeApp14 = marker === 0xee;

    if (isJpegTableOrFrame || isSafeApp0 || isSafeApp14) {
      parts.push(buffer.subarray(markerStart, offset + segLen));
    } else {
      strippedCount += 1;
    }
    offset += segLen;
  }

  if (!sawSos || !sawEoi) {
    throw new Error('Malformed JPEG image (missing SOS or EOI).');
  }
  return { buffer: Buffer.concat(parts), strippedCount, verifiedClean: true };
}

// Fail-closed PNG metadata stripper: allowlists only safe rendering chunks & checks IHDR/IDAT/IEND + dims
function stripPngMetadata(buffer) {
  if (buffer.length < 33) throw new Error('Malformed PNG image (too short).');
  const sig = buffer.subarray(0, 8);
  const parts = [sig];
  let offset = 8;
  let strippedCount = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  const SAFE_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'bKGD', 'sBIT']);

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const typeBuf = buffer.subarray(offset + 4, offset + 8);
    const type = typeBuf.toString('ascii');
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error('Invalid PNG chunk type.');
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > buffer.length) throw new Error('Truncated PNG chunk.');

    if (type === 'IHDR') {
      if (length < 13) throw new Error('Invalid PNG IHDR length.');
      const width = buffer.readUInt32BE(offset + 8);
      const height = buffer.readUInt32BE(offset + 12);
      assertSafeDimensions(width, height);
      sawIhdr = true;
    }
    if (type === 'IDAT') sawIdat = true;
    if (SAFE_CHUNKS.has(type)) {
      parts.push(buffer.subarray(offset, chunkEnd));
    } else {
      strippedCount += 1;
    }
    offset = chunkEnd;
    if (type === 'IEND') {
      sawIend = true;
      if (offset < buffer.length) strippedCount += 1;
      break;
    }
  }
  if (!sawIhdr || !sawIdat || !sawIend) {
    throw new Error('Malformed PNG image (missing IHDR, IDAT, or IEND).');
  }
  return { buffer: Buffer.concat(parts), strippedCount, verifiedClean: true };
}

// Fail-closed WebP metadata stripper: allowlists image chunks, clears VP8X EXIF/XMP/ICCP bits, checks RIFF bound
function stripWebpMetadata(buffer) {
  if (buffer.length < 20) throw new Error('Malformed WebP image (too short).');
  const riffSize = buffer.readUInt32LE(4);
  const maxEnd = Math.min(buffer.length, 8 + riffSize);
  const chunks = [];
  let offset = 12;
  let strippedCount = 0;
  let sawImageChunk = false;
  const SAFE_CHUNKS = new Set(['VP8X', 'VP8 ', 'VP8L', 'ANIM', 'ANMF', 'ALPH']);

  while (offset + 8 <= maxEnd) {
    const fourCC = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const padded = chunkSize + (chunkSize % 2);
    const chunkEnd = offset + 8 + padded;
    if (chunkEnd > maxEnd) throw new Error('Truncated WebP chunk.');

    if (SAFE_CHUNKS.has(fourCC)) {
      const chunkCopy = Buffer.from(buffer.subarray(offset, chunkEnd));
      if (fourCC === 'VP8X' && chunkSize >= 10) {
        // Clear ICCP (0x20), EXIF (0x08), and XMP (0x04) flags so header stays spec-compliant
        chunkCopy[8] = chunkCopy[8] & ~(0x20 | 0x08 | 0x04);
        const w = 1 + (chunkCopy[12] | (chunkCopy[13] << 8) | (chunkCopy[14] << 16));
        const h = 1 + (chunkCopy[15] | (chunkCopy[16] << 8) | (chunkCopy[17] << 16));
        assertSafeDimensions(w, h);
      } else if (fourCC === 'VP8 ' || fourCC === 'VP8L') {
        sawImageChunk = true;
      }
      chunks.push(chunkCopy);
    } else {
      strippedCount += 1;
    }
    offset = chunkEnd;
  }

  if (!sawImageChunk) throw new Error('Malformed WebP image (missing VP8/VP8L frame).');
  if (maxEnd < buffer.length) strippedCount += 1;

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 4, 'ascii');
  return { buffer: Buffer.concat([header, body]), strippedCount, verifiedClean: true };
}

function stripImageMetadataDetailed(buffer, mimeType) {
  if (mimeType === 'image/jpeg') return stripJpegMetadata(buffer);
  if (mimeType === 'image/png') return stripPngMetadata(buffer);
  if (mimeType === 'image/webp') return stripWebpMetadata(buffer);
  throw new Error(`Unsupported image type: ${mimeType}`);
}

// Backwards-compatible helper returning Buffer (throws on malformed image — fail closed!)
function stripImageMetadata(buffer, mimeType) {
  return stripImageMetadataDetailed(buffer, mimeType).buffer;
}

function validateAndSanitizePhoto(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    const err = new Error('Missing uploaded photo buffer.');
    err.statusCode = 400;
    throw err;
  }
  if (file.buffer.length === 0) {
    const err = new Error('Uploaded photo is empty.');
    err.statusCode = 400;
    throw err;
  }
  if (file.buffer.length > MAX_PHOTO_BYTES) {
    const err = new Error(`Photo exceeds ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB limit.`);
    err.statusCode = 413;
    throw err;
  }

  const declaredMime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  const magicMime = detectMimeByMagicBytes(file.buffer);
  if (!magicMime || !ALLOWED_MIME_TYPES.has(magicMime)) {
    const err = new Error('Only valid JPEG, PNG, or WebP images are allowed.');
    err.statusCode = 415;
    throw err;
  }
  if (declaredMime && declaredMime !== 'application/octet-stream' && declaredMime !== magicMime) {
    const err = new Error('Declared photo type does not match actual image contents.');
    err.statusCode = 400;
    throw err;
  }

  let stripResult;
  try {
    stripResult = stripImageMetadataDetailed(file.buffer, magicMime);
  } catch (stripErr) {
    const err = new Error(`Invalid or corrupted image: ${stripErr.message}`);
    err.statusCode = stripErr.statusCode || 400;
    throw err;
  }

  const sha256Hash = crypto.createHash('sha256').update(stripResult.buffer).digest('hex');
  return {
    buffer: stripResult.buffer,
    mimeType: magicMime,
    ext: MIME_TO_EXT[magicMime],
    sizeBytes: stripResult.buffer.length,
    originalSizeBytes: file.buffer.length,
    metadataStripped: Boolean(stripResult.verifiedClean),
    strippedSegments: stripResult.strippedCount,
    sha256Hash
  };
}

function savePrivatePhoto(sanitized) {
  if (!sanitized || !ALLOWED_EXTS.has(sanitized.ext)) {
    const err = new Error('Invalid image file extension.');
    err.statusCode = 400;
    throw err;
  }
  const dir = ensurePrivatePhotoDir();
  const filename = `${crypto.randomUUID()}.${sanitized.ext}`;
  const fullPath = path.join(dir, filename);
  const tmpPath = `${fullPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeFileSync(fd, sanitized.buffer);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, fullPath);
  } catch (err) {
    if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  return { storagePath: filename, fullPath };
}

function deletePrivatePhoto(storagePath) {
  if (!SAFE_STORAGE_NAME_RE.test(String(storagePath || ''))) return;
  try {
    fs.unlinkSync(path.join(getPrivatePhotoDir(), storagePath));
  } catch {}
}

function readPrivatePhoto(storagePath) {
  if (!SAFE_STORAGE_NAME_RE.test(String(storagePath || ''))) return null;
  const dir = path.resolve(getPrivatePhotoDir());
  const fullPath = path.resolve(dir, storagePath);
  if (!fullPath.startsWith(dir + path.sep)) return null;
  try {
    const st = fs.lstatSync(fullPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return fs.readFileSync(fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

module.exports = {
  MAX_PHOTO_BYTES,
  ALLOWED_MIME_TYPES,
  getPrivatePhotoDir,
  detectMimeByMagicBytes,
  stripImageMetadata,
  stripImageMetadataDetailed,
  validateAndSanitizePhoto,
  savePrivatePhoto,
  deletePrivatePhoto,
  readPrivatePhoto
};
