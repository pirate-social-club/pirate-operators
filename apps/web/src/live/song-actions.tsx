import type { JSX } from "@solidjs/web";
import type { ShellIntegrations, SongLeaderboardSource } from "../shell/interfaces.ts";
import { createSongVerification, type SongVerificationFixture } from "../shell/song-verification.tsx";
import { createSongLeaderboard } from "./song-leaderboard.tsx";

export type CreateSongBoard = (
  selection: Parameters<typeof createSongLeaderboard>[1],
  shell: Parameters<typeof createSongLeaderboard>[2] & { recheckSession(): void },
) => ReturnType<typeof createSongLeaderboard>;

export function SongActions(props: {
  Page: (props: { integrations?: ShellIntegrations; createBoard?: CreateSongBoard }) => JSX.Element;
  integrations?: ShellIntegrations;
  songVerification?: SongVerificationFixture;
  songLeaderboardSource?: SongLeaderboardSource;
}) {
  const Page = props.Page;
  const verification = props.songVerification && createSongVerification(props.songVerification);
  const createBoard: CreateSongBoard | undefined = props.songLeaderboardSource
    ? (selection, shell) => createSongLeaderboard(scope => props.songLeaderboardSource?.(scope), selection, shell)
    : undefined;
  return <>
    <Page createBoard={createBoard} integrations={verification
      ? { ...props.integrations, version: 1, verifySongEngagement: verification.verify }
      : props.integrations} />
    {verification && <verification.Sheet />}
  </>;
}
