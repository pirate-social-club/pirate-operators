import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { CHAT_HEADER } from "../packages/community/live-chat.ts";
import { LIVE_BROADCAST_VERSION, LIVE_ROOM } from "../packages/community/live.ts";
import { actionPrefix } from "../packages/community/member-actions.ts";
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
  const member = privateKeyToAccount(generatePrivateKey());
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
    const s = await call("session", {}, token);
    assert.equal(s.status, 200);
    return { token, session: (await s.json()) as { authorId: string } };
  };

  const act = (path: string, token: string, body: object) =>
    send(actionPrefix + path, {
      method: "POST",
      headers: {
        origin: page,
        ...json,
        "sec-fetch-site": "cross-site",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });

  return { db, media, current, origin, owner, member, state, send, namedLogin, act };
}

test("owner can hide an ended Live replay for good and pause/reopen chat on a running Live", async (t) => {
  const { db, media, current, owner, member, state, send, namedLogin, act } = await fixture(t);
  const ownerLogin = await namedLogin(owner);
  const memberLogin = await namedLogin(member);
  const ownerRow = await db
    .prepare("SELECT account_id FROM community_accounts WHERE author_id=?")
    .bind(ownerLogin.session.authorId)
    .first<{ account_id: string }>();
  assert.ok(ownerRow);

  // Seed an ended Live replay with a local playlist file.
  const endedId = crypto.randomUUID();
  const endedPostId = h("8");
  const endedSlug = "ended-replay-slug";
  const endedBroadcast = {
    schema: LIVE_BROADCAST_VERSION,
    id: endedId,
    setupId: crypto.randomUUID(),
    communityId: current.communityId,
    accountId: ownerRow.account_id,
    authorId: ownerLogin.session.authorId,
    postId: endedPostId,
    slug: endedSlug,
    postPath: `/live/${endedSlug}`,
    title: "Ended Replay",
    state: "ended",
    startedAtMs: state.time - 600_000,
    endedAtMs: state.time - 60_000,
    replayUntilMs: state.time + 72 * 3_600_000,
    playlistPath: "live.m3u8",
    createdAtMs: state.time - 600_000,
    updatedAtMs: state.time - 60_000,
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,?,'ended',?,1,?,?,?)`,
    )
    .bind(
      current.communityId,
      endedId,
      endedBroadcast.setupId,
      ownerRow.account_id,
      ownerLogin.session.authorId,
      endedPostId,
      endedSlug,
      JSON.stringify(endedBroadcast),
      endedBroadcast.startedAtMs,
      endedBroadcast.createdAtMs,
      endedBroadcast.updatedAtMs,
    )
    .run();
  await media.put(`live/${current.communityId}/broadcast/${endedId}/media/live.m3u8`, "#EXTM3U\n");

  // Visible before hiding.
  const beforePosts = (await (await send("/api/live/posts")).json()) as { livePosts: Array<{ postId: string }> };
  assert.ok(beforePosts.livePosts.some((p) => p.postId === endedPostId));
  assert.equal((await send(`/api/public/live/${endedPostId}`)).status, 200);
  assert.equal((await send(`/api/public/live-post/${endedSlug}`)).status, 200);
  assert.equal((await send(`/api/public/live/${endedPostId}/live.m3u8`)).status, 200);

  // Member cannot hide the replay.
  assert.equal((await act(`operator/live/${endedPostId}/hide`, memberLogin.token, {})).status, 403);

  // Owner hides the replay for good (from .eth).
  const hideRes = await act(`operator/live/${endedPostId}/hide`, ownerLogin.token, {});
  assert.equal(hideRes.status, 200, await hideRes.clone().text());
  assert.deepEqual(await hideRes.json(), { postId: endedPostId, hidden: true });

  // Gone from feed, post page, slug page, and playlist.
  const afterPosts = (await (await send("/api/live/posts")).json()) as { livePosts: Array<{ postId: string }> };
  assert.ok(!afterPosts.livePosts.some((p) => p.postId === endedPostId));
  assert.equal((await send(`/api/public/live/${endedPostId}`)).status, 404);
  assert.equal((await send(`/api/public/live-post/${endedSlug}`)).status, 404);
  assert.equal((await send(`/api/public/live/${endedPostId}/live.m3u8`)).status, 404);

  // Hiding again is idempotent.
  assert.equal((await act(`operator/live/${endedPostId}/hide`, ownerLogin.token, {})).status, 200);

  // Hiding sets ONLY hiddenAtMs; replayUntilMs stays intact.
  const hiddenRow = await db
    .prepare("SELECT broadcast_json FROM live_broadcasts WHERE community_id=? AND post_id=?")
    .bind(current.communityId, endedPostId)
    .first<{ broadcast_json: string }>();
  assert.ok(hiddenRow);
  const parsedHidden = JSON.parse(hiddenRow.broadcast_json) as { hiddenAtMs?: number; replayUntilMs?: number };
  assert.equal(typeof parsedHidden.hiddenAtMs, "number");
  assert.equal(parsedHidden.replayUntilMs, endedBroadcast.replayUntilMs);

  // Hiding during replayPending leaves replayPending and replayUntilMs untouched so recovery,
  // expiry, and upgrade unfinished-Live checks proceed normally while public routes hide it.
  const pendingId = crypto.randomUUID();
  const pendingPostId = h("a");
  const pendingSlug = "pending-replay-slug";
  const pendingBroadcast = {
    schema: LIVE_BROADCAST_VERSION,
    id: pendingId,
    setupId: crypto.randomUUID(),
    communityId: current.communityId,
    accountId: ownerRow.account_id,
    authorId: ownerLogin.session.authorId,
    postId: pendingPostId,
    slug: pendingSlug,
    postPath: `/live/${pendingSlug}`,
    title: "Pending Replay",
    state: "ended",
    replayPending: true,
    startedAtMs: state.time - 300_000,
    endedAtMs: state.time - 10_000,
    replayUntilMs: state.time + 72 * 3_600_000,
    playlistPath: "live.m3u8",
    createdAtMs: state.time - 300_000,
    updatedAtMs: state.time - 10_000,
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,?,'ended',?,1,?,?,?)`,
    )
    .bind(
      current.communityId,
      pendingId,
      pendingBroadcast.setupId,
      ownerRow.account_id,
      ownerLogin.session.authorId,
      pendingPostId,
      pendingSlug,
      JSON.stringify(pendingBroadcast),
      pendingBroadcast.startedAtMs,
      pendingBroadcast.createdAtMs,
      pendingBroadcast.updatedAtMs,
    )
    .run();
  assert.equal((await act(`operator/live/${pendingPostId}/hide`, ownerLogin.token, {})).status, 200);
  assert.equal((await send(`/api/public/live/${pendingPostId}`)).status, 404);
  const pendingRow = await db
    .prepare(
      `SELECT admission_state, json_extract(broadcast_json,'$.replayPending') AS pending,
              json_extract(broadcast_json,'$.replayUntilMs') AS until_ms,
              json_extract(broadcast_json,'$.hiddenAtMs') AS hidden_ms
       FROM live_broadcasts WHERE community_id=? AND post_id=?`,
    )
    .bind(current.communityId, pendingPostId)
    .first<{ admission_state: string; pending: number; until_ms: number; hidden_ms: number }>();
  assert.ok(pendingRow);
  assert.equal(pendingRow.admission_state, "ended");
  assert.equal(pendingRow.pending, 1);
  assert.equal(pendingRow.until_ms, pendingBroadcast.replayUntilMs);
  assert.equal(typeof pendingRow.hidden_ms, "number");

  // Seed a running Live broadcast for chat pause/reopen.
  const liveId = crypto.randomUUID();
  const livePostId = h("9");
  const liveSlug = "running-live-slug";
  const runningBroadcast = {
    schema: LIVE_BROADCAST_VERSION,
    id: liveId,
    setupId: crypto.randomUUID(),
    communityId: current.communityId,
    accountId: ownerRow.account_id,
    authorId: ownerLogin.session.authorId,
    postId: livePostId,
    slug: liveSlug,
    postPath: `/live/${liveSlug}`,
    title: "Running Live",
    state: "live",
    startedAtMs: state.time - 10_000,
    replayUntilMs: state.time + 72 * 3_600_000,
    playlistPath: "live.m3u8",
    createdAtMs: state.time - 10_000,
    updatedAtMs: state.time - 10_000,
    hostCapture: { id: crypto.randomUUID(), lastAtMs: state.time },
  };
  await db
    .prepare(
      `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
       VALUES(?,?,?,?,?,?,?,'live',?,1,?,?,?)`,
    )
    .bind(
      current.communityId,
      liveId,
      runningBroadcast.setupId,
      ownerRow.account_id,
      ownerLogin.session.authorId,
      livePostId,
      liveSlug,
      JSON.stringify(runningBroadcast),
      runningBroadcast.startedAtMs,
      runningBroadcast.createdAtMs,
      runningBroadcast.updatedAtMs,
    )
    .run();

  // Cannot hide a running Live replay before it ends.
  assert.equal((await act(`operator/live/${livePostId}/hide`, ownerLogin.token, {})).status, 409);

  const sendChat = (token: string, text: string) =>
    send(`${actionPrefix}live-chat/${livePostId}`, {
      method: "POST",
      headers: {
        origin: page,
        ...json,
        "sec-fetch-site": "cross-site",
        authorization: "Bearer " + token,
        [CHAT_HEADER]: "start",
      },
      body: JSON.stringify({ requestId: crypto.randomUUID(), text }),
    });

  // Member can chat before pausing.
  assert.equal((await sendChat(memberLogin.token, "first")).status, 200);

  // Member cannot pause chat.
  assert.equal((await act(`operator/live/${livePostId}/chat`, memberLogin.token, { paused: true })).status, 403);

  // Owner pauses chat.
  const pauseRes = await act(`operator/live/${livePostId}/chat`, ownerLogin.token, { paused: true });
  assert.equal(pauseRes.status, 200, await pauseRes.clone().text());
  assert.deepEqual(await pauseRes.json(), { postId: livePostId, chatPaused: true });

  const pausedMeta = (await (await send(`/api/public/live/${livePostId}`)).json()) as {
    broadcast: { chatPaused?: boolean };
  };
  assert.equal(pausedMeta.broadcast.chatPaused, true);

  // Chat send is rejected while paused with 409 (not 403, so clients never treat it as a lost sign-in).
  const blockedChat = await sendChat(memberLogin.token, "while paused");
  assert.equal(blockedChat.status, 409);
  assert.equal(((await blockedChat.json()) as { error?: string }).error, "live_chat_paused");

  // Owner reopens chat.
  const reopenRes = await act(`operator/live/${livePostId}/chat`, ownerLogin.token, { paused: false });
  assert.equal(reopenRes.status, 200, await reopenRes.clone().text());
  assert.deepEqual(await reopenRes.json(), { postId: livePostId, chatPaused: false });

  const reopenedMeta = (await (await send(`/api/public/live/${livePostId}`)).json()) as {
    broadcast: { chatPaused?: boolean };
  };
  assert.equal(reopenedMeta.broadcast.chatPaused, undefined);

  // Member can chat again after reopening.
  state.time += 2_000;
  assert.equal((await sendChat(memberLogin.token, "after reopen")).status, 200);
});
