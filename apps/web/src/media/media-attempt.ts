import { ReleaseChanged, UnreadableCopy } from "./community-browser-storage.ts";
import { ShownError } from "../ui/readable-error.ts";
import type {
  MediaDanceIntent,
  MediaIntent,
  MediaStatus,
  PublishedMediaSong,
  ReadyMedia,
} from "../../../../packages/community-media/contracts.ts";
import {
  MEDIA_VERSION,
  VIDEO_CONSENT,
} from "../../../../packages/community-media/contracts.ts";
import { isRetryRead, MediaHttpError, postingRefusal, type MediaClient } from "./client.ts";
import { videoPostText } from "./video-post-locale.ts";

export const MEDIA_ATTEMPT_VERSION = "pirate.media-attempt/1" as const;
export type MediaCommand = "reserve" | "upload" | "retry" | "withdraw";
export interface MediaAttempt {
  readonly version: typeof MEDIA_ATTEMPT_VERSION;
  readonly accountId: string;
  readonly communityId: string;
  readonly file: File;
  readonly rating: "general" | "adult_18";
  readonly song: PublishedMediaSong;
  readonly intent: MediaIntent;
  readonly intentDigest: string;
  readonly status: MediaStatus | null;
  readonly pending: MediaCommand | null;
  readonly rejection?: string;
  /** False proves this command has not yet crossed its first dispatch fence.
   * Missing on a legacy pending record is conservatively uncertain. */
  readonly commandDispatched?: boolean;
  readonly authenticationHold?: boolean;
  /** An old client also wrote posted=false on 404, without this witness. */
  readonly confirmedUnposted?: true;
  /** Local media state cannot settle an earlier public upload. */
  readonly missing?: true;
  /** A DELETE can supersede a pending command without settling its public post. */
  readonly withdrawingUnanswered?: true;
  readonly authorId?: string;
  /** The author stopped the upload. Status reads continue, but only a new
   * submission sends the bytes again, also after a reload. */
  readonly stopped?: true;
}
/** Host owns durable storage and account isolation. No reference localStorage. */
export interface MediaAttemptStorage {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** The revision under the current lock, including a damaged cell. */
  revision?(): number | null;
  load(): Promise<MediaAttempt | null>;
  save(record: MediaAttempt): Promise<void>;
  remove(): Promise<void>;
  /** Parked unconfirmed attempts kept in the same scoped cell after load(). */
  held?(): Promise<readonly MediaAttempt[]>;
  /** Atomically park the active unconfirmed attempt and clear the active slot. */
  parkHeld?(record: MediaAttempt): Promise<void>;
  /** Remove one confirmed parked attempt without clearing the active slot. */
  settleHeld?(requestId: string): Promise<void>;
}
export async function digestBytes(
  bytes: ArrayBuffer | Uint8Array,
): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
const digestIntent = (intent: MediaIntent) =>
  digestBytes(new TextEncoder().encode(JSON.stringify(intent)));
const definitive = (error: unknown) =>
  error instanceof MediaHttpError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 403, 408, 409, 429].includes(error.status);
/** The community or the song allows no video. No sign-in changes that. */
const NOT_ALLOWED = new Set([
  "media_public_posting_not_permitted",
  "derivative_video_blocked",
  "media_public_consent_required",
  "media_wrong_community",
]);
/** Every limit the host names begins so: room, unfinished, community, today. */
const noRoom = (code: string) => code.startsWith("media_capacity_full");
/** Refusals that can pass. The video is kept and can be sent again. */
const mayPass = (code: string) =>
  noRoom(code) || code === "media_public_posting_not_permitted";
/** The same bytes would fail again. */
const UNFIT = new Set([
  "media_video_invalid",
  "media_video_too_short",
  "media_source_too_short",
]);
const SONG_CHANGED = new Set(["media_song_revision_changed", "dance_song_revision_changed"]);
/** These settle a reservation, also one whose earlier answer was lost: the host
 * is full only after finding nothing kept for the request, and no byte is sent
 * before a reservation is answered, so nothing can have been posted. */
const settles = (command: MediaCommand, code: string) =>
  NOT_ALLOWED.has(code) ||
  // At an upload or a retry it looks whether it has the file before it says so.
  (command !== "withdraw" && noRoom(code)) ||
  // Bytes go only after the host has said that it waits for them.
  (command === "upload" && SONG_CHANGED.has(code));
/** Signed out, or signed in as another account. It says nothing about the video. */
const notSignedIn = (error: unknown) =>
  error instanceof MediaHttpError &&
  ([401, 403].includes(error.status) || error.code === "media_account_changed");
/** A reservation the host will not make. No byte is sent before one is answered,
 * so even if an earlier one was made, nothing was posted and it runs out alone. */
const neverReserved = (error: unknown): error is MediaHttpError =>
  error instanceof MediaHttpError &&
  (settles("reserve", error.code) ||
    definitive(error) ||
    (error.status === 409 && !notSignedIn(error)));
/** The host has no such video of this account: each request names the account. */
const unknownToHost = (error: unknown) =>
  error instanceof MediaHttpError &&
  error.status === 404 &&
  error.code === "media_not_found";
const terminal = (status: MediaStatus | null) =>
  status && ["withdrawn", "revoked", "expired"].includes(status.state);

/** The existing media protocol has one reservation and one upload job, not a
 * published Post receipt. Unknown acknowledgements retain this exact envelope.
 * All wire mutations run behind the host's exclusive durable storage lock. */
export interface MediaAttemptPorts {
  client: MediaClient;
  storage: MediaAttemptStorage;
  accountId: string;
  communityId: string;
  createId?: () => string;
  /** The signed-in community owner, checked again after a public read. */
  currentAuthor?: () => string;
  onChange?: (
    record: MediaAttempt | null,
    notificationCurrent: () => boolean,
  ) => void;
  onReady?: (receipt: ReadyMedia, notificationCurrent: () => boolean) => void;
  /** Host lifetime/authority fence, not an authentication substitute. */
  isCurrentOwner?: () => boolean;
}

interface OperationFence {
  current(): boolean;
  assert(): void;
}

