// A host broadcasting through the .eth page keeps a running paid Live going
// while the chain is silent, using the same runningLiveConfiguration and 75 min
// bound as the community's own address.
//
// Ways this can fail:
// - settledMember / namedAction asks the chain afresh on every .eth Live
//   request and returns 503 during silence, losing the Live after ~40 s;
// - requests past the 75-minute bound are still accepted;
// - another member, another/ended Live, or a new Live by the same host is
//   accepted during silence instead of refused as today;
// - a blocked host, wrong token, wrong origin, or an explicit chain refusal
//   (or moved .eth name) is not refused immediately, including after silence resumes;
// - the community's own address changes its answers.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { Agent, createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { phoneActions } from "../deploy/linux/phone-actions.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { actionPrefix, partHeader } from "../packages/community/member-actions.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { paidWriterRecord } from "../services/community-live-writer.ts";
import { RUNNING_LIVE_MAX_MS } from "../services/member-reading.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { communityRuntime } from "./community-runtime.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const NODE = "https://writer.example.invalid";
const PAGE = "https://site.eth.limo";
const JSON_HEADERS = { "content-type": "application/json" };

const slot = (n: number) => n.toString(16).padStart(16, "0");
const playlist = (pieces: number, end = false) =>
  '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-MAP:URI="init.m4s"\n' +
  Array.from({ length: pieces }, (_, i) => `#EXTINF:1,\nsegment-${i + 1}.m4s\n`).join("") +
  (end ? "#EXT-X-ENDLIST\n" : "");

function storageNode() {
  const files = new Map<string, Buffer>(), chunks = new Map<string, Buffer>(),
    binary = { "content-type": "application/octet-stream" },
    missing = () => Response.json({ message: "not found", code: 404 }, { status: 404 });
  return async (request: Request) => {
    const url = new URL(request.url), [, kind, id = "", name = ""] = url.pathname.split("/");
    if (request.method === "POST") {
      const body = Buffer.from(await request.arrayBuffer()),
        reference = createHash("sha256").update(body).digest("hex");
      if (kind === "bzz") files.set(reference, body);
      else chunks.set(keccak256(`0x${name}${id}`).slice(2), Buffer.concat([Buffer.from(name, "hex"),
        Buffer.from((url.searchParams.get("sig") ?? "").replace(/^0x/, ""), "hex"), body]));
      return Response.json({ reference }, { status: 201 });
    }
    if (kind === "feeds") {
      let next = 0, latest: Buffer | undefined;
      for (;; next++) {
        const at = keccak256(`0x${name}${slot(next)}` as Hex).slice(2),
          chunk = chunks.get(keccak256(`0x${at}${id}`).slice(2));
        if (!chunk) break;
        latest = chunk;
      }
      return latest ? new Response(new Uint8Array(latest.subarray(105)), { headers: { ...binary,
        "swarm-feed-index": slot(next - 1), "swarm-feed-index-next": slot(next) } }) : missing();
    }
    const found = (kind === "bzz" ? files : chunks).get(id);
    return found ? new Response(new Uint8Array(found), { headers: binary }) : missing();
  };
}

