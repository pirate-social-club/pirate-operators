// Embedded audio metadata (ID3v2) extraction: the cover picture and the title.
// Framework-free byte parsing. Tags come from any tagger ever written, so a
// field that does not hold what it claims is skipped, never guessed at.

import {
  artworkType,
  type ArtworkType,
} from "../../../../../../../../../packages/community/artwork-image.ts";

export type EmbeddedArtwork = {
  data: Uint8Array;
  mimeType: ArtworkType;
};

/** A cover and a few text fields; a tag above this is not one. */
const MAX_TAG_BYTES = 16 * 1024 * 1024;
const TAG_HEADER = 10;
const FRONT_COVER = 3;

function readSynchsafeInt(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! << 21) |
    (bytes[offset + 1]! << 14) |
    (bytes[offset + 2]! << 7) |
    bytes[offset + 3]!
  );
}

function readUint24(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! << 16) | (bytes[offset + 1]! << 8) | bytes[offset + 2]!
  );
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function findTextTerminator(
  bytes: Uint8Array,
  start: number,
  encoding: number,
): number {
  if (encoding === 1 || encoding === 2) {
    for (let index = start; index + 1 < bytes.length; index += 2) {
      if (bytes[index] === 0 && bytes[index + 1] === 0) return index;
    }
    return -1;
  }
  return bytes.indexOf(0, start);
}

/** Undoes ID3 "unsynchronisation": a zero was stuffed after every 0xff. */
function resynchronise(bytes: Uint8Array): Uint8Array {
  const result = new Uint8Array(bytes.length);
  let length = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    result[length++] = bytes[index]!;
    if (bytes[index] === 0xff && bytes[index + 1] === 0) index += 1;
  }
  return result.subarray(0, length);
}

/** The bytes the tag at the start of `header` takes up, or 0 without one. */
function tagLength(header: Uint8Array): number {
  const major = header[3]!;
  if (
    header.length < TAG_HEADER ||
    header[0] !== 0x49 ||
    header[1] !== 0x44 ||
    header[2] !== 0x33 ||
    major < 2 ||
    major > 4
  )
    return 0;
  const length = TAG_HEADER + readSynchsafeInt(header, 6);
  return length > MAX_TAG_BYTES ? 0 : length;
}

const isFrameId = (bytes: Uint8Array, offset: number, length: 3 | 4) => {
  for (let index = offset; index < offset + length; index += 1) {
    const code = bytes[index];
    if (
      code === undefined ||
      !((code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39))
    )
      return false;
  }
  return true;
};

/** ID3v2.4 sizes hold seven bits a byte. Several taggers wrote eight. */
function readFrameSizeV4(bytes: Uint8Array, offset: number): number {
  const plain = readUint32(bytes, offset);
  if ((plain & 0x80808080) !== 0) return plain;
  const synchsafe = readSynchsafeInt(bytes, offset);
  if (synchsafe === plain) return plain;
  const lands = (size: number) => {
    const next = offset + 6 + size;
    return next === bytes.length || bytes[next] === 0 || isFrameId(bytes, next, 4);
  };
  return !lands(synchsafe) && lands(plain) ? plain : synchsafe;
}

type Id3Frame = { id: string; frame: Uint8Array };

function* iterateId3Frames(bytes: Uint8Array): Generator<Id3Frame> {
  const length = tagLength(bytes);
  if (!length) return;
  const major = bytes[3]!;
  const flags = bytes[5]!;
  let body = bytes.subarray(TAG_HEADER, Math.min(bytes.length, length));
  // Through v2.3 the whole tag is unsynchronised; v2.4 marks each frame.
  if (flags & 0x80 && major < 4) body = resynchronise(body);
  let offset = 0;
  if (flags & 0x40) {
    if (major === 2 || body.length < 4) return;
    offset =
      major === 4 ? readSynchsafeInt(body, 0) : 4 + readUint32(body, 0);
  }

  const idLength = major === 2 ? 3 : 4;
  const headerLength = major === 2 ? 6 : 10;
  while (offset + headerLength <= body.length) {
    if (!isFrameId(body, offset, idLength)) return;
    const id = String.fromCharCode(...body.subarray(offset, offset + idLength));
    const size =
      major === 2
        ? readUint24(body, offset + 3)
        : major === 3
          ? readUint32(body, offset + 4)
          : readFrameSizeV4(body, offset + 4);
    const start = offset + headerLength;
    const end = start + size;
    if (size <= 0 || end > body.length) return;
    let frame = body.subarray(start, end);
    const format = major === 2 ? 0 : body[offset + 9]!;
    offset = end;
    if (major === 3) {
      if (format & 0xc0) continue; // Compressed or encrypted.
      if (format & 0x20) frame = frame.subarray(1);
    } else if (major === 4) {
      if (format & 0x0c) continue; // Compressed or encrypted.
      if (format & 0x40) frame = frame.subarray(1);
      if (format & 0x01) frame = frame.subarray(4);
      if (format & 0x02) frame = resynchronise(frame);
    }
    yield { id, frame };
  }
}

