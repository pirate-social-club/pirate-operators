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
import test, { type TestContext } from "node:test";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { actionPrefix } from "../packages/community/member-actions.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { createSwarmLiveTransport, publicationConfiguration } from "../services/community-live-swarm.ts";
import { paidWriterRecord } from "../services/community-live-writer.ts";
import { RUNNING_LIVE_MAX_MS } from "../services/member-reading.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { communityRuntime } from "./community-runtime.ts";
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
  const env = {
    DB: db,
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

  const writer = createSwarmLiveTransport(db, media, publicationConfiguration(env)!, { recoverOnStart: false });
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

  const insertBroadcast = async (opts: { state: "live" | "ended"; slug: string }) => {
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
      state: opts.state, startedAtMs: at,
      ...(opts.state === "ended" ? { endedAtMs: at } : {}),
      replayUntilMs: at + 72 * 3_600_000, playlistPath: "live.m3u8", mediaTransport: "swarm",
      createdAtMs: at, updatedAtMs: at, hostCapture: { id: capture, lastAtMs: at },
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
  assert.equal((await f.ethGet("profile/owner")).status, 503);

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
