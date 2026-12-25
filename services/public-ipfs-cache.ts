// Only published public content enters this namespace. No public key-serving
// route or bucket-access change is introduced; current chain authority is still
// checked by each caller before resolving these bytes.
import { hexToBytes, type Hex } from "viem";
import {
  readBoundedStream,
  type PublicIpfsCache,
} from "../packages/community/ipfs.ts";
import { ipfsUri } from "../packages/community/manifest-core.ts";
import { bytes32, insist } from "../packages/community/common.ts";
import { hasMediaRoom, type MediaRoom } from "../packages/community-media/room.ts";

const cacheBucket = new WeakMap<PublicIpfsCache, R2Bucket>();
export const bucketOfPublicIpfsCache = (cache?: PublicIpfsCache) =>
  cache ? cacheBucket.get(cache) : undefined;

/** Warm local R2 verification holds for one hour before the next read re-hashes the whole file. */
export const VERIFIED_R2_TTL_MS = 60 * 60 * 1000;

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
