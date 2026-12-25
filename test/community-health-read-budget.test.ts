// Behavioral tests for /health readiness bounds, isolation, coalescing,
// expiration, failure backoff, stuck-refresh recovery, sync waitUntil failure,
// cold no-ctx honesty, and Web2 deployment profile parity.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { encodeFunctionData, keccak256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { communityRuntime } from "./community-runtime.ts";
import { releasePostsFixture } from "./fixtures/release-posts.ts";
import { firstSongFixture } from "../harness/karaoke-live.ts";
import { firstSong } from "../services/first-song-profile.ts";
import {
  communityFetch,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import {
  validateConfig,
  type CommunityConfig,
} from "../packages/community/config-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { canonical } from "../packages/community/common.ts";
import {
  publicIpfsCache,
  publicIpfsCacheKey,
} from "../services/public-ipfs-cache.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";

// Public local fixture key. Never fund or deploy it.
const publisher = privateKeyToAccount(`0x${"12".repeat(32)}`);

const readConfigFile = async (name: string) =>
  JSON.parse(
    await readFile(
      new URL(`../docs/deployments/${name}`, import.meta.url),
      "utf8",
    ),
  ).configuration;

const originalConfig = validateConfig({
  ...(await readConfigFile("first-song-managed-20261105.configuration.json")),
  publisher: publisher.address.toLowerCase(),
});

const config = validateConfig(
  {
    ...(await readConfigFile(
      "first-song-managed-20261105.curated-configuration.json",
    )),
    publisher: publisher.address.toLowerCase(),
  },
  [originalConfig],
);

const audioBytes = new Uint8Array(
  await readFile(new URL("../fixtures/original-tone.mp3", import.meta.url)),
);
const audioPin = await preparePin(audioBytes, "audio/mpeg");
const lyricsPin = await preparePin(
  new Uint8Array(firstSongFixture.lyricBytes),
  "application/json",
);
const fixturePost = {
  ...firstSongFixture.post,
  registration: {
    ...firstSongFixture.post.registration,
    contentSha256: audioPin.sha256,
  },
  media: firstSongFixture.post.media.map(
    (entry: { role: string; [key: string]: unknown }) =>
      entry.role === "audio"
        ? {
            ...entry,
            uri: audioPin.uri,
            sha256: audioPin.sha256,
            byteLength: audioBytes.byteLength,
          }
        : entry.role === "lyrics"
          ? {
              ...entry,
              uri: lyricsPin.uri,
              sha256: lyricsPin.sha256,
              byteLength: firstSongFixture.lyricBytes.byteLength,
            }
          : entry,
  ),
};
const postBytes = new TextEncoder().encode(canonical(fixturePost));
const postPin = await preparePin(postBytes, "application/json");
const postCid = postPin.uri.slice(7);
const lyricsCid = lyricsPin.uri.slice(7);
const audioCid = audioPin.uri.slice(7);

function withFailTimeout<T>(
  promise: Promise<T>,
  label: string,
  timeoutMs = 5_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${label} after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timer.unref();
    }),
  ]);
}

