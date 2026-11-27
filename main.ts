// news-image-20261127 entry program.
// Validates the bundled front-page poster (entry.png) against the
// competition's file rules, then copies it to the output directory.
// The rules accept a PNG or a JPEG under the name entry.png, told
// apart by the first bytes, so both formats are validated here.
//
// Checks performed on a PNG byte stream:
//   - 8-byte PNG signature
//   - first chunk is IHDR, 13 bytes long
//   - width and height from IHDR are within 1024 x 1024
//   - colour depth is 8 bits and colour type is RGB (2) or RGBA (6)
//   - every chunk's stored CRC-32 matches the CRC computed over its
//     type + data bytes
//   - at least one IDAT chunk exists
//   - the stream ends exactly with an empty IEND chunk
// Checks performed on a JPEG byte stream:
//   - SOI marker, then well-formed segments up to the SOS marker
//   - a start-of-frame segment (SOF0, SOF1 or SOF2) whose width and
//     height are within 1024 x 1024, at 8 bits per component
//   - the stream ends with the EOI marker
// Both formats: total size is at most 1 MiB (1048576 bytes).
// After copying, the written file is read back and compared byte for
// byte with the source, so a truncated or altered copy fails loudly.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 1048576;
const MAX_SIDE = 1024;

// CRC-32 (PNG polynomial 0xEDB88320), table built once at startup.
const crcTable: number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

function crc32(buf: Buffer, start: number, length: number): number {
  let c = 0xffffffff;
  for (let i = start; i < start + length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function fail(message: string): never {
  console.error(`entry check failed: ${message}`);
  process.exit(1);
}

function validatePoster(bytes: Buffer): void {
  if (bytes.length > MAX_BYTES) {
    fail(`file is ${bytes.length} bytes, over the 1 MiB limit`);
  }
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== signature[i]) fail("missing PNG signature");
  }

  let offset = 8;
  let sawIdat = false;
  let firstChunk = true;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) fail("truncated chunk header");
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) fail(`truncated ${type} chunk`);

    const storedCrc = bytes.readUInt32BE(dataEnd);
    const computedCrc = crc32(bytes, offset + 4, 4 + length);
    if (storedCrc !== computedCrc) fail(`CRC mismatch in ${type} chunk`);

    if (firstChunk) {
      if (type !== "IHDR" || length !== 13) fail("first chunk is not IHDR");
      const width = bytes.readUInt32BE(dataStart);
      const height = bytes.readUInt32BE(dataStart + 4);
      const depth = bytes[dataStart + 8];
      const colourType = bytes[dataStart + 9];
      if (width > MAX_SIDE || height > MAX_SIDE) {
        fail(`image is ${width}x${height}, over 1024x1024`);
      }
      if (depth !== 8) fail(`bit depth is ${depth}, expected 8`);
      if (colourType !== 2 && colourType !== 6) {
        fail(`colour type is ${colourType}, expected 2 (RGB) or 6 (RGBA)`);
      }
      firstChunk = false;
    }
    if (type === "IDAT") sawIdat = true;
    if (type === "IEND") {
      if (length !== 0) fail("IEND chunk is not empty");
      if (dataEnd + 4 !== bytes.length) fail("bytes follow the IEND chunk");
      if (!sawIdat) fail("no IDAT chunk present");
      return;
    }
    offset = dataEnd + 4;
  }
  fail("no IEND chunk found");
}

// JPEG markers that carry no length field and no payload.
const STANDALONE_MARKERS = new Set([
  0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8,
]);
// Start-of-frame markers whose segment holds the image dimensions
// (baseline, extended sequential and progressive Huffman frames).
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2]);

function validateJpeg(bytes: Buffer): void {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) fail("missing JPEG SOI marker");
  let offset = 2;
  let sawFrame = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) fail(`expected a marker at offset ${offset}`);
    // Fill bytes (repeated 0xFF) before a marker are legal padding.
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset];
    offset++;

    if (marker === 0xd9) fail("EOI reached before any scan data");
    if (STANDALONE_MARKERS.has(marker)) continue;
    if (offset + 2 > bytes.length) fail("truncated segment length");
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) {
      fail(`segment 0x${marker.toString(16)} overruns the file`);
    }
    if (SOF_MARKERS.has(marker)) {
      if (segmentLength < 8) fail("start-of-frame segment is too short");
      const precision = bytes[offset + 2];
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (precision !== 8) fail(`sample precision is ${precision}, expected 8`);
      if (width > MAX_SIDE || height > MAX_SIDE) {
        fail(`image is ${width}x${height}, over 1024x1024`);
      }
      sawFrame = true;
    }
    if (marker === 0xda) {
      // Start of scan: entropy-coded data follows, which this validator
      // does not parse; the entry is whole only if the file's last two
      // bytes are the EOI marker.
      if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
        fail("JPEG stream does not end with the EOI marker");
      }
      if (!sawFrame) fail("no start-of-frame segment before the scan data");
      return;
    }
    offset += segmentLength;
  }
  fail("no scan data found in JPEG stream");
}

function validateEntry(bytes: Buffer): void {
  if (bytes.length > MAX_BYTES) {
    fail(`file is ${bytes.length} bytes, over the 1 MiB limit`);
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    validateJpeg(bytes);
  } else {
    validatePoster(bytes);
  }
}

function main(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, "entry.png"));
  validateEntry(source);

  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  mkdirSync(outDir, { recursive: true });
  const target = join(outDir, "entry.png");
  writeFileSync(target, source);

  const written = readFileSync(target);
  if (!written.equals(source)) fail("copied file differs from the source");
  console.log(`wrote ${target} (${source.length} bytes), poster checks passed`);
}

main();
