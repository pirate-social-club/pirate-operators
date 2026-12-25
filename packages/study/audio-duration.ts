// Zero-dependency container duration reader for Study and Telegram voice
// recordings. Measures real audio length directly from container structure and
// codec frame metadata across WebM/Opus, Ogg/Opus, MP4/AAC (standard and
// fragmented), and WAV, returning null whenever duration cannot be verified.

export type StudyAudioContentType =
  | "audio/webm"
  | "audio/ogg"
  | "audio/wav"
  | "audio/mp4";

const ASCII = new TextDecoder("latin1");

const AAC_SAMPLE_RATES = [
  96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000,
  12_000, 11_025, 8_000, 7_350,
] as const;

const WAV_EXTENSIBLE_GUID_TAIL = [
  0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b,
  0x71,
] as const;

const SEGMENT_LEVEL_EBML_IDS = new Set([
  0x1f43b675, // Cluster
  0x1c53bb6b, // Cues
  0x1254c367, // Tags
  0x114d9b74, // SeekHead
  0x1549a966, // Info
  0x1654ae6b, // Tracks
  0x1043a770, // Chapters
  0x1941a469, // Attachments
  0x1a45dfa3, // EBML (next chained document)
  0x18538067, // Segment (next chained segment)
]);

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return ASCII.decode(bytes.subarray(start, end));
}

function opusFrameSamples(config: number): number {
  if (config < 12) return [480, 960, 1920, 2880][config & 3]!;
  if (config < 16) return [480, 960][config & 1]!;
  return [120, 240, 480, 960][config & 3]!;
}

/** Exact RFC 6716 decoded duration of one Opus packet, in 48 kHz samples. */
function opusPacketSamples(
  byte0: number,
  byte1: number,
  length: number,
): number | null {
  if (length < 1) return null;
  const frameSamples = opusFrameSamples(byte0 >> 3);
  const code = byte0 & 3;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 1) frames = 2;
  else if (code === 2) {
    if (length < 2) return null;
    frames = 2;
  } else {
    if (length < 2) return null;
    frames = byte1 & 0x3f;
    if (frames === 0) return null;
  }
  const total = frames * frameSamples;
  // RFC 6716 section 3.2.5 caps a single Opus packet at 120 ms (5760 samples).
  if (total > 5_760) return null;
  return total;
}

// ---------------------------------------------------------------------------
// WAV (RIFF / WAVE)
// ---------------------------------------------------------------------------

function readWavDurationMs(audio: Uint8Array): number | null {
  if (audio.length < 44) return null;
  if (ascii(audio, 0, 4) !== "RIFF" || ascii(audio, 8, 12) !== "WAVE")
    return null;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const riffSize = view.getUint32(4, true);
  const end = 8 + riffSize;
  if (riffSize < 36 || end > audio.length || audio.length - end > 1)
    return null;

  let hasFmt = false;
  let hasData = false;
  let byteRate = 0;
  let blockAlign = 0;
  let dataBytes = 0;

  let offset = 12;
  while (offset < end) {
    if (offset + 8 > end) return null;
    const id = ascii(audio, offset, offset + 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    const bodyEnd = bodyStart + chunkSize;
    if (bodyEnd > end) return null;

    if (id === "fmt ") {
      if (hasFmt || chunkSize < 16) return null;
      const formatTag = view.getUint16(bodyStart, true);
      const channels = view.getUint16(bodyStart + 2, true);
      const sampleRate = view.getUint32(bodyStart + 4, true);
      byteRate = view.getUint32(bodyStart + 8, true);
      blockAlign = view.getUint16(bodyStart + 12, true);
      const bitsPerSample = view.getUint16(bodyStart + 14, true);

      let effectiveFormat = formatTag;
      if (formatTag === 0xfffe) {
        if (chunkSize < 40) return null;
        effectiveFormat = view.getUint16(bodyStart + 24, true);
        for (let i = 0; i < WAV_EXTENSIBLE_GUID_TAIL.length; i++) {
          if (audio[bodyStart + 26 + i] !== WAV_EXTENSIBLE_GUID_TAIL[i])
            return null;
        }
        if (effectiveFormat !== 1 && effectiveFormat !== 3) return null;
      }

      const validBits =
        (effectiveFormat === 1 &&
          (bitsPerSample === 8 ||
            bitsPerSample === 16 ||
            bitsPerSample === 24 ||
            bitsPerSample === 32)) ||
        (effectiveFormat === 3 &&
          (bitsPerSample === 32 || bitsPerSample === 64)) ||
        ((effectiveFormat === 6 || effectiveFormat === 7) &&
          bitsPerSample === 8);
      if (!validBits || channels < 1 || channels > 16 || sampleRate === 0)
        return null;
      const expectedBlockAlign = channels * (bitsPerSample / 8);
      if (
        blockAlign !== expectedBlockAlign ||
        byteRate !== sampleRate * blockAlign
      )
        return null;
      hasFmt = true;
    } else if (id === "data") {
      hasData = true;
      dataBytes += chunkSize;
    }

    const padded = bodyEnd + (chunkSize & 1);
    offset = padded <= end ? padded : bodyEnd;
  }

  if (!hasFmt || !hasData || dataBytes === 0 || dataBytes % blockAlign !== 0)
    return null;
  return (dataBytes / byteRate) * 1_000;
}

// ---------------------------------------------------------------------------
// Ogg / Opus (RFC 3533 + RFC 7845)
// ---------------------------------------------------------------------------

interface OggOpusStream {
  serial: number;
  nextPageSeq: number;
  eos: boolean;
  packetIndex: number;
  inPacket: boolean;
  headerChunks: Uint8Array[];
  headerLen: number;
  audioLen: number;
  audioB0: number;
  audioB1: number;
  hasOpusHead: boolean;
  hasOpusTags: boolean;
  preSkip: number;
  audioPackets: number;
  totalPacketSamples: number;
  lastPacketSamples: number;
  hasAudioGranule: boolean;
  lastGranule: bigint;
}

function finalizeOggStream(stream: OggOpusStream): number | null {
  if (
    stream.inPacket ||
    !stream.hasOpusHead ||
    !stream.hasOpusTags ||
    stream.audioPackets === 0
  )
    return null;
  const rawPacketSamples = Math.max(
    0,
    stream.totalPacketSamples - stream.preSkip,
  );
  if (!stream.hasAudioGranule) return rawPacketSamples;
  if (stream.lastGranule > BigInt(Number.MAX_SAFE_INTEGER)) return Infinity;
  const granuleNum = Number(stream.lastGranule);
  const granuleSamples = Math.max(0, granuleNum - stream.preSkip);
  // RFC 7845 section 4 allows the final EOS page granule to trim up to one
  // packet of trailing encoder padding. Larger discrepancies cannot shorten
  // the real decoded duration.
  if (
    stream.eos &&
    granuleNum <= stream.totalPacketSamples &&
    stream.totalPacketSamples - granuleNum <= stream.lastPacketSamples
  ) {
    return granuleSamples;
  }
  return Math.max(rawPacketSamples, granuleSamples);
}

function joinChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}

