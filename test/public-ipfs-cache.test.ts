import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { CommunityError } from "../packages/community/common.ts";
import { preparePin, type PublicIpfsCache } from "../packages/community/ipfs.ts";
import {
  DOWNLOAD_SHARE_BUDGET_MS,
  fetchCachedPublicIpfs,
  sharedDownloadWaiters,
} from "../services/public-ipfs-cache.ts";

const bytes = Uint8Array.from({ length: 262145 }, (_, i) => i % 251);
const intent = await preparePin(bytes, "audio/mpeg");
const key = `public-ipfs/v1/${intent.uri.slice(7)}/${intent.sha256}`;
const compiled = await build({
  stdin: {
    contents: `import { CommunityError } from './packages/community/common.ts';
      import {
        abortableTransport,
        expireSharedDownloads,
        fetchCachedPublicIpfs,
        publicIpfsCache,
        shareBucketDownload,
        waitForSharedDownloadWaiters,
      } from './services/public-ipfs-cache.ts';
      const intent=${JSON.stringify(intent)};
      export default {async fetch(request,env,ctx){
        const url=new URL(request.url), q=url.searchParams;
        if(url.pathname==='/waiters'){
          await waitForSharedDownloadWaiters(env.MEDIA,Number(q.get('n')??1),5000);
          return Response.json({ok:true});
        }
        if(url.pathname==='/expire'){
          return Response.json({expired:expireSharedDownloads(env.MEDIA)});
        }
        if(url.pathname==='/share'){
          try {
            const value=await shareBucketDownload({
              bucket:env.MEDIA,
              key:q.get('key')??'share-key',
              ...(q.has('budget')?{budgetMs:Number(q.get('budget'))}:{}),
              waitUntil:(work)=>ctx.waitUntil(work),
              read:async(_budget,signal)=>{
                const res=await abortableTransport(undefined,signal)(new Request('https://origin.example/blob'));
                if(!res.ok) throw new CommunityError('public_ipfs_unavailable',503);
                return new Uint8Array(await res.arrayBuffer());
              },
              after:async()=>{
                if(q.has('afterDelay')) await new Promise((resolve)=>setTimeout(resolve,Number(q.get('afterDelay'))));
                if(q.has('afterStatus')) throw new CommunityError('media_unavailable',Number(q.get('afterStatus')));
              },
            });
            return Response.json({size:value.length});
          } catch(error){
            return Response.json({code:error?.code??'error'},{status:error?.status??503});
          }
        }
        const base=publicIpfsCache(env.MEDIA,q.has('room')?async()=>Number(q.get('room')):undefined);
        const mode=q.get('mode');
        const cache=mode==='uncached'?undefined:mode?{
          read:mode==='read-failure'?async()=>{throw Error('R2 unavailable')}:base.read,
          write:mode==='write-failure'?async()=>{throw Error('R2 unavailable')}:base.write,
        }:base;
        const options={
          waitUntil:(work)=>ctx.waitUntil(work),
          ...(q.has('budget')?{budgetMs:Number(q.get('budget'))}:{}),
        };
        const run=()=>fetchCachedPublicIpfs(q.get('uri')??intent.uri,q.get('digest')??intent.sha256,
          Number(q.get('maximum')??intent.byteLength),undefined,cache,Infinity,undefined,options);
        if(q.get('abandon')==='1'){
          void run().catch(()=>undefined);
          return Response.json({abandoned:true},{status:202});
        }
        try {const value=await run();
          return Response.json({gateway:value.gateway,size:value.bytes.length});
        } catch(error){return Response.json({code:error.code},{status:503})}
      }};`,
    resolveDir: process.cwd(),
    sourcefile: "public-ipfs-cache-runtime-fixture.ts",
  },
  bundle: true,
  write: false,
  platform: "browser",
  format: "esm",
  target: "es2024",
  external: ["node:*"],
  logLevel: "silent",
});
async function waitBounded(
  barrier: Promise<void>,
  earlyExit: Promise<unknown>,
  label: string,
  timeoutMs = 5_000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      barrier,
      earlyExit.then(
        () => {
          throw new Error(`${label} finished before reaching barrier`);
        },
        (error) => {
          throw new Error(`${label} rejected before reaching barrier: ${String(error)}`);
        },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function withTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function fixture(options?: {
  onOutbound?: () => Promise<void> | void;
}) {
  let requests = 0,
    available = true;
  const mf = new Miniflare({
    modules: true,
    script: compiled.outputFiles[0]!.text,
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: ["MEDIA"],
    outboundService: async () => {
      requests++;
      await options?.onOutbound?.();
      return available
        ? new Response(bytes)
        : new Response("offline", { status: 503 });
    },
  });
  return {
    mf,
    bucket: await mf.getR2Bucket("MEDIA"),
    requests: () => requests,
    available: (value: boolean) => {
      available = value;
    },
    read: (query = "") =>
      mf.dispatchFetch("https://cache-fixture.example/?" + query),
    share: (query = "") =>
      mf.dispatchFetch("https://cache-fixture.example/share?" + query),
    waiters: async (n: number) => {
      const response = await mf.dispatchFetch(
        `https://cache-fixture.example/waiters?n=${n}`,
      );
      assert.equal(response.status, 200);
    },
    expire: async () => {
      const response = await mf.dispatchFetch(
        "https://cache-fixture.example/expire",
      );
      assert.equal(response.status, 200);
      return ((await response.json()) as { expired: number }).expired;
    },
  };
}

test("real R2 cached public bytes survive gateway outage; eviction and smaller limits fail closed", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.read()).status, 200);
    assert.equal(f.requests(), 1);
    const stored = await f.bucket.get(key);
    assert.equal(stored?.size, bytes.length);
    assert.deepEqual(new Uint8Array(await stored!.arrayBuffer()), bytes);
    f.available(false);
    const warm = await f.read();
    assert.equal(warm.status, 200);
    assert.deepEqual(await warm.json(), {
      gateway: "r2:verified-public-content",
      size: bytes.length,
    });
    assert.equal(f.requests(), 1);
    assert.equal((await f.read("maximum=" + (bytes.length - 1))).status, 503);
    // With both gateways down, one read looks at Filebase, Pinata, then Filebase.
    assert.equal(f.requests(), 4);
    await f.bucket.delete(key);
    assert.equal((await f.read()).status, 503);
    assert.equal(f.requests(), 7);
    f.available(true);
    assert.equal((await f.read()).status, 200);
  } finally {
    await f.mf.dispose();
  }
});

