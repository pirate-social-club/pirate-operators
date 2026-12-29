import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { publicService } from "../live/member-service.ts";
import type {
  MediaCapability,
  MediaDanceIntent,
  ReadyMedia,
} from "../../../../packages/community-media/contracts.ts";
import type { MediaClient } from "./client.ts";
import { mediaHeldByHost } from "./media-attempt.ts";
import {
  useCommunityVideoFlow,
  type VideoComposerPorts,
} from "./video-flow.ts";
import { PostKindsContext, type PostKind } from "./post-page.tsx";
import { createPhoneLayout } from "./reference/src/features/shell/composing-surface.tsx";
import { VideoComposerSurface } from "./reference/src/features/posts/video-submission/video-composer-surface.tsx";
import {
  TextPostPanel,
  emptyTextPostDraft,
  type TextPostDraft,
} from "./reference/src/features/posts/text-submission/text-post-panel.tsx";
import type { TextSubmissionStore } from "./reference/src/features/posts/text-submission/text-submission-store.tsx";
import { ReleaseStopped } from "./community-song-controller.ts";
import { PostComposer } from "./reference/src/features/posts/post-composer/post-composer.tsx";
import type {
  PostComposerProps,
  SongFlowRuntime,
} from "./reference/src/features/posts/post-composer/types.ts";
import { SONG_NOT_POSTED } from "./reference/src/features/posts/song-submission/song-failure.ts";
import { PostedSong, type PostedSongProps } from "./reference/src/features/posts/song-submission/posted-song.tsx";
import type {
  SongSubmissionHandover,
  SongSubmissionStore,
} from "./reference/src/features/posts/song-submission/song-submission-store.tsx";

export interface TextComposerPort {
  /** Application-owned: keeps delivering after this composer unmounts. */
  readonly owner: TextSubmissionStore;
  readonly capability: MediaCapability;
}
export interface SongComposerPort {
  readonly owner: SongSubmissionStore;
  readonly capability: MediaCapability;
  readonly composer: PostComposerProps & {
    readonly songFlowRuntime: SongFlowRuntime;
  };
  /** Actual coordinator submit/reconciliation; never an optimistic receipt. */
  readonly publish: () => Promise<SongSubmissionHandover>;
  readonly savedSongs?: () => JSX.Element;
  readonly actions?: (submissionId: string) => PostedSongProps["actions"];
  readonly chooseFile: (file: File) => void;
  /** A song is already begun or sent, so Song returns to it. */
  readonly hasSong?: () => boolean;
  /** The song form is up without a file chosen first. */
  readonly opened?: () => void;
  readonly unresolved: () => boolean;
  /** Owned backend-specific composition; defaults to the preserved reference. */
  readonly render?: (events: {
    close(): void;
    publish(): void;
    busy(): boolean;
    error(): string | null;
  }) => JSX.Element;
}
export interface CommunityPostComposerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly community: { readonly id: string; readonly name: string };
  readonly accountId: string;
  readonly client: MediaClient;
  readonly video?: VideoComposerPorts;
  /** Opens the broadcast, which its owner mounts outside this composer. */
  readonly onLive?: () => void;
  readonly text?: TextComposerPort;
  readonly song?: SongComposerPort;
  readonly onMediaReady?: (media: ReadyMedia) => void;
  /** The server has the whole video and is still working on it. */
  readonly onVideoHeld?: (id: string) => void;
  readonly onTextPublished?: (href: string) => void;
  readonly onCloseRefused?: () => void;
  readonly initialMode?: "text" | "song" | "video";
  readonly initialVideo?: {
    readonly song?: { readonly postId: string; readonly communityId?: string };
    readonly danceIntent?: MediaDanceIntent;
  };
  readonly initialSongSubmissionId?: string;
  readonly draftVersion?: number;
  /** Captured host generation, including changes before reactive cleanup. */
  readonly isCurrent?: () => boolean;
}

/** Mount inside the shell-owned CommunityPageShell main column. The actual
 * pinned text panel is the entry; its Song and Video actions enter the actual
 * reusable compositions. Shell owns the adjacent Post action and chrome. */
export function CommunityPostComposer(props: CommunityPostComposerProps) {
  const announced = new Set<string>();
  createEffect(
    () => props.text?.owner.items(),
    (items) => {
      for (const item of items ?? []) {
        if (
          item.accountId === props.accountId &&
          item.communityId === props.community.id &&
          item.status === "published" &&
          item.postHref &&
          !announced.has(item.id)
        ) {
          announced.add(item.id);
          props.onTextPublished?.(item.postHref);
        }
      }
    },
  );
  return (
    <Show
      when={
        props.open &&
        props.accountId &&
        JSON.stringify([
          props.accountId,
          props.community.id,
          props.draftVersion ?? 0,
          props.initialMode ?? "text",
          props.initialVideo ?? null,
        ])
      }
      keyed
    >
      {(_identity: string) => <ComposerSession {...props} />}
    </Show>
  );
}

