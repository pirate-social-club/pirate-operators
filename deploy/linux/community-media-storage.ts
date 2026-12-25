import assert from "node:assert/strict";
import { constants } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { open, readdir, rename, unlink } from "node:fs/promises";
import {
  readPrivateJSON,
  immutableRecord,
  canonicalDigest,
  evidenceId,
} from "./installed-records.ts";
import { privateDirectory, syncDirectory, type OperationLease } from "./backend-state.ts";
import {
  checkPinListAccess,
  type IpfsTransport,
} from "../../packages/community/ipfs.ts";
import { holdsPin } from "../../packages/community/pin-missing.ts";
import { insist } from "../../packages/community/common.ts";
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
  /** Non-secret per-generation bucket name map persisted outside the secret vault
   * so daily copies and returns know which bucket each key number belonged to. */
  bucketsFile?: string;
  send?: IpfsTransport;
  /** Files that were to be removed and are not known to be gone. */
  openRemovals?: () => string[];
  now?: () => number;
}
export interface CommunityMediaGeneration {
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
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** Non-secret file beside the vault mapping each key generation to its bucket name. */
export const MEDIA_BUCKETS_FILE = "community-media-buckets.json";
export const UNKNOWN_BUCKET = "unknown";
export interface MediaBucketsRecord {
  schema: "pirate.community-media-buckets/1";
  buckets: Record<string, string>;
}
/** The bucket that a Filebase token names. A token is the account's key pair and the
 * bucket, joined by colons, in base64. Nothing if this one does not look so. */
function bucketOf(token: string) {
  const text = Buffer.from(token, "base64").toString("latin1");
  if (Buffer.from(text, "latin1").toString("base64").replace(/=+$/, "") !== token.replace(/=+$/, "")) return undefined;
  return /^[!-9;-~]+:[!-9;-~]+:([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])$/.exec(text)?.[1];
}
export function bucketNameOf(token: string): string {
  const name = bucketOf(token);
  return name && name !== UNKNOWN_BUCKET ? name : UNKNOWN_BUCKET;
}
export function parseMediaBuckets(raw: unknown): Record<string, string> {
  assert(typeof raw === "object" && raw !== null && !Array.isArray(raw), "community_media_buckets_invalid");
  const record = raw as Record<string, unknown>;
  assert(
    record.schema === "pirate.community-media-buckets/1" &&
      typeof record.buckets === "object" &&
      record.buckets !== null &&
      !Array.isArray(record.buckets),
    "community_media_buckets_invalid",
  );
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(record.buckets as Record<string, unknown>)) {
    assert(
      /^[1-9][0-9]{0,8}$/.test(key) &&
        typeof value === "string" &&
        (value === UNKNOWN_BUCKET || BUCKET_NAME.test(value)),
      "community_media_buckets_invalid",
    );
    result[key] = value;
  }
  return result;
}
const CREDENTIAL_ID = "filebase-ipfs-rpc";
const fileName = (generation: number) =>
  evidenceId(CREDENTIAL_ID) + "-" + generation + ".json";
/** Written by a return. The pin journals came back with token numbers up to
 * `last`, and the tokens themselves did not. `last` is 0 if the only number was
 * 1, which the first token here gets again. `buckets` names the lost site's
 * known bucket(s); `roots` is only used when a bucket name is unknown. */
export const RETURNED_TOKENS = "returned-tokens.json";
export interface ReturnedTokens {
  schema: "pirate.community-media-returned-tokens/1";
  last: number;
  buckets?: string[];
  roots?: string[];
}
const observationName = (sequence: number) =>
  evidenceId(CREDENTIAL_ID) + "-observation-" + sequence + ".json";

