// Deterministic, zero-dependency builders for valid and malformed Study and
// Telegram audio containers used across root tests.
const encoder = new TextEncoder();

const OGG_CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let bit = 0; bit < 8; bit++)
    r = (r & 0x8000_0000) !== 0 ? ((r << 1) ^ 0x04c1_1db7) >>> 0 : (r << 1) >>> 0;
  return r >>> 0;
});

function oggCrc(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.length; i++)
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ page[i]!) & 0xff]!) >>> 0;
  return crc >>> 0;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function opusPacketsForDurationMs(
  durationMs: number,
  tag: number,
): { packets: Uint8Array[]; totalSamples: number } {
  let remaining = Math.max(120, Math.floor((durationMs * 48) / 120) * 120);
  const packets: Uint8Array[] = [];
  let totalSamples = 0;
  const shapes: readonly [number, readonly number[]][] = [
    [5760, [0x59, 0x00, 0x00]], // SILK WB 60 ms x 2 equal frames (120 ms)
    [2880, [0x58, 0x00]], // SILK WB 60 ms x 1
    [960, [0xf8, 0x00]], // CELT FB 20 ms x 1
    [480, [0xf0, 0x00]], // CELT FB 10 ms x 1
    [240, [0xe8, 0x00]], // CELT FB 5 ms x 1
    [120, [0xe0, 0x00]], // CELT FB 2.5 ms x 1
  ];
  for (const [samples, bytes] of shapes) {
    while (remaining >= samples) {
      packets.push(new Uint8Array(bytes));
      remaining -= samples;
      totalSamples += samples;
    }
  }
  const last = packets[packets.length - 1]!;
  last[last.length - 1] = tag & 0xff;
  return { packets, totalSamples };
}

function ebmlSize(length: number): Uint8Array {
  if (length < 0x7f) return new Uint8Array([0x80 | length]);
  if (length < 0x3fff)
    return new Uint8Array([0x40 | (length >> 8), length & 0xff]);
  if (length < 0x1f_ffff)
    return new Uint8Array([
      0x20 | (length >> 16),
      (length >> 8) & 0xff,
      length & 0xff,
    ]);
  return new Uint8Array([
    0x10 | (length >>> 24),
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
  ]);
}

function ebmlElement(
  id: readonly number[],
  body: Uint8Array,
  unknownSize = false,
): Uint8Array {
  const size = unknownSize
    ? new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : ebmlSize(body.byteLength);
  return concatBytes([new Uint8Array(id), size, body]);
}

function ebmlUint(value: number): Uint8Array {
  if (value === 0) return new Uint8Array([0]);
  const out: number[] = [];
  let v = value;
  while (v > 0) {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(out);
}

function ebmlFloat64(value: number): Uint8Array {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, false);
  return new Uint8Array(buf);
}

export interface FixtureWebmOptions {
  minBytes?: number;
  headerDurationMs?: number;
  omitDuration?: boolean;
  unknownSizes?: boolean;
  zeroTimestamps?: boolean;
  lacing?: "none" | "xiph" | "fixed" | "ebml";
  codecDelayNs?: number;
}

