import { memberFetch, publicService } from "../live/member-service.ts";
import { sameValues } from "../live/same-values.ts";
import { createMemo, createSignal, For, onCleanup, Show, type Accessor } from "solid-js";
import { publicReport } from "../../../../packages/community/public-report.ts";
import { Button, buttonVariants, toast } from "../design-system.ts";
import { wordsAttrs } from "../live-status-locale.ts";
import type { CommunityPagesProps } from "./community-pages.tsx";
import { songOffersStudy } from "./decentralized-adapter.ts";
import { createOpenDraws, LOTTERY } from "./open-draws.ts";
import type { CommunityPost } from "./reference/community-model.ts";
import { reportContent } from "./reference/community-more-menu.tsx";
import type { ContentAction } from "./reference/content-overflow-menu.tsx";
import {
  SongDetailScreen,
  type SongDetailActivity,
  type SongEarnActivity,
} from "./song-detail-screen.tsx";
import {
  SongOperatorDialog,
  type SongOperatorAction,
} from "./song-operator-dialog.tsx";
import { ManagedSongTrivia, SongTriviaPanel } from "./song-trivia.tsx";
import { songPageText } from "./song-page-locale.ts";

/** "1 in 2", in lowest terms. Nothing from 99 in 100: "999999 in 1000000" helps nobody. */
function chanceText(chance?: { numerator: string; denominator: string }) {
  if (!chance) return;
  let a = BigInt(chance.numerator),
    b = BigInt(chance.denominator);
  if (a * 100n >= b * 99n) return;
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
    <section
      aria-label="Karaoke draw"
      class="flex flex-col gap-2 pt-2 text-sm"
      aria-live="polite"
    >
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
        <Show when={chanceText(props.chance)}>
          {(chance) => <p>The song’s chance to win is {chance()}.</p>}
        </Show>
        <p class="text-muted-foreground">
          If the song wins, those accounts get equal shares. You need a palm
          scan only to claim your share in Wallet. Test tokens have no cash value.
        </p>
        <p class="text-muted-foreground" {...wordsAttrs(songPageText("oneWallet"))}>
          {songPageText("oneWallet")}
        </p>
      </Show>
    </section>
  );
}

