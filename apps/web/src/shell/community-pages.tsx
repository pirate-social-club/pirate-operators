import { publicReport } from "../../../../packages/community/public-report.ts";
import { publicTelegram } from "../../../../packages/community/public-telegram.ts";
import { danceRoute, fragmentNavigationHref } from "./routing.ts";
import { createSignal, For, lazy, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { DeferredFeatureBoundary } from "../ui/deferred-feature-boundary.tsx";
import type { CommunityFeed, CommunitySessionView } from "../api-contract.ts";
import type { RewardAvailableOffers } from "../../../../packages/rewards/contracts.ts";
import {
  Avatar,
  Button,
  Card,
  CardContent,
  IconButton,
  Type,
  buttonVariants,
} from "../design-system.ts";
import { reportContent, shareCommunityLink } from "./reference/community-more-menu.tsx";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";
import { CommunityPageShell } from "./reference/community-page-shell.tsx";
import { ProfileLayout } from "./reference/profile-layout.tsx";
import { ProfileActivity } from "./reference/profile-activity.tsx";
import { YourSongsPage } from "./reference/your-songs-page.tsx";
import { SongPlaybackProvider } from "./player/playback-context.tsx";
import {
  SongDetailScreen,
  type SongDetailActivity,
  type SongEarnActivity,
} from "./song-detail-screen.tsx";
import {
  SongOperatorDialog,
  type SongOperatorAction,
} from "./song-operator-dialog.tsx";
import { YourLivestream } from "./your-livestream.tsx";
import { LiveNotifications } from "../live/notifications.tsx";
import { NotificationsContent } from "./notifications-content.tsx";
import { NotificationsPage } from "./notifications-page.tsx";
import {
  IconPerson,
  handleInitial,
  safeAccountHandle,
} from "./reference/profile-avatar.tsx";
import { createPostProjector, songLibrary } from "./decentralized-adapter.ts";
import type { ShellFeatureContext, ShellIntegrations } from "./interfaces.ts";
import type { AppView } from "./routing.ts";
import { LoadAtEnd } from "./load-at-end.tsx";
import { createOpenDraws, LOTTERY } from "./open-draws.ts";
import { wordsAttrs } from "../live-status-locale.ts";
import { songPageText } from "./song-page-locale.ts";
import { RewardGift, rewardGiftClass, rewardGiftLabel } from "./reward-gift.tsx";

const LazyTelegramGuestTrialRoute = lazy(
  () => import("../telegram/guest-trial-route.tsx"),
  { export: "TelegramGuestTrialRoute" },
);

export interface CommunityPagesProps {
  view: AppView;
  hash: string;
  name: string;
  description?: string;
  reportUrl?: string;
  /** The @name of the connected Telegram bot. */
  telegramBot?: string;
  /** The web address of this site. */
  address?: string;
  avatarSrc?: string;
  bannerSrc?: string;
  communityId: string;
  feed: CommunityFeed | null;
  /** Reads the songs behind the ones in `feed`. Says whether there are more. */
  onSongsEnd?: () => Promise<boolean>;
  /** The song of this link, while the server has not said whether it exists. */
  linkedSong?: { state: "reading" | "failed"; retry: () => void };
  session: CommunitySessionView | null;
  /** True until the first session read settles; `session` is not yet known. */
  sessionPending?: boolean;
  /** The visitor was signed in a moment ago. */
  sessionEnded?: boolean;
  accountHandle?: string | null;
  accountAvatarSrc?: string | null;
  settling: boolean;
  busy: boolean;
  error: boolean;
  feedErrorMessage?: string | null;
  study: boolean;
  karaoke?: boolean;
  /** Songs that Karaoke can never be made for. */
  songsWithoutKaraoke?: readonly string[];
  publisher: boolean;
  /** Designated live host: may open the post form for Live only. */
  liveHost?: boolean;
  canSignIn: boolean;
  rewards: boolean;
  offers: RewardAvailableOffers | null;
  integrations?: ShellIntegrations;
  context: () => ShellFeatureContext;
  /** Home, where that is not the community's own page. */
  home?: () => JSX.Element;
  composer?: () => JSX.Element;
  pendingSongs?: () => JSX.Element;
  pendingSongCount?: number;
  /** Set while this host's own broadcast is on: back to its controls. */
  hostLive?: () => void;
  /** For the controller: the dances that wait for a review, and how many. */
  onManage?: () => void;
  manageCount?: string;
  /** For the wallet that pays the prizes: who won, and the payments. */
  onRewards?: () => void;
  onBack?: () => void;
  /** Set where the community's page is not Home itself. */
  onHome?: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onRefresh: () => void;
  onNavigate: (href: string) => void;
  onLearningLink: (href: string) => void;
  onDownload?: () => void;
}

const back = () =>
  history.length > 1 ? history.back() : location.assign("/#/");

/** "1 in 2", in lowest terms. */
function chanceText(chance: { numerator: string; denominator: string }) {
  let a = BigInt(chance.numerator), b = BigInt(chance.denominator);
  while (b) [a, b] = [b, a % b];
  return `${BigInt(chance.numerator) / a} in ${BigInt(chance.denominator) / a}`;
}

function KaraokeDraw(props: {
  cutoffAt: number;
  chance?: { numerator: string; denominator: string };
}) {
  // The authenticated feed only returns open draws. Retire stale copy
  // even when the learner leaves this song open across the cutoff.
  const [closed, setClosed] = createSignal(false);
  let timer: number | undefined;
  function refresh() {
    const remaining = props.cutoffAt - Date.now();
    if (remaining > 0)
      timer = window.setTimeout(refresh, Math.min(remaining, 2_147_483_647));
    else setClosed(true);
  }
  refresh();
  onCleanup(() => window.clearTimeout(timer));
  return (
    <section aria-label="Karaoke draw" class="flex flex-col gap-2 pt-2 text-sm" aria-live="polite">
      <Show when={!closed()} fallback={<p>Entry closed. You can still sing.</p>}>
        <h3 class="font-semibold">One shared chance per song per draw</h3>
        <p>
          Finish a recorded Karaoke performance while entry is open.
          At least one line must be assessed. Any score counts.
        </p>
        <p>
          The first 500 accounts with a qualifying public Karaoke result enter
          automatically. Singing again won’t add another entry.
        </p>
        <Show when={props.chance}>
          {(chance) => <p>The song’s chance to win is {chanceText(chance())}.</p>}
        </Show>
        <p class="text-muted-foreground">
          If the song wins, those accounts get equal shares. You need a palm
          scan only to claim your share in Wallet. Test tokens have no cash value.
        </p>
      </Show>
    </section>
  );
}

/** Pure page assembly. Reference layout/markup lives in the copied components. */
export function CommunityPages(props: CommunityPagesProps) {
  const projectPosts = createPostProjector();
  const posts = () => {
    if (!props.feed) return [];
    const authors = props.integrations?.postAuthors?.();
    return projectPosts(
      props.feed,
      authors && authors.communityId === props.communityId
        ? authors
        : undefined,
      props.integrations?.publicVideos?.(),
    );
  };
  const referenceLinks = () => {
    const { telegramBot } = publicTelegram(props.telegramBot);
    const { reportUrl } = publicReport(props.reportUrl);
    return [
      ...(telegramBot
        ? [{ label: "Practice on Telegram", href: `https://t.me/${telegramBot.slice(1)}`, position: 0 }]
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
    posts: posts(),
    owned: !props.settling && props.session?.operator === true,
  });
  const post = () =>
    props.feed?.posts.find(
      (song) => song.manifest.postId === props.hash.slice(6),
    );
  const report = (postId: string): ContentAction[] => {
    const { reportUrl } = publicReport(props.reportUrl);
    return reportUrl
      ? [{
          label: songPageText("report"),
          run: () => void reportContent(reportUrl, `${location.origin}/#song-${postId}`),
        }]
      : [];
  };
  const songCardMenu = (song: { id: string; title: string }): ContentAction[] => [
    {
      label: songPageText("share"),
      run: () => void shareCommunityLink(`${location.origin}/#song-${song.id}`, song.title),
    },
    ...report(song.id),
  ];
  const cardPost = () =>
    posts().find((song) => song.id === props.hash.slice(6));
  const [songEdit, setSongEdit] = createSignal<{
    action: SongOperatorAction;
    postId: string;
    title: string;
    artist?: string;
  } | null>(null);
  const editSong = (action: SongOperatorAction) => {
    const song = post();
    if (song)
      setSongEdit({ action, postId: song.manifest.postId, title: song.manifest.title, artist: song.artist });
  };
  const membership = () => props.integrations?.communityMembership;
  const canPost = () =>
    !props.settling &&
    props.session !== null &&
    (props.publisher ||
      props.liveHost === true ||
      (props.integrations?.publicPosting === "allowed" &&
        props.integrations.publicComposer !== undefined));
  const mayPost = () => canPost() && (!membership() || membership()!.joined);
  const profile = () => {
    const value = props.integrations?.profile;
    return value &&
      value.communityId === props.communityId &&
      value.account.toLowerCase() === props.session?.mossAddress.toLowerCase()
      ? value
      : undefined;
  };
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
            const [more, moreVideos] = await Promise.all([songs()?.(), videos()?.()]);
            return more || (!songs() && moreVideos === true);
          }}
        />
      </Show>
    );
  };
  const offersKaraoke = (songId: string) =>
    props.karaoke !== false && !props.songsWithoutKaraoke?.includes(songId);
  /** Told only to whoever posted the song. */
  const karaokeNotice = () => {
    const song = post()?.manifest;
    return song && props.karaoke !== false && !props.settling &&
      props.session?.authorId === song.authorId && !offersKaraoke(song.postId)
      ? songPageText("noKaraoke")
      : undefined;
  };
  const library = () =>
    props.feed
      ? songLibrary({
          feed: props.feed,
          communityId: props.communityId,
          communityName: props.name,
          account: props.session?.mossAddress,
          progress: props.integrations?.songProgress,
          currentUrl: new URL(location.href),
          study: props.study,
          karaoke: offersKaraoke,
          danceHref: (postId) => {
            const dance = props.integrations?.danceNavigation;
            return dance?.available(postId) ? dance.postHref(postId) : undefined;
          },
          karaokeRewards: (postId) => (openDraws(postId) ? [LOTTERY] : undefined),
        })
      : null;
  const navigateFromSongs = (href: string) => {
    if (
      props.integrations?.danceNavigation &&
      danceRoute(new URL(href, location.href)).kind === "dance"
    ) {
      props.integrations.danceNavigation.open(href);
      return;
    }
    props.onLearningLink(href);
  };
  const goBack = () => (props.onBack ? props.onBack() : back());
  const detailActivities = (songId: string): SongDetailActivity[] => [
    ...(props.study
      ? [
          {
            id: "study" as const,
            label: "Study",
            href: `/?study=${songId}`,
            onClick: props.onLearningLink,
          },
        ]
      : []),
    ...(offersKaraoke(songId)
      ? [
          {
            id: "karaoke" as const,
            label: "Karaoke",
            href: `/?sing=${songId}`,
            onClick: props.onLearningLink,
          },
        ]
      : []),
    ...(props.integrations?.danceNavigation &&
    props.integrations.danceNavigation.available(songId)
      ? [
          {
            id: "dance" as const,
            label: "Dance",
            href: props.integrations.danceNavigation.postHref(songId),
            onClick: props.integrations.danceNavigation.open,
          },
        ]
      : []),
  ];
  const songActivities = () =>
    cardPost() ? detailActivities(cardPost()!.id) : [];
  const songOffers = () =>
    props.session && props.rewards && cardPost()
      ? (props.offers?.offers.filter(
          (offer) => offer.postId === cardPost()!.id,
        ) ?? [])
      : [];
  const openDraws = createOpenDraws(() => (props.session && props.rewards ? props.offers : null));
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
  const drawRewards = (): SongEarnActivity["rewards"] =>
    [cardPost() && openDraws(cardPost()!.id)]
      .flatMap((offer) => offer ?? [])
      .map((offer) => ({
        ...LOTTERY,
        terms: {
          title: "Karaoke draw",
          content: () => <KaraokeDraw cutoffAt={offer.cutoffAt} chance={offer.chance} />,
        },
      }));
  // Offers need a session, so a visitor sees only the activity links. Only
  // Karaoke can earn, and only in an open draw: the gift lists nothing else.
  const songEarn = (): SongEarnActivity[] =>
    props.session && props.rewards
      ? songActivities()
          .filter(({ id }) => id === "karaoke" && drawRewards().length > 0)
          .map(({ id, label, href, onClick }) => ({
            kind: id,
            label,
            href,
            onClick,
            rewards: drawRewards(),
          }))
      : [];
  // These offers name no activity, so no pill can carry their terms.
  const ticketTerms = () => (
    <For each={songOffers().filter((offer) => offer.mode !== "quicknet-6343")}>
      {(offer) => (
        <details>
          <summary>
            {offer.ticketCount === 1
              ? "Share today’s Megapot ticket"
              : `Share today’s Megapot tickets · ${offer.ticketCount} tickets bought`}
          </summary>
          <p>
            Practice rewards have no cash value in this pilot.
            Complete an eligible song activity in the entry
            window to qualify. One entry per account.
          </p>
          <p>
            Complete your activity between{" "}
            {new Date(offer.opensAt).toLocaleString()} and{" "}
            {new Date(offer.cutoffAt).toLocaleString()}.
            Winnings are shared equally among qualifying
            accounts. There may be no prize. Any remainder stays
            with the operator.
          </p>
          <p>
            Winning shares appear in your wallet. Scan your palm
            to claim; payments are approved daily. If nobody
            qualifies, winnings stay with the operator.
          </p>
        </details>
      )}
    </For>
  );
  return (
    <SongPlaybackProvider scopeKey={props.communityId || "anonymous"}>
      <Show when={props.view === "telegram"}>
        <DeferredFeatureBoundary
          feature="Telegram preview"
          asMain
          loadingLabel="Loading preview…"
          exitLabel="Back to community"
          onExit={() => props.onNavigate("/#/community")}
        >
          <LazyTelegramGuestTrialRoute />
        </DeferredFeatureBoundary>
      </Show>
      <Show when={props.view === "home" && props.home}>{props.home?.()}</Show>
      <Show
        when={
          props.view === "community" ||
          props.view === "publish" ||
          (props.view === "home" && !props.home)
        }
      >
        <Show when={props.view !== "publish"}>
          <Show when={props.integrations?.publicFeed} keyed>
            {(publicFeed) => publicFeed(props.context())}
          </Show>
        </Show>
        <CommunityPageShell
          community={community()}
          feed={() =>
            props.feed
              ? { kind: "ready", posts: posts() }
              : { kind: props.error ? "error" : "loading" }
          }
          address={props.address}
          onBack={props.view === "community" ? props.onHome : undefined}
          feedEnd={songsEnd}
          renderPost={(post, render) =>
            render(undefined, post.kind === "song" ? songCardMenu(post) : undefined)}
          postActions={(post) => (post.kind === "song" ? songGift(post.id) : undefined)}
          feedErrorDescription={props.feedErrorMessage ?? undefined}
          onRetry={props.onRefresh}
          onCreatePost={
            mayPost()
              ? () => props.onNavigate("/#/publish") : undefined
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
            props.view === "publish" && props.session
              ? props.composer
              : undefined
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
      </Show>
      <Show when={props.view === "songs"}>
        <Show
          when={library()}
          fallback={
            <YourSongsPage
              songs={[]}
              state={props.error ? "unavailable" : "loading"}
              navigate={navigateFromSongs}
              onRetry={props.onRefresh}
            />
          }
        >
          {(collection) => (
            <YourSongsPage
              songs={collection().active}
              state={
                props.session
                  ? collection().state
                  : props.sessionPending
                    ? "loading"
                    : "signed-out"
              }
              sessionEnded={props.sessionEnded}
              trending={collection().remaining}
              trendingState="ready"
              navigate={navigateFromSongs}
              onSignIn={props.canSignIn ? props.onSignIn : undefined}
              onRetry={props.onRefresh}
            />
          )}
        </Show>
      </Show>
      <Show when={props.view === "songs" && props.session}>{songsEnd("songs")}</Show>
      <Show when={props.view === "notifications"}>
        <NotificationsPage>
          {/* The session can be known before the community, which the rows' links name. */}
          <Show
            when={props.communityId ? props.session?.authorId : undefined}
            keyed
            fallback={props.session && <NotificationsContent view={{ status: "loading" }} />}
          >
            {(authorId) => (
              <LiveNotifications
                communityId={props.communityId}
                authorId={authorId}
                openDance={props.integrations?.danceNavigation?.open}
              />
            )}
          </Show>
        </NotificationsPage>
      </Show>
      <Show when={props.view === "song"}>
        <SongDetailScreen
          communityName={props.name}
          post={cardPost()}
          language={post()?.manifest.language}
          loading={(!props.feed && !props.error) || props.linkedSong?.state === "reading"}
          error={(!props.feed && props.error) || props.linkedSong?.state === "failed"}
          activities={songActivities()}
          earnActivities={songEarn()}
          menuActions={
            cardPost()
              ? [
                  ...(mayPost() && props.integrations?.useSong
                    ? [{ label: "Use this song", run: () => props.integrations!.useSong!(cardPost()!.id) }]
                    : []),
                  {
                    label: "Publication receipt",
                    run: () => {
                      window.open(
                        `/api/public/posts/${cardPost()!.id}/proof`,
                        "_blank",
                        "noopener,noreferrer",
                      );
                    },
                  },
                  ...report(cardPost()!.id),
                  ...(props.integrations?.songOperator
                    ? [
                        { label: "Edit song", run: () => editSong("title") },
                        { label: "Withdraw song", run: () => editSong("withdraw") },
                      ]
                    : []),
                ]
              : undefined
          }
          onBack={goBack}
          onOpenCommunity={() => props.onNavigate("/#/community")}
          onRetry={props.linkedSong?.retry ?? props.onRefresh}
          extraContent={
            <>
              <Show when={props.integrations?.songOperator && songEdit()}>
                {(edit) => (
                  <SongOperatorDialog
                    action={edit().action}
                    postId={edit().postId}
                    title={edit().title}
                    artist={edit().artist}
                    operator={props.integrations!.songOperator!}
                    onClose={() => setSongEdit(null)}
                    onWithdrawn={() => props.onNavigate("/#/")}
                  />
                )}
              </Show>
              <Show when={karaokeNotice()}>
                {(words) => (
                  <p class="text-sm text-muted-foreground" {...wordsAttrs(words())}>
                    {words()}
                  </p>
                )}
              </Show>
              <Show when={cardPost() && props.integrations?.danceSongSwitch}>
                {(danceSwitch) => {
                  const songId = () => cardPost()!.id;
                  const isPending = () => danceSwitch().pending(songId());
                  const isBusyElsewhere = () =>
                    !isPending() && danceSwitch().busy();
                  const feedback = () => danceSwitch().status(songId());
                  const isOn = () => danceSwitch().state(songId()) === "on";
                  return (
                    <section
                      aria-label="Dance"
                      class="flex flex-col gap-2 pt-2"
                    >
                      <Show
                        when={danceSwitch().state(songId()) !== "unsupported"}
                        fallback={
                          <p class="text-sm text-muted-foreground">
                            Dance can’t use this song’s audio.
                          </p>
                        }
                      >
                        <Button
                          type="button"
                          variant="secondary"
                          class="min-h-11 w-full sm:w-auto"
                          disabled={isPending() || isBusyElsewhere()}
                          aria-busy={isPending() ? "true" : undefined}
                          onClick={() => danceSwitch().set(songId(), !isOn())}
                        >
                          {isPending()
                            ? isOn() ? "Turning Dance off…" : "Turning Dance on…"
                            : isOn() ? "Turn Dance off" : "Turn Dance on"}
                        </Button>
                      </Show>
                      <Show when={isBusyElsewhere()}>
                        <p
                          role="status"
                          aria-live="polite"
                          class="text-sm text-muted-foreground"
                        >
                          Another song’s Dance setting is being saved.
                        </p>
                      </Show>
                      <Show when={!isBusyElsewhere() && feedback()}>
                        {(item) => (
                          <p
                            role={item().kind === "error" ? "alert" : "status"}
                            aria-live={
                              item().kind === "error" ? undefined : "polite"
                            }
                            class={
                              item().kind === "error"
                                ? "text-sm text-destructive-text"
                                : "text-sm text-muted-foreground"
                            }
                          >
                            {item().message}
                          </p>
                        )}
                      </Show>
                    </section>
                  );
                }}
              </Show>
              {ticketTerms()}
              <Show when={cardPost() && props.session && props.rewards && songActivities().length === 0}>
                <a class={buttonVariants({ variant: "secondary", class: "md:hidden" })} href="/wallet">
                  Wallet
                </a>
              </Show>
            </>
          }
        />
      </Show>
      <Show when={props.view === "account"}>
        <Show
          when={props.session && profile() ? props.session : null}
          fallback={<AccountSettings {...props} profile />}
        >
          {(account) => (
            <ProfileLayout
              name={profile()!.name}
              handle={profile()?.handle}
              avatarRef={profile()?.avatarRef}
              coverRef={profile()?.coverRef}
              bio={profile()?.bio}
              servingOrigin={location.origin}
              settingsControl={
                <a
                  class={buttonVariants({ variant: "outline" })}
                  href={fragmentNavigationHref(
                    "/#/settings",
                    typeof location === "undefined"
                      ? undefined
                      : new URL(location.href),
                  )}
                >
                  Settings
                </a>
              }
            >
              <Show when={profile()?.activitySource}>
                {(dependencies) => (
                  <ProfileActivity
                    profileId={account().mossAddress}
                    dependencies={dependencies()}
                  />
                )}
              </Show>
              {profile()?.activity?.(props.context())}
            </ProfileLayout>
          )}
        </Show>
        <Show when={!props.settling && props.session?.mossAddress} keyed>
          {(_account) => (
            <>{props.integrations?.privateDance?.(props.context())}</>
          )}
        </Show>
      </Show>
      <Show when={props.view === "settings"}>
        <AccountSettings {...props} />
      </Show>
      <Show when={props.view === "missing"}>
        <main class="mx-auto w-full max-w-3xl px-4 py-8">
          <Type as="h1" variant="h2">
            This isn’t here
          </Type>
          <a class={buttonVariants({ variant: "secondary" })} href="/#/">
            Go home
          </a>
        </main>
      </Show>
    </SongPlaybackProvider>
  );
}

