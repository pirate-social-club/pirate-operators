import type {
  CommunityJobView,
  CommunityUploadView,
  CommunityFeed,
} from "../api-contract.ts";
import type { SongSubmissionView } from "./reference/src/features/posts/media-submission/projection.ts";
import type { SongObservationSource } from "./reference/src/features/posts/song-submission/song-observation-machine.ts";
import { RUNNING_PHASES, songFailureSentence, songSavedOnServer, songSavedReason } from "./reference/src/features/posts/song-submission/song-failure.ts";
import type { SongUploadProgress } from "./reference/src/features/posts/post-composer/types.ts";
export type { SongUploadProgress };
import {
  CATALOG_RELEASE_POLICY,
  SONG_BYTES,
  requiresDeclaredRating,
  fileHash,
  mp3Issue,
  songCapability,
  type CommunityOwner,
} from "./community-contracts.ts";
import {
  CommunityPortError,
  jsonWrite,
  type CommunityHttp,
} from "./community-http.ts";
import {
  createScopedBrowserStorage,
  decodeStoredFile,
  encodeStoredFile,
  isStoredFileBytes,
  ReleaseChanged,
  UnsupportedFileWrite,
  type ScopedStorage,
  type StoredFileBytes,
  type BrowserStoragePlatform,
} from "./community-browser-storage.ts";
import { MAX_ARTWORK_BYTES } from "../../../../packages/community/artwork-image.ts";

import {
  CoverError,
  savedCover,
  storeCover,
  validCover,
  type CoverSource,
  type SavedCover,
} from "./community-song-cover.ts";
import { showUploadWait } from "./upload-wait.ts";

