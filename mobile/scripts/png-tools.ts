// Pure Node 24 PNG decoder, bilinear resizer, adaptive foreground composer,
// and deterministic branded icon synthesizer with zero external dependencies.

import { Buffer } from "node:buffer";
import { crc32, deflateSync, inflateSync } from "node:zlib";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIM = 4096;
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

function makeChunk(type: string, body: Buffer): Buffer {
  const bytes = Buffer.alloc(body.length + 12);
  bytes.writeUInt32BE(body.length, 0);
  bytes.write(type, 4, "ascii");
  body.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error("invalid_png_dimensions");
  }
  if (rgba.byteLength !== width * height * 4) {
    throw new Error("invalid_rgba_length");
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const rowOut = y * (1 + stride);
    raw[rowOut] = 0; // filter None
    const srcStart = y * stride;
    for (let x = 0; x < stride; x += 4) {
      const a = rgba[srcStart + x + 3]!;
      if (a === 0) {
        raw[rowOut + 1 + x] = 0;
        raw[rowOut + 1 + x + 1] = 0;
        raw[rowOut + 1 + x + 2] = 0;
        raw[rowOut + 1 + x + 3] = 0;
      } else {
        raw[rowOut + 1 + x] = rgba[srcStart + x]!;
        raw[rowOut + 1 + x + 1] = rgba[srcStart + x + 1]!;
        raw[rowOut + 1 + x + 2] = rgba[srcStart + x + 2]!;
        raw[rowOut + 1 + x + 3] = a;
      }
    }
  }
  return Buffer.concat([
    PNG_SIG,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw, { level: 6 })),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a non-interlaced 8-bit Grayscale, RGB, Gray+Alpha, or RGBA PNG into RGBA bytes. */
export function decodePngRgba(bytes: Uint8Array): RgbaImage {
  if (bytes.byteLength < 33 || !Buffer.from(bytes.subarray(0, 8)).equals(PNG_SIG)) {
    throw new Error("invalid_png_signature");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let sawIhdr = false;
  let sawIend = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idats: Uint8Array[] = [];

  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new Error("truncated_png_chunk");
    }
    const expectedCrc = view.getUint32(dataEnd, false);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd)) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`png_crc_mismatch:${type}`);
    }
    const data = bytes.subarray(dataStart, dataEnd);
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) throw new Error("missing_ihdr");
      const iv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = iv.getUint32(0, false);
      height = iv.getUint32(4, false);
      bitDepth = data[8]!;
      colorType = data[9]!;
      const compression = data[10]!;
      const filter = data[11]!;
      const interlace = data[12]!;
      if (
        width < 1 ||
        height < 1 ||
        width > MAX_PNG_DIM ||
        height > MAX_PNG_DIM ||
        bitDepth !== 8 ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0 ||
        ![0, 2, 3, 4, 6].includes(colorType)
      ) {
        throw new Error(`unsupported_png_format:${width}x${height}:b${bitDepth}:c${colorType}`);
      }
      sawIhdr = true;
    } else if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0 || length > 256 * 3) {
        throw new Error("invalid_png_plte");
      }
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      if (length !== 0) throw new Error("non_empty_iend");
      sawIend = true;
      offset = dataEnd + 4;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idats.length === 0 || offset !== bytes.byteLength) {
    throw new Error("incomplete_png_stream");
  }

  if (colorType === 3 && !palette) {
    throw new Error("missing_png_plte");
  }
  let trnsGray = -1;
  let trnsR = -1;
  let trnsG = -1;
  let trnsB = -1;
  if (trns) {
    if (colorType === 0) {
      if (trns.byteLength !== 2) throw new Error("invalid_png_trns");
      trnsGray = (trns[0]! << 8) | trns[1]!;
    } else if (colorType === 2) {
      if (trns.byteLength !== 6) throw new Error("invalid_png_trns");
      trnsR = (trns[0]! << 8) | trns[1]!;
      trnsG = (trns[2]! << 8) | trns[3]!;
      trnsB = (trns[4]! << 8) | trns[5]!;
    } else if (colorType === 3) {
      if (trns.byteLength > palette!.byteLength / 3) throw new Error("invalid_png_trns");
    } else {
      throw new Error("invalid_png_trns");
    }
  }

  const channels =
    colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const compressed = Buffer.concat(idats);
  const inflated = inflateSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  if (inflated.byteLength !== height * (1 + stride)) {
    throw new Error("png_scanline_length_mismatch");
  }

  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = inflated[rowStart]!;
    for (let i = 0; i < stride; i++) {
      const rawByte = inflated[rowStart + 1 + i]!;
      const left = i >= channels ? curr[i - channels]! : 0;
      const up = prev[i]!;
      const upLeft = i >= channels ? prev[i - channels]! : 0;
      let val: number;
      switch (filterType) {
        case 0:
          val = rawByte;
          break;
        case 1:
          val = (rawByte + left) & 0xff;
          break;
        case 2:
          val = (rawByte + up) & 0xff;
          break;
        case 3:
          val = (rawByte + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`unsupported_png_filter:${filterType}`);
      }
      curr[i] = val;
    }

    const dstRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const outIdx = dstRow + x * 4;
      const inIdx = x * channels;
      if (colorType === 6) {
        rgba[outIdx] = curr[inIdx]!;
        rgba[outIdx + 1] = curr[inIdx + 1]!;
        rgba[outIdx + 2] = curr[inIdx + 2]!;
        rgba[outIdx + 3] = curr[inIdx + 3]!;
      } else if (colorType === 2) {
        const r = curr[inIdx]!;
        const g = curr[inIdx + 1]!;
        const b = curr[inIdx + 2]!;
        rgba[outIdx] = r;
        rgba[outIdx + 1] = g;
        rgba[outIdx + 2] = b;
        rgba[outIdx + 3] = trns && r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
      } else if (colorType === 3) {
        const palIdx = curr[inIdx]!;
        if (palIdx * 3 + 2 >= palette!.byteLength) {
          throw new Error(`png_palette_index_out_of_range:${palIdx}`);
        }
        rgba[outIdx] = palette![palIdx * 3]!;
        rgba[outIdx + 1] = palette![palIdx * 3 + 1]!;
        rgba[outIdx + 2] = palette![palIdx * 3 + 2]!;
        rgba[outIdx + 3] = trns && palIdx < trns.byteLength ? trns[palIdx]! : 255;
      } else if (colorType === 4) {
        const g = curr[inIdx]!;
        rgba[outIdx] = g;
        rgba[outIdx + 1] = g;
        rgba[outIdx + 2] = g;
        rgba[outIdx + 3] = curr[inIdx + 1]!;
      } else {
        const g = curr[inIdx]!;
        rgba[outIdx] = g;
        rgba[outIdx + 1] = g;
        rgba[outIdx + 2] = g;
        rgba[outIdx + 3] = trns && g === trnsGray ? 0 : 255;
      }
    }
    prev.set(curr);
  }

  return { width, height, rgba };
}

