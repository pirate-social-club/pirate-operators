// Only published public content enters this namespace. No public key-serving
// route or bucket-access change is introduced; current chain authority is still
// checked by each caller before resolving these bytes.
import { hexToBytes, sha256, type Hex } from "viem";
import {
  fetchPublicIpfs,
  preparePin,
  readBoundedStream,
  type IpfsTransport,
  type PublicIpfsCache,
} from "../packages/community/ipfs.ts";
import { ipfsUri } from "../packages/community/manifest-core.ts";
import { bytes32, CommunityError, insist, MAX_AUDIO_BYTES } from "../packages/community/common.ts";
import {
  hasCacheWriteBackRoom,
  hasMediaRoom,
  type MediaRoom,
} from "../packages/community-media/room.ts";

const cacheBucket = new WeakMap<PublicIpfsCache, R2Bucket>();
const cacheRoom = new WeakMap<PublicIpfsCache, MediaRoom | undefined>();
export const bucketOfPublicIpfsCache = (cache?: PublicIpfsCache) =>
  cache ? cacheBucket.get(cache) : undefined;

/** Checks whether `cache` has write-back room above the 5 GiB + 256 MiB margin
 * for writing back a fetched published song audio file. */
export async function hasPublicIpfsWriteBackRoom(
  cache: PublicIpfsCache | undefined,
  bytes: number,
): Promise<boolean> {
  if (!cache) return false;
  return hasCacheWriteBackRoom(cacheRoom.get(cache), bytes);
}

/** Wraps `cache` so callers can read warm local entries without ever writing
 * bytes back to R2 (used by `/health` and song projection measurement). */
export function readOnlyPublicIpfsCache(
  cache?: PublicIpfsCache,
): PublicIpfsCache | undefined {
  if (!cache) return undefined;
  return {
    label: cache.label,
    read: (uri, digest, maximum) => cache.read(uri, digest, maximum),
    write: async () => {},
  };
}

/** Warm local R2 verification holds for one hour before the next read re-hashes the whole file. */
export const VERIFIED_R2_TTL_MS = 60 * 60 * 1000;

/** Short-lived in-memory reuse of verified remote downloads when disk room is
 * below the write-back margin, so successive seeks do not re-download the whole file. */
export const LOW_ROOM_REUSE_TTL_MS = 5 * 60 * 1000;
export const LOW_ROOM_REUSE_MAX_BYTES = 64 * 1024 * 1024;

interface LowRoomEntry {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly uri: string;
  readonly sha256: Hex;
  readonly byteLength: number;
  readonly storedAt: number;
}

const lowRoomByBucket = new WeakMap<R2Bucket, Map<string, LowRoomEntry>>();

function pruneLowRoomBucket(map: Map<string, LowRoomEntry>, now: number) {
  let total = 0;
  for (const [k, entry] of map) {
    if (now < entry.storedAt || now - entry.storedAt >= LOW_ROOM_REUSE_TTL_MS) {
      map.delete(k);
    } else {
      total += entry.bytes.byteLength;
    }
  }
  while (total > LOW_ROOM_REUSE_MAX_BYTES && map.size > 0) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = map.get(oldestKey)!;
    total -= oldest.bytes.byteLength;
    map.delete(oldestKey);
  }
}

export function rememberLowRoomBytes(
  bucket: R2Bucket,
  key: string,
  entry: {
    readonly bytes: Uint8Array;
    readonly uri: string;
    readonly sha256: Hex;
    readonly byteLength: number;
    readonly now: number;
  },
) {
  if (
    entry.bytes.byteLength !== entry.byteLength ||
    entry.byteLength <= 0 ||
    entry.byteLength > LOW_ROOM_REUSE_MAX_BYTES ||
    !Number.isSafeInteger(entry.now) ||
    entry.now <= 0
  ) {
    return;
  }
  let map = lowRoomByBucket.get(bucket);
  if (!map) {
    map = new Map();
    lowRoomByBucket.set(bucket, map);
  }
  map.delete(key);
  map.set(key, {
    bytes: Uint8Array.from(entry.bytes),
    uri: entry.uri,
    sha256: entry.sha256,
    byteLength: entry.byteLength,
    storedAt: entry.now,
  });
  pruneLowRoomBucket(map, entry.now);
}

