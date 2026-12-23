// Pixels of a picture that communityJpeg has already accepted: one 8-bit
// baseline frame, luma first, one interleaved scan. Not a general JPEG reader.
import { Buffer } from "node:buffer";

const zigzag: number[] = [];
for (let sum = 0; sum < 15; sum++)
  for (let i = Math.max(0, sum - 7); i <= Math.min(7, sum); i++)
    zigzag.push(sum % 2 ? i * 8 + sum - i : (sum - i) * 8 + i);

const cosines = Float64Array.from({ length: 64 }, (_, i) =>
  Math.cos((((i >> 3) * 2 + 1) * (i & 7) * Math.PI) / 16) * ((i & 7) ? 0.5 : Math.SQRT1_2 / 2));

/** One pass over the rows, returned transposed. Two passes restore a block. */
function restoreRows(input: Float64Array) {
  const output = new Float64Array(64);
  for (let row = 0; row < 8; row++)
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) sum += input[row * 8 + u]! * cosines[x * 8 + u]!;
      output[x * 8 + row] = sum;
    }
  return output;
}

export function communityPicturePixels(encoded: string) {
  const bytes = Buffer.from(encoded, "base64");
  const quant: Buffer[] = [];
  const tables: Buffer[][] = [];
  let width = 0, height = 0, h = 1, v = 1, interval = 0, pos = 2;
  for (let marker = 0; marker !== 0xda; ) {
    marker = bytes[pos + 1]!;
    let p = pos + 4;
    pos += 2 + bytes.readUInt16BE(pos + 2);
    if (marker === 0xdb) for (; p < pos; p += 65) quant[bytes[p]!] = bytes.subarray(p + 1, p + 65);
    else if (marker === 0xc4)
      while (p < pos) {
        const id = bytes[p++]!, counts = bytes.subarray(p, (p += 16));
        tables[id] = Array.from<number, Buffer>(counts, (count) => bytes.subarray(p, (p += count)));
      }
    else if (marker === 0xc0) {
      height = bytes.readUInt16BE(p + 1);
      width = bytes.readUInt16BE(p + 3);
      h = bytes[p + 7]! >> 4;
      v = bytes[p + 7]! & 15;
    } else if (marker === 0xdd) interval = bytes.readUInt16BE(p);
  }

  let remaining = 0, current = 0;
  function bits(count: number) {
    let value = 0;
    while (count-- > 0) {
      if (!remaining) {
        current = bytes[pos++]!;
        if (current === 255) pos++; // the stuffed zero
        remaining = 8;
      }
      value = value * 2 + ((current >> --remaining) & 1);
    }
    return value;
  }
  function symbol(table: Buffer[]) {
    let index = 0;
    for (const level of table) {
      index = index * 2 + bits(1);
      if (index < level.length) return level[index]!;
      index -= level.length;
    }
    throw new Error("invalid_community_image");
  }
  function signed(count: number) {
    const value = bits(count);
    return count && value < 2 ** (count - 1) ? value - 2 ** count + 1 : value;
  }

  const across = Math.ceil(width / (8 * h)), down = Math.ceil(height / (8 * v));
  const planes = [h, 1, 1].map((wide, i) => ({
    stride: across * 8 * wide,
    samples: new Uint8ClampedArray(across * 8 * wide * down * 8 * (i ? 1 : v)),
    previous: 0,
  }));
  function block(component: number, left: number, top: number) {
    const plane = planes[component]!, id = component ? 1 : 0;
    const values = new Float64Array(64);
    plane.previous += signed(symbol(tables[id]!));
    values[0] = plane.previous * quant[id]![0]!;
    for (let i = 1; i < 64; i++) {
      const run = symbol(tables[16 + id]!);
      if (!run) break;
      i += run >> 4;
      const value = signed(run & 15);
      if (i < 64) values[zigzag[i]!] = value * quant[id]![i]!;
    }
    const restored = restoreRows(restoreRows(values));
    for (let i = 0; i < 64; i++)
      plane.samples[(top + (i >> 3)) * plane.stride + left + (i & 7)] = restored[i]! + 128;
  }
  for (let unit = 0; unit < across * down; unit++) {
    if (unit && interval && unit % interval === 0) {
      remaining = 0;
      pos += 2; // the restart marker
      for (const plane of planes) plane.previous = 0;
    }
    const x = (unit % across) * 8, y = Math.floor(unit / across) * 8;
    for (let i = 0; i < h * v; i++) block(0, x * h + (i % h) * 8, y * v + Math.floor(i / h) * 8);
    block(1, x, y);
    block(2, x, y);
  }

  const [luma, blue, red] = planes;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const chroma = Math.floor(y / v) * blue!.stride + Math.floor(x / h);
      const l = luma!.samples[y * luma!.stride + x]!;
      const cb = blue!.samples[chroma]! - 128, cr = red!.samples[chroma]! - 128;
      data.set([l + 1.402 * cr, l - 0.344136 * cb - 0.714136 * cr, l + 1.772 * cb, 255], (y * width + x) * 4);
    }
  return { width, height, data };
}
