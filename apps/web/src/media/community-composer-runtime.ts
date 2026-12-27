import { triviaDraft } from "./trivia-draft.ts";
import { geniusURL, type PublicationTrivia } from "../../../../packages/community/trivia-jobs.ts";
import {
  createEffect,
  createRoot,
  createSignal,
  flush,
  getOwner,
  onCleanup,
} from "solid-js";
import {
  createSongSubmissionStore,
  type SongSubmissionItem,
  type SongSubmissionHandover,
} from "./reference/src/features/posts/song-submission/song-submission-store.tsx";
import type { SongComposerState } from "./reference/src/features/posts/post-composer/types.ts";
import type { SongSubmissionView } from "./reference/src/features/posts/media-submission/projection.ts";
import {
  captureCommunityOwner,
  requireHost,
  type CommunityHostContext,
} from "./community-contracts.ts";
import {
  browserStoragePlatform,
  type BrowserStoragePlatform,
} from "./community-browser-storage.ts";
import {
  createBrowserSongStorage,
  CommunitySongController,
  ReleaseStopped,
  SavedCopyGone,
  SongFormError,
  STILL_FINISHING,
  type CommunitySongDraft,
  type SongReleaseInput,
} from "./community-song-controller.ts";
import type { SongUploadProgress } from "./reference/src/features/posts/post-composer/types.ts";
import { CoverError } from "./community-song-cover.ts";
import { communityHttp, CommunityPortError } from "./community-http.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { bindCommunitySongJob } from "./community-job-binding.ts";
import { SONG_NOT_UPLOADED, SONG_REPLY_LOST_TEXT, songFailureSentence, songSavedReason } from "./reference/src/features/posts/song-submission/song-failure.ts";

export interface CommunityRuntimeOptions {
  current(): CommunityHostContext | null;
  refreshFeed(): Promise<void>;
  /** Available only to simulations. No URL enters the signed song body. */
  trivia?: PublicationTrivia;
  /** Explicit native-browser harness seams; defaults are actual platform/HTTP. */
  platform?: () => BrowserStoragePlatform;
  transport?: typeof fetch;
  observeIntervalMs?: number;
  requestTimeoutMs?: number;
}
export function communityAuthorityKey(context: CommunityHostContext | null) {
  try {
    const value = requireHost(context);
    return JSON.stringify([
      value.community.id,
      value.community.origin,
      value.owner.accountId,
      value.session.authorId,
      value.session.mossAddress,
      value.owner.generation,
      value.session.csrf,
    ]);
  } catch {
    return null;
  }
}

/** Construct once per authenticated application authority, under a Solid owner.
 * Route views borrow it; neither their cleanup nor draft pause stops job reads. */
