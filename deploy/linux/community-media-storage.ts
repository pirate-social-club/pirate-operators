import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import {
  readPrivateJSON,
  immutableRecord,
  canonicalDigest,
  evidenceId,
} from "./installed-records.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import {
  checkPinListAccess,
  type IpfsTransport,
} from "../../packages/community/ipfs.ts";
import { holdsPin } from "../../packages/community/pin-missing.ts";
import { insist } from "../../packages/community/common.ts";
import type { SqliteD1 } from "./d1-sqlite.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";

/** Community-owned media credential custody. The paired VPS holds the
 * operator's bucket-scoped Filebase IPFS RPC token in this encrypted store;
 * only the local publication component resolves the active generation, and no
 * token value ever leaves the host in a response, journal or evidence record.
 *
 * Ordering is the contract: the read-only pin-list check runs against the
 * submitted plaintext first, and only a passing check is committed as a new
 * generation. Because the provider interaction is read-only, the sole mutation
 * is the local immutable record — a lost reply is recovered by requestId
 * without repeating anything, and a failed replacement never disturbs the
 * previous committed generation. */
export interface CommunityMediaStorageInputs {
  directory: string;
  lease: OperationLease;
  channel: Awaited<ReturnType<typeof createManagedKeyClient>>;
  keyRef: string;
  keyGeneration: number;
  installationId: string;
  send?: IpfsTransport;
  /** Files that were to be removed and are not known to be gone. */
  openRemovals?: () => string[];
  /** Whether this site has already stored files in its current bucket. */
  hasStoredFiles?: (goneThrough: number, mediaOnly?: boolean) => boolean;
  noteAbandonment?: (through: number) => void;
  ambiguousFirstGeneration?: () => boolean;
  now?: () => number;
}
export interface CommunityMediaGeneration {
  /** The local key shares a number with copied pins. Save again before use. */
  needsResave?: true;
  unverified?: true;
  pendingRemovals?: string[];
  generation: number;
  savedAt: number;
  /** Without a count and a digest if the bucket holds too many files to read. */
  check: { pinCount?: number; responseSha256?: string; checkedAt: number };
  /** Latest durable observation of this credential at the provider. The save's
   * own passing check until a re-check records a newer one; a declined or
   * unavailable result here means the token is stored but currently refused
   * or unverifiable, and the display must say so rather than revert to saved. */
  observation: {
    outcome: "ok" | "declined" | "unavailable";
    checkedAt: number;
    pinCount?: number;
  };
}
interface ObservationRecord {
  schema: "pirate.community-media-observation/1";
  generation: number;
  sequence: number;
  outcome: "ok" | "declined" | "unavailable";
  pinCount?: number;
  responseSha256?: string;
  checkedAt: number;
}
interface CipherRecord {
  schema: "pirate.community-media-credential/1";
  requestId: string;
  id: string;
  generation: number;
  iv: string;
  tag: string;
  ciphertext: string;
  savedAt: number;
  /** Without a count and a digest if the bucket holds too many files to read. */
  check: { pinCount?: number; responseSha256?: string; checkedAt: number };
  /** Only in the first record after a return whose owner said that the old
   * bucket is gone. Every lower number names a file in that bucket. */
  oldBucketGone?: { notRemoved: string[] };
}
const leftBehind = (record: CipherRecord) =>
  record.oldBucketGone?.notRemoved.length ? { notRemoved: record.oldBucketGone.notRemoved } : {};
const counted = (check: { pinCount?: number; responseSha256?: string }) =>
  check.pinCount === undefined
    ? {}
    : { pinCount: check.pinCount, responseSha256: check.responseSha256 };
/** The bucket that a Filebase token names. A token is the account's key pair and the
 * bucket, joined by colons, in base64. Nothing if this one does not look so. */
function bucketOf(token: string) {
  const text = Buffer.from(token, "base64").toString("latin1");
  if (Buffer.from(text, "latin1").toString("base64").replace(/=+$/, "") !== token.replace(/=+$/, "")) return undefined;
  const name = /^[!-9;-~]+:[!-9;-~]+:([^:]+)$/.exec(text)?.[1];
  return isBucketName(name) ? name : undefined;
}
export const goneSchema = `CREATE TABLE IF NOT EXISTS pin_buckets_gone (
  through INTEGER PRIMARY KEY CHECK(through>0), noted_at INTEGER NOT NULL
);`;
/** No row for an unknown name. A null records contradictory observations
 * and must survive subsequent starts and observations. */
