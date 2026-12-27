/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { Match, Show, Switch, children, createMemo, useContext } from "solid-js";

import {
  Button,
  IconButton,
  IconCheckCircle,
  IconClock,
  IconX,
  Type,
  buttonVariants,
  cn,
} from "../../../../../../design-system.ts";
import { PostingSteps, postingWords } from "./posting-steps.tsx";
import { liveStatusLocale, liveStatusLocaleAttrs, wordsAttrs } from "../../../../../../live-status-locale.ts";
import { StatusGlyph, WHOLE_PAGE_HEIGHT } from "../../../../../../ui/error-state.tsx";
import { PostKindsContext, PostPageHead } from "../../../../../post-page.tsx";
import { createPhoneLayout } from "../../shell/composing-surface.tsx";
import {
  PendingSongs,
  songWaitText,
} from "./pending-songs.tsx";
import {
  SONG_FAILED_HEADING,
  SONG_ON_HOLD_HEADING,
  songViewHoldText,
  SONG_PAUSED_HEADING,
  SONG_PAUSED_TEXT,
  SONG_POSTED_HEADING,
  SONG_POSTED_TEXT,
  SONG_UNCONFIRMED_HEADING,
  SONG_UNKNOWN_END_TEXT,
  songFailureMessage,
  songOnHold,
  songPaused,
  songSaved,
} from "./song-failure.ts";
import type { SongSubmissionItem } from "./song-submission-store.tsx";

/** The song a page's after-Post state names: who posted it, and which one. */
export interface PostedSongKey {
  readonly accountId: string;
  readonly submissionId: string;
}

/**
 * The posted song to show, if any. It belongs to the account that posted it:
 * under any other account, or none, there is nothing to show. The store's
 * entry wins; the kept last report stands in only for that same song and
 * account once the store has let it go.
 */
export function selectPostedSong(
  key: PostedSongKey | null,
  account: string | undefined,
  items: readonly SongSubmissionItem[],
  last: SongSubmissionItem | null,
): SongSubmissionItem | null {
  if (key === null || account !== key.accountId) return null;
  const current = items.find(
    (item) =>
      item.submissionId === key.submissionId &&
      item.accountId === key.accountId,
  );
  if (current !== undefined) return current;
  return last !== null &&
    last.accountId === key.accountId &&
    last.submissionId === key.submissionId
    ? last
    : null;
}

export interface PostedSongProps {
  /** The song as the store last reported it; kept by the host after the store lets it go. */
  readonly item: SongSubmissionItem;
  readonly onClose: () => void;
  readonly onCheck: (submissionId: string) => void;
  /** Drops the saved copy of a finished song, to edit it or post another. */
  readonly onStartAgain?: () => void;
  readonly onSetAside?: () => void;
  readonly onRetryOriginal?: (submissionId: string) => void;
  readonly onBindOriginal?: (submissionId: string, link: string) => void;
  readonly onDismiss: (submissionId: string) => void;
}

/**
 * What the author sees right after posting a song: one vertically centred
 * state on the same page, not a card in the feed (Paper ruling 14,
 * Flows/Posts/Song 137-140). It follows the same store entry the feed's
 * pending card does, so closing it while the song is still being processed
 * leaves that card in the feed to carry the song from there.
 *
 * From Post until the song is public there is one state: a pause the server
 * clears by itself looks the same as work, and nothing asks the author to
 * check. Paper draws processing, published and failed. The states it does not
 * draw (naming an original song, blocked, ended) keep the pending card's own
 * wording and controls inside this page.
 */
