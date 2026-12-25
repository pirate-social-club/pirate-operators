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
import { accountRestrictedSentence, isAccountRestricted, isCheckingAccountRestricted } from "../live/account-restricted.ts";
import { wordsAttrs } from "../live-status-locale.ts";
import { privateAccessLost } from "./client.ts";
import { DancePage } from "./dance-page.tsx";
import { PrivateRecording } from "./private-recording.tsx";
import type { createProductionDanceProducer } from "./production.tsx";
import { VideoPlayer } from "./source/platform/video-player.tsx";
import type { DanceReferenceChoice } from "./source/ports.ts";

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
  const [cursor, setCursor] = createSignal<string | null>(null);
  const [state, setState] = createSignal<"ready" | "loading" | "failed">("loading");
  const [more, setMore] = createSignal<"reading" | "failed" | null>(null);
  const [someGone, setSomeGone] = createSignal(false);
  const [ownWaits, setOwnWaits] = createSignal(false);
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
  /** Sent, but the answer didn't say whether the decision was stored. */
  const unanswered = new Map<string, DanceOperatorReview>();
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
  let disposed = false;
  const deny = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    listing?.abort();
    show(null);
    setReviews([]);
    setSongs({});
    setAlreadyReviewed(false);
    setDenied(true);
    if (props.producer.deniedStatus?.() === 403 && props.producer.checkRestricted)
      void props.producer.checkRestricted().then((blocked) => { if (!disposed && !blocked) props.onAccessLost(); });
    else props.onAccessLost();
  };
  const unsubscribe = props.producer.account.subscribe(deny);
  onCleanup(() => {
    disposed = true;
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

  async function load(after: string | null = null) {
    if (lifetime.signal.aborted) return;
    listing?.abort();
    const request = (listing = new AbortController());
    setMore(after ? "reading" : null);
    if (!after) setState("loading");
    try {
      const page: DanceOperatorQueue = await props.producer.queue(after, request.signal);
      if (request.signal.aborted) return;
      const items = page.items.filter((item) => !settled.has(item.reviewId));
      setReviews((current) => (after ? [...current, ...items] : items));
      setCursor(page.cursor);
      setSomeGone((gone) =>
        (!!after && gone) || Object.keys(page.skipped.reasons).some((reason) => GONE.has(reason)));
      setOwnWaits((own) =>
        (!!after && own) || !!page.skipped.reasons.dance_self_review_forbidden);
      setState("ready");
      setMore(null);
      void nameSongs(items);
    } catch (error) {
      if (request.signal.aborted) return;
      if (privateAccessLost(error)) deny();
      // What is listed stays, and the button asks for the same page again.
      else if (after) setMore("failed");
      else setState("failed");
    }
  }

  function remove(id: string) {
    settled.add(id);
    unanswered.delete(id);
    setReviews((items) => items.filter((item) => item.reviewId !== id));
    setFailedIds(without(id));
  }
  /** Decided for good, though its publication may still be running. */
  function stored(review: DanceOperatorReview) {
    remove(review.reviewId);
    if (shown === review.reviewId) show(null);
  }
  /** It needs no decision any more: ours was stored, someone else decided
   * first, or its recording is gone. */
  function closed(id: string, code: string) {
    const sent = unanswered.get(id);
    if (sent && code === "dance_review_unavailable") {
      stored(sent);
      return;
    }
    if (!DECIDED.has(code) && !GONE.has(code)) return;
    remove(id);
    if (GONE.has(code)) setSomeGone(true);
    if (shown === id) {
      if (DECIDED.has(code)) setAlreadyReviewed(true);
      show(null);
    }
  }

  /** The server's own word on whether this dance still needs a decision. */
  async function read(id: string, signal: AbortSignal) {
    try {
      const fresh = await props.producer.operatorReview(id, signal);
      if (signal.aborted) return;
      unanswered.delete(id);
      setReviews((items) => items.map((item) => (item.reviewId === id ? fresh : item)));
    } catch (error) {
      if (signal.aborted) return;
      if (privateAccessLost(error)) deny();
      else closed(id, codeOf(error));
    }
  }
  function refresh(id: string) {
    refreshing?.abort();
    refreshing = new AbortController();
    return read(id, refreshing.signal);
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
      // An earlier choice may be stored. Find out before sending another.
      if (unanswered.has(id)) {
        await read(id, lifetime.signal);
        if (lifetime.signal.aborted || settled.has(id)) return;
        if (unanswered.has(id)) {
          setFailedIds(including(id));
          return;
        }
      }
      await props.producer.decide(
        id, review.revision, verdict, disclosure, lifetime.signal, commandId,
      );
      if (lifetime.signal.aborted) return;
      commands.delete(key);
      remove(id);
      if (shown === id) show(null);
    } catch (error) {
      if (lifetime.signal.aborted) return;
      if (privateAccessLost(error)) return deny();
      const code = codeOf(error);
      if (DECIDED.has(code)) return closed(id, code);
      // The server stores a decision before it publishes it, so any other error
      // can follow a stored one. Only a conflict is known to come before.
      if (code !== "dance_revision_conflict") unanswered.set(id, review);
      await read(id, lifetime.signal);
      if (!lifetime.signal.aborted && !settled.has(id)) setFailedIds(including(id));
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
  const rows = createMemo((): readonly QueuedDance[] =>
    reviews().map((review) => ({
      ...describe(review),
      failed: failedIds().includes(review.reviewId),
    })));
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
            {isCheckingAccountRestricted() ? null : (
              <ErrorState
                page="whole"
                tone="calm"
                title={isAccountRestricted() ? accountRestrictedSentence() : "Sign in to review"}
                {...(isAccountRestricted() ? wordsAttrs(accountRestrictedSentence()) : {})}
                primaryAction={isAccountRestricted() ? undefined : { label: "Sign in", onClick: props.onSignIn }}
              />
            )}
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
                  ownWaits={ownWaits()}
                  onRetry={() => void load()}
                  loadingMore={more() === "reading"}
                  moreFailed={more() === "failed"}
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
            const [loaded, setLoaded] = createSignal(false);
            return (
              <div data-dance-owner="detail">
                <DanceVerdict
                  dance={describe(review())}
                  video={<PrivateRecording src={props.producer.recordingUrl(first.mediaId)} onLoaded={setLoaded} />}
                  videoLoaded={loaded()}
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