/** Refused for a reason that can pass. The video is kept and can be sent again. */
export function mediaMaySendAgain(record: MediaAttempt | null): boolean {
  return Boolean(
    record?.rejection && mayPass(record.rejection) && !record.pending &&
      (!record.status || record.status.canRetry ||
        // The host refused the file for want of a place, and still waits for it.
        (record.status.state === "uploading" && noRoom(record.rejection))),
  );
}
/** A public post can outlive its source. The publisher deletes the original
 * after verification, even if the database later returns to the queued row. */
const missingPublicSource = (record: MediaAttempt, status = record.status) =>
  record.intent.publicationConsent === VIDEO_CONSENT && status != null &&
  (status.error === "media_source_missing" || ("sourceMissing" in status && status.sourceMissing === true));

const expiredFailure = (status: MediaStatus | null) =>
  status?.state === "expired" && status.posted !== false && !!status.error;

const unansweredPublicSend = (record: MediaAttempt) =>
  record.intent.publicationConsent === VIDEO_CONSENT && record.commandDispatched !== false &&
  (record.pending === "upload" || record.pending === "retry");

const matchesHeld = (record: MediaAttempt, entries: readonly MediaAttempt[]) =>
  entries.find(
    (entry) =>
      entry.intent.requestId === record.intent.requestId ||
      (record.status?.id !== undefined && entry.status?.id === record.status.id) ||
      entry.intent.recordingSha256 === record.intent.recordingSha256,
  );

/** An unconfirmed attempt that cannot be discarded may be set aside explicitly
 * while keeping its local copy and receipt evidence intact. */
export function mediaCanParkHeld(record: MediaAttempt | null): boolean {
  return Boolean(
    record &&
      !record.authenticationHold &&
      (mediaNeedsConfirmation(record) || unansweredPublicSend(record)),
  );
}

/** Old clients also saved a missing public upload as an unposted expiry.
 * A failed read leaves that answer unconfirmed until we can check again. */
export function mediaNeedsConfirmation(record: MediaAttempt | null): boolean {
  return Boolean(record && (record.missing || (
    record.intent.publicationConsent === VIDEO_CONSENT && record.status?.state === "expired" &&
    record.status.posted === false && !record.confirmedUnposted
  )));
}

/** Only a recording known to be unposted can go under a new reservation. */
export function mediaMaySendAnew(record: MediaAttempt | null): boolean {
  return Boolean(
    record && !mediaNeedsConfirmation(record) && !missingPublicSource(record) &&
      !record.pending &&
      ((record.status?.state === "expired" && record.status.posted === false) ||
        (record.status?.state === "failed" && record.status.error === "media_source_missing") ||
        record.rejection === "media_upload_expired"),
  );
}
const held = (status: MediaStatus | null | undefined) =>
  ["queued", "processing", "ready"].includes(status?.state ?? "");
/** The host has the whole video, so the author is done here. A later failure is
 * announced in Notifications. */
export function mediaHeldByHost(record: MediaAttempt | null): boolean {
  return Boolean(record && !record.missing && !record.pending && held(record.status));
}
/** Presentation projection only; the copied XState chart still owns flow. */
export function mediaNeedsStartOver(record: MediaAttempt | null): boolean {
  return Boolean(
    record && !mediaNeedsConfirmation(record) &&
      !mediaMaySendAnew(record) &&
      (record.pending === "withdraw" ||
        terminal(record.status) ||
        (record.status?.state === "failed" &&
          (!record.status.canRetry || UNFIT.has(record.status.error ?? ""))) ||
        (record.rejection && !record.pending && !record.authenticationHold && !mediaMaySendAgain(record))),
  );
}
/** Start over is offered beside Try again: the author stopped, or what is left may
 * never go through. */
export function mediaMayStartOver(record: MediaAttempt | null): boolean {
  return Boolean(
    record && !mediaNeedsConfirmation(record) &&
      !unansweredPublicSend(record) &&
      !mediaNeedsStartOver(record) &&
      (record.stopped ||
        mediaMaySendAgain(record) ||
        // Not while signed out: the copy is asked about first.
        (mediaMaySendAnew(record) && !record.authenticationHold) ||
        record.status?.state === "failed" ||
        record.pending),
  );
}