test("corrupt R2 bytes, wrong digests and mismatched root CIDs never become public content", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.read()).status, 200);
    await f.bucket.put(key, new Uint8Array([1, 2, 3]));
    f.available(false);
    assert.equal((await f.read()).status, 503);
    f.available(true);
    assert.equal((await f.read()).status, 200);
    assert.deepEqual(
      new Uint8Array(await (await f.bucket.get(key))!.arrayBuffer()),
      bytes,
    );
    assert.equal((await f.read("digest=0x" + "ff".repeat(32))).status, 503);
    const other = await preparePin(
      new Uint8Array([1, 2, 3]),
      "application/json",
    );
    assert.equal(
      (await f.read("uri=" + encodeURIComponent(other.uri))).status,
      503,
    );
    assert.equal((await f.bucket.list()).objects.length, 1);
  } finally {
    await f.mf.dispose();
  }
});

test("R2 failures do not reject authenticated gateway bytes and uncached calls still prove remote availability", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.read("mode=write-failure")).status, 200);
    assert.equal(await f.bucket.get(key), null);
    assert.equal((await f.read("mode=read-failure")).status, 200);
    assert.equal(f.requests(), 2);
    f.available(false);
    assert.equal((await f.read()).status, 200);
    assert.equal((await f.read("mode=uncached")).status, 503);
    assert.equal(f.requests(), 5);
  } finally {
    await f.mf.dispose();
  }
});

test("a disk without room still plays from the gateway and keeps no copy", async () => {
  const f = await fixture();
  try {
    for (const requests of [1, 2]) {
      assert.equal((await f.read("room=" + (bytes.length - 1))).status, 200);
      assert.equal(f.requests(), requests);
      assert.equal(await f.bucket.get(key), null);
    }
    assert.equal((await f.read("room=" + bytes.length)).status, 200);
    // A copy that is there is used, however full the disk is.
    assert.equal((await f.read("room=0")).status, 200);
    assert.equal(f.requests(), 3);
  } finally {
    await f.mf.dispose();
  }
});

