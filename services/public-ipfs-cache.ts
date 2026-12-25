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
import { bytes32, insist, MAX_AUDIO_BYTES } from "../packages/community/common.ts";
import { hasMediaRoom, type MediaRoom } from "../packages/community-media/room.ts";

const cacheBucket = new WeakMap<PublicIpfsCache, R2Bucket>();
export const bucketOfPublicIpfsCache = (cache?: PublicIpfsCache) =>
  cache ? cacheBucket.get(cache) : undefined;
const inFlightByBucket = new WeakMap<R2Bucket, Map<string, Promise<unknown>>>();

/** Warm local R2 verification holds for one hour before the next read re-hashes the whole file. */
export const VERIFIED_R2_TTL_MS = 60 * 60 * 1000;

/** Shares one in-flight miss per bucket and key until it settles. */
export function coalesceBucketWork<T>(
  bucket: R2Bucket,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  let flights = inFlightByBucket.get(bucket);
  if (!flights) {
    flights = new Map();
    inFlightByBucket.set(bucket, flights);
  }
  const existing = flights.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const running = Promise.resolve()
    .then(work)
    .finally(() => {
      if (flights!.get(key) === running) flights!.delete(key);
    });
  flights.set(key, running);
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
      // Without room it is read from the gateway each time.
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

/** Reads verified public IPFS content through `cache`, coalescing concurrent
 * misses per bucket and key when a bucket is known. */
export async function fetchCachedPublicIpfs(
  uri: string,
  expectedSha256: Hex,
  maximum: number,
  send?: IpfsTransport,
  cache?: PublicIpfsCache,
  deadline = Infinity,
  coalesceBucket?: R2Bucket,
) {
  const bucket = coalesceBucket ?? bucketOfPublicIpfsCache(cache);
  if (!bucket || deadline !== Infinity) {
    return fetchPublicIpfs(uri, expectedSha256, maximum, send, cache, deadline);
  }
  const key = `${publicIpfsCacheKey(uri, expectedSha256)}\n${maximum}`;
  return coalesceBucketWork(bucket, key, () =>
    fetchPublicIpfs(uri, expectedSha256, maximum, send, cache),
  );
}