export function PostedSong(props: PostedSongProps): JSX.Element {
  const view = () => props.item.view;
  const words = postingWords();
  const report = () => {
    const current = view();
    if ((current.status === "processing" || current.status === "reconciling") && current.steps?.length &&
        !songSaved(current) && !songPaused(current) && !(current.status === "reconciling" && props.onStartAgain))
      return { steps: current.steps, observedAt: current.observedAt, reason: current.reasonCode };
  };
  const postedDetail = () => {
    const current = view();
    return current.status === "published" && current.karaokePending ? words.karaoke : title();
  };
  const title = () =>
    props.item.title.trim() === "" ? "Untitled song" : props.item.title;
  const drawn = createMemo(() => {
    const status = view().status;
    return (
      status === "processing" ||
      status === "reconciling" ||
      status === "uploading" ||
      status === "published" ||
      status === "processing_failed" ||
      // Never reached here: a held song is reported as failed, marked as held.
      status === "manual_review"
    );
  });

  const body = () => (
    <Show
      when={drawn()}
      fallback={
        <div class="w-full max-w-md">
          <PendingSongs
            items={[props.item]}
            onBindOriginal={props.onBindOriginal}
            onCheck={props.onCheck}
            onDismiss={props.onDismiss}
            onRetryOriginal={props.onRetryOriginal}
          />
        </div>
      }
    >
      <Switch>
        <Match when={view().status === "published"}>
          <SongState mark="done" title={words.posted} detail={postedDetail()} />
        </Match>
        {/* With another song on offer, the feed has not shown this posted one for a minute. */}
        <Match when={songSaved(view()) || (view().status === "reconciling" && props.onStartAgain)}>
          <SongState mark="done" title={SONG_POSTED_HEADING} detail={SONG_POSTED_TEXT} />
        </Match>
        <Match when={songPaused(view())}>
          <SongState mark="paused" title={SONG_PAUSED_HEADING} detail={SONG_PAUSED_TEXT} />
        </Match>
        <Match when={songOnHold(view()) || view().status === "manual_review"}>
          <SongState mark="held" title={SONG_ON_HOLD_HEADING} detail={songViewHoldText(view())} />
        </Match>
        <Match when={view().status === "processing_failed"}>
          <Show
            when={songFailureMessage(view())}
            fallback={<SongState mark="unknown" title={SONG_UNCONFIRMED_HEADING} detail={SONG_UNKNOWN_END_TEXT} />}
          >
            {(reason) => <SongState mark="failed" title={SONG_FAILED_HEADING} detail={reason()} />}
          </Show>
        </Match>
        <Match when={report()}>
          {(current) => <PostingSteps {...current()} slow={props.item.slow} />}
        </Match>
        <Match when={true}>
          <SongState
            mark="waiting"
            title={words.posting}
            detail={props.item.slow ? words.unreachable : songWaitText(view()) ?? words.leave}
          />
        </Match>
      </Switch>
    </Show>
  );

  const action = () => {
    const current = view();
    if (current.status === "published" || (current.status === "processing" && current.postHref))
      // A full page load, as the pending card's link does: the post page is
      // server-rendered for its canonical address.
      return (
        <>
          <a class={cn(buttonVariants({ size: "lg" }), "w-full")} href={current.postHref} rel="external">
            {words.view}
          </a>
          <Show when={current.status === "published" && props.onStartAgain}>
            <Button class="mt-2 w-full" onClick={() => props.onStartAgain?.()} size="lg" type="button" variant="outline">
              Post another song
            </Button>
          </Show>
        </>
      );
    const again = props.onSetAside ?? props.onStartAgain;
    if (!again || (!props.onSetAside && current.status === "processing" && !songSaved(current))) return null;
    // Only a listed reason proves this song can be posted again. Any other
    // leaves this way out, which empties the form.
    const edit = songFailureMessage(current) !== null;
    return (
      <Button class="w-full" onClick={again} size="lg" type="button" variant={edit ? "default" : "outline"}>
        {edit ? "Edit song" : "Post another song"}
      </Button>
    );
  };

  return (
    <div
      class="w-full min-w-0"
      data-posted-song={props.item.submissionId}
      data-posted-song-status={view().status}
    >
      <SongStateFrame action={action()} reserveAction={!!report()} closeLabel={words.close} onClose={props.onClose}>
        {body()}
      </SongStateFrame>
    </div>
  );
}

type SongMark = "waiting" | "done" | "paused" | "held" | "unknown" | "failed";