test("concurrent cold misses wait on one gateway fetch and recover cleanly after failure", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = true;
  const f = await fixture({
    onOutbound: async () => {
      if (!hold) return;
      started.resolve();
      await release.promise;
    },
  });
  try {
    const first = f.read();
    await waitBounded(started.promise, first, "first cold fetch");
    const second = f.read();
    const third = f.read();
    await f.waiters(2);
    release.resolve();
    const results = await Promise.all([first, second, third]);
    assert.ok(results.every((r) => r.status === 200));
    assert.equal(f.requests(), 1);
    assert.equal((await f.bucket.list()).objects.length, 1);
    f.available(false);
    assert.equal((await f.read()).status, 200);
    assert.equal(f.requests(), 1);
    assert.deepEqual(
      new Uint8Array(await (await f.bucket.get(key))!.arrayBuffer()),
      bytes,
    );
    // A failed flight never poisons the next attempt once storage is back.
    hold = false;
    await f.bucket.delete(key);
    assert.equal((await f.read()).status, 503);
    f.available(true);
    assert.equal((await f.read()).status, 200);
    assert.ok(await f.bucket.get(key));
  } finally {
    release.resolve();
    await f.mf.dispose();
  }
});

test(
  "a viewer leaving does not cancel a shared download and a stalled slot expires on its own budget",
  { timeout: 30_000 },
  async () => {
    await (async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const f = await fixture({
        onOutbound: async () => {
          started.resolve();
          await release.promise;
        },
      });
      try {
        const abandoned = await withTimeout(f.read("abandon=1"), "abandoned start");
        assert.equal(abandoned.status, 202);
        await waitBounded(started.promise, new Promise(() => {}), "abandoned download start");
        const follower = f.read();
        await withTimeout(f.waiters(1), "abandoned follower joined");
        release.resolve();
        const response = await withTimeout(follower, "abandoned follower response");
        assert.equal(response.status, 200);
        assert.equal(f.requests(), 1);
        assert.ok(await withTimeout(f.bucket.get(key), "abandoned cached bytes"));
      } finally {
        release.resolve();
        await f.mf.dispose();
      }
    })();

    await (async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let hold = true;
      const f = await fixture({
        onOutbound: async () => {
          if (!hold) return;
          started.resolve();
          await release.promise;
        },
      });
      try {
        const stalled = f.read("budget=20000");
        await waitBounded(started.promise, stalled, "stalled download");
        const follower = f.read("budget=20000");
        await withTimeout(f.waiters(1), "stalled follower joined");
        // Trigger expiry deterministically after observing the follower, then let takeover finish.
        assert.equal(await withTimeout(f.expire(), "expire stalled download"), 1);
        assert.equal((await withTimeout(stalled, "stalled response")).status, 503);
        hold = false;
        release.resolve();
        assert.equal((await withTimeout(follower, "follower response")).status, 200);
        assert.ok(await withTimeout(f.bucket.get(key), "follower cached bytes"));
      } finally {
        hold = false;
        release.resolve();
        await f.mf.dispose();
      }
    })();

    await (async () => {
      const release = Promise.withResolvers<void>();
      const f = await fixture({
        onOutbound: async () => {
          await release.promise;
        },
      });
      try {
        const timedOut = f.read("budget=50");
        assert.equal((await withTimeout(timedOut, "wall-clock timeout response")).status, 503);
        assert.equal(await withTimeout(f.bucket.get(key), "timed-out cache check"), null);
      } finally {
        release.resolve();
        await f.mf.dispose();
      }
    })();
  },
);