/** Valid single-track WebM/Opus buffer of the exact requested duration. */
export function fixtureWebmOpus(
  durationMs = 1000,
  tag = 1,
  options: FixtureWebmOptions = {},
): Uint8Array<ArrayBuffer> {
  const { packets, totalSamples } = opusPacketsForDurationMs(durationMs, tag);
  const realMs = totalSamples / 48;
  const infoParts: Uint8Array[] = [
    ebmlElement([0x2a, 0xd7, 0xb1], ebmlUint(1_000_000)),
  ];
  if (!options.omitDuration) {
    infoParts.push(
      ebmlElement([0x44, 0x89], ebmlFloat64(options.headerDurationMs ?? realMs)),
    );
  }
  const trackParts: Uint8Array[] = [
    ebmlElement([0xd7], new Uint8Array([1])),
    ebmlElement([0x83], new Uint8Array([2])),
    ebmlElement([0x86], encoder.encode("A_OPUS")),
    ebmlElement(
      [0xe1],
      ebmlElement([0xb5], ebmlFloat64(48_000)),
    ),
  ];
  if (options.codecDelayNs !== undefined) {
    trackParts.push(ebmlElement([0x56, 0xaa], ebmlUint(options.codecDelayNs)));
  }
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], concatBytes(infoParts));
  const tracks = ebmlElement(
    [0x16, 0x54, 0xae, 0x6b],
    ebmlElement([0xae], concatBytes(trackParts)),
  );

  const clusters: Uint8Array[] = [];
  if (options.lacing && options.lacing !== "none") {
    const mode = options.lacing;
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < packets.length; i += 200) {
      const slice = packets.slice(i, i + 200);
      const lacingBits = mode === "xiph" ? 1 : mode === "fixed" ? 2 : 3;
      const head = new Uint8Array([0x81, 0, 0, 0x80 | (lacingBits << 1), slice.length - 1]);
      if (mode === "fixed") {
        // Equal-size frames (pad shorter tail packets to match the first packet).
        const frameLen = slice[0]!.length;
        const padded = slice.map((p) => {
          const out = new Uint8Array(frameLen);
          out.set(p.subarray(0, frameLen));
          return out;
        });
        chunks.push(ebmlElement([0xa3], concatBytes([head, ...padded])));
      } else if (mode === "xiph") {
        const sizes: number[] = [];
        for (let k = 0; k < slice.length - 1; k++) {
          let rem = slice[k]!.length;
          while (rem >= 255) {
            sizes.push(255);
            rem -= 255;
          }
          sizes.push(rem);
        }
        chunks.push(
          ebmlElement([0xa3], concatBytes([head, new Uint8Array(sizes), ...slice])),
        );
      } else {
        // EBML lacing: first size unsigned VINT, then signed VINT deltas (1-byte bias 63).
        const sizes: Uint8Array[] = [ebmlSize(slice[0]!.length)];
        for (let k = 1; k < slice.length - 1; k++) {
          const delta = slice[k]!.length - slice[k - 1]!.length;
          sizes.push(new Uint8Array([0x80 | (delta + 63)]));
        }
        chunks.push(ebmlElement([0xa3], concatBytes([head, ...sizes, ...slice])));
      }
    }
    clusters.push(
      ebmlElement(
        [0x1f, 0x43, 0xb6, 0x75],
        concatBytes([ebmlElement([0xe7], new Uint8Array([0])), ...chunks]),
        options.unknownSizes,
      ),
    );
  } else {
    let clusterBaseMs = 0;
    let cursorMs = 0;
    let blocks: Uint8Array[] = [];
    const flushCluster = () => {
      if (blocks.length === 0) return;
      clusters.push(
        ebmlElement(
          [0x1f, 0x43, 0xb6, 0x75],
          concatBytes([
            ebmlElement([0xe7], ebmlUint(Math.round(clusterBaseMs))),
            ...blocks,
          ]),
          options.unknownSizes,
        ),
      );
      blocks = [];
    };
    for (const packet of packets) {
      const packetMs =
        packet[0] === 0x59
          ? 120
          : packet[0] === 0x58
            ? 60
            : packet[0] === 0xf8
              ? 20
              : packet[0] === 0xf0
                ? 10
                : packet[0] === 0xe8
                  ? 5
                  : 2.5;
      const ts = options.zeroTimestamps ? 0 : Math.round(cursorMs);
      if (ts - clusterBaseMs > 30_000) {
        flushCluster();
        clusterBaseMs = ts;
      }
      const rel = ts - clusterBaseMs;
      const block = new Uint8Array(4 + packet.length);
      block[0] = 0x81;
      new DataView(block.buffer).setInt16(1, rel, false);
      block[3] = 0x80;
      block.set(packet, 4);
      blocks.push(ebmlElement([0xa3], block));
      cursorMs += packetMs;
    }
    flushCluster();
  }

  const ebml = ebmlElement(
    [0x1a, 0x45, 0xdf, 0xa3],
    ebmlElement([0x42, 0x82], encoder.encode("webm")),
  );
  const clusterBytes = concatBytes(clusters);
  let pad: Uint8Array = new Uint8Array(0);
  if (options.minBytes && options.minBytes > 0) {
    const baseLen =
      ebml.byteLength + 12 + info.byteLength + tracks.byteLength + clusterBytes.byteLength;
    if (baseLen < options.minBytes) {
      pad = ebmlElement([0xec], new Uint8Array(options.minBytes - baseLen));
    }
  }
  const segment = ebmlElement(
    [0x18, 0x53, 0x80, 0x67],
    concatBytes([info, tracks, pad, clusterBytes]),
    options.unknownSizes,
  );
  return concatBytes([ebml, segment]);
}

function oggPage(
  headerType: number,
  granule: bigint,
  serial: number,
  pageSeq: number,
  packets: readonly Uint8Array[],
): Uint8Array {
  const segments: number[] = [];
  let payloadLen = 0;
  for (const packet of packets) {
    payloadLen += packet.length;
    let rem = packet.length;
    while (rem >= 255) {
      segments.push(255);
      rem -= 255;
    }
    segments.push(rem);
  }
  const page = new Uint8Array(27 + segments.length + payloadLen);
  page.set(encoder.encode("OggS"), 0);
  page[4] = 0;
  page[5] = headerType;
  const view = new DataView(page.buffer);
  view.setBigInt64(6, granule, true);
  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, pageSeq >>> 0, true);
  view.setUint32(22, 0, true);
  page[26] = segments.length;
  page.set(segments, 27);
  let pos = 27 + segments.length;
  for (const packet of packets) {
    page.set(packet, pos);
    pos += packet.length;
  }
  view.setUint32(22, oggCrc(page), true);
  return page;
}

