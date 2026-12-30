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
  type UploadLeaseWait,
} from "./community-song-controller.ts";
import type { SongUploadProgress } from "./reference/src/features/posts/post-composer/types.ts";
import { savedGeniusLink, withTriviaDraft } from "./trivia-draft.ts";
import { CoverError } from "./community-song-cover.ts";
import { communityHttp, CommunityPortError } from "./community-http.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import { bindCommunitySongJob } from "./community-job-binding.ts";
import type { MediaClient } from "./client.ts";
import { watchPostedVideo } from "./video-watch.ts";
import { SONG_NOT_UPLOADED, SONG_REPLY_LOST_TEXT, songSavedReason } from "./reference/src/features/posts/song-submission/song-failure.ts";

export interface CommunityRuntimeOptions {
  current(): CommunityHostContext | null;
  refreshFeed(): Promise<void>;
  /** The community page's videos: whether one is on show, and reading them again. */
  videos?: { listed(id: string): boolean; refresh(): void };
  /** Opt-in form preview only. There is no delivery or generation port. */
  trivia?: { ready(): boolean };
  /** Explicit native-browser harness seams; defaults are actual platform/HTTP. */
  platform?: () => BrowserStoragePlatform;
  transport?: typeof fetch;
  observeIntervalMs?: number;
  requestTimeoutMs?: number;
  uploadWait?: UploadLeaseWait;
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
    const [selectedId, setSelectedId] = createSignal<string | undefined>(undefined, { ownedWrite: true });
    const [draftVersion, setDraftVersion] = createSignal(0);
    const active = () =>
      !disposed &&
      !revoked &&
      communityAuthorityKey(options.current()) === authority;
    const owner = captureCommunityOwner(() =>
      active() ? options.current() : null,
    );
    const [geniusLink, setGeniusLink] = createSignal("", { ownedWrite: true });
    const [savedLink, setSavedLink] = createSignal("", { ownedWrite: true });
    const triviaReady = () => {
      try { return active() && options.trivia?.ready() === true; } catch { return false; }
    };
    const restoreLink = (draft: CommunitySongDraft | null) => {
      const value = draft && triviaReady() ? savedGeniusLink(draft) : "";
      setSavedLink(value);
      setGeniusLink(value);
    };
    const observer = createSongSubmissionStore({
      observeIntervalMs: options.observeIntervalMs,
      requestTimeoutMs: options.requestTimeoutMs,
    });
    let controller: CommunitySongController | undefined;
    let storage: ReturnType<typeof createBrowserSongStorage> | undefined;
    const jobs = new Map<string, ReturnType<typeof bindCommunitySongJob>>();
    let latest: CommunitySongDraft | null = null;
    const [selected, setSelected] = createSignal<CommunitySongDraft | null>(null, { ownedWrite: true });
    const [savedSongs, setSavedSongs] = createSignal<CommunitySongDraft[]>([], { ownedWrite: true });
    let chain: CommunitySongDraft[] = [];
    const list = (head: CommunitySongDraft | null) => {
      if (!active()) return;
      chain = [];
      for (let song = head; song; song = song.previous ?? null) chain.push(song);
      setSavedSongs(chain);
    };
    const refreshed = new Set<string>();
    const invalidate = (
      reason = "Sign in again to continue.",
    ) => {
      if (revoked || disposed) return;
      revoked = true;
      restoreLink(null);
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
    // One deadline per song for this page, including time with the form
    // closed. Neither a new poll nor another trip through a phase restarts it.
    const deadlines = new Map<string, ReturnType<typeof setTimeout>>();
    const [elapsed, setElapsed] = createSignal(new Set<string>(), { ownedWrite: true });
    const [unchecked, setUnchecked] = createSignal<string | undefined>(undefined, { ownedWrite: true });
    const seen = (id: string) => {
      if (deadlines.has(id)) return;
      deadlines.set(id, setTimeout(() => {
        if (active()) setElapsed(ids => new Set(ids).add(id));
      }, 60_000));
    };
    onCleanup(() => deadlines.forEach(timer => clearTimeout(timer)));
    const fillForm = (next: CommunitySongDraft) => {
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
    };
    const receive = (next: CommunitySongDraft | null) => {
      if (!active()) return;
      // A saved copy that goes away other than by our own doing was finished
      // in another tab. Its form must not stay behind, ready to post again.
      if ((latest || copied) && !next && !removing) {
        setSong({});
        setLyrics("");
        setError(new SavedCopyGone().message);
      }
      if (next?.jobId && next.submissionId) seen(next.submissionId);
      const sameEdit = copied && selected()?.requestId === next?.requestId;
      if (options.trivia && !sameEdit && (next || latest || copied)) restoreLink(next);
      setSelected(next);
      copied = next?.editing === true;
      latest = copied ? null : next;
      setEditing(copied);
      setRecord(latest);
      // An open form keeps what it holds now, which may be newer.
      if (next && !removing && !sameEdit) {
        fillForm(next);
      }
    };
    try {
      storage = createBrowserSongStorage(
        owner,
        (options.platform ?? browserStoragePlatform)(),
      );
      controller = new CommunitySongController({
        owner,
        store: options.trivia
          ? withTriviaDraft(storage, () => triviaReady() ? geniusLink() : "")
          : storage,
        http,
        onChange: receive,
        onList: list,
        onProgress: (percent) => {
          if (active()) setUploadProgress(percent);
        },
        uploadWait: options.uploadWait,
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
          value.vocalAudioUpload || value.coverUpload || value.title?.trim() || value.artist?.trim() ||
          lyrics().trim() || geniusLink().trim(),
      );
    };
    // A saved edit may look like a filled form even before anyone types.
    // Do not switch away from unsaved words, files or cover replacements.
    const unsaved = () => {
      const draft = selected(), form = song();
      if (!draft) return drafting();
      if (draft.jobId) return false;
      if ((form.coverUpload ?? null) !== (draft.cover?.file ?? null)) return true;
      return !!draft.editing && (geniusLink() !== savedLink() || form.title !== draft.body.title ||
        (form.artist ?? "") !== (draft.artist?.name ?? "") || lyrics() !== draft.body.lyrics ||
        form.primaryAudioUpload !== draft.files.audio ||
        form.instrumentalAudioUpload !== draft.files.instrumental ||
        form.vocalAudioUpload !== draft.files.vocals);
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
            queueMicrotask(() => {
              if (!active()) return;
              void options.refreshFeed().catch(() => {
                if (active() && latest?.submissionId === item.submissionId)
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
      seen(id);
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
      select = true,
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
      if (select) setSelectedId(draft.submissionId);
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
      if (code === "song_choices_changed")
        return "The artist or cover changed on the site. Your choices are still here.";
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
    const reconcile = async (requestId?: string) => {
      if (!active() || !controller || main) return;
      const keepForm = () => requestId ? unsaved() : !latest && drafting();
      if (keepForm()) return;
      // A pending Status request can keep its waiting screen during the
      // read. Never offer an old refusal or public link as a fresh answer.
      const priorId = requestId && selectedId();
      const waiting = requestId && items().find(item => item.submissionId === priorId &&
        item.view.status === "reconciling" && jobs.get(item.submissionId)?.binding.requestId === requestId);
      if (!waiting) setSelectedId(undefined);
      await run(
        async () => {
          const draft = await controller!.restore(keepForm, requestId).catch(failure => {
            // The locked read refreshed the list before rejecting the missing
            // choice. Keep the prior observer and its original deadline.
            if (failure instanceof SavedCopyGone && active() && priorId && latest?.submissionId === priorId &&
                chain.some(song => song.requestId === latest?.requestId && song.submissionId === priorId))
              setSelectedId(priorId);
            throw failure;
          });
          owner.assert();
          if (requestId && draft && draft.submissionId !== priorId) setUnchecked(undefined);
          // Reattach every other accepted job, including newer ones above
          // the selected request. A pending seal has no observer until found.
          for (const prior of chain) {
            if (prior.requestId !== draft?.requestId && prior.jobId && prior.submissionId && !jobs.has(prior.submissionId))
              adopt(prior, unread(prior), false);
          }
          if (draft?.jobId) {
            const job = bind(draft);
            const view = await job.source.refresh().catch(() => null);
            owner.assert();
            // Replace the existing observation even if this read failed.
            // Its earlier refusal is no longer the answer on this screen.
            observer.dismiss(draft.submissionId!);
            adopt(draft, view ?? unread(draft));
          }
        },
        // A song not sent for publishing yet is simply "not posted".
        () => !!latest && !latest.jobId && latest.pending !== "seal",
      );
    };
    const leaveSong = (id: string | undefined, clear: boolean) => {
      if (id) {
        observer.dismiss(id);
        jobs.delete(id);
      }
      setSelectedId(undefined);
      setUnchecked(undefined);
      if (clear) {
        restoreLink(null);
        setSong({});
        setLyrics("");
        flush();
      }
    };
    // Leaving a public link can retire its local copy only if the job
    // still confirms it under the lock. A previous song may then resurface.
    const retire = async () => {
      const id = latest?.submissionId;
      if (!active() || main || !id || selectedId() !== id ||
          !items().some(item => item.submissionId === id && item.view.status === "published")) return;
      removing = true;
      try {
        await run(() => requireController().close(), () => true);
        if (active()) leaveSong(id, true);
      } catch {
        if (!active()) return;
        if (latest?.submissionId === id) setUnchecked(id);
        else leaveSong(id, true);
      } finally {
        removing = false;
      }
      if (views) await reconcile().catch(() => {});
    };
    const viewClosed = () => {
      viewEpoch++;
      views = 0;
      if (!controller?.working) {
        const epoch = viewEpoch;
        queueMicrotask(() => { if (epoch === viewEpoch) void retire(); });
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
    let requested: string | undefined;
    const acquireView = () => {
      owner.assert();
      const epoch = ++viewEpoch;
      views++;
      const target = requested;
      requested = undefined;
      void reconcile(target).catch(() => {});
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
    const watched = new Set<string>();
    /** The server has this video; its form can close. */
    const watchVideo = (id: string, client: Pick<MediaClient, "status">) => {
      const videos = options.videos;
      if (!videos || !active() || watched.has(id)) return;
      watched.add(id);
      void watchPostedVideo({
        status: () => client.status(id, owner.accountId, owner.signal),
        listed: () => videos.listed(id),
        refresh: videos.refresh,
        signal: owner.signal,
      }).finally(() => watched.delete(id));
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
      if (!unsaved()) {
        requested = jobs.get(id)?.binding.requestId;
        // Switching requests must await the fresh answer and its controls.
        if (latest?.submissionId === id) setSelectedId(id);
      }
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
      selected,
      savedSongs,
      unsaved,
      selectSong: (requestId: string) => {
        if (main || !active() || unsaved()) return;
        setDraftVersion(value => value + 1);
        void reconcile(requestId).catch(() => {});
      },
      draftVersion,
      elapsed,
      unchecked,
      observer,
      items,
      watchVideo,
      triviaReady,
      geniusLink,
      setGeniusLink: (value: string) => {
        if (triviaReady() && !latest && !main) setGeniusLink(value);
      },
      setSong: (next: SongComposerState) => {
        owner.assert();
        if (!latest) {
          if (song().primaryAudioUpload && song().primaryAudioUpload !== next.primaryAudioUpload)
            setGeniusLink("");
          setSong(next);
        } else if (!latest.jobId)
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
            const view = await c.post(input, () => {
              if (active()) setPublishing(true);
            }, unread);
            owner.assert();
            return adopt(c.current!, view);
          } finally {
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
      another: () => {
        if (main || !latest) return;
        requireController().another();
        setSelected(null);
        restoreLink(null);
        setUnchecked(undefined);
        // Leave the bound observer running. Its replies update only the
        // original saved song, even after this form posts another one.
        latest = null;
        setRecord(null);
        setSelectedId(undefined);
        setSong({});
        setLyrics("");
        setError(null);
        setPostFailed(false);
        setDraftVersion(value => value + 1);
      },
      edit: () =>
        run(async () => {
          const c = requireController(),
            held = latest?.requestId,
            id = latest?.submissionId,
            sent = !!latest?.jobId;
          removing = true;
          try {
            await c.edit(song().coverUpload, song().coverSource);
          } catch (failure) {
            removing = false;
            const now = c.current;
            if (sent && now?.requestId === held) setUnchecked(id);
            // Another tab was faster. What it left is shown, or an empty form.
            if (active() && (now?.requestId !== held || (now?.jobId && !sent))) {
              leaveSong(id, true);
              receive(now);
              setDraftVersion((value) => value + 1);
            }
            throw failure;
          } finally {
            removing = false;
          }
          owner.assert();
          leaveSong(id, false);
          setDraftVersion((value) => value + 1);
        }).catch((failure) => {
          if (active() && latest?.jobId) void reconcile().catch(() => {});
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
