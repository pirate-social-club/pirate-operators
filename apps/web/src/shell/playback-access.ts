import { publicService } from "../live/member-service.ts";
import { songArtworkSrc } from "./song-artwork.ts";

// Relative covers would hit the file host. An image cannot refuse redirects,
// so keep the music icon until the separate service supports artwork reads.
export const memberSongArtworkSrc: typeof songArtworkSrc =
  publicService ? () => undefined : songArtworkSrc;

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
