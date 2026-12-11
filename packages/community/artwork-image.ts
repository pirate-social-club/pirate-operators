// What a song's cover picture may be. Shared by the service, which refuses
// anything else, and the composer, which prepares one. No imports: the
// browser bundle takes this file as it is.

/** Far above a 1000-pixel cover; keeps one request small. */
export const MAX_ARTWORK_BYTES = 2 * 1024 * 1024;

export type ArtworkType = "image/jpeg" | "image/png" | "image/webp";

const starts = (bytes: Uint8Array, at: number, signature: readonly number[]) =>
  signature.every((byte, index) => bytes[at + index] === byte);

/** The picture's real type, from its own bytes. A name or a declared type is
 * never trusted: an SVG or HTML page called `cover.png` is not a picture. */
export function artworkType(bytes: Uint8Array): ArtworkType | undefined {
  if (starts(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (
    starts(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    starts(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  )
    return "image/webp";
  return undefined;
}