/** AccountPage presentation from c7cb8783 shell/account-page.tsx. Centralized
 * persona/session/deletion services are replaced with the existing MOSS actions.
 * Profile identity/activity are supplied separately, never inferred from balance.
 */
function AccountSettings(props: CommunityPagesProps & { profile?: boolean }) {
  return (
    <main
      class="mx-auto flex w-full max-w-2xl flex-col gap-5 px-4 py-8"
      data-route-path={props.profile ? "/me" : "/settings"}
    >
      <Type as="h1" variant="h1">
        {props.profile ? "Profile" : "Settings"}
      </Type>
      <Card>
        <CardContent class="flex flex-col gap-4 p-5">
          <Show
            when={props.session}
            fallback={
              <>
                <Type>Sign in to manage your profile.</Type>
                <Show when={props.canSignIn}>
                  <Button
                    class="self-start"
                    disabled={props.busy || props.settling}
                    aria-busy={props.busy || props.settling ? "true" : undefined}
                    onClick={props.onSignIn}
                  >
                    Sign in
                  </Button>
                </Show>
              </>
            }
          >
            {(_account) => (
              <>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    onClick={() => props.onNavigate("/wallet")}
                  >
                    Wallet
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      props.onNavigate(
                        props.profile ? "/#/settings" : "/#/account",
                      )
                    }
                  >
                    {props.profile ? "Settings" : "View profile"}
                  </Button>
                </div>
                <Show when={props.onDownload}>
                  <Button
                    class="self-start"
                    variant="outline"
                    disabled={props.busy}
                    onClick={props.onDownload}
                  >
                    Download private history
                  </Button>
                </Show>
                {props.integrations?.accountSettings?.(props.context())}
                <Button
                  class="self-start"
                  variant="ghost"
                  onClick={props.onSignOut}
                  disabled={props.busy}
                >
                  Sign out
                </Button>
              </>
            )}
          </Show>
        </CardContent>
      </Card>
    </main>
  );
}