export function readLowRoomBytes(
  bucket: R2Bucket,
  key: string,
  expected: {
    readonly uri: string;
    readonly sha256: Hex;
    readonly byteLength: number;
    readonly now: number;
  },
): Uint8Array<ArrayBuffer> | undefined {
  const map = lowRoomByBucket.get(bucket);
  if (!map) return undefined;
  const entry = map.get(key);
  if (!entry) return undefined;
  if (
    entry.uri !== expected.uri ||
    entry.sha256 !== expected.sha256 ||
    entry.byteLength !== expected.byteLength ||
    expected.now < entry.storedAt ||
    expected.now - entry.storedAt >= LOW_ROOM_REUSE_TTL_MS
  ) {
    map.delete(key);
    return undefined;
  }
  map.delete(key);
  map.set(key, entry);
  return entry.bytes;
}

export function forgetLowRoomBytes(bucket: R2Bucket, key: string) {
  lowRoomByBucket.get(bucket)?.delete(key);
}

/** Independent wall-clock budget for one shared cold download across gateway retries. */
export const DOWNLOAD_SHARE_BUDGET_MS = 36_000;
const DOWNLOAD_LOOK_MS = 25;

interface DownloadSlot<T = unknown> {
  readonly startedAtMs: number;
  deadlineMs: number;
  finishing: boolean;
  waiters: number;
  done: boolean;
  result?: { readonly value: T };
  error?: { readonly value: unknown };
}

const downloadsByBucket = new WeakMap<R2Bucket, Map<string, DownloadSlot>>();

const within = (now: number, from: number, until: number) =>
  now >= from && now < until;

/** Counts waiting requests currently attached to in-flight shared downloads on `bucket`. */
export function sharedDownloadWaiters(bucket: R2Bucket): number {
  const slots = downloadsByBucket.get(bucket);
  if (!slots) return 0;
  let total = 0;
  for (const slot of slots.values()) total += slot.waiters;
  return total;
}

/** Deterministic barrier for tests: resolves once at least `minWaiters` requests
 * have joined an in-flight shared download on `bucket`, or rejects after `timeoutMs`.
 * Polls plain counters in the caller's own request context to avoid cross-request I/O. */
export async function waitForSharedDownloadWaiters(
  bucket: R2Bucket,
  minWaiters: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (sharedDownloadWaiters(bucket) < minWaiters) {
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(
        `timed out waiting for ${minWaiters} shared download waiters`,
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(DOWNLOAD_LOOK_MS, left)),
    );
  }
}

/** Deterministically expires active shared downloads for `bucket` using plain
 * state only so each owning request aborts inside its own workerd I/O context. */
export function expireSharedDownloads(bucket: R2Bucket): number {
  const slots = downloadsByBucket.get(bucket);
  if (!slots) return 0;
  let expired = 0;
  for (const slot of slots.values()) {
    if (!slot.done && slot.deadlineMs > 0) {
      slot.deadlineMs = 0;
      expired++;
    }
  }
  return expired;
}

/** Binds an independent abort signal to an IPFS transport without mutating callers' requests. */
export function abortableTransport(
  send: IpfsTransport | undefined,
  signal: AbortSignal,
): IpfsTransport {
  const base: IpfsTransport = send ?? ((request) => fetch(request));
  return (request) => {
    if (signal.aborted) {
      return Promise.reject(
        signal.reason ?? new CommunityError("public_ipfs_unavailable", 503),
      );
    }
    return base(
      new Request(request, {
        signal: AbortSignal.any([request.signal, signal]),
      }),
    );
  };
}

/** Shares one in-flight download per bucket and key without tying its lifetime
 * to any single viewer request. Follows `community-live-playlist-share.ts`:
 * waiting requests poll plain values on their own timer instead of awaiting
 * another request's I/O promise, and the active download runs under its own
 * time limit kept alive with `waitUntil`. */
