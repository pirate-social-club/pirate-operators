import { fallbackUserName } from "./fallback-name.ts";
import { createSignal } from "solid-js";
import type { CommunityFeed, PublicSongView } from "../api-contract.ts";
import type { LibrarySong, SongActivityReward } from "./reference/your-songs-page.tsx";
import type { CommunityPost } from "./reference/community-model.ts";
import type { ShellIntegrations, ShellPostAuthors, ShellPublicVideo } from "./interfaces.ts";
import { publicPlaybackAccess } from "./playback-access.ts";
import { activityUrl } from "./routing.ts";
import { songArtworkSrc } from "./song-artwork.ts";

const publicProfilePath = (value?: string) => {
  const path = value?.trim();
  return path?.startsWith("/") && !path.startsWith("//") && !path.includes("\\")
    ? path
    : undefined;
};

export type AuthorJoin = {
  readonly handle?: string;
  readonly avatarSrc?: string;
  readonly href?: string;
};
const sameJoin = (a: AuthorJoin, b: AuthorJoin) =>
  a.handle === b.handle && a.avatarSrc === b.avatarSrc && a.href === b.href;

/** Shared pure author-join resolution for every projection flavor. An
 * ambiguous authors projection is not an authoritative public identity, and
 * no avatar is asserted without a public label. Without one the author reads
 * as "User" plus six characters from the author id and keeps their profile
 * link. */
export function authorJoinResolver(
  feed: Pick<CommunityFeed, "communityId">,
  authors?: ShellPostAuthors,
): (authorId: string) => AuthorJoin {
  const rows =
    authors && authors.communityId === feed.communityId ? authors.rows : [];
  const profiles = new Map(rows.map((row) => [row.authorId, row]));
  const unambiguous = profiles.size === rows.length;
  return (authorId) => {
    const profile = unambiguous ? profiles.get(authorId) : undefined;
    const label =
      profile?.publicHandle?.trim() || profile?.displayName?.trim();
    return {
      handle: label || fallbackUserName(authorId),
      avatarSrc: label ? publicProfilePath(profile?.avatarRef) : undefined,
      href: publicProfilePath(profile?.profileHref),
    };
  };
}
/** The authors a feed names. The lookup refuses a whole group for one id it
 * cannot read, so those are left out. */
export function feedAuthorIds(
  feed: CommunityFeed | null | undefined,
  videos: readonly { readonly authorId?: string }[] = [],
): string[] {
  const ids = new Set(feed?.posts.map((song) => song.manifest.authorId));
  for (const { authorId } of [...(feed?.livePosts ?? []), ...videos])
    if (authorId && /^0x[0-9a-f]{64}$/.test(authorId)) ids.add(authorId);
  return [...ids];
}
function projectLivePosts(
  feed: CommunityFeed,
  joinOf: (authorId: string) => AuthorJoin,
): CommunityPost[] {
  return (feed.livePosts ?? []).map((live): CommunityPost => {
    // One from before hosts were recorded names nobody.
    const host: AuthorJoin = live.authorId ? joinOf(live.authorId) : { handle: "Community live" };
    return {
      id: live.postId,
      kind: "video",
      title: live.title,
      body: live.title,
      live,
      technicalAuthorId: live.authorId,
      authorHandle: host.handle,
      authorAvatarSrc: host.avatarSrc,
      authorHref: host.href,
      publishedAt: new Date(live.startedAtMs).toISOString(),
      readPlayback: async () => {
        throw new Error("Live posts open their watch page");
      },
    };
  });
}
/** Broadcasts come first, except one whose replay is over. That takes its own
 * place in time among the songs, whose order stays the server's. */
function withLivePosts(
  feed: CommunityFeed,
  songs: CommunityPost[],
  joinOf: (authorId: string) => AuthorJoin,
): CommunityPost[] {
  const live = projectLivePosts(feed, joinOf);
  const over = live.filter((post) => post.live?.replay === "ended");
  const posts = live.filter((post) => post.live?.replay !== "ended");
  for (const song of songs) {
    while (over[0] && song.publishedAt && over[0].publishedAt! >= song.publishedAt)
      posts.push(over.shift()!);
    posts.push(song);
  }
  return [...posts, ...over];
}
/** The manifest's own publish time, or none. */
const songPublishedAt = (song: CommunityFeed["posts"][number]) =>
  song.manifest.publishedAt
    ? new Date(song.manifest.publishedAt * 1000).toISOString()
    : undefined;