export class MediaAttemptController {
  private record: MediaAttempt | null = null;
  private unreadableRevision: number | null = null;
  private busy = false;
  private pauseRevision = 0;
  private abort: AbortController | undefined;
  private disposed = false;
  private withdrawalRequested = false;
  /** The request of the video to withdraw. Unknown before anything was read. */
  private withdrawalOf: string | undefined;
  private justReserved = false;
  private ownsStorage = false;
  private loaded = false;
  /** This page's video is no longer the stored one: another tab finished or let it
   * go. The host is asked about it and nothing is written, until bytes must go. */
  private apart = false;
  private busyDone: Promise<void> | undefined;
  private withdrawal: Promise<void> | undefined;
  private writes: Promise<void> = Promise.resolve();
  private readonly ports: MediaAttemptPorts;
  constructor(ports: MediaAttemptPorts) {
    this.ports = { ...ports };
  }
  get current() {
    return this.record;
  }
  /** Local playback is denied before the withdrawal request leaves this device. */
  get playbackUrl() {
    return this.disposed ||
      !(this.ports.isCurrentOwner?.() ?? true) ||
      this.withdrawalRequested ||
      this.record?.pending === "withdraw" ||
      terminal(this.record?.status ?? null)
      ? undefined
      : this.record?.status?.playbackUrl;
  }
  pause() {
    this.pauseRevision++;
    this.abort?.abort();
  }
  private async wire<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    this.abort = abort;
    try {
      return await run(abort.signal);
    } finally {
      if (this.abort === abort) this.abort = undefined;
    }
  }
  dispose() {
    this.disposed = true;
    this.pause();
  }
  private fence(): OperationFence {
    const revision = this.pauseRevision;
    const current = () =>
      !this.disposed &&
      revision === this.pauseRevision &&
      (this.ports.isCurrentOwner?.() ?? true);
    return {
      current,
      assert() {
        if (!current())
          throw new Error("Video paused; resume the retained attempt");
      },
    };
  }
  /** The active operation owns the storage lock. Serialize its writes with a
   * preempting withdrawal so a late receipt cannot overwrite the delete intent
   * and a delete-intent write cannot overwrite a late canonical receipt. */
  private update(
    change: (current: MediaAttempt | null) => MediaAttempt,
    fence: OperationFence,
  ) {
    const work = this.writes.then(async () => {
      let record = change(this.record);
      if (this.withdrawing(record) && !terminal(record.status))
        record = { ...record, pending: "withdraw" };
      if (record.pending === "withdraw" && this.record && unansweredPublicSend(this.record))
        record = { ...record, withdrawingUnanswered: true };
      if (!this.apart) await this.ports.storage.save(record);
      this.record = record;
      if (fence.current()) this.ports.onChange?.(record, fence.current);
    });
    this.writes = work.catch(() => {});
    return work;
  }
  /** Whether this very video is the one to withdraw, not a later one stored by
   * another tab. */
  private withdrawing(record: MediaAttempt) {
    return (
      this.withdrawalRequested &&
      (this.withdrawalOf === undefined || record.intent.requestId === this.withdrawalOf)
    );
  }
  private forget(active: OperationFence) {
    this.record = null;
    this.withdrawalRequested = false;
    this.withdrawalOf = undefined;
    if (active.current()) this.ports.onChange?.(null, active.current);
  }
  private require(): MediaAttempt {
    if (!this.record) throw new Error("No retained video attempt");
    return this.record;
  }
  private async validate(record: MediaAttempt) {
    if (await this.sound(record).catch(() => false)) return;
    throw new UnreadableCopy("Retained video identity or digest changed");
  }
  private async sound(record: MediaAttempt) {
    return !(
      record.version !== MEDIA_ATTEMPT_VERSION ||
      record.intent.purpose !== "public-feed" ||
      record.intent.publicConsent !== true ||
      (record.intent.danceIntent !== undefined &&
        record.intent.danceIntent !== "none" &&
        record.intent.danceIntent !== "new_choreography") ||
      record.accountId !== this.ports.accountId ||
      record.communityId !== this.ports.communityId ||
      record.song.communityId !== record.communityId ||
      record.intent.songKey !== record.song.songKey ||
      record.intent.songRevision !== record.song.songRevision ||
      record.intentDigest !== (await digestIntent(record.intent)) ||
      record.intent.recordingSha256 !==
        (await digestBytes(await record.file.arrayBuffer())) ||
      record.intent.bytes !== record.file.size
    );
  }
  private async readHeld(): Promise<readonly MediaAttempt[]> {
    const entries = (await this.ports.storage.held?.()) ?? [];
    for (const entry of entries) await this.validate(entry);
    return entries;
  }
  /** What is stored can be another tab's. Unless `adopts` accepts it, it does not
   * become this page's video. */
  private async exclusive<T>(
    work: (
      active: OperationFence,
      stored: MediaAttempt | null,
      storedHeld: readonly MediaAttempt[],
    ) => Promise<T>,
    adopts: (stored: MediaAttempt | null) => boolean = () => true,
    onUnreadable?: (revision: number | null) => void,
  ): Promise<T> {
    if (this.busy) throw new Error("A video command is already in progress");
    this.busy = true;
    let complete!: () => void;
    this.busyDone = new Promise((resolve) => {
      complete = resolve;
    });
    const active = this.fence();
    try {
      return await this.ports.storage.exclusive(async () => {
        this.ownsStorage = true;
        try {
          const stored = await this.ports.storage.load();
          if (stored) await this.validate(stored);
          const storedHeld = await this.readHeld();
          const adopt = adopts(stored);
          // Earlier clients could have saved this failure without the hold.
          if (adopt) this.record = stored && missingPublicSource(stored)
            ? { ...stored, missing: true } : stored;
          this.apart = !adopt && this.record !== null;
          this.loaded = true;
          // A stale Start over must honor a hold found by another tab.
          if (adopt && this.record?.missing) this.withdrawalRequested = false;
          if (adopt && stored && this.withdrawing(stored) && !terminal(stored.status))
            await this.update(
              (current) => ({ ...current!, pending: "withdraw" }),
              active,
            );
          if (adopt && active.current())
            this.ports.onChange?.(this.record, active.current);
          active.assert();
          return await work(active, stored, storedHeld);
        } catch (error) {
          if (error instanceof UnreadableCopy)
            onUnreadable?.(this.ports.storage.revision?.() ?? null);
          throw error;
        } finally {
          while (true) {
            const tail = this.writes;
            await tail;
            if (tail === this.writes) break;
          }
          this.apart = false;
          this.loaded = false;
          this.ownsStorage = false;
        }
      });
    } finally {
      this.busy = false;
      complete();
    }
  }
  private verifyStatus(record: MediaAttempt, status: MediaStatus) {
    if (
      !status ||
      typeof status.id !== "string" ||
      !status.id ||
      status.purpose !== record.intent.purpose ||
      (record.status && status.id !== record.status.id) ||
      ![
        "uploading",
        "receiving",
        "queued",
        "processing",
        "ready",
        "failed",
        "withdrawn",
        "revoked",
        "expired",
      ].includes(status.state) ||
      !Number.isSafeInteger(status.expiresAt)
    )
      throw new Error("Unconfirmed media response identity");
    if (
      status.playbackUrl !== undefined &&
      status.playbackUrl !== `/api/media/${status.id}/playback`
    )
      throw new Error(
        "Media playback must use the authorized same-origin port",
      );
    if (status.ready) {
      const ready = status.ready;
      if (
        ready.version !== MEDIA_VERSION ||
        !Number.isSafeInteger(ready.revision) ||
        ready.revision < 1 ||
        !Number.isSafeInteger(ready.readyAt) ||
        !Number.isSafeInteger(ready.expiresAt) ||
        ready.expiresAt !== status.expiresAt ||
        ready.id !== status.id ||
        ready.accountId !== record.accountId ||
        ready.communityId !== record.communityId ||
        ready.songKey !== record.song.songKey ||
        ready.songRevision !== record.song.songRevision ||
        ready.audioSha256 !== record.song.audioSha256 ||
        ready.recordingSha256 !== record.intent.recordingSha256 ||
        ready.startSample !== record.intent.startSample ||
        ready.durationSamples !== record.intent.durationSamples ||
        ready.purpose !== record.intent.purpose ||
        (ready.danceIntent ?? "none") !== (record.intent.danceIntent ?? "none")
      )
        throw new Error("Media receipt changed frozen bindings");
    }
  }
  private async accept(status: MediaStatus, active: OperationFence, source: "reply" | "poll" = "reply") {
    const record = this.require();
    this.verifyStatus(record, status);
    // A status read cannot settle a lost withdrawal until revocation is proven.
    await this.update((current) => {
      const {
        rejection: _rejection,
        authenticationHold: _hold,
        missing: _missing,
        confirmedUnposted: _unposted,
        withdrawingUnanswered,
        stopped,
        ...accepted
      } = current!;
      // A restored queue can describe an earlier point in the same upload.
      // Show its progress, but only a direct reply acknowledges the command.
      const unanswered = unansweredPublicSend(accepted) && (
        (accepted.pending === "upload" && status.state === "uploading") ||
        // A sealed job can expire without saying whether publication happened.
        (status.state === "expired" && status.posted !== false) ||
        (source === "poll" && held(status) && !(status.state === "ready" && status.ready))
      );
      const pending =
        (this.withdrawing(accepted) || accepted.pending === "withdraw") &&
        !terminal(status)
          ? "withdraw"
          : unanswered ? accepted.pending : null;
      return {
        ...accepted,
        status,
        pending,
        commandDispatched: pending !== null,
        ...(withdrawingUnanswered && !(status.state === "ready" && status.ready)
          ? { missing: true as const } : {}),
        ...(status.state === "expired" && status.posted === false
          ? { confirmedUnposted: true as const } : {}),
        // Bytes that all arrived before the stop are an upload, not a stop.
        ...(stopped && ["uploading", "receiving"].includes(status.state)
          ? { stopped }
          : {}),
      };
    }, active);
    if (
      active.current() &&
      !this.withdrawalRequested &&
      status.state === "ready" &&
      status.ready &&
      this.record?.pending !== "withdraw"
    )
      this.ports.onReady?.(status.ready, active.current);
  }
  private async refusal(
    error: unknown,
    command: MediaCommand,
    priorUnknown: boolean,
    active: OperationFence,
  ) {
    if (!(error instanceof MediaHttpError)) return;
    if (unknownToHost(error) && (command === "upload" || command === "retry"))
      return this.missing(active);
    const settled = settles(command, error.code);
    const hold = !settled && notSignedIn(error);
    // These direct guard replies precede upload or retry processing.
    // They cannot settle an earlier send whose reply was lost.
    const refusedBeforeDispatch = !priorUnknown && (command === "upload" || command === "retry") && (
      (error.status === 401 && error.code === "session_required") ||
      (error.status === 403 && error.code === "csrf_required") ||
      (error.status === 409 && error.code === "media_account_changed")
    );
    const uncertain = (priorUnknown && !settled) || (hold && !refusedBeforeDispatch);
    if (hold || settled || definitive(error))
      await this.update(
        (current) => ({
          ...current!,
          pending:
            command === "withdraw" || this.withdrawing(current!)
              ? "withdraw"
              : uncertain
                ? command
                : null,
          commandDispatched:
            uncertain ||
            command === "withdraw" ||
            this.withdrawing(current!),
          authenticationHold: hold,
          // This names the latest refused wire attempt, never proof that an
          // earlier uncertain reservation did not commit. pending is authoritative.
          rejection: error.code,
        }),
        active,
      );
  }
  private async execute(command: MediaCommand, active: OperationFence) {
    const record = this.require();
    if (record.pending && record.pending !== command)
      throw new Error("Reconcile the retained command first");
    const priorUnknown =
      record.pending === command && record.commandDispatched !== false;
    // Whatever may be lost on the way has its copy stored first.
    if (this.apart) {
      const storedHeld = await this.readHeld();
      if (matchesHeld(record, storedHeld))
        throw new ShownError(videoPostText("unconfirmed"));
      if (command === "upload" || command === "retry") {
        await this.checkReplacement(await this.ports.storage.load(), active);
        this.apart = false;
      }
    }
    active.assert();
    await this.update(
      (current) => ({ ...current!, pending: command, commandDispatched: true }),
      active,
    );
    active.assert();
    try {
      let status: MediaStatus;
      if (command === "reserve")
        status = await this.wire((signal) =>
          this.ports.client.reserve(record.intent, record.accountId, signal));
      else {
        if (!record.status)
          throw new Error("Reservation acknowledgement is missing");
        if (command === "upload")
          status = await this.wire((signal) =>
            this.ports.client.upload(record.status!.id, record.file, signal, record.accountId));
        else if (command === "retry")
          status = await this.wire((signal) =>
            this.ports.client.retry(record.status!.id, record.accountId, signal));
        else
          status = await this.wire((signal) =>
            this.ports.client.abandon(record.status!.id, record.accountId, signal));
      }
      // Persist late replies even if paused meanwhile. A timed-out retry may
      // instead have returned a snapshot from the same endpoint as a poll.
      if (command === "retry" && isRetryRead(status))
        await this.applyPoll(this.require(), status, active);
      else await this.accept(status, active);
      active.assert();
      if (command === "withdraw" && !terminal(status))
        throw new Error("Withdrawal is not yet confirmed");
    } catch (error) {
      if (command === "retry" && isRetryRead(error)) await this.readFailure(error, active);
      else await this.refusal(error, command, priorUnknown, active);
      throw error;
    }
  }
  private async finishWithdrawal(active: OperationFence) {
    if (terminal(this.require().status)) {
      await this.accept(this.require().status!, active);
      return;
    }
    // The only recovery needed for DELETE is its identifier. Replaying the
    // exact reservation envelope settles a lost acknowledgement without bytes.
    if (!this.require().status) {
      active.assert();
      await this.update(
        (current) => ({
          ...current!,
          pending: "withdraw",
          commandDispatched: true,
        }),
        active,
      );
      active.assert();
      try {
        await this.accept(
          await this.wire((signal) =>
            this.ports.client.reserve(this.require().intent, this.ports.accountId, signal)),
          active,
        );
      } catch (error) {
        if (!neverReserved(error)) {
          await this.refusal(error, "withdraw", true, active);
          throw error;
        }
        // Nothing to withdraw. The copy is left as one that was refused.
        this.withdrawalRequested = false;
        await this.update(
          (current) => ({
            ...current!,
            pending: null,
            commandDispatched: false,
            authenticationHold: false,
            rejection: error.code,
          }),
          active,
        );
        return;
      }
      active.assert();
    }
    if (!terminal(this.require().status))
      try {
        await this.execute("withdraw", active);
      } catch (error) {
        if (unknownToHost(error)) return this.missing(active);
        if (!(error instanceof MediaHttpError && error.code === "media_already_held")) throw error;
        // The host may have finished the upload or dropped the failed source.
        // Read which happened before letting go of the device copy.
        this.withdrawalRequested = false;
        await this.update((current) => {
          const { rejection: _rejection, stopped: _stopped, ...kept } = current!;
          // Keep the dispatch witness even if the next read is lost.
          return {
            ...kept, pending: null, commandDispatched: true,
            ...(kept.withdrawingUnanswered ? { missing: true as const } : {}),
          };
        }, active);
        await this.reconcile(active);
      }
  }
  private unsent(record: MediaAttempt) {
    return !this.apart && !record.missing && record.status?.state === "uploading" &&
      record.commandDispatched === false && record.pending !== "withdraw";
  }
  private async hold(active: OperationFence) {
    const record = this.require();
    if (!record.missing || record.authenticationHold)
      await this.update(current => ({
        ...current!, missing: true, authenticationHold: false,
      }), active);
  }
  private async missing(active: OperationFence) {
    const record = this.require();
    const { id, purpose, expiresAt, state } = record.status!;
    // Older clients persisted a 404 as expired with posted=false.
    if (!this.apart && terminal(record.status) && record.status?.posted !== false &&
      !(record.intent.publicationConsent === VIDEO_CONSENT && expiredFailure(record.status))) return;
    // A stale page can predate another tab's upload. Only the shared copy
    // can prove the bytes never left. Older pending uploads lack a fence.
    const dispatched = record.pending === "upload" || record.pending === "retry";
    if (this.unsent(record)) return "unsent" as const;
    // Pre-consent local clips could not enter permanent publication.
    if (this.apart || record.missing ||
      record.intent.publicationConsent === VIDEO_CONSENT || dispatched ||
      (record.pending === null && record.commandDispatched === true) ||
      (state === "uploading" && record.pending === "withdraw")) {
      return this.hold(active);
    }
    await this.accept(
      { id, purpose, expiresAt, state: "expired", canRetry: false, posted: false },
      active,
    );
  }
  private async reconcile(active: OperationFence, submitting = false): Promise<void | "unsent"> {
    const record = this.require();
    // Another tab may have recovered this request, posted it and released
    // the copy. Without its ID there is nothing this tab can safely query.
    if (this.apart && !record.status) return this.hold(active);
    if (record.pending === "reserve") {
      await this.execute("reserve", active);
      return;
    }
    if (record.pending === "withdraw" && !record.missing) {
      await this.finishWithdrawal(active);
      return;
    }
    if (!record.status) return;
    // Lost upload/retry acknowledgements read canonical job state first. A
    // receiving/queued/processing response never triggers another upload.
    let status: MediaStatus;
    try {
      status = await this.wire((signal) =>
        this.ports.client.status(record.status!.id, record.accountId, signal));
    } catch (error) {
      return this.readFailure(error, active);
    }
    return this.applyPoll(record, status, active, submitting);
  }
  private async readFailure(error: unknown, active: OperationFence) {
    if (unknownToHost(error)) return this.missing(active);
    if (notSignedIn(error)) {
      // A refused read says nothing about the pending mutation's outcome.
      // Preserve its exact command/dispatch witness, bytes and identity.
      await this.update(
        (current) => ({ ...current!, authenticationHold: true }),
        active,
      );
    }
    throw error;
  }
  private async applyPoll(
    record: MediaAttempt,
    status: MediaStatus,
    active: OperationFence,
    submitting = false,
  ): Promise<void | "unsent"> {
    const pending = record.pending;
    if (missingPublicSource(record, status)) return this.hold(active);
    if (record.intent.publicationConsent === VIDEO_CONSENT) {
      // Withdrawal from Settings removes the host copy. It says nothing about
      // an earlier publication whose upload or retry reply never arrived.
      if ((status.state === "withdrawn" || status.state === "revoked") &&
          (unansweredPublicSend(record) || mediaNeedsConfirmation(record) || this.apart))
        return this.hold(active);
      // A restored queue can fail permission before looking for the source.
      // Neither that failure nor another queue snapshot settles a prior hold.
      if (record.missing && !(status.state === "ready" && status.ready))
        return this.hold(active);
      // Expiry can be the first observation of that same failure.
      const failed = status.state === "failed" || expiredFailure(status);
      if (failed && (
        this.apart || record.status?.state === "ready" || unansweredPublicSend(record)
      )) return this.hold(active);
    }
    // A restored reservation describes the host before the bytes arrived.
    // Only the shared copy can prove that this upload never left the device.
    const beforeUpload = status.state === "uploading" || status.state === "receiving" ||
      (status.state === "expired" && status.posted === false &&
        status.error !== "publication_configuration_outdated");
    if (beforeUpload) {
      if (record.missing) return this.hold(active);
      if (record.intent.publicationConsent === VIDEO_CONSENT) {
        if (this.apart) return this.hold(active);
        // Without a public author port, preserve explicit retries of the
        // same open upload only. Member posts always have that port.
        const localReplay = submitting && !this.ports.currentAuthor &&
          record.authorId === undefined && pending === "upload" &&
          record.commandDispatched === true && status.state === "uploading";
        if (!this.unsent(record) && !record.confirmedUnposted && !localReplay)
          return this.hold(active);
      }
    }
    if (record.missing) {
      if (status.state === "ready" && !status.ready) return;
      if (pending === "withdraw" && !terminal(status)) {
        active.assert();
        return this.finishWithdrawal(active);
      }
    }
    await this.accept(status, active, "poll");
    active.assert();
    if (
      pending === "upload" &&
      status.state === "uploading" &&
      !this.require().stopped
    )
      await this.execute("upload", active);
    if (pending === "retry" && status.state === "failed" && status.canRetry) {
      // Failed may be the outcome of the acknowledged retry. Require a new
      // explicit author action instead of silently spending another attempt.
      return;
    }
  }
  restore(options: { reconcileHeld?: boolean } = {}) {
    return this.exclusive(async (active) => {
      // Automatic host restoration can display a durable reconnect hold
      // without retrying it. Explicit same-owner reconciliation keeps the
      // existing default behavior and uses the transport's fresh CSRF/session.
      if (
        this.record &&
        !(this.record.authenticationHold && options.reconcileHeld === false)
      )
        await this.reconcile(active);
      return this.record;
    });
  }
  /** Open the page for a new video. The last one's copy is let go once the host
   * says now that it holds it; a saved answer can be old, and the copy is what a
   * failure is retried from. Without an answer it stays stored and Post asks
   * again. Nothing is withdrawn: that would take down the post. */
  openNew() {
    return this.exclusive(async (active) => {
      // Reopening after a confirmation shows whatever replaced the damaged
      // copy. Do not replay its commands or release it on that confirmation.
      if (this.unreadableRevision !== null) {
        this.unreadableRevision = null;
        return this.record;
      }
      const wasReady = this.record?.status?.state === "ready";
      let answered = false;
      // A reconnect hold is not retried here, as in an automatic restore. For a
      // video the host had, asking retries nothing, and the answer ends the hold.
      if (this.record && (!this.record.authenticationHold || mediaHeldByHost(this.record)))
        try {
          await this.reconcile(active);
          answered = true;
        } catch (error) {
          if (!mediaHeldByHost(this.record)) throw error;
        }
      // Keep a post in flight across reload, including the read that first
      // finds it ready. A later visit can start a new video.
      if (!mediaHeldByHost(this.record) ||
          (this.record?.status?.steps?.length && (!wasReady || this.record.status.state !== "ready")))
        return this.record;
      active.assert();
      if (answered) await this.ports.storage.remove();
      this.forget(active);
      return null;
    }, undefined, (revision) => { this.unreadableRevision = revision; });
  }
  /** Only a fresh host answer lets the next save replace this copy.
   * Keep it in place until that revision-checked transaction commits. */
  private async checkReplacement(stored: MediaAttempt | null, active: OperationFence) {
    if (!stored) return;
    const id = mediaHeldByHost(stored) ? stored.status!.id : undefined;
    const answer = id
      ? await this.wire((signal) => this.ports.client.status(id, stored.accountId, signal)).catch(() => undefined)
      : undefined;
    active.assert();
    if (answer?.id !== id || !held(answer))
      throw new ShownError(
        videoPostText("lastUnfinished"),
      );
  }
  /** Only the damaged revision shown to this owner can be deleted. The
   * composer reopens storage after this, including when another tab won. */
  dropUnreadable() {
    if (this.busy) throw new Error("A video command is already in progress");
    const expected = this.unreadableRevision;
    const active = this.fence();
    return this.ports.storage.exclusive(async () => {
      let activeUnreadable = false;
      try {
        const stored = await this.ports.storage.load();
        if (stored) await this.validate(stored);
      } catch (error) {
        if (!(error instanceof UnreadableCopy)) throw error;
        activeUnreadable = true;
      }
      // Validate parked receipts before clearing an unreadable active draft.
      // If Cell.held itself is damaged or tampered, fail closed and refuse removal.
      await this.readHeld();
      if (!activeUnreadable) return;
      if (expected === null || this.ports.storage.revision?.() !== expected) return;
      active.assert();
      await this.ports.storage.remove().catch((failure) => {
        if (!(failure instanceof ReleaseChanged)) throw failure;
      });
    });
  }
  async begin(input: {
    file: File;
    rating: "general" | "adult_18";
    song: PublishedMediaSong;
    startSample: number;
    durationSamples: number;
    /** Separate explicit public-post consent from the final publication action. */
    publicConsent: boolean;
    danceIntent?: MediaDanceIntent;
  }) {
    if (this.record)
      throw new Error("Resolve the retained video before starting another");
    return this.exclusive(async (active, stored, storedHeld) => {
      // Direct owner rights decision is a separate gate from technical upload
      // capability. No public consent or permission is inferred here.
      if (input.publicConsent !== true)
        throw new MediaHttpError(403, "media_public_posting_not_permitted");
      const capability = await this.wire((signal) =>
        this.ports.client.capability(input.song.songKey, input.song.songRevision, signal));
      if (!capability.publicPosting.allowed)
        throw new MediaHttpError(403, postingRefusal(capability.publicPosting.reason));
      const minSamples =
        input.danceIntent === "new_choreography" ? 6 * 48000 : 3 * 48000;
      if (
        input.song.communityId !== this.ports.communityId ||
        input.durationSamples < minSamples ||
        input.durationSamples > 15 * 48000 ||
        !Number.isSafeInteger(input.startSample) ||
        !Number.isSafeInteger(input.durationSamples) ||
        input.startSample < 0 ||
        input.startSample + input.durationSamples > input.song.durationSamples
      )
        throw new Error("The song segment is unavailable");
      const intent: MediaIntent = {
        requestId: this.ports.createId?.() ?? crypto.randomUUID(),
        songKey: input.song.songKey,
        songRevision: input.song.songRevision,
        recordingSha256: await digestBytes(await input.file.arrayBuffer()),
        bytes: input.file.size,
        startSample: input.startSample,
        durationSamples: input.durationSamples,
        purpose: "public-feed",
        publicConsent: input.publicConsent,
        publicationConsent: VIDEO_CONSENT,
        ...(input.danceIntent && input.danceIntent !== "none"
          ? { danceIntent: input.danceIntent }
          : {}),
      };
      const intentDigest = await digestIntent(intent);
      active.assert();
      await this.checkReplacement(stored, active);
      const matchingHeld = storedHeld.filter(
        (entry) =>
          entry.intent.recordingSha256 === intent.recordingSha256 ||
          entry.intent.requestId === intent.requestId,
      );
      if (matchingHeld.length > 0) {
        let remaining = matchingHeld.length;
        for (const entry of matchingHeld)
          if (await this.settleConfirmed(entry, active)) remaining--;
        throw new ShownError(
          videoPostText(remaining === 0 ? "earlierPosted" : "sameRecordingHeld"),
        );
      }
      await this.update(
        () => ({
          version: MEDIA_ATTEMPT_VERSION,
          accountId: this.ports.accountId,
          authorId: this.ports.currentAuthor?.(),
          communityId: this.ports.communityId,
          file: input.file,
          rating: input.rating,
          song: { ...input.song },
          intent,
          intentDigest,
          status: null,
          pending: "reserve",
          commandDispatched: false,
        }),
        active,
      );
      await this.execute("reserve", active);
      this.justReserved = true;
    }, () => false).catch((error) => {
      throw error instanceof UnreadableCopy
        ? new ShownError(videoPostText("lastUnreadable"))
        : error;
    });
  }
  /** The same recording under a new request. The old one stays over. The new name
   * follows from the old, so two tabs that both send it again send one video. */
  private async renew(active: OperationFence) {
    const { intent: over } = this.require();
    const intent: MediaIntent = {
      ...over,
      requestId: await digestBytes(new TextEncoder().encode(`again:${over.requestId}`)),
    };
    const intentDigest = await digestIntent(intent);
    active.assert();
    await this.update((current) => {
      const { rejection: _rejection, stopped: _stopped, authenticationHold: _hold,
        confirmedUnposted: _unposted, ...kept } = current!;
      return { ...kept, intent, intentDigest, status: null, pending: "reserve", commandDispatched: false };
    }, active);
  }
  /** A linked feed item is public evidence only. It is never a ready receipt. */
  private async findOriginalPost(
    record: MediaAttempt,
    active: OperationFence,
  ): Promise<{ id: string; postId: string; state?: never } | null> {
    if (!record.status) return null;
    const id = record.status.id;
    const author = this.ports.currentAuthor?.();
    if (!author || !/^0x[0-9a-f]{64}$/.test(author) || /^0x0+$/.test(author) ||
        (record.authorId !== undefined && record.authorId !== author))
      return null;
    const page = await this.wire(signal => this.ports.client.linked(id, signal))
      .catch(() => undefined);
    // Canonical key order used by the publisher's pirate.video-id/1.
    const postId = "0x" + await digestBytes(new TextEncoder().encode(JSON.stringify({
      communityId: record.communityId, mediaId: id, schema: "pirate.video-id/1",
    })));
    active.assert();
    const item = page?.items?.[0];
    if (page?.version !== MEDIA_VERSION || !Array.isArray(page.items) ||
        page.items.length !== 1 || page.cursor !== null || !item ||
        item.id !== id || item.postId !== postId || item.authorId !== author ||
        item.songKey !== record.intent.songKey || item.songRevision !== record.intent.songRevision ||
        this.ports.currentAuthor?.() !== author)
      return null;
    return { id: item.id, postId: item.postId };
  }
  private async originalPost(active: OperationFence): Promise<{ id: string; postId: string; state?: never }> {
    const found = await this.findOriginalPost(this.require(), active);
    if (!found) throw new ShownError(videoPostText("unconfirmed"));
    if (!this.apart) await this.ports.storage.remove();
    this.forget(active);
    return found;
  }
  private async checkHeldSettled(
    entry: MediaAttempt,
    active: OperationFence,
    checkingActive = false,
  ): Promise<{ settled: true; ready?: ReadyMedia } | { settled: false }> {
    if (entry.status?.id) {
      let status: MediaStatus | undefined;
      try {
        status = await this.wire((signal) =>
          this.ports.client.status(entry.status!.id, entry.accountId, signal),
        );
      } catch (error) {
        if (notSignedIn(error)) {
          if (checkingActive)
            await this.update(current => ({ ...current!, authenticationHold: true }), active);
          throw new ShownError(videoPostText("reconnect"));
        }
        if (checkingActive && !unknownToHost(error))
          throw new ShownError(videoPostText("tryAgain"));
      }
      active.assert();
      if (status) {
        this.verifyStatus(entry, status);
        if (status.state === "ready" && status.ready)
          return { settled: true, ready: status.ready };
      }
    }
    const original = await this.findOriginalPost(entry, active);
    if (original) return { settled: true };
    return { settled: false };
  }
  private async settleConfirmed(entry: MediaAttempt, active: OperationFence) {
    if (!this.ports.storage.settleHeld) return false;
    active.assert();
    const check = await this.checkHeldSettled(entry, active);
    if (!check.settled) return false;
    active.assert();
    await this.ports.storage.settleHeld(entry.intent.requestId);
    if (check.ready && active.current())
      this.ports.onReady?.(check.ready, active.current);
    return true;
  }
  /** Explicit GETs only. Stop at the first confirmed post. Keep the active
   * recording in place until the author separately asks to set it aside. */
  recheckHeld() {
    this.require();
    const isShown = this.shown();
    return this.exclusive(async (active, stored, entries) => {
      if (!isShown(stored) || !mediaCanParkHeld(stored))
        throw new ReleaseChanged("The active recording changed.");
      for (const entry of entries)
        if (await this.settleConfirmed(entry, active)) return true;
      return false;
    }, () => false);
  }
  /** Set an unconfirmed public attempt aside into scoped held storage so the
   * author can explicitly start a different recording without losing evidence. */
  parkHeld() {
    this.require();
    const isShown = this.shown();
    return this.exclusive(async (active, stored) => {
      if (!isShown(stored)) {
        this.forget(active);
        return;
      }
      const record = this.require();
      if (record.authenticationHold)
        throw new ShownError(videoPostText("reconnect"));
      if (!mediaCanParkHeld(record))
        throw new Error("Only an unconfirmed video can be set aside");
      if (!this.ports.storage.parkHeld)
        throw new ShownError(videoPostText("unconfirmed"));
      const check = await this.checkHeldSettled(record, active, true);
      if (check.settled) {
        active.assert();
        await this.ports.storage.remove();
        this.forget(active);
        if (check.ready && active.current())
          this.ports.onReady?.(check.ready, active.current);
        return;
      }
      const parked: MediaAttempt = {
        ...record,
        missing: true,
        authenticationHold: false,
      };
      active.assert();
      try {
        await this.ports.storage.parkHeld(parked);
      } catch (error) {
        if (error instanceof ReleaseChanged || error instanceof UnreadableCopy)
          throw error;
        throw new ShownError(videoPostText("cannotParkHeld"));
      }
      this.forget(active);
    }, isShown);
  }
  submit() {
    return this.exclusive(async (active, _stored, storedHeld) => {
      if (this.apart && this.record && matchesHeld(this.record, storedHeld))
        throw new ShownError(videoPostText("unconfirmed"));
      if (mediaNeedsStartOver(this.record))
        throw new Error("Start over after closing the retained video");
      // The reservation just answered with this very state.
      const known =
        this.justReserved && !this.apart && !this.record?.commandDispatched &&
        !this.record?.stopped &&
        this.record?.pending === null &&
        this.record.status?.state === "uploading";
      this.justReserved = false;
      if (this.record?.stopped)
        await this.update((current) => {
          const { stopped: _stopped, ...resumed } = current!;
          return resumed;
        }, active);
      if (mediaMaySendAgain(this.record) && !this.record?.status)
        await this.update((current) => {
          const { rejection: _rejection, ...again } = current!;
          return { ...again, pending: "reserve", commandDispatched: false };
        }, active);
      const outcome = known ? undefined : await this.reconcile(active, true);
      const checked = this.require();
      if (checked.missing) return this.originalPost(active);
      if (checked.status?.state === "expired" && unansweredPublicSend(checked))
        throw new ShownError(videoPostText("unconfirmed"));
      if (outcome === "unsent" || mediaMaySendAnew(this.record)) {
        await this.renew(active);
        await this.execute("reserve", active);
      }
      const record = this.require();
      if (record.rejection)
        throw new ShownError(videoPostText("chooseAnother"));
      if (record.status?.state === "uploading")
        await this.execute("upload", active);
      else if (record.status?.state === "failed" && record.status.canRetry)
        await this.execute("retry", active);
      return this.require().status;
    }, this.shown());
  }
  /** Abort the bytes and keep them stopped. The host may already hold the whole
   * video, so its status is read before this settles. */
  async stop() {
    const inFlight = this.busy ? this.busyDone : undefined;
    this.pause();
    await inFlight;
    await this.exclusive(async (active, _stored, storedHeld) => {
      if (!this.record || mediaNeedsStartOver(this.record)) return;
      if (this.apart && matchesHeld(this.record, storedHeld)) return;
      await this.update((current) => ({ ...current!, stopped: true }), active);
      await this.reconcile(active);
    }, this.shown());
  }
  refresh() {
    return this.exclusive(async (active, _stored, storedHeld) => {
      if (this.apart && this.record && matchesHeld(this.record, storedHeld))
        return this.record.status;
      // Background polling cannot release an authentication hold. Only an
      // explicit restore/submit/start-over reconciliation may do so.
      if (this.require().authenticationHold) return this.require().status;
      await this.reconcile(active);
      return this.require().status;
    }, this.shown());
  }
  /** Accepts only the video this page shows, or any before one was read. */
  private shown() {
    const id = this.record?.intent.requestId;
    const mediaId = this.record?.status?.id;
    return (stored: MediaAttempt | null) => id === undefined ||
      (stored?.intent.requestId === id && (!mediaId || stored.status?.id === mediaId));
  }
  withdraw() {
    if (this.withdrawal) return this.withdrawal;
    this.withdrawalRequested = true;
    const isShown = this.shown();
    this.withdrawalOf = this.record?.intent.requestId;
    const inFlight = this.busy ? this.busyDone : undefined;
    this.pause(); // Abort bytes, invalidate old notifications and later effects.
    const active = this.fence();
    // An in-flight operation already holds the exclusive storage lock. Its
    // serialized write queue can persist DELETE intent before its late reply.
    const persisted =
      this.ownsStorage && this.loaded && this.record
        ? this.update(
            (current) => ({ ...current!, pending: "withdraw" }),
            active,
          )
        : Promise.resolve();
    const work = (async () => {
      await persisted;
      await inFlight;
      await this.exclusive(async (current, stored) => {
        // Another tab let this one go: it was posted or withdrawn there.
        if (!isShown(stored)) return this.forget(current);
        if (mediaNeedsConfirmation(this.require())) throw new ShownError(videoPostText("unconfirmed"));
        if (!terminal(this.record!.status))
          await this.update(
            (record) => ({ ...record!, pending: "withdraw" }),
            current,
          );
        await this.finishWithdrawal(current);
      }, isShown);
    })();
    const completion: Promise<void> = work.finally(() => {
      if (this.withdrawal === completion) this.withdrawal = undefined;
    });
    this.withdrawal = completion;
    return completion;
  }
  discard() {
    return this.closeStored(false);
  }
  async startOver() {
    this.require();
    return this.closeStored(true);
  }
  private closeStored(startOver: boolean) {
    const isShown = this.shown();
    return this.exclusive(async (active, stored) => {
      if (!isShown(stored)) return this.forget(active);
      // A stale reservation may now be a dispatched upload. Keep the lock
      // from reading that copy through deciding whether to withdraw it.
      const latest = this.require();
      // Closing an expiry skips DELETE. Recheck both old failure answers
      // and synthetic expiries before accepting a cached answer as final.
      const checkStatus = latest.intent.publicationConsent === VIDEO_CONSENT && latest.pending === null &&
        ((startOver && latest.status?.state === "failed") || expiredFailure(latest.status) ||
          mediaNeedsConfirmation(latest));
      if (!latest.missing && (checkStatus || (startOver && unansweredPublicSend(latest))))
        await this.reconcile(active);
      const record = this.require();
      if (mediaNeedsConfirmation(record) || unansweredPublicSend(record))
        throw new ShownError(videoPostText("unconfirmed"));
      if (startOver && mediaHeldByHost(record)) {
        // Leave the post alone. Replacement checks it again.
        if (record.status?.steps?.length) this.forget(active);
        return;
      }
      // Discard never resumes bytes or retries processing as a side effect.
      if (terminal(record.status))
        await this.accept(record.status!, active);
      else if (startOver && !this.rejectedBeforeCommit(record) && record.pending !== "withdraw")
        await this.update(current => ({ ...current!, pending: "withdraw" }), active);
      if (this.require().pending === "withdraw")
        await this.finishWithdrawal(active);
      const closed = this.require();
      if (startOver && mediaHeldByHost(closed)) return;
      if (closed.missing) throw new ShownError(videoPostText("unconfirmed"));
      if (closed.pending || (!terminal(closed.status) && !this.rejectedBeforeCommit(closed)))
        throw new Error("Withdraw the retained video before discarding it");
      active.assert();
      await this.ports.storage.remove();
      this.forget(active);
    }, isShown);
  }
  private rejectedBeforeCommit(record: MediaAttempt) {
    return record.rejection && !record.status && !record.pending && record.commandDispatched === false;
  }
}