/** Center-crop to square and bilinear-resize RGBA image (premultiplied alpha). */
export function resizeSquareRgba(src: RgbaImage, targetSize: number): RgbaImage {
  const side = Math.min(src.width, src.height);
  const cropX = Math.floor((src.width - side) / 2);
  const cropY = Math.floor((src.height - side) / 2);
  const out = new Uint8Array(targetSize * targetSize * 4);
  const srcRgba = src.rgba;
  const srcW = src.width;
  const maxCrop = side - 1;
  const inv255 = 1 / 255;

  for (let y = 0; y < targetSize; y++) {
    const gy = ((y + 0.5) * side) / targetSize - 0.5;
    const y0 = Math.floor(gy);
    const fy = Math.max(0, Math.min(1, gy - y0));
    const cy0 = Math.min(maxCrop, Math.max(0, y0));
    const cy1 = Math.min(maxCrop, Math.max(0, y0 + 1));
    const sy0 = (cropY + cy0) * srcW;
    const sy1 = (cropY + cy1) * srcW;
    const wy0 = 1 - fy;
    const dstRow = y * targetSize;

    for (let x = 0; x < targetSize; x++) {
      const gx = ((x + 0.5) * side) / targetSize - 0.5;
      const x0 = Math.floor(gx);
      const fx = Math.max(0, Math.min(1, gx - x0));
      const cx0 = Math.min(maxCrop, Math.max(0, x0));
      const cx1 = Math.min(maxCrop, Math.max(0, x0 + 1));
      const sx0 = cropX + cx0;
      const sx1 = cropX + cx1;
      const wx0 = 1 - fx;

      const i00 = (sy0 + sx0) * 4;
      const i10 = (sy0 + sx1) * 4;
      const i01 = (sy1 + sx0) * 4;
      const i11 = (sy1 + sx1) * 4;

      const a00 = srcRgba[i00 + 3]! * inv255;
      const a10 = srcRgba[i10 + 3]! * inv255;
      const a01 = srcRgba[i01 + 3]! * inv255;
      const a11 = srcRgba[i11 + 3]! * inv255;

      const w00 = wx0 * wy0;
      const w10 = fx * wy0;
      const w01 = wx0 * fy;
      const w11 = fx * fy;

      const a = a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11;
      const idx = (dstRow + x) * 4;
      if (a <= 1e-4) {
        out[idx] = 0;
        out[idx + 1] = 0;
        out[idx + 2] = 0;
        out[idx + 3] = 0;
      } else {
        const invA = 1 / a;
        const r =
          (srcRgba[i00]! * a00 * w00 +
            srcRgba[i10]! * a10 * w10 +
            srcRgba[i01]! * a01 * w01 +
            srcRgba[i11]! * a11 * w11) *
          invA;
        const g =
          (srcRgba[i00 + 1]! * a00 * w00 +
            srcRgba[i10 + 1]! * a10 * w10 +
            srcRgba[i01 + 1]! * a01 * w01 +
            srcRgba[i11 + 1]! * a11 * w11) *
          invA;
        const b =
          (srcRgba[i00 + 2]! * a00 * w00 +
            srcRgba[i10 + 2]! * a10 * w10 +
            srcRgba[i01 + 2]! * a01 * w01 +
            srcRgba[i11 + 2]! * a11 * w11) *
          invA;
        out[idx] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        out[idx + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        out[idx + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
        out[idx + 3] = a >= 1 ? 255 : Math.round(a * 255);
      }
    }
  }
  return { width: targetSize, height: targetSize, rgba: out };
}

/** Place square artwork inside the 68% Android adaptive safe zone with circular soft mask. */
export function composeAdaptiveForegroundRgba(icon: RgbaImage, targetSize = 1024): RgbaImage {
  const innerSize = Math.round(targetSize * 0.68);
  const scaled = resizeSquareRgba(icon, innerSize);
  const out = new Uint8Array(targetSize * targetSize * 4);
  const offset = Math.floor((targetSize - innerSize) / 2);
  const radius = innerSize / 2;
  for (let y = 0; y < innerSize; y++) {
    for (let x = 0; x < innerSize; x++) {
      const dist = Math.hypot(x + 0.5 - radius, y + 0.5 - radius);
      const edgeAlpha = Math.max(0, Math.min(1, radius - dist + 0.5));
      if (edgeAlpha <= 0) continue;
      const srcIdx = (y * innerSize + x) * 4;
      const dstIdx = ((y + offset) * targetSize + (x + offset)) * 4;
      out[dstIdx] = scaled.rgba[srcIdx]!;
      out[dstIdx + 1] = scaled.rgba[srcIdx + 1]!;
      out[dstIdx + 2] = scaled.rgba[srcIdx + 2]!;
      out[dstIdx + 3] = Math.round(scaled.rgba[srcIdx + 3]! * edgeAlpha);
    }
  }
  return { width: targetSize, height: targetSize, rgba: out };
}

function parseHexRgb(hex: string): readonly [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

/** Synthesize deterministic branded 1024x1024 full icon and adaptive foreground PNGs. */
export function synthesizeBrandedIcons(options: {
  readonly accentHex: string;
  readonly backgroundHex: string;
  readonly foregroundHex: string;
  readonly size?: number;
}): { readonly icon1024: Buffer; readonly adaptiveForeground1024: Buffer } {
  const size = options.size ?? 1024;
  const bg = parseHexRgb(options.backgroundHex);
  const accent = parseHexRgb(options.accentHex);
  const fg = parseHexRgb(options.foregroundHex);

  const full = new Uint8Array(size * size * 4);
  const adaptive = new Uint8Array(size * size * 4);

  const insidePlayTriangle = (nx: number, ny: number): boolean => {
    // Centered right-pointing play glyph in normalized [-1, 1] coordinates.
    const x0 = -0.14;
    const x1 = 0.24;
    if (nx < x0 || nx > x1) return false;
    const t = (nx - x0) / (x1 - x0);
    const halfHeight = 0.22 * (1 - t);
    return Math.abs(ny) <= halfHeight;
  };

  for (let y = 0; y < size; y++) {
    const ny = ((y + 0.5) / size - 0.5) * 2;
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size - 0.5) * 2;
      const dist = Math.hypot(nx, ny);
      const idx = (y * size + x) * 4;

      const inRing = dist >= 0.44 && dist <= 0.58;
      const inDisc = dist <= 0.36;
      const inPlay = insidePlayTriangle(nx, ny);

      let r = bg[0];
      let g = bg[1];
      let b = bg[2];
      let fgAlpha = 0;
      let fr = 0;
      let fgG = 0;
      let fb = 0;

      if (inRing) {
        r = accent[0];
        g = accent[1];
        b = accent[2];
        fr = accent[0];
        fgG = accent[1];
        fb = accent[2];
        fgAlpha = 255;
      } else if (inPlay) {
        r = bg[0];
        g = bg[1];
        b = bg[2];
        fr = bg[0];
        fgG = bg[1];
        fb = bg[2];
        fgAlpha = 255;
      } else if (inDisc) {
        r = fg[0];
        g = fg[1];
        b = fg[2];
        fr = fg[0];
        fgG = fg[1];
        fb = fg[2];
        fgAlpha = 255;
      }

      full[idx] = r;
      full[idx + 1] = g;
      full[idx + 2] = b;
      full[idx + 3] = 255;

      adaptive[idx] = fr;
      adaptive[idx + 1] = fgG;
      adaptive[idx + 2] = fb;
      adaptive[idx + 3] = fgAlpha;
    }
  }

  return {
    icon1024: encodePngRgba(size, size, full),
    adaptiveForeground1024: encodePngRgba(size, size, adaptive),
  };
}