function readOggOpusDurationMs(audio: Uint8Array): number | null {
  if (audio.length < 27) return null;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  let stream: OggOpusStream | null = null;
  let completedSamples = 0;
  let offset = 0;

  while (offset < audio.length) {
    if (offset + 27 > audio.length) return null;
    if (ascii(audio, offset, offset + 4) !== "OggS") return null;
    if (audio[offset + 4] !== 0) return null;
    const headerType = audio[offset + 5]!;
    if ((headerType & ~0x07) !== 0) return null;
    const continued = (headerType & 0x01) !== 0;
    const bos = (headerType & 0x02) !== 0;
    const eos = (headerType & 0x04) !== 0;

    const granule = view.getBigInt64(offset + 6, true);
    if (granule < -1n) return null;
    const serial = view.getUint32(offset + 14, true);
    const pageSeq = view.getUint32(offset + 18, true);
    const segmentCount = audio[offset + 26]!;
    const tableStart = offset + 27;
    const tableEnd = tableStart + segmentCount;
    if (tableEnd > audio.length) return null;

    let payloadBytes = 0;
    for (let i = 0; i < segmentCount; i++) payloadBytes += audio[tableStart + i]!;
    const pageEnd = tableEnd + payloadBytes;
    if (pageEnd > audio.length) return null;

    if (bos) {
      if (continued || pageSeq !== 0) return null;
      if (stream !== null) {
        if (!stream.eos) return null;
        const linkSamples = finalizeOggStream(stream);
        if (linkSamples === null) return null;
        completedSamples += linkSamples;
      }
      stream = {
        serial,
        nextPageSeq: 1,
        eos: false,
        packetIndex: 0,
        inPacket: false,
        headerChunks: [],
        headerLen: 0,
        audioLen: 0,
        audioB0: 0,
        audioB1: 0,
        hasOpusHead: false,
        hasOpusTags: false,
        preSkip: 0,
        audioPackets: 0,
        totalPacketSamples: 0,
        lastPacketSamples: 0,
        hasAudioGranule: false,
        lastGranule: 0n,
      };
    } else {
      if (
        stream === null ||
        stream.eos ||
        stream.serial !== serial ||
        pageSeq !== stream.nextPageSeq
      )
        return null;
      stream.nextPageSeq += 1;
    }

    if (continued !== stream.inPacket) return null;

    let cursor = tableEnd;
    let packetsFinishedOnPage = 0;
    for (let i = 0; i < segmentCount; i++) {
      const segLen = audio[tableStart + i]!;
      const seg = audio.subarray(cursor, cursor + segLen);
      cursor += segLen;

      if (stream.packetIndex < 2) {
        stream.headerChunks.push(seg);
        stream.headerLen += segLen;
      } else {
        if (stream.audioLen === 0 && segLen >= 1) stream.audioB0 = seg[0]!;
        if (stream.audioLen === 0 && segLen >= 2) stream.audioB1 = seg[1]!;
        else if (stream.audioLen === 1 && segLen >= 1) stream.audioB1 = seg[0]!;
        stream.audioLen += segLen;
      }

      if (segLen < 255) {
        stream.inPacket = false;
        packetsFinishedOnPage += 1;
        if (stream.packetIndex === 0) {
          if (stream.headerLen < 19) return null;
          const head = joinChunks(stream.headerChunks, stream.headerLen);
          if (ascii(head, 0, 8) !== "OpusHead") return null;
          if ((head[8]! & 0xf0) !== 0 || head[9]! < 1) return null;
          stream.preSkip = new DataView(
            head.buffer,
            head.byteOffset,
            head.byteLength,
          ).getUint16(10, true);
          stream.hasOpusHead = true;
          stream.headerChunks = [];
          stream.headerLen = 0;
        } else if (stream.packetIndex === 1) {
          if (stream.headerLen < 8) return null;
          const tags = joinChunks(stream.headerChunks, stream.headerLen);
          if (ascii(tags, 0, 8) !== "OpusTags") return null;
          stream.hasOpusTags = true;
          stream.headerChunks = [];
          stream.headerLen = 0;
        } else {
          const samples = opusPacketSamples(
            stream.audioB0,
            stream.audioB1,
            stream.audioLen,
          );
          if (samples === null) return null;
          stream.totalPacketSamples += samples;
          stream.lastPacketSamples = samples;
          stream.audioPackets += 1;
          stream.audioLen = 0;
          stream.audioB0 = 0;
          stream.audioB1 = 0;
        }
        stream.packetIndex += 1;
      } else {
        stream.inPacket = true;
      }
    }

    if (bos && (packetsFinishedOnPage !== 1 || stream.inPacket)) return null;

    if (granule !== -1n && stream.audioPackets > 0) {
      if (stream.hasAudioGranule && granule < stream.lastGranule) return null;
      stream.lastGranule = granule;
      stream.hasAudioGranule = true;
    }
    if (eos) stream.eos = true;
    offset = pageEnd;
  }

  if (stream === null) return null;
  const finalSamples = finalizeOggStream(stream);
  if (finalSamples === null) return null;
  const totalSamples = completedSamples + finalSamples;
  if (totalSamples <= 0) return null;
  return (totalSamples / 48_000) * 1_000;
}

// ---------------------------------------------------------------------------
// WebM / EBML (Opus audio)
// ---------------------------------------------------------------------------

function readEbmlId(
  bytes: Uint8Array,
  pos: number,
  end: number,
): { id: number; next: number } | null {
  if (pos >= end) return null;
  const first = bytes[pos]!;
  if (first === 0) return null;
  const lead = Math.clz32(first) - 24;
  if (lead > 3) return null;
  const len = lead + 1;
  if (pos + len > end) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + bytes[pos + i]!;
  const dataMask = (1 << (7 - lead)) - 1;
  const firstData = first & dataMask;
  const allZero =
    firstData === 0 &&
    bytes.subarray(pos + 1, pos + len).every((b) => b === 0);
  const allOne =
    firstData === dataMask &&
    bytes.subarray(pos + 1, pos + len).every((b) => b === 0xff);
  if (allZero || allOne) return null;
  return { id, next: pos + len };
}