async function setupFixture(t: TestContext) {
  const { db, media, dispose } = await communityRuntime({ installed: true });
  const background = new Set<Promise<unknown>>();
  const originalFetch = globalThis.fetch;
  const node = storageNode();
  t.after(async () => {
    await Promise.allSettled([...background]);
    globalThis.fetch = originalFetch;
    await dispose();
  });
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(NODE)) return node(new Request(input, init));
    return originalFetch(input, init);
  };
  t.mock.method(console, "warn", () => {});

  const { config, profile } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const origin = config.app.origin;
  const deployment = {
    schema: "pirate.community-deployment/2", name: config.app.label, origin,
    planId: "a".repeat(64), postingPeriod: "2026-12", rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"], managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument(profile),
    posts: { address: config.postsContract, runtimeCodeHash: h("b"), deploymentBlock: "1" },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const hostAccount = privateKeyToAccount(generatePrivateKey());
  const otherAccount = privateKeyToAccount(generatePrivateKey());
  const hostWallet = hostAccount.address.toLowerCase();
  const paidOwner = a("2");

  const state = {
    later: 0,
    config: {
      ...config, configurationRevision: 2,
      app: { ...config.app, memberOrigins: [PAGE] },
    },
    chainMode: "ok" as "ok" | "silent" | "refuse",
  };
  const readConfig = async () => {
    if (state.chainMode === "silent") throw new CommunityError("community_authority_unavailable", 503);
    if (state.chainMode === "refuse") throw new CommunityError("community_configuration_changed", 503);
    return state.config;
  };

  const publicResults = createPublicResults(() => Date.now() + state.later);
  let runningLiveWrites = 0;
  const origPut = publicResults.put.bind(publicResults);
  const origRead = publicResults.read.bind(publicResults);
  const origRefresh = publicResults.refresh.bind(publicResults);
  publicResults.put = (key, value, verifiedAt) => {
    if (key.startsWith("runninglive:")) runningLiveWrites++;
    return origPut(key, value, verifiedAt);
  };
  publicResults.read = (key, verify, bg) => {
    if (key.startsWith("runninglive:")) runningLiveWrites++;
    return origRead(key, verify, bg);
  };
  publicResults.refresh = (key, verify) => {
    if (key.startsWith("runninglive:")) runningLiveWrites++;
    return origRefresh(key, verify);
  };
  let queryHook: ((sql: string) => void) | undefined;
  const wrappedDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => {
          queryHook?.(sql);
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const env = {
    DB: wrappedDb,
    MEDIA: media,
    COMMUNITY_NAME: config.app.label,
    APPLICATION_PROFILE_HASH: h("a"),
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    PUBLIC_RESULTS: publicResults,
    LIVE_WAIT_UNTIL: (work: Promise<unknown>) => {
      background.add(work);
      void work.catch(() => {}).finally(() => background.delete(work));
    },
    LIVE_HOST_WALLET: hostWallet,
    LIVE_PAID_OWNER: paidOwner,
    LIVE_SWARM_NODE_URL: NODE,
    LIVE_SWARM_GATEWAY_URL: "https://gateway.example.invalid",
    LIVE_SWARM_FEED_PRIVATE_KEY: "56".repeat(32),
    COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
  } as unknown as CommunityEnv;

  const writer = createSwarmLiveTransport(wrappedDb, media, publicationConfiguration(env)!, { recoverOnStart: false });
  const ports: CommunityDependencies = {
    now: Date.now,
    configuration: readConfig,
    freshConfiguration: readConfig,
    settledConfiguration: readConfig,
    onlySlow: () => false,
    releaseRuntime: () => ({ liveTransport: writer }) as ReturnType<NonNullable<CommunityDependencies["releaseRuntime"]>>,
    liveWriter: () => writer,
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => assert.fail("no creator service expected"),
  };

  const send = (path: string, init?: RequestInit) =>
    communityFetch(new Request(origin + path, init), env, ports);

  const settled = async () => {
    while (background.size) await Promise.allSettled([...background]);
  };

  const namedLogin = async (acct: typeof hostAccount) => {
    const challengeRes = await send("/api/named/challenge", {
      method: "POST",
      headers: { origin: PAGE, ...JSON_HEADERS },
      body: JSON.stringify({
        generation: state.config.configurationRevision,
        communityId: state.config.communityId,
        address: acct.address,
      }),
    });
    assert.equal(challengeRes.status, 200, await challengeRes.clone().text());
    const { id, message } = await challengeRes.json() as { id: string; message: string };
    const signature = await acct.signMessage({ message });
    const verifyRes = await send("/api/named/verify", {
      method: "POST",
      headers: { origin: PAGE, ...JSON_HEADERS },
      body: JSON.stringify({
        generation: state.config.configurationRevision,
        communityId: state.config.communityId,
        id,
        signature,
      }),
    });
    assert.equal(verifyRes.status, 200, await verifyRes.clone().text());
    const { token } = await verifyRes.json() as { token: string };
    return token;
  };

  const ownLogin = async (acct: typeof hostAccount) => {
    const challengeRes = await send("/api/auth/challenge", {
      method: "POST",
      headers: { origin, ...JSON_HEADERS },
      body: JSON.stringify({ address: acct.address }),
    });
    assert.equal(challengeRes.status, 200, await challengeRes.clone().text());
    const { id, message } = await challengeRes.json() as { id: string; message: string };
    const signature = await acct.signMessage({ message });
    const verifyRes = await send("/api/auth/verify", {
      method: "POST",
      headers: { origin, ...JSON_HEADERS },
      body: JSON.stringify({ id, signature }),
    });
    assert.equal(verifyRes.status, 200, await verifyRes.clone().text());
    const setCookie = verifyRes.headers.get("set-cookie") ?? "";
    const cookie = setCookie.split(";")[0]!;
    const { csrf } = await verifyRes.json() as { csrf: string };
    return { cookie, csrf };
  };

  const hostToken = await namedLogin(hostAccount);
  const otherToken = await namedLogin(otherAccount);
  const ownHost = await ownLogin(hostAccount);

  const hostAccountRow = await db.prepare("SELECT account_id FROM credential_bindings WHERE lower(subject)=?")
    .bind(hostWallet).first<{ account_id: string }>();
  assert.ok(hostAccountRow);
  const hostAccountId = hostAccountRow.account_id;

  const insertBroadcast = async (opts: { state: "preparing" | "live" | "ended"; slug: string; lastAtMs?: number }) => {
    const id = crypto.randomUUID(), setupId = crypto.randomUUID(), capture = crypto.randomUUID();
    const postId = "0x" + createHash("sha256").update(id).digest("hex");
    const batch = "0x" + createHash("sha256").update("batch:" + id).digest("hex");
    const at = Date.now();
    const claim = {
      order: hashJson("order:" + id),
      tx: hashJson("tx:" + id),
      batch: hashJson(batch),
      binding: hashJson("binding:" + id),
    };
    const broadcast = {
      schema: "pirate.community-live-broadcast/1", id, setupId,
      communityId: state.config.communityId, accountId: hostAccountId, postId,
      slug: opts.slug, postPath: `/posts/${opts.slug}/`, title: opts.slug,
      state: opts.state === "ended" ? "ended" : "live", startedAtMs: at,
      ...(opts.state === "ended" ? { endedAtMs: at } : {}),
      replayUntilMs: at + 72 * 3_600_000, playlistPath: "live.m3u8", mediaTransport: "swarm",
      createdAtMs: at, updatedAtMs: at, hostCapture: { id: capture, lastAtMs: opts.lastAtMs ?? at },
      paidAdmission: {
        ...claim,
        writer: paidWriterRecord(
          { communityId: state.config.communityId, setupId, accountId: hostAccountId, hostWallet },
          paidOwner, batch, claim,
        ),
      },
    };
    await db.prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).bind(
      state.config.communityId, id, setupId, hostAccountId, postId, opts.slug,
      opts.state, JSON.stringify(broadcast), at, at,
    ).run();
    return { id, setupId, capture, postId };
  };

  const ethPut = (broadcastId: string, capture: string, name: string, body: string, token = hostToken, from = PAGE) =>
    send(`${actionPrefix}live/broadcast/${broadcastId}/file/${name}`, {
      method: "PUT",
      headers: {
        origin: from,
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
        "x-live-capture": capture,
        "x-live-upload-order": "contiguous",
        "x-live-capture-completed-at-ms": String(Date.now()),
        ...(name.startsWith("segment-") ? { "x-live-segment-timing": `1,${new Date().toISOString()}` } : {}),
      },
      body,
    });

  const ethPost = (subpath: string, capture: string | null, body: unknown, token = hostToken, from = PAGE) =>
    send(`${actionPrefix}${subpath}`, {
      method: "POST",
      headers: {
        origin: from,
        authorization: `Bearer ${token}`,
        ...JSON_HEADERS,
        ...(capture ? { "x-live-capture": capture } : {}),
      },
      body: JSON.stringify(body),
    });

  const ethGet = (subpath: string, token = hostToken, from = PAGE) =>
    send(`${actionPrefix}${subpath}`, {
      method: "GET",
      headers: { origin: from, authorization: `Bearer ${token}` },
    });

  const ownPost = (path: string, capture: string, body: unknown) =>
    send(path, {
      method: "POST",
      headers: {
        origin,
        cookie: ownHost.cookie,
        "x-csrf-token": ownHost.csrf,
        ...JSON_HEADERS,
        "x-live-capture": capture,
      },
      body: JSON.stringify(body),
    });

  const ownPut = (broadcastId: string, capture: string, name: string, body: string) =>
    send(`/api/live/broadcast/${broadcastId}/file/${name}`, {
      method: "PUT",
      headers: {
        origin,
        cookie: ownHost.cookie,
        "x-csrf-token": ownHost.csrf,
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
        "x-live-capture": capture,
        "x-live-upload-order": "contiguous",
        "x-live-capture-completed-at-ms": String(Date.now()),
      },
      body,
    });

  return {
    db, state, origin, hostToken, otherToken, hostAccountId,
    runningLiveWrites: () => runningLiveWrites,
    setQueryHook: (hook: ((sql: string) => void) | undefined) => { queryHook = hook; },
    send, settled, insertBroadcast, ethPut, ethPost, ethGet, ownPost, ownPut,
  };
}