export const pinBucketSchema = `CREATE TABLE IF NOT EXISTS pin_bucket_names (
  generation INTEGER PRIMARY KEY CHECK(generation>0), bucket TEXT
);`;
export const recordPinBucket = `INSERT INTO pin_bucket_names(generation,bucket)
  SELECT generation,bucket FROM (SELECT ? AS generation, ? AS bucket) WHERE bucket IS NOT NULL
  ON CONFLICT(generation) DO UPDATE SET bucket=NULL WHERE bucket IS NOT excluded.bucket`;
export const isBucketName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value);

export type StorageDeclineReason = "plan-full" | "bucket-refused";
/** Any 4xx refusal other than 408 (timeout) and 429 (rate limit) means
 * Filebase answered and refused the key, bucket or plan, never that
 * Filebase could not be reached. */
function declinedReason(status: number | null): StorageDeclineReason | undefined {
  if (status === 402) return "plan-full";
  if (
    status !== null &&
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 429
  )
    return "bucket-refused";
  return undefined;
}
const CREDENTIAL_ID = "filebase-ipfs-rpc";
const RETURN_CHECK_BATCH_SIZE = 3;
/** Minimum gap between automatic probes of an "unavailable" observation across
 * the whole site, however many waiting posts ask. */
const UNAVAILABLE_RECHECK_INTERVAL_MS = 60_000;
const fileName = (generation: number) =>
  evidenceId(CREDENTIAL_ID) + "-" + generation + ".json";
/** Written by a return. The pin journals came back with token numbers up to
 * `last`, and the tokens themselves did not. Older placements wrote zero
 * for generation one and could reuse it. `roots` are files that the lost
 * site had stored: the first token must see one of them. */
export const RETURNED_TOKENS = "returned-tokens.json";
export interface ReturnedTokens {
  schema: "pirate.community-media-returned-tokens/1";
  last: number;
  roots?: string[];
  /** Unusable generation data or contradictory observations. */
  blocked?: true;
  /** One or more generations lacked a name, even if others agree. */
  unverified?: true;
  /** All observed names agree. This does not identify an account. */
  bucket?: string;
  /** Only a numbering boundary remains after a previous abandonment. */
  empty?: true;
}
const observationName = (sequence: number) =>
  evidenceId(CREDENTIAL_ID) + "-observation-" + sequence + ".json";

