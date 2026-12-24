import assert from "node:assert/strict";
import { preparePin } from "../../packages/community/ipfs.ts";

/** Explicit simulation of the Filebase calls that setup makes: one bucket for each
 * account, any number of keys for a bucket, and a public gateway over all of them. */
export function filebaseBuckets(published = new Map<string, Uint8Array>()) {
  const keys = new Map<string, Set<string>>();
  let failing: "refused" | "lost" | undefined, adds = 0;
  return {
    get adds() { return adds; },
    /** A key of a new bucket, or a second one of the bucket that `sibling` opens. */
    key(token: string, sibling?: string) { keys.set(token, sibling ? keys.get(sibling)! : new Set()); },
    revoke(token: string) { assert.ok(keys.delete(token)); },
    /** The next file is answered with an error, or arrives without an answer. */
    failNextAdd(how: "refused" | "lost") { failing = how; },
    async send(request: Request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ipfs/")) {
        const bytes = published.get(url.pathname.slice(6));
        return bytes ? new Response(bytes.slice()) : new Response("missing", { status: 404 });
      }
      const bucket = keys.get(request.headers.get("authorization")?.slice("Bearer ".length) ?? "");
      if (!bucket) return new Response("refused", { status: 401 });
      if (url.pathname === "/api/v0/add") {
        adds++;
        const how = failing;
        failing = undefined;
        if (how === "refused") return new Response("unavailable", { status: 500 });
        const bytes = new Uint8Array(await ((await request.formData()).get("file") as File).arrayBuffer());
        const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
        bucket.add(cid);
        published.set(cid, bytes);
        if (how === "lost") throw new Error("the file arrived and its answer was lost");
        return Response.json({ Hash: cid });
      }
      assert.equal(url.pathname, "/api/v0/pin/ls");
      const asked = url.searchParams.get("arg");
      return Response.json({ Keys: Object.fromEntries([...bucket].filter((cid) => !asked || cid === asked).map((cid) => [cid, { Type: "recursive" }])) });
    },
  };
}
