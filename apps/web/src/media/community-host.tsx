import { createSignal, onCleanup, Show } from "solid-js";
import {
  CommunityPostComposer,
  type SongComposerPort,
} from "./community-post-composer.tsx";
import { CommunitySongComposer } from "./community-ui/post-composer.tsx";
import { PendingSongs } from "./reference/src/features/posts/song-submission/pending-songs.tsx";
import { Button } from "../design-system.ts";
import { ErrorState } from "../ui/error-state.tsx";
import type { PostComposerProps } from "./reference/src/features/posts/post-composer/types.ts";
import {
  acceptsCover,
  songCapability,
  type CommunityHostContext,
} from "./community-contracts.ts";
import { readSongFile } from "./community-song-cover.ts";
import { mediaClient } from "./client.ts";
import { LiveBroadcastFlow } from "./live-broadcast.tsx";
import { browserLivePorts } from "./live-host-ports.ts";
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
  readonly tone: "blocked" | "retryable";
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
                  <div class="mx-auto max-w-xl px-5 py-8">
                    <ErrorState
                      error
                      headingLevel="h1"
                      tone="blocked"
                      title="Can’t open composer"
                      description={scope.status() ?? undefined}
                    />
                  </div>
                }
              >
                {(failure) => (
                  <div class="mx-auto max-w-xl px-5 py-8">
                    <ErrorState
                      error
                      headingLevel="h1"
                      tone={failure().tone}
                      title={failure().title}
                      description={failure().description}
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
              <div class="mx-auto max-w-xl px-5 py-8">
                <ErrorState
                  error
                  headingLevel="h1"
                  tone="blocked"
                  title="Can’t continue this release"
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

/** Original card composition; no fake pending counter or public feed receipt.
 * Each action remains owned by the application scope, never by this view. */
export function CommunityPendingSongs(props: {
  scope: CommunityComposerScope;
  onOpenStatus(submissionId: string): void;
}) {
  return (
    <PendingSongs
      items={props.scope.items()}
      onCheck={props.scope.check}
      onRetry={props.scope.retry}
      onDismiss={props.scope.dismiss}
      onOpenStatus={(id) => {
        if (props.scope.openStatus(id)) props.onOpenStatus(id);
      }}
    />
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
  const capability = () =>
    r.active()
      ? songCapability(owner.current)
      : {
          allowed: false,
          reason: "Reconnect your private community profile before continuing.",
        };
  const policy = () =>
    r.record()?.body.acceptedPolicy ??
    (r.active()
      ? owner.current.capabilities.policyVersion
      : context.capabilities.policyVersion);
  const issue = () => (!capability().allowed ? capability().reason : "");
  const flow = {
    get prepared() {
      return (
        !!r.record()?.master &&
        !!r.record()?.stems.instrumental &&
        !!r.record()?.stems.vocals &&
        r.record()?.cover?.stored !== false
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
    onStopUpload: () => {
      r.stopUpload();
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
        await r.prepare({
          title: r.song().title ?? "",
          lyrics: r.lyrics(),
          language: owner.current.language,
          file: r.song().primaryAudioUpload!,
          instrumental: r.song().instrumentalAudioUpload!,
          vocals: r.song().vocalAudioUpload!,
          cover: acceptsCover(policy()) ? r.song().coverUpload : null,
          // Every song can be used in members' videos and dances; there is
          // no setting to choose. A draft saved before this change keeps its
          // saved terms, because the controller refuses to resume a saved
          // release whose body would change.
          allowsDerivatives: r.record()?.body.terms?.allowsDerivatives ?? true,
        });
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
    get initialSongStep() {
      return flow.prepared ? 2 : 1;
    },
    get submit() {
      return {
        label: "Post",
        disabled: r.busy() || !flow.prepared || !!issue(),
        loading: r.busy(),
        error: r.error(),
      };
    },
  };
  const port: SongComposerPort = {
    owner: r.observer,
    get capability() {
      return capability();
    },
    composer,
    chooseFile: (file) => {
      if (r.record()) {
        r.setError(
          "Continue the saved release before choosing another recording.",
        );
        return;
      }
      const title = file.name.replace(/\.mp3$/i, "");
      r.setSong({
        primaryAudioUpload: file,
        primaryAudioLabel: file.name,
        title,
      });
      // Then what the recording says about itself, unless the author already
      // said otherwise.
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
            title: song.title === title ? tags.title : song.title,
            ...(song.coverSource === "upload"
              ? {}
              : {
                  coverUpload: tags.cover,
                  coverLabel: tags.cover?.name,
                  coverSource: tags.cover ? ("embedded" as const) : undefined,
                }),
          });
        })
        .catch(() => {});
    },
    unresolved: () => r.busy(), // The close callback pauses; it never discards this obligation.
    publish: r.publish,
    resume: (id) => {
      void r.resume(id).catch(() => {});
    },
    resuming: () => r.busy(),
    resumeError: () => r.error(),
    render: (events) => (
      <CommunitySongComposer
        {...composer}
        onClose={events.close}
        release={{
          authorized: () => capability().allowed,
          policy,
          language: () =>
            r.record()?.body.language ??
            (r.active() ? owner.current.language : context.language),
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
            return events.error() ?? r.error();
          },
          label: "Post",
          onSubmit: events.publish,
        }}
      />
    ),
  };
  const [liveOpen, setLiveOpen] = createSignal(false);
  const livePorts = () =>
    browserLivePorts(() => {
      owner.assert();
      return owner.current.session.csrf;
    });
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
  const showingPostedSong = () => {
    const id = r.selectedId();
    return Boolean(
      id && r.items().some((item) => item.submissionId === id),
    );
  };
  const showFallbackResume = () =>
    !showingPostedSong() &&
    r.record()?.job?.phase === "uncertain" &&
    r.record()?.job?.resumable === true;
  const showStartAnother = () =>
    Boolean(
      r.record()?.job &&
        ["held", "failed", "published"].includes(r.record()!.job!.phase) &&
        !r.record()?.pending &&
        capability().allowed,
    );
  const client = mediaClient(() => {
    owner.assert();
    return owner.current.session.csrf;
  });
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
    <>
      <Show
        when={liveOpen()}
        fallback={
          <>
            <Show when={liveHost()}>
              <div class="mb-4 flex justify-end">
                <Button
                  onClick={() => setLiveOpen(true)}
                  type="button"
                  variant="outline"
                >
                  Live
                </Button>
              </div>
            </Show>
      <CommunityPostComposer
        open={props.open}
        onOpenChange={close}
        community={context.community}
        accountId={owner.accountId}
        client={client}
        song={port}
        video={video}
        initialMode={
          video && props.initialVideo
            ? "video"
            : video && !r.selectedId() && !r.record()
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
          </>
        }
      >
        <LiveBroadcastFlow
          onClose={() => setLiveOpen(false)}
          ports={livePorts()}
        />
      </Show>
      <Show when={!liveOpen() && (showFallbackResume() || showStartAnother())}>
        <div class="flex flex-wrap items-center justify-center gap-3 px-4 pb-6 pt-4">
          <Show when={showFallbackResume()}>
            <Button
              disabled={r.busy()}
              variant="outline"
              onClick={() => {
                const id = r.record()?.submissionId;
                if (id) void r.resume(id).catch(() => {});
              }}
            >
              Check and resume
            </Button>
          </Show>
          <Show when={showStartAnother()}>
            <Button
              disabled={r.busy()}
              variant="outline"
              onClick={() => {
                void r.closeSaved().catch(() => {});
              }}
            >
              Start another release
            </Button>
          </Show>
        </div>
      </Show>
    </>
  );
}