function readEbmlSize(
  bytes: Uint8Array,
  pos: number,
  end: number,
): { size: number | null; len: number; next: number } | null {
  if (pos >= end) return null;
  const first = bytes[pos]!;
  if (first === 0) return null;
  const lead = Math.clz32(first) - 24;
  if (lead > 7) return null;
  const len = lead + 1;
  if (pos + len > end) return null;
  const mask = (1 << (7 - lead)) - 1;
  const firstData = first & mask;
  let allOnes = firstData === mask;
  let value = BigInt(firstData);
  for (let i = 1; i < len; i++) {
    const b = bytes[pos + i]!;
    if (b !== 0xff) allOnes = false;
    value = (value << 8n) | BigInt(b);
  }
  if (allOnes) return { size: null, len, next: pos + len };
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return { size: Number(value), len, next: pos + len };
}

function readEbmlUint(bytes: Uint8Array, start: number, end: number): number | null {
  const len = end - start;
  if (len < 0 || len > 8) return null;
  let value = 0n;
  for (let i = start; i < end; i++) value = (value << 8n) | BigInt(bytes[i]!);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function readEbmlSignedInt(
  bytes: Uint8Array,
  start: number,
  end: number,
): number | null {
  const len = end - start;
  if (len < 1 || len > 8) return null;
  let value = (bytes[start]! & 0x80) !== 0 ? -1n : 0n;
  for (let i = start; i < end; i++) value = (value << 8n) | BigInt(bytes[i]!);
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  )
    return null;
  return Number(value);
}

function readEbmlFloat(bytes: Uint8Array, start: number, end: number): number | null {
  const len = end - start;
  if (len === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, len);
  const val =
    len === 4
      ? view.getFloat32(0, false)
      : len === 8
        ? view.getFloat64(0, false)
        : NaN;
  return Number.isFinite(val) ? val : null;
}

function readEbmlString(bytes: Uint8Array, start: number, end: number): string {
  let trimEnd = end;
  while (trimEnd > start && bytes[trimEnd - 1] === 0) trimEnd -= 1;
  return ascii(bytes, start, trimEnd);
}

function unpackBlockFrames(
  bytes: Uint8Array,
  start: number,
  end: number,
  lacing: number,
): Uint8Array[] | null {
  if (lacing === 0) {
    if (start >= end) return null;
    return [bytes.subarray(start, end)];
  }
  if (start >= end) return null;
  const frameCount = bytes[start]! + 1;
  let pos = start + 1;

  if (lacing === 2) {
    const bodyLen = end - pos;
    if (bodyLen === 0 || bodyLen % frameCount !== 0) return null;
    const each = bodyLen / frameCount;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < frameCount; i++) {
      frames.push(bytes.subarray(pos, pos + each));
      pos += each;
    }
    return frames;
  }

  const sizes: number[] = [];
  if (lacing === 1) {
    for (let i = 0; i < frameCount - 1; i++) {
      let frameLen = 0;
      while (true) {
        if (pos >= end) return null;
        const b = bytes[pos++]!;
        frameLen += b;
        if (b !== 255) break;
      }
      sizes.push(frameLen);
    }
  } else {
    // EBML lacing: first size unsigned VINT, remaining sizes signed VINT deltas.
    const first = readEbmlSize(bytes, pos, end);
    if (!first || first.size === null) return null;
    sizes.push(first.size);
    pos = first.next;
    let prev = first.size;
    for (let i = 1; i < frameCount - 1; i++) {
      const deltaVint = readEbmlSize(bytes, pos, end);
      if (!deltaVint || deltaVint.size === null || deltaVint.len > 7) return null;
      const bias = 2 ** (7 * deltaVint.len - 1) - 1;
      const next = prev + (deltaVint.size - bias);
      if (next < 0) return null;
      sizes.push(next);
      prev = next;
      pos = deltaVint.next;
    }
  }

  const frames: Uint8Array[] = [];
  for (const frameLen of sizes) {
    if (pos + frameLen > end) return null;
    frames.push(bytes.subarray(pos, pos + frameLen));
    pos += frameLen;
  }
  if (pos >= end) return null;
  frames.push(bytes.subarray(pos, end));
  return frames;
}

