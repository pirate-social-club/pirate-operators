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
import { hasMediaRoom, type MediaRoom } from "../packages/community-media/room.ts";

const cacheBucket = new WeakMap<PublicIpfsCache, R2Bucket>();
export const bucketOfPublicIpfsCache = (cache?: PublicIpfsCache) =>
  cache ? cacheBucket.get(cache) : undefined;

/** Warm local R2 verification holds for one hour before the next read re-hashes the whole file. */
export const VERIFIED_R2_TTL_MS = 60 * 60 * 1000;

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
let completedSharedDownloads = 0;

const within = (now: number, from: number, until: number) =>
  now >= from && now < until;

/** Whether an active shared download or write-back is already running for this key. */
export function hasSharedBucketDownload(bucket: R2Bucket, key: string): boolean {
  const slot = downloadsByBucket.get(bucket)?.get(key);
  return Boolean(
    slot && !slot.done && (slot.finishing || within(Date.now(), slot.startedAtMs, slot.deadlineMs)),
  );
}

/** Monotonic count of completed shared downloads across buckets. */
export function sharedDownloadCompletions(): number {
  return completedSharedDownloads;
}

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
    if (!slot || slot.done) break;
    if (!within(now, slot.startedAtMs, slot.deadlineMs)) {
      if (slot.finishing) throw new CommunityError("public_ipfs_unavailable", 503);
      break;
    }
    slot.waiters++;
    try {
      for (;;) {
        if (slot.result) return slot.result.value;
        if (slot.error) throw slot.error.value;
        if (slot.done) break;
        if (!within(now, slot.startedAtMs, slot.deadlineMs)) {
          if (slot.finishing) throw new CommunityError("public_ipfs_unavailable", 503);
          break;
        }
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
    if (slot.done || (!slot.finishing && !within(now, slot.startedAtMs, slot.deadlineMs))) {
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
      completedSharedDownloads++;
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
  if (!input.after) return running;
  return new Promise<T>((resolve, reject) => {
    let settled = false, waitTimer: ReturnType<typeof setTimeout> | undefined;
    const done = (ok: boolean, out: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(waitTimer);
      ok ? resolve(out as T) : reject(out);
    };
    running.then((value) => done(true, value), (error) => done(false, error));
    const poll = () => {
      if (settled) return;
      const current = Date.now();
      if (own.finishing && !within(current, own.startedAtMs, own.deadlineMs))
        return done(false, new CommunityError("public_ipfs_unavailable", 503));
      waitTimer = setTimeout(poll, Math.min(Math.max(1, own.finishing ? own.deadlineMs - current : DOWNLOAD_LOOK_MS), DOWNLOAD_LOOK_MS));
      (waitTimer as { unref?: () => void }).unref?.();
    };
    poll();
  });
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
  const cacheLabel = cache?.label ?? "r2:verified-public-content";
  const readOnly: PublicIpfsCache | undefined = cache && {
    ...(cache.label !== undefined ? { label: cache.label } : {}),
    read: (u, d, m) => cache.read(u, d, m),
    write: async () => {},
  };
  return shareBucketDownload({
    bucket,
    key,
    budgetMs: options?.budgetMs ?? DOWNLOAD_SHARE_BUDGET_MS,
    waitUntil: options?.waitUntil,
    read: (budgetMs, signal) =>
      fetchPublicIpfs(uri, expectedSha256, maximum, abortableTransport(send, signal), readOnly, Date.now() + budgetMs),
    after: cache
      ? async ({ bytes, gateway }) => {
          if (gateway !== cacheLabel) try { await cache.write(uri, expectedSha256, bytes); } catch {}
        }
      : undefined,
  });
}