export async function shareBucketDownload<T>(input: {
  readonly bucket: R2Bucket;
  readonly key: string;
  readonly budgetMs?: number;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly read: (budgetMs: number, signal: AbortSignal) => Promise<T>;
  /** Runs once after `read` succeeds, outside the download's time limit, while
   * keeping waiting viewers attached and propagating any refusal once. */
  readonly after?: (value: T) => Promise<void>;
}): Promise<T> {
  const { bucket, key } = input;
  const budgetMs = Math.max(1, input.budgetMs ?? DOWNLOAD_SHARE_BUDGET_MS);
  let slots = downloadsByBucket.get(bucket);
  if (!slots) {
    slots = new Map();
    downloadsByBucket.set(bucket, slots);
  }
  let now = Date.now();
  const viewerDeadlineMs = now + budgetMs;

  for (;;) {
    const slot = slots.get(key) as DownloadSlot<T> | undefined;
    if (!slot || slot.done || !within(now, slot.startedAtMs, slot.deadlineMs)) {
      break;
    }
    slot.waiters++;
    try {
      for (;;) {
        if (slot.result) return slot.result.value;
        if (slot.error) throw slot.error.value;
        if (slot.done || !within(now, slot.startedAtMs, slot.deadlineMs)) break;
        if (!slot.finishing && now >= viewerDeadlineMs) {
          throw new CommunityError("public_ipfs_unavailable", 503);
        }
        const limitMs = slot.finishing
          ? slot.deadlineMs
          : Math.min(slot.deadlineMs, viewerDeadlineMs);
        const pauseMs = Math.min(DOWNLOAD_LOOK_MS, Math.max(1, limitMs - now));
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
        now = Date.now();
      }
    } finally {
      slot.waiters--;
    }
  }

  for (const [id, slot] of slots) {
    if (slot.done || !within(now, slot.startedAtMs, slot.deadlineMs)) {
      slots.delete(id);
    }
  }
  const remaining = Math.min(budgetMs, viewerDeadlineMs - now);
  if (remaining <= 0) {
    throw new CommunityError("public_ipfs_unavailable", 503);
  }
  // Nothing is awaited between the last look and this claim, so one viewer runs the download.
  const own: DownloadSlot<T> = {
    startedAtMs: now,
    deadlineMs: now + remaining,
    finishing: false,
    waiters: 0,
    done: false,
  };
  slots.set(key, own);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const fetched = new Promise<T>((resolve, reject) => {
    let settled = false;
    const onTimeout = () => {
      if (settled) return;
      settled = true;
      timedOut = true;
      clearTimeout(timer);
      own.done = true;
      if (slots.get(key) === own) slots.delete(key);
      const error = new CommunityError("public_ipfs_unavailable", 503);
      controller.abort(error);
      reject(error);
    };
    const scheduleCheck = () => {
      if (settled) return;
      const current = Date.now();
      if (current < own.startedAtMs) {
        own.deadlineMs = Math.min(own.deadlineMs, current + remaining);
      }
      const left = own.deadlineMs - current;
      if (left <= 0) {
        onTimeout();
        return;
      }
      timer = setTimeout(scheduleCheck, Math.min(left, DOWNLOAD_LOOK_MS));
      (timer as { unref?: () => void }).unref?.();
    };
    scheduleCheck();
    Promise.resolve()
      .then(() => input.read(remaining, controller.signal))
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
  });
  const running = fetched
    .then(async (value) => {
      if (input.after) {
        own.finishing = true;
        own.deadlineMs = Math.max(
          own.deadlineMs,
          Date.now() + DOWNLOAD_SHARE_BUDGET_MS,
        );
        await input.after(value);
      }
      own.result = { value };
      own.done = true;
      if (slots.get(key) === own) slots.delete(key);
      return value;
    })
    .catch((error) => {
      clearTimeout(timer);
      if (!timedOut) own.error = { value: error };
      own.done = true;
      if (slots.get(key) === own) slots.delete(key);
      throw error;
    });
  input.waitUntil?.(running.catch(() => undefined));
  return running;
}

export async function verifyPublicIpfsBytes(
  uri: string,
  expectedSha256: Hex,
  maximum: number,
  bytes: Uint8Array,
) {
  insist(bytes.length <= maximum, "ipfs_content_too_large", 503);
  insist(sha256(bytes) === expectedSha256, "ipfs_digest_mismatch", 503);
  // A correct file hash is not the root CID for a multi-block file.
  const root = await preparePin(
    bytes,
    bytes.length > MAX_AUDIO_BYTES ? "video/mp4" : "application/json",
  );
  insist(root.uri === uri, "ipfs_root_mismatch", 503);
}

