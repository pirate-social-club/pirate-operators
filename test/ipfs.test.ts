import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CID } from "multiformats/cid";
import { canonical, MAX_AUDIO_BYTES } from "../packages/community/common.ts";
import {
  addPin,
  fetchPublicIpfs,
  memoryIpfsCache,
  preparePin,
  reconcilePin,
} from "../packages/community/ipfs.ts";

test("fixed UnixFS roots bind a raw single chunk and a multi-block file independently of JSON property order", async () => {
  const bytes = new TextEncoder().encode("hello world\n"),
    intent = await preparePin(bytes, "application/json");
  assert.equal(
    intent.uri,
    "ipfs://bafkreifjjcie6lypi6ny7amxnfftagclbuxndqonfipmb64f2km2devei4",
  );
  const large = new Uint8Array(262145).map((_, index) => index % 251),
    multi = await preparePin(large, "audio/mpeg");
  assert.equal(CID.parse(multi.uri.slice(7)).code, 0x70);
  assert.equal(CID.parse(intent.uri.slice(7)).code, 0x55);
  assert.notEqual(
    multi.uri,
    (await preparePin(large.slice(0, 262144), "audio/mpeg")).uri,
  );
  const requests: Request[] = [];
  let receipts = 0;
  const result = await addPin(
    JSON.parse(canonical(intent)),
    bytes,
    "fixture-token",
    async (receipt) => {
      receipts++;
      assert.equal(JSON.parse(receipt.body).Hash, intent.uri.slice(7));
    },
    async (request) => {
      requests.push(request);
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/add")) assert.equal(receipts, 1);
      if (url.host === "rpc.filebase.io") {
        assert.equal(
          request.headers.get("authorization"),
          "Bearer fixture-token",
        );
        if (url.pathname.endsWith("/add")) {
          assert.equal(url.searchParams.get("cid-version"), "1");
          assert.equal(url.searchParams.get("wrap-with-directory"), "false");
          return Response.json({ Hash: intent.uri.slice(7) });
        }
        return Response.json({
          Keys: { [intent.uri.slice(7)]: { Type: "recursive" } },
        });
      }
      assert.equal(request.headers.has("authorization"), false);
      return new Response(new Uint8Array(bytes));
    },
  );
  assert.equal(result.retained, true);
  assert.equal(
    requests.filter((r) => new URL(r.url).pathname.endsWith("/add")).length,
    1,
  );
});

test("pin reconciliation uses only reads and needs both recursive retention and independently retrieved matching bytes", async () => {
  const bytes = new Uint8Array(300000).fill(27),
    intent = await preparePin(bytes, "audio/mpeg");
  let adds = 0,
    gateways = 0;
  const send = async (request: Request) => {
    const url = new URL(request.url);
    if (url.host === "rpc.filebase.io") {
      if (url.pathname.endsWith("/add")) adds++;
      return Response.json({
        Keys: { [intent.uri.slice(7)]: { Type: "recursive" } },
      });
    }
    gateways++;
    return new Response(new Uint8Array(bytes));
  };
  assert.equal(
    (await reconcilePin(intent, "fixture-token", send)).gateway,
    "https://ipfs.filebase.io",
  );
  assert.equal(adds, 0);
  assert.equal(gateways, 1);
  await assert.rejects(
    fetchPublicIpfs(
      intent.uri,
      intent.sha256,
      bytes.length,
      async () => new Response(new Uint8Array([1])),
    ),
    /public_ipfs_unavailable/,
  );
  await assert.rejects(
    reconcilePin(intent, "fixture-token", async () =>
      Response.json({ Keys: {} }),
    ),
  );
  await assert.rejects(
    fetchPublicIpfs(
      intent.uri,
      intent.sha256,
      bytes.length,
      async () => new Response(new Uint8Array(bytes.length + 1)),
    ),
    /public_ipfs_unavailable/,
  );
  await assert.rejects(
    addPin(
      intent,
      bytes,
      "fixture-token",
      async (receipt) => {
        assert.equal(JSON.parse(receipt.body).Hash, "unexpected");
      },
      async () => Response.json({ Hash: "unexpected" }),
    ),
    /pin_root_mismatch/,
  );
});

