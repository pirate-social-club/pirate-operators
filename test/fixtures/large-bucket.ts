import { CID } from "multiformats/cid";
import { create } from "multiformats/hashes/digest";

/** The pin/ls answer of a bucket with 20,000 other files, about 1.7 MB, in
 * pieces that end anywhere. `last` are the roots at its end. */
export function largeBucket(last: string[] = [], cut = 0) {
  const keys: Record<string, { Type: string }> = {};
  for (let i = 0; i < 20_000; i++) {
    const digest = new Uint8Array(32);
    new DataView(digest.buffer).setUint32(0, i);
    keys[CID.create(1, 0x55, create(0x12, digest)).toString()] = { Type: "recursive" };
  }
  for (const root of last) keys[root] = { Type: "recursive" };
  const text = JSON.stringify({ Keys: keys }), bytes = new TextEncoder().encode(text.slice(0, text.length - cut));
  let from = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (from >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(from, from += 16_381));
    },
  }), { headers: { "content-type": "application/json" } });
}
