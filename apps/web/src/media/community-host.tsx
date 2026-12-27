import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  CommunityPostComposer,
  type SongComposerPort,
} from "./community-post-composer.tsx";
import {
  CommunitySongComposer,
  type SavedSong,
} from "./community-ui/post-composer.tsx";
import { ErrorState } from "../ui/error-state.tsx";
import { wordsAttrs } from "../live-status-locale.ts";
import type { PostComposerProps } from "./reference/src/features/posts/post-composer/types.ts";
import {
  acceptsCover,
  songCapability,
  type CommunityHostContext,
} from "./community-contracts.ts";
import { readSongFile } from "./community-song-cover.ts";
import {
  RUNNING_PHASES,
  songFailureSentence,
  songHoldText,
  songSavedOnServer,
} from "./reference/src/features/posts/song-submission/song-failure.ts";
import { mediaClient } from "./client.ts";
import { createBrowserMediaStorage } from "./community-browser-storage.ts";
import { communityHttp } from "./community-http.ts";
import { createCommunityVideoPorts } from "./community-video-ports.ts";
import {
  createCommunityComposerScope,
  type CommunityComposerScope,
} from "./community-composer-scope.ts";
import type { CommunityComposerRuntime } from "./community-composer-runtime.ts";
import type { VideoComposerPorts } from "./video-flow.ts";
import type { MediaDanceIntent } from "../../../../packages/community-media/contracts.ts";
export type { CommunityHostContext } from "./community-contracts.ts";

export interface ComposerUnavailableState {
  readonly tone: "blocked" | "retryable" | "calm";
  readonly title: string;
  readonly description: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly actionDisabled?: boolean;
}

interface ViewProps {
  open: boolean;
  /** Disposable or capability-gated ordinary video mount. */
  video?: VideoComposerPorts;
  videoEnabled?: boolean;
  initialVideo?: {
    readonly song?: { readonly postId: string; readonly communityId?: string };
    readonly danceIntent?: MediaDanceIntent;
  };
  onMediaPosted?: () => void;
  /** The live host chose to go live. The owner mounts the broadcast. */
  onLive?: () => void;
  onOpenChange(open: boolean): void;
  onCloseRefused?: () => void;
  /** Route-level bootstrap or profile failure when the community host is unavailable. */
  unavailable?: () => ComposerUnavailableState | null;
}
export type CommunityComposerHostProps = ViewProps &
  (
    | { scope: CommunityComposerScope; current?: never; refreshFeed?: never }
    /** Compatibility for an independently mounted host/test. Application entry
     * must construct and pass its one persistent scope instead. */
    | {
        scope?: undefined;
        current(): CommunityHostContext | null;
        refreshFeed(): Promise<void>;
      }
  );
export function CommunityComposerHost(props: CommunityComposerHostProps) {
  // Construction is outside all tracked prop getters/render callbacks.
  const scope =
    props.scope ??
    createCommunityComposerScope({
      current: props.current!,
      refreshFeed: props.refreshFeed!,
    });
  return (
    <Show when={props.open}>
      <Show
        when={scope.runtime()}
        keyed
        fallback={
          <Show
            when={scope.loading()}
            fallback={
              <Show
                when={props.unavailable?.()}
                fallback={
                  <div class="mx-auto max-w-xl px-5 py-8 [--state-above:2rem] [--state-below:3.5rem] md:[--state-above:4rem]">
                    <ErrorState
                      page="whole"
                      error
                      headingLevel="h1"
                      tone="blocked"
                      title="Couldn’t load this page"
                      description={scope.status() ?? undefined}
                    />
                  </div>
                }
              >
                {(failure) => (
                  <div class="mx-auto max-w-xl px-5 py-8 [--state-above:2rem] [--state-below:3.5rem] md:[--state-above:4rem]">
                    <ErrorState
                      page="whole"
                      error={failure().tone !== "calm"}
                      headingLevel="h1"
                      tone={failure().tone}
                      title={failure().title}
                      description={failure().description || undefined}
                      {...wordsAttrs(failure().title)}
                      primaryAction={
                        failure().actionLabel && failure().onAction
                          ? {
                              label: failure().actionLabel!,
                              onClick: failure().onAction,
                              disabled: failure().actionDisabled,
                            }
                          : undefined
                      }
                    />
                  </div>
                )}
              </Show>
            }
          >
            <div class="px-5 py-8" role="status">
              <p class="text-sm text-muted-foreground">{scope.status()}</p>
            </div>
          </Show>
        }
      >
        {(runtime) => (
          <Show
            when={!runtime.fault()}
            fallback={
              <div class="mx-auto max-w-xl px-5 py-8 [--state-above:2rem] [--state-below:3.5rem] md:[--state-above:4rem]">
                <ErrorState
                  page="whole"
                  error
                  headingLevel="h1"
                  tone="blocked"
                  title="Can’t continue posting"
                  description={runtime.fault()!}
                />
              </div>
            }
          >
            <CommunityHostView {...props} runtime={runtime} />
          </Show>
        )}
      </Show>
    </Show>
  );
}

