// Only published public content enters this namespace. No public key-serving
// route or bucket-access change is introduced; current chain authority is still
// checked by each caller before resolving these bytes.
import { hexToBytes, type Hex } from "viem";
import {
  readBounded,
  type PublicIpfsCache,
} from "../packages/community/ipfs.ts";
import { ipfsUri } from "../packages/community/manifest-core.ts";
import { bytes32, insist } from "../packages/community/common.ts";

export function publicIpfsCacheKey(uri: string, digest: Hex) {
  return `public-ipfs/v1/${ipfsUri(uri).slice(7)}/${bytes32(digest)}`;
}

export function publicIpfsCache(media: R2Bucket): PublicIpfsCache {
  return {
    async read(uri, digest, maximum) {
      const stored = await media.get(publicIpfsCacheKey(uri, digest));
      if (!stored) return undefined;
      if (stored.size > maximum) {
        await stored.body.cancel();
        insist(false, "ipfs_content_too_large", 503);
      }
      return readBounded(new Response(stored.body), maximum);
    },
    async write(uri, digest, bytes) {
      await media.put(publicIpfsCacheKey(uri, digest), new Uint8Array(bytes), {
        sha256: hexToBytes(digest),
        httpMetadata: { contentType: "application/octet-stream" },
      });
    },
  };
}