/** Puts the videos among the songs, newest first, and keeps each list's own
 * order. A broadcast stays on top until its replay is over; a song without a
 * time is an old one. */
export function withVideosByTime(
  posts: readonly CommunityPost[],
  videos: readonly CommunityPost[],
): CommunityPost[] {
  const time = (post: CommunityPost) =>
    post.live && post.live.replay !== "ended" ? Infinity : post.publishedAt ? Date.parse(post.publishedAt) : -Infinity;
  const merged: CommunityPost[] = [];
  let next = 0;
  for (const post of posts) {
    while (next < videos.length && time(videos[next]!) > time(post)) merged.push(videos[next++]!);
    merged.push(post);
  }
  return [...merged, ...videos.slice(next)];
}
/** Preserve server ordering. No rating, time, engagement or profile is inferred. */
export function projectSongPosts(
  feed: CommunityFeed,
  authors?: ShellPostAuthors,
): CommunityPost[] {
  const joinOf = authorJoinResolver(feed, authors);
  const songPosts = feed.posts.map((song): CommunityPost => {
    const join = joinOf(song.manifest.authorId);
    return {
      id: song.manifest.postId,
      kind: "song",
      title: song.manifest.title,
      mediaTitle: song.manifest.title,
      mediaArtist: song.artist,
      mediaSrc: songArtworkSrc(song),
      body: "",
      technicalAuthorId: song.manifest.authorId,
      authorHandle: join.handle,
      authorAvatarSrc: join.avatarSrc,
      authorHref: join.href,
      publishedAt: songPublishedAt(song),
      readPlayback: async () => publicPlaybackAccess(song.audioUrl, song.manifest.postId),
    };
  });
  return withLivePosts(feed, songPosts, joinOf);
}

/** Instance-scoped stable projector for one mounted shell. Referential
 * memoization is keyed by the immutable feed post object: playback identity
 * and the player reader survive author-only refreshes, while a genuinely
 * changed post or playback source arrives as a new object and is projected
 * fresh, so authority replacement is unchanged. State never escapes the
 * owning instance; separate views cannot interfere, and unowned per-entry
 * signals live only as long as their feed post object. */
export function createPostProjector(): (
  feed: CommunityFeed,
  authors?: ShellPostAuthors,
  videos?: readonly ShellPublicVideo[],
) => CommunityPost[] {
  const projections = new WeakMap<
    object,
    { post: CommunityPost; last: AuthorJoin; setJoin: (join: AuthorJoin) => void }
  >();
  const keep = (
    source: object,
    join: AuthorJoin,
    build: (join: () => AuthorJoin) => CommunityPost,
  ): CommunityPost => {
    const cached = projections.get(source);
    if (cached) {
      if (!sameJoin(cached.last, join)) {
        cached.last = join;
        cached.setJoin(join);
      }
      return cached.post;
    }
    const [joinValue, setJoin] = createSignal<AuthorJoin>(join, {
      equals: sameJoin,
      ownedWrite: true,
    });
    const post = build(joinValue);
    projections.set(source, { post, last: join, setJoin });
    return post;
  };
  return (feed, authors, videos = []) => {
    const joinOf = authorJoinResolver(feed, authors);
    const videoPosts = videos.map((video) =>
      keep(video, video.authorId ? joinOf(video.authorId) : {}, (joinValue) => ({
        id: video.id,
        kind: "video",
        title: video.title,
        body: "",
        technicalAuthorId: video.authorId,
        publishedAt: new Date(video.readyAt).toISOString(),
        get authorHandle() {
          return joinValue().handle;
        },
        get authorAvatarSrc() {
          return joinValue().avatarSrc;
        },
        get authorHref() {
          return joinValue().href;
        },
        get video() {
          return video.picture();
        },
        get menuActions() {
          return video.menuActions();
        },
        readPlayback: async () => {
          throw new Error("Videos play in place");
        },
      })));
    const songPosts = feed.posts.map((song) =>
      keep(song, joinOf(song.manifest.authorId), (joinValue) => ({
        id: song.manifest.postId,
        kind: "song",
        title: song.manifest.title,
        mediaTitle: song.manifest.title,
        mediaArtist: song.artist,
        mediaSrc: songArtworkSrc(song),
        body: "",
        technicalAuthorId: song.manifest.authorId,
        publishedAt: songPublishedAt(song),
        get authorHandle() {
          return joinValue().handle;
        },
        get authorAvatarSrc() {
          return joinValue().avatarSrc;
        },
        get authorHref() {
          return joinValue().href;
        },
        readPlayback: async () => publicPlaybackAccess(song.audioUrl, song.manifest.postId),
      })));
    return withVideosByTime(withLivePosts(feed, songPosts, joinOf), videoPosts);
  };
}