export interface FixtureOggOptions {
  serial?: number;
  spoofGranule?: bigint;
}

/** Valid single-stream Ogg/Opus buffer of the exact requested duration. */
export function fixtureOggOpus(
  durationMs = 4000,
  tag: number | string = 1,
  options: FixtureOggOptions = {},
): Uint8Array<ArrayBuffer> {
  const numericTag =
    typeof tag === "number"
      ? tag
      : [...tag].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) & 0xff, 1);
  const serial = options.serial ?? 0x5049_5231;
  const opusHead = new Uint8Array(19);
  opusHead.set(encoder.encode("OpusHead"), 0);
  opusHead[8] = 1; // version
  opusHead[9] = 1; // mono
  const hv = new DataView(opusHead.buffer);
  hv.setUint16(10, 0, true); // pre-skip
  hv.setUint32(12, 48_000, true);
  hv.setInt16(16, 0, true);
  opusHead[18] = 0;

  const vendor = encoder.encode(`pirate-fixture-${tag}`);
  const opusTags = new Uint8Array(8 + 4 + vendor.length + 4);
  opusTags.set(encoder.encode("OpusTags"), 0);
  const tv = new DataView(opusTags.buffer);
  tv.setUint32(8, vendor.length, true);
  opusTags.set(vendor, 12);
  tv.setUint32(12 + vendor.length, 0, true);

  const { packets } = opusPacketsForDurationMs(durationMs, numericTag);
  const pages: Uint8Array[] = [
    oggPage(0x02, 0n, serial, 0, [opusHead]),
    oggPage(0x00, 0n, serial, 1, [opusTags]),
  ];
  let seq = 2;
  let cumulativeSamples = 0n;
  for (let i = 0; i < packets.length; i += 200) {
    const batch = packets.slice(i, i + 200);
    for (const p of batch) {
      cumulativeSamples += BigInt(
        p[0] === 0x59
          ? 5760
          : p[0] === 0x58
            ? 2880
            : p[0] === 0xf8
              ? 960
              : p[0] === 0xf0
                ? 480
                : p[0] === 0xe8
                  ? 240
                  : 120,
      );
    }
    const isLast = i + 200 >= packets.length;
    pages.push(
      oggPage(
        isLast ? 0x04 : 0x00,
        options.spoofGranule ?? cumulativeSamples,
        serial,
        seq++,
        batch,
      ),
    );
  }
  return concatBytes(pages);
}

function mp4Box(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length, false);
  out.set(encoder.encode(type), 4);
  out.set(body, 8);
  return out;
}

function mp4FullBox(
  type: string,
  version: number,
  flags: number,
  body: Uint8Array,
): Uint8Array {
  const full = new Uint8Array(4 + body.length);
  full[0] = version;
  full[1] = (flags >> 16) & 0xff;
  full[2] = (flags >> 8) & 0xff;
  full[3] = flags & 0xff;
  full.set(body, 4);
  return mp4Box(type, full);
}

const AAC_SAMPLE_RATE_INDEX = new Map<number, number>([
  [96000, 0],
  [88200, 1],
  [64000, 2],
  [48000, 3],
  [44100, 4],
  [32000, 5],
  [24000, 6],
  [22050, 7],
  [16000, 8],
  [12000, 9],
  [11025, 10],
  [8000, 11],
  [7350, 12],
]);