/** One state of a song: a mark, a heading and one line. */
export function SongState(props: { mark: SongMark; title: string; detail: string }): JSX.Element {
  const glyph = () =>
    ({ waiting: "waiting", held: "recoverable", unknown: "uncertain", failed: "failed" } as const)[
      props.mark as "waiting" | "held" | "unknown" | "failed"
    ];
  return (
    <div
      aria-busy={props.mark === "waiting" ? "true" : undefined}
      class="flex max-w-sm flex-col items-center gap-4 px-4 text-center"
      role={["held", "unknown", "failed"].includes(props.mark) ? "alert" : "status"}
    >
      <Switch>
        <Match when={props.mark === "done"}>
          <IconCheckCircle aria-hidden="true" class="size-14 text-success" />
        </Match>
        <Match when={props.mark === "paused"}>
          <IconClock aria-hidden="true" class="size-14 text-muted-foreground" />
        </Match>
        <Match when={glyph()}>{(kind) => <StatusGlyph kind={kind()} size="page" />}</Match>
      </Switch>
      <div class="flex flex-col items-center gap-1">
        <Type as="h2" variant="h3" {...wordsAttrs(props.title)}>{props.title}</Type>
        <Type class="text-muted-foreground" variant="body" {...wordsAttrs(props.detail)}>{props.detail}</Type>
      </div>
    </div>
  );
}

/** The page around a song's state. On a phone it is full screen, with its button at
 * the bottom; on a computer the mark stands at one height, with its button below.
 * One that takes the whole page stands in its middle. */
export function SongStateFrame(props: {
  closeLabel: string;
  video?: boolean;
  reserveAction?: boolean;
  onClose: () => void;
  /** Files are on their way, so no other kind of post is offered. */
  uploading?: boolean;
  wholePage?: boolean;
  action?: JSX.Element;
  children: JSX.Element;
}): JSX.Element {
  const phone = createPhoneLayout();
  const locale = liveStatusLocale();
  const localeAttrs = liveStatusLocaleAttrs(locale);
  const heading = () => props.video ? postingWords(locale).video : postingWords(locale).song;
  const body = children(() => props.children);
  const action = children(() => props.action);
  const kinds = useContext(PostKindsContext);
  const close = () => (
    <IconButton aria-label={props.closeLabel} data-posted-song-close onClick={() => props.onClose()} type="button" variant="ghost">
      <IconX class="size-5" />
    </IconButton>
  );
  return (
    <Show
      when={phone()}
      fallback={
        <div class="relative mx-auto w-full max-w-[760px]" data-post-page {...localeAttrs}>
          <Show when={!props.uploading && kinds?.overStatus()} fallback={<h1 class="sr-only">{heading()}</h1>}>
            <PostPageHead kind={props.video ? "video" : "song"} />
          </Show>
          <div class="absolute end-0 top-0">{close()}</div>
          <div class={cn("flex flex-col items-center gap-6", props.wholePage ? `[--state-above:2rem] ${WHOLE_PAGE_HEIGHT} justify-center` : "min-h-[28rem] pt-32")}>
            {body()}
            <Show when={action()}>
              <div class="[&>*]:w-auto [&>*]:min-w-32">{action()}</div>
            </Show>
          </div>
        </div>
      }
    >
      <div class={cn("flex min-h-dvh flex-col", props.reserveAction && "h-dvh")} {...localeAttrs}>
        <header class="sticky top-0 z-20 -mx-4 grid min-h-14 grid-cols-[2.75rem_1fr_2.75rem] items-center bg-background px-3 pt-[env(safe-area-inset-top)]">
          {close()}
          <Type as="h1" class="text-center" variant="h3">
            {heading()}
          </Type>
        </header>
        <div class={cn("flex flex-1 items-center justify-center", props.reserveAction ? "min-h-96 py-4" : "py-8")}>
          {body()}
        </div>
        <Show when={action()} fallback={props.reserveAction && (
          <div aria-hidden="true" class="h-[calc(4.8125rem+env(safe-area-inset-bottom))] shrink-0" />
        )}>
          <footer class="sticky bottom-0 z-20 -mx-4 flex flex-col gap-2 border-t border-border-soft bg-background px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-3">
            {action()}
          </footer>
        </Show>
      </div>
    </Show>
  );
}