test("1. Live on air through .eth survives silence past 40s up to 75 min bound, then refuses past bound", async (t) => {
  const f = await setupFixture(t);
  const live = await f.insertBroadcast({ state: "live", slug: "eth-bound" });

  // Seed the kept configuration while the chain answers.
  assert.equal((await f.ethPut(live.id, live.capture, "init.m4s", "init")).status, 201);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
  await f.settled();

  // Chain goes silent for longer than 40 seconds and up to the 75-minute bound.
  f.state.chainMode = "silent";
  f.state.later += 50_000;

  // Preflight for a new segment succeeds during silence for the running Live.
  const preflight = await f.send(`${actionPrefix}live/broadcast/${live.id}/file/segment-1.m4s`, {
    method: "OPTIONS",
    headers: {
      origin: PAGE,
      "access-control-request-method": "PUT",
      "access-control-request-headers":
        "authorization, content-type, x-live-capture, x-live-capture-completed-at-ms, x-live-segment-timing, x-live-upload-order",
    },
  });
  assert.equal(preflight.status, 204);

  assert.equal((await f.ethPut(live.id, live.capture, "segment-1.m4s", "piece-1")).status, 201);
  assert.equal((await f.ethPut(live.id, live.capture, "live.m3u8", playlist(1))).status, 201);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
  assert.equal((await f.ethGet(`live/broadcast/${live.id}`)).status, 200);
  const activeRes = await f.ethGet("live/active");
  assert.equal(activeRes.status, 200);
  assert.equal(((await activeRes.json()) as { active: { id: string } | null }).active?.id, live.id);
  await f.settled();

  // Still inside the 75-minute bound (at 74 minutes).
  f.state.later += 73 * 60_000;
  assert.equal((await f.ethPut(live.id, live.capture, "segment-2.m4s", "piece-2")).status, 201);
  assert.equal((await f.ethPut(live.id, live.capture, "live.m3u8", playlist(2, true))).status, 201);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
  await f.settled();

  // Past the 75-minute bound: pieces, heartbeat and End are all refused.
  f.state.later += RUNNING_LIVE_MAX_MS - 73 * 60_000 + 2_000;
  assert.equal((await f.ethPut(live.id, live.capture, "segment-3.m4s", "piece-3")).status, 503);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 503);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/end`, live.capture, {})).status, 503);

  // Chain recovers once, then goes silent again: End within the bound is accepted.
  f.state.chainMode = "ok";
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
  await f.settled();
  f.state.chainMode = "silent";
  f.state.later += 50_000;
  const endRes = await f.ethPost(`live/broadcast/${live.id}/end`, live.capture, {});
  assert.equal(endRes.status, 200, await endRes.clone().text());
  assert.equal(((await endRes.json()) as { broadcast: { state: string } }).broadcast.state, "ended");

  await t.test("resume through .eth succeeds during silence", async (st) => {
    const rf = await setupFixture(st);
    const rLive = await rf.insertBroadcast({ state: "live", slug: "eth-resume" });
    assert.equal((await rf.ethPut(rLive.id, rLive.capture, "init.m4s", "init")).status, 201);
    assert.equal((await rf.ethPut(rLive.id, rLive.capture, "segment-1.m4s", "piece-1")).status, 201);
    assert.equal((await rf.ethPut(rLive.id, rLive.capture, "live.m3u8", playlist(1))).status, 201);
    await rf.settled();

    rf.state.chainMode = "silent";
    rf.state.later += 50_000;
    assert.equal((await rf.ethPost(`live/broadcast/${rLive.id}/heartbeat`, rLive.capture, { failed: true })).status, 200);
    const activeAfterFail = await rf.ethGet("live/active");
    assert.equal(activeAfterFail.status, 200);
    const { active } = await activeAfterFail.json() as { active: { id: string; revision: number; interrupted: boolean } | null };
    assert.ok(active && active.id === rLive.id && active.interrupted);
    const resumedCapture = crypto.randomUUID();
    const resumeRes = await rf.ethPost(`live/broadcast/${rLive.id}/resume`, resumedCapture, { revision: active.revision });
    assert.equal(resumeRes.status, 200, await resumeRes.clone().text());
  });
});

test("2. During silence another member, another Live, a new Live, wrong auth or blocked host are refused", async (t) => {
  const f = await setupFixture(t);
  const live = await f.insertBroadcast({ state: "live", slug: "eth-running" });
  const ended = await f.insertBroadcast({ state: "ended", slug: "eth-ended" });
  const unknownId = crypto.randomUUID();

  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
  await f.settled();

  f.state.chainMode = "silent";
  f.state.later += 50_000;

  // Another member cannot use the kept reading on the running Live.
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false }, f.otherToken)).status, 503);
  assert.equal((await f.ethPut(live.id, live.capture, "segment-1.m4s", "x", f.otherToken)).status, 503);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/end`, live.capture, {}, f.otherToken)).status, 503);
  assert.equal((await f.ethGet(`live/broadcast/${live.id}`, f.otherToken)).status, 503);
  assert.equal((await f.ethGet("live/active", f.otherToken)).status, 503);

  // Same host targeting another (ended or unknown) Live is refused as today.
  assert.equal((await f.ethPost(`live/broadcast/${ended.id}/end`, ended.capture, {})).status, 503);
  assert.equal((await f.ethGet(`live/broadcast/${ended.id}`)).status, 503);
  assert.equal((await f.ethPost(`live/broadcast/${unknownId}/heartbeat`, live.capture, { failed: false })).status, 503);
  assert.equal((await f.ethPut(unknownId, live.capture, "segment-1.m4s", "x")).status, 503);

  // Same host starting a new Live or calling another named action is refused as today.
  assert.equal((await f.ethPost("live/setup", null, { requestId: "eth-new-live-1234", title: "New" })).status, 503);
  assert.equal((await f.ethGet("uploads")).status, 503);

  // Wrong token and wrong origin are refused at once.
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false }, "0".repeat(64))).status, 401);
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false }, f.hostToken, "https://other.eth.limo")).status, 403);

  // Blocked host is refused at once even during silence.
  await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(blockKey(f.hostAccountId), "{}").run();
  const blockedRes = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
  assert.equal(blockedRes.status, 403);
  assert.equal(((await blockedRes.json()) as { error?: string }).error, "account_blocked");
});