function readWebmDurationMs(audio: Uint8Array): number | null {
  if (audio.length < 12) return null;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  let pos = 0;
  let hasEbml = false;
  let segmentCount = 0;
  let totalDurationMs = 0;

  while (pos < audio.length) {
    const topId = readEbmlId(audio, pos, audio.length);
    if (!topId) return null;
    const topSize = readEbmlSize(audio, topId.next, audio.length);
    if (!topSize) return null;
    const bodyStart = topSize.next;

    if (topId.id === 0x1a45dfa3) {
      if (topSize.size === null || bodyStart + topSize.size > audio.length)
        return null;
      const headerEnd = bodyStart + topSize.size;
      let docType = "matroska";
      let hp = bodyStart;
      while (hp < headerEnd) {
        const cid = readEbmlId(audio, hp, headerEnd);
        if (!cid) return null;
        const csz = readEbmlSize(audio, cid.next, headerEnd);
        if (!csz || csz.size === null || csz.next + csz.size > headerEnd)
          return null;
        if (cid.id === 0x4282)
          docType = readEbmlString(audio, csz.next, csz.next + csz.size);
        hp = csz.next + csz.size;
      }
      if (docType !== "webm" && docType !== "matroska") return null;
      hasEbml = true;
      pos = headerEnd;
      continue;
    }

    if (topId.id !== 0x18538067 || !hasEbml) return null;
    const segUnknown = topSize.size === null;
    const segLimit = segUnknown ? audio.length : bodyStart + topSize.size!;
    if (segLimit > audio.length) return null;

    let timestampScale = 1_000_000;
    let headerDurationTicks: number | null = null;
    let audioTrack: { trackNumber: number; codecDelayNs: number } | null = null;
    let opusSamples = 0;
    let lastDiscardNs = 0;
    let blockCount = 0;
    let minBlockStartMs = Infinity;
    let maxBlockEndMs = -Infinity;

    const parseBlock = (
      start: number,
      end: number,
      clusterTimestamp: number,
      blockDurationTicks: number | null,
      discardPaddingNs: number,
    ): boolean => {
      if (audioTrack === null) return false;
      const trackVint = readEbmlSize(audio, start, end);
      if (!trackVint || trackVint.size === null) return false;
      if (trackVint.size !== audioTrack.trackNumber) return false;
      if (trackVint.next + 3 > end) return false;
      const relTs = view.getInt16(trackVint.next, false);
      const flags = audio[trackVint.next + 2]!;
      const lacing = (flags >> 1) & 3;
      const frames = unpackBlockFrames(audio, trackVint.next + 3, end, lacing);
      if (!frames) return false;

      let blockSamples = 0;
      for (const frame of frames) {
        const samples = opusPacketSamples(
          frame[0] ?? 0,
          frame[1] ?? 0,
          frame.length,
        );
        if (samples === null) return false;
        blockSamples += samples;
      }
      opusSamples += blockSamples;
      blockCount += 1;
      const blockOpusMs = blockSamples / 48;
      // Only a final block's trailing discard (<= its own duration) trims padding.
      lastDiscardNs =
        discardPaddingNs > 0
          ? Math.min(discardPaddingNs, blockOpusMs * 1_000_000)
          : 0;
      const blockStartMs =
        ((clusterTimestamp + relTs) * timestampScale) / 1_000_000;
      const blockDurMs = Math.max(
        blockOpusMs,
        blockDurationTicks !== null
          ? (blockDurationTicks * timestampScale) / 1_000_000
          : 0,
      );
      if (blockStartMs < minBlockStartMs) minBlockStartMs = blockStartMs;
      if (blockStartMs + blockDurMs > maxBlockEndMs)
        maxBlockEndMs = blockStartMs + blockDurMs;
      return true;
    };

    let sp = bodyStart;
    while (sp < segLimit) {
      const childId = readEbmlId(audio, sp, segLimit);
      if (!childId) return null;
      if (
        segUnknown &&
        (childId.id === 0x1a45dfa3 || childId.id === 0x18538067)
      )
        break;
      const childSize = readEbmlSize(audio, childId.next, segLimit);
      if (!childSize) return null;
      const cStart = childSize.next;

      if (childId.id === 0x1549a966) {
        if (childSize.size === null || cStart + childSize.size > segLimit)
          return null;
        const cEnd = cStart + childSize.size;
        let ip = cStart;
        while (ip < cEnd) {
          const eid = readEbmlId(audio, ip, cEnd);
          if (!eid) return null;
          const esz = readEbmlSize(audio, eid.next, cEnd);
          if (!esz || esz.size === null || esz.next + esz.size > cEnd)
            return null;
          if (eid.id === 0x2ad7b1) {
            const scale = readEbmlUint(audio, esz.next, esz.next + esz.size);
            if (scale === null || scale === 0) return null;
            timestampScale = scale;
          } else if (eid.id === 0x4489) {
            const dur = readEbmlFloat(audio, esz.next, esz.next + esz.size);
            if (dur === null || dur < 0) return null;
            headerDurationTicks = dur;
          }
          ip = esz.next + esz.size;
        }
        sp = cEnd;
      } else if (childId.id === 0x1654ae6b) {
        if (childSize.size === null || cStart + childSize.size > segLimit)
          return null;
        const cEnd = cStart + childSize.size;
        let tp = cStart;
        while (tp < cEnd) {
          const eid = readEbmlId(audio, tp, cEnd);
          if (!eid) return null;
          const esz = readEbmlSize(audio, eid.next, cEnd);
          if (!esz || esz.size === null || esz.next + esz.size > cEnd)
            return null;
          if (eid.id === 0xae) {
            const entryEnd = esz.next + esz.size;
            let ep = esz.next;
            let trackNumber = 0;
            let trackType = 0;
            let codecId = "";
            let codecDelayNs = 0;
            while (ep < entryEnd) {
              const fid = readEbmlId(audio, ep, entryEnd);
              if (!fid) return null;
              const fsz = readEbmlSize(audio, fid.next, entryEnd);
              if (!fsz || fsz.size === null || fsz.next + fsz.size > entryEnd)
                return null;
              if (fid.id === 0xd7) {
                const n = readEbmlUint(audio, fsz.next, fsz.next + fsz.size);
                if (n === null || n === 0) return null;
                trackNumber = n;
              } else if (fid.id === 0x83) {
                const t = readEbmlUint(audio, fsz.next, fsz.next + fsz.size);
                if (t === null) return null;
                trackType = t;
              } else if (fid.id === 0x86) {
                codecId = readEbmlString(audio, fsz.next, fsz.next + fsz.size);
              } else if (fid.id === 0x56aa) {
                const d = readEbmlUint(audio, fsz.next, fsz.next + fsz.size);
                if (d === null) return null;
                codecDelayNs = d;
              }
              ep = fsz.next + fsz.size;
            }
            if (trackType !== 2 || codecId !== "A_OPUS" || audioTrack !== null)
              return null;
            if (trackNumber === 0) return null;
            audioTrack = { trackNumber, codecDelayNs };
          }
          tp = esz.next + esz.size;
        }
        sp = cEnd;
      } else if (childId.id === 0x1f43b675) {
        if (audioTrack === null) return null;
        const clusterUnknown = childSize.size === null;
        const clusterLimit = clusterUnknown
          ? segLimit
          : cStart + childSize.size!;
        if (clusterLimit > segLimit) return null;
        let clusterTimestamp = 0;
        let cp = cStart;
        while (cp < clusterLimit) {
          const eid = readEbmlId(audio, cp, clusterLimit);
          if (!eid) return null;
          if (clusterUnknown && SEGMENT_LEVEL_EBML_IDS.has(eid.id)) break;
          const esz = readEbmlSize(audio, eid.next, clusterLimit);
          if (!esz || esz.size === null || esz.next + esz.size > clusterLimit)
            return null;
          const eStart = esz.next;
          const eEnd = eStart + esz.size;
          if (eid.id === 0xe7) {
            const ts = readEbmlUint(audio, eStart, eEnd);
            if (ts === null) return null;
            clusterTimestamp = ts;
          } else if (eid.id === 0xa3) {
            if (!parseBlock(eStart, eEnd, clusterTimestamp, null, 0))
              return null;
          } else if (eid.id === 0xa0) {
            let bp = eStart;
            let blockRange: [number, number] | null = null;
            let blockDurationTicks: number | null = null;
            let discardPaddingNs = 0;
            while (bp < eEnd) {
              const bid = readEbmlId(audio, bp, eEnd);
              if (!bid) return null;
              const bsz = readEbmlSize(audio, bid.next, eEnd);
              if (!bsz || bsz.size === null || bsz.next + bsz.size > eEnd)
                return null;
              if (bid.id === 0xa1) blockRange = [bsz.next, bsz.next + bsz.size];
              else if (bid.id === 0x9b) {
                const dur = readEbmlUint(audio, bsz.next, bsz.next + bsz.size);
                if (dur === null) return null;
                blockDurationTicks = dur;
              } else if (bid.id === 0x75a2) {
                const pad = readEbmlSignedInt(
                  audio,
                  bsz.next,
                  bsz.next + bsz.size,
                );
                if (pad === null) return null;
                discardPaddingNs = pad;
              }
              bp = bsz.next + bsz.size;
            }
            if (
              !blockRange ||
              !parseBlock(
                blockRange[0],
                blockRange[1],
                clusterTimestamp,
                blockDurationTicks,
                discardPaddingNs,
              )
            )
              return null;
          }
          cp = eEnd;
        }
        sp = cp;
      } else {
        if (childSize.size === null || cStart + childSize.size > segLimit)
          return null;
        sp = cStart + childSize.size;
      }
    }

    if (audioTrack === null || blockCount === 0) return null;
    // Cap pre-skip subtraction to 120 ms so a forged CodecDelay cannot erase audio.
    const codecDelayMs = Math.min(audioTrack.codecDelayNs / 1_000_000, 120);
    const discardMs = lastDiscardNs / 1_000_000;
    const opusDurationMs = Math.max(
      0,
      opusSamples / 48 - codecDelayMs - discardMs,
    );
    const timelineDurationMs =
      minBlockStartMs < -120
        ? maxBlockEndMs - minBlockStartMs
        : Math.max(0, maxBlockEndMs);
    const headerDurationMs =
      headerDurationTicks !== null
        ? (headerDurationTicks * timestampScale) / 1_000_000
        : 0;
    const segDurationMs = Math.max(
      opusDurationMs,
      timelineDurationMs,
      headerDurationMs,
    );
    if (!Number.isFinite(segDurationMs) || segDurationMs <= 0) return null;
    totalDurationMs += segDurationMs;
    segmentCount += 1;
    pos = sp;
  }

  return segmentCount > 0 && totalDurationMs > 0 ? totalDurationMs : null;
}

