import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { actionPrefix } from "../packages/community/member-actions.ts";
import { CHAT_HEADER } from "../packages/community/live-chat.ts";
import { LIVE_BROADCAST_VERSION, LIVE_ROOM } from "../packages/community/live.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { communityRuntime } from "./community-runtime.ts";
import { h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

const page = "https://site.eth.limo";
const json = { "content-type": "application/json" };

async function fixture(t: TestContext) {
  const { db, media, dispose } = await communityRuntime({ installed: true });
  t.after(dispose);
  const owner = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const { config, profile } = await web2DirectoryFixture(1, "", undefined, {
    chainId: 6343,
    controller: owner.address,
  });
  const origin = config.app.origin;
  const current = {
    ...config,
    configurationRevision: 2,
    app: { ...config.app, memberOrigins: [page] },
  };
  const deployment = {
    schema: "pirate.community-deployment/2",
    name: config.app.label,
    origin,
    planId: "a".repeat(64),
    postingPeriod: "2026-12",
    rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example"],
    managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument(profile),
    posts: { address: config.postsContract, runtimeCodeHash: h("b"), deploymentBlock: "1" },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const state = { time: Date.now() };
  const ports = {
    now: () => state.time,
    configuration: async () => current,
    freshConfiguration: async () => current,
    settledConfiguration: async () => current,
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => assert.fail("no creator service expected"),
  } as unknown as CommunityDependencies;

  const send = (path: string, init?: RequestInit) =>
    communityFetch(
      new Request(origin + path, init),
      {
        DB: db,
        MEDIA: media,
        COMMUNITY_NAME: config.app.label,
        APPLICATION_PROFILE_HASH: h("a"),
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        LIVE_HOST_WALLET: owner.address,
        COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
      } as unknown as CommunityEnv,
      ports,
    );

  const ownLogin = async (account: PrivateKeyAccount) => {
    const ch = await send("/api/auth/challenge", {
      method: "POST",
      headers: { origin, ...json },
      body: JSON.stringify({ address: account.address }),
    });
    assert.equal(ch.status, 200);
    const { id, message } = (await ch.json()) as { id: string; message: string };
    const signature = await account.signMessage({ message });
    const v = await send("/api/auth/verify", {
      method: "POST",
      headers: { origin, ...json },
      body: JSON.stringify({ id, signature }),
    });
    assert.equal(v.status, 200);
    const cookie = v.headers.get("set-cookie")!.split(";")[0]!;
    const { csrf } = (await v.json()) as { csrf: string };
    return { cookie, csrf };
  };

  const namedLogin = async (account: PrivateKeyAccount) => {
    const call = (action: string, body = {}, token?: string) =>
      send("/api/named/" + action, {
        method: "POST",
        headers: {
          origin: page,
          ...json,
          "sec-fetch-site": "cross-site",
          ...(token && { authorization: "Bearer " + token }),
        },
        body: JSON.stringify({
          generation: current.configurationRevision,
          communityId: current.communityId,
          ...body,
        }),
      });
    const ch = await call("challenge", { address: account.address });
    assert.equal(ch.status, 200);
    const { id, message } = (await ch.json()) as { id: string; message: string };
    const signature = await account.signMessage({ message });
    const v = await call("verify", { id, signature });
    assert.equal(v.status, 200);
    const { token } = (await v.json()) as { token: string };
    return { token, call };
  };

  return { db, media, current, origin, owner, other, state, send, ownLogin, namedLogin };
}

test("sign out everywhere ends own and .eth sessions at once, including live uploads and chat", async (t) => {
  const { db, media, current, origin, owner, other, state, send, ownLogin, namedLogin } = await fixture(t);

  const phone1 = await ownLogin(owner);
  const phone2 = await ownLogin(owner);
  const eth1 = await namedLogin(owner);
  const otherSession = await ownLogin(other);

  // Seed a running Live broadcast owned by owner so we can verify upload + chat rejection after logout-all.
  const ownerRow = await db
    .prepare("SELECT account_id, author_id FROM community_accounts LIMIT 1")
    .first<{ account_id: string; author_id: string }>();
  assert.ok(ownerRow);
  const broadcastId = crypto.randomUUID();
  const setupId = crypto.randomUUID();
  const captureId = crypto.randomUUID();
  const postId = h("7");
  const broadcast = {
    schema: LIVE_BROADCAST_VERSION,
    id: broadcastId,
    setupId,
    communityId: current.communityId,
    accountId: ownerRow.account_id,
    authorId: ownerRow.author_id,
    postId,
    slug: "live-test-slug",
    title: "Test Live",
    postPath: "/live/live-test-slug",
    state: "live",
    startedAtMs: state.time,
    replayUntilMs: state.time + 72 * 3_600_000,
    playlistPath: "live.m3u8",
    createdAtMs: state.time,
    updatedAtMs: state.time,
    hostCapture: { id: captureId, lastAtMs: state.time },
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,?,'live',?,1,?,?,?)`,
    )
    .bind(
      current.communityId,
      broadcastId,
      setupId,
      ownerRow.account_id,
      ownerRow.author_id,
      postId,
      broadcast.slug,
      JSON.stringify(broadcast),
      state.time,
      state.time,
      state.time,
    )
    .run();

  // CSRF is still required for /api/logout-all.
  const noCsrf = await send("/api/logout-all", {
    method: "POST",
    headers: { origin, ...json, cookie: phone1.cookie },
    body: "{}",
  });
  assert.equal(noCsrf.status, 403);

  // Sign out everywhere from own address.
  const out = await send("/api/logout-all", {
    method: "POST",
    headers: { origin, ...json, cookie: phone1.cookie, "x-csrf-token": phone1.csrf },
    body: "{}",
  });
  assert.equal(out.status, 200, await out.clone().text());
  assert.deepEqual(await out.json(), { signedOut: true, everywhere: true });
  assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);

  // All sessions of owner are ended: phone1, phone2, eth1, live upload, and live chat.
  assert.equal((await send("/api/session", { headers: { origin, cookie: phone1.cookie } })).status, 401);
  assert.equal((await send("/api/session", { headers: { origin, cookie: phone2.cookie } })).status, 401);
  assert.equal((await eth1.call("session", {}, eth1.token)).status, 401);

  const liveUpload = await send(`/api/live/broadcast/${broadcastId}/file/init.m4s`, {
    method: "PUT",
    headers: {
      origin,
      cookie: phone2.cookie,
      "x-csrf-token": phone2.csrf,
      "x-live-capture": captureId,
      "content-type": "application/octet-stream",
      "content-length": "4",
    },
    body: new Uint8Array([1, 2, 3, 4]),
  });
  assert.equal(liveUpload.status, 401);

  const liveChat = await send(`/api/live-chat/${postId}`, {
    method: "POST",
    headers: {
      origin,
      ...json,
      cookie: phone2.cookie,
      "x-csrf-token": phone2.csrf,
      [CHAT_HEADER]: "start",
    },
    body: JSON.stringify({ requestId: crypto.randomUUID(), text: "hello" }),
  });
  assert.equal(liveChat.status, 401);

  const namedLiveChat = await send(`${actionPrefix}live-chat/${postId}`, {
    method: "POST",
    headers: {
      origin: page,
      ...json,
      "sec-fetch-site": "cross-site",
      authorization: "Bearer " + eth1.token,
      [CHAT_HEADER]: "start",
    },
    body: JSON.stringify({ requestId: crypto.randomUUID(), text: "hello" }),
  });
  assert.equal(namedLiveChat.status, 401);

  // Another member's session stays active.
  assert.equal((await send("/api/session", { headers: { origin, cookie: otherSession.cookie } })).status, 200);

  // Owner signs in again on both addresses and triggers sign out everywhere from .eth.
  const phone3 = await ownLogin(owner);
  const eth2 = await namedLogin(owner);
  const eth3 = await namedLogin(owner);
  const outEth = await eth2.call("logout-all", {}, eth2.token);
  assert.equal(outEth.status, 200, await outEth.clone().text());
  assert.deepEqual(await outEth.json(), { signedOut: true, everywhere: true });

  assert.equal((await send("/api/session", { headers: { origin, cookie: phone3.cookie } })).status, 401);
  assert.equal((await eth2.call("session", {}, eth2.token)).status, 401);
  assert.equal((await eth3.call("session", {}, eth3.token)).status, 401);
  assert.equal((await send("/api/session", { headers: { origin, cookie: otherSession.cookie } })).status, 200);

  // In-flight Live upload, open chat, and immediate session readback:
  // start a streaming PUT that pauses mid-body while logout-all runs on another device.
  const uploader = await ownLogin(owner);
  const killer = await ownLogin(owner);
  assert.equal((await send("/api/session", { headers: { origin, cookie: uploader.cookie } })).status, 200);
  // Open chat works right before logout-all.
  const openChatBefore = await send(`/api/live-chat/${postId}`, {
    method: "POST",
    headers: {
      origin,
      ...json,
      cookie: uploader.cookie,
      "x-csrf-token": uploader.csrf,
      [CHAT_HEADER]: "start",
    },
    body: JSON.stringify({ requestId: crypto.randomUUID(), text: "before-logout" }),
  });
  assert.equal(openChatBefore.status, 200);

  let releaseBody!: () => void;
  let bodyStarted!: () => void;
  const started = new Promise<void>((resolve) => { bodyStarted = resolve; });
  const released = new Promise<void>((resolve) => { releaseBody = resolve; });
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls++;
      if (pulls === 1) {
        // With highWaterMark: 0, pull runs only once the handler calls request.arrayBuffer()
        // (after its opening authenticatedWrite check has already succeeded).
        bodyStarted();
        controller.enqueue(new Uint8Array([1, 2]));
        return;
      }
      await released;
      controller.enqueue(new Uint8Array([3, 4]));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const inFlightUpload = send(`/api/live/broadcast/${broadcastId}/file/init.m4s`, {
    method: "PUT",
    headers: {
      origin,
      cookie: uploader.cookie,
      "x-csrf-token": uploader.csrf,
      "x-live-capture": captureId,
      "content-type": "application/octet-stream",
      "content-length": "4",
    },
    body: stream,
    duplex: "half",
  } as RequestInit);

  await started;
  // Trigger logout-all while the upload stream is mid-flight.
  const killRes = await send("/api/logout-all", {
    method: "POST",
    headers: { origin, ...json, cookie: killer.cookie, "x-csrf-token": killer.csrf },
    body: "{}",
  });
  assert.equal(killRes.status, 200);
  releaseBody();

  const uploadResult = await inFlightUpload;
  assert.equal(uploadResult.status, 401, "in-flight upload must be refused before committing bytes");
  assert.equal(await media.get(`live/${current.communityId}/broadcast/${broadcastId}/media/init.m4s`), null);
  // Immediate next session read and open chat send are refused with no cached session answer.
  assert.equal((await send("/api/session", { headers: { origin, cookie: uploader.cookie } })).status, 401);
  state.time += 2_000;
  const openChatAfter = await send(`/api/live-chat/${postId}`, {
    method: "POST",
    headers: {
      origin,
      ...json,
      cookie: uploader.cookie,
      "x-csrf-token": uploader.csrf,
      [CHAT_HEADER]: "start",
    },
    body: JSON.stringify({ requestId: crypto.randomUUID(), text: "after-logout" }),
  });
  assert.equal(openChatAfter.status, 401);
});
