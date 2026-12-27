// A song's cover picture before it is uploaded: what may be one, how it is
// made ready, and what a saved release remembers about it.
import {
  artworkType,
  MAX_ARTWORK_BYTES,
} from "../../../../packages/community/artwork-image.ts";
import { fileHash } from "./community-contracts.ts";
import type { CommunityHttp } from "./community-http.ts";
import {
  extractEmbeddedAudioArtworkFile,
  extractEmbeddedAudioArtist,
  extractEmbeddedAudioTitle,
} from "./reference/src/features/posts/post-composer/audio-artwork.ts";

/** Larger than any display of it, small enough to load at once in a feed. */
const COVER_EDGE = 1000;
const SOURCE_BYTES = 10 * 1024 * 1024;
const REFUSED = "Choose a JPEG, PNG or WebP image.";
const TOO_LARGE = "Choose an image up to 10 MB.";
const UNREADABLE = "That image didn’t work. Choose another.";

/** Refused for a reason to show beside the cover. */
export class CoverError extends Error {}

/** The picture redrawn as a small JPEG. Redrawing proves it is a picture and
 * leaves behind what a camera writes into one, such as where it was taken. */
async function redraw(source: Blob): Promise<Blob | null> {
  const image = await createImageBitmap(source);
  try {
    const scale = Math.min(1, COVER_EDGE / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return null;
    // JPEG has no transparency; without this it turns black.
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.86),
    );
  } finally {
    image.close();
  }
}

/** A chosen picture, ready to upload. Throws `CoverError`. */
export async function prepareCover(file: File, draw = redraw): Promise<File> {
  // A file that can no longer be read is refused like any other, not in silence.
  const head = await file.slice(0, 16).arrayBuffer().catch(() => null);
  if (!head) throw new CoverError(UNREADABLE);
  const type = artworkType(new Uint8Array(head));
  if (!type) throw new CoverError(REFUSED);
  if (file.size > SOURCE_BYTES) throw new CoverError(TOO_LARGE);
  const drawn = await draw(file.slice(0, file.size, type)).catch(() => null);
  if (!drawn || !drawn.size || drawn.size > MAX_ARTWORK_BYTES)
    throw new CoverError(UNREADABLE);
  const dot = file.name.lastIndexOf(".");
  return new File(
    [drawn],
    `${(dot > 0 ? file.name.slice(0, dot) : file.name) || "cover"}.jpg`,
    { type: "image/jpeg" },
  );
}

/** What the recording says about itself. A recording without a title or a
 * usable picture is an ordinary recording. */
export async function readSongFile(
  file: File,
): Promise<{ title: string; artist: string; cover: File | null }> {
  const [title, artist, artwork] = await Promise.all([
    extractEmbeddedAudioTitle(file),
    extractEmbeddedAudioArtist(file),
    extractEmbeddedAudioArtworkFile(file),
  ]);
  const dot = file.name.lastIndexOf(".");
  return {
    title: title || (dot > 0 ? file.name.slice(0, dot) : file.name).trim(),
    artist: (artist ?? "").slice(0, 200),
    cover: artwork ? await prepareCover(artwork).catch(() => null) : null,
  };
}

export type CoverSource = "embedded" | "upload";

/** The cover a saved release will have: `file` null takes one away again. */
export interface SavedCover {
  file: File | null;
  sha256: string | null;
  /** The community has exactly this. */
  stored: boolean;
  /** The author's own choice outlives a change of recording. */
  source?: CoverSource;
}

export async function savedCover(
  saved: SavedCover | undefined,
  file: File | null | undefined,
  source?: CoverSource,
): Promise<SavedCover | undefined> {
  if (!file)
    return saved?.file ? { file: null, sha256: null, stored: false } : saved;
  const sha256 = await fileHash(file);
  const from = source ? { source } : {};
  if (saved?.sha256 !== sha256) return { file, sha256, stored: false, ...from };
  return !source || saved.source === source ? saved : { ...saved, ...from };
}

export const validCover = (cover: SavedCover | undefined) =>
  !cover ||
  (cover.file === null
    ? cover.sha256 === null
    : cover.file instanceof File && typeof cover.sha256 === "string");

/** Makes the community's copy match. Sending the same one again is harmless. */
export async function storeCover(
  http: CommunityHttp,
  submissionId: string,
  cover: SavedCover,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<{ revision: string; artwork: { sha256: string } | null }> {
  return http(
    `/api/uploads/${submissionId}/artwork`,
    cover.file
      ? {
          method: "PUT",
          headers: { ...headers, "content-type": cover.file.type },
          body: cover.file,
        }
      : { method: "DELETE", headers },
    signal,
  );
}
