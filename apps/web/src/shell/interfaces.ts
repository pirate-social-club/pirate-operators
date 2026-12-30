import type { Leaderboard } from "./leaderboard/projection.ts";
import type { Command } from "./song-discussion-client.ts";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";
import type { JSX } from "@solidjs/web";
import type { CommunityFeed, CommunitySessionView } from "../api-contract.ts";
import type { ProfileActivityDependencies } from "./reference/profile-activity.tsx";

/** Mount contract v1. Renderers own their requests, errors and permission checks. */
export interface ShellFeatureContext {
  version: 1;
  communityId: string;
  session: CommunitySessionView | null;
  songs: Readonly<CommunityFeed["posts"]>;
}
export interface ShellDanceNavigation {
  /** False for a song that does not offer Dance. */
  available(postId: string): boolean;
  postHref(postId: string): string;
  open(href: string): void;
}
export interface ShellDanceSongSwitch {
  state(postId: string): "on" | "off" | "unsupported";
  pending(postId: string): boolean;
  busy(): boolean;
  status(
    postId: string,
  ): { readonly kind: "ready" | "error"; readonly message: string } | null;
  set(postId: string, enabled: boolean): void;
}
/** Rejects with a message to show. Resolves once the change is saved. */
export interface ShellSongOperator {
  /** Without an artist, the one it has stays; an empty one takes it away. */
  retitle(postId: string, title: string, artist?: string): Promise<void>;
  withdraw(postId: string): Promise<void>;
  /** How many posted member videos leave the site with this song. */
  videos?(postId: string, signal: AbortSignal): Promise<number>;
}

export interface SongLeaderboardScope {
  readonly chainId: number;
  readonly posts: string;
  readonly communityId: string;
  readonly postId: string;
  readonly transactionHash: string;
  readonly viewerId: string;
}

/** A reactive grant from the trusted song reader. Withdraw or replace it on
 * access, coverage, consent, attribution or generation changes. No host data. */
export type SongLeaderboardSource = (scope: SongLeaderboardScope) => {
  readonly scope: SongLeaderboardScope;
  readonly verified: true;
  readonly expiresAt: number; // Unix milliseconds
  read(signal: AbortSignal): Promise<Leaderboard>;
} | undefined;

export interface ShellSongLeaderboard {
  /** Reactive snapshot. Return undefined when off. Invalidate on session changes,
   * refresh and expiry. Only complete, verified public standings qualify. */
  read(scope: SongLeaderboardScope): {
    scope: SongLeaderboardScope;
    verified: boolean;
    fresh: boolean;
    board: Leaderboard;
  } | undefined;
  open(page: { scope: SongLeaderboardScope; title: string; onBack: () => void }): void;
}

export interface ShellCommunityMembership {
  /** Only an accepted observational Join readback may set this. */
  readonly joined: boolean;
  readonly checking: boolean;
  readonly unknown: boolean;
  readonly blocked: boolean;
  readonly label: string;
  readonly notice?: string;
  join(): void;
}
/** Resolved public author projection. Delivered through a stable accessor so
 * author resolution never replaces the mounted shell. */
export type ShellPostAuthors = {
  readonly communityId: string;
  readonly rows: readonly {
    readonly authorId: string;
    readonly publicHandle?: string;
    readonly displayName?: string;
    readonly avatarRef?: string;
    readonly profileHref?: string;
  }[];
};

export interface ShellPublicVideo {
  readonly id: string;
  readonly title: string;
  readonly authorId?: string;
  readonly readyAt: number;
  readonly picture: () => JSX.Element;
  readonly menuActions: () => readonly ContentAction[];
}

export interface ShellIntegrations {
  version: 1;
  communityMembership?: ShellCommunityMembership;
  /** Verify only the submitted command. A fresh private read must still confirm access. */
  verifySongEngagement?: (scope: Readonly<{
    communityId: string; postId: string; authorId: string; csrf: string; signal: AbortSignal; command: Readonly<Command>;
    current: () => boolean;
    /** Aborts when the member leaves the song, signs out, is blocked, or changes account. */
    pageSignal?: AbortSignal;
    /** Re-runs the member's original action under one bounded attempt from the first moment. */
    retry?: (signal?: AbortSignal) => Promise<void>;
    /** Refreshes the song when a lingering expired or refused sheet is dismissed. */
    onDismiss?: () => void;
  }>) => Promise<boolean>;
  /** Normal song action, not a declaration of recording readiness. */
  danceNavigation?: ShellDanceNavigation;
  /** Account bound to the current member's recordings. */
  mediaAccount?: () => string | undefined;
  /** Recheck access to a failed recording, including a previously blocked profile. */
  refreshMediaAccount?: () => Promise<void>;
  /** Controller-only switch for POST /api/dance/songs/:postId/switch. */
  danceSongSwitch?: ShellDanceSongSwitch;
  /** Controller-only POST /api/operator/songs/:postId/title and /withdraw. */
  songOperator?: ShellSongOperator;
  songLeaderboard?: ShellSongLeaderboard;
  /** Opens the video composer with this song. Absent where nobody may post a video. */
  useSong?: (postId: string) => void;
  /** Reads the public videos and asks before one is removed. It shows none. */
  publicFeed?: (context: ShellFeatureContext) => JSX.Element;
  /** What it read, for the feed. Undefined until it is known. */
  publicVideos?: () => readonly ShellPublicVideo[] | undefined;
  /** Reads older ones, while there are any. Says whether there are still more. */
  morePublicVideos?: () => (() => Promise<boolean>) | undefined;
  publicPosting?: "unresolved" | "unavailable" | "allowed";
  publicComposer?: (context: ShellFeatureContext) => JSX.Element;
  privateDance?: (context: ShellFeatureContext) => JSX.Element;
  accountSettings?: (context: ShellFeatureContext) => JSX.Element;
  /** Public identities projected by a real community producer. Opaque author
   * commitments remain lookup keys and never become names or handles. */
  postAuthors?: () => ShellPostAuthors | undefined;
  /** Optional authoritative projections. The shell never derives profile or
   * streak facts from a wallet balance, an offer or a recently opened song. */
  profile?: {
    readonly communityId: string;
    readonly account: string;
    readonly name: string;
    readonly handle?: string;
    readonly avatarRef?: string;
    readonly coverRef?: string;
    readonly bio?: string;
    readonly activity?: (context: ShellFeatureContext) => JSX.Element;
    readonly activitySource?: ProfileActivityDependencies;
  };
  songProgress?: {
    readonly communityId: string;
    readonly account: string;
    readonly rows: readonly { postId: string; currentStreak: number }[];
  };
  /** One server-authoritative draw projection supplied by the payment lane.
   * This is rendered once at page level, never once per song. */
  drawSummary?: (context: ShellFeatureContext) => JSX.Element;
}
