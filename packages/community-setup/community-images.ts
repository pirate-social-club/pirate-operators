import { CommunityError, exact, insist, object, text } from "../community/common.ts";

// Encoded characters. Leave room for the rest of the paired request and
// snapshot. The installed original is also read on every community request.
export const imageLimits = {
  avatar: { edge: 256, encoded: 24_576 },
  cover: { edge: 1200, encoded: 81_920 },
};

export interface CommunityImages {
  /** Kept only when an earlier wizard already wrote it into a saved or signed record. */
  publish?: true;
  avatar?: string;
  cover?: string;
}

export interface CommunityIdentity {
  name: string;
  images?: CommunityImages;
}

function check(condition: unknown): asserts condition {
  insist(condition, "invalid_community_image");
}

// Walk the baseline scan without reconstructing pixels. A final FF D9 alone
// cannot distinguish a complete image from a shortened scan or appended bytes.
function checkScan(
  bytes: string,
  start: number,
  tables: Map<number, string[]>,
  units: number,
  luma: number,
  interval: number,
) {
  let pos = start,
    remaining = 0,
    current = 0;
  function bit() {
    if (!remaining) {
      current = bytes.charCodeAt(pos++);
      check(current <= 255);
      if (current === 255) check(bytes.charCodeAt(pos++) === 0);
      remaining = 8;
    }
    return (current >> --remaining) & 1;
  }
  function symbol(table: string[]) {
    let index = 0;
    for (const level of table) {
      index = index * 2 + bit();
      if (index < level.length) return level.charCodeAt(index);
      index -= level.length;
    }
    throw new CommunityError("invalid_community_image");
  }
  function skip(count: number) {
    while (count-- > 0) bit();
  }
  function marker(code: number) {
    while (remaining) check(bit() === 1);
    check(bytes.charCodeAt(pos++) === 255 && bytes.charCodeAt(pos++) === code);
  }
  let restart = 0;
  for (let unit = 0; unit < units; unit++) {
    if (unit && interval && unit % interval === 0) marker(0xd0 + (restart++ % 8));
    for (let block = 0; block < luma + 2; block++) {
      const id = block < luma ? 0 : 1;
      skip(symbol(tables.get(id)!));
      for (let coefficient = 1; coefficient < 64; coefficient++) {
        const run = symbol(tables.get(0x10 + id)!);
        if (!run) break;
        coefficient += run >> 4;
        check(coefficient < 64);
        skip(run & 15);
      }
    }
  }
  marker(0xd9);
  check(pos === bytes.length);
}

// One 8-bit, three-component baseline frame and one interleaved scan.
// Accept packed or separate coding tables, never application data or comments.
export function communityJpeg(value: unknown, kind: keyof typeof imageLimits) {
  const limit = imageLimits[kind];
  check(typeof value === "string" && value.length <= limit.encoded);
  check(/^[a-zA-Z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0);
  const bytes = atob(value);
  check(btoa(bytes) === value && bytes.startsWith("\xff\xd8") && bytes.endsWith("\xff\xd9"));
  const byte = (i: number) => bytes.charCodeAt(i);
  const word = (i: number) => byte(i) * 256 + byte(i + 1);
  const quant = new Set<number>();
  const tables = new Map<number, string[]>();
  let units = 0,
    luma = 0,
    interval: number | undefined;
  for (let i = 2; i < bytes.length - 2; ) {
    check(byte(i) === 0xff);
    const marker = byte(i + 1);
    const size = word(i + 2);
    const end = i + 2 + size;
    check(size > 2 && end < bytes.length - 2);
    let p = i + 4;
    if (marker === 0xdb) {
      while (p < end) {
        const id = byte(p++);
        check(id <= 1 && !quant.has(id) && p + 64 <= end);
        quant.add(id);
        for (let k = 0; k < 64; k++) check(byte(p++) > 0);
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const id = byte(p++);
        check([0, 1, 16, 17].includes(id) && !tables.has(id) && p + 16 <= end);
        const counts = p;
        p += 16;
        const levels: string[] = [];
        const seen = new Set<number>();
        let free = 1;
        for (let k = 0; k < 16; k++) {
          const count = byte(counts + k);
          free = free * 2 - count;
          check(free > 0 && p + count <= end);
          levels.push(bytes.slice(p, p + count));
          for (let j = 0; j < count; j++) {
            const code = byte(p++);
            check(!seen.has(code));
            seen.add(code);
            check(id < 16 ? code <= 11 : code === 0 || code === 0xf0 || ((code & 15) > 0 && (code & 15) <= 10));
          }
        }
        check(seen.size);
        tables.set(id, levels);
      }
    } else if (marker === 0xc0) {
      const height = word(p + 1),
        width = word(p + 3);
      check(
        !units && size === 17 && byte(p) === 8 && Math.min(width, height) > 0 && Math.max(width, height) <= limit.edge,
      );
      check(bytes.startsWith("\x03\x01", p + 5) && bytes.startsWith("\x00\x02\x11\x01\x03\x11\x01", p + 8));
      const sampling = byte(p + 7);
      check([0x11, 0x21, 0x12, 0x22].includes(sampling));
      const h = sampling >> 4,
        v = sampling & 15;
      luma = h * v;
      units = Math.ceil(width / (8 * h)) * Math.ceil(height / (8 * v));
    } else if (marker === 0xdd) {
      check(size === 4 && interval === undefined);
      interval = word(p);
    } else {
      check(marker === 0xda && units && quant.size === 2 && tables.size === 4);
      check(size === 12 && bytes.startsWith("\x03\x01\x00\x02\x11\x03\x11\x00\x3f\x00", p));
      checkScan(bytes, end, tables, units, luma, interval ?? 0);
      return value;
    }
    i = end;
  }
  throw new CommunityError("invalid_community_image");
}

export function communityImagesFrom(value: unknown): CommunityImages {
  const row = object(value);
  const publish = Object.hasOwn(row, "publish"),
    avatar = Object.hasOwn(row, "avatar"),
    cover = Object.hasOwn(row, "cover");
  exact(row, [...(publish ? ["publish"] : []), ...(avatar ? ["avatar"] : []), ...(cover ? ["cover"] : [])]);
  check((!publish || row.publish === true) && (avatar || cover));
  return {
    ...(publish ? { publish: true } : {}),
    ...(avatar ? { avatar: communityJpeg(row.avatar, "avatar") } : {}),
    ...(cover ? { cover: communityJpeg(row.cover, "cover") } : {}),
  };
}

export function communityIdentityFrom(value: unknown): CommunityIdentity {
  const row = object(value);
  const hasImages = Object.hasOwn(row, "images");
  exact(row, hasImages ? ["name", "images"] : ["name"]);
  const name = text(row.name, 63).trim();
  insist(name, "community_name_required");
  return { name, ...(hasImages ? { images: communityImagesFrom(row.images) } : {}) };
}