/** Minimal ISO BMFF AAC container with independent control over header and sample-table timing. */
export function fixtureMp4Aac(options: {
  frameCount: number;
  sampleDelta?: number;
  sampleRate?: number;
  mvhdMs?: number;
  mdhdMs?: number;
  elstMs?: number;
}): Uint8Array<ArrayBuffer> {
  const sampleRate = options.sampleRate ?? 48_000;
  const sampleDelta = options.sampleDelta ?? 1024;
  const sfIndex = AAC_SAMPLE_RATE_INDEX.get(sampleRate) ?? 3;
  const realMs = Math.round(((options.frameCount * sampleDelta) / sampleRate) * 1000);
  const mvhdMs = options.mvhdMs ?? realMs;
  const mdhdTicks =
    options.mdhdMs !== undefined
      ? Math.round((options.mdhdMs / 1000) * sampleRate)
      : options.frameCount * sampleDelta;

  const ftyp = mp4Box(
    "ftyp",
    concatBytes([
      encoder.encode("isom"),
      new Uint8Array([0, 0, 2, 0]),
      encoder.encode("isommp41"),
    ]),
  );

  const mvhdBody = new Uint8Array(96);
  const mvhdView = new DataView(mvhdBody.buffer);
  mvhdView.setUint32(8, 1000, false); // timescale = 1000
  mvhdView.setUint32(12, mvhdMs, false);
  mvhdView.setUint32(16, 0x0001_0000, false); // rate 1.0
  mvhdView.setUint16(20, 0x0100, false); // volume 1.0
  mvhdView.setUint32(92, 2, false); // next_track_ID
  const mvhd = mp4FullBox("mvhd", 0, 0, mvhdBody);

  const tkhdBody = new Uint8Array(80);
  const tkhdView = new DataView(tkhdBody.buffer);
  tkhdView.setUint32(8, 1, false); // track_ID
  tkhdView.setUint32(16, mvhdMs, false);
  const tkhd = mp4FullBox("tkhd", 0, 3, tkhdBody);

  const trakParts: Uint8Array[] = [tkhd];
  if (options.elstMs !== undefined) {
    const elstBody = new Uint8Array(4 + 12);
    const ev = new DataView(elstBody.buffer);
    ev.setUint32(0, 1, false);
    ev.setUint32(4, options.elstMs, false);
    ev.setInt32(8, 0, false);
    ev.setInt16(12, 1, false);
    ev.setInt16(14, 0, false);
    trakParts.push(mp4Box("edts", mp4FullBox("elst", 0, 0, elstBody)));
  }

  const mdhdBody = new Uint8Array(20);
  const mdhdView = new DataView(mdhdBody.buffer);
  mdhdView.setUint32(8, sampleRate, false);
  mdhdView.setUint32(12, mdhdTicks, false);
  const mdhd = mp4FullBox("mdhd", 0, 0, mdhdBody);

  const hdlrBody = new Uint8Array(21);
  hdlrBody.set(encoder.encode("soun"), 4);
  const hdlr = mp4FullBox("hdlr", 0, 0, hdlrBody);

  // AudioSpecificConfig: 5-bit AOT=2 (AAC-LC), 4-bit sfIndex, 4-bit channels=1, 3-bit 0.
  const asc0 = (2 << 3) | (sfIndex >> 1);
  const asc1 = ((sfIndex & 1) << 7) | (1 << 3);
  const esdsPayload = new Uint8Array([
    0x03, 0x19, 0x00, 0x01, 0x00,
    0x04, 0x11, 0x40, 0x15, 0x00, 0x00, 0x00, 0x00, 0x00, 0xfa, 0x00, 0x00, 0x00, 0xfa, 0x00,
    0x05, 0x02, asc0, asc1,
    0x06, 0x01, 0x02,
  ]);
  const esds = mp4FullBox("esds", 0, 0, esdsPayload);
  const mp4aHeader = new Uint8Array(28);
  const mp4aView = new DataView(mp4aHeader.buffer);
  mp4aView.setUint16(6, 1, false); // data_reference_index
  mp4aView.setUint16(16, 1, false); // channels
  mp4aView.setUint16(18, 16, false); // sampleSize
  mp4aView.setUint16(24, sampleRate, false); // 16.16 fixed-point integer part
  const mp4a = mp4Box("mp4a", concatBytes([mp4aHeader, esds]));
  const stsdCount = new Uint8Array(4);
  new DataView(stsdCount.buffer).setUint32(0, 1, false);
  const stsd = mp4FullBox("stsd", 0, 0, concatBytes([stsdCount, mp4a]));

  const sttsBody = new Uint8Array(12);
  const sttsView = new DataView(sttsBody.buffer);
  sttsView.setUint32(0, 1, false);
  sttsView.setUint32(4, options.frameCount, false);
  sttsView.setUint32(8, sampleDelta, false);
  const stts = mp4FullBox("stts", 0, 0, sttsBody);

  const stszBody = new Uint8Array(8);
  const stszView = new DataView(stszBody.buffer);
  stszView.setUint32(0, 4, false); // fixed 4 bytes per sample
  stszView.setUint32(4, options.frameCount, false);
  const stsz = mp4FullBox("stsz", 0, 0, stszBody);

  const stbl = mp4Box("stbl", concatBytes([stsd, stts, stsz]));
  const minf = mp4Box("minf", stbl);
  const mdia = mp4Box("mdia", concatBytes([mdhd, hdlr, minf]));
  trakParts.push(mdia);
  const moov = mp4Box("moov", concatBytes([mvhd, mp4Box("trak", concatBytes(trakParts))]));
  const mdat = mp4Box("mdat", new Uint8Array(Math.max(16, Math.min(256, options.frameCount * 4))));
  return concatBytes([ftyp, moov, mdat]);
}