async function makeHealthFixture(options?: {
  publishSong?: boolean;
}) {
  const runtime = await communityRuntime();
  const posts = releasePostsFixture(publisher, config);
  if (options?.publishSong !== false) {
    const p = firstSongFixture.post;
    await posts.client.sendRawTransaction({
      serializedTransaction: await publisher.signTransaction({
        chainId: 6343,
        type: "legacy",
        nonce: 1,
        gas: 300000n,
        gasPrice: 1000000n,
        to: config.postsContract,
        data: encodeFunctionData({
          abi: postsAbi,
          functionName: "publishRevision",
          args: [
            p.communityId,
            p.postId,
            0n,
            BigInt(p.configurationRevision),
            p.authorId,
            0,
            postPin.sha256,
            postPin.uri,
          ],
        }),
      }),
    });
    posts.mine();
  }

  let nowMs = 1_700_000_000_000;
  let configCalls = 0;
  let rpcCalls = 0;
  let ipfsCalls = 0;
  let audioCalls = 0;
  let configError: Error | undefined;
  let failAudio = false;
  let holdConfig:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;

  const rawClient = posts.client;
  const wrappedClient = new Proxy(rawClient, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        rpcCalls++;
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });

  const transport = async (request: Request) => {
    ipfsCalls++;
    const cid = new URL(request.url).pathname.split("/").pop();
    if (cid === postCid) return new Response(postBytes);
    if (cid === lyricsCid) return new Response(firstSongFixture.lyricBytes);
    if (cid === audioCid) {
      audioCalls++;
      if (failAudio) return new Response("corrupted", { status: 200 });
      return new Response(audioBytes);
    }
    return new Response("not_found", { status: 404 });
  };

  const baseEnv = {
    DB: runtime.db,
    MEDIA: runtime.media,
    JOBS: { send: async () => {} },
    ASSETS: { fetch: async () => new Response("ok") },
    COMMUNITY_NAME: firstSong.name,
    PLAN_ID: firstSong.planId,
    APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
    OWNER_GRANT_JSON: "{}",
    COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
  } as unknown as CommunityEnv;

  const ports: CommunityDependencies = {
    configuration: async () => {
      configCalls++;
      const gate = holdConfig;
      holdConfig = undefined;
      if (gate) await gate.promise;
      if (configError) throw configError;
      return config;
    },
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => false,
    publicReads: {
      client: wrappedClient,
      profile: posts.profile,
      transport,
      contentCache: publicIpfsCache(runtime.media),
    },
    now: () => nowMs,
  };

  const pendingWaitUntil: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => {
    pendingWaitUntil.push(promise);
  };

  // Spread env per request to mirror services/linux-community.ts.
  const callHealth = async (
    withCtx = true,
    envOverrides?: Partial<CommunityEnv>,
    waitForSong = false,
  ) => {
    const requestEnv = {
      ...baseEnv,
      ...(withCtx ? { LIVE_WAIT_UNTIL: waitUntil } : {}),
      ...envOverrides,
    } as CommunityEnv;
    const response = await withFailTimeout(
      communityFetch(
        new Request(firstSong.origin + (waitForSong ? "/health?firstSong=wait" : "/health")),
        requestEnv,
        ports,
      ),
      "/health",
    );
    const body = (await response.json()) as Record<string, unknown>;
    return { status: response.status, body };
  };

  const drainWaitUntil = async () => {
    while (pendingWaitUntil.length > 0) {
      const batch = pendingWaitUntil.splice(0, pendingWaitUntil.length);
      await withFailTimeout(Promise.all(batch), "waitUntil drain");
    }
  };

  return {
    runtime,
    baseEnv,
    ports,
    callHealth,
    drainWaitUntil,
    pendingCount: () => pendingWaitUntil.length,
    counts: () => ({ configCalls, rpcCalls, ipfsCalls }),
    audioCalls: () => audioCalls,
    advanceMs: (delta: number) => {
      nowMs += delta;
    },
    setConfigError: (err?: Error) => {
      configError = err;
    },
    setFailAudio: (fail: boolean) => {
      failAudio = fail;
    },
    pauseConfig: () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      holdConfig = { promise, resolve };
      return () => {
        if (holdConfig?.resolve === resolve) holdConfig = undefined;
        resolve();
      };
    },
  };
}

