import {
  CommunitySongController,
  type CommunitySongDraft,
} from "./community-song-controller.ts";
import type { ScopedStorage } from "./community-browser-storage.ts";
import type { CommunityOwner } from "./community-contracts.ts";
import type { CommunityHttp } from "./community-http.ts";
import type { SongObservationSource } from "./reference/src/features/posts/song-submission/song-observation-machine.ts";

/** Capture accepted native identity, not a mutable controller/source pointer. */
export function bindCommunitySongJob(options: {
  draft: CommunitySongDraft;
  storage: ScopedStorage<CommunitySongDraft>;
  owner: CommunityOwner;
  http: CommunityHttp;
  onChange(draft: CommunitySongDraft | null): void;
}) {
  const draft = options.draft;
  if (!draft.submissionId || !draft.postId || !draft.jobId)
    throw new Error("Canonical accepted job is unavailable.");
  const binding = Object.freeze({
    accountId: draft.accountId,
    communityId: draft.communityId,
    authorId: draft.authorId,
    requestId: draft.requestId,
    bodyDigest: draft.bodyDigest,
    submissionId: draft.submissionId,
    postId: draft.postId,
    jobId: draft.jobId,
  });
  const assert = (value: CommunitySongDraft | null): CommunitySongDraft => {
    if (
      !value ||
      Object.entries(binding).some(
        ([key, expected]) =>
          value[key as keyof CommunitySongDraft] !== expected,
      )
    )
      throw new Error("The accepted job no longer owns this saved release.");
    return value;
  };
  // A late receipt may belong to a song set aside under a newer one. Load
  // and replace just that job under the same browser lock and revision.
  let newer: CommunitySongDraft[] = [];
  let observed = draft;
  const snapshot = (job: CommunitySongDraft["job"]) => {
    if (!job) return;
    const { observedAt, ...status } = job;
    return JSON.stringify(status);
  };
  const storage: ScopedStorage<CommunitySongDraft> = {
    exclusive: (work) => options.storage.exclusive(work),
    load: async () => {
      newer = [];
      let current = await options.storage.load();
      while (current && current.requestId !== binding.requestId) {
        newer.push(current);
        current = current.previous ?? null;
      }
      observed = assert(current);
      return observed;
    },
    async save(value) {
      const { job } = assert(value);
      // A poll that merely confirms the accepted job is still at admission
      // or repeats the same status has no new receipt to save. Advancing the
      // revision on every clock tick would invalidate an open second form.
      if (job && value.pending === observed.pending &&
          (snapshot(job) === snapshot(observed.job) ||
           (!observed.job && !job.posted && !job.errorCode && !job.steps && !job.progress &&
            !job.catalog && ["admission", "catalog_reserve"].includes(job.phase)))) return;
      await options.storage.save(newer.reduceRight<CommunitySongDraft>(
        (previous, song) => ({ ...song, previous }), value,
      ));
      observed = value;
    },
    remove: async () => {
      throw new Error("Observation cannot erase a saved release.");
    },
  };
  const controller = new CommunitySongController({
    owner: options.owner,
    store: storage,
    http: options.http,
    onChange: options.onChange,
  });
  // An explicit native resume can overlap a polling read whose abort was
  // ignored. Serialize this one immutable job, then recheck authority/signal
  // before each operation; never redirect the source to the upload controller.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>, signal?: AbortSignal) => {
    const next = tail
      .catch(() => {})
      .then(() => {
        options.owner.assert();
        signal?.throwIfAborted();
        return work();
      });
    tail = next.catch(() => {});
    return next;
  };
  const posting = controller.source();
  const source: SongObservationSource = {
    refresh: (signal) => serial(() => posting.refresh(signal), signal),
    retry: (signal) => serial(() => posting.retry(signal), signal),
  };
  return { binding, source, controller };
}