export async function createCommunityMediaStorage(
  input: CommunityMediaStorageInputs,
) {
  await privateDirectory(input.directory);
  const send = input.send ?? ((request: Request) => fetch(request)),
    now = input.now ?? (() => Math.floor(Date.now() / 1000)),
    nowMs = () => (input.now ? input.now() * 1000 : Date.now());
  let disposed = false;
  let observationWriteTail: Promise<unknown> = Promise.resolve();
  let unavailableProbe:
    | {
        generation: number;
        promise: Promise<{
          status: CommunityMediaGeneration | null;
          reason?: StorageDeclineReason;
        }>;
      }
    | undefined;
  let lastUnavailableProbe:
    | { generation: number; atMs: number; reason?: StorageDeclineReason }
    | undefined;
  assert(
    input.keyRef.length > 0 &&
      input.keyGeneration > 0 &&
      input.installationId.length > 0,
  );
  const returned = await readPrivateJSON<ReturnedTokens>(
    join(input.directory, RETURNED_TOKENS),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      if (input.ambiguousFirstGeneration?.())
        return { schema: "pirate.community-media-returned-tokens/1", last: 0, unverified: true } as ReturnedTokens;
      return undefined;
    }
    throw error;
  });
  assert(
    !returned ||
      (returned.schema === "pirate.community-media-returned-tokens/1" &&
        Number.isSafeInteger(returned.last) &&
        returned.last >= 0 &&
        (returned.bucket === undefined || isBucketName(returned.bucket)) &&
        (returned.blocked === undefined || returned.blocked === true) &&
        (returned.unverified === undefined || returned.unverified === true) &&
        (returned.roots === undefined ||
          (Array.isArray(returned.roots) &&
            returned.roots.every((root) => typeof root === "string" && /^[A-Za-z0-9]+$/.test(root))))),
    "community_media_returned_tokens_invalid",
  );
  const lost = returned?.last ?? 0,
    lostThrough = returned ? Math.max(lost, 1) : 0,
    lostRoots = returned?.roots ?? [],
    original = returned?.bucket,
    provisional = lostRoots.length > 0 && !original && !returned?.blocked;
  /** Settled for good by the first token of this server. */
  let gone: number | undefined;
  const aad = (generation: number) =>
    Buffer.from(
      canonicalDigest({
        id: CREDENTIAL_ID,
        generation,
        installationId: input.installationId,
      }),
    );
  async function generations(): Promise<number[]> {
    const prefix = evidenceId(CREDENTIAL_ID) + "-";
    const result: number[] = [];
    for (const name of await readdir(input.directory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const digits = name.slice(prefix.length, -".json".length);
      if (!/^[0-9]{1,9}$/.test(digits)) continue;
      const value = Number(digits);
      if (Number.isSafeInteger(value) && value > 0) result.push(value);
    }
    return result.sort((a, b) => a - b);
  }
  async function observations(): Promise<number[]> {
    const prefix = evidenceId(CREDENTIAL_ID) + "-observation-";
    const result: number[] = [];
    for (const name of await readdir(input.directory)) {
      if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
      const digits = name.slice(prefix.length, -".json".length);
      if (!/^[0-9]{1,9}$/.test(digits)) continue;
      const value = Number(digits);
      if (Number.isSafeInteger(value) && value > 0) result.push(value);
    }
    return result.sort((a, b) => a - b);
  }
  async function latestObservation(
    generation: number,
  ): Promise<ObservationRecord | null> {
    const list = await observations();
    for (let i = list.length - 1; i >= 0; i--) {
      const record = await readPrivateJSON<ObservationRecord>(
        join(input.directory, observationName(list[i]!)),
      );
      assert(
        record.schema === "pirate.community-media-observation/1" &&
          record.sequence === list[i],
        "community_media_observation_changed",
      );
      if (record.generation === generation) return record;
    }
    return null;
  }
  async function load(generation: number): Promise<CipherRecord> {
    const record = await readPrivateJSON<CipherRecord>(
      join(input.directory, fileName(generation)),
    );
    assert(
      record.schema === "pirate.community-media-credential/1" &&
        record.id === CREDENTIAL_ID &&
        record.generation === generation,
      "community_media_credential_changed",
    );
    return record;
  }
  async function active(): Promise<CipherRecord | null> {
    const list = await generations();
    if (!list.length) return null;
    return load(list[list.length - 1]!);
  }
  async function metadata(
    record: CipherRecord,
  ): Promise<CommunityMediaGeneration> {
    // A passing probe proves access, but cannot separate new writes from
    // copied pins under the same number. Keep the number for Replace key.
    const needsResave = record.generation <= lostThrough;
    const observation = needsResave ? null : await latestObservation(record.generation);
    return {
      ...(needsResave ? { needsResave: true } : {}),
      generation: record.generation,
      savedAt: record.savedAt,
      check: structuredClone(record.check),
      observation: observation
        ? {
            outcome: observation.outcome,
            checkedAt: observation.checkedAt,
            ...(observation.pinCount === undefined
              ? {}
              : { pinCount: observation.pinCount }),
          }
        : {
            outcome: needsResave ? "unavailable" : "ok",
            checkedAt: record.check.checkedAt,
            ...(record.check.pinCount === undefined
              ? {}
              : { pinCount: record.check.pinCount }),
          },
    };
  }
  async function writeObservation(
    entry: Omit<ObservationRecord, "schema" | "sequence">,
    onlyIfUnavailable = false,
  ): Promise<boolean> {
    const run = observationWriteTail.then(async () => {
      assert(!disposed);
      await input.lease.assertHeld();
      if (onlyIfUnavailable) {
        const current = await active();
        if (!current || current.generation !== entry.generation) return false;
        const latest = await latestObservation(entry.generation);
        if (latest?.outcome !== "unavailable") return false;
      }
      const sequence = ((await observations()).pop() ?? 0) + 1;
      await immutableRecord(
        input.directory,
        evidenceId(CREDENTIAL_ID) + "-observation-" + sequence,
        {
          schema: "pirate.community-media-observation/1",
          sequence,
          ...entry,
        } satisfies ObservationRecord,
        input.lease,
      );
      return true;
    });
    observationWriteTail = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  function noteAbandonment(record: CipherRecord) {
    if (record.oldBucketGone) input.noteAbandonment?.(record.generation - 1);
  }
  async function probeGeneration(generation: number) {
    return api.useToken(async (token) => {
      const probe = await checkPinListAccess(token, send);
      if (probe.state === "ok") {
        return {
          state: "ok" as const,
          ...counted(probe),
        };
      }
      if (probe.state === "declined") {
        return { state: "declined" as const };
      }
      const reason = declinedReason(probe.status);
      return reason
        ? { state: "declined" as const, reason }
        : { state: "unavailable" as const };
    }, generation);
  }
  const api = {
    /** Check the submitted token read-only, then commit that same generation.
     * A repeated request id returns the originally committed generation
     * without probing or writing again, which is what makes a lost reply
     * exactly recoverable. A replacement must name the generation the operator
     * reviewed; a stale review is refused before any provider effect. A
     * declined or unavailable check writes nothing and keeps any previously
     * committed generation active. The plaintext is zeroized on every path. */
    async checkAndSave({
      requestId,
      token,
      baseGeneration,
      oldStorageGone,
      beforeCommit,
    }: {
      requestId: string;
      token: string;
      /** The active generation the operator reviewed when entering this token,
       * or null when no generation existed. Binds a replacement to its review
       * so a stale tab cannot overwrite a later rotation. */
      baseGeneration: number | null;
      /** The owner's word, after a refusal, that the bucket of the lost site is
       * gone. It counts only if this token really sees none of its files. */
      oldStorageGone?: boolean;
      /** Runs with the candidate token before replacing an already-active key.
       * If it throws, the previous generation stays active and nothing is written. */
      beforeCommit?: (candidate: { token: string; generation: number }) => Promise<void>;
    }): Promise<
      | { state: "saved"; generation: number; recovered: boolean; notRemoved?: string[] }
      | { state: "declined"; reason?: StorageDeclineReason }
      | { state: "unavailable"; unreadable?: true }
      | { state: "other-bucket"; bucket?: string }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      insist(
        /^[a-f0-9]{16,128}$/.test(requestId),
        "media_storage_request_invalid",
      );
      insist(
        token.length > 0 && token.length <= 1024 && !/[\s\x00-\x1f]/.test(token),
        "media_storage_token_invalid",
      );
      const list = await generations();
      const activeGeneration = list.length ? list[list.length - 1]! : null;
      if (activeGeneration !== null) {
        const record = await load(activeGeneration);
        if (record.requestId === requestId) {
          noteAbandonment(record);
          return { state: "saved", generation: activeGeneration, recovered: true, ...leftBehind(record) };
        }
      }
      insist(
        baseGeneration === activeGeneration,
        "media_storage_generation_changed",
        409,
      );
      insist(!oldStorageGone || activeGeneration === null, "media_storage_input_invalid");
      const outcome = await checkPinListAccess(token, send);
      if (outcome.state === "declined") return { state: "declined" };
      if (outcome.state === "unavailable") {
        const reason = declinedReason(outcome.status);
        return reason ? { state: "declined", reason } : { state: "unavailable" };
      }
      // Setup repairs its documents after every save. They must not lock in
      // a guess. Once new media is dispatched, ordinary rotation rules apply.
      // A local record under a lost number means an earlier release could
      // have dispatched new media under that same number. Protect both uses.
      const copiedThrough = list.length ? Math.min(lostThrough, list[0]! - 1) : lostThrough;
      const canCorrect = () => input.hasStoredFiles?.(copiedThrough, true) === false;
      let correcting = false;
      if (activeGeneration !== null) {
        let stored = false;
        let currentBucket: string | undefined;
        try {
          const through = await api.goneThrough();
          // Only an exact resave can separate a reused first generation
          // without proving a replacement bucket. Keep old pins unverified.
          const resaving = activeGeneration === 1 && lostThrough === 1 &&
            await api.useToken(async current => current === token);
          correcting = !resaving && provisional && !through && canCorrect();
          stored = !resaving && !correcting && Boolean(input.hasStoredFiles?.(through));
          if (stored) {
            currentBucket = await api.useToken(async (current) => bucketOf(current), activeGeneration);
          }
        } catch {
          return { state: "unavailable", unreadable: true };
        }
        if (stored) {
          if (currentBucket === undefined) return { state: "unavailable", unreadable: true };
          if (bucketOf(token) !== currentBucket) return { state: "other-bucket", bucket: currentBucket };
        }
      }
      // Recheck a correction against the copied roots before staging any files.
      if (returned?.blocked) return { state: "unavailable", unreadable: true };
      let oldBucketGone: CipherRecord["oldBucketGone"];
      if (!list.length && !lostRoots.length) {
        // Legacy returns could omit the marker altogether for generation one.
        // An attempted removal can exclude the only file from the sample.
        const emptyReplacement = returned?.empty === true && lost > 1 && returned.bucket === undefined;
        if ((returned && !emptyReplacement) || input.hasStoredFiles?.(0))
          return { state: "unavailable", unreadable: true };
      }
      if ((!list.length || correcting) && lostRoots.length) {
        if (returned?.empty !== undefined) return { state: "unavailable", unreadable: true };
        let seen = false;
        for (let at = 0; at < lostRoots.length; at += RETURN_CHECK_BATCH_SIZE) {
          const results = await Promise.all(
            lostRoots
              .slice(at, at + RETURN_CHECK_BATCH_SIZE)
              .map((root) => holdsPin(root, token, send)),
          );
          if (results.includes("unavailable")) return { state: "unavailable" };
          if (results.includes("held")) {
            seen = true;
            break;
          }
        }
        const candidate = bucketOf(token);
        // Shared content alone cannot identify a bucket. Giving up the old
        // one requires a definite miss for every sample and allocates a new number.
        if ((original && (!candidate || (seen && candidate !== original))) || (!seen && !oldStorageGone))
          return { state: "other-bucket" };
        if (!seen) oldBucketGone = { notRemoved: input.openRemovals?.() ?? [] };
      }
      // Even a verified setup-only copy must recheck its documents on
      // the first save. No new dispatch may reuse a copied number.
      const generation = (activeGeneration ?? lostThrough) + 1;
      if (beforeCommit && activeGeneration !== null) {
        await beforeCommit({ token, generation });
      }
      const value = Buffer.from(token, "utf8");
      const iv = randomBytes(12);
      try {
        await input.channel.withKey(
          input.keyRef,
          input.keyGeneration,
          async (key) => {
            const cipher = createCipheriv("aes-256-gcm", key, iv);
            cipher.setAAD(aad(generation));
            const ciphertext = Buffer.concat([
              cipher.update(value),
              cipher.final(),
            ]);
            const record: CipherRecord = {
              schema: "pirate.community-media-credential/1",
              requestId,
              id: CREDENTIAL_ID,
              generation,
              iv: iv.toString("base64url"),
              tag: cipher.getAuthTag().toString("base64url"),
              ciphertext: ciphertext.toString("base64url"),
              savedAt: now(),
              check: {
                ...counted(outcome),
                checkedAt: now(),
              },
              ...(oldBucketGone ? { oldBucketGone } : {}),
            };
            // Staging can take time. A new media claim in the meantime
            // means that switching this bucket could strand that file.
            if (correcting) insist(canCorrect(), "media_storage_generation_changed", 409);
            await immutableRecord(
              input.directory,
              evidenceId(CREDENTIAL_ID) + "-" + generation,
              record,
              input.lease,
            );
            noteAbandonment(record);
          },
        );
      } finally {
        value.fill(0);
      }
      return { state: "saved", generation, recovered: false, ...(oldBucketGone?.notRemoved.length ? oldBucketGone : {}) };
    },
    /** Recover a possibly-completed save after a lost reply. The request id is
     * the only handle; no secret is ever required or returned. */
    async reconcile({ requestId }: { requestId: string }): Promise<
      | { state: "saved"; generation: number; notRemoved?: string[] }
      | { state: "not-saved" }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      if (record?.requestId === requestId) {
        noteAbandonment(record);
        return { state: "saved", generation: record.generation, ...leftBehind(record) };
      }
      return { state: "not-saved" };
    },
    /** Secret-free state for wizard display and refresh recovery. */
    async status(includeRecovery = false): Promise<CommunityMediaGeneration | null> {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      if (!record) return null;
      const status = await metadata(record);
      if (includeRecovery && returned && !(await api.goneThrough())) {
        if (provisional || returned.unverified) status.unverified = true;
        const pending = input.openRemovals?.();
        if (pending?.length) status.pendingRemovals = pending;
      }
      return status;
    },
    /** The highest token number whose bucket is gone for good, or 0. */
    async goneThrough(): Promise<number> {
      assert(!disposed);
      if (gone !== undefined) return gone;
      const first = (await generations())[0];
      if (first === undefined) return 0;
      return (gone = (await load(first)).oldBucketGone ? first - 1 : 0);
    },
    /** True when this server came back from a daily copy (`returned-tokens.json`). */
    isReturning(): boolean {
      assert(!disposed);
      return returned !== undefined;
    },
    recoveryBlocked() {
      return Boolean(returned?.blocked || (returned && !lostRoots.length && !returned.empty));
    },
    /** Never attribute a substituted token to a lost number, including the
     * generation-one alias. Repaired setup documents can still move while
     * correcting a provisional choice, so they cannot establish its name. */
    async journalBucket(generation: number, token: string, setup = false) {
      if (generation <= lostThrough || (setup && provisional && !(await api.goneThrough()))) return null;
      return bucketOf(token) ?? null;
    },
    /** Only look up numbers for which this machine still has its own record.
     * A missing local key or opaque token must leave no name behind. */
    async learnBuckets(db: SqliteD1, table: "pin_credentials" | "setup_pins") {
      const { results } = await db.prepare(`SELECT DISTINCT generation FROM ${table}
        WHERE generation>? AND generation NOT IN (SELECT generation FROM pin_bucket_names)`)
        .bind(lostThrough).all<{ generation: number }>();
      if (!results.length) return;
      const retained = new Set(await generations());
      for (const { generation } of results) {
        if (!retained.has(generation)) continue;
        const name = await api.useToken(async token => api.journalBucket(generation, token, table === "setup_pins"),
          generation).catch(() => null);
        if (name) await db.prepare(recordPinBucket).bind(generation, name).run();
      }
    },
    /** Older versions could save a token on a shared root alone. Such a
     * return cannot vouch for a missing file, even after another rotation. */
    verifyRemovalBucket(generation: number, token: string, recorded: string | null) {
      if (generation > lostThrough) return false;
      insist(!returned?.blocked && original && original === recorded && original === bucketOf(token) && lostRoots.length > 0,
        "video_pin_outcome_unknown", 503);
      return true;
    },
    /** The token that removes a file stored with an older one. Filebase can end that
     * one when it is replaced, so it is the newest that names the same bucket. The
     * answer of another bucket says nothing about the file, and may name a namesake. */
    async removalGeneration(generation: number): Promise<number> {
      const later = (await generations()).filter((number) => number > generation).reverse();
      if (!later.length) return generation;
      const bucket = async (number: number) => api.useToken(async (token) => bucketOf(token), number);
      const own = await bucket(generation);
      if (own !== undefined)
        for (const number of later) if ((await bucket(number)) === own) return number;
      return generation;
    },
    /** Resolve the active generation for local publication use only. The
     * plaintext exists inside the action callback and is zeroized after. */
    async useToken<T>(action: (token: string) => Promise<T>, generation?: number): Promise<T> {
      assert(!disposed);
      await input.lease.assertHeld();
      insist(generation === undefined || generation > (await api.goneThrough()), "media_storage_bucket_gone", 409);
      // A corrected choice must replace the provisional one for old lookups.
      const number =
        generation !== undefined && generation <= lostThrough
          ? (provisional ? undefined : ((await generations())[0] ?? null))
          : generation;
      const record =
        number === undefined ? await active() : number && (await load(number));
      insist(record, "media_storage_credential_missing", 409);
      return input.channel.withKey(
        input.keyRef,
        input.keyGeneration,
        async (key) => {
          const decipher = createDecipheriv(
            "aes-256-gcm",
            key,
            Buffer.from(record.iv, "base64url"),
          );
          decipher.setAAD(aad(record.generation));
          decipher.setAuthTag(Buffer.from(record.tag, "base64url"));
          const value = Buffer.concat([
            decipher.update(Buffer.from(record.ciphertext, "base64url")),
            decipher.final(),
          ]);
          try {
            return await action(value.toString("utf8"));
          } finally {
            value.fill(0);
          }
        },
      );
    },
    /** Re-probe the committed credential read-only. The generation itself is
     * never mutated by a check: a declined result is the operator's signal to
     * replace, while the previous generation stays usable until one passes. */
    async recheckActive(): Promise<
      | { state: "missing" }
      | { state: "ok"; pinCount?: number }
      | { state: "declined"; reason?: StorageDeclineReason }
      | { state: "unavailable" }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      if (!record) return { state: "missing" };
      if (record.generation <= lostThrough) return { state: "unavailable" };
      const outcome = await probeGeneration(record.generation);
      // The observation is durable: after a restart the display still knows
      // the stored credential was declined or unverifiable, rather than
      // reverting to a bare saved appearance. A full plan (HTTP 402) on an
      // already-active key is stored as "unavailable" so automatic recovery
      // resumes posting once the owner raises the plan, while the immediate
      // Check reply still says "plan-full".
      const storedOutcome =
        outcome.state === "declined" && outcome.reason === "plan-full"
          ? "unavailable"
          : outcome.state;
      await writeObservation({
        generation: record.generation,
        outcome: storedOutcome,
        ...(outcome.state === "ok" ? counted(outcome) : {}),
        checkedAt: now(),
      });
      lastUnavailableProbe = undefined;
      return outcome.state === "ok"
        ? {
            state: "ok",
            ...(outcome.pinCount === undefined
              ? {}
              : { pinCount: outcome.pinCount }),
          }
        : outcome.state === "declined"
          ? { state: "declined", ...(outcome.reason ? { reason: outcome.reason } : {}) }
          : { state: "unavailable" };
    },
    /** Re-probe the committed credential only when its latest observation is
     * "unavailable", at most once a minute across the whole site regardless of
     * how many posts wait. Writes a new observation only when the answer is
     * "ok"; every other answer (400, 402, 403, 404, 5xx, network error) writes
     * no file and leaves "unavailable" so transient refusals never lock
     * posting out permanently. Never probes when the outcome is "ok" or
     * "declined". */
    async recheckIfUnavailable(atMs?: number): Promise<{
      status: CommunityMediaGeneration | null;
      reason?: StorageDeclineReason;
    }> {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      if (!record) return { status: null };
      const current = await metadata(record);
      if (current.needsResave || current.observation.outcome !== "unavailable") {
        return { status: current };
      }
      const generation = record.generation;
      if (unavailableProbe && unavailableProbe.generation === generation) {
        return unavailableProbe.promise;
      }
      const startedAtMs = atMs ?? nowMs();
      if (
        lastUnavailableProbe &&
        lastUnavailableProbe.generation === generation
      ) {
        const elapsed = startedAtMs - lastUnavailableProbe.atMs;
        if (elapsed >= 0 && elapsed < UNAVAILABLE_RECHECK_INTERVAL_MS) {
          const latest = await active();
          const status = latest ? await metadata(latest) : null;
          return {
            status,
            ...(status?.observation.outcome === "unavailable" &&
            lastUnavailableProbe.reason
              ? { reason: lastUnavailableProbe.reason }
              : {}),
          };
        }
      }
      lastUnavailableProbe = { generation, atMs: startedAtMs };
      const promise = (async (): Promise<{
        status: CommunityMediaGeneration | null;
        reason?: StorageDeclineReason;
      }> => {
        const outcome = await probeGeneration(generation);
        if (disposed) return { status: null };
        if (outcome.state !== "ok") {
          const planFullReason =
            outcome.state === "declined" && outcome.reason === "plan-full"
              ? ("plan-full" as const)
              : undefined;
          lastUnavailableProbe = {
            generation,
            atMs: Math.max(startedAtMs, atMs ?? nowMs()),
            ...(planFullReason ? { reason: planFullReason } : {}),
          };
          const latest = await active();
          const status = latest ? await metadata(latest) : null;
          return {
            status,
            ...(status?.observation.outcome === "unavailable" && planFullReason
              ? { reason: planFullReason }
              : {}),
          };
        }
        await writeObservation(
          {
            generation,
            outcome: "ok",
            ...counted(outcome),
            checkedAt: now(),
          },
          true,
        );
        const refreshed = await active();
        return { status: refreshed ? await metadata(refreshed) : null };
      })().finally(() => {
        if (unavailableProbe?.promise === promise) unavailableProbe = undefined;
      });
      unavailableProbe = { generation, promise };
      return promise;
    },
    /** Current active generation number, for journal binding without any
     * secret material. Null before the first committed generation. */
    async activeGeneration(): Promise<number | null> {
      assert(!disposed);
      const record = await active();
      return record ? record.generation : null;
    },
    dispose() {
      disposed = true;
    },
  };
  return api;
}
export type CommunityMediaStorage = Awaited<
  ReturnType<typeof createCommunityMediaStorage>
>;