test("/health never blocks inline on gated configuration or public-post reads and coalesces refresh across spread env", async () => {
  const f = await makeHealthFixture();
  try {
    const release = f.pauseConfig();
    try {
      // Must return BEFORE release() is called: proves zero inline wait on configuration/publicReads.
      const first = await f.callHealth(true);
      assert.equal(first.status, 200);
      assert.equal(first.body.schema, "pirate.community-application/1");
      assert.equal(first.body.infrastructure, "provisioned");
      assert.equal(first.body.firstSong, "not_ready");
      assert.equal(first.body.firstSongRefreshing, true);
      assert.equal(first.body.creatorConnection, "unavailable");
      assert.equal(
        f.pendingCount(),
        1,
        "cold /health with LIVE_WAIT_UNTIL schedules one background refresh",
      );

      // Second probe while first refresh is still gated: coalesced, no duplicate refresh, no cross-request await.
      const second = await f.callHealth(true);
      assert.equal(second.status, 200);
      assert.equal(second.body.firstSong, "not_ready");
      assert.equal(second.body.firstSongRefreshing, true);
      // Waiting on another request's workerd I/O is unsafe.
      const observer = await f.callHealth(true, undefined, true);
      assert.equal(observer.body.firstSongCheck, "checking");
      assert.equal(observer.body.firstSong, "not_ready");
      assert.equal(
        f.pendingCount(),
        1,
        "concurrent /health probes must coalesce to a single in-flight refresh",
      );
      // Let microtask start the gated refresh, verify only one configuration call started.
      await new Promise((r) => setImmediate(r));
      assert.equal(f.counts().configCalls, 1);
    } finally {
      release();
    }
    await f.drainWaitUntil();

    // Subsequent probe with a freshly spread env object sharing the same real DB sees warm readiness with zero new network calls.
    const beforeWarm = f.counts();
    const warm = await f.callHealth(true);
    assert.equal(warm.status, 200);
    assert.equal(warm.body.firstSong, "ready");
    assert.deepEqual(
      f.counts(),
      beforeWarm,
      "warm /health must make zero config/RPC/IPFS calls",
    );
    assert.equal(f.pendingCount(), 0);
  } finally {
    await f.runtime.dispose();
  }
});

test("/health without LIVE_WAIT_UNTIL or on sync waitUntil rejection returns honest not_ready with zero network I/O", async () => {
  const f = await makeHealthFixture();
  try {
    const noCtx = await f.callHealth(false);
    assert.equal(noCtx.status, 200);
    assert.equal(noCtx.body.firstSong, "not_ready");
    assert.equal(noCtx.body.firstSongRefreshing, false);
    assert.equal((await f.callHealth(false, undefined, true)).body.firstSongCheck, "unchecked");
    assert.deepEqual(
      f.counts(),
      { configCalls: 0, rpcCalls: 0, ipfsCalls: 0 },
      "cold /health without LIVE_WAIT_UNTIL must not start inline or detached network I/O",
    );

    // Sync rejection from LIVE_WAIT_UNTIL must not start refresh I/O before registration succeeds.
    const throwingWaitUntil = await f.callHealth(true, {
      LIVE_WAIT_UNTIL: () => {
        throw new Error("waitUntil_rejected");
      },
    });
    assert.equal(throwingWaitUntil.status, 200);
    assert.equal(throwingWaitUntil.body.firstSong, "not_ready");
    assert.equal(throwingWaitUntil.body.firstSongRefreshing, false);
    assert.equal(throwingWaitUntil.body.firstSongCheck, "unavailable");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      f.counts(),
      { configCalls: 0, rpcCalls: 0, ipfsCalls: 0 },
      "sync waitUntil failure must not start configuration or RPC I/O",
    );
  } finally {
    await f.runtime.dispose();
  }
});