// ---------------------------------------------------------------------------
// MP4 / ISO BMFF (standard and fragmented AAC / Opus / PCM)
// ---------------------------------------------------------------------------

interface Mp4Box {
  type: string;
  bodyStart: number;
  end: number;
}

function readMp4Box(
  audio: Uint8Array,
  view: DataView,
  pos: number,
  end: number,
): Mp4Box | null {
  if (pos + 8 > end) return null;
  const size32 = view.getUint32(pos, false);
  const type = ascii(audio, pos + 4, pos + 8);
  let headerSize = 8;
  let size = size32;
  if (size32 === 1) {
    if (pos + 16 > end) return null;
    const big = view.getBigUint64(pos + 8, false);
    if (big < 16n || big > BigInt(end - pos)) return null;
    size = Number(big);
    headerSize = 16;
  } else if (size32 === 0) {
    size = end - pos;
  } else if (size32 < 8 || pos + size32 > end) {
    return null;
  }
  return { type, bodyStart: pos + headerSize, end: pos + size };
}

function readBigUintSafe(view: DataView, offset: number): number | null {
  const v = view.getBigUint64(offset, false);
  if (v === 0xffff_ffff_ffff_ffffn) return 0;
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) return Infinity;
  return Number(v);
}

function readDescrLength(
  bytes: Uint8Array,
  pos: number,
  end: number,
): { length: number; next: number } | null {
  let length = 0;
  for (let i = 0; i < 4; i++) {
    if (pos >= end) return null;
    const b = bytes[pos++]!;
    length = (length << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) return { length, next: pos };
  }
  return null;
}

function readBits(
  bytes: Uint8Array,
  start: number,
  end: number,
  bitOffset: number,
  bitCount: number,
): number | null {
  if (bitOffset + bitCount > (end - start) * 8) return null;
  let value = 0;
  for (let i = 0; i < bitCount; i++) {
    const bitIndex = bitOffset + i;
    const byte = bytes[start + (bitIndex >> 3)]!;
    const bit = (byte >> (7 - (bitIndex & 7))) & 1;
    value = (value << 1) | bit;
  }
  return value;
}

function parseEsdsAac(
  bytes: Uint8Array,
  start: number,
  end: number,
): { aot: number; sampleRate: number } | null {
  if (start + 4 > end) return null;
  let pos = start + 4; // FullBox version + flags
  let hasMp4Audio = false;
  let result: { aot: number; sampleRate: number } | null = null;

  const walkDescriptors = (from: number, to: number): boolean => {
    let p = from;
    while (p < to) {
      const tag = bytes[p++]!;
      const lenInfo = readDescrLength(bytes, p, to);
      if (!lenInfo) return false;
      const dStart = lenInfo.next;
      const dEnd = dStart + lenInfo.length;
      if (dEnd > to) return false;

      if (tag === 0x03) {
        if (dStart + 3 > dEnd) return false;
        const flags = bytes[dStart + 2]!;
        let inner = dStart + 3;
        if ((flags & 0x80) !== 0) inner += 2;
        if ((flags & 0x40) !== 0) {
          if (inner >= dEnd) return false;
          inner += 1 + bytes[inner]!;
        }
        if ((flags & 0x20) !== 0) inner += 2;
        if (inner > dEnd) return false;
        if (!walkDescriptors(inner, dEnd)) return false;
      } else if (tag === 0x04) {
        if (dStart + 13 > dEnd) return false;
        const objectTypeIndication = bytes[dStart]!;
        if (objectTypeIndication !== 0x40) return false;
        hasMp4Audio = true;
        if (!walkDescriptors(dStart + 13, dEnd)) return false;
      } else if (tag === 0x05) {
        if (dStart + 2 > dEnd) return false;
        let aot = readBits(bytes, dStart, dEnd, 0, 5);
        if (aot === null) return false;
        let bitPos = 5;
        if (aot === 31) {
          const ext = readBits(bytes, dStart, dEnd, bitPos, 6);
          if (ext === null) return false;
          aot = 32 + ext;
          bitPos += 6;
        }
        const sfIndex = readBits(bytes, dStart, dEnd, bitPos, 4);
        if (sfIndex === null) return false;
        bitPos += 4;
        let sampleRate = 0;
        if (sfIndex <= 12) sampleRate = AAC_SAMPLE_RATES[sfIndex]!;
        else if (sfIndex === 15) {
          const explicit = readBits(bytes, dStart, dEnd, bitPos, 24);
          if (explicit === null || explicit === 0) return false;
          sampleRate = explicit;
        } else return false;
        result = { aot, sampleRate };
      }
      p = dEnd;
    }
    return true;
  };

  if (!walkDescriptors(pos, end)) return null;
  return hasMp4Audio ? result : null;
}

