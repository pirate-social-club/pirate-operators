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

/** A validation message written for the song form. */
export class SongFormError extends Error {}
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
  job?: CommunityJobView;
  /** Edit song was pressed: only what the form held, with nothing sent under
   * this request key. The form is open, and the next Post saves it anew. */
  editing?: true;
}
/** The upload reads cannot distinguish a restored copy from a newer edit.
 * Consent is for the choices shown on this particular unfinished upload. */
export class ReviewSongChoices extends SongFormError {
  readonly draft: CommunitySongDraft;
  constructor(draft: CommunitySongDraft) {
    const choices = [
      draft.artist?.stored && `set the artist to “${draft.artist.name}”`,
      draft.cover?.stored && (draft.cover.file ? "use the saved cover" : "remove the cover"),
    ].filter(Boolean).join(" and ");
    super(`We can’t check the choices on the site. Posting will ${choices}, replacing any changes there. Close to keep your draft instead.`);
    this.draft = draft;
  }
}

function sameChoices(before: CommunitySongDraft | undefined, now: CommunitySongDraft) {
  return !!before && before.requestId === now.requestId && before.submissionId === now.submissionId &&
    before.postId === now.postId && before.bodyDigest === now.bodyDigest &&
    before.artist?.name === now.artist?.name && before.artist?.stored === now.artist?.stored &&
    before.cover?.sha256 === now.cover?.sha256 && before.cover?.stored === now.cover?.stored;
}