test("a pin response must be retained before interpretation or follow-up and failure never sends again implicitly", async () => {
  const bytes = new TextEncoder().encode("fixture"),
    intent = await preparePin(bytes, "application/json");
  let sends = 0;
  await assert.rejects(
    addPin(
      intent,
      bytes,
      "fixture-token",
      async () => {
        throw new Error("fixture persistence interruption");
      },
      async () => {
        sends++;
        return Response.json({ Hash: intent.uri.slice(7) });
      },
    ),
    /fixture persistence interruption/,
  );
  assert.equal(sends, 1);
  let retainedStatus = 0;
  await assert.rejects(
    addPin(
      intent,
      bytes,
      "fixture-token",
      async (receipt) => {
        retainedStatus = receipt.status;
      },
      async () => new Response("provider refused", { status: 401 }),
    ),
    /pin_provider_unavailable/,
  );
  assert.equal(retainedStatus, 401);
});

// Failure cases: an unbounded cache, a failed or mismatching gateway reply
// cached as content, a corrupt entry served, and a memory hit labelled as R2.
test("the memory cache holds only verified bytes within its entry and byte bounds", async () => {
  const docs = await Promise.all([1, 2, 3].map(async n => {
    const bytes = new TextEncoder().encode(canonical({ revision: n, pad: "x".repeat(100) }));
    return { bytes, pin: await preparePin(bytes, "application/json") };
  }));
  const served: string[] = [];
  let failing = false;
  const send = async (request: Request) => {
    served.push(request.url);
    if (failing) return new Response("unavailable", { status: 503 });
    const doc = docs.find(d => request.url.endsWith(d.pin.uri.slice(7)));
    return new Response(doc!.bytes);
  };
  const get = (i: number, cache: ReturnType<typeof memoryIpfsCache>) =>
    fetchPublicIpfs(docs[i]!.pin.uri, docs[i]!.pin.sha256, 65536, send, cache);
  // Entry bound 2, least recently used out.
  const cache = memoryIpfsCache({ entries: 2, bytes: 65536 });
  assert.equal((await get(0, cache)).gateway.startsWith("http"), true);
  assert.equal((await get(0, cache)).gateway, "memory:verified-public-content");
  await get(1, cache); await get(0, cache); await get(2, cache);
  served.length = 0;
  assert.equal((await get(0, cache)).gateway, "memory:verified-public-content");
  assert.equal((await get(2, cache)).gateway, "memory:verified-public-content");
  await get(1, cache);
  assert.equal(served.length, 1, "the least recently used entry was evicted");
  // Byte bound: one document fits, the next evicts it; an oversized one is never held.
  const small = memoryIpfsCache({ entries: 8, bytes: docs[0]!.bytes.length + 10 });
  await get(0, small); await get(1, small); served.length = 0;
  await get(1, small); await get(0, small);
  assert.equal(served.length, 1);
  const none = memoryIpfsCache({ entries: 8, bytes: 10 });
  await get(0, none); await get(0, none);
  assert.equal(served.length, 3);
  // A failed gateway is never cached and never becomes content.
  const fresh = memoryIpfsCache({ entries: 8, bytes: 65536 });
  failing = true;
  await assert.rejects(get(0, fresh), /public_ipfs_unavailable/);
  failing = false; served.length = 0;
  await get(0, fresh);
  assert.equal(served.length, 1);
  // Bytes that fail verification on a hit are not served; the gateway is used and the entry repaired.
  await fresh.write(docs[1]!.pin.uri, docs[1]!.pin.sha256, docs[0]!.bytes);
  served.length = 0;
  assert.deepEqual((await get(1, fresh)).bytes, docs[1]!.bytes);
  assert.equal(served.length, 1);
  assert.equal((await get(1, fresh)).gateway, "memory:verified-public-content");
});

