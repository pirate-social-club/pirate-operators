import { publicService } from "../live/member-service.ts";
import { songArtworkSrc } from "./song-artwork.ts";

// Only the packed member page can fetch and decode these paths safely.
export const memberSongArtworkSrc: typeof songArtworkSrc =
  publicService && !globalThis.window?.pirateAddressGuard ? () => undefined : songArtworkSrc;

/** Browser UI port. Public community audio has no fabricated bearer lifetime. */
export interface SongPlaybackGrant {
  readonly playback_url: string;
  readonly anonymous?: true;
  readonly expires_at?: number;
  readonly renew_after?: number;
}

export function publicPlaybackAccess(audioUrl: string, postId?: string): SongPlaybackGrant {
  if (publicService) {
    if (!postId || !/^0x[0-9a-f]{64}$/.test(postId) ||
        audioUrl !== `/api/public/posts/${postId}/audio`)
      throw new Error("Invalid public song audio path");
    return { playback_url: publicService + audioUrl, anonymous: true };
  }
  const url = new URL(audioUrl, location.origin);
  if (url.origin !== location.origin || url.username || url.password)
    throw new Error(
      "Playback must use this community's published audio endpoint.",
    );
  return { playback_url: url.href };
}