function findEsdsInAudioSampleEntry(
  audio: Uint8Array,
  view: DataView,
  start: number,
  end: number,
): { aot: number; sampleRate: number } | null {
  let pos = start;
  while (pos < end) {
    const box = readMp4Box(audio, view, pos, end);
    if (!box) return null;
    if (box.type === "esds")
      return parseEsdsAac(audio, box.bodyStart, box.end);
    if (box.type === "wave") {
      const nested = findEsdsInAudioSampleEntry(
        audio,
        view,
        box.bodyStart,
        box.end,
      );
      if (nested) return nested;
    }
    pos = box.end;
  }
  return null;
}

interface Mp4AudioTrack {
  trackId: number;
  tkhdDurationTicks: number;
  elstDurationTicks: number;
  mdhdTimescale: number;
  mdhdDurationTicks: number;
  codec: string;
  sampleRate: number;
  aacAot: number;
  sttsSampleCount: number;
  sttsDurationTicks: number;
  stszSampleCount: number;
  fragSampleCount: number;
  fragDurationTicks: number;
  maxFragEndTicks: number;
}

function readMp4DurationMs(audio: Uint8Array): number | null {
  if (audio.length < 16) return null;
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);

  let pos = 0;
  let seenFtyp = false;
  let seenMoov = false;
  let mdatBytes = 0;
  let mvhdTimescale = 0;
  let mvhdDurationTicks = 0;
  let mehdDurationTicks = 0;
  const trexDefaultDuration = new Map<number, number>();
  let audioTrack: Mp4AudioTrack | null = null;

  while (pos < audio.length) {
    const box = readMp4Box(audio, view, pos, audio.length);
    if (!box) return null;

    if (!seenFtyp) {
      if (box.type !== "ftyp" || box.end - pos < 16) return null;
      seenFtyp = true;
      pos = box.end;
      continue;
    }
    if (box.type === "ftyp") return null;

    if (box.type === "mdat") {
      mdatBytes += box.end - box.bodyStart;
      pos = box.end;
      continue;
    }

    if (box.type === "moov") {
      if (seenMoov) return null;
      seenMoov = true;
      let mp = box.bodyStart;
      while (mp < box.end) {
        const child = readMp4Box(audio, view, mp, box.end);
        if (!child) return null;

        if (child.type === "mvhd") {
          if (child.bodyStart + 20 > child.end) return null;
          const ver = audio[child.bodyStart]!;
          if (ver === 0) {
            mvhdTimescale = view.getUint32(child.bodyStart + 12, false);
            const dur = view.getUint32(child.bodyStart + 16, false);
            mvhdDurationTicks = dur === 0xffff_ffff ? 0 : dur;
          } else if (ver === 1) {
            if (child.bodyStart + 32 > child.end) return null;
            mvhdTimescale = view.getUint32(child.bodyStart + 20, false);
            const dur = readBigUintSafe(view, child.bodyStart + 24);
            if (dur === null) return null;
            mvhdDurationTicks = dur;
          } else return null;
          if (mvhdTimescale === 0) return null;
        } else if (child.type === "mvex") {
          let xp = child.bodyStart;
          while (xp < child.end) {
            const xb = readMp4Box(audio, view, xp, child.end);
            if (!xb) return null;
            if (xb.type === "mehd") {
              if (xb.bodyStart + 8 > xb.end) return null;
              const ver = audio[xb.bodyStart]!;
              if (ver === 0) {
                mehdDurationTicks = view.getUint32(xb.bodyStart + 4, false);
              } else if (ver === 1) {
                if (xb.bodyStart + 12 > xb.end) return null;
                const dur = readBigUintSafe(view, xb.bodyStart + 4);
                if (dur === null) return null;
                mehdDurationTicks = dur;
              } else return null;
            } else if (xb.type === "trex") {
              if (xb.bodyStart + 24 > xb.end) return null;
              const trackId = view.getUint32(xb.bodyStart + 4, false);
              const defDur = view.getUint32(xb.bodyStart + 12, false);
              trexDefaultDuration.set(trackId, defDur);
            }
            xp = xb.end;
          }
        } else if (child.type === "trak") {
          let trackId = 0;
          let tkhdDurationTicks = 0;
          let elstDurationTicks = 0;
          let handlerType = "";
          let mdhdTimescale = 0;
          let mdhdDurationTicks = 0;
          let codec = "";
          let sampleRate = 0;
          let aacAot = 2;
          let sttsSampleCount = 0;
          let sttsDurationTicks = 0;
          let stszSampleCount = 0;
          let hasStsd = false;
          let stsdCount = 0;
          let hasStts = false;
          let hasStsz = false;

          let tp = child.bodyStart;
          while (tp < child.end) {
            const tb = readMp4Box(audio, view, tp, child.end);
            if (!tb) return null;
            if (tb.type === "tkhd") {
              if (tb.bodyStart + 24 > tb.end) return null;
              const ver = audio[tb.bodyStart]!;
              if (ver === 0) {
                trackId = view.getUint32(tb.bodyStart + 12, false);
                const dur = view.getUint32(tb.bodyStart + 20, false);
                tkhdDurationTicks = dur === 0xffff_ffff ? 0 : dur;
              } else if (ver === 1) {
                if (tb.bodyStart + 36 > tb.end) return null;
                trackId = view.getUint32(tb.bodyStart + 20, false);
                const dur = readBigUintSafe(view, tb.bodyStart + 28);
                if (dur === null) return null;
                tkhdDurationTicks = dur;
              } else return null;
            } else if (tb.type === "edts") {
              let ep = tb.bodyStart;
              while (ep < tb.end) {
                const eb = readMp4Box(audio, view, ep, tb.end);
                if (!eb) return null;
                if (eb.type === "elst") {
                  if (eb.bodyStart + 8 > eb.end) return null;
                  const ver = audio[eb.bodyStart]!;
                  const count = view.getUint32(eb.bodyStart + 4, false);
                  const entryLen = ver === 0 ? 12 : ver === 1 ? 20 : 0;
                  if (entryLen === 0 || eb.bodyStart + 8 + count * entryLen > eb.end)
                    return null;
                  for (let i = 0; i < count; i++) {
                    const eo = eb.bodyStart + 8 + i * entryLen;
                    const segDur =
                      ver === 0
                        ? view.getUint32(eo, false)
                        : readBigUintSafe(view, eo);
                    if (segDur === null) return null;
                    elstDurationTicks += segDur;
                  }
                }
                ep = eb.end;
              }
            } else if (tb.type === "mdia") {
              let dp = tb.bodyStart;
              while (dp < tb.end) {
                const db = readMp4Box(audio, view, dp, tb.end);
                if (!db) return null;
                if (db.type === "mdhd") {
                  if (db.bodyStart + 20 > db.end) return null;
                  const ver = audio[db.bodyStart]!;
                  if (ver === 0) {
                    mdhdTimescale = view.getUint32(db.bodyStart + 12, false);
                    const dur = view.getUint32(db.bodyStart + 16, false);
                    mdhdDurationTicks = dur === 0xffff_ffff ? 0 : dur;
                  } else if (ver === 1) {
                    if (db.bodyStart + 32 > db.end) return null;
                    mdhdTimescale = view.getUint32(db.bodyStart + 20, false);
                    const dur = readBigUintSafe(view, db.bodyStart + 24);
                    if (dur === null) return null;
                    mdhdDurationTicks = dur;
                  } else return null;
                } else if (db.type === "hdlr") {
                  if (db.bodyStart + 12 > db.end) return null;
                  handlerType = ascii(audio, db.bodyStart + 8, db.bodyStart + 12);
                } else if (db.type === "minf") {
                  let np = db.bodyStart;
                  while (np < db.end) {
                    const nb = readMp4Box(audio, view, np, db.end);
                    if (!nb) return null;
                    if (nb.type === "stbl") {
                      let bp = nb.bodyStart;
                      while (bp < nb.end) {
                        const sb = readMp4Box(audio, view, bp, nb.end);
                        if (!sb) return null;
                        if (sb.type === "stsd") {
                          if (sb.bodyStart + 8 > sb.end) return null;
                          const count = view.getUint32(sb.bodyStart + 4, false);
                          if (count < 1) return null;
                          stsdCount = count;
                          const entry = readMp4Box(
                            audio,
                            view,
                            sb.bodyStart + 8,
                            sb.end,
                          );
                          if (!entry) return null;
                          codec = entry.type;
                          hasStsd = true;
                          // Parse AudioSampleEntry (only validated if handlerType === "soun").
                          if (entry.bodyStart + 28 <= entry.end) {
                            const entryVer = view.getUint16(
                              entry.bodyStart + 8,
                              false,
                            );
                            let childOffset = entry.bodyStart + 28;
                            sampleRate = view.getUint16(
                              entry.bodyStart + 24,
                              false,
                            );
                            if (entryVer === 1) childOffset = entry.bodyStart + 44;
                            else if (
                              entryVer === 2 &&
                              entry.bodyStart + 64 <= entry.end
                            ) {
                              sampleRate = Math.round(
                                view.getFloat64(entry.bodyStart + 32, false),
                              );
                              childOffset = entry.bodyStart + 64;
                            }
                            if (codec === "mp4a" && childOffset <= entry.end) {
                              const esds = findEsdsInAudioSampleEntry(
                                audio,
                                view,
                                childOffset,
                                entry.end,
                              );
                              if (esds) {
                                aacAot = esds.aot;
                                sampleRate = esds.sampleRate;
                              } else {
                                // Missing or unsupported esds for mp4a.
                                sampleRate = 0;
                              }
                            }
                          }
                        } else if (sb.type === "stts") {
                          if (sb.bodyStart + 8 > sb.end) return null;
                          const count = view.getUint32(sb.bodyStart + 4, false);
                          if (sb.bodyStart + 8 + count * 8 > sb.end) return null;
                          for (let i = 0; i < count; i++) {
                            const so = sb.bodyStart + 8 + i * 8;
                            const sCount = view.getUint32(so, false);
                            const sDelta = view.getUint32(so + 4, false);
                            sttsSampleCount += sCount;
                            sttsDurationTicks += sCount * sDelta;
                          }
                          hasStts = true;
                        } else if (sb.type === "stsz") {
                          if (sb.bodyStart + 12 > sb.end) return null;
                          const sampleSize = view.getUint32(
                            sb.bodyStart + 4,
                            false,
                          );
                          stszSampleCount = view.getUint32(
                            sb.bodyStart + 8,
                            false,
                          );
                          if (
                            sampleSize === 0 &&
                            sb.bodyStart + 12 + stszSampleCount * 4 > sb.end
                          )
                            return null;
                          hasStsz = true;
                        } else if (sb.type === "stz2") {
                          if (sb.bodyStart + 12 > sb.end) return null;
                          const fieldSize = audio[sb.bodyStart + 7]!;
                          stszSampleCount = view.getUint32(
                            sb.bodyStart + 8,
                            false,
                          );
                          if (
                            fieldSize !== 4 &&
                            fieldSize !== 8 &&
                            fieldSize !== 16
                          )
                            return null;
                          const tableBytes = Math.ceil(
                            (stszSampleCount * fieldSize) / 8,
                          );
                          if (sb.bodyStart + 12 + tableBytes > sb.end)
                            return null;
                          hasStsz = true;
                        }
                        bp = sb.end;
                      }
                    }
                    np = nb.end;
                  }
                }
                dp = db.end;
              }
            }
            tp = tb.end;
          }

          if (handlerType === "soun") {
            if (
              audioTrack !== null ||
              trackId === 0 ||
              mdhdTimescale === 0 ||
              !hasStsd ||
              stsdCount !== 1 ||
              !hasStts ||
              !hasStsz
            )
              return null;
            if (
              codec !== "mp4a" &&
              codec !== "Opus" &&
              codec !== "lpcm" &&
              codec !== "sowt" &&
              codec !== "twos" &&
              codec !== "raw "
            )
              return null;
            if (codec === "mp4a" && sampleRate === 0) return null;
            if (codec === "Opus" && mdhdTimescale !== 48_000) return null;
            audioTrack = {
              trackId,
              tkhdDurationTicks,
              elstDurationTicks,
              mdhdTimescale,
              mdhdDurationTicks,
              codec,
              sampleRate: sampleRate || mdhdTimescale,
              aacAot,
              sttsSampleCount,
              sttsDurationTicks,
              stszSampleCount,
              fragSampleCount: 0,
              fragDurationTicks: 0,
              maxFragEndTicks: 0,
            };
          }
        }
        mp = child.end;
      }
      pos = box.end;
      continue;
    }

    if (box.type === "moof") {
      if (!seenMoov || audioTrack === null) return null;
      let fp = box.bodyStart;
      while (fp < box.end) {
        const fb = readMp4Box(audio, view, fp, box.end);
        if (!fb) return null;
        if (fb.type === "traf") {
          let trafTrackId = 0;
          let tfhdDefaultDuration: number | undefined;
          let tfdtTicks: number | null = null;
          const truns: Mp4Box[] = [];

          let tp = fb.bodyStart;
          while (tp < fb.end) {
            const tb = readMp4Box(audio, view, tp, fb.end);
            if (!tb) return null;
            if (tb.type === "tfhd") {
              if (tb.bodyStart + 8 > tb.end) return null;
              const flags =
                (audio[tb.bodyStart + 1]! << 16) |
                (audio[tb.bodyStart + 2]! << 8) |
                audio[tb.bodyStart + 3]!;
              trafTrackId = view.getUint32(tb.bodyStart + 4, false);
              let c = tb.bodyStart + 8;
              if ((flags & 0x000001) !== 0) c += 8;
              if ((flags & 0x000002) !== 0) c += 4;
              if ((flags & 0x000008) !== 0) {
                if (c + 4 > tb.end) return null;
                tfhdDefaultDuration = view.getUint32(c, false);
                c += 4;
              }
              if ((flags & 0x000010) !== 0) c += 4;
              if ((flags & 0x000020) !== 0) c += 4;
              if (c > tb.end) return null;
            } else if (tb.type === "tfdt") {
              if (tb.bodyStart + 8 > tb.end) return null;
              const ver = audio[tb.bodyStart]!;
              if (ver === 0) {
                tfdtTicks = view.getUint32(tb.bodyStart + 4, false);
              } else if (ver === 1) {
                if (tb.bodyStart + 12 > tb.end) return null;
                const v = readBigUintSafe(view, tb.bodyStart + 4);
                if (v === null) return null;
                tfdtTicks = v;
              } else return null;
            } else if (tb.type === "trun") {
              truns.push(tb);
            }
            tp = tb.end;
          }

          if (trafTrackId === audioTrack.trackId) {
            let trafDuration = 0;
            for (const trun of truns) {
              if (trun.bodyStart + 8 > trun.end) return null;
              const flags =
                (audio[trun.bodyStart + 1]! << 16) |
                (audio[trun.bodyStart + 2]! << 8) |
                audio[trun.bodyStart + 3]!;
              const sampleCount = view.getUint32(trun.bodyStart + 4, false);
              let c = trun.bodyStart + 8;
              if ((flags & 0x000001) !== 0) c += 4;
              if ((flags & 0x000004) !== 0) c += 4;
              const hasDur = (flags & 0x000100) !== 0;
              const recBytes =
                (hasDur ? 4 : 0) +
                ((flags & 0x000200) !== 0 ? 4 : 0) +
                ((flags & 0x000400) !== 0 ? 4 : 0) +
                ((flags & 0x000800) !== 0 ? 4 : 0);
              if (c + sampleCount * recBytes > trun.end) return null;

              let runDuration = 0;
              if (hasDur) {
                for (let i = 0; i < sampleCount; i++) {
                  runDuration += view.getUint32(c + i * recBytes, false);
                }
              } else if (sampleCount > 0) {
                const defDur =
                  tfhdDefaultDuration ?? trexDefaultDuration.get(trafTrackId);
                if (!defDur || defDur === 0) return null;
                runDuration = sampleCount * defDur;
              }
              audioTrack.fragSampleCount += sampleCount;
              audioTrack.fragDurationTicks += runDuration;
              trafDuration += runDuration;
            }
            if (tfdtTicks !== null) {
              const endTick = tfdtTicks + trafDuration;
              if (endTick > audioTrack.maxFragEndTicks)
                audioTrack.maxFragEndTicks = endTick;
            }
          }
        }
        fp = fb.end;
      }
      pos = box.end;
      continue;
    }

    pos = box.end;
  }

  if (!seenMoov || mdatBytes === 0 || mvhdTimescale === 0 || audioTrack === null)
    return null;
  if (audioTrack.sttsSampleCount !== audioTrack.stszSampleCount) return null;
  const totalSamples = audioTrack.sttsSampleCount + audioTrack.fragSampleCount;
  if (totalSamples === 0) return null;

  const mvhdMs = (mvhdDurationTicks / mvhdTimescale) * 1_000;
  const mehdMs = (mehdDurationTicks / mvhdTimescale) * 1_000;
  const tkhdMs = (audioTrack.tkhdDurationTicks / mvhdTimescale) * 1_000;
  const elstMs = (audioTrack.elstDurationTicks / mvhdTimescale) * 1_000;
  const mdhdMs =
    (audioTrack.mdhdDurationTicks / audioTrack.mdhdTimescale) * 1_000;
  const sampleMs =
    ((audioTrack.sttsDurationTicks + audioTrack.fragDurationTicks) /
      audioTrack.mdhdTimescale) *
    1_000;
  const fragTimelineMs =
    (audioTrack.maxFragEndTicks / audioTrack.mdhdTimescale) * 1_000;

  let codecFloorMs = 0;
  if (audioTrack.codec === "mp4a") {
    // AAC-LD/ELD uses >= 480 samples/frame; AAC-LC and HE-AAC use >= 960.
    // Subtract 1 frame to allow standard trailing-frame trim without inflation.
    const minSamplesPerFrame =
      audioTrack.aacAot === 23 || audioTrack.aacAot === 39 ? 480 : 960;
    codecFloorMs =
      ((Math.max(0, totalSamples - 1) * minSamplesPerFrame) /
        audioTrack.sampleRate) *
      1_000;
  } else if (audioTrack.codec === "Opus") {
    codecFloorMs = ((totalSamples * 120) / 48_000) * 1_000;
  }

  const durationMs = Math.max(
    mvhdMs,
    mehdMs,
    tkhdMs,
    elstMs,
    mdhdMs,
    sampleMs,
    fragTimelineMs,
    codecFloorMs,
  );
  return durationMs > 0 ? durationMs : null;
}

/**
 * Measures the real audio duration in milliseconds from container bytes.
 * Returns null if the bytes cannot be parsed as a valid recording of the
 * declared type, or Infinity if container fields overflow safe limits.
 */
export function readStudyAudioDurationMs(
  audio: Uint8Array,
  contentType: StudyAudioContentType,
): number | null {
  switch (contentType) {
    case "audio/wav":
      return readWavDurationMs(audio);
    case "audio/ogg":
      return readOggOpusDurationMs(audio);
    case "audio/webm":
      return readWebmDurationMs(audio);
    case "audio/mp4":
      return readMp4DurationMs(audio);
  }
}