test(
  "a failed or removed shared download answers all waiting viewers once and save runs outside download budget",
  { timeout: 30_000 },
  async () => {
    // 1. Outbound 503 and post-download 410 propagate to all waiters with one attempt each.
    await (async () => {
      let started = Promise.withResolvers<void>();
      let release = Promise.withResolvers<void>();
      let hold = true;
      const f = await fixture({
        onOutbound: async () => {
          if (!hold) return;
          started.resolve();
          await release.promise;
        },
      });
      try {
        f.available(false);
        const first = f.share("key=fail-once");
        await waitBounded(started.promise, first, "failed shared download");
        const second = f.share("key=fail-once");
        const third = f.share("key=fail-once");
        await withTimeout(f.waiters(2), "failed download waiters");
        release.resolve();
        const failed = await withTimeout(
          Promise.all([first, second, third]),
          "failed download responses",
        );
        assert.deepEqual(
          failed.map((r) => r.status),
          [503, 503, 503],
        );
        assert.equal(f.requests(), 1, "waiters must not retry after shared failure");

        // Next sequential attempt once upstream recovers succeeds cleanly.
        f.available(true);
        hold = false;
        assert.equal((await withTimeout(f.share("key=fail-once"), "recovery response")).status, 200);
        assert.equal(f.requests(), 2);

        // Post-download refusal (410) propagates to all waiters once.
        started = Promise.withResolvers<void>();
        release = Promise.withResolvers<void>();
        hold = true;
        const removed1 = f.share("key=removed-once&afterStatus=410");
        await waitBounded(started.promise, removed1, "removed shared download");
        const removed2 = f.share("key=removed-once&afterStatus=410");
        await withTimeout(f.waiters(1), "removed download waiter");
        release.resolve();
        const removed = await withTimeout(
          Promise.all([removed1, removed2]),
          "removed download responses",
        );
        assert.deepEqual(
          removed.map((r) => r.status),
          [410, 410],
        );
        assert.equal(f.requests(), 3, "removed download must answer waiters once");
      } finally {
        hold = false;
        release.resolve();
        await f.mf.dispose();
      }
    })();

    // 2. Saving to disk in `after` runs outside the download's own time limit.
    await (async () => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const f = await fixture({
        onOutbound: async () => {
          started.resolve();
          await release.promise;
        },
      });
      try {
        const leader = f.share("key=slow-save&budget=2500&afterDelay=2800");
        await waitBounded(started.promise, leader, "slow-save download");
        const follower = f.share("key=slow-save&budget=2500&afterDelay=2800");
        await withTimeout(f.waiters(1), "slow-save follower");
        release.resolve();
        const responses = await withTimeout(
          Promise.all([leader, follower]),
          "slow-save responses",
          8_000,
        );
        assert.deepEqual(
          responses.map((r) => r.status),
          [200, 200],
        );
        assert.equal(f.requests(), 1);
      } finally {
        release.resolve();
        await f.mf.dispose();
      }
    })();
  },
);

