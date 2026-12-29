import { Show, type Accessor } from "solid-js";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { publicTelegram } from "../../../../packages/community/public-telegram.ts";
import { Avatar, Button, IconButton } from "../design-system.ts";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { LoadAtEnd } from "./load-at-end.tsx";
import { createOpenDraws } from "./open-draws.ts";
import type { CommunityPost } from "./reference/community-model.ts";
import {
  reportContent,
  shareCommunityLink,
} from "./reference/community-more-menu.tsx";
import { CommunityPageShell } from "./reference/community-page-shell.tsx";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";
import {
  IconPerson,
  handleInitial,
  safeAccountHandle,
} from "./reference/profile-avatar.tsx";
import {
  RewardGift,
  rewardGiftClass,
  rewardGiftLabel,
} from "./reward-gift.tsx";
import { songPageText } from "./song-page-locale.ts";
import { YourLivestream } from "./your-livestream.tsx";
import { shareLink } from "../live/member-service.ts";

export function CommunityFeedPage(
  props: CommunityPagesProps & { readonly posts: Accessor<CommunityPost[]> },
) {
  const referenceLinks = () => {
    const { telegramBot } = publicTelegram(props.telegramBot);
    const { reportUrl } = publicReport(props.reportUrl);
    return [
      ...(telegramBot
        ? [
            {
              label: "Practice on Telegram",
              href: `https://t.me/${telegramBot.slice(1)}`,
              position: 0,
            },
          ]
        : []),
      ...(reportUrl ? [{ label: "Report", href: reportUrl, position: 1 }] : []),
    ];
  };
  const community = () => ({
    referenceLinks: referenceLinks(),
    id: props.communityId,
    name: props.name,
    avatarSrc: props.avatarSrc,
    bannerSrc: props.bannerSrc,
    description: props.description?.trim() || undefined,
    posts: props.posts(),
    owned: !props.settling && props.session?.operator === true,
  });
  const report = (postId: string): ContentAction[] => {
    const { reportUrl } = publicReport(props.reportUrl);
    return reportUrl
      ? [
          {
            label: songPageText("report"),
            run: () =>
              void reportContent(reportUrl, `${location.origin}/#song-${postId}`),
          },
        ]
      : [];
  };
  const songCardMenu = (song: { id: string; title: string }): ContentAction[] => [
    {
      label: songPageText("share"),
      run: () =>
        void shareCommunityLink(shareLink(`/#song-${song.id}`), song.title),
    },
    ...report(song.id),
  ];
  const membership = () => props.integrations?.communityMembership;
  const canPost = () =>
    !props.settling &&
    props.session !== null &&
    (props.publisher ||
      props.liveHost === true ||
      (props.integrations?.publicPosting === "allowed" &&
        props.integrations.publicComposer !== undefined));
  const mayPost = () => canPost() && (!membership() || membership()!.joined);
  const feedLead = () => (
    <>
      <Show when={props.hostLive}>
        {(resume) => (
          <div class="py-4">
            <YourLivestream secondary onResume={() => resume()()} />
          </div>
        )}
      </Show>
      {props.pendingSongs?.()}
      {props.integrations?.drawSummary?.(props.context())}
    </>
  );
  const feedLeadCount = () => {
    const songs = props.pendingSongCount ?? 0;
    if (songs || !props.integrations?.publicFeed) return songs;
    // The videos are in the feed itself: until they are known, it is not called empty.
    return props.integrations.publicVideos?.() ? 0 : undefined;
  };
  const songsEnd = (list: "feed" | "songs") => {
    const songs = () => (props.feed?.older ? props.onSongsEnd : undefined);
    const videos = () =>
      list === "feed" ? props.integrations?.morePublicVideos?.() : undefined;
    return (
      <Show when={songs() || videos()}>
        <LoadAtEnd
          load={async () => {
            // The songs say how far back the page goes; without older ones the
            // videos do. Both are asked for at once, so neither waits its turn.
            const [more, moreVideos] = await Promise.all([
              songs()?.(),
              videos()?.(),
            ]);
            return more || (!songs() && moreVideos === true);
          }}
        />
      </Show>
    );
  };
  const offersKaraoke = (songId: string) =>
    props.karaoke !== false && !props.songsWithoutKaraoke?.includes(songId);
  const openDraws = createOpenDraws(() =>
    props.session && props.rewards ? props.offers : null,
  );
  // Offers need a session, and only Karaoke can earn, in an open draw.
  const songGift = (songId: string) =>
    offersKaraoke(songId) && openDraws(songId) ? (
      <a
        class={rewardGiftClass}
        href={`/#song-${songId}`}
        rel="external"
        aria-label={rewardGiftLabel(1)}
      >
        <RewardGift count={1} />
      </a>
    ) : undefined;

  return (
    <>
      <Show when={props.view !== "publish"}>
        <Show when={props.integrations?.publicFeed} keyed>
          {(publicFeed) => publicFeed(props.context())}
        </Show>
      </Show>
      <CommunityPageShell
        community={community()}
        feed={() =>
          props.feed
            ? { kind: "ready", posts: props.posts() }
            : { kind: props.error ? "error" : "loading" }
        }
        address={props.address}
        onBack={props.view === "community" ? props.onHome : undefined}
        feedEnd={songsEnd}
        renderPost={(post, render) =>
          render(undefined, post.kind === "song" ? songCardMenu(post) : undefined)
        }
        postActions={(post) =>
          post.kind === "song" ? songGift(post.id) : undefined
        }
        feedErrorDescription={props.feedErrorMessage ?? undefined}
        onRetry={props.onRefresh}
        onCreatePost={
          mayPost() ? () => props.onNavigate("/#/publish") : undefined
        }
        onJoin={membership()?.join}
        joined={membership()?.joined}
        joinBusy={membership()?.checking}
        viewerUnknown={membership()?.unknown}
        joinDisabled={membership()?.blocked}
        joinLabel={membership()?.label}
        actionNotice={membership()?.notice}
        canJoin={membership() !== undefined}
        onManage={props.onManage}
        manageCount={props.manageCount}
        onRewards={props.onRewards}
        createPostBusy={props.busy}
        createPostLabel="Post"
        profileControl={
          <Show
            when={props.session}
            fallback={
              <Show when={props.canSignIn}>
                <Button
                  class="h-10 rounded-full bg-background/75 px-4 text-sm font-semibold text-foreground backdrop-blur-sm hover:bg-background/90 md:hidden"
                  size="sm"
                  variant="ghost"
                  disabled={props.busy || props.settling}
                  aria-busy={props.busy || props.settling ? "true" : undefined}
                  onClick={props.onSignIn}
                >
                  Sign in
                </Button>
              </Show>
            }
          >
            <div class="hidden items-center gap-2 md:flex">
              <IconButton
                aria-label="Open profile"
                class="size-10 rounded-full bg-background/75 p-0 text-foreground backdrop-blur-sm"
                onClick={() => props.onNavigate("/#/account")}
                variant="ghost"
              >
                <Show
                  when={
                    props.accountAvatarSrc ||
                    handleInitial(props.accountHandle)
                  }
                  fallback={
                    <Avatar
                      fallback="Profile"
                      fallbackIcon={
                        <IconPerson class="size-5 text-secondary-foreground" />
                      }
                      size="sm"
                    />
                  }
                >
                  <Avatar
                    fallback={
                      safeAccountHandle(props.accountHandle) ?? "Profile"
                    }
                    fallbackSeed={handleInitial(props.accountHandle)}
                    src={props.accountAvatarSrc ?? undefined}
                    size="sm"
                  />
                </Show>
              </IconButton>
            </div>
          </Show>
        }
        composer={
          props.view === "publish" && props.session ? props.composer : undefined
        }
        feedLeadCount={feedLeadCount()}
        feedLead={
          props.hostLive ||
          (props.pendingSongCount ?? 0) > 0 ||
          props.integrations?.drawSummary ||
          props.integrations?.publicFeed
            ? feedLead
            : undefined
        }
      />
    </>
  );
}
