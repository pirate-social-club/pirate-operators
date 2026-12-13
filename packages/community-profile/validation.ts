import { exact, insist, integer, object, text } from "../community/common.ts";
import { Buffer } from "node:buffer";
import type { ProfileMutation } from "./contracts.ts";

export const mutationId = (value: unknown): string => {
  insist(
    typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        value,
      ),
    "invalid_profile_mutation",
  );
  return value;
};
const field = (value: unknown, max: number) => {
  if (value === null) return null;
  const result = text(value, max * 2);
  insist(result.length > 0 && result.trim() === result, "invalid_profile_text");
  insist(
    [...result].length <= max &&
      !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(result),
    "invalid_profile_text",
  );
  return result;
};
export function publicMediaPath(value: unknown, origin: string): string | null {
  if (value === null) return null;
  const path = text(value, 512);
  insist(
    path.startsWith("/api/public/") && !path.includes("\\"),
    "invalid_profile_media",
  );
  const url = new URL(path, origin);
  insist(
    path.startsWith("/api/public/") &&
      !path.includes("\\") &&
      url.origin === origin &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === path,
    "invalid_profile_media",
  );
  return path;
}
export const mediaPath =
  /^\/api\/public\/authors\/(0x[0-9a-f]{64})\/media\/(avatar|cover)\/([0-9a-f]{64})\.png$/;
export const slots = ["avatar", "cover"] as const;
export type Slot = (typeof slots)[number];
export const limits = { avatar: [512, 512], cover: [1440, 720] } as const;

// At most 5,195,776 decoded bytes, 6,927,704 in base64. Leave room for
// escaped metadata and the envelope. jsonBody enforces this while streaming.
export const profileBodyLimit = 7 * 1024 * 1024;

function image(value: unknown, slot: Slot) {
  const upload = object(value);
  exact(upload, ["publicConsent", "width", "height", "rgbaBase64"]);
  insist(upload.publicConsent === true, "profile_public_consent_required");
  const [maxWidth, maxHeight] = limits[slot];
  const width = integer(upload.width, 1, maxWidth);
  const height = integer(upload.height, 1, maxHeight);
  const size = width * height * 4;
  const encoded = upload.rgbaBase64;
  insist(
    typeof encoded === "string" && encoded.length === 4 * Math.ceil(size / 3),
    "invalid_profile_pixels",
  );
  // Buffer decoding alone accepts whitespace, URL-safe alphabets and nonzero pad bits.
  const pixels = Buffer.from(encoded, "base64");
  insist(
    pixels.length === size && pixels.toString("base64") === encoded,
    "invalid_profile_pixels",
  );
  return { width, height, pixels };
}
export type ProfileImage = ReturnType<typeof image>;

export function profileMutation(value: unknown, origin: string) {
  const body = object(value);
  const hasUploads = Object.hasOwn(body, "uploads");
  exact(body, [
    "mutationId",
    "expectedRevision",
    "displayName",
    "bio",
    "avatarRef",
    "coverRef",
    ...(hasUploads ? ["uploads"] : []),
  ]);
  const fields: Omit<ProfileMutation, "uploads"> = {
    mutationId: mutationId(body.mutationId),
    expectedRevision: integer(
      body.expectedRevision,
      0,
      Number.MAX_SAFE_INTEGER - 1,
    ),
    displayName: field(body.displayName, 80),
    bio: field(body.bio, 2000),
    avatarRef: publicMediaPath(body.avatarRef, origin),
    coverRef: publicMediaPath(body.coverRef, origin),
  };
  const images: Partial<Record<Slot, ProfileImage>> = {};
  for (const ref of [fields.avatarRef, fields.coverRef])
    insist(ref === null || mediaPath.test(ref), "invalid_profile_media");
  if (hasUploads) {
    const uploads = object(body.uploads);
    const present = slots.filter((slot) => Object.hasOwn(uploads, slot));
    exact(uploads, present);
    insist(present.length, "invalid_profile_uploads");
    for (const slot of present) {
      insist(fields[`${slot}Ref`] === null, "invalid_profile_media");
      images[slot] = image(uploads[slot], slot);
    }
  }
  return { fields, images };
}