function CommunityHostView(
  props: ViewProps & { runtime: CommunityComposerRuntime },
) {
  const r = props.runtime,
    owner = r.owner;
  const context = owner.current;
  const lease = r.acquireView();
  onCleanup(lease.close);
  // Post also waits while a recording chosen on New post is still being read:
  // its picture and title are not in the song yet. Only while that file is still
  // the song's recording, so a read that never ends does not trap the form.
  const [reading, setReading] = createSignal<File | null>(null, {
    ownedWrite: true,
  });
  const readingSong = () =>
    reading() !== null && reading() === r.song().primaryAudioUpload;
  const capability = () =>
    r.active()
      ? songCapability(owner.current)
      : {
          allowed: false,
          reason: "Sign in again to continue.",
        };
  const policy = () =>
    r.record()?.body.acceptedPolicy ??
    (r.active()
      ? owner.current.capabilities.policyVersion
      : context.capabilities.policyVersion);
  const issue = () => (!capability().allowed ? capability().reason : "");
  /** What the form holds, as the controller takes it. */
  const input = () => ({
    title: r.song().title ?? "",
    artist: r.song().artist,
    lyrics: r.lyrics(),
    // A saved song keeps the language it was saved with.
    language: r.record()?.body.language ?? owner.current.language,
    file: r.song().primaryAudioUpload!,
    instrumental: r.song().instrumentalAudioUpload!,
    vocals: r.song().vocalAudioUpload!,
    cover: acceptsCover(policy()) ? r.song().coverUpload : null,
    coverSource: r.song().coverSource,
    // Every song can be used in members' videos and dances; there is no
    // setting to choose. A draft saved before this change keeps its saved
    // terms, because the controller refuses to resume a saved release whose
    // body would change.
    allowsDerivatives: r.record()?.body.terms?.allowsDerivatives ?? true,
  });
  const flow = {
    get prepared() {
      return (
        !!r.record()?.master &&
        !!r.record()?.stems.instrumental &&
        !!r.record()?.stems.vocals &&
        r.record()?.cover?.stored !== false &&
        r.record()?.artist?.stored !== false
      );
    },
    get retained() {
      return !!r.record();
    },
    get locked() {
      return r.busy() || !!r.record()?.jobId;
    },
    get uploading() {
      return r.uploading();
    },
    get uploadProgress() {
      return r.uploadProgress();
    },
    get onStopUpload() {
      // Once the publish request has left there is nothing to stop.
      return r.publishing()
        ? undefined
        : () => {
            r.stopUpload();
          };
    },
    get audioPrepared() {
      return !!r.record()?.master;
    },
    get stems() {
      return {
        instrumental: !!r.record()?.stems.instrumental,
        vocals: !!r.record()?.stems.vocals,
      };
    },
    get pendingStems() {
      return {
        instrumental: !!r.record() && !r.record()?.stems.instrumental,
        vocals: !!r.record() && !r.record()?.stems.vocals,
      };
    },
    prepare: async () => {
      if (!lease.active()) return false;
      try {
        await r.prepare(input());
        return lease.active();
      } catch {
        return false;
      }
    },
  };
  const composer: PostComposerProps & { songFlowRuntime: typeof flow } = {
    mode: "song",
    presentation: "inline",
    attachmentBarPlacement: "inline",
    availableCapabilities: ["song"],
    get canCreateSongPost() {
      return capability().allowed;
    },
    get song() {
      return r.song();
    },
    onSongChange: (next) => {
      if (lease.active()) r.setSong(next);
    },
    get titleValue() {
      return r.song().title ?? "";
    },
    get lyricsValue() {
      return r.lyrics();
    },
    onLyricsValueChange: (next) => {
      if (lease.active()) r.setLyrics(next);
    },
    songFlowRuntime: flow,
    get submit() {
      return {
        label: "Post",
        disabled: r.busy() || !!issue() || readingSong(),
        loading: r.busy(),
        error: r.error(),
      };
    },
  };
  // The job can be published before the feed shows the song. The page still says
  // it is publishing then, so another song is not offered for the first minute.
  // The feed can also have dropped the song for good; that must not block posting.
  const selectedItem = () => r.items().find(item => item.submissionId === r.selectedId());
  const reconciling = () => selectedItem()?.view.status === "reconciling";
  const waitMs = 60_000;
  const [reconcileTimedOut, setReconcileTimedOut] = createSignal(false, {
    ownedWrite: true,
  });
  const waitingForFeed = createMemo(
    () => reconciling() && r.record()?.job?.phase === "published",
  );
  createEffect(
    () => waitingForFeed(),
    (waiting) => {
      setReconcileTimedOut(false);
      if (!waiting) return;
      const timer = setTimeout(() => setReconcileTimedOut(true), waitMs);
      return () => clearTimeout(timer);
    },
  );
  // A failed or held snapshot without a current job answer is not a
  // confirmed refusal. A stalled job can be set aside, never retired here.
  // Ignore observation times: another identical poll is not progress.
  const stalledAt = createMemo(() => {
    const draft = r.record(), job = draft?.job, view = selectedItem()?.view;
    if (!draft?.jobId || draft.submissionId !== r.selectedId() ||
        (view?.status !== "reconciling" && view?.status !== "processing") ||
        job?.phase === "published" || (job && songSavedOnServer(job))) return;
    if (view.status === "processing" && !selectedItem()?.slow && job && job.phase !== "uncertain" &&
        RUNNING_PHASES.includes(job.phase)) return;
    return JSON.stringify([draft.jobId, job?.phase, job?.catalog?.state, job?.catalog?.stage, job?.progress?.completed,
      job?.steps?.map(step => [step.key, step.state])]);
  });
  const [stalled, setStalled] = createSignal<string | undefined>(undefined, { ownedWrite: true });
  createEffect(
    () => stalledAt(),
    (progress) => {
      setStalled(undefined);
      if (!progress) return;
      const timer = setTimeout(() => setStalled(progress), waitMs);
      return () => clearTimeout(timer);
    },
  );
  /** The list has the song. That can be before its job has ended. */
  const listed = () => {
    const id = r.record()?.submissionId;
    return !!id && r.items().find((item) => item.submissionId === id)?.view.status === "published";
  };
  /** The saved copy, when the job has ended one way or the other. */
  const finished = () => {
    const saved = r.record();
    return (
      (!reconciling() || reconcileTimedOut()) &&
      !!saved?.job &&
      (listed() || ["held", "failed", "published"].includes(saved.job.phase)) &&
      !saved.pending &&
      capability().allowed
    );
  };
  /** On the chain and not listed yet: the saved copy has nothing left to do. */
  const onChain = () => {
    const job = r.record()?.job;
    return !!job && !(job.steps && waitingForFeed() && !reconcileTimedOut()) &&
      songSavedOnServer(job) && capability().allowed;
  };
  /** Posted and not seen in the list yet: it says so, whatever the job does next. */
  const awaitingList = () => {
    const draft = r.record();
    return (
      draft?.job?.posted === true && !listed()
    );
  };
  const startAgain = () => {
    void r.closeSaved().catch(() => {});
  };
  /** Where the saved copy stands, for the form's footer. */
  const saved = (): SavedSong | undefined => {
    const draft = r.record();
    if (!draft) return undefined;
    if (finished() && !awaitingList())
      return {
        kind: "finished",
        published: listed() || draft.job!.phase === "published",
        held: draft.job!.phase === "held" ? songHoldText(draft.job!.errorCode) : null,
        reason: songFailureSentence(draft.job!.errorCode),
        startAgain,
      };
    if (onChain()) return { kind: "saved", startAgain };
    // The server has it: the song's own screen says where it is.
    if (draft.jobId) return undefined;
    if (draft.pending === "seal") return { kind: "unconfirmed", another: r.another };
    return { kind: "unposted", failed: r.postFailed(), startAgain };
  };
  const port: SongComposerPort = {
    owner: r.observer,
    get capability() {
      return capability();
    },
    composer,
    hasSong: () =>
      !!r.record() || r.drafting() || r.items().some((item) => item.submissionId === r.selectedId()),
    chooseFile: (file) => {
      chose = true;
      if (r.record()) {
        r.setError(
          "Finish your saved song, or edit it.",
        );
        return;
      }
      // Choosing the recording again keeps everything else already filled in.
      const before = r.song(),
        kept = before.title?.trim(),
        title = kept ? before.title! : file.name.replace(/\.mp3$/i, "");
      r.setSong({
        ...before,
        primaryAudioUpload: file,
        primaryAudioLabel: file.name,
        title,
        // A cover that came out of the old recording goes with it.
        ...(before.coverSource === "embedded"
          ? { coverUpload: null, coverLabel: undefined, coverSource: undefined }
          : {}),
      });
      // Then what the recording says about itself, unless the author already
      // said otherwise.
      setReading(file);
      void readSongFile(file)
        .then((tags) => {
          const song = r.song();
          if (
            !lease.active() ||
            r.record() ||
            song.primaryAudioUpload !== file
          )
            return;
          r.setSong({
            ...song,
            title: !kept && song.title === title ? tags.title : song.title,
            artist: song.artist?.trim() || tags.artist,
            ...(song.coverSource === "upload"
              ? {}
              : {
                  coverUpload: tags.cover,
                  coverLabel: tags.cover?.name,
                  coverSource: tags.cover ? ("embedded" as const) : undefined,
                }),
          });
        })
        .catch(() => {})
        .finally(() => setReading((current) => (current === file ? null : current)));
    },
    opened: () => {
      chose = true;
    },
    unresolved: () => r.busy(), // The close callback pauses; it never discards this obligation.
    publish: () => r.post(input()),
    setAside: (submissionId) =>
      submissionId === r.record()?.submissionId && stalled() && stalled() === stalledAt() && capability().allowed
        ? r.another : undefined,
    startAgain: (submissionId) => {
      if (r.record()?.submissionId !== submissionId) return;
      const view = r.items().find(item => item.submissionId === submissionId)?.view;
      if (view?.status === "published") {
        // Feed proof can give a link without a final job receipt.
        const job = r.record()?.job;
        return job?.posted || job?.phase === "published" ? undefined : r.another;
      }
      if (view?.status === "processing_failed" && view.reasonCode === "publication_job_not_found")
        return r.another;
      if (finished() || onChain()) return startAgain;
    },
    render: (events) => (
      <CommunitySongComposer
        {...composer}
        saved={saved()}
        onClose={events.close}
        release={{
          authorized: () => capability().allowed,
          policy,
          issue,
        }}
        submit={{
          get disabled() {
            return composer.submit?.disabled || events.busy();
          },
          get loading() {
            return r.busy() || events.busy();
          },
          get error() {
            return r.error() ?? events.error();
          },
          label: "Post",
          onSubmit: events.publish,
        }}
      />
    ),
  };
  // Only the community's designated host sees Live; the service enforces it.
  const liveHost = () => r.active() && owner.current.session.liveHost === true;
  const close = (open: boolean) => {
    const current = lease.active();
    if (!open) {
      lease.close();
      if (current) props.onMediaPosted?.();
    }
    if (current) props.onOpenChange(open);
  };
  // Edit song and Post another stay on the form they were pressed on, and a
  // song's Status button opens that song.
  const openedAt = untrack(() => r.draftVersion());
  const asked = r.takeStatusRequest();
  // Otherwise a live host always starts at New post, where Song returns to a
  // draft. Anyone else finds a draft on the song form. Choosing a recording
  // here must not remount that form, so only a copy restored from the browser
  // moves the view afterwards.
  let chose = false;
  const [onSong, setOnSong] = createSignal(
    untrack(() => !!r.record() || !!r.selectedId() || r.drafting()),
    { ownedWrite: true },
  );
  createEffect(
    () => !!r.record() || !!r.selectedId() || r.editing(),
    (restored) => {
      if (restored && !chose) setOnSong(true);
    },
  );
  const client = mediaClient(
    () => {
      owner.assert();
      return owner.current.session.csrf;
    },
    undefined,
    { signal: owner.signal },
  );
  const video =
    props.video ??
    (props.videoEnabled
      ? createCommunityVideoPorts({
          owner,
          http: communityHttp(owner),
          media: client,
          storage: createBrowserMediaStorage({
            accountId: owner.accountId,
            communityId: owner.communityId,
            signal: owner.signal,
          }),
        }).ports
      : undefined);
  return (
    <CommunityPostComposer
      open={props.open}
      onOpenChange={close}
      community={context.community}
      accountId={owner.accountId}
      client={client}
      song={port}
      video={video}
      onLive={liveHost() ? props.onLive : undefined}
      initialMode={
        video && props.initialVideo
          ? "video"
          : asked || r.draftVersion() !== openedAt
            ? "song"
            : (props.onLive && liveHost()) || (video && !onSong())
              ? "text"
              : "song"
      }
      initialVideo={props.initialVideo}
      isCurrent={lease.active}
      initialSongSubmissionId={r.selectedId()}
      draftVersion={r.draftVersion()}
      onCloseRefused={() => {
        const current = lease.active();
        lease.close();
        if (current) props.onOpenChange(false);
      }}
    />
  );
}