export function createCommunityComposerRuntime(
  options: CommunityRuntimeOptions,
) {
  if (!getOwner())
    throw new Error(
      "The composer runtime requires an application Solid owner.",
    );
  return createRoot((disposeRoot) => {
    const initial = requireHost(options.current()),
      authority = communityAuthorityKey(initial);
    let disposed = false,
      revoked = false,
      viewEpoch = 0,
      views = 0;
    const [fault, setFault] = createSignal<string | null>(null, {
      ownedWrite: true,
    });
    const [record, setRecord] = createSignal<CommunitySongDraft | null>(null, {
      ownedWrite: true,
    });
    const [song, setSong] = createSignal<SongComposerState>(
      {},
      { ownedWrite: true },
    );
    const [lyrics, setLyrics] = createSignal("", { ownedWrite: true });
    const [busy, setBusy] = createSignal(false, { ownedWrite: true });
    const [uploading, setUploading] = createSignal(false, { ownedWrite: true });
    /** The publish request has left: a stop can no longer call it back. */
    const [publishing, setPublishing] = createSignal(false, { ownedWrite: true });
    /** An open form is also saved in this browser, from Edit song. */
    const [editing, setEditing] = createSignal(false, { ownedWrite: true });
    let copied = false;
    let stopped = false,
      removing = false,
      posting: Promise<SongSubmissionHandover> | null = null;
    const [uploadProgress, setUploadProgress] =
      createSignal<SongUploadProgress | null>(null, { ownedWrite: true });
    const [error, setError] = createSignal<string | null>(null, {
      ownedWrite: true,
    });
    /** The error is of a post that did not go through, not of Edit song or a read.
     * A refused cover is not one: it is put right on the form. */
    const [postFailed, setPostFailed] = createSignal(false, { ownedWrite: true });
    const [selectedId, setSelectedId] = createSignal<string>();
    const [draftVersion, setDraftVersion] = createSignal(0);
    const active = () =>
      !disposed &&
      !revoked &&
      communityAuthorityKey(options.current()) === authority;
    const owner = captureCommunityOwner(() =>
      active() ? options.current() : null,
    );
    const observer = createSongSubmissionStore({
      observeIntervalMs: options.observeIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    let controller: CommunitySongController | undefined;
    let storage: ReturnType<typeof createBrowserSongStorage> | undefined;
    const jobs = new Map<string, ReturnType<typeof bindCommunitySongJob>>();
    let latest: CommunitySongDraft | null = null;
    const refreshed = new Set<string>();
    const links = new Map<string, { url: string; postRevision: string }>();
    let submitting: string | undefined;
    const [geniusLink, setGeniusLink] = createSignal("", { ownedWrite: true });
    function triviaReady() {
      try { return active() && options.trivia?.ready() === true; } catch { return false; }
    }
    const invalidate = (
      reason = "Sign in again to continue.",
    ) => {
      if (revoked || disposed) return;
      revoked = true;
      viewEpoch++;
      controller?.pause();
      owner.dispose();
      observer.dispose();
      observer.clear();
      setUploading(false);
      setUploadProgress(null);
      setFault(reason);
    };
    const send: typeof fetch = async (input, init) => {
      owner.assert();
      const response = await (options.transport ?? fetch)(input, init);
      // Revoke at the headers, before a delayed/unreadable body can keep any
      // old-authority observer or UI alive. The protocol still saves late replies.
      if (response.status === 401 || response.status === 403) invalidate();
      return response;
    };
    const http = communityHttp(owner, send);
    const receive = (next: CommunitySongDraft | null) => {
      if (!active()) return;
      // A saved copy that goes away other than by our own doing was finished
      // in another tab. Its form must not stay behind, ready to post again.
      if ((latest || copied) && !next && !removing) {
        setSong({}); setGeniusLink("");
        setLyrics("");
        setError(new SavedCopyGone().message);
      }
      if (options.trivia && next && !removing && submitting === undefined &&
          latest?.requestId !== next.requestId && !(next.editing && drafting()))
        setGeniusLink(triviaDraft(next).read() ?? "");
      copied = next?.editing === true;
      latest = copied ? null : next;
      setEditing(copied);
      setRecord(latest);
      // An open form keeps what it holds now, which may be newer.
      if (next && !removing && !(copied && drafting())) {
        setSong({
          title: next.body.title,
          artist: next.artist?.name,
          primaryAudioUpload: next.files.audio,
          primaryAudioLabel: next.files.audio.name,
          instrumentalAudioUpload: next.files.instrumental,
          vocalAudioUpload: next.files.vocals,
          coverUpload: next.cover?.file ?? null,
          coverLabel: next.cover?.file?.name,
          coverSource: next.cover?.file ? next.cover.source : undefined,
        });
        setLyrics(next.body.lyrics);
      }
    };
    try {
      storage = createBrowserSongStorage(
        owner,
        (options.platform ?? browserStoragePlatform)(),
      );
      controller = new CommunitySongController({
        owner,
        store: options.trivia ? {
          ...storage,
          async save(draft) {
            await storage!.save(draft);
            // Mirror only committed drafts, under the same browser lock.
            // Edit song assigns a new local identity before the next upload.
            if (draft.editing) triviaDraft(draft).save(geniusURL(geniusLink()));
            else if (submitting !== undefined && !draft.jobId)
              triviaDraft(draft).save(submitting);
          },
        } : storage,
        http,
        onChange: receive,
        onProgress: (percent) => {
          if (active()) setUploadProgress(percent);
        },
      });
    } catch {
      setFault(
        "This browser can’t save your song. Open it in another browser.",
      );
    }
    const requireController = () => {
      owner.assert();
      if (!controller)
        throw new Error(fault() ?? "Safe release storage is unavailable.");
      return controller;
    };
    /** Something is filled in. */
    const drafting = () => {
      const value = song();
      return Boolean(
        value.primaryAudioUpload || value.instrumentalAudioUpload ||
          value.vocalAudioUpload || value.coverUpload || value.title?.trim() ||
          lyrics().trim(),
      );
    };
    // Leaving the page loses what is not saved in the browser yet, and ends an
    // upload. The browser's own warning is shown only then.
    createEffect(
      () => {
        const saved = record();
        if (fault()) return false;
        if (uploading()) return true;
        if (!saved) return drafting();
        // A new cover on a saved song is kept only once Post runs.
        return !saved.jobId && (song().coverUpload ?? null) !== (saved.cover?.file ?? null);
      },
      (unsaved) => {
        if (!unsaved || typeof window === "undefined") return;
        const warn = (event: BeforeUnloadEvent) => {
          event.preventDefault();
          event.returnValue = "";
        };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
      },
    );
    const items = (): readonly SongSubmissionItem[] =>
      active()
        ? observer
            .items()
            .filter(
              (item) =>
                item.accountId === owner.accountId &&
                item.communityId === owner.communityId,
            )
        : [];
    createEffect(
      () => items(),
      (list) => {
        for (const item of list)
          if (
            item.view.status === "published" &&
            !refreshed.has(item.submissionId)
          ) {
            refreshed.add(item.submissionId);
            const link = links.get(item.submissionId);
            links.delete(item.submissionId);
            if (link && item.view.postId) {
              const event = { communityId: item.communityId, postId: item.view.postId, submissionId: item.submissionId, ...link };
              // The post has already succeeded. A rejected or lost reply
              // cannot change its outcome or ask the author to post again.
              void Promise.resolve().then(() => {
                if (triviaReady()) return options.trivia?.published(event);
              }).catch(() => {});
            }
            queueMicrotask(() => {
              if (!active()) return;
              void options.refreshFeed().catch(() => {
                if (active())
                  setError("Posted. Couldn’t refresh the feed.");
              });
            });
          }
      },
    );
    // Reads slow down while they fail, and a hidden tab's timers slow down too.
    // Read again as soon as either ends, so nobody has to ask for it.
    const readNow = () => {
      if (!active() || document.visibilityState === "hidden") return;
      for (const item of items()) observer.check(item.submissionId);
    };
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      window.addEventListener("online", readNow);
      document.addEventListener("visibilitychange", readNow);
      onCleanup(() => {
        window.removeEventListener("online", readNow);
        document.removeEventListener("visibilitychange", readNow);
      });
    }
    const bind = (draft: CommunitySongDraft) => {
      const id = draft.submissionId!;
      let job = jobs.get(id);
      if (!job) {
        if (!storage) throw new Error("Safe release storage is unavailable.");
        job = bindCommunitySongJob({
          draft,
          storage,
          owner,
          http,
          onChange: (next) => {
            if (active() && next?.requestId === latest?.requestId)
              receive(next);
          },
        });
        jobs.set(id, job);
      }
      if (
        job.binding.requestId !== draft.requestId ||
        job.binding.jobId !== draft.jobId ||
        job.binding.bodyDigest !== draft.bodyDigest
      )
        throw new Error("Accepted job binding changed.");
      return job;
    };
    const adopt = (
      draft: CommunitySongDraft,
      view: SongSubmissionView,
    ): SongSubmissionHandover => {
      owner.assert();
      if (
        !draft.submissionId ||
        !("submissionId" in view) ||
        view.submissionId !== draft.submissionId
      )
        throw new Error("Canonical song handover is unavailable.");
      const job = bind(draft),
        handover = {
          submissionId: draft.submissionId,
          accountId: owner.accountId,
          communityId: owner.communityId,
          title: draft.body.title,
          view,
          source: job.source,
        };
      observer.adopt(handover);
      setSelectedId(draft.submissionId);
      return handover;
    };
    /** The server has the song and one read of it was lost. The observer keeps
     * reading until it answers, so nothing is asked of the author. */
    const unread = (draft: CommunitySongDraft): SongSubmissionView => {
      const submissionId = draft.submissionId!;
      // What this browser already knows is posted does not turn into a wait.
      const reason = draft.job?.posted === true ? songSavedReason(draft.job) : null;
      return reason
        ? { status: "processing", submissionId, phase: "publish", reasonCode: reason }
        : { status: "reconciling", submissionId, resumable: false, reasonCode: null };
    };
    let main: Promise<unknown> | null = null;
    /** What a failed step says beside the button that tries it again. */
    const explain = (failure: unknown) => {
      if (failure instanceof SongFormError || failure instanceof CoverError)
        return failure.message;
      if (fault()) return fault();
      const code = failure instanceof CommunityPortError ? failure.code : "";
      // The server is still working on an earlier attempt or clearing it away.
      if (
        [
          "upload_in_progress",
          "stem_upload_in_progress",
          "upload_not_complete",
          "master_upload_required",
        ].includes(code)
      )
        return STILL_FINISHING;
      if (code === "release_processing_unavailable")
        return "Posting is unavailable right now. Your song is saved. Try again.";
      if (code === "media_capacity_full")
        return liveStatusLocale() === "ar"
          ? "النشر غير ممكن الآن. لم تفقد شيئًا مما أضفته. حاول لاحقًا."
          : "Posting isn’t possible right now. Nothing you added is lost. Try again later.";
      if (code === "unfinished_upload_limit")
        return "Too many unfinished songs. Try again tomorrow.";
      if (!latest) return SONG_NOT_UPLOADED;
      // The job is known; only this look at it failed.
      if (latest.jobId) return "Couldn’t check your song. Try again.";
      if (latest.pending === "seal")
        return SONG_REPLY_LOST_TEXT;
      return SONG_NOT_UPLOADED;
    };
    /** `quiet` is for a read the author did not ask for. */
    const run = async <T>(work: () => Promise<T>, quiet?: () => boolean) => {
      owner.assert();
      if (main) throw new Error("A release step is already in progress.");
      stopped = false;
      setBusy(true);
      setError(null);
      setPostFailed(false);
      const result = (async () => await work())();
      main = result;
      try {
        return await result;
      } catch (failure) {
        if (stopped) throw new ReleaseStopped();
        if (active() && !quiet?.()) {
          setError(explain(failure));
          setPostFailed(posting !== null && !(failure instanceof CoverError));
        }
        throw failure;
      } finally {
        if (main === result) main = null;
        if (active()) setBusy(false);
      }
    };
    const reconcile = async () => {
      if (!active() || !controller || main) return;
      // Reopening the composer must not replace an unsaved form with a
      // different song that another tab saved while this one was open.
      if (!latest && drafting()) return;
      await run(
        async () => {
          const draft = await controller!.restore();
          owner.assert();
          if (draft?.jobId) {
            const job = bind(draft);
            let view: SongSubmissionView | null;
            try {
              view = await job.source.refresh();
            } catch {
              // One lost read must not leave an accepted song unwatched: hand it
              // to the observer, which keeps reading until the server answers.
              owner.assert();
              if (items().some((item) => item.submissionId === draft.submissionId))
                return;
              view = unread(latest?.requestId === draft.requestId ? latest! : draft);
            }
            if (view) adopt(draft, view);
          }
        },
        // A song not sent for publishing yet is simply "not posted".
        () => !!latest && !latest.jobId && latest.pending !== "seal",
      );
    };
    /** Leaving a song that reads as posted, with its link, ends it here: its
     * saved copy goes, and New post opens an empty form next time. */
    const retire = () => {
      const id = latest?.submissionId;
      if (!active() || main || !id || (latest?.job?.phase !== "published" && latest?.job?.posted !== true)) return;
      if (items().find((item) => item.submissionId === id)?.view.status !== "published") return;
      if (options.trivia && latest) triviaDraft(latest).save();
      observer.dismiss(id);
      jobs.delete(id);
      links.delete(id);
      setSelectedId(undefined);
      setSong({}); setGeniusLink("");
      setLyrics("");
      latest = null;
      setRecord(null);
      removing = true;
      // A copy that could not be removed is found again, and leaves again.
      void run(() => requireController().close(), () => true)
        .catch(() => {})
        .finally(() => {
          removing = false;
          latest = null;
          if (active()) setRecord(null);
        });
    };
    const viewClosed = () => {
      viewEpoch++;
      views = 0;
      if (!controller?.working) {
        const epoch = viewEpoch;
        queueMicrotask(() => { if (epoch === viewEpoch) retire(); });
        return;
      }
      controller.pause();
      // A seal/PUT can ignore abort and still commit. After it leaves its lock,
      // recover only via reads and attach the canonical accepted job if present.
      void (main ?? Promise.resolve())
        .catch(() => {})
        .then(() => reconcile())
        .catch(() => {});
    };
    const acquireView = () => {
      owner.assert();
      const epoch = ++viewEpoch;
      views++;
      void reconcile().catch(() => {});
      let closed = false;
      return {
        active: () => !closed && active() && epoch === viewEpoch,
        close() {
          if (closed) return;
          closed = true;
          if (epoch === viewEpoch) viewClosed();
        },
      };
    };
    const check = (id: string) => {
      owner.assert();
      if (!items().some((item) => item.submissionId === id)) return;
      observer.check(id);
    };
    const retry = (id: string) => {
      owner.assert();
      if (!items().some((item) => item.submissionId === id)) return;
      observer.retry(id);
    };
    const dismiss = (id: string) => {
      owner.assert();
      observer.dismiss(id); /* memory observation only, never storage.remove */
    };
    /** A song's Status button asked for it; the next view takes the request. */
    let asked = false;
    const openStatus = (id: string) => {
      if (!active() || !items().some((item) => item.submissionId === id))
        return false;
      asked = true;
      setSelectedId(id);
      return true;
    };
    const takeStatusRequest = () => {
      const value = asked;
      asked = false;
      return value;
    };
    const dispose = () => {
      if (disposed) return;
      invalidate();
      disposed = true;
      disposeRoot();
    };
    onCleanup(() => {
      revoked = true;
      controller?.pause();
      owner.dispose();
      observer.dispose();
    });
    return {
      owner,
      authority,
      triviaReady, geniusLink,
      setGeniusLink(value: string) {
        owner.assert();
        if (!latest && !posting) setGeniusLink(value);
      },
      active,
      fault,
      record,
      song,
      lyrics,
      busy,
      uploading,
      uploadProgress,
      error,
      postFailed,
      drafting,
      editing,
      selectedId,
      draftVersion,
      observer,
      items,
      setSong: (next: SongComposerState) => {
        owner.assert();
        if (!latest) setSong(next);
        else if (!latest.jobId)
          // A saved release is fixed, except for a cover not uploaded yet.
          setSong((saved) => ({
            ...saved,
            coverUpload: next.coverUpload,
            coverLabel: next.coverLabel,
            coverSource: next.coverSource,
          }));
      },
      setLyrics: (next: string) => {
        owner.assert();
        if (!latest) setLyrics(next);
      },
      setError: (next: string) => {
        if (active()) setError(next);
      },
      publishing,
      /** Upload and publish as one step. A second call while it runs is the
       * same post, not another one. */
      post: (input: SongReleaseInput) =>
        (posting ??= run(async () => {
          setUploading(true);
          setPublishing(false);
          setUploadProgress(null);
          try {
            const c = requireController();
            const link = triviaReady() && geniusURL(geniusLink());
            submitting = link || "";
            const view = await c.post(input, () => {
              if (active()) setPublishing(true);
            }, unread);
            owner.assert();
            // Only an explicit successful Post can arm the observer.
            // Restore, selection and refused attempts never acquire a link.
            const draft = c.current!;
            if (draft.submissionId) {
              links.delete(draft.submissionId);
              if (link && triviaReady()) links.set(draft.submissionId, { url: link, postRevision: draft.bodyDigest });
            }
            return adopt(draft, view);
          } finally {
            submitting = undefined;
            if (active()) {
              setUploading(false);
              setPublishing(false);
              setUploadProgress(null);
            }
          }
        }).finally(() => {
          posting = null;
        })),
      prepare: (input: SongReleaseInput) =>
        run(async () => {
          setUploading(true);
          setUploadProgress(null);
          try {
            return await requireController().prepare(input);
          } finally {
            if (active()) {
              setUploading(false);
              setUploadProgress(null);
            }
          }
        }),
      publish: () =>
        run(async () => {
          const c = requireController(),
            view = await c.publish();
          owner.assert();
          return adopt(c.current!, view);
        }),
      /** Edit song, or post another. What was filled in stays, also through a
       * reload, for a song that was never sent and for one whose reason code
       * proves it can be posted again. Otherwise the saved copy goes and the
       * form empties, so that the same song cannot be posted twice. */
      closeSaved: () =>
        run(async () => {
          const c = requireController(),
            prior = latest, held = latest?.requestId,
            id = latest?.submissionId,
            sent = !!latest?.jobId,
            job = latest?.job,
            keep =
              !sent ||
              (job?.posted !== true && job?.phase !== "published" &&
                songFailureSentence(job?.errorCode) !== null);
          removing = true;
          try {
            if (keep) await c.edit(song().coverUpload, song().coverSource);
            else await c.close();
          } catch (failure) {
            removing = false;
            const now = c.current;
            // Another tab was faster. What it left is shown, or an empty form.
            if (active() && (now?.requestId !== held || (now?.jobId && !sent))) {
              if (id) {
                observer.dismiss(id);
                jobs.delete(id);
                links.delete(id);
              }
              setSelectedId(undefined);
              setSong({}); setGeniusLink("");
              setLyrics("");
              flush();
              receive(now);
              setDraftVersion((value) => value + 1);
            }
            throw failure;
          } finally {
            removing = false;
          }
          owner.assert();
          if (id) {
            observer.dismiss(id);
            jobs.delete(id);
            links.delete(id);
          }
          setSelectedId(undefined);
          if (!keep) {
            if (options.trivia && prior) triviaDraft(prior).save();
            setSong({}); setGeniusLink("");
            setLyrics("");
          }
          setDraftVersion((value) => value + 1);
        }).catch((failure) => {
          if (active() && latest?.jobId && !selectedId()) void reconcile().catch(() => {});
          throw failure;
        }),
      stopUpload: () => {
        owner.assert();
        stopped = true;
        setUploading(false);
        setUploadProgress(null);
        controller?.pause();
      },
      reconcile,
      acquireView,
      viewClosed,
      check,
      retry,
      dismiss,
      openStatus,
      takeStatusRequest,
      invalidate,
      dispose,
      get viewOpen() {
        return views > 0;
      },
    };
  });
}
export type CommunityComposerRuntime = ReturnType<
  typeof createCommunityComposerRuntime
>;