export interface UploadLeaseWait {
  readonly budgetMs?: number;
  readonly initialMs?: number;
  readonly maxStepMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const UPLOAD_LEASE_WAIT_BUDGET_MS = 210_000;
const UPLOAD_LEASE_INITIAL_MS = 2_000;
const UPLOAD_LEASE_MAX_STEP_MS = 15_000;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A validation message written for the song form. */
export class SongFormError extends Error {}
const CHANGED = "This song changed in another tab. Check it and press Post again.";
/** The community is still working on an earlier attempt, or clearing it away. */
export const STILL_FINISHING = "Still finishing the last upload. Try again in a few minutes.";
/** The author stopped the post, or left while it was running. Nothing went wrong. */
export class ReleaseStopped extends Error {
  constructor() {
    super("Release paused; continue the same saved release explicitly.");
  }
}
/** The form came from a saved copy that another tab has since finished with.
 * Posting it again would be a second upload of the same song. */
export class SavedCopyGone extends SongFormError {
  constructor() {
    super("This song was finished in another tab.");
  }
}

export interface SongReleaseInput {
  title: string;
  artist?: string;
  lyrics: string;
  language: string;
  file: File;
  instrumental: File;
  vocals: File;
  cover?: File | null;
  coverSource?: CoverSource;
  allowsDerivatives?: boolean | null;
}
export type SongCommand =
  | "reserve"
  | "cover"
  | "artist"
  | "audio"
  | "instrumental-reserve"
  | "instrumental-upload"
  | "vocals-reserve"
  | "vocals-upload"
  | "seal"
  | "resume";
export interface CommunitySongDraft {
  version: "pirate.community-song-draft/1";
  accountId: string;
  communityId: string;
  authorId: string;
  requestId: string;
  body: {
    title: string;
    language: string;
    lyrics: string;
    original: true;
    acceptedPolicy: string;
    audioSha256: string;
    audioBytes: number;
    rating?: "general" | "adult";
    terms?: { revision: 1; allowsDerivatives: boolean };
  };
  bodyDigest: string;
  files: { audio: File; instrumental: File; vocals: File };
  hashes: { audio: string; instrumental: string; vocals: string };
  cover?: SavedCover;
  /** Kept by the community beside the song, never in `body`: nothing that is
   * signed or sealed names an artist. */
  artist?: { name: string; stored: boolean };
  submissionId?: string;
  postId?: string;
  jobId?: string;
  master: boolean;
  stems: { instrumental: boolean; vocals: boolean };
  pending: SongCommand | null;
  /** An explicit refusal before admission is different from a lost answer. */
  sealRefused?: boolean;
  choiceRevision?: string;
  /** An unresolved submission kept until this different recording is done. */
  previous?: CommunitySongDraft;
  /** The only previous picture a deliberate change may replace. */
  priorCover?: { sha256: string; revision?: string };
  job?: CommunityJobView;
  /** Edit song was pressed: only what the form held, with nothing sent under
   * this request key. The form is open, and the next Post saves it anew. */
  editing?: true;
}
type CapturedSong = Pick<CommunitySongDraft, "body" | "bodyDigest" | "hashes" | "files">;
type StoredSongCover = Omit<SavedCover, "file"> & {
  file: File | StoredFileBytes | null;
};
type StoredSongDraft = Omit<CommunitySongDraft, "files" | "cover" | "previous"> & {
  previous?: StoredSongDraft;
  files: {
    audio: File | StoredFileBytes;
    instrumental: File | StoredFileBytes;
    vocals: File | StoredFileBytes;
  };
  cover?: StoredSongCover;
};

const boundedSongFile = (value: File | StoredFileBytes, maxBytes: number) =>
  value instanceof File
    ? Number.isSafeInteger(value.size) && value.size > 0 && value.size <= maxBytes
    : isStoredFileBytes(value, maxBytes);

const validStoredCover = (cover: StoredSongCover | undefined) =>
  !cover ||
  (cover.file === null
    ? cover.sha256 === null
    : boundedSongFile(cover.file, MAX_ARTWORK_BYTES) &&
      typeof cover.sha256 === "string");

interface SongStorage extends ScopedStorage<CommunitySongDraft> {
  revision?(): number | null;
  lastClose?(master: string): number;
  lastVersionClose?(version: string): number;
  hasClosedVersion?(revision: number): boolean;
  save(value: CommunitySongDraft, closedMaster?: string, closedVersion?: string): Promise<void>;
  remove(closedMaster?: string, closedVersion?: string): Promise<void>;
}

export function createBrowserSongStorage(
  owner: CommunityOwner,
  platform?: BrowserStoragePlatform,
): SongStorage {
  let useBytes = false;
  const store = createScopedBrowserStorage<StoredSongDraft>({
    accountId: owner.accountId,
    communityId: owner.communityId,
    kind: "song",
    // New posts and edits take new request IDs. An unfinished upload can
    // also change its cover. Polls, including those below it, do neither.
    sameRelease: (before, after) => {
      let a: StoredSongDraft | undefined = before, b: StoredSongDraft | undefined = after;
      while (a && b) {
        if (a.requestId !== b.requestId || a.cover?.sha256 !== b.cover?.sha256 ||
            a.artist?.name !== b.artist?.name) return false;
        a = a.previous;
        b = b.previous;
      }
      return !a && !b;
    },
    signal: owner.signal,
    platform,
    validate: (value) => {
      const seen = new Set<string>();
      for (let draft: StoredSongDraft | undefined = value; draft; draft = draft.previous) {
        if (seen.has(draft.requestId) || draft.accountId !== owner.accountId ||
            draft.communityId !== owner.communityId || "session" in draft || "csrf" in draft)
          throw new Error("Saved song ownership changed.");
        seen.add(draft.requestId);
        if (
          draft.version !== "pirate.community-song-draft/1" ||
          draft.authorId !== owner.authorId ||
          ![
            draft.files.audio,
            draft.files.instrumental,
            draft.files.vocals,
          ].every((file) => boundedSongFile(file, SONG_BYTES)) ||
          !validStoredCover(draft.cover)
        )
          throw new Error("Saved release File/authority is unavailable.");
      }
    },
  });
  // Translate only storage failures. Errors from work inside the exclusive
  // lock may be upload or validation failures and need their own handling.
  function storageError(failure: unknown, message: string): never {
    throw new SongFormError(failure instanceof ReleaseChanged
      ? CHANGED
      : message);
  }
  const decodeDraft = (draft: StoredSongDraft): CommunitySongDraft => {
    const { cover, previous, ...rest } = draft;
    const audio = draft.files.audio;
    const instrumental = draft.files.instrumental;
    const vocals = draft.files.vocals;
    const coverFile = cover?.file;
    if (
      !(audio instanceof File) ||
      !(instrumental instanceof File) ||
      !(vocals instanceof File) ||
      (coverFile !== undefined && coverFile !== null && !(coverFile instanceof File))
    ) {
      useBytes = true;
    }
    return {
      ...rest,
      ...(previous ? { previous: decodeDraft(previous) } : {}),
      files: {
        audio: decodeStoredFile(audio),
        instrumental: decodeStoredFile(instrumental),
        vocals: decodeStoredFile(vocals),
      },
      ...(cover
        ? {
            cover: {
              ...cover,
              file:
                cover.file === null
                  ? null
                  : decodeStoredFile(cover.file),
            },
          }
        : {}),
    };
  };
  const encodeDraft = async (
    draft: CommunitySongDraft,
  ): Promise<StoredSongDraft> => {
    const [audio, instrumental, vocals, coverFile] = await Promise.all([
      encodeStoredFile(draft.files.audio),
      encodeStoredFile(draft.files.instrumental),
      encodeStoredFile(draft.files.vocals),
      draft.cover?.file ? encodeStoredFile(draft.cover.file) : Promise.resolve(null),
    ]);
    const { previous, ...rest } = draft;
    return {
      ...rest,
      ...(previous ? { previous: await encodeDraft(previous) } : {}),
      files: { audio, instrumental, vocals },
      ...(draft.cover
        ? {
            cover: {
              ...draft.cover,
              file: draft.cover.file ? coverFile : null,
            },
          }
        : {}),
    };
  };
  return {
    exclusive: store.exclusive,
    revision: store.revision,
    lastClose: store.lastClose,
    lastVersionClose: store.lastVersionClose,
    hasClosedVersion: store.hasClosedVersion,
    load: () =>
      store
        .load()
        .then((value) => (value ? decodeDraft(value) : null))
        .catch((failure) =>
          storageError(
            failure,
            "Couldn’t check your saved song. Check browser storage and try again.",
          ),
        ),
    save: async (value: CommunitySongDraft, closedMaster?: string, closedVersion?: string) => {
      try {
        if (
          ![
            value.files.audio,
            value.files.instrumental,
            value.files.vocals,
          ].every((file) => boundedSongFile(file, SONG_BYTES)) ||
          !validCover(value.cover) ||
          (value.cover?.file && !boundedSongFile(value.cover.file, MAX_ARTWORK_BYTES))
        ) {
          throw new Error("Saved release File/authority is unavailable.");
        }
        if (!useBytes) {
          try {
            await store.save(value, closedMaster, closedVersion);
            return;
          } catch (error) {
            if (!(error instanceof UnsupportedFileWrite)) throw error;
          }
        }
        await store.save(await encodeDraft(value), closedMaster, closedVersion);
        useBytes = true;
      } catch (failure) {
        storageError(
          failure,
          "Couldn’t save this song in your browser. Check free space and try again.",
        );
      }
    },
    remove: (closedMaster, closedVersion) =>
      store
        .remove(closedMaster, closedVersion)
        .catch((failure) =>
          storageError(failure, "Couldn’t remove the saved song. Try again."),
        ),
  };
}
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(value);
const digest = (body: object) => fileHash(new Blob([JSON.stringify(body)]));
// Bind the same choices as Post, excluding upload progress and request IDs.
const songVersion = (
  song: Pick<CommunitySongDraft, "bodyDigest" | "hashes">,
  artist: string | undefined,
  cover: SavedCover | undefined,
) => digest([song.bodyDigest, song.hashes.audio, song.hashes.instrumental,
  song.hashes.vocals, artist?.trim() ?? "", cover?.sha256 ?? null, cover?.source ?? null]);

function locate(head: CommunitySongDraft | null, matches: (song: CommunitySongDraft) => boolean) {
  const newer: CommunitySongDraft[] = [];
  let draft = head;
  while (draft && !matches(draft)) {
    newer.push(draft);
    draft = draft.previous ?? null;
  }
  return { draft, newer };
}

function withNewer(newer: CommunitySongDraft[], draft?: CommunitySongDraft) {
  return newer.reduceRight<CommunitySongDraft | undefined>(
    (previous, song) => ({ ...song, previous }), draft,
  );
}

/** The server's own step count, or nothing when it sent none that adds up. */
function publishProgress(value: CommunityJobView["progress"]) {
  return value &&
    Number.isSafeInteger(value.completed) &&
    Number.isSafeInteger(value.total) &&
    value.completed >= 0 &&
    value.total > 0 &&
    value.completed <= value.total
    ? { progress: { completed: value.completed, total: value.total } }
    : {};
}
interface SongChoices {
  revision: string;
  artist: string | null;
  artwork: string | null;
  artistRemoved?: boolean;
  artworkRemoved?: boolean;
  artworkMissing?: boolean;
}
interface OwnedUpload {
  submissionId: string;
  postId: string;
  state: string;
  audioSha256?: string;
  audioBytes?: number;
  choices?: SongChoices;
}
const choicesChanged = () => new SongFormError(
  "The artist or cover changed on the site. Your choices are still here. Use Edit song to keep your version.",
);
const uncertainSeal = (draft: CommunitySongDraft) => draft.pending === "seal" && !draft.sealRefused;
const unconfirmed = () => new SongFormError("It may already be posted. Your song is saved here.");

const phases = [...RUNNING_PHASES, "published", "held", "failed"];

/** The two codes under which a running job waits on the publishing permission.
 * The server takes no resume for them, so on "uncertain" it answers resumable
 * false. */
function waitsOnPermission(
  code: string | null,
): code is "publication_permission_ended" | "publication_upload_unclear" {
  return (
    code === "publication_permission_ended" ||
    code === "publication_upload_unclear"
  );
}

/** Decentralized song publication protocol; no legacy form runtime, creator
 * provider or synthesized receipt. */
export class CommunitySongController {
  private record: CommunitySongDraft | null = null;
  // The form owns this revision, independently of the jobs watching the
  // same slot. A tombstone also has a revision, even for a blank form.
  private formRevision?: number | null;
  // A warning acknowledges a change without moving the form's opening time.
  private reviewedRevision?: number | null;
  private setAside = false;
  another() {
    const draft = this.require();
    if (this.busy || (!draft.jobId && draft.pending !== "seal")) throw new SavedCopyGone();
    // Keep the original in storage until we can save both atomically.
    this.setAside = true;
    this.record = null;
  }
  // Rebuilt under the lock on every action. Selection alone never reorders storage.
  private newer: CommunitySongDraft[] = [];
  private readonly list: (head: CommunitySongDraft | null) => void;
  // Keep the last conflict separate from the editable copy in this.record.
  private conflict?: CommunitySongDraft;
  private verifiedJobId?: string;
  private busy = false;
  private generation = 0;
  private operationGeneration = 0;
  private uploadAbort: AbortController | undefined;
  private readonly owner: CommunityOwner;
  private readonly store: SongStorage;
  private readonly http: CommunityHttp;
  private readonly changed: (record: CommunitySongDraft | null) => void;
  private readonly progress: (progress: SongUploadProgress | null) => void;
  private readonly uploadWait?: UploadLeaseWait;
  constructor(ports: {
    owner: CommunityOwner;
    store: SongStorage;
    http: CommunityHttp;
    onChange?: (record: CommunitySongDraft | null) => void;
    onList?: (head: CommunitySongDraft | null) => void;
    onProgress?: (progress: SongUploadProgress | null) => void;
    uploadWait?: UploadLeaseWait;
  }) {
    this.owner = ports.owner;
    this.store = ports.store;
    this.http = ports.http;
    this.list = ports.onList ?? (() => {});
    this.changed = ports.onChange ?? (() => {});
    this.progress = ports.onProgress ?? (() => {});
    this.uploadWait = ports.uploadWait;
  }
  get current() {
    return this.record;
  }
  get working() {
    return this.busy;
  }
  pause() {
    this.generation++;
    this.uploadAbort?.abort();
    this.progress(null);
  }
  private assertActive() {
    this.owner.assert();
    if (this.operationGeneration !== this.generation) throw new ReleaseStopped();
  }
  private require() {
    if (!this.record) throw new Error("No saved release.");
    return this.record;
  }
  private async save(next: CommunitySongDraft) {
    const head = withNewer(this.newer, next)!;
    await this.store.save(head);
    this.list(head);
    this.conflict = undefined;
    this.record = next;
    if (this.owner.active() && this.operationGeneration === this.generation)
      this.changed(next);
  }
  private async exclusive<T>(
    work: () => Promise<T>,
    check?: (saved: CommunitySongDraft | null) => Promise<"keep editing" | void>,
    selection?: { requestId?: string },
  ) {
    if (this.busy) throw new Error("A release step is already in progress.");
    this.busy = true;
    this.operationGeneration = this.generation;
    try {
      return await this.store.exclusive(async () => {
        this.assertActive();
        // Loading the slot does not make it this form's song. Check it under
        // the lock before either the form or the job observer can see it.
        let head = await this.store.load();
        if (selection && head?.previous) head = await this.findBuriedJobs(head);
        this.list(head);
        const openingEdit = this.record?.editing ? this.record.requestId : undefined;
        const requestId = selection ? selection.requestId : this.record?.requestId;
        const slot = locate(head, song => !requestId || song.requestId === requestId);
        if (selection && requestId && !slot.draft) throw new SavedCopyGone();
        // A missing held copy must go through conflict handling against today's head.
        const saved = slot.draft ?? head;
        this.newer = slot.draft ? slot.newer : [];
        if (saved) await this.validate(saved);
        const decision = await check?.(saved);
        this.assertActive();
        // A confirmed new post saves directly from the open editing form.
        // Announcing an empty slot first would erase the form before that save.
        if (decision !== "keep editing") {
          this.conflict = undefined;
          this.record = saved;
          this.changed(saved);
          this.assertActive();
        }
        try {
          return await work();
        } finally {
          // A refusal leaves the same edit open. A saved replacement has
          // its own request even if the subsequent upload failed.
          const sameEdit = this.record?.editing && this.record.requestId === openingEdit;
          if (!sameEdit && (decision !== "keep editing" || this.record)) {
            this.formRevision = this.store.revision?.();
            this.reviewedRevision = undefined;
          }
        }
      });
    } finally {
      this.busy = false;
    }
  }
  private async validate(draft: CommunitySongDraft) {
    if (
      draft.version !== "pirate.community-song-draft/1" ||
      draft.accountId !== this.owner.accountId ||
      draft.communityId !== this.owner.communityId ||
      draft.authorId !== this.owner.authorId ||
      draft.bodyDigest !== (await digest(draft.body)) ||
      draft.body.audioBytes !== draft.files.audio.size
    )
      throw new Error("Saved release authority or request changed.");
    if (!draft.jobId)
      for (const slot of ["audio", "instrumental", "vocals"] as const)
        if ((await fileHash(draft.files[slot])) !== draft.hashes[slot])
          throw new Error("Saved release recording changed.");
    if (
      !draft.jobId &&
      draft.cover?.file &&
      (await fileHash(draft.cover.file)) !== draft.cover.sha256
    )
      throw new Error("Saved release cover changed.");
    if (draft.hashes.audio !== draft.body.audioSha256)
      throw new Error("Saved master digest changed.");
  }
  private async capture(input: SongReleaseInput, rating: "general" | "adult" = "general") {
    if (!songCapability(this.owner.current).allowed)
      throw new SongFormError(songCapability(this.owner.current).reason);
    for (const file of [input.file, input.instrumental, input.vocals]) {
      const issue = mp3Issue(file);
      if (issue) throw new SongFormError(issue);
    }
    if (
      !input.title.trim() ||
      input.title.length > 200 ||
      (input.artist ?? "").length > 200 ||
      input.lyrics.length > 32768 ||
      input.language.length > 35 ||
      !/^(und|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/.test(input.language) ||
      input.lyrics.split(/\r?\n/).filter((line) => line.trim()).length > 2000
    )
      throw new SongFormError("Check the title and lyrics.");
    const policy = this.owner.current.capabilities.policyVersion;
    let terms: { revision: 1; allowsDerivatives: boolean } | undefined;
    if (policy === CATALOG_RELEASE_POLICY) {
      if (typeof input.allowsDerivatives !== "boolean")
        throw new SongFormError(
          "This song’s reuse setting is missing. Start again.",
        );
      terms = { revision: 1, allowsDerivatives: input.allowsDerivatives };
    }
    const hashes = {
      audio: await fileHash(input.file),
      instrumental: await fileHash(input.instrumental),
      vocals: await fileHash(input.vocals),
    };
    const body = {
      title: input.title.trim(),
      language: input.language,
      lyrics: input.lyrics,
      original: true as const,
      acceptedPolicy: policy,
      audioSha256: hashes.audio,
      audioBytes: input.file.size,
      ...(requiresDeclaredRating(policy) ? { rating } : {}),
      ...(terms ? { terms } : {}),
    };
    return {
      body,
      bodyDigest: await digest(body),
      hashes,
      files: {
        audio: input.file,
        instrumental: input.instrumental,
        vocals: input.vocals,
      },
    };
  }
  private async command<T>(
    kind: SongCommand,
    request: () => Promise<T>,
    accept: (reply: T) => CommunitySongDraft,
  ) {
    this.assertActive();
    const context = this.owner.current;
    if (
      !context.session.publisher ||
      !context.capabilities.upload ||
      !context.capabilities.publication ||
      context.capabilities.policyVersion !== this.require().body.acceptedPolicy
    )
      throw new Error(
        "Publishing authority or captured release policy changed.",
      );
    const before = this.require();
    await this.save({ ...before, pending: kind, ...(kind === "seal" ? { sealRefused: false } : {}) });
    try {
      this.assertActive();
    } catch (error) {
      // A publish request that was never sent must not be remembered as sent.
      if (kind === "seal") await this.save(before);
      throw error;
    }
    const reply = await request();
    await this.save({ ...accept(reply), pending: null }); // Save even a late canonical reply.
    this.assertActive();
  }
  /** The server deletes old uploads that were never sent for publishing. The
   * song stays here, ready to be uploaded again. It keeps its request key:
   * repeated requests then make one upload, and an upload that does still
   * exist is handed back instead of a second one being started. */
  private async forgetUpload() {
    this.assertActive();
    if (uncertainSeal(this.require())) throw unconfirmed();
    const { submissionId, postId, job, cover, artist, priorCover, choiceRevision, ...kept } = this.require();
    await this.save({
      ...kept,
      master: false,
      stems: { instrumental: false, vocals: false },
      pending: null,
      ...(cover ? { cover: { ...cover, stored: false } } : {}),
      ...(artist ? { artist: { ...artist, stored: false } } : {}),
    });
  }
  /** Only an owned primary read can confirm the choices or a deleted upload. */
  private async ownedUpload(draft: CommunitySongDraft) {
    try {
      const reply = await this.http<OwnedUpload>(
        `/api/uploads/${draft.submissionId}`,
      );
      this.assertActive();
      if (reply.submissionId !== draft.submissionId || reply.postId !== draft.postId ||
          (reply.audioSha256 !== undefined && reply.audioSha256 !== draft.hashes.audio) ||
          (reply.audioBytes !== undefined && reply.audioBytes !== draft.body.audioBytes))
        throw new SongFormError("This upload could not be confirmed.");
      // This read names no job; the one already known stands.
      return { ...reply, jobId: draft.jobId ?? null };
    } catch (error) {
      if (
        draft.jobId ||
        !(error instanceof CommunityPortError) ||
        error.status !== 404 ||
        error.code !== "submission_not_found"
      )
        throw error;
      await this.forgetUpload();
      return undefined;
    }
  }
  private async recoverUploads(preparing = false) {
    const draft = this.require();
    if (!draft.submissionId) {
      if (uncertainSeal(draft)) throw unconfirmed();
      return;
    }
    const page = await this.http<{ uploads: CommunityUploadView[] }>(
      "/api/uploads",
    );
    this.assertActive();
    const matches = page.uploads.filter(
      (row) => row.submissionId === draft.submissionId,
    );
    const listed = matches[0];
    // The list is bounded and may lag. Read choices on the primary, including
    // on Prepare and Publish. A known job never needs another optional write.
    const compare = preparing && (draft.artist || draft.cover || uncertainSeal(draft));
    const needItem = !listed || (compare && !listed.jobId);
    const item = needItem ? await this.ownedUpload(draft) : undefined;
    const row = needItem ? item : listed;
    if (row === undefined) return;
    if (
      !row ||
      matches.length > 1 || (listed && listed.postId !== draft.postId) ||
      row.postId !== draft.postId ||
      (draft.jobId && row.jobId !== draft.jobId)
    )
      throw new Error(
        "The saved submission could not be confirmed in its account.",
      );
    if (row.jobId && !id(row.jobId))
      throw new Error("Canonical job identity is unavailable.");
    if (row.jobId) {
      await this.save({ ...draft, jobId: row.jobId, master: true, pending: null });
      return;
    }
    const stems = await this.http<{
      stems: {
        slot: string;
        state: string;
        sha256: string;
        byteLength: number;
      }[];
    }>(`/api/uploads/${draft.submissionId}/stems`);
    const sealed = (slot: "instrumental" | "vocals") =>
      stems.stems.some(
        (value) =>
          value.slot === slot &&
          value.state === "sealed" &&
          value.sha256 === draft.hashes[slot] &&
          value.byteLength === draft.files[slot].size,
      );
    // Lease expiry alone never changes an uploading row. Its matching PUT
    // can reclaim it. Once a seal may have landed no file may be replaced.
    const unfinished = ["reserved", "uploading"].includes(row.state);
    const master = !unfinished && (draft.master || ["uploaded", "sealed", ...phases].includes(row.state));
    if (uncertainSeal(draft) && (!["uploaded", "sealed"].includes(row.state) ||
        !sealed("instrumental") || !sealed("vocals"))) throw unconfirmed();
    const pending =
      (draft.pending === "audio" && master) ||
      (draft.pending === "seal" && draft.sealRefused && unfinished) ||
      (draft.pending?.startsWith("instrumental-") && sealed("instrumental")) ||
      (draft.pending?.startsWith("vocals-") && sealed("vocals"))
        ? null
        : draft.pending;
    await this.save({
      ...this.require(),
      master,
      pending,
      stems: { instrumental: sealed("instrumental"), vocals: sealed("vocals") },
    });
    this.assertActive();
    return item;
  }
  // The owned list is bounded. Only a unique, matching positive answer
  // can settle a buried seal. Missing or unreadable rows change nothing.
  private async findBuriedJobs(head: CommunitySongDraft) {
    const chain: CommunitySongDraft[] = [];
    for (let song: CommunitySongDraft | undefined = head; song; song = song.previous) chain.push(song);
    if (!chain.some((song, index) => index && !song.jobId && uncertainSeal(song))) return head;
    const page = await this.http<{ uploads: CommunityUploadView[] }>("/api/uploads").catch(() => null);
    this.assertActive();
    if (!Array.isArray(page?.uploads)) return head;
    let changed = false;
    for (let i = 1; i < chain.length; i++) {
      const song = chain[i]!;
      if (song.jobId || !song.submissionId || !uncertainSeal(song)) continue;
      const rows = page.uploads.filter(row => row.submissionId === song.submissionId);
      const row = rows[0];
      if (rows.length !== 1 || !row || row.postId !== song.postId || !id(row.jobId)) continue;
      await this.validate(song);
      chain[i] = { ...song, jobId: row.jobId, pending: null, master: true };
      changed = true;
    }
    if (!changed) return head;
    this.assertActive();
    const updated = withNewer(chain)!;
    await this.store.save(updated);
    return updated;
  }
  restore(keepForm?: () => boolean, requestId?: string) {
    let kept = false;
    return this.exclusive(async () => {
      if (kept) return null;
      this.setAside = false;
      // An accepted job has nothing left to upload. Reading the uploads again
      // would only let a failed read keep the song from being watched.
      if (this.record?.submissionId && !this.record.jobId)
        await this.recoverUploads();
      return this.record;
    }, async () => {
      // The lock can be held for an entire upload. Recheck after loading
      // and validating the slot, before announcing any saved song.
      if (keepForm?.()) {
        kept = true;
        this.formRevision ??= this.store.revision?.();
        return "keep editing";
      }
    }, { requestId });
  }
  private reportUploadProgress(draft: CommunitySongDraft) {
    if (!this.owner.active() || this.operationGeneration !== this.generation)
      return;
    const completedFiles =
      (draft.master ? 1 : 0) +
      (draft.stems.instrumental ? 1 : 0) +
      (draft.stems.vocals ? 1 : 0);
    this.progress({ completedFiles, totalFiles: 3 });
  }
  private async putWaitingForLease<T>(
    inProgressCode: "upload_in_progress" | "stem_upload_in_progress",
    send: () => Promise<T>,
  ): Promise<T> {
    const budgetMs = this.uploadWait?.budgetMs ?? UPLOAD_LEASE_WAIT_BUDGET_MS;
    const initialMs = this.uploadWait?.initialMs ?? UPLOAD_LEASE_INITIAL_MS;
    const maxStepMs = this.uploadWait?.maxStepMs ?? UPLOAD_LEASE_MAX_STEP_MS;
    const now = this.uploadWait?.now ?? Date.now;
    const sleep = this.uploadWait?.sleep ?? abortableSleep;
    const started = now();
    let fallback = initialMs;
    let hide: (() => void) | undefined;
    try {
      for (;;) {
        this.assertActive();
        try {
          return await send();
        } catch (error) {
          this.assertActive();
          if (
            !(error instanceof CommunityPortError) ||
            error.status !== 409 ||
            error.code !== inProgressCode
          )
            throw error;
          const remaining = budgetMs - (now() - started);
          if (remaining <= 0) throw error;
          const step =
            error.retryAfterMs !== undefined
              ? error.retryAfterMs + 1_000
              : fallback;
          if (error.retryAfterMs === undefined)
            fallback = Math.min(maxStepMs, fallback * 2);
          const delay = Math.min(step, remaining);
          hide ??= showUploadWait();
          const signal = this.uploadAbort
            ? AbortSignal.any([this.owner.signal, this.uploadAbort.signal])
            : this.owner.signal;
          try {
            await sleep(delay, signal);
          } catch (aborted) {
            this.assertActive();
            throw aborted;
          }
        }
      }
    } finally {
      hide?.();
    }
  }
  private async prepareSaved() {
    // First: an upload the server has deleted is forgotten here, and the same
    // press goes on to make a new one.
    let item = await this.recoverUploads(true);
    let draft = this.require();
    if (!draft.submissionId) {
      this.reportUploadProgress(draft);
      await this.command(
        "reserve",
        () =>
          this.http<{ submissionId: string; postId: string; state: string }>(
            "/api/uploads",
            jsonWrite(draft.body, { "idempotency-key": draft.requestId }),
          ),
        (reply) => {
          if (!id(reply.submissionId) || !/^0x[0-9a-f]{64}$/.test(reply.postId))
            throw new Error("Reservation reply identity is uncertain.");
          return {
            ...this.require(),
            submissionId: reply.submissionId,
            postId: reply.postId,
          };
        },
      );
      item = await this.recoverUploads(true);
      if (!this.require().submissionId)
        throw new Error("The new upload could not be confirmed.");
    }
    draft = this.require();
    if (draft.jobId || item?.state === "sealed") return;
    if (draft.cover || draft.artist || uncertainSeal(draft))
      await this.compareChoices(item?.choices);
    await this.saveCover();
    await this.saveArtist();
    draft = this.require();
    this.reportUploadProgress(draft);
    if (!draft.master) {
      this.uploadAbort = new AbortController();
      try {
        await this.command(
          "audio",
          () =>
            this.putWaitingForLease("upload_in_progress", () =>
              this.http<{ uploaded: boolean }>(
                `/api/uploads/${draft.submissionId}/audio`,
                {
                  method: "PUT",
                  headers: { "content-type": "audio/mpeg" },
                  body: draft.files.audio,
                },
                this.uploadAbort!.signal,
              ),
            ),
          (reply) => {
            if (reply.uploaded !== true)
              throw new Error("Master upload acknowledgement is uncertain.");
            return { ...this.require(), master: true };
          },
        );
      } finally {
        this.uploadAbort = undefined;
      }
      this.reportUploadProgress(this.require());
    }
    for (const slot of ["instrumental", "vocals"] as const) {
      draft = this.require();
      if (draft.stems[slot]) continue;
      await this.command(
        `${slot}-reserve`,
        () =>
          this.http<{
            stem: {
              slot: string;
              sha256: string;
              byteLength: number;
              state: string;
            };
          }>(
            `/api/uploads/${draft.submissionId}/stems/${slot}`,
            jsonWrite({
              sha256: draft.hashes[slot],
              byteLength: draft.files[slot].size,
            }),
          ),
        (reply) => {
          if (
            reply.stem.slot !== slot ||
            reply.stem.sha256 !== draft.hashes[slot] ||
            reply.stem.byteLength !== draft.files[slot].size
          )
            throw new Error("Stem reservation changed immutable recording.");
          return this.require();
        },
      );
      this.uploadAbort = new AbortController();
      try {
        await this.command(
          `${slot}-upload`,
          () =>
            this.putWaitingForLease("stem_upload_in_progress", () =>
              this.http<{ sealed: boolean }>(
                `/api/uploads/${draft.submissionId}/stems/${slot}`,
                {
                  method: "PUT",
                  headers: { "content-type": "audio/mpeg" },
                  body: draft.files[slot],
                },
                this.uploadAbort!.signal,
              ),
            ),
          (reply) => {
            if (reply.sealed !== true)
              throw new Error("Stem seal acknowledgement is uncertain.");
            return {
              ...this.require(),
              stems: { ...this.require().stems, [slot]: true },
            };
          },
        );
      } finally {
        this.uploadAbort = undefined;
      }
      this.reportUploadProgress(this.require());
    }
    this.reportUploadProgress(this.require());
  }
  private async compareChoices(remote?: SongChoices) {
    const draft = this.require(), { artist, cover, priorCover } = draft;
    if (!remote || !id(remote.revision) ||
        (remote.artistRemoved !== undefined && typeof remote.artistRemoved !== "boolean") ||
        (remote.artworkMissing !== undefined && typeof remote.artworkMissing !== "boolean") ||
        (remote.artworkRemoved !== undefined && typeof remote.artworkRemoved !== "boolean") ||
        !(remote.artist === null || typeof remote.artist === "string") ||
        !(remote.artwork === null || (typeof remote.artwork === "string" && /^0x[0-9a-f]{64}$/.test(remote.artwork))))
      throw new SongFormError("Couldn’t check the artist and cover. Try again.");
    const sameArtist = remote.artist === (artist?.name ?? null);
    const sameCover = remote.artwork === (cover?.sha256 ?? null);
    if (uncertainSeal(draft) && (!sameArtist || !sameCover || remote.artworkMissing)) throw unconfirmed();
    const replacing = priorCover && priorCover.sha256 === remote.artwork &&
      (!priorCover.revision || priorCover.revision === remote.revision);
    if ((!sameArtist && (remote.artist !== null || remote.artistRemoved)) ||
        (!sameCover && !replacing && (remote.artwork !== null || remote.artworkRemoved)))
      throw choicesChanged();
    // A PUT with an unreadable acknowledgement can be replayed against the
    // same revision. The service preserves the existing object in that case.
    const stored = sameCover && !remote.artworkMissing && (cover?.stored || draft.pending !== "cover");
    await this.save({
      ...draft,
      choiceRevision: remote.revision,
      ...(artist ? { artist: { ...artist, stored: sameArtist } } : {}),
      ...(cover ? { cover: { ...cover, stored } } : {}),
    });
  }
  private revisionHeader() {
    return { "x-pirate-song-revision": this.require().choiceRevision ?? "initial" };
  }
  private async saveArtist() {
    const { artist, submissionId, jobId } = this.require();
    if (!artist || artist.stored || jobId) return;
    try {
      await this.command(
        "artist",
        () =>
          this.http<{ artist: string; revision: string }>(`/api/uploads/${submissionId}/artist`, {
            ...jsonWrite({ artist: artist.name }, this.revisionHeader()),
            method: "PUT",
          }),
        (reply) => {
          if (reply.artist !== artist.name || !id(reply.revision))
            throw new Error("Artist acknowledgement is uncertain.");
          return { ...this.require(), choiceRevision: reply.revision, artist: { ...artist, stored: true } };
        },
      );
    } catch (error) {
      if (
        error instanceof CommunityPortError &&
        error.status === 409 &&
        error.code === "artist_already_final"
      )
        throw new SongFormError(STILL_FINISHING);
      throw error;
    }
  }
  private async saveCover() {
    const { cover, submissionId, jobId } = this.require();
    if (!cover || cover.stored || jobId) return;
    this.uploadAbort = new AbortController();
    const { signal } = this.uploadAbort;
    try {
      await this.command(
        "cover",
        () => storeCover(this.http, submissionId!, cover, signal, this.revisionHeader()),
        (reply) => {
          if (!id(reply.revision) || (cover.sha256 === null ? reply.artwork !== null : reply.artwork?.sha256 !== cover.sha256))
            throw new Error("Cover upload acknowledgement is uncertain.");
          return { ...this.require(), choiceRevision: reply.revision, cover: { ...cover, stored: true } };
        },
      );
    } catch (error) {
      // The song is sealed or its upload is being removed, so no other cover
      // would do better. A later try finds out which.
      if (
        error instanceof CommunityPortError &&
        error.status === 409 &&
        error.code === "artwork_already_final"
      )
        throw new SongFormError(STILL_FINISHING);
      if (error instanceof CommunityPortError && error.code === "song_choices_changed")
        throw choicesChanged();
      // The author can change the cover; trying the same one again cannot work.
      if (
        error instanceof CommunityPortError &&
        [400, 409, 413, 415].includes(error.status)
      )
        throw new CoverError("That image didn’t work. Choose another.");
      throw error;
    } finally {
      this.uploadAbort = undefined;
    }
  }
  private async saveNew(
    input: SongReleaseInput | undefined,
    previous: CommunitySongDraft | undefined,
    captured?: CapturedSong,
  ) {
    if (!input) throw new SongFormError("Add the full song, instrumental and vocals.");
    captured ??= await this.capture(input);
    for (let prior = previous; prior; prior = prior.previous)
      if (prior.hashes.audio === captured.hashes.audio)
        throw new SongFormError("This recording may already be posted. Choose a different song.");
    const cover = await savedCover(undefined, input.cover, input.coverSource);
    this.assertActive();
    await this.save({
      version: "pirate.community-song-draft/1",
      accountId: this.owner.accountId,
      communityId: this.owner.communityId,
      authorId: this.owner.authorId,
      requestId: crypto.randomUUID(),
      ...captured,
      ...(previous ? { previous } : {}),
      ...(cover ? { cover } : {}),
      ...(input.artist?.trim() ? { artist: { name: input.artist.trim(), stored: false } } : {}),
      master: false,
      stems: { instrumental: false, vocals: false },
      pending: null,
    });
  }
  private write<T>(
    step: "prepare" | "post",
    input: SongReleaseInput | undefined,
    work: () => Promise<T>,
  ) {
    const held = this.record;
    let cover: SavedCover | undefined;
    let previous: CommunitySongDraft | undefined;
    let interrupted: CommunitySongDraft | undefined;
    let captured: CapturedSong | undefined;
    const matches = (next: CapturedSong, song: CommunitySongDraft) =>
      next.bodyDigest === song.bodyDigest &&
      next.hashes.instrumental === song.hashes.instrumental &&
      next.hashes.vocals === song.hashes.vocals &&
      (input?.artist?.trim() ?? "") === (song.artist?.name ?? "");
    const check = async (current: CommunitySongDraft | null) => {
      const revision = this.store.revision?.();
      const opening = this.formRevision;
      const openForm = !held && step === "post" && opening != null;
      const editing = step === "post" && held?.editing;
      const conflict = editing ? this.conflict : undefined;
      const reviewed = revision != null && revision === this.reviewedRevision;
      if (current?.editing && held?.requestId === current.requestId) {
        // Another tab can post and close the form's replacement above
        // this edit, leaving its original request intact underneath.
        if (input && opening != null && revision !== opening) {
          captured = await this.capture(input);
          const close = this.store.lastClose?.(captured.hashes.audio) ?? 0;
          if (close > opening) {
            const choice = await savedCover(undefined, input.cover, input.coverSource);
            const version = await songVersion(captured, input.artist, choice);
            if (!this.store.hasClosedVersion?.(close) || (this.store.lastVersionClose?.(version) ?? 0) > opening)
              throw new SongFormError("This recording may already be posted. Choose a different song.");
          }
        }
        // Replace just this live edit. An empty remainder must stay empty.
        previous = withNewer(this.newer, current.previous);
        this.newer = [];
        return;
      }
      if ((openForm || editing) && input && opening != null) {
        captured = await this.capture(input, held?.body.rating);
        const master = captured.hashes.audio;
        const close = this.store.lastClose?.(master) ?? 0;
        const closed = close > opening;
        const { draft: match, newer } = locate(current, song => song.hashes.audio === master);
        // A second editor can meet the first editor's replacement mid-upload.
        // Only a complete match can continue under the original request.
        if (match && !closed && !match.jobId && !match.editing && match.pending !== "seal" &&
            matches(captured, match) &&
            (await savedCover(match.cover, input.cover, input.coverSource)) === match.cover) {
          cover = match.cover;
          if (match === current) return;
          await this.validate(match);
          interrupted = { ...match, previous: withNewer(newer, match.previous) };
          return "keep editing" as const;
        }
        if (held?.editing && reviewed && conflict) {
          const choice = await savedCover(undefined, input.cover, input.coverSource);
          const original = matches(captured, held) &&
            (choice?.sha256 ?? null) === (held.cover?.sha256 ?? null);
          const version = await songVersion(captured, input.artist, choice);
          const spent = (this.store.lastVersionClose?.(version) ?? 0) > opening;
          // With only a master close from an older writer we cannot tell
          // which version was posted. Never infer permission from its absence.
          const unknown = closed ? !this.store.hasClosedVersion?.(close) : master === held.hashes.audio;
          if (original && !current) return;
          if (original || spent || unknown || match)
            throw new SongFormError("This recording may already be posted. Choose a different song.");
          previous = current ?? undefined;
          return "keep editing" as const;
        }
        if (openForm) {
          // A different song that the author already checked can have been
          // closed as suggested. Its close must be the only intervening change.
          const checkedClose = !current && this.conflict && this.reviewedRevision != null &&
            revision === this.reviewedRevision + 1 &&
            this.store.lastClose?.(this.conflict.hashes.audio) === revision;
          if (revision === opening || reviewed || checkedClose) {
            if (closed || match)
              throw new SongFormError("This recording may already be posted. Choose a different song.");
            previous = current ?? undefined;
            return "keep editing" as const;
          }
          if (this.setAside || !current || closed) {
            this.reviewedRevision = revision;
            throw new SongFormError(CHANGED);
          }
        }
      }
      // Preserve the open form while asking the author to review a conflict.
      const saved = current ?? conflict ?? (editing ? held : null);
      if (!input || !saved) return;
      const next = captured ?? await this.capture(input, saved.body.rating);
      cover = await savedCover(saved.cover, input.cover, input.coverSource);
      // Prepare can replace a refused cover. Post can also change the cover
      // on the unsent copy the author actually opened, until another tab does.
      const canChangeCover =
        current && !saved.jobId && !uncertainSeal(saved) &&
        ((step === "prepare" && !held && saved.cover?.stored === false) ||
          (held?.requestId === saved.requestId && held.cover?.sha256 === saved.cover?.sha256));
      // A later conflict may be an unrelated song. On every empty-slot
      // Post, also refuse a return to the original, including its cover.
      if (!current && held && matches(next, held) &&
          (cover?.sha256 ?? null) === (held.cover?.sha256 ?? null)) return;
      if (((openForm || editing) && current && !current.jobId) ||
          !matches(next, saved) || (!canChangeCover && cover !== saved.cover)) {
        this.assertActive();
        if (!current) {
          // A missing slot alone is never consent to recreate a draft. Check
          // again on the next Post in case the author reverted to that song.
          this.reviewedRevision = revision;
          this.conflict = saved;
          throw new SongFormError(
            "This draft is now only in this tab. The song may already be posted. Review your edits and press Post again to publish as a new song.",
          );
        }
        this.conflict = saved;
        this.reviewedRevision = revision;
        throw new SongFormError(
          "A different song or version is saved in another tab. Finish and close it there, or check your recording and press Post again.",
        );
      }
    };
    return this.exclusive(async () => {
      if (held && !this.record) throw new SavedCopyGone();
      if (held && !held.editing && this.record?.editing)
        throw new SongFormError("This song was changed in another tab.");
      if (held && !held.editing && this.record && held.requestId !== this.record.requestId)
        throw new SongFormError(CHANGED);
      if (step === "post" && this.newer.length && this.record &&
          !this.record.jobId && this.record.pending !== "seal") {
        interrupted = { ...this.record, previous: withNewer(this.newer, this.record.previous) };
        this.newer = [];
      }
      if (interrupted) await this.save(interrupted);
      if (this.record) this.reportUploadProgress(this.record);
      else this.progress({ completedFiles: 0, totalFiles: 3 });
      try {
        if (!this.record || this.record.editing) {
          await this.saveNew(input, previous, captured);
          this.setAside = false;
        } else if (input && !this.record.jobId && cover !== this.record.cover)
          await this.save({
            ...this.record, cover,
            ...(this.record.cover?.sha256 && this.record.cover.sha256 !== cover?.sha256 ? {
              priorCover: { sha256: this.record.cover.sha256,
                revision: this.record.cover.stored ? this.record.choiceRevision : undefined },
            } : {}),
          });
        return await work();
      } finally {
        this.progress(null);
      }
    }, check);
  }
  prepare(input?: SongReleaseInput) {
    return this.write("prepare", input, async () => {
      if (!this.require().jobId) await this.prepareSaved();
      return this.require();
    });
  }
  private async publishSaved(onPublishing?: () => void) {
    await this.prepareSaved();
    const draft = this.require();
    if (draft.jobId) return;
    try {
      await this.command(
        "seal",
        () => {
          onPublishing?.();
          return this.http<{ jobId: string; postId: string }>(
            `/api/uploads/${draft.submissionId}/seal`,
            jsonWrite({}, this.revisionHeader()),
          );
        },
        (reply) => {
          if (!id(reply.jobId) || reply.postId !== draft.postId)
            throw new Error("Seal reply changed submission identity.");
          return { ...this.require(), jobId: reply.jobId };
        },
      );
    } catch (error) {
      // A refusal of a replay says nothing about a previous lost answer.
      if (uncertainSeal(draft)) throw error;
      if (error instanceof CommunityPortError && error.status === 503 &&
          error.code === "owner_authorization_unavailable")
        await this.save({ ...this.require(), sealRefused: true });
      if (
        error instanceof CommunityPortError &&
        error.status >= 400 && error.status < 500 && error.status !== 408
      )
        await this.save({ ...this.require(), pending: null });
      throw error;
    }
  }
  publish() {
    const held = this.record;
    return this.exclusive(async () => {
      if (!this.record || this.record.editing) throw new Error("Prepare the saved release first.");
      if (!this.require().jobId) await this.publishSaved();
      return this.followPosting();
    }, async saved => {
      if (held && (held.requestId !== saved?.requestId || held.cover?.sha256 !== saved.cover?.sha256 ||
          held.artist?.name !== saved.artist?.name))
        throw new SongFormError(CHANGED);
    });
  }
  /** Post: save, upload and publish under one lock, so that a stop at any
   * point before the publish request leaves the song unpublished. */
  post(
    input?: SongReleaseInput,
    onPublishing?: () => void,
    onReadFailure?: (accepted: CommunitySongDraft) => SongSubmissionView,
  ) {
    return this.write("post", input, async () => {
      if (!this.require().jobId) await this.publishSaved(onPublishing);
      // Only a lost look at this accepted job can fall back to observation.
      try {
        return await this.followPosting();
      } catch (failure) {
        this.assertActive();
        const accepted = this.require();
        if (!onReadFailure || !accepted.jobId || !accepted.submissionId) throw failure;
        return onReadFailure(accepted);
      }
    });
  }
  /** Only a matching public entry and proof establish a link. A tolerated
   * outage (null) is different from a successful read without the song. */
  private async provedInFeed(draft: CommunitySongDraft, tolerate: boolean, signal?: AbortSignal) {
    const feed = await this.http<CommunityFeed>("/api/feed", {}, signal).catch((error) => {
      if (tolerate) return null;
      throw error;
    });
    this.assertActive();
    if (!feed) return null;
    const matches = feed.posts.filter(
      (post) =>
        post.manifest.postId === draft.postId &&
        post.manifest.authorId === draft.authorId,
    );
    // A successful read can show a withdrawal. A later outage cannot undo it.
    if (feed.communityId !== draft.communityId || matches.length !== 1) {
      this.verifiedJobId = undefined;
      return false;
    }
    type Proof = {
      schema: string;
      post: { communityId: string; postId: string; authorId: string };
      transactionHash: string;
    };
    let proof: Proof | null;
    try {
      proof = await this.http<Proof>(`/api/public/posts/${draft.postId}/proof`, {}, signal);
    } catch (error) {
      this.assertActive();
      // A 404 from the proof means the song was withdrawn, not an outage.
      if (error instanceof CommunityPortError && error.status === 404) {
        this.verifiedJobId = undefined;
        return false;
      }
      if (!tolerate) throw error;
      proof = null;
    }
    this.assertActive();
    if (!proof) return null;
    if (
      proof.schema !== "pirate.community-publication-proof/1" ||
      proof.post.communityId !== draft.communityId ||
      proof.post.postId !== draft.postId ||
      proof.post.authorId !== draft.authorId ||
      !proof.transactionHash ||
      proof.transactionHash !== matches[0].transactionHash
    )
      throw new Error("Published feed/proof identity changed.");
    return true;
  }
  private async readJob(draft: CommunitySongDraft, signal?: AbortSignal) {
    const job = await this.http<CommunityJobView>(
      `/api/jobs/${encodeURIComponent(draft.jobId!)}`,
      { headers: { "x-pirate-posting-steps": "1" } },
      signal,
    );
    // A page opened before an update must survive what the server says after it.
    // The job's identity and what may be resumed are held to what this page
    // knows; a phase or a reason it does not know reads as running.
    if (
      job.schema !== "pirate.publication-job-view/1" ||
      job.jobId !== draft.jobId ||
      job.submissionId !== draft.submissionId ||
      job.postId !== draft.postId ||
      typeof job.phase !== "string" ||
      !job.phase.trim() ||
      (job.resumable !== false &&
        !(
          job.resumable === true &&
          job.phase === "uncertain" &&
          // A posted song is not offered a resume either way, so nothing
          // hangs on the flag there.
          (songSavedReason(job) === "publication_posted" ||
            (songSavedReason(job) === null && !waitsOnPermission(job.errorCode)))
        ))
    )
      throw new Error("Job reply changed saved publication authority.");
    return job;
  }

  private async observeSaved(
    signal?: AbortSignal,
  ): Promise<SongSubmissionView> {
    const draft = this.require();
    if (!draft.jobId || !draft.submissionId)
      throw new Error("Publication job is not confirmed.");
    let answer: CommunityJobView;
    try {
      answer = await this.readJob(draft, signal);
    } catch (failure) {
      this.assertActive();
      if (!(failure instanceof CommunityPortError) || failure.status !== 404 ||
          failure.code !== "publication_job_not_found") throw failure;
      // An absent account job is not a refusal. Keep its receipt and files.
      // Even the owned upload read cannot rule out publication or a charge.
      const listed = await this.provedInFeed(draft, true, signal).catch(() => false);
      this.assertActive();
      if (listed) return {
        status: "published", submissionId: draft.submissionId, jobMissing: true,
        postId: draft.postId!, postHref: `/#song-${draft.postId}`,
      };
      return {
        status: "processing_failed", submissionId: draft.submissionId,
        reasonCode: failure.code, retryable: false,
      };
    }
    const detailed = Array.isArray(answer.steps) && answer.steps.length > 0;
    // An older server without steps can omit "posted". A detailed answer
    // without it means the song is no longer confirmed on the chain.
    const unposted = detailed && answer.posted !== true;
    const job: CommunityJobView =
      !unposted && draft.job?.posted === true && draft.job.jobId === answer.jobId
        ? { ...answer, posted: true }
        : answer;
    await this.save({
      ...this.require(),
      job,
      pending:
        draft.pending === "resume" && job.phase !== "uncertain"
          ? null
          : draft.pending,
    });
    this.assertActive();
    const progress = detailed
      ? { steps: job.steps, observedAt: job.observedAt }
      : publishProgress(job.progress);
    // Read like a running song, so that it turns published by itself.
    const reason = songSavedReason(job);
    const saved = reason && {
      status: "processing" as const,
      submissionId: draft.submissionId,
      phase: "publish" as const,
      reasonCode: reason,
    };
    if (unposted) this.verifiedJobId = undefined;
    const elapsed = (job.observedAt ?? 0) - (job.postedAt ?? job.publishedAt ?? 0);
    // The list can take a posted song before its job has ended.
    const early = job.phase !== "published" && reason === "publication_posted" &&
      RUNNING_PHASES.includes(job.phase);
    if (job.phase === "published" || early) {
      const linked = {
        status: "published" as const,
        submissionId: draft.submissionId,
        postId: draft.postId!,
        postHref: `/#song-${draft.postId}`,
      };
      const unlisted = (): SongSubmissionView => {
        if (saved && (early || !detailed || reason === "publication_outdated_posted" || elapsed >= 60_000))
          return saved;
        return {
          status: "reconciling",
          submissionId: job.submissionId,
          resumable: false,
          reasonCode: null,
          ...(saved ? { confirmed: true as const } : {}),
          ...(!detailed ? progress : {}),
        };
      };
      const unanswered = () => this.verifiedJobId === job.jobId ? linked : unlisted();
      const tolerate = early || (detailed && reason === "publication_posted");
      const listed = await this.provedInFeed(draft, tolerate, signal);
      if (listed === null) return unanswered();
      if (!listed) return unlisted();
      this.verifiedJobId = job.jobId;
      return linked;
    }
    if (saved) return saved;
    // The server says these two on any running phase, "uncertain" included.
    // Published has returned above, and held and failed are ends.
    if (
      waitsOnPermission(job.errorCode) &&
      !["held", "failed"].includes(job.phase)
    )
      return {
        status: "processing",
        submissionId: draft.submissionId,
        phase: ["admission", "catalog_reserve"].includes(job.phase)
          ? "analysis"
          : "publish",
        reasonCode: job.errorCode,
        ...progress,
      };
    // Without a resume it is only running, whatever the reason.
    if (job.phase === "uncertain" && job.resumable)
      return {
        status: "reconciling",
        submissionId: draft.submissionId,
        resumable: job.resumable,
        reasonCode: job.errorCode,
        ...progress,
      };
    if (["held", "failed"].includes(job.phase))
      return {
        status: "processing_failed",
        submissionId: draft.submissionId,
        reasonCode: job.errorCode ?? job.phase,
        retryable: false,
        ...(job.phase === "held" ? { held: true as const } : {}),
      };
    return {
      status: "processing",
      submissionId: draft.submissionId,
      phase: ["admission", "catalog_reserve"].includes(job.phase)
        ? "analysis"
        : "publish",
      ...(job.errorCode === "publication_fee_exceeds_cap"
        ? { reasonCode: "publication_fee_exceeds_cap" as const }
        : job.errorCode === "publication_publisher_balance_low"
          ? { reasonCode: "publication_publisher_balance_low" as const }
          : job.errorCode === "community_registration_confirming"
            ? { reasonCode: "community_registration_confirming" as const }
            : {}),
      ...progress,
    };
  }
  /** A confirmed receipt and link can arrive while the page is still
   * following catalogue confirmation or timing. A link only comes from
   * the feed and proof checks above. Keep it usable during those steps. */
  private async followPosting(signal?: AbortSignal): Promise<SongSubmissionView> {
    const receipt = await this.observeSaved(signal);
    const job = this.require().job;
    if (!job?.steps?.length ||
        (job.phase !== "published" && !songSavedOnServer(job)) ||
        (receipt.status !== "published" &&
          !(receipt.status === "processing" && receipt.reasonCode === "publication_posted")))
      return receipt;
    if (job.phase === "published") {
      if (receipt.status !== "published" ||
          !job.steps.some(step => step.key === "timing" && step.state === "current"))
        return receipt;
      if ((job.observedAt ?? 0) - (job.publishedAt ?? 0) >= 15_000)
        return { ...receipt, karaokePending: true };
    } else if (!RUNNING_PHASES.includes(job.phase) ||
        (job.postedAt != null && (job.observedAt ?? 0) - job.postedAt >= 60_000)) return receipt;
    return {
      status: "processing", submissionId: job.submissionId, phase: "publish",
      steps: job.steps, observedAt: job.observedAt, confirmed: true,
      ...(receipt.status === "published" ? { postHref: receipt.postHref } : {}),
    };
  }
  /** One read returns the receipt as soon as it can be proved. */
  observe(signal?: AbortSignal) {
    return this.exclusive(() => this.observeSaved(signal));
  }
  resume(signal?: AbortSignal) {
    return this.exclusive(async () => {
      const view = await this.observeSaved(signal),
        draft = this.require();
      if (
        view.status !== "reconciling" ||
        draft.job?.phase !== "uncertain" ||
        !draft.job.resumable
      )
        throw new Error("This job cannot be resumed by this action.");
      await this.command(
        "resume",
        () =>
          this.http<{ resuming: boolean }>(
            `/api/jobs/${encodeURIComponent(draft.jobId!)}/resume`,
            jsonWrite({}),
            signal,
          ),
        (reply) => {
          if (reply.resuming !== true)
            throw new Error("Resume acknowledgement is uncertain.");
          return this.require();
        },
      );
      return this.followPosting(signal);
    });
  }
  source(): SongObservationSource {
    return {
      refresh: (signal) => this.exclusive(() => this.followPosting(signal)),
      retry: (signal) => this.resume(signal),
    };
  }
  /** Called under the browser lock. A saved receipt can explain a wait,
   * but only this answer can release the recording or its request key. */
  private async checkEnding(draft: CommunitySongDraft, action: "edit" | "close") {
    if (!draft.jobId) {
      if (action === "edit" && draft.pending !== "seal") return;
      throw new SongFormError("This song was already sent.");
    }
    const job = await this.readJob(draft);
    this.assertActive();
    const refused = job.phase === "held" || job.phase === "failed";
    if (action === "edit") {
      if (refused && !job.posted && !draft.pending && songFailureSentence(job.errorCode)) return;
      throw new Error("This song was already sent.");
    }
    if (!songSavedOnServer(job) && (draft.pending || !(refused || job.phase === "published")))
      throw new Error("The saved release has not reached a known closure point.");
  }

  /** Edit song: give up what was sent, and keep what the form holds, so that a
   * reload finds it. Only for a song that was never sent to be published, or
   * that ended with a reason proving it was not. Another tab may have finished
   * with it since, or saved a newer song: neither is this tab's to edit. */
  edit(cover: File | null | undefined, source?: CoverSource) {
    const held = this.record;
    return this.exclusive(async () => {
      if (!this.record) throw new SavedCopyGone();
      if (held && held.requestId !== this.record.requestId)
        throw new SongFormError("This song was changed in another tab.");
      const { submissionId, postId, jobId, job, cover: before, ...kept } = this.record;
      await this.checkEnding(this.record, "edit");
      const chosen = await savedCover(undefined, cover, source);
      await this.save({
        ...kept,
        requestId: crypto.randomUUID(),
        ...(chosen ? { cover: chosen } : {}),
        master: false,
        stems: { instrumental: false, vocals: false },
        pending: null,
        editing: true,
      });
    }, async (saved) => {
      // Check before exclusive adopts the saved version, even on a second
      // press. The form's chosen file may itself be a local replacement.
      if (held && held.requestId === saved?.requestId && held.cover?.sha256 !== saved.cover?.sha256)
        throw new SongFormError(
          "The cover changed in another tab. Your choice is still here. Reopen the song to see the saved cover.",
        );
    });
  }
  close() {
    const held = this.record;
    return this.exclusive(async () => {
      if (!this.record) throw new SavedCopyGone();
      const draft = this.record;
      // Another tab's newer song stays where it is.
      if (held && held.requestId !== draft.requestId) throw new SavedCopyGone();
      await this.checkEnding(draft, "close");
      const previous = withNewer(this.newer, draft.previous);
      const version = await songVersion(draft, draft.artist?.name, draft.cover);
      this.assertActive();
      if (previous) await this.store.save(previous, draft.hashes.audio, version);
      else await this.store.remove(draft.hashes.audio, version);
      this.list(previous ?? null);
      this.record = null;
      if (this.owner.active() && this.operationGeneration === this.generation)
        this.changed(null);
    });
  }
}