test("/health expires stale readiness honestly, backs off after failures, and recovers from stuck refreshes", async () => {
  const f = await makeHealthFixture();
  try {
    // Warm up readiness.
    const cold = await f.callHealth(true);
    assert.equal(cold.body.firstSong, "not_ready");
    await f.drainWaitUntil();
    const warm = await f.callHealth(true);
    assert.equal(warm.body.firstSong, "ready");

    // Advance past refresh interval (30s) but within TTL (60s): still ready, triggers one background refresh.
    f.advanceMs(35_000);
    const beforeSwr = f.counts().configCalls;
    const swr = await f.callHealth(true);
    assert.equal(swr.body.firstSong, "ready");
    assert.equal(f.pendingCount(), 1);
    await f.drainWaitUntil();
    assert.equal(f.counts().configCalls, beforeSwr + 1);

    // Advance past TTL (60s) without refreshing: must report not_ready (no false positive).
    f.advanceMs(65_000);
    const releaseStuck = f.pauseConfig();
    try {
      const expired = await f.callHealth(true);
      assert.equal(
        expired.body.firstSong,
        "not_ready",
        "expired readiness must not report ready",
      );
      assert.equal(f.pendingCount(), 1);
      await new Promise((r) => setImmediate(r));
      const stuckConfigCalls = f.counts().configCalls;

      // Advance past stuck threshold (20s) while first refresh is still held; replacement fails cleanly.
      f.advanceMs(25_000);
      f.setConfigError(new Error("rpc outage"));
      const afterStuck = await f.callHealth(true);
      assert.equal(afterStuck.body.firstSong, "not_ready");
      await new Promise((r) => setImmediate(r));
      assert.equal(
        f.counts().configCalls,
        stuckConfigCalls + 1,
        "stuck refresh must be superseded after the stuck threshold",
      );
    } finally {
      // Clear error before releasing the superseded refresh so it resolves true if not ignored.
      f.setConfigError(undefined);
      releaseStuck();
    }
    await f.drainWaitUntil();

    // Superseded refresh must not overwrite failed state, and failure backoff must hold for 10s.
    const failedCounts = f.counts().configCalls;
    const duringBackoff = await f.callHealth(true);
    assert.equal(duringBackoff.body.firstSong, "not_ready");
    assert.equal(duringBackoff.body.firstSongRefreshing, false);
    assert.equal(
      f.counts().configCalls,
      failedCounts,
      "failed check must back off before retrying",
    );
    assert.equal(f.pendingCount(), 0);

    // After backoff elapses (10s), refresh runs again and recovers to ready.
    f.advanceMs(11_000);
    const retry = await f.callHealth(true);
    assert.equal(retry.body.firstSong, "not_ready");
    assert.equal(f.pendingCount(), 1);
    await f.drainWaitUntil();
    const recovered = await f.callHealth(true);
    assert.equal(recovered.body.firstSong, "ready");
  } finally {
    await f.runtime.dispose();
  }
});

test("an on-demand health check after idle verifies once and distinguishes empty from unavailable", async () => {
  const f = await makeHealthFixture();
  const empty = await makeHealthFixture({ publishSong: false });
  try {
    const wait = () => f.callHealth(true, undefined, true);
    const cold = await wait();
    assert.equal(cold.body.firstSong, "ready");
    assert.equal(cold.body.firstSongCheck, "ready");
    await f.drainWaitUntil();
    const before = f.counts();
    f.advanceMs(60_000);
    const fresh = await wait();
    assert.equal(fresh.body.firstSong, "ready");
    assert.equal(fresh.body.firstSongRefreshing, false);
    assert.equal(f.counts().configCalls, before.configCalls + 1);
    assert(f.counts().rpcCalls > before.rpcCalls);
    const warm = f.counts();
    assert.equal((await wait()).body.firstSong, "ready");
    assert.deepEqual(f.counts(), warm);

    f.advanceMs(60_000);
    f.setConfigError(new Error("offline"));
    const failed = await wait();
    assert.equal(failed.body.firstSong, "not_ready");
    assert.equal(failed.body.firstSongCheck, "unavailable");
    const backedOff = f.counts();
    assert.equal((await wait()).body.firstSongCheck, "unavailable");
    assert.deepEqual(f.counts(), backedOff);
    const none = await empty.callHealth(true, undefined, true);
    assert.equal(none.body.firstSong, "not_ready");
    assert.equal(none.body.firstSongCheck, "empty");
  } finally {
    await Promise.all([f.drainWaitUntil(), empty.drainWaitUntil()]);
    await Promise.all([f.runtime.dispose(), empty.runtime.dispose()]);
  }
});