test("3. Chain refusal or moved .eth name in the middle of silence refuses at once and outlasts next silence", async (t) => {
  await t.test("explicit chain refusal", async (st) => {
    const f = await setupFixture(st);
    const live = await f.insertBroadcast({ state: "live", slug: "eth-refuse" });
    assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
    await f.settled();

    f.state.chainMode = "silent";
    f.state.later += 30 * 60_000;
    assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
    await f.settled();

    // Chain answers with a refusal; background refresh drops the kept reading at once.
    f.state.chainMode = "refuse";
    f.state.later += 6_000;
    const probe = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
    assert.ok(probe.status === 200 || probe.status === 503);
    await f.settled();

    const refused = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
    assert.equal(refused.status, 503);
    assert.equal(((await refused.json()) as { error?: string }).error, "community_configuration_changed");

    // Going silent again does not resurrect the kept reading.
    f.state.chainMode = "silent";
    f.state.later += 6_000;
    const afterSilent = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
    assert.equal(afterSilent.status, 503);
    assert.equal(((await afterSilent.json()) as { error?: string }).error, "community_authority_unavailable");
  });

  await t.test("moved .eth name (memberOrigins changed)", async (st) => {
    const f = await setupFixture(st);
    const live = await f.insertBroadcast({ state: "live", slug: "eth-moved" });
    assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
    await f.settled();

    f.state.chainMode = "silent";
    f.state.later += 10 * 60_000;
    assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
    await f.settled();

    // Chain answers with the .eth name moved to another origin.
    f.state.chainMode = "ok";
    f.state.config = { ...f.state.config, app: { ...f.state.config.app, memberOrigins: ["https://moved.eth.limo"] } };
    f.state.later += 6_000;
    const probe = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
    assert.ok(probe.status === 200 || probe.status === 403);
    await f.settled();

    const moved = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
    assert.equal(moved.status, 403);
    assert.equal(((await moved.json()) as { error?: string }).error, "wrong_origin");

    // Still refused when the chain goes silent again.
    f.state.chainMode = "silent";
    f.state.later += 6_000;
    const stillMoved = await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
    assert.equal(stillMoved.status, 403);
    assert.equal(((await stillMoved.json()) as { error?: string }).error, "wrong_origin");
  });
});

