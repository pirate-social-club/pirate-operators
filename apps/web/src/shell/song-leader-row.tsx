import type { PublicSongView } from "../api-contract.ts";
import { CommunityAvatar, IconCaretRight, IconCrown, IconFire } from "../design-system.ts";
import type { CommunityPagesProps } from "./community-pages.tsx";
import type { SongLeaderboardScope } from "./interfaces.ts";
import { safeAccountHandle } from "./reference/account-handle.ts";

export interface SongLeader {
  handle: string;
  current: number;
  onOpen: () => void;
}

function sameScope(a: SongLeaderboardScope, b: SongLeaderboardScope) {
  return a.chainId === b.chainId && a.posts === b.posts && a.communityId === b.communityId &&
    a.postId === b.postId && a.transactionHash === b.transactionHash && a.viewerId === b.viewerId;
}

export function songLeader(props: CommunityPagesProps, post: () => PublicSongView | undefined): SongLeader | undefined {
  const read = () => {
    const navigation = props.integrations?.songLeaderboard;
    if (!navigation) return;
    const song = post(), viewer = props.session;
    if (!song?.practice?.postsContract || !song.transactionHash || !viewer?.authorId ||
        !props.communityId || !song.manifest.postId || !song.practice.chainId ||
        props.settling || props.sessionPending || props.linkedSong || props.error ||
        props.feed?.communityId !== props.communityId ||
        (viewer.communityId && viewer.communityId !== props.communityId)) return;
    const scope = {
      chainId: song.practice.chainId, posts: song.practice.postsContract,
      communityId: props.communityId, postId: song.manifest.postId,
      transactionHash: song.transactionHash, viewerId: viewer.authorId,
    };
    const result = navigation.read(scope);
    if (result?.verified !== true || result.fresh !== true || !result.scope ||
        !sameScope(scope, result.scope) || result.board.kind !== "ready") return;
    // The public board already ranks ties. Never promote a runner-up or the viewer.
    const first = result.board.rows.find(row => row.rank === 1);
    if (!first || typeof first.handle !== "string" || !Number.isSafeInteger(first.current) || first.current < 0) return;
    const handle = safeAccountHandle(first.handle);
    if (!handle) return;
    return { navigation, scope, title: song.manifest.title, handle, current: first.current };
  };
  const leader = read();
  if (!leader) return;
  return {
    handle: leader.handle,
    current: leader.current,
    onOpen() {
      const latest = read();
      if (!latest || !sameScope(leader.scope, latest.scope)) return;
      const { scope, title } = latest;
      const navigate = props.onNavigate;
      latest.navigation.open({ scope, title, onBack: () => navigate(`/#song-${scope.postId}`) });
    },
  };
}

export function SongLeaderRow(props: SongLeader) {
  return (
    <button type="button" onClick={() => props.onOpen()}
      aria-label={`Leaderboard, number 1 is ${props.handle}, ${props.current} day streak`}
      class="flex h-[60px] w-full min-w-0 shrink-0 items-center gap-3 border-b border-border-soft text-start text-base hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring">
      <IconCrown filled class="size-6 shrink-0 text-warning" />
      <CommunityAvatar size="sm" class="size-8" communityId={props.handle} displayName={props.handle} />
      <bdi class="min-w-0 flex-1 truncate font-medium" title={props.handle}>{props.handle}</bdi>
      <span class="inline-flex shrink-0 items-center gap-1.5 font-bold text-warning tabular-nums">
        {props.current}
        <IconFire filled class="size-5 shrink-0" />
      </span>
      <IconCaretRight class="size-4 shrink-0 text-muted-foreground rtl:rotate-180" />
    </button>
  );
}