type StoredSongCover = Omit<SavedCover, "file"> & {
  file: File | StoredFileBytes | null;
};
type StoredSongDraft = Omit<CommunitySongDraft, "files" | "cover"> & {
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

export function createBrowserSongStorage(
  owner: CommunityOwner,
  platform?: BrowserStoragePlatform,
): ScopedStorage<CommunitySongDraft> {
  let useBytes = false;
  const store = createScopedBrowserStorage<StoredSongDraft>({
    accountId: owner.accountId,
    communityId: owner.communityId,
    kind: "song",
    signal: owner.signal,
    platform,
    validate: (draft) => {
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
    },
  });
  // Translate only storage failures. Errors from work inside the exclusive
  // lock may be upload or validation failures and need their own handling.
  function storageError(failure: unknown, message: string): never {
    throw new SongFormError(failure instanceof ReleaseChanged
      ? "This song changed in another tab. Reload to continue."
      : message);
  }
  const decodeDraft = (draft: StoredSongDraft): CommunitySongDraft => {
    const { cover, ...rest } = draft;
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
    return {
      ...draft,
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
    save: async (value: CommunitySongDraft) => {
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
            await store.save(value);
            return;
          } catch (error) {
            if (!(error instanceof UnsupportedFileWrite)) throw error;
          }
        }
        await store.save(await encodeDraft(value));
        useBytes = true;
      } catch (failure) {
        storageError(
          failure,
          "Couldn’t save this song in your browser. Check free space and try again.",
        );
      }
    },
    remove: () =>
      store
        .remove()
        .catch((failure) =>
          storageError(failure, "Couldn’t remove the saved song. Try again."),
        ),
  };
}
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(value);
const digest = (body: object) => fileHash(new Blob([JSON.stringify(body)]));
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
  // Keep the last conflict separate from the editable copy in this.record.
  private conflict?: { song: CommunitySongDraft; prompted: boolean };
  private verifiedJobId?: string;
  private busy = false;
  private generation = 0;
  private operationGeneration = 0;
  private uploadAbort: AbortController | undefined;
  private readonly owner: CommunityOwner;
  private readonly store: ScopedStorage<CommunitySongDraft>;
  private readonly http: CommunityHttp;
  private readonly changed: (record: CommunitySongDraft | null) => void;
  private readonly progress: (progress: SongUploadProgress | null) => void;
  constructor(ports: {
    owner: CommunityOwner;
    store: ScopedStorage<CommunitySongDraft>;
    http: CommunityHttp;
    onChange?: (record: CommunitySongDraft | null) => void;
    onProgress?: (progress: SongUploadProgress | null) => void;
  }) {
    this.owner = ports.owner;
    this.store = ports.store;
    this.http = ports.http;
    this.changed = ports.onChange ?? (() => {});
    this.progress = ports.onProgress ?? (() => {});
  }
  get current() {
    return this.record;
  }
  get working() {
    return this.busy;
  }
  pause() {
    this.prepared = undefined;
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
    await this.store.save(next);
    this.conflict = undefined;
    this.record = next;
    if (this.owner.active() && this.operationGeneration === this.generation)
      this.changed(next);
  }
  private async exclusive<T>(
    work: () => Promise<T>,
    check?: (saved: CommunitySongDraft | null) => Promise<"keep editing" | void>,
  ) {
    if (this.busy) throw new Error("A release step is already in progress.");
    this.busy = true;
    this.operationGeneration = this.generation;
    try {
      return await this.store.exclusive(async () => {
        this.assertActive();
        // Loading the slot does not make it this form's song. Check it under
        // the lock before either the form or the job observer can see it.
        const saved = await this.store.load();
        if (saved) await this.validate(saved);
        const decision = await check?.(saved);
        this.assertActive();
        // A confirmed new post saves directly from the open editing form.
        // Announcing an empty slot first would erase the form before that save.
        if (decision === "keep editing") return await work();
        this.conflict = undefined;
        this.record = saved;
        this.changed(saved);
        this.assertActive();
        return await work();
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
    await this.save({ ...this.require(), pending: kind });
    try {
      this.assertActive();
    } catch (error) {
      // A publish request that was never sent must not be remembered as sent.
      if (kind === "seal") await this.save({ ...this.require(), pending: null });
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
    const { submissionId, postId, job, cover, artist, ...kept } = this.require();
    await this.save({
      ...kept,
      master: false,
      stems: { instrumental: false, vocals: false },
      pending: null,
      ...(cover ? { cover: { ...cover, stored: false } } : {}),
      ...(artist ? { artist: { ...artist, stored: false } } : {}),
    });
  }
  /** An upload the list does not show. It holds only the latest twenty, so
   * missing from it proves nothing. Undefined when the upload is gone. */
  private async unlisted(draft: CommunitySongDraft) {
    try {
      const reply = await this.http<{ submissionId: string; postId: string; state: string }>(
        `/api/uploads/${draft.submissionId}`,
      );
      this.assertActive();
      if (reply.submissionId !== draft.submissionId) return null;
      // This read names no job; the one already known stands.
      return { postId: reply.postId, state: reply.state, jobId: draft.jobId ?? null };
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
  private async recoverUploads() {
    const draft = this.require();
    if (!draft.submissionId) return;
    const page = await this.http<{ uploads: CommunityUploadView[] }>(
      "/api/uploads",
    );
    this.assertActive();
    const matches = page.uploads.filter(
      (row) => row.submissionId === draft.submissionId,
    );
    const row = matches.length ? matches[0] : await this.unlisted(draft);
    if (row === undefined) return;
    if (
      !row ||
      matches.length > 1 ||
      row.postId !== draft.postId ||
      (draft.jobId && row.jobId !== draft.jobId)
    )
      throw new Error(
        "The saved submission could not be confirmed in its account.",
      );
    if (row.jobId && !id(row.jobId))
      throw new Error("Canonical job identity is unavailable.");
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
    // The server's answer stands over what this browser saved. An upload with
    // no job that reads as unfinished holds no recording (it is being cleared
    // away), and no publish request can have taken it.
    const unfinished =
      !draft.jobId && !row.jobId && ["reserved", "uploading"].includes(row.state);
    // A job has the recording, whether or not this page knows the job's phase.
    const master =
      !unfinished &&
      (this.require().master ||
        !!row.jobId ||
        ["uploaded", "sealed", ...phases].includes(row.state));
    const pending =
      (draft.pending === "audio" && master) ||
      (draft.pending === "seal" && (row.jobId || unfinished)) ||
      (draft.pending?.startsWith("instrumental-") && sealed("instrumental")) ||
      (draft.pending?.startsWith("vocals-") && sealed("vocals"))
        ? null
        : draft.pending;
    await this.save({
      ...this.require(),
      master,
      pending,
      stems: { instrumental: sealed("instrumental"), vocals: sealed("vocals") },
      ...(row.jobId ? { jobId: row.jobId } : {}),
    });
    this.assertActive();
  }
  restore() {
    return this.exclusive(async () => {
      this.prepared = undefined;
      // An accepted job has nothing left to upload. Reading the uploads again
      // would only let a failed read keep the song from being watched.
      if (this.record?.submissionId && !this.record.jobId)
        await this.recoverUploads();
      return this.record;
    });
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
  private async prepareSaved(review: ReviewSongChoices | "ask" | "prepared") {
    // First: an upload the server has deleted is forgotten here, and the same
    // press goes on to make a new one.
    await this.recoverUploads();
    let draft = this.require();
    const replacing = review instanceof ReviewSongChoices;
    if (replacing && !sameChoices(review.draft, draft))
      throw new SongFormError("The saved song changed. Review it again before posting.");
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
      await this.recoverUploads();
      if (!this.require().submissionId)
        throw new Error("The new upload could not be confirmed.");
    }
    draft = this.require();
    if (draft.jobId) return;
    // With no readback, only a deliberate choice can replace acknowledged
    // values. Keep the acknowledgements through faults so a retry asks again.
    if (review !== "prepared" && (draft.cover?.stored || draft.artist?.stored)) {
      if (draft.pending === "seal")
        throw new SongFormError("The community can’t confirm the previous post yet. Your song is saved here.");
      if (!replacing) throw new ReviewSongChoices(draft);
      // The account list is bounded and can lag. Recheck the owned upload on
      // the primary before replacing anything, even after the author agrees.
      const item = await this.http<{
        submissionId: string; postId: string; state: string; audioSha256?: string; audioBytes?: number;
      }>(`/api/uploads/${draft.submissionId}`);
      this.assertActive();
      if (item.submissionId !== draft.submissionId || item.postId !== draft.postId ||
          (item.audioSha256 !== undefined && item.audioSha256 !== draft.hashes.audio) ||
          (item.audioBytes !== undefined && item.audioBytes !== draft.body.audioBytes) ||
          item.state !== (draft.master ? "uploaded" : "reserved"))
        throw new SongFormError("This upload could not be confirmed. Check your saved song again.");
    }
    await this.saveCover(replacing);
    await this.saveArtist(replacing);
    draft = this.require();
    this.reportUploadProgress(draft);
    if (!draft.master) {
      this.uploadAbort = new AbortController();
      try {
        await this.command(
          "audio",
          () =>
            this.http<{ uploaded: boolean }>(
              `/api/uploads/${draft.submissionId}/audio`,
              {
                method: "PUT",
                headers: { "content-type": "audio/mpeg" },
                body: draft.files.audio,
              },
              this.uploadAbort!.signal,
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
            this.http<{ sealed: boolean }>(
              `/api/uploads/${draft.submissionId}/stems/${slot}`,
              {
                method: "PUT",
                headers: { "content-type": "audio/mpeg" },
                body: draft.files[slot],
              },
              this.uploadAbort!.signal,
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
  private async saveArtist(replace: boolean) {
    const { artist, submissionId, jobId } = this.require();
    if (!artist || (artist.stored && !replace) || jobId) return;
    try {
      await this.command(
        "artist",
        () =>
          this.http<{ artist: string }>(`/api/uploads/${submissionId}/artist`, {
            ...jsonWrite({ artist: artist.name }),
            method: "PUT",
          }),
        (reply) => {
          if (reply.artist !== artist.name)
            throw new Error("Artist acknowledgement is uncertain.");
          return { ...this.require(), artist: { ...artist, stored: true } };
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
  private async saveCover(replace: boolean) {
    const { cover, submissionId, jobId } = this.require();
    if (!cover || (cover.stored && !replace) || jobId) return;
    this.uploadAbort = new AbortController();
    const { signal } = this.uploadAbort;
    try {
      await this.command(
        "cover",
        () => storeCover(this.http, submissionId!, cover, signal),
        (reply) => {
          if (cover.sha256 === null ? reply.artwork !== null : reply.artwork?.sha256 !== cover.sha256)
            throw new Error("Cover upload acknowledgement is uncertain.");
          return { ...this.require(), cover: { ...cover, stored: true } };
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
  private async saveNew(input?: SongReleaseInput) {
    if (!input) throw new SongFormError("Add the full song, instrumental and vocals.");
    const captured = await this.capture(input);
    const cover = await savedCover(undefined, input.cover, input.coverSource);
    this.assertActive();
    await this.save({
      version: "pirate.community-song-draft/1",
      accountId: this.owner.accountId,
      communityId: this.owner.communityId,
      authorId: this.owner.authorId,
      requestId: crypto.randomUUID(),
      ...captured,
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
    const check = async (current: CommunitySongDraft | null) => {
      const editing = step === "post" && held?.editing;
      const conflict = editing ? this.conflict : undefined;
      // If the other tab already closed, the open copy can tell us what
      // changed here, but not whether or what the other tab posted.
      const saved = current ?? conflict?.song ?? (editing ? held : null);
      if (!input || !saved || (current?.editing && held?.requestId === current.requestId)) return;
      const next = await this.capture(input, saved.body.rating);
      cover = await savedCover(saved.cover, input.cover, input.coverSource);
      // Prepare can replace a refused cover. Post can also change the cover
      // on the unsent copy the author actually opened, until another tab does.
      const canChangeCover =
        current && !saved.jobId &&
        (step === "prepare" ||
          (held?.requestId === saved.requestId && held.cover?.sha256 === saved.cover?.sha256));
      const matches = (song: CommunitySongDraft) =>
        next.bodyDigest === song.bodyDigest &&
        next.hashes.instrumental === song.hashes.instrumental &&
        next.hashes.vocals === song.hashes.vocals &&
        (input.artist?.trim() ?? "") === (song.artist?.name ?? "");
      // A later conflict may be an unrelated song. On every empty-slot
      // Post, also refuse a return to the original, including its cover.
      if (!current && held && matches(held) &&
          (cover?.sha256 ?? null) === (held.cover?.sha256 ?? null)) return;
      if (!matches(saved) || (!canChangeCover && cover !== saved.cover)) {
        this.assertActive();
        if (!current) {
          // A missing slot alone is never consent to recreate a draft. Check
          // again on the next Post in case the author reverted to that song.
          if (conflict?.prompted) return "keep editing" as const;
          this.conflict = { song: saved, prompted: true };
          throw new SongFormError(
            "This draft is now only in this tab. The song may already be posted. Review your edits and press Post again to publish as a new song.",
          );
        }
        if (editing) this.conflict = { song: saved, prompted: false };
        throw new SongFormError(
          "A different song or version is saved in another tab. Keep this tab open. Finish and close the saved song there, then press Post here.",
        );
      }
    };
    return this.exclusive(async () => {
      if (held && !this.record) throw new SavedCopyGone();
      if (held && !held.editing && this.record?.editing)
        throw new SongFormError("This song was changed in another tab.");
      if (this.record) this.reportUploadProgress(this.record);
      else this.progress({ completedFiles: 0, totalFiles: 3 });
      try {
        if (!this.record || this.record.editing) await this.saveNew(input);
        else if (input && !this.record.jobId && cover !== this.record.cover)
          await this.save({ ...this.record, cover });
        return await work();
      } finally {
        this.progress(null);
      }
    }, check);
  }
  private prepared?: CommunitySongDraft;
  prepare(input?: SongReleaseInput) {
    return this.write("prepare", input, async () => {
      this.prepared = undefined;
      if (!this.require().jobId) await this.prepareSaved("prepared");
      this.prepared = input ? this.require() : undefined;
      return this.require();
    });
  }
  private async publishSaved(review: ReviewSongChoices | "ask" | "prepared", onPublishing?: () => void) {
    await this.prepareSaved(review);
    const draft = this.require();
    if (draft.jobId) return;
    try {
      await this.command(
        "seal",
        () => {
          onPublishing?.();
          return this.http<{ jobId: string; postId: string }>(
            `/api/uploads/${draft.submissionId}/seal`,
            jsonWrite({}),
          );
        },
        (reply) => {
          if (!id(reply.jobId) || reply.postId !== draft.postId)
            throw new Error("Seal reply changed submission identity.");
          return { ...this.require(), jobId: reply.jobId };
        },
      );
    } catch (error) {
      // A refusal that was answered made no job. A lost reply might have.
      if (
        error instanceof CommunityPortError &&
        error.status >= 400 && error.status < 500 && error.status !== 408
      )
        await this.save({ ...this.require(), pending: null });
      throw error;
    }
  }
  publish() {
    return this.exclusive(async () => {
      if (!this.record || this.record.editing) throw new Error("Prepare the saved release first.");
      // A separate Prepare with this exact form followed by Publish is
      // already a two-step choice. A restored draft alone never is.
      const prepared = this.prepared;
      this.prepared = undefined;
      if (!this.require().jobId)
        await this.publishSaved(sameChoices(prepared, this.require()) ? "prepared" : "ask");
      return this.followPosting();
    });
  }
  /** Post: save, upload and publish under one lock, so that a stop at any
   * point before the publish request leaves the song unpublished. */
  post(
    input?: SongReleaseInput,
    onPublishing?: () => void,
    onReadFailure?: (accepted: CommunitySongDraft) => SongSubmissionView,
    review?: ReviewSongChoices,
  ) {
    return this.write("post", input, async () => {
      this.prepared = undefined;
      if (!this.require().jobId) await this.publishSaved(review ?? "ask", onPublishing);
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
  private async observeSaved(
    signal?: AbortSignal,
  ): Promise<SongSubmissionView> {
    const draft = this.require();
    if (!draft.jobId || !draft.submissionId)
      throw new Error("Publication job is not confirmed.");
    let answer: CommunityJobView;
    try {
      answer = await this.http<CommunityJobView>(
        `/api/jobs/${encodeURIComponent(draft.jobId)}`,
        { headers: { "x-pirate-posting-steps": "1" } },
        signal,
      );
    } catch (failure) {
      this.assertActive();
      if (!(failure instanceof CommunityPortError) || failure.status !== 404 ||
          failure.code !== "publication_job_not_found") throw failure;
      // An absent account job is not a refusal. Keep its receipt and files.
      // Even the owned upload read cannot rule out publication or a charge.
      const listed = await this.provedInFeed(draft, true, signal).catch(() => false);
      this.assertActive();
      if (listed) return {
        status: "published", submissionId: draft.submissionId,
        postId: draft.postId!, postHref: `/#song-${draft.postId}`,
      };
      if (draft.job && (songSavedOnServer(draft.job) ||
          ["published", "held", "failed"].includes(draft.job.phase))) throw failure;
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
      steps: job.steps, observedAt: job.observedAt,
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
      const refused =
        !!job && ["held", "failed"].includes(job.phase) && job.posted !== true &&
        !kept.pending && songFailureSentence(job.errorCode) !== null;
      // A publish request whose reply was lost may still post the song.
      if (jobId ? !refused : kept.pending === "seal")
        throw new SongFormError("This song was already sent.");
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
      const ended =
        !!draft.job && ["held", "failed", "published"].includes(draft.job.phase) && !draft.pending;
      // A song that is already on the chain needs nothing more from this browser.
      if (!draft.jobId || !draft.job || !(ended || songSavedOnServer(draft.job)))
        throw new Error(
          "The saved release has not reached a known closure point.",
        );
      await this.store.remove();
      this.record = null;
      if (this.owner.active() && this.operationGeneration === this.generation)
        this.changed(null);
    });
  }
}
