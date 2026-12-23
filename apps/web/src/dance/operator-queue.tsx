// The live review route: the finished Management screens over the real queue.
import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import type {
  DanceOperatorQueue,
  DanceOperatorReview,
  DanceVerdict as Verdict,
} from "../../../../packages/dance/contracts.ts";
import {
  DanceAlreadyReviewed,
  DanceQueue,
  DanceVerdict,
  type QueuedDance,
} from "../shell/management/dance-queue.tsx";
import { ErrorState } from "../ui/error-state.tsx";
import { privateAccessLost } from "./client.ts";
import { DancePage } from "./dance-page.tsx";
import { PrivateRecording } from "./private-recording.tsx";
import type { createProductionDanceProducer } from "./production.tsx";
import { VideoPlayer } from "./source/platform/video-player.tsx";
import type { DanceReferenceChoice } from "./source/ports.ts";

/** The decision is stored; only its publication is unfinished. */
const STORED = new Set([
  "dance_chain_time_pending",
  "dance_canonical_tx_pending",
  "dance_verdict_finality_pending",
]);
const DECIDED = new Set(["dance_decision_already_pending", "dance_review_unavailable"]);
const GONE = new Set(["dance_review_expired", "dance_media_unavailable"]);

const codeOf = (error: unknown) => (error instanceof Error ? error.message : "");
const due = (ms: number) =>
  "Review by " +
  new Date(ms).toLocaleString(undefined, {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  });