test("/health never promotes a successful read that outlived its refresh budget", async () => {
  const f = await makeHealthFixture();
  try {
    const release = f.pauseConfig();
    try {
      assert.equal((await f.callHealth()).body.firstSongRefreshing, true);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(f.counts().configCalls, 1);
      // Simulate a suspended worker whose timeout callback has not run yet.
      f.advanceMs(16_000);
    } finally {
      release();
    }
    await f.drainWaitUntil();
    const late = await f.callHealth();
    assert.equal(late.body.firstSong, "not_ready");
    assert.equal(late.body.firstSongRefreshing, false);
    f.advanceMs(11_000);
    assert.equal((await f.callHealth()).body.firstSongRefreshing, true);
    await f.drainWaitUntil();
    const current = await f.callHealth();
    assert.equal(current.body.firstSong, "ready");
    assert.equal(current.body.firstSongRefreshing, false);
    // A clock rollback must not extend the lifetime of the proof.
    f.advanceMs(-1_000);
    assert.equal((await f.callHealth(false)).body.firstSong, "not_ready");
  } finally {
    await f.runtime.dispose();
  }
});

test("/health isolates readiness across distinct DB bindings and changed profile scopes, and preserves DB schema check", async () => {
  const a = await makeHealthFixture({ publishSong: true });
  const b = await makeHealthFixture({ publishSong: false });
  try {
    // Warm A to ready.
    await a.callHealth(true);
    await a.drainWaitUntil();
    assert.equal((await a.callHealth(true)).body.firstSong, "ready");

    // Distinct DB binding B must not inherit A's readiness.
    const bCold = await b.callHealth(false);
    assert.equal(bCold.body.firstSong, "not_ready");

    // Changed APPLICATION_PROFILE_HASH on A's DB must not reuse prior scope's readiness.
    const changedProfile = await a.callHealth(false, {
      APPLICATION_PROFILE_HASH: `0x${"c".repeat(64)}`,
    });
    assert.equal(changedProfile.status, 200);
    assert.equal(changedProfile.body.firstSong, "not_ready");

    // Preserved schema/profileHash DB failure still returns 503.
    const invalidHash = await a.callHealth(false, {
      APPLICATION_PROFILE_HASH: "not-a-hash",
    });
    assert.equal(invalidHash.status, 503);
    assert.equal(invalidHash.body.error, "application_schema_unavailable");

    await b.runtime.db.prepare("DELETE FROM setup_schema").run();
    const missingSchema = await b.callHealth(false);
    assert.equal(missingSchema.status, 503);
    assert.equal(missingSchema.body.error, "application_schema_unavailable");
  } finally {
    await a.runtime.dispose();
    await b.runtime.dispose();
  }
});