function ComposerSession(props: CommunityPostComposerProps) {
  const [mode, setMode] = createSignal<"text" | "song" | "video">(
    props.initialMode ?? "text",
  );
  let disposed = false;
  const identity = [props.accountId, props.community.id];
  const current = () =>
    !disposed &&
    identity[0] === props.accountId &&
    identity[1] === props.community.id &&
    props.isCurrent?.() !== false;
  onCleanup(() => {
    disposed = true;
  });
  const [draft, setDraft] = createSignal<TextPostDraft>(emptyTextPostDraft);
  const [submittedSongId, setSubmittedSongId] = createSignal<string>();
  // A plain flag beside the signal: two taps can arrive before the signal
  // has written, and the second must not report a failure.
  let posting = false;
  const [songBusy, setSongBusy] = createSignal(false);
  const [songError, setSongError] = createSignal<string | null>(null);
  const close = () => {
    if (props.song?.unresolved() || songBusy()) {
      props.onCloseRefused?.();
      return;
    }
    props.onOpenChange(false);
  };
  const postText = () => {
    if (
      !props.text?.capability.allowed ||
      !props.accountId ||
      !props.community.id
    )
      return;
    props.text.owner.submit({
      accountId: props.accountId,
      communityId: props.community.id,
      title: draft().title,
      body: draft().body,
      ageGatePolicy: draft().ageGatePolicy,
    });
    // Source flow: delivery belongs to the shell owner; return to the feed now.
    props.onOpenChange(false);
  };
  const postSong = async () => {
    if (posting || !props.song?.capability.allowed) return;
    posting = true;
    setSongBusy(true);
    setSongError(null);
    try {
      const receipt = await props.song.publish();
      if (!current()) return;
      if (
        receipt.accountId !== props.accountId ||
        receipt.communityId !== props.community.id ||
        !("submissionId" in receipt.view) ||
        receipt.view.submissionId !== receipt.submissionId
      )
        throw new Error("Song receipt changed authority");
      props.song.owner.adopt(receipt);
      setSubmittedSongId(receipt.submissionId);
    } catch (failure) {
      if (current() && !(failure instanceof ReleaseStopped))
        setSongError(SONG_NOT_POSTED);
    } finally {
      posting = false;
      if (current()) setSongBusy(false);
    }
  };
  const textAllowed = () => props.text?.capability.allowed === true;
  const songOrVideo = () =>
    props.song?.capability.allowed === true || Boolean(props.video);
  const songOffered = () =>
    props.song?.capability.allowed === true || props.song?.hasSong?.() === true;
  const phone = createPhoneLayout();
  // A computer opens on the song form where text is not taken, under the row of
  // kinds. A phone asks first. Video covers the page, so it is always chosen.
  const kind = createMemo(() =>
    mode() === "text" && !phone() && !textAllowed() && songOffered()
      ? "song"
      : mode(),
  );
  createEffect(
    () => mode() === "text" && kind() === "song",
    (opened) => {
      if (opened) props.song?.opened?.();
    },
  );
  const kinds = {
    available: () => {
      const all: (PostKind | false)[] = [
        textAllowed() && "text",
        songOffered() && "song",
        Boolean(props.video) && "video",
        Boolean(props.onLive) && "live",
      ];
      return all.filter((entry) => entry !== false);
    },
    choose: (next: PostKind) => {
      if (next === "live") return props.onLive?.();
      if (next === "song") props.song?.opened?.();
      setMode(next);
      // The row is drawn again with the chosen form; the keyboard stays on it.
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`[data-post-kind="${next}"]`)?.focus(),
      );
    },
    overStatus: () => Boolean(props.onLive),
  };
  // A live host's New post stays up even when a restored song turns out to be
  // sent already; Song is how they get to it.
  const postedSong = () =>
    kind() !== "song" && props.onLive
      ? undefined
      : props.song?.owner
          .items()
          .find(
            (item) =>
              item.submissionId ===
                (submittedSongId() ?? props.initialSongSubmissionId) &&
              item.accountId === props.accountId &&
              item.communityId === props.community.id,
          );
  return (
    <PostKindsContext value={kinds}>
      <Show when={kind() === "song"}>{props.song?.savedSongs?.()}</Show>
      <Show
        when={postedSong()}
        fallback={
          <Show
            when={kind() === "video" && props.video}
            fallback={
              <Show
                when={kind() === "song" && props.song}
                fallback={
                  <TextPostPanel
                    draft={draft()}
                    onDraftChange={setDraft}
                    onClose={close}
                    onPost={postText}
                    unavailable={
                      !props.accountId
                        ? "Choose your active community profile before posting."
                        : !textAllowed() && !songOrVideo() && !props.onLive
                          ? "Not available here."
                          : undefined
                    }
                    textUnavailable={!textAllowed() && (songOrVideo() || Boolean(props.onLive))}
                    onLive={props.onLive}
                    onSong={
                      props.song?.capability.allowed
                        ? (file) => {
                            props.song!.chooseFile(file);
                            setMode("song");
                          }
                        : undefined
                    }
                    onResumeSong={props.song?.hasSong?.() ? () => setMode("song") : undefined}
                    onVideo={props.video ? () => setMode("video") : undefined}
                  />
                }
              >
                {(port) => (
                  <Show
                    when={port().render}
                    fallback={
                      <PostComposer
                        {...port().composer}
                        presentation="inline"
                        attachmentBarPlacement="inline"
                        availableCapabilities={["song"]}
                        canCreateSongPost={port().capability.allowed}
                        onClose={close}
                        validateDraftBeforeSubmit
                        submit={{
                          ...port().composer.submit,
                          label: "Post",
                          disabled:
                            songBusy() ||
                            !port().capability.allowed ||
                            port().composer.submit?.disabled,
                          loading: songBusy() || port().composer.submit?.loading,
                          error: songError() ?? port().composer.submit?.error,
                          onSubmit: () => {
                            void postSong();
                          },
                        }}
                      />
                    }
                  >
                    {(render) =>
                      render()({
                        close,
                        publish: () => {
                          void postSong();
                        },
                        busy: songBusy,
                        error: songError,
                      })
                    }
                  </Show>
                )}
              </Show>
            }
          >
            {(ports) => (
              <CommunityVideoSession {...props} video={ports()} onExit={close} />
            )}
          </Show>
        }
      >
        {(item) => (
          <PostedSong
            item={item()}
            onClose={close}
            onCheck={props.song!.owner.check}
            actions={props.song?.actions?.(item().submissionId)}
            onBindOriginal={props.song!.owner.bindOriginal}
            onRetryOriginal={props.song!.owner.retryOriginal}
            onDismiss={(id) => {
              props.song!.owner.dismiss(id);
              close();
            }}
          />
        )}
      </Show>
    </PostKindsContext>
  );
}