async function showReceipt(postId: string) {
  const path = `/api/public/posts/${postId}/proof`;
  if (!publicService) {
    window.open(path, "_blank", "noopener,noreferrer");
    return;
  }
  // A navigation to the service could expose its address and send cookies.
  try {
    const response = await memberFetch(path);
    if (!response.ok) throw new Error("Receipt unavailable");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: "application/json" }));
    link.download = `${postId}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  } catch {
    toast.error("Couldn’t load the publication receipt.");
  }
}

export function SongPage(
  props: CommunityPagesProps & {
    readonly posts: Accessor<CommunityPost[]>;
    readonly goBack: () => void;
  },
) {
  const post = () =>
    props.feed?.posts.find(
      (song) => song.manifest.postId === props.hash.slice(6),
    );
  // Feed refreshes keep an in-progress quiz. A changed song starts a fresh read.
  const trivia = createMemo(() => {
    const song = post();
    return props.trivia && song?.artist ? {
      postId: song.manifest.postId, title: song.manifest.title,
      artist: song.artist, transactionHash: song.transactionHash,
    } : null;
  }, { equals: (before, after) => sameValues(before, after) });
  const triviaHost = createMemo(() => props.integrations?.songTrivia);
  const target = createMemo(() => {
    const song = post(), session = props.session;
    if (!triviaHost() || !song?.artist || !session || session.blocked || props.settling || props.sessionPending ||
        props.feed?.communityId !== props.communityId || (session.communityId && session.communityId !== props.communityId) ||
        (!session.operator && session.authorId !== song.manifest.authorId)) return null;
    return {
      communityId: props.communityId, postId: song.manifest.postId, transactionHash: song.transactionHash,
      title: song.manifest.title, artist: song.artist, publisherId: song.manifest.authorId,
      actorId: session.authorId, operator: !!session.operator,
    };
  }, { equals: (before, after) => sameValues(before, after) });
  const management = createMemo(() => {
    const song = target();
    const actions = song && triviaHost()?.(song);
    return actions && song ? { actions, song } : null;
  }, { equals: (before, after) => sameValues(before, after) });
  const [managing, setManaging] = createSignal<ReturnType<typeof management>>(null);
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
  const cardPost = () =>
    props.posts().find((post) => post.kind === "song" && post.id === props.hash.slice(6));
  const [songEdit, setSongEdit] = createSignal<{
    action: SongOperatorAction;
    postId: string;
    title: string;
    artist?: string;
  } | null>(null);
  const editSong = (action: SongOperatorAction) => {
    const song = post();
    if (song)
      setSongEdit({
        action,
        postId: song.manifest.postId,
        title: song.manifest.title,
        artist: song.artist,
      });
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
  const offersStudy = (songId: string) =>
    props.study &&
    songOffersStudy(
      props.feed?.posts.find((song) => song.manifest.postId === songId),
    );
  const offersKaraoke = (songId: string) =>
    props.karaoke !== false && !props.songsWithoutKaraoke?.includes(songId);
  /** Told only to whoever posted the song. */
  const karaokeNotice = () => {
    const song = post()?.manifest;
    return song &&
      props.karaoke !== false &&
      !props.settling &&
      props.session?.authorId === song.authorId &&
      !offersKaraoke(song.postId)
      ? songPageText("noKaraoke")
      : undefined;
  };
  const detailActivities = (songId: string): SongDetailActivity[] => [
    ...(offersStudy(songId)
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
  const openDraws = createOpenDraws(() =>
    props.session && props.rewards ? props.offers : null,
  );
  const drawRewards = (): SongEarnActivity["rewards"] =>
    [cardPost() && openDraws(cardPost()!.id)]
      .flatMap((offer) => offer ?? [])
      .map((offer) => ({
        ...LOTTERY,
        terms: {
          title: "Karaoke draw",
          content: () => (
            <KaraokeDraw cutoffAt={offer.cutoffAt} chance={offer.chance} />
          ),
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
          <p {...wordsAttrs(songPageText("oneWallet"))}>
            {songPageText("oneWallet")}
          </p>
        </details>
      )}
    </For>
  );

  return (
    <SongDetailScreen
      communityName={props.name}
      post={cardPost()}
      language={post()?.manifest.language}
      loading={props.linkedSong?.state === "reading" || (!props.feed && !props.error)}
      error={props.linkedSong?.state === "failed" || (!props.feed && props.error)}
      activities={songActivities()}
      earnActivities={songEarn()}
      menuActions={
        cardPost()
          ? [
              ...(mayPost() && props.integrations?.useSong
                ? [
                    {
                      label: "Use this song",
                      run: () => props.integrations!.useSong!(cardPost()!.id),
                    },
                  ]
                : []),
              {
                label: "Publication receipt",
                run: () => void showReceipt(cardPost()!.id),
              },
              ...report(cardPost()!.id),
              ...(management() ? [{ label: "Manage trivia", run: () => setManaging(management()) }] : []),
              ...(props.integrations?.songOperator
                ? [
                    { label: "Edit song", run: () => editSong("title") },
                    { label: "Withdraw song", run: () => editSong("withdraw") },
                  ]
                : []),
            ]
          : undefined
      }
      onBack={props.goBack}
      onOpenCommunity={() => props.onNavigate("/#/community")}
      onRetry={props.linkedSong ? props.linkedSong.retry : props.onRefresh}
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
          <Show when={management()} keyed fallback={
            <Show when={trivia()} keyed>
              {song => <SongTriviaPanel postId={song.postId} />}
            </Show>
          }>
            {binding => <ManagedSongTrivia actions={binding.actions} managing={managing() === binding}
              onDone={() => setManaging(null)} />}
          </Show>
          <Show when={karaokeNotice()}>
            {(words) => (
              <p
                class="text-sm text-muted-foreground"
                {...wordsAttrs(words())}
              >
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
                <section aria-label="Dance" class="flex flex-col gap-2 pt-2">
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
                        ? isOn()
                          ? "Turning Dance off…"
                          : "Turning Dance on…"
                        : isOn()
                          ? "Turn Dance off"
                          : "Turn Dance on"}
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
          <Show
            when={
              cardPost() &&
              props.session &&
              props.rewards &&
              songActivities().length === 0
            }
          >
            <a
              class={buttonVariants({ variant: "secondary", class: "md:hidden" })}
              href="/wallet"
            >
              Wallet
            </a>
          </Show>
        </>
      }
    />
  );
}