/**
 * Wraps a warm R2 stream so any read error, short read (truncated disk blob),
 * or oversized read immediately evicts the warm verification entry so the next
 * request runs full digest verification and IPFS fallback. Client cancellation
 * (normal browser seek/abort) cancels upstream without evicting the entry.
 */
export function watchVerifiedR2Stream(
  body: NonNullable<Awaited<ReturnType<R2Bucket["get"]>>>["body"],
  expectedBytes: number,
  onFailure: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let received = 0;
  let failed = false;
  let cancelled = false;
  const fail = () => {
    if (failed) return;
    failed = true;
    onFailure();
  };
  const watched = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (done) {
          if (received !== expectedBytes) {
            fail();
            controller.error(new Error("verified_r2_short_stream"));
            return;
          }
          controller.close();
          return;
        }
        received += value.byteLength;
        if (received > expectedBytes) {
          fail();
          await reader.cancel().catch(() => {});
          controller.error(new Error("verified_r2_oversized_stream"));
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        if (cancelled) return;
        fail();
        controller.error(error);
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason);
    },
  });
  // Preserve explicit Content-Length framing on workerd 206/200 responses
  // instead of falling back to chunked encoding (needed by Safari/AVPlayer).
  const FixedStream = (
    globalThis as {
      FixedLengthStream?: new (
        expectedLength: number,
      ) => TransformStream<Uint8Array, Uint8Array>;
    }
  ).FixedLengthStream;
  if (typeof FixedStream !== "function") return watched;
  const fixed = new FixedStream(expectedBytes);
  void watched.pipeTo(fixed.writable).catch(() => {
    // Stream errors propagate to the response; a cancelled client stops upstream on the next chunk.
  });
  return fixed.readable;
}

export function publicIpfsCacheKey(uri: string, digest: Hex) {
  return `public-ipfs/v1/${ipfsUri(uri).slice(7)}/${bytes32(digest)}`;
}

export function publicIpfsCache(media: R2Bucket, room?: MediaRoom): PublicIpfsCache {
  const cache: PublicIpfsCache = {
    async read(uri, digest, maximum) {
      const stored = await media.get(publicIpfsCacheKey(uri, digest));
      if (!stored) return undefined;
      if (stored.size > maximum) {
        await stored.body.cancel();
        insist(false, "ipfs_content_too_large", 503);
      }
      return readBoundedStream(stored.body, maximum);
    },
    async write(uri, digest, bytes) {
      // Without room for the bytes, serve from memory and keep no copy.
      if (!await hasMediaRoom(room, bytes.byteLength)) return;
      await media.put(publicIpfsCacheKey(uri, digest), new Uint8Array(bytes), {
        sha256: hexToBytes(digest),
        httpMetadata: { contentType: "application/octet-stream" },
      });
    },
  };
  cacheBucket.set(cache, media);
  cacheRoom.set(cache, room);
  return cache;
}

/** Reads verified public IPFS content through `cache`, sharing one bounded
 * in-flight download per bucket and key when a bucket is known. */
export async function fetchCachedPublicIpfs(
  uri: string,
  expectedSha256: Hex,
  maximum: number,
  send?: IpfsTransport,
  cache?: PublicIpfsCache,
  deadline = Infinity,
  coalesceBucket?: R2Bucket,
  options?: {
    readonly waitUntil?: (promise: Promise<unknown>) => void;
    readonly budgetMs?: number;
  },
) {
  const bucket = coalesceBucket ?? bucketOfPublicIpfsCache(cache);
  if (!bucket || deadline !== Infinity) {
    return fetchPublicIpfs(uri, expectedSha256, maximum, send, cache, deadline);
  }
  const key = `${publicIpfsCacheKey(uri, expectedSha256)}\n${maximum}`;
  return shareBucketDownload({
    bucket,
    key,
    budgetMs: options?.budgetMs ?? DOWNLOAD_SHARE_BUDGET_MS,
    waitUntil: options?.waitUntil,
    read: (budgetMs, signal) =>
      fetchPublicIpfs(
        uri,
        expectedSha256,
        maximum,
        abortableTransport(send, signal),
        cache,
        Date.now() + budgetMs,
      ),
  });
}
