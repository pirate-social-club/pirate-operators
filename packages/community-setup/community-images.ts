import { CommunityError, exact, insist, object, text } from "../community/common.ts";

// Encoded characters. Leave room for the rest of the paired request and
// snapshot. The installed original is also read on every community request.
export const imageLimits = {
  avatar: { edge: 256, encoded: 24_576 },
  cover: { edge: 1200, encoded: 81_920 },
};

export interface CommunityImages {
  publish: true;
  avatar?: string;
  cover?: string;
}

export interface CommunityIdentity {
  name: string;
  images?: CommunityImages;
}

// Only the bounded, redrawn JPEG is stored. Reject URLs, other media, camera
// metadata, oversized dimensions and incomplete frames at the server boundary.
function jpeg(value: unknown, kind: keyof typeof imageLimits) {
  const limit = imageLimits[kind];
  const encoded = text(value, limit.encoded);
  const error = "invalid_community_image";
  insist(/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded) && encoded.length % 4 === 0, error);
  const bytes = atob(encoded);
  insist(btoa(bytes) === encoded && bytes.startsWith("\xff\xd8") && bytes.endsWith("\xff\xd9"), error);
  const word = (i: number) => bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1);
  let frame = false;
  for (let i = 2; i < bytes.length - 2; ) {
    insist(bytes.charCodeAt(i) === 0xff, error);
    const marker = bytes.charCodeAt(i + 1);
    const size = word(i + 2);
    insist(size >= 2 && i + 2 + size < bytes.length - 2, error);
    if (marker === 0xc0) {
      const height = word(i + 5),
        width = word(i + 7);
      insist(!frame && size >= 11 && Math.min(width, height) > 0 && Math.max(width, height) <= limit.edge, error);
      frame = true;
    } else if (marker === 0xda) {
      insist(frame && size >= 8, error);
      return encoded;
    } else {
      // Allow coding tables, restart interval, ICC color profile and JFIF headers.
      insist(
        [0xdb, 0xc4, 0xdd].includes(marker) ||
          (marker === 0xe2 && size >= 16 && bytes.startsWith("ICC_PROFILE\0", i + 4)) ||
          (marker === 0xe0 && size === 16 && bytes.startsWith("JFIF\0", i + 4)),
        error,
      );
    }
    i += 2 + size;
  }
  throw new CommunityError(error);
}

export function communityImagesFrom(value: unknown): CommunityImages {
  const row = object(value);
  const avatar = Object.hasOwn(row, "avatar"),
    cover = Object.hasOwn(row, "cover");
  exact(row, ["publish", ...(avatar ? ["avatar"] : []), ...(cover ? ["cover"] : [])]);
  insist(row.publish === true && (avatar || cover), "community_image_consent_required");
  return {
    publish: true,
    ...(avatar ? { avatar: jpeg(row.avatar, "avatar") } : {}),
    ...(cover ? { cover: jpeg(row.cover, "cover") } : {}),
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