test("4. The community own address behaves byte for byte as before", async (t) => {
  const f = await setupFixture(t);
  const live = await f.insertBroadcast({ state: "live", slug: "own-address" });

  const initRes = await f.ownPut(live.id, live.capture, "init.m4s", "init");
  assert.equal(initRes.status, 201);
  assert.equal(await initRes.text(), '{"stored":true}');
  const firstPulse = await f.ownPost(`/api/live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
  assert.equal(firstPulse.status, 200);
  assert.equal(await firstPulse.text(), '{"received":true}');
  await f.settled();

  f.state.chainMode = "silent";
  f.state.later += 50_000;

  const segRes = await f.ownPut(live.id, live.capture, "segment-1.m4s", "piece-1");
  assert.equal(segRes.status, 201);
  assert.equal(await segRes.text(), '{"stored":true}');
  const listRes = await f.ownPut(live.id, live.capture, "live.m3u8", playlist(1, true));
  assert.equal(listRes.status, 201);
  assert.equal(await listRes.text(), '{"stored":true}');
  const pulseRes = await f.ownPost(`/api/live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
  assert.equal(pulseRes.status, 200);
  assert.equal(await pulseRes.text(), '{"received":true}');

  // Past the 75-minute bound: heartbeat is refused with exact error body, End still uses endWriter.
  f.state.later += RUNNING_LIVE_MAX_MS + 1_000;
  const expiredPulse = await f.ownPost(`/api/live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false });
  assert.equal(expiredPulse.status, 503);
  assert.equal(await expiredPulse.text(), '{"error":"community_authority_unavailable"}');

  const endRes = await f.ownPost(`/api/live/broadcast/${live.id}/end`, live.capture, {});
  assert.equal(endRes.status, 200, await endRes.clone().text());
  const endBody = JSON.parse(await endRes.text()) as { broadcast: { state: string } };
  assert.equal(endBody.broadcast.state, "ended");
});

test("5. Through the real phone-actions entrance during chain silence, host parts, replay, heartbeat and End succeed while others and blocked host are refused", async (t) => {
  const f = await setupFixture(t);
  const live = await f.insertBroadcast({ state: "live", slug: "eth-entrance" });

  const dir = await mkdtemp(join(tmpdir(), "eth-host-entrance-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const leaf = await sharedLeaf(dir, "DNS:localhost,IP:127.0.0.1", "localhost");
  const [cert, key] = await Promise.all([readFile(leaf.tlsCertFile), readFile(leaf.tlsKeyFile)]);

  let segment2Puts = 0;
  let liveActiveBeforeSeed = 0;
  let seeded = false;
  let loseNextAnswer: (() => void) | undefined;
  const upstreamServer = createHttpsServer({ cert, key }, async (req, res) => {
    const reqHeaders = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) reqHeaders.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const hasBody = req.method !== "GET" && req.method !== "HEAD" &&
      (req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined);
    let body: Buffer | undefined;
    if (hasBody) {
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      } catch {
        return;
      }
      body = Buffer.concat(chunks);
    }
    if (!seeded && req.url === actionPrefix + "live/active") liveActiveBeforeSeed++;
    if (req.method === "PUT" && req.url?.endsWith("/file/segment-2.m4s")) segment2Puts++;
    const reply = await f.send(req.url!, {
      method: req.method,
      headers: reqHeaders,
      ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
    });
    const outBytes = Buffer.from(await reply.arrayBuffer());
    if (loseNextAnswer && req.method === "PUT" && req.url?.endsWith("/file/segment-2.m4s")) {
      const drop = loseNextAnswer;
      loseNextAnswer = undefined;
      drop();
      await pause(40);
    }
    if (res.destroyed) return;
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    res.end(outBytes);
  });
  await once(upstreamServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(resolve => {
    upstreamServer.closeAllConnections?.();
    upstreamServer.close(() => resolve());
  }));
  const upstreamAddr = upstreamServer.address();
  assert(upstreamAddr && typeof upstreamAddr !== "string");

  const ac = new AbortController();
  const agent = new Agent({ ca: cert, servername: "localhost", checkServerIdentity: () => undefined });
  t.after(() => { ac.abort(); agent.destroy(); });
  const entrance = phoneActions(
    { origin: f.origin, upstream: "https://127.0.0.1:" + upstreamAddr.port, phone: { origins: [PAGE] } } as unknown as Parameters<typeof phoneActions>[0],
    { get: async () => ({ agent, hostAgent: agent, signal: ac.signal, invalidate: () => {} }) } as unknown as Parameters<typeof phoneActions>[1],
    f.state.config.communityId,
  );
  t.after(() => entrance.close());

  const relayServer = createHttpServer((req, res) => {
    void entrance.serve(req, res, req.method === "PUT").catch(() => res.destroy());
  });
  await once(relayServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(resolve => {
    relayServer.closeAllConnections?.();
    relayServer.close(() => resolve());
  }));
  const relayAddr = relayServer.address();
  assert(relayAddr && typeof relayAddr !== "string");

  const relay = (
    method: string,
    subpath: string,
    headers: Record<string, string>,
    body?: string | Buffer,
    dropOnAnswer = false,
  ) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const req = httpRequest({
      host: "127.0.0.1",
      port: relayAddr.port,
      method,
      path: actionPrefix + subpath,
      agent: false,
      headers: {
        Origin: PAGE,
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        ...headers,
        ...(payload !== undefined ? { "Content-Length": String(payload.byteLength) } : {}),
      },
    }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.once("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.once("error", error => dropOnAnswer ? resolve({ status: 0, body: "" }) : reject(error));
    if (dropOnAnswer) loseNextAnswer = () => req.destroy(new Error("lost_answer"));
    if (payload !== undefined) req.end(payload);
    else req.end();
  });

  const livePutHeaders = (name: string, transferId: string, offset: number, total: number, token = f.hostToken) => ({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
    "X-Live-Capture": live.capture,
    "X-Live-Upload-Order": "contiguous",
    "X-Live-Capture-Completed-At-Ms": String(Date.now()),
    ...(name.startsWith("segment-") ? { "X-Live-Segment-Timing": `1,${new Date().toISOString()}` } : {}),
    [partHeader]: `${transferId} ${offset} ${total}`,
  });

  // Entrance must refuse the internal /owner check path from a page.
  const externalOwner = await relay("GET", `live/broadcast/${live.id}/owner`, {
    Authorization: `Bearer ${f.hostToken}`,
  });
  assert.equal(externalOwner.status, 403, externalOwner.body);

  // Before seeding: unknown or foreign Live PUT through the entrance must not ask live/active or fill runninglive:.
  const unknownPut = await relay("PUT", `live/broadcast/${crypto.randomUUID()}/file/segment-1.m4s`,
    livePutHeaders("segment-1.m4s", crypto.randomUUID(), 0, 7), "piece-1");
  assert.equal(unknownPut.status, 404, unknownPut.body);
  const foreignPut = await relay("PUT", `live/broadcast/${live.id}/file/segment-1.m4s`,
    livePutHeaders("segment-1.m4s", crypto.randomUUID(), 0, 7, f.otherToken), "piece-1");
  assert.equal(foreignPut.status, 404, foreignPut.body);
  await f.settled();
  assert.equal(liveActiveBeforeSeed, 0, "entrance must not ask live/active after broadcast lookup refused");
  assert.equal(f.runningLiveWrites(), 0, "unknown/foreign entrance PUT must not fill runninglive:");

  // Seed kept configuration while the chain is reachable via init.m4s through the entrance.
  const initId = crypto.randomUUID();
  const initRes = await relay("PUT", `live/broadcast/${live.id}/file/init.m4s`,
    livePutHeaders("init.m4s", initId, 0, 4), "init");
  assert.equal(initRes.status, 201, initRes.body);
  await f.settled();

  // An old upload of an ended broadcast while the host's next Live runs writes nothing to runninglive:.
  const oldEnded = await f.insertBroadcast({ state: "ended", slug: "eth-old-ended" });
  f.state.later += 20_000;
  f.state.chainMode = "ok";
  const writesBeforeOld = f.runningLiveWrites();
  const oldEndedPut = await relay("PUT", `live/broadcast/${oldEnded.id}/file/segment-1.m4s`,
    livePutHeaders("segment-1.m4s", crypto.randomUUID(), 0, 7), "piece-1");
  assert.equal(oldEndedPut.status, 409, oldEndedPut.body);
  await f.settled();
  assert.equal(f.runningLiveWrites(), writesBeforeOld, "old ended broadcast upload must not renew runninglive:");
  assert.equal(liveActiveBeforeSeed, 0, "entrance must never call live/active for Live file uploads");
  seeded = true;

  // Chain goes silent past 40 seconds.
  f.state.chainMode = "silent";
  f.state.later += 50_000;

  // 1. Host sends segment-1.m4s in two parts through the real entrance.
  const seg1Id = crypto.randomUUID();
  const seg1Base = livePutHeaders("segment-1.m4s", seg1Id, 0, 7);
  const seg1a = await relay("PUT", `live/broadcast/${live.id}/file/segment-1.m4s`, seg1Base, "pie");
  assert.equal(seg1a.status, 204, seg1a.body);
  const seg1b = await relay("PUT", `live/broadcast/${live.id}/file/segment-1.m4s`,
    { ...seg1Base, [partHeader]: `${seg1Id} 3 7` }, "ce-1");
  assert.equal(seg1b.status, 201, seg1b.body);
  assert.equal(seg1b.body, '{"stored":true}');

  // 2. Host sends segment-2.m4s, loses the answer, and repeats the final part to recover the kept receipt.
  const seg2Id = crypto.randomUUID();
  const seg2Headers = livePutHeaders("segment-2.m4s", seg2Id, 0, 7);
  const lost = await relay("PUT", `live/broadcast/${live.id}/file/segment-2.m4s`, seg2Headers, "piece-2", true);
  assert.equal(lost.status, 0);
  await pause(120);
  assert.equal(segment2Puts, 1);

  const replayed = await relay("PUT", `live/broadcast/${live.id}/file/segment-2.m4s`, seg2Headers, "piece-2");
  assert.equal(replayed.status, 201, replayed.body);
  assert.equal(replayed.body, '{"stored":true}');
  assert.equal(segment2Puts, 1, "replay must serve the kept receipt without a second upstream PUT");

  // 3. Host sends closing playlist and heartbeat through the entrance.
  const listBody = playlist(2, true);
  const listRes = await relay("PUT", `live/broadcast/${live.id}/file/live.m3u8`,
    livePutHeaders("live.m3u8", crypto.randomUUID(), 0, Buffer.byteLength(listBody)), listBody);
  assert.equal(listRes.status, 201, listRes.body);

  const pulseRes = await relay("POST", `live/broadcast/${live.id}/heartbeat`, {
    Authorization: `Bearer ${f.hostToken}`,
    "Content-Type": "application/json",
    "X-Live-Capture": live.capture,
  }, JSON.stringify({ failed: false }));
  assert.equal(pulseRes.status, 200, pulseRes.body);

  // 4. Another account is refused through the entrance during silence.
  const otherPut = await relay("PUT", `live/broadcast/${live.id}/file/segment-3.m4s`,
    livePutHeaders("segment-3.m4s", crypto.randomUUID(), 0, 7, f.otherToken), "piece-3");
  assert.equal(otherPut.status, 503, otherPut.body);

  // 5. Blocked host is refused at once for both replay and new pieces during silence.
  await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(blockKey(f.hostAccountId), "{}").run();
  const blockedReplay = await relay("PUT", `live/broadcast/${live.id}/file/segment-2.m4s`, seg2Headers, "piece-2");
  assert.equal(blockedReplay.status, 403, blockedReplay.body);
  const blockedPut = await relay("PUT", `live/broadcast/${live.id}/file/segment-3.m4s`,
    livePutHeaders("segment-3.m4s", crypto.randomUUID(), 0, 7), "piece-3");
  assert.equal(blockedPut.status, 403, blockedPut.body);

  // Unblock host and verify End succeeds through the entrance during silence.
  await f.db.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blockKey(f.hostAccountId)).run();
  const endRes = await relay("POST", `live/broadcast/${live.id}/end`, {
    Authorization: `Bearer ${f.hostToken}`,
    "Content-Type": "application/json",
    "X-Live-Capture": live.capture,
  }, "{}");
  assert.equal(endRes.status, 200, endRes.body);
  assert.equal((JSON.parse(endRes.body) as { broadcast: { state: string } }).broadcast.state, "ended");
});

test("6. Preparing broadcast counts only while not expired; OPTIONS and unknown broadcast ids never fill or renew kept config", async (t) => {
  const f = await setupFixture(t);
  const unknownId = crypto.randomUUID();

  // Cold store: unauthenticated OPTIONS and unknown broadcast id must not fill the kept config.
  const coldOpt = await f.send(`${actionPrefix}live/broadcast/${unknownId}/heartbeat`, {
    method: "OPTIONS",
    headers: {
      origin: PAGE,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type, x-live-capture",
    },
  });
  assert.equal(coldOpt.status, 204);
  const coldUnknown = await f.ethPost(`live/broadcast/${unknownId}/heartbeat`, crypto.randomUUID(), { failed: false });
  assert.equal(coldUnknown.status, 404);
  await f.settled();

  // Insert an active preparing broadcast; chain goes silent before any host request seeded the cache.
  const prep = await f.insertBroadcast({ state: "preparing", slug: "eth-prep" });
  f.state.chainMode = "silent";
  assert.equal((await f.ethPost(`live/broadcast/${prep.id}/heartbeat`, prep.capture, { failed: false })).status, 503);

  // Chain answers once for the preparing broadcast -> seeds kept config.
  f.state.chainMode = "ok";
  assert.equal((await f.ethPost(`live/broadcast/${prep.id}/heartbeat`, prep.capture, { failed: false })).status, 200);
  await f.settled();

  // During silence, live/active and broadcast read succeed for the active preparing row.
  f.state.chainMode = "silent";
  f.state.later += 50_000;
  assert.equal((await f.ethGet("live/active")).status, 200);
  assert.equal((await f.ethGet(`live/broadcast/${prep.id}`)).status, 200);

  // An expired preparing or expired live broadcast does not count as running and writes nothing to runninglive:.
  await t.test("expired preparing and expired live broadcasts refuse during silence and never fill or renew runninglive:", async (st) => {
    for (const kind of ["preparing", "live"] as const) {
      const ef = await setupFixture(st);
      const expired = await ef.insertBroadcast({
        state: kind, slug: `eth-expired-${kind}`, lastAtMs: Date.now() - 60_000,
      });
      const unknownId = crypto.randomUUID();
      assert.equal(ef.runningLiveWrites(), 0);

      // With the chain answering: unknown, foreign, and expired rows write nothing to runninglive:.
      ef.state.chainMode = "ok";
      assert.equal((await ef.ethGet(`live/broadcast/${unknownId}`)).status, 404);
      assert.equal((await ef.ethGet(`live/broadcast/${expired.id}`, ef.otherToken)).status, 404);
      assert.equal((await ef.ethGet(`live/broadcast/${expired.id}`)).status, 200);
      assert.equal((await ef.ethPost(`live/broadcast/${expired.id}/heartbeat`, expired.capture, { failed: false })).status, 409);
      assert.equal((await ef.ethGet("live/active")).status, 200);
      await ef.settled();
      assert.equal(ef.runningLiveWrites(), 0, `${kind}: chain answering must not fill runninglive:`);

      // Seed runninglive: via a non-expired live row, then replace with the expired row and check silence + renewal.
      await ef.db.prepare("DELETE FROM live_broadcasts WHERE broadcast_id=?").bind(expired.id).run();
      const active = await ef.insertBroadcast({ state: "live", slug: `eth-seed-${kind}` });
      assert.equal((await ef.ethPost(`live/broadcast/${active.id}/heartbeat`, active.capture, { failed: false })).status, 200);
      await ef.settled();
      const writesAfterSeed = ef.runningLiveWrites();
      assert.ok(writesAfterSeed > 0);
      await ef.db.prepare("DELETE FROM live_broadcasts WHERE broadcast_id=?").bind(active.id).run();
      const expired2 = await ef.insertBroadcast({
        state: kind, slug: `eth-expired2-${kind}`, lastAtMs: Date.now() - 60_000,
      });

      // Past 15 s fresh window with chain answering: unknown, foreign, and expired rows must not renew runninglive:.
      ef.state.later += 20_000;
      ef.state.chainMode = "ok";
      assert.equal((await ef.ethGet(`live/broadcast/${unknownId}`)).status, 404);
      assert.equal((await ef.ethGet(`live/broadcast/${expired2.id}`, ef.otherToken)).status, 404);
      assert.equal((await ef.ethGet(`live/broadcast/${expired2.id}`)).status, 200);
      assert.equal((await ef.ethPost(`live/broadcast/${expired2.id}/heartbeat`, expired2.capture, { failed: false })).status, 409);
      assert.equal((await ef.ethGet("live/active")).status, 200);
      await ef.settled();
      assert.equal(ef.runningLiveWrites(), writesAfterSeed, `${kind}: chain answering must not renew runninglive:`);

      // With chain silent: expired row is refused with 503 and writes nothing to runninglive:.
      ef.state.chainMode = "silent";
      ef.state.later += 50_000;
      assert.equal((await ef.ethGet(`live/broadcast/${expired2.id}`)).status, 503);
      assert.equal((await ef.ethGet("live/active")).status, 503);
      assert.equal((await ef.ethGet(`live/broadcast/${unknownId}`)).status, 503);
      assert.equal((await ef.ethGet(`live/broadcast/${expired2.id}`, ef.otherToken)).status, 503);
      await ef.settled();
      assert.equal(ef.runningLiveWrites(), writesAfterSeed, `${kind}: chain silent must not renew runninglive:`);
    }
  });
});

test("7. Live owner pre-check query count is constant with 10 vs 2,000 history rows and never reads publication history", async (t) => {
  const f = await setupFixture(t);
  const live = await f.insertBroadcast({ state: "live", slug: "eth-history-cost" });
  const now = Date.now();
  const insertEvents = (from: number, to: number) => f.db.prepare(
    `WITH RECURSIVE cnt(x) AS (SELECT ? UNION ALL SELECT x + 1 FROM cnt WHERE x < ?)
     INSERT INTO live_swarm_publication_events
       (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts)
     SELECT ?,?,x,'segment-'||x||'.m4s','media','confirmed',1024,?,1 FROM cnt`,
  ).bind(from, to, f.state.config.communityId, live.id, now).run();

  await insertEvents(1, 10);
  // Seed kept config once.
  assert.equal((await f.ethPost(`live/broadcast/${live.id}/heartbeat`, live.capture, { failed: false })).status, 200);
  await f.settled();
  f.state.chainMode = "silent";
  f.state.later += 50_000;

  let totalQueries = 0;
  let historyQueries = 0;
  const hook = (sql: string) => {
    totalQueries++;
    if (sql.includes("live_swarm_publication_events")) historyQueries++;
  };

  const askOwner = async () => {
    totalQueries = 0;
    historyQueries = 0;
    f.setQueryHook(hook);
    try {
      const res = await f.send(`${actionPrefix}live/broadcast/${live.id}/owner`, {
        method: "GET",
        headers: { origin: PAGE, authorization: `Bearer ${f.hostToken}` },
      });
      assert.equal(res.status, 200, await res.clone().text());
      assert.deepEqual(await res.json(), {
        communityId: f.state.config.communityId, accountId: f.hostAccountId, running: true,
      });
      return { totalQueries, historyQueries };
    } finally {
      f.setQueryHook(undefined);
    }
  };

  const at10 = await askOwner();
  assert.equal(at10.totalQueries, 2);
  assert.equal(at10.historyQueries, 0);

  await insertEvents(11, 2000);

  const at2000 = await askOwner();
  assert.equal(at2000.totalQueries, at10.totalQueries);
  assert.equal(at2000.historyQueries, 0);
});