test("Web2 /health returns immediately without inline config/RPC waits, coalesces across spread env, and preserves Web2 fields", async () => {
  const runtime = await communityRuntime();
  try {
    const origin = "https://web2-health.example";
    const communityKey = `0x${"d".repeat(64)}` as Hex;
    const communityId = directoryInstanceId(6343, communityKey);
    const installationId = `0x${"e".repeat(64)}` as Hex;
    const directoryAddress = `0x${"1".repeat(40)}` as Hex;
    const postsAddress = config.postsContract;
    const web2Deployment = {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Web2 Health Community",
      planId: "a".repeat(64),
      postingPeriod: "2026-12",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://managed.example",
      directoryProfile: web2ProfileDocument({
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        communityKey,
        installationId,
        communityId,
        directory: directoryAddress,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "0".repeat(40),
        deploymentBlock: 1n,
      }),
      posts: {
        address: postsAddress,
        runtimeCodeHash: keccak256("0x6000"),
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "300" },
    };

    const web2Config = {
      ...config,
      schema: "pirate.community-config/4",
      chainId: 6343,
      communityId,
      communityKey,
      installationId,
      directory: directoryAddress,
      postsContract: postsAddress,
      app: { ...config.app, origin },
    } as unknown as CommunityConfig;

    const web2Lyrics = {
      ...firstSongFixture.lyrics,
      communityId,
      postsContract: postsAddress,
    };
    const web2LyricsBytes = new TextEncoder().encode(canonical(web2Lyrics));
    const web2LyricsPin = await preparePin(web2LyricsBytes, "application/json");
    const web2Post = {
      ...fixturePost,
      communityId,
      postsContract: postsAddress,
      media: fixturePost.media.map(
        (entry: { role: string; [key: string]: unknown }) =>
          entry.role === "lyrics"
            ? {
                ...entry,
                uri: web2LyricsPin.uri,
                sha256: web2LyricsPin.sha256,
                byteLength: web2LyricsBytes.byteLength,
              }
            : entry,
      ),
    };
    const web2PostBytes = new TextEncoder().encode(canonical(web2Post));
    const web2PostPin = await preparePin(web2PostBytes, "application/json");

    const posts = releasePostsFixture(publisher, web2Config);
    await posts.client.sendRawTransaction({
      serializedTransaction: await publisher.signTransaction({
        chainId: 6343,
        type: "legacy",
        nonce: 1,
        gas: 300000n,
        gasPrice: 1000000n,
        to: postsAddress,
        data: encodeFunctionData({
          abi: postsAbi,
          functionName: "publishRevision",
          args: [
            communityId,
            web2Post.postId as Hex,
            0n,
            BigInt(web2Post.configurationRevision),
            web2Post.authorId as Hex,
            0,
            web2PostPin.sha256,
            web2PostPin.uri,
          ],
        }),
      }),
    });
    posts.mine();

    let nowMs = 1_700_000_000_000;
    let configCalls = 0;
    let freshConfigCalls = 0;
    let rpcCalls = 0;
    let releaseConfig!: () => void;
    const configGate = new Promise<void>((r) => {
      releaseConfig = r;
    });

    const wrappedClient = new Proxy(posts.client, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          rpcCalls++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

    const web2PostCid = web2PostPin.uri.slice(7);
    const web2LyricsCid = web2LyricsPin.uri.slice(7);
    const transport = async (request: Request) => {
      const cid = new URL(request.url).pathname.split("/").pop();
      if (cid === web2PostCid) return new Response(web2PostBytes);
      if (cid === web2LyricsCid) return new Response(web2LyricsBytes);
      if (cid === audioCid) return new Response(audioBytes);
      return new Response("not_found", { status: 404 });
    };

    const pending: Promise<unknown>[] = [];
    const baseEnv = {
      DB: runtime.db,
      MEDIA: runtime.media,
      JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("ok") },
      COMMUNITY_NAME: web2Deployment.name,
      PLAN_ID: web2Deployment.planId,
      APPLICATION_PROFILE_HASH: `0x${"a".repeat(64)}`,
      COMMUNITY_PUBLISHER_PRIVATE_KEY: `0x${"12".repeat(32)}`,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(web2Deployment),
      WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT: "1999999999",
    } as unknown as CommunityEnv;

    const ports: CommunityDependencies = {
      configuration: async () => {
        configCalls++;
        await configGate;
        return web2Config;
      },
      freshConfiguration: async () => {
        freshConfigCalls++;
        return web2Config;
      },
      verifyLogin: verifyLoginOffline,
      creatorHealth: async () => {
        throw new Error("web2 must never call creatorHealth");
      },
      publicReads: {
        client: wrappedClient,
        profile: posts.profile,
        transport,
        contentCache: publicIpfsCache(runtime.media),
      },
      now: () => nowMs,
    };

    const callWeb2Health = async (wait = false) => {
      const res = await withFailTimeout(
        communityFetch(
          new Request(`${origin}/health${wait ? "?firstSong=wait" : ""}`),
          {
            ...baseEnv,
            LIVE_WAIT_UNTIL: (promise: Promise<unknown>) => {
              pending.push(promise);
            },
          } as CommunityEnv,
          ports,
        ),
        "web2 /health",
      );
      return {
        status: res.status,
        body: (await res.json()) as Record<string, unknown>,
      };
    };

    try {
      const cold1 = await callWeb2Health();
      assert.equal(cold1.status, 200);
      assert.equal(cold1.body.schema, "pirate.community-application/1");
      assert.equal(cold1.body.firstSong, "not_ready");
      assert.equal(cold1.body.firstSongRefreshing, true);
      assert.equal(cold1.body.creatorConnection, "unavailable");
      assert.equal(cold1.body.danceOwnerContextExpiresAt, 1999999999);
      assert.equal(pending.length, 1);

      const cold2 = await callWeb2Health();
      assert.equal(cold2.status, 200);
      assert.equal(cold2.body.firstSong, "not_ready");
      assert.equal(cold2.body.firstSongRefreshing, true);
      assert.equal(pending.length, 1);
      assert.equal(freshConfigCalls, 0);
    } finally {
      releaseConfig();
    }

    await withFailTimeout(Promise.all(pending.splice(0)), "web2 waitUntil");
    const callsAfterWarmup = { configCalls, freshConfigCalls, rpcCalls };
    const warm = await callWeb2Health();
    assert.equal(warm.status, 200);
    assert.equal(warm.body.firstSong, "ready");
    assert.equal(warm.body.danceOwnerContextExpiresAt, 1999999999);
    assert.deepEqual(
      { configCalls, freshConfigCalls, rpcCalls },
      callsAfterWarmup,
      "warm Web2 /health must make zero config/RPC calls",
    );
    nowMs += 61_000;
    const afterIdle = await callWeb2Health(true);
    assert.equal(afterIdle.body.firstSong, "ready");
    assert.equal(afterIdle.body.firstSongCheck, "ready");
    assert.equal(configCalls, callsAfterWarmup.configCalls + 1);
    assert(rpcCalls > callsAfterWarmup.rpcCalls);
    await withFailTimeout(Promise.all(pending.splice(0)), "web2 waitUntil");
  } finally {
    await runtime.dispose();
  }
});