test("writing a fetched song to disk does not count into the 36 s download budget", async (t) => {
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realBounded = <T>(promise: Promise<T>, label: string, ms = 5_000) =>
    new Promise<T>((resolve, reject) => {
      const timer = realSetTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
      promise.then(
        (value) => { realClearTimeout(timer); resolve(value); },
        (error) => { realClearTimeout(timer); reject(error); },
      );
    });
  const sendRelease = Promise.withResolvers<void>();
  const writeRelease = Promise.withResolvers<void>();
  const hungWriteRelease = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    // 1. Download takes 35 s, disk write takes 5 s (40 s total > 36 s): both leader and follower succeed.
    const bucket = {} as R2Bucket;
    const sendStarted = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    let transportCalls = 0;
    let written: Uint8Array | undefined;
    const cache: PublicIpfsCache = {
      async read() { return undefined; },
      async write(_uri, _digest, data) {
        writeStarted.resolve();
        await writeRelease.promise;
        written = new Uint8Array(data);
      },
    };
    const transport = async () => {
      transportCalls++;
      sendStarted.resolve();
      await sendRelease.promise;
      return new Response(bytes);
    };
    const leader = fetchCachedPublicIpfs(intent.uri, intent.sha256, intent.byteLength, transport, cache, Infinity, bucket);
    await realBounded(sendStarted.promise, "song download start");
    const follower = fetchCachedPublicIpfs(intent.uri, intent.sha256, intent.byteLength, transport, cache, Infinity, bucket);
    await flush();
    assert.equal(sharedDownloadWaiters(bucket), 1);
    t.mock.timers.setTime(1_000_000 + DOWNLOAD_SHARE_BUDGET_MS - 1_000);
    sendRelease.resolve();
    await realBounded(writeStarted.promise, "song cache write start");
    // Crossing 36 s during cache.write must not time out the leader or the waiting viewer.
    t.mock.timers.setTime(1_000_000 + DOWNLOAD_SHARE_BUDGET_MS + 4_000);
    t.mock.timers.tick(25);
    await flush();
    writeRelease.resolve();
    await flush();
    t.mock.timers.tick(25);
    const [first, second] = await realBounded(Promise.all([leader, follower]), "song leader and follower");
    assert.deepEqual(first.bytes, bytes);
    assert.deepEqual(second.bytes, bytes);
    assert.deepEqual(written, bytes);
    assert.equal(transportCalls, 1);

    // 2. A write error in after still serves the verified bytes.
    const failingWriteCache: PublicIpfsCache = {
      async read() { return undefined; },
      async write() { throw new Error("disk full"); },
    };
    const verified = await realBounded(
      fetchCachedPublicIpfs(
        intent.uri, intent.sha256, intent.byteLength, async () => new Response(bytes), failingWriteCache, Infinity, {} as R2Bucket,
      ),
      "failing write response",
    );
    assert.deepEqual(verified.bytes, bytes);

    // 3. A download that itself exceeds 36 s still times out and writes nothing.
    const stalledStart = Promise.withResolvers<void>();
    let stalledWrote = false;
    const stalled = fetchCachedPublicIpfs(
      intent.uri, intent.sha256, intent.byteLength,
      async (request) => {
        stalledStart.resolve();
        await new Promise<void>((_, reject) =>
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }),
        );
        return new Response(bytes);
      },
      { async read() { return undefined; }, async write() { stalledWrote = true; } },
      Infinity,
      {} as R2Bucket,
    );
    await realBounded(stalledStart.promise, "stalled download start");
    t.mock.timers.setTime(1_000_000 + DOWNLOAD_SHARE_BUDGET_MS * 2 + 10_000);
    t.mock.timers.tick(25);
    await realBounded(
      assert.rejects(
        stalled,
        (error: unknown) => error instanceof CommunityError && error.code === "public_ipfs_unavailable" && error.status === 503,
      ),
      "stalled download rejection",
    );
    assert.equal(stalledWrote, false);

    // 4. A hanging disk write releases listeners when its time is over while keeping
    // the key taken so no second download or write starts until the write ends.
    const hungBucket = {} as R2Bucket;
    const hungWriteStarted = Promise.withResolvers<void>();
    let hungFetches = 0;
    let hungWrites = 0;
    const hungCache: PublicIpfsCache = {
      async read() { return undefined; },
      async write() {
        hungWrites++;
        hungWriteStarted.resolve();
        await hungWriteRelease.promise;
      },
    };
    const hungTransport = async () => {
      hungFetches++;
      return new Response(bytes);
    };
    const hungBase = 1_000_000 + DOWNLOAD_SHARE_BUDGET_MS * 3;
    t.mock.timers.setTime(hungBase);
    const hungLeader = fetchCachedPublicIpfs(intent.uri, intent.sha256, intent.byteLength, hungTransport, hungCache, Infinity, hungBucket);
    await realBounded(hungWriteStarted.promise, "hung write start");
    const hungFollower = fetchCachedPublicIpfs(intent.uri, intent.sha256, intent.byteLength, hungTransport, hungCache, Infinity, hungBucket);
    await flush();
    assert.equal(sharedDownloadWaiters(hungBucket), 1);
    t.mock.timers.setTime(hungBase + DOWNLOAD_SHARE_BUDGET_MS + 1_000);
    t.mock.timers.tick(25);
    const unavailable = (error: unknown) =>
      error instanceof CommunityError && error.code === "public_ipfs_unavailable" && error.status === 503;
    await realBounded(assert.rejects(hungLeader, unavailable), "hung leader release");
    await realBounded(assert.rejects(hungFollower, unavailable), "hung follower release");
    // Key stays taken while the write hangs: a new listener fails without starting another download or write.
    await realBounded(
      assert.rejects(
        fetchCachedPublicIpfs(intent.uri, intent.sha256, intent.byteLength, hungTransport, hungCache, Infinity, hungBucket),
        unavailable,
      ),
      "late arrival during hung write",
    );
    assert.equal(hungFetches, 1);
    assert.equal(hungWrites, 1);
    // Once the hanging write finishes, the key is free again.
    hungWriteRelease.resolve();
    await flush();
    const afterHung = await realBounded(
      fetchCachedPublicIpfs(intent.uri, intent.sha256, intent.byteLength, hungTransport, { async read() { return undefined; }, async write() {} }, Infinity, hungBucket),
      "download after hung write settled",
    );
    assert.deepEqual(afterHung.bytes, bytes);
    assert.equal(hungFetches, 2);
  } finally {
    sendRelease.resolve();
    writeRelease.resolve();
    hungWriteRelease.resolve();
    t.mock.timers.reset();
  }
});