const clock = (samples: number) => {
  const seconds = Math.round(samples / 48_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
const without = (id: string) => (ids: readonly string[]) => ids.filter((item) => item !== id);
const including = (id: string) => (ids: readonly string[]) => [...without(id)(ids), id];

export function DanceOperatorQueueView(props: {
  producer: ReturnType<typeof createProductionDanceProducer>;
  onBack(): void;
  onSignIn(): void;
  onAccessLost(): void;
}) {
  const [reviews, setReviews] = createSignal<readonly DanceOperatorReview[]>([]);
  const [saved, setSaved] = createSignal<readonly DanceOperatorReview[]>([]);
  const [cursor, setCursor] = createSignal<string | null>(null);
  const [state, setState] = createSignal<"ready" | "loading" | "failed">("loading");
  const [someGone, setSomeGone] = createSignal(false);
  const [openId, setOpenId] = createSignal<string | null>(null);
  const [savingIds, setSavingIds] = createSignal<readonly string[]>([]);
  const [failedIds, setFailedIds] = createSignal<readonly string[]>([]);
  const [alreadyReviewed, setAlreadyReviewed] = createSignal(false);
  const [denied, setDenied] = createSignal(false);
  const [songs, setSongs] = createSignal<Readonly<Record<string, readonly DanceReferenceChoice[]>>>({});

  // The same choice sent again is the same command, so it can't decide twice.
  const commands = new Map<string, string>();
  const saving = new Set<string>();
  /** Decided during this visit, so a late list can't bring them back. */
  const settled = new Set<string>();
  const askedSongs = new Set<string>();
  const lifetime = new AbortController();
  let shown: string | null = null;
  let listing: AbortController | undefined;
  let refreshing: AbortController | undefined;

  const show = (id: string | null) => {
    refreshing?.abort();
    shown = id;
    setOpenId(id);
  };
  const deny = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    listing?.abort();
    show(null);
    setReviews([]);
    setSaved([]);
    setSongs({});
    setAlreadyReviewed(false);
    setDenied(true);
    props.onAccessLost();
  };
  const unsubscribe = props.producer.account.subscribe(deny);
  onCleanup(() => {
    unsubscribe();
    lifetime.abort();
    listing?.abort();
    refreshing?.abort();
  });

  /** Names and pictures only; the queue works without them. */
  async function nameSongs(items: readonly DanceOperatorReview[]) {
    const account = props.producer.account.current();
    if (!account) return;
    await Promise.all(items.map(async ({ communityId, songKey }) => {
      if (askedSongs.has(songKey)) return;
      askedSongs.add(songKey);
      try {
        const page = await props.producer.catalogue.options(
          { communityId, songKey, accountId: account.accountId },
          lifetime.signal,
        );
        if (!lifetime.signal.aborted) setSongs((all) => ({ ...all, [songKey]: page.choices }));
      } catch (error) {
        if (privateAccessLost(error)) deny();
      }
    }));
  }

  async function load(more: string | null = null) {
    if (lifetime.signal.aborted) return;
    listing?.abort();
    const request = (listing = new AbortController());
    if (!more) setState("loading");
    try {
      const page: DanceOperatorQueue = await props.producer.queue(more, request.signal);
      if (request.signal.aborted) return;
      const items = page.items.filter((item) => !settled.has(item.reviewId));
      setReviews((current) => (more ? [...current, ...items] : items));
      setCursor(page.cursor);
      setSomeGone((gone) =>
        (!!more && gone) || Object.keys(page.skipped.reasons).some((reason) => GONE.has(reason)));
      setState("ready");
      void nameSongs(items);
    } catch (error) {
      if (request.signal.aborted) return;
      if (privateAccessLost(error)) deny();
      // What is listed stays, and Load more is still there to press.
      else if (!more) setState("failed");
    }
  }

  function remove(id: string) {
    settled.add(id);
    setReviews((items) => items.filter((item) => item.reviewId !== id));
    setFailedIds(without(id));
  }
  /** Someone else decided it, or its recording is gone. False: neither. */
  function closed(id: string, code: string) {
    if (!DECIDED.has(code) && !GONE.has(code)) return false;
    remove(id);
    if (GONE.has(code)) setSomeGone(true);
    if (shown === id) {
      if (DECIDED.has(code)) setAlreadyReviewed(true);
      show(null);
    }
    return true;
  }

  async function refresh(id: string) {
    refreshing?.abort();
    const request = (refreshing = new AbortController());
    try {
      const fresh = await props.producer.operatorReview(id, request.signal);
      if (request.signal.aborted) return;
      setReviews((items) => items.map((item) => (item.reviewId === id ? fresh : item)));
    } catch (error) {
      if (request.signal.aborted) return;
      if (privateAccessLost(error)) deny();
      else closed(id, codeOf(error));
    }
  }
  function open(id: string) {
    show(id);
    if (!saving.has(id)) void refresh(id);
  }

  async function decide(review: DanceOperatorReview, verdict: Verdict) {
    const id = review.reviewId;
    if (saving.has(id)) return;
    saving.add(id);
    refreshing?.abort();
    setSavingIds(including(id));
    setFailedIds(without(id));
    const disclosure = review.reviewDisclosure?.version;
    const key = `${id}:${review.revision}:${verdict}:${disclosure ?? ""}`;
    const commandId = commands.get(key) ?? crypto.randomUUID();
    commands.set(key, commandId);
    try {
      let stored = false;
      try {
        await props.producer.decide(
          id, review.revision, verdict, disclosure, lifetime.signal, commandId,
        );
      } catch (error) {
        if (!STORED.has(codeOf(error))) throw error;
        stored = true;
      }
      if (lifetime.signal.aborted) return;
      commands.delete(key);
      remove(id);
      if (stored) setSaved((items) => [...items, review]);
      if (shown === id) show(null);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (privateAccessLost(error)) return deny();
      const code = codeOf(error);
      if (closed(id, code)) return;
      setFailedIds(including(id));
      if (code === "dance_revision_conflict" && shown === id) void refresh(id);
    } finally {
      saving.delete(id);
      setSavingIds(without(id));
    }
  }

  onSettled(() => { void load(); });

  const describe = (review: DanceOperatorReview): QueuedDance => {
    const choices = songs()[review.songKey] ?? [];
    const choice = choices.find((item) => item.reference?.id === review.reference?.id);
    return {
      id: review.reviewId,
      song: (choice ?? choices[0])?.title.trim() || "Dance",
      detail: due(review.reviewDeadlineMs),
      dueAt: new Date(review.reviewDeadlineMs).toISOString(),
      thumbnailSrc: choice?.posterUrl,
      rules: review.rubricText,
      ruleNote: `Judge 0:00 to ${clock(review.durationSamples)}. No count-in needed.`,
    };
  };
  const rows = createMemo((): readonly QueuedDance[] => [
    ...saved().map((review) => ({ ...describe(review), status: "saved" as const })),
    ...reviews().map((review) => ({
      ...describe(review),
      status: savingIds().includes(review.reviewId)
        ? ("saving" as const)
        : failedIds().includes(review.reviewId)
          ? ("failed" as const)
          : undefined,
    })),
  ]);
  const current = createMemo(() => reviews().find((item) => item.reviewId === openId()));

  const reference = (review: DanceOperatorReview) =>
    review.reference ? (
      <VideoPlayer
        postId={review.reference.id}
        state={{ playback: "ready", thumbnail: "unavailable" }}
        activation="manual"
        layout="card"
        posterPath={() => ""}
        mint={(_id, signal) =>
          props.producer.playback.reference(
            {
              communityId: review.communityId,
              songKey: review.songKey,
              songRevision: review.songRevision,
              audioSha256: review.audioSha256,
              reference: review.reference,
              offerId: review.offerId,
            },
            signal,
          )
        }
        onAccessLost={deny}
      />
    ) : undefined;
  /** One player per opened dance: a refreshed review must not restart it. */
  const opened = createMemo(() => current()?.reviewId);

  return (
    <Show
      when={!denied()}
      fallback={
        <div data-dance-owner="denied">
          <DancePage title="Queue" onBack={props.onBack}>
            <ErrorState
              page
              tone="calm"
              title="Sign in to review"
              primaryAction={{ label: "Sign in", onClick: props.onSignIn }}
            />
          </DancePage>
        </div>
      }
    >
      <Show
        when={!alreadyReviewed()}
        fallback={<DanceAlreadyReviewed onBack={() => setAlreadyReviewed(false)} />}
      >
        <Show
          when={opened()}
          keyed
          fallback={
            <div data-dance-owner="queue">
              <DancePage title="Queue" onBack={props.onBack}>
                <DanceQueue
                  dances={rows()}
                  state={state()}
                  someGone={someGone()}
                  onRetry={() => void load()}
                  onLoadMore={cursor() ? () => void load(cursor()) : undefined}
                  onOpen={open}
                />
              </DancePage>
            </div>
          }
        >
          {(id) => {
            const first = untrack(current)!;
            // The review leaves the list just before this screen closes.
            const review = () => current() ?? first;
            return (
              <div data-dance-owner="detail">
                <DanceVerdict
                  dance={describe(review())}
                  video={<PrivateRecording mediaId={first.mediaId} />}
                  reference={reference(first)}
                  saving={savingIds().includes(id)}
                  saveFailed={failedIds().includes(id)}
                  onVerdict={(verdict) => void decide(review(), verdict)}
                  onBack={() => show(null)}
                />
              </div>
            );
          }}
        </Show>
      </Show>
    </Show>
  );
}