test("/health never writes files back to R2 and never downloads song audio", async () => {
  const f = await makeHealthFixture();
  try {
    const postKey = publicIpfsCacheKey(postPin.uri, postPin.sha256);
    const lyricsKey = publicIpfsCacheKey(lyricsPin.uri, lyricsPin.sha256);
    const audioKey = publicIpfsCacheKey(audioPin.uri, audioPin.sha256);
    f.setFailAudio(true);

    const check = await f.callHealth(true, undefined, true);
    assert.equal(check.status, 200);
    assert.equal(check.body.firstSong, "ready");
    assert.equal(check.body.firstSongCheck, "ready");
    assert.equal(f.audioCalls(), 0, "/health must never download song audio");
    assert.equal(await f.runtime.media.head(audioKey), null, "/health must never write song audio back");
    assert.equal(await f.runtime.media.head(postKey), null, "/health must never write post manifest back");
    assert.equal(await f.runtime.media.head(lyricsKey), null, "/health must never write lyrics back");

    // Repeated refresh after TTL expires still downloads zero audio and writes nothing.
    f.advanceMs(65_000);
    const second = await f.callHealth(true, undefined, true);
    assert.equal(second.body.firstSong, "ready");
    assert.equal(f.audioCalls(), 0);
    assert.equal(await f.runtime.media.head(audioKey), null);
  } finally {
    await f.drainWaitUntil();
    await f.runtime.dispose();
  }
});