export function songOffersStudy(
  song?: Pick<PublicSongView, "practice">,
): boolean {
  return song?.practice?.study !== false;
}

export function songLibrary(input: {
  feed: CommunityFeed;
  communityId: string;
  communityName?: string;
  account?: string;
  progress?: ShellIntegrations["songProgress"];
  currentUrl: URL;
  study: boolean | ((postId: string) => boolean);
  karaoke?: (postId: string) => boolean;
  danceHref?: (postId: string) => string | undefined;
  /** What Karaoke on this song can win now. */
  karaokeRewards?: (postId: string) => readonly SongActivityReward[] | undefined;
}): {
  state: "ready" | "not-yet-available";
  active: LibrarySong[];
  remaining: LibrarySong[];
} {
  const progress = input.progress;
  const rows = new Map(
    progress?.rows.map((row) => [row.postId, row.currentStreak]),
  );
  const valid =
    progress !== undefined &&
    input.account !== undefined &&
    progress.communityId === input.communityId &&
    progress.account.toLowerCase() === input.account.toLowerCase() &&
    rows.size === progress.rows.length &&
    progress.rows.every(
      (row) =>
        Number.isSafeInteger(row.currentStreak) && row.currentStreak >= 0,
    ) &&
    input.feed.posts.every((song) => rows.has(song.manifest.postId));
  const songs: LibrarySong[] = input.feed.posts.map((song) => {
    const studyEnabled =
      (typeof input.study === "function"
        ? input.study(song.manifest.postId)
        : input.study) && songOffersStudy(song);
    const karaokeEnabled = input.karaoke?.(song.manifest.postId) !== false;
    const rewards = karaokeEnabled ? input.karaokeRewards?.(song.manifest.postId) : undefined;
    return {
    id: song.manifest.postId,
    title: song.manifest.title,
    artist: song.artist,
    community: input.communityName,
    artwork: songArtworkSrc(song),
    songPath: `/#song-${song.manifest.postId}`,
    studyPath: studyEnabled
      ? activityUrl(input.currentUrl, "study", song.manifest.postId).href
      : undefined,
    karaokePath: karaokeEnabled
      ? activityUrl(input.currentUrl, "sing", song.manifest.postId).href
      : undefined,
    dancePath: input.danceHref?.(song.manifest.postId),
    ...(rewards ? { activityRewards: { karaoke: rewards } } : {}),
    currentStreak: valid ? rows.get(song.manifest.postId) : undefined,
    activities: [
      ...(studyEnabled ? (["study"] as const) : []),
      ...(karaokeEnabled ? (["karaoke"] as const) : []),
      ...(input.danceHref?.(song.manifest.postId) ? (["dance"] as const) : []),
    ],
    };
  });
  return {
    state: valid ? "ready" : "not-yet-available",
    active: valid
      ? songs
          .filter((song) => song.currentStreak! > 0)
          .sort((a, b) => b.currentStreak! - a.currentStreak!)
      : [],
    remaining: valid ? songs.filter((song) => song.currentStreak === 0) : songs,
  };
}
