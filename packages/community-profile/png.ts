import { Buffer } from "node:buffer";
import { crc32, deflateSync } from "node:zlib";
import type { ProfileImage } from "./validation.ts";

function chunk(type: string, body: Buffer) {
  const bytes = Buffer.alloc(body.length + 12);
  bytes.writeUInt32BE(body.length);
  bytes.write(type, 4, "ascii");
  body.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

/** Only our encoder supplies container bytes. No source metadata, animation,
 * embedded files or invisible RGB values in fully transparent pixels survive. */
export function encodeProfilePng({ width, height, pixels }: ProfileImage) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  const stride = width * 4;
  const rows = Buffer.alloc(height * (1 + stride)); // filter byte 0 before each row
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1) + 1;
    pixels.copy(rows, start, y * stride, (y + 1) * stride);
    for (let i = start; i < start + stride; i += 4)
      if (rows[i + 3] === 0) rows.writeUInt32BE(0, i);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows, { level: 3 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
