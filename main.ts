// news-image-20261127 entry program.
// Validates the bundled front-page poster (entry.png) against the
// competition's file rules, then copies it to the output directory.
//
// Checks performed on the PNG byte stream:
//   - 8-byte PNG signature
//   - first chunk is IHDR, 13 bytes long
//   - width and height from IHDR are within 1024 x 1024
//   - colour depth is 8 bits and colour type is RGB (2) or RGBA (6)
//   - every chunk's stored CRC-32 matches the CRC computed over its
//     type + data bytes
//   - at least one IDAT chunk exists
//   - the stream ends exactly with an empty IEND chunk
//   - total size is at most 1 MiB (1048576 bytes)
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

function main(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, "entry.png"));
  validatePoster(source);

  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  mkdirSync(outDir, { recursive: true });
  const target = join(outDir, "entry.png");
  writeFileSync(target, source);

  const written = readFileSync(target);
  if (!written.equals(source)) fail("copied file differs from the source");
  console.log(`wrote ${target} (${source.length} bytes), poster checks passed`);
}

main();
