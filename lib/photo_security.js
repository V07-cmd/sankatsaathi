'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_PHOTO_BYTES = Number(process.env.MAX_PHOTO_BYTES) || 5 * 1024 * 1024; // 5 MB
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp'
};

const PRIVATE_PHOTO_DIR = path.join(__dirname, '..', 'storage', 'private_photos');

function ensurePrivatePhotoDir() {
  fs.mkdirSync(PRIVATE_PHOTO_DIR, { recursive: true });
}

function detectMimeByMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'image/png';
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp';
  return null;
}

// Pure-JS JPEG metadata stripper: removes APP1 (EXIF/GPS/XMP), APP2 (ICC), APP12, APP13 (IPTC), COM
function stripJpegMetadata(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return buffer;
  const parts = [buffer.subarray(0, 2)]; // SOI
  let offset = 2;

  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) break;
    let markerOffset = offset;
    while (markerOffset < buffer.length && buffer[markerOffset] === 0xff) markerOffset += 1;
    if (markerOffset >= buffer.length) break;
    const marker = buffer[markerOffset];
    offset = markerOffset + 1;

    // Start of Scan (0xDA) or End of Image (0xD9): keep remainder verbatim
    if (marker === 0xda || marker === 0xd9) {
      parts.push(buffer.subarray(markerOffset - 1));
      return Buffer.concat(parts);
    }
    // Standalone markers without length (RST0-RST7, TEM)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(buffer.subarray(markerOffset - 1, offset));
      continue;
    }
    if (offset + 2 > buffer.length) break;
    const segLen = buffer.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buffer.length) break;

    const shouldDrop =
      marker === 0xe1 || // APP1 (EXIF, GPS, XMP)
      marker === 0xe2 || // APP2 (ICC profile)
      marker === 0xec || // APP12
      marker === 0xed || // APP13 (IPTC/Photoshop)
      marker === 0xfe;   // COM (comments)

    if (!shouldDrop) {
      parts.push(buffer.subarray(markerOffset - 1, offset + segLen));
    }
    offset += segLen;
  }

  return Buffer.concat(parts);
}

// Pure-JS PNG metadata stripper: drops eXIf, tEXt, iTXt, zTXt, tIME chunks
function stripPngMetadata(buffer) {
  const sig = buffer.subarray(0, 8);
  const parts = [sig];
  let offset = 8;
  const DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME']);

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > buffer.length) break;
    if (!DROP_CHUNKS.has(type)) {
      parts.push(buffer.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === 'IEND') break;
  }
  return Buffer.concat(parts);
}

// Pure-JS WebP metadata stripper: drops EXIF and XMP chunks and recomputes RIFF size
function stripWebpMetadata(buffer) {
  if (buffer.length < 12) return buffer;
  const chunks = [];
  let offset = 12;
  const DROP = new Set(['EXIF', 'XMP ']);

  while (offset + 8 <= buffer.length) {
    const fourCC = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const padded = chunkSize + (chunkSize % 2);
    const chunkEnd = offset + 8 + padded;
    if (chunkEnd > buffer.length) break;
    if (!DROP.has(fourCC)) {
      chunks.push(buffer.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([header, body]);
}

function stripImageMetadata(buffer, mimeType) {
  try {
    if (mimeType === 'image/jpeg') return stripJpegMetadata(buffer);
    if (mimeType === 'image/png') return stripPngMetadata(buffer);
    if (mimeType === 'image/webp') return stripWebpMetadata(buffer);
    return buffer;
  } catch {
    return buffer;
  }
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
  if (declaredMime && ALLOWED_MIME_TYPES.has(declaredMime) && declaredMime !== magicMime) {
    const err = new Error('Declared photo type does not match actual image contents.');
    err.statusCode = 400;
    throw err;
  }

  const sanitized = stripImageMetadata(file.buffer, magicMime);
  const sha256Hash = crypto.createHash('sha256').update(sanitized).digest('hex');
  return {
    buffer: sanitized,
    mimeType: magicMime,
    ext: MIME_TO_EXT[magicMime],
    sizeBytes: sanitized.length,
    originalSizeBytes: file.buffer.length,
    metadataStripped: sanitized.length <= file.buffer.length,
    sha256Hash
  };
}

function savePrivatePhoto(sanitized) {
  ensurePrivatePhotoDir();
  const filename = `${crypto.randomUUID()}.${sanitized.ext}`;
  const fullPath = path.join(PRIVATE_PHOTO_DIR, filename);
  const tmpPath = `${fullPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, sanitized.buffer);
  fs.renameSync(tmpPath, fullPath);
  return {
    storagePath: filename,
    fullPath
  };
}

function readPrivatePhoto(storagePath) {
  const safeName = path.basename(String(storagePath || ''));
  if (!safeName || safeName !== storagePath) return null;
  const fullPath = path.join(PRIVATE_PHOTO_DIR, safeName);
  if (!fs.existsSync(fullPath)) return null;
  return fs.readFileSync(fullPath);
}

module.exports = {
  MAX_PHOTO_BYTES,
  ALLOWED_MIME_TYPES,
  PRIVATE_PHOTO_DIR,
  detectMimeByMagicBytes,
  stripImageMetadata,
  validateAndSanitizePhoto,
  savePrivatePhoto,
  readPrivatePhoto
};
