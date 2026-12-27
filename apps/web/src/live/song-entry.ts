import type { SongLeaderboardSource } from "../shell/interfaces.ts";
import type { SongVerificationFixture } from "../shell/song-verification.tsx";

// A simulation can supply either input for its own root before importing the
// automatic entry. Never take these from the page, URL or community response.
export const songSimulations = new WeakMap<HTMLElement, {
  songVerification?: SongVerificationFixture & { simulateOpenApp(url: string): void };
  songLeaderboardSource?: SongLeaderboardSource;
}>();