export async function createCommunityMediaStorage(
  input: CommunityMediaStorageInputs,
) {
  await privateDirectory(input.directory);
  const send = input.send ?? ((request: Request) => fetch(request)),
    now = input.now ?? (() => Math.floor(Date.now() / 1000));
  let disposed = false;
  assert(
    input.keyRef.length > 0 &&
      input.keyGeneration > 0 &&
      input.installationId.length > 0,
  );
  const returned = await readPrivateJSON<ReturnedTokens>(
    join(input.directory, RETURNED_TOKENS),
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  assert(
    !returned ||
      (returned.schema === "pirate.community-media-returned-tokens/1" &&
        Number.isSafeInteger(returned.last) &&
        returned.last >= 0 &&
        (returned.buckets === undefined ||
          (Array.isArray(returned.buckets) &&
            returned.buckets.every(
              (name) => typeof name === "string" && name !== UNKNOWN_BUCKET && BUCKET_NAME.test(name),
            ))) &&
        (returned.roots === undefined ||
          (Array.isArray(returned.roots) &&
            returned.roots.every((root) => typeof root === "string" && /^[A-Za-z0-9]+$/.test(root))))),
    "community_media_returned_tokens_invalid",
  );
  const lost = returned?.last ?? 0,
    expectedBuckets = returned?.buckets ?? [],
    lostRoots = returned?.roots ?? [];
  let buckets: Record<string, string> = {};
  if (input.bucketsFile) {
    const raw = await readPrivateJSON<unknown>(input.bucketsFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (raw !== undefined) buckets = parseMediaBuckets(raw);
  }
  async function saveBuckets() {
    if (!input.bucketsFile) return;
    const dir = dirname(input.bucketsFile);
    await privateDirectory(dir);
    const tmp = join(dir, `.${basename(input.bucketsFile)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
    const bytes = Buffer.from(
      JSON.stringify({ schema: "pirate.community-media-buckets/1", buckets } satisfies MediaBucketsRecord) + "\n",
    );
    try {
      const handle = await open(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, input.bucketsFile);
      await syncDirectory(dir);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }
  const knownBucket = (generation: number): string | undefined => {
    const name = buckets[String(generation)];
    return name && name !== UNKNOWN_BUCKET ? name : undefined;
  };
  const latestForBucket = (name: string, list: number[]): number | undefined => {
    for (let i = list.length - 1; i >= 0; i--) {
      if (knownBucket(list[i]!) === name) return list[i]!;
    }
    return undefined;
  };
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
  async function decryptRecord<T>(record: CipherRecord, action: (token: string) => Promise<T>): Promise<T> {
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
  }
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
    const observation = await latestObservation(record.generation);
    return {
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
            outcome: "ok",
            checkedAt: record.check.checkedAt,
            ...(record.check.pinCount === undefined
              ? {}
              : { pinCount: record.check.pinCount }),
          },
    };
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
      | { state: "declined" }
      | { state: "unavailable" }
      | { state: "other-bucket"; expectedBuckets?: string[] }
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
      const candidateBucket = bucketNameOf(token);
      for (const existing of await generations()) {
        const record = await load(existing);
        if (record.requestId === requestId) {
          if (!(String(existing) in buckets)) {
            buckets[String(existing)] = candidateBucket;
            await saveBuckets();
          }
          return { state: "saved", generation: existing, recovered: true, ...leftBehind(record) };
        }
      }
      const list = await generations();
      const activeGeneration = list.length ? list[list.length - 1]! : null;
      insist(
        baseGeneration === activeGeneration,
        "media_storage_generation_changed",
        409,
      );
      const outcome = await checkPinListAccess(token, send);
      if (outcome.state === "declined") return { state: "declined" };
      if (outcome.state === "unavailable") return { state: "unavailable" };
      // The first token after a return must belong to a bucket of the lost site
      // unless the owner confirms the old storage is gone. Known bucket names
      // answer this directly; file probing is only needed when a name is unknown.
      let oldBucketGone: CipherRecord["oldBucketGone"];
      if (!list.length && (expectedBuckets.length || lostRoots.length)) {
        let seen = candidateBucket !== UNKNOWN_BUCKET && expectedBuckets.includes(candidateBucket);
        if (!seen && lostRoots.length) {
          for (const root of lostRoots) {
            const held = await holdsPin(root, token, send);
            if (held === "unavailable") return { state: "unavailable" };
            if ((seen = held === "held")) break;
          }
        }
        if (!seen && !oldStorageGone) {
          return {
            state: "other-bucket",
            ...(expectedBuckets.length ? { expectedBuckets: [...expectedBuckets] } : {}),
          };
        }
        if (!seen) oldBucketGone = { notRemoved: input.openRemovals?.() ?? [] };
      }
      // Then no number of the lost site may name this token, also not number 1.
      const generation = (list[list.length - 1] ?? (oldBucketGone ? Math.max(lost, 1) : lost)) + 1;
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
            await immutableRecord(
              input.directory,
              evidenceId(CREDENTIAL_ID) + "-" + generation,
              record,
              input.lease,
            );
          },
        );
      } finally {
        value.fill(0);
      }
      buckets[String(generation)] = candidateBucket;
      await saveBuckets();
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
      for (const generation of await generations()) {
        const record = await load(generation);
        if (record.requestId === requestId)
          return { state: "saved", generation, ...leftBehind(record) };
      }
      return { state: "not-saved" };
    },
    /** Secret-free state for wizard display and refresh recovery. */
    async status(): Promise<CommunityMediaGeneration | null> {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      return record ? await metadata(record) : null;
    },
    /** The highest token number whose bucket is gone for good, or 0. */
    async goneThrough(): Promise<number> {
      assert(!disposed);
      if (gone !== undefined) return gone;
      const first = (await generations())[0];
      if (first === undefined) return 0;
      return (gone = (await load(first)).oldBucketGone ? first - 1 : 0);
    },
    /** Known bucket name(s) expected on a returned site before the first key is saved. */
    expectedBuckets(): string[] {
      assert(!disposed);
      return [...expectedBuckets];
    },
    /** True only when `generation` came from a multi-generation lost server AND its
     * bucket name is unknown, so a negative lookup cannot prove removal without a
     * post-return positive observation in that bucket. */
    returnedMultiGeneration(generation: number): boolean {
      assert(!disposed);
      return lost > 0 && generation <= lost && knownBucket(generation) === undefined;
    },
    /** True when both generations were saved on this server (> lost) and belong to
     * the same bucket. */
    sameBucket(a: number, b: number): boolean {
      assert(!disposed);
      if (a <= lost || b <= lost) return false;
      return a === b || (knownBucket(a) !== undefined && knownBucket(a) === knownBucket(b));
    },
    /** The token that removes a file stored with `generation`: the newest local key
     * naming that same bucket, or null when that bucket is not connected on this
     * server. Only when the bucket name is unknown does this fall back to the raw
     * generation (or the first post-return key). */
    async removalGeneration(generation: number): Promise<number | null> {
      assert(!disposed);
      const list = await generations();
      const own = knownBucket(generation);
      if (own !== undefined) return latestForBucket(own, list) ?? null;
      if (lost > 0 && generation <= lost) {
        const first = list[0];
        if (first === undefined) return generation;
        const firstBucket = knownBucket(first);
        return firstBucket !== undefined ? (latestForBucket(firstBucket, list) ?? first) : first;
      }
      return generation;
    },
    /** Resolve the active generation for local publication use only. The
     * plaintext exists inside the action callback and is zeroized after. */
    async useToken<T>(action: (token: string) => Promise<T>, generation?: number): Promise<T> {
      assert(!disposed);
      await input.lease.assertHeld();
      insist(generation === undefined || generation > (await api.goneThrough()), "media_storage_bucket_gone", 409);
      const list = await generations();
      let number: number | null | undefined = generation;
      if (generation !== undefined && generation <= lost) {
        const own = knownBucket(generation);
        number = own !== undefined ? (latestForBucket(own, list) ?? null) : (list[0] ?? null);
      }
      const record =
        number === undefined ? await active() : number && (await load(number));
      insist(record, "media_storage_credential_missing", 409);
      return decryptRecord(record, action);
    },
    /** Re-probe the committed credential read-only. The generation itself is
     * never mutated by a check: a declined result is the operator's signal to
     * replace, while the previous generation stays usable until one passes. */
    async recheckActive(): Promise<
      | { state: "missing" }
      | { state: "ok"; pinCount?: number }
      | { state: "declined" }
      | { state: "unavailable" }
    > {
      assert(!disposed);
      await input.lease.assertHeld();
      const record = await active();
      if (!record) return { state: "missing" };
      const outcome = await api.useToken(async (token) => {
        const probe = await checkPinListAccess(token, send);
        return probe.state === "ok"
          ? {
              state: "ok" as const,
              ...counted(probe),
            }
          : probe.state === "declined"
            ? { state: "declined" as const }
            : { state: "unavailable" as const };
      }, record.generation);
      // The observation is durable: after a restart the display still knows
      // the stored credential was declined or unverifiable, rather than
      // reverting to a bare saved appearance.
      const sequence = ((await observations()).pop() ?? 0) + 1;
      await immutableRecord(
        input.directory,
        evidenceId(CREDENTIAL_ID) + "-observation-" + sequence,
        {
          schema: "pirate.community-media-observation/1",
          generation: record.generation,
          sequence,
          outcome: outcome.state === "ok" ? "ok" : outcome.state,
          ...(outcome.state === "ok" ? counted(outcome) : {}),
          checkedAt: now(),
        } satisfies ObservationRecord,
        input.lease,
      );
      return outcome.state === "ok"
        ? {
            state: "ok",
            ...(outcome.pinCount === undefined
              ? {}
              : { pinCount: outcome.pinCount }),
          }
        : outcome.state === "declined"
          ? { state: "declined" }
          : { state: "unavailable" };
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
  // Backfill bucket names once at startup for keys saved before this file existed.
  const existing = await generations();
  const missing = existing.filter((g) => !(String(g) in buckets));
  if (missing.length) {
    await input.lease.assertHeld();
    for (const g of missing) {
      buckets[String(g)] = await decryptRecord(await load(g), async (token) => bucketNameOf(token));
    }
    await saveBuckets();
  }
  return api;
}
export type CommunityMediaStorage = Awaited<
  ReturnType<typeof createCommunityMediaStorage>
>;