/** An attached picture and which picture of the song it is. */
function parsePicture({ id, frame }: Id3Frame) {
  const encoding = frame[0]!;
  // v2.2 names the format in three letters; later versions write a MIME type.
  const formatEnd = id === "PIC" ? 4 : frame.indexOf(0, 1) + 1;
  if (formatEnd < 2 || formatEnd + 1 >= frame.length) return null;
  const descriptionEnd = findTextTerminator(frame, formatEnd + 1, encoding);
  if (descriptionEnd === -1) return null;
  const data = frame.slice(
    descriptionEnd + (encoding === 1 || encoding === 2 ? 2 : 1),
  );
  // A link to a picture, or anything else, is not a picture.
  const mimeType = artworkType(data);
  return mimeType ? { data, mimeType, kind: frame[formatEnd]! } : null;
}

export function extractEmbeddedAudioArtworkBytes(
  bytes: Uint8Array,
): EmbeddedArtwork | null {
  let first: EmbeddedArtwork | null = null;
  for (const item of iterateId3Frames(bytes)) {
    if (item.id !== "APIC" && item.id !== "PIC") continue;
    const picture = parsePicture(item);
    if (!picture) continue;
    const { kind, ...artwork } = picture;
    if (kind === FRONT_COVER) return artwork;
    first ??= artwork;
  }
  return first;
}

function decodeLatin1(bytes: Uint8Array): string {
  let value = "";
  for (let index = 0; index < bytes.length; index += 1) {
    const code = bytes[index]!;
    if (code === 0) break;
    value += String.fromCharCode(code);
  }
  return value;
}

function decodeUtf16(bytes: Uint8Array, littleEndian: boolean): string {
  let value = "";
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    const unit = littleEndian
      ? bytes[index]! | (bytes[index + 1]! << 8)
      : (bytes[index]! << 8) | bytes[index + 1]!;
    if (unit === 0) break;
    value += String.fromCharCode(unit);
  }
  return value;
}

function decodeTextFrame(frame: Uint8Array): string | null {
  if (frame.length < 1) return null;
  const encoding = frame[0]!;
  const body = frame.subarray(1);
  if (encoding === 1) {
    const hasBigEndianBom = body[0] === 0xfe && body[1] === 0xff;
    const hasLittleEndianBom = body[0] === 0xff && body[1] === 0xfe;
    return decodeUtf16(
      hasBigEndianBom || hasLittleEndianBom ? body.subarray(2) : body,
      !hasBigEndianBom,
    );
  }
  if (encoding === 2) return decodeUtf16(body, false);
  if (encoding === 3) {
    const decoded = new TextDecoder("utf-8").decode(body);
    const terminator = decoded.indexOf("\u0000");
    return terminator === -1 ? decoded : decoded.slice(0, terminator);
  }
  return decodeLatin1(body);
}

function textFrame(bytes: Uint8Array, ...ids: string[]): string | null {
  for (const { frame, id } of iterateId3Frames(bytes)) {
    if (ids.includes(id)) return decodeTextFrame(frame)?.trim() || null;
  }

  return null;
}

export const extractEmbeddedAudioTitleBytes = (bytes: Uint8Array) =>
  textFrame(bytes, "TT2", "TIT2");

/** Only the file's tag. The recording after it is not read. */
async function readTag(file: Blob): Promise<Uint8Array> {
  const header = new Uint8Array(await file.slice(0, TAG_HEADER).arrayBuffer());
  return new Uint8Array(
    await file.slice(0, tagLength(header)).arrayBuffer(),
  );
}

const EXTENSIONS: Record<ArtworkType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export async function extractEmbeddedAudioArtworkFile(
  file: File,
): Promise<File | null> {
  const artwork = extractEmbeddedAudioArtworkBytes(await readTag(file));
  if (!artwork) return null;
  const dot = file.name.lastIndexOf(".");
  const base = (dot > 0 ? file.name.slice(0, dot) : file.name).trim();
  return new File(
    [new Uint8Array(artwork.data)],
    `${base || "audio"}-cover.${EXTENSIONS[artwork.mimeType]}`,
    { type: artwork.mimeType },
  );
}

export async function extractEmbeddedAudioTitle(
  file: File,
): Promise<string | null> {
  return extractEmbeddedAudioTitleBytes(await readTag(file));
}

export async function extractEmbeddedAudioArtist(
  file: File,
): Promise<string | null> {
  return textFrame(await readTag(file), "TP1", "TPE1");
}