test("fetchPublicIpfs caps a stalled Filebase gateway at 2s and falls back to Pinata with CID and SHA-256 verification", { timeout: 15000 }, async () => {
  const bytes = new TextEncoder().encode('{"kind":"worker-filebase-cap-test"}');
  const pin = await preparePin(bytes, "application/json");
  const seen: string[] = [];
  let filebaseAborted = false;
  const stalledFilebase = async (request: Request) => {
    const u = new URL(request.url);
    seen.push(u.origin);
    if (u.origin === "https://ipfs.filebase.io") {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 15_000);
        request.signal.addEventListener(
          "abort",
          () => {
            filebaseAborted = true;
            clearTimeout(timer);
            reject(request.signal.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    }
    return new Response(new Uint8Array(bytes), { status: 200 });
  };
  const t0 = Date.now();
  const result = await fetchPublicIpfs(pin.uri, pin.sha256, bytes.length, stalledFilebase);
  const elapsedMs = Date.now() - t0;
  assert.equal(filebaseAborted, true, "primary Filebase gateway must abort on its 2s cap");
  assert.equal(result.gateway, "https://gateway.pinata.cloud");
  assert.deepEqual(result.bytes, bytes);
  assert.deepEqual(seen, ["https://ipfs.filebase.io", "https://gateway.pinata.cloud"]);
  assert.ok(elapsedMs >= 1_800 && elapsedMs < 5_000, `expected ~2s cap fallback, got ${elapsedMs}ms`);
});

test("a new file only Filebase holds is read there first, and gets the long look after both short ones", async () => {
  const bytes = new TextEncoder().encode('{"kind":"worker-filebase-first-test"}');
  const pin = await preparePin(bytes, "application/json");
  const seen: string[] = [];
  const serve = (misses: number) => async (request: Request) => {
    const { origin } = new URL(request.url);
    seen.push(origin);
    return origin === "https://ipfs.filebase.io" && seen.length > misses
      ? new Response(new Uint8Array(bytes))
      : new Response("missing", { status: 404 });
  };
  await fetchPublicIpfs(pin.uri, pin.sha256, bytes.length, serve(0));
  assert.deepEqual(seen, ["https://ipfs.filebase.io"]);
  seen.length = 0;
  await fetchPublicIpfs(pin.uri, pin.sha256, bytes.length, serve(1));
  assert.deepEqual(seen, ["https://ipfs.filebase.io", "https://gateway.pinata.cloud", "https://ipfs.filebase.io"]);
});

/** Replaces the real two and thirty second timers: each look records its time
 * allowance, and a reply that needs longer than that is aborted at once. */
function gateways(t: TestContext, reply: (origin: string, allowedMs: number) => Response | null) {
  const allowance = new WeakMap<AbortSignal, { ms: number; stop: AbortController }>();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const stop = new AbortController();
    allowance.set(stop.signal, { ms, stop });
    return stop.signal;
  });
  let next: { ms: number; stop: AbortController } | undefined;
  const RealRequest = globalThis.Request;
  // A Request follows its signal through a new object, so note the original.
  t.mock.method(globalThis, "Request", function (input: string, init: RequestInit) {
    next = allowance.get(init.signal!);
    return new RealRequest(input, init);
  });
  const looks: [string, number][] = [];
  const send = async (request: Request) => {
    const { origin } = new URL(request.url), { ms } = next!;
    looks.push([origin, ms]);
    const response = reply(origin, ms);
    if (!response) throw new DOMException("simulated_timeout", "TimeoutError");
    return response;
  };
  return { looks, send };
}
const threeLooks = [
  ["https://ipfs.filebase.io", 2_000],
  ["https://gateway.pinata.cloud", 2_000],
  ["https://ipfs.filebase.io", 30_000],
];

test("a large new video that Filebase serves slowly at first is still read in full", async (t) => {
  const bytes = new Uint8Array(MAX_AUDIO_BYTES + 1).fill(7);
  const pin = await preparePin(bytes, "video/mp4");
  // Only Filebase holds it, and it needs twelve seconds.
  const { looks, send } = gateways(t, (origin, allowedMs) =>
    origin !== "https://ipfs.filebase.io"
      ? new Response("missing", { status: 404 })
      : allowedMs >= 12_000
        ? new Response(bytes)
        : null,
  );
  const read = await fetchPublicIpfs(pin.uri, pin.sha256, bytes.length, send);
  assert.equal(read.bytes.length, bytes.length);
  assert.equal(read.gateway, "https://ipfs.filebase.io");
  assert.deepEqual(looks, threeLooks);
});

test("a file missing everywhere is refused after three looks and never cached", async (t) => {
  const bytes = new TextEncoder().encode('{"kind":"missing-everywhere-test"}');
  const pin = await preparePin(bytes, "application/json");
  const { looks, send } = gateways(t, () => new Response("missing", { status: 404 }));
  const cache = memoryIpfsCache({ entries: 4, bytes: 1024 });
  await assert.rejects(
    fetchPublicIpfs(pin.uri, pin.sha256, bytes.length, send, cache),
    /public_ipfs_unavailable/,
  );
  assert.deepEqual(looks, threeLooks);
  assert.equal(await cache.read(pin.uri, pin.sha256, bytes.length), undefined);
});

test("wrong bytes from every gateway are refused on every look", async (t) => {
  const pin = await preparePin(new TextEncoder().encode('{"kind":"right"}'), "application/json");
  const { looks, send } = gateways(t, () => new Response('{"kind":"wrong"}'));
  await assert.rejects(fetchPublicIpfs(pin.uri, pin.sha256, 1024, send), /public_ipfs_unavailable/);
  assert.deepEqual(looks, threeLooks);
});