function CommunityVideoSession(
  props: CommunityPostComposerProps & {
    video: VideoComposerPorts;
    onExit: () => void;
  },
) {
  const flow = useCommunityVideoFlow({
    accountId: props.accountId,
    communityId: props.community.id,
    client: props.client,
    ports: props.video,
    danceIntent: props.initialVideo?.danceIntent,
    onExit: props.onExit,
    onMediaReady: props.onMediaReady,
  });
  createEffect(
    () => {
      const record = flow.record();
      return mediaHeldByHost(record) && record?.status?.state !== "ready"
        ? record?.status?.id
        : undefined;
    },
    (id) => {
      if (id) props.onVideoHeld?.(id);
    },
  );
  // The picker and the selected excerpt own separate lifetimes. Use the
  // verified song for mobile previews and on a named page, including playback
  // on the review page.
  const ports = props.video;
  const verifiedPlayback = flow.mobile || Boolean(publicService);
  const readSong: VideoComposerPorts["songReader"] = async (request, signal) => {
    if (verifiedPlayback && signal && ports.readMobileSong) {
      return ports.readMobileSong(request, signal);
    }
    const song = await ports.songReader(request, signal);
    if (!song.audioUrl.startsWith("https:")) return song;
    if (!verifiedPlayback || !signal)
      return {
        ...song,
        // Only the drawing needs the whole file; playback streams without it.
        readBytes: async (reading) => {
          const source = await ports.prepareGuideSource(song.postId, reading);
          source.release();
          return source.blob;
        },
      };
    signal.throwIfAborted();
    const source = await ports.prepareGuideSource(song.postId, signal);
    if (signal.aborted) {
      source.release();
      signal.throwIfAborted();
    }
    signal.addEventListener("abort", source.release, { once: true });
    return { ...song, audioUrl: source.url, readBytes: async () => source.blob };
  };
  return (
    <VideoComposerSurface
      flow={flow}
      communityId={props.community.id}
      onExit={props.onExit}
      songReader={readSong}
      songPicker={props.video.songPicker}
      initialSong={props.initialVideo?.song}
      createGuideAudio={props.video.device?.createGuideAudio}
    />
  );
}

export { createTextSubmissionStore } from "./reference/src/features/posts/text-submission/text-submission-store.tsx";
export { createSongSubmissionStore } from "./reference/src/features/posts/song-submission/song-submission-store.tsx";
export { PendingSongs } from "./reference/src/features/posts/song-submission/pending-songs.tsx";
export { PostedSong } from "./reference/src/features/posts/song-submission/posted-song.tsx";
