import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import { hashJson } from "../packages/community/common.ts";
import { actionPrefix } from "../packages/community/member-actions.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { CommunityPrivateDance } from "../services/community-private-dance.ts";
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
  const state = { time: Date.now(), onFreshConfig: undefined as undefined | (() => Promise<void> | void) };
  const ports: Partial<CommunityDependencies> = {
    now: () => state.time,
    configuration: async () => current,
    freshConfiguration: async () => {
      await state.onFreshConfig?.();
      return current;
    },
    settledConfiguration: async () => current,
    verifyLogin: verifyLoginOffline,
    creatorHealth: async () => assert.fail("no creator service expected"),
    privateDance: async () =>
      new CommunityPrivateDance({
        db,
        bucket: media,
        communityId: current.communityId,
        publicConfigurationFence: async () => ({ sql: "1", values: [] }),
        publicVideoOperator: async (actor) => ({
          allowed: actor.wallet.toLowerCase() === current.controller.toLowerCase(),
          fences: [{ sql: "1", values: [] }],
        }),
        renderer: { render: async () => assert.fail("no render expected") } as never,
        active: async () => true,
        song: async () => assert.fail("no song lookup expected"),
        reservation: async () => assert.fail("no reservation expected"),
        preview: async () => false,
        enqueue: async () => {},
        now: () => state.time,
      }),
  };
  const send = (path: string, init?: RequestInit) =>
    communityFetch(
      new Request(origin + path, init),
      {
        DB: db,
        MEDIA: media,
        COMMUNITY_NAME: config.app.label,
        APPLICATION_PROFILE_HASH: h("a"),
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
          schema: "pirate.community-private-practice/1",
          communityId: deployment.directoryProfile.communityId,
          installationId: deployment.directoryProfile.installationId,
          deploymentDigest: hashJson(deployment),
          activities: {
            study: null,
            karaoke: null,
            dance: { kind: "private-v2", policyHash: h("d") },
            rewards: null,
          },
        }),
      } as CommunityEnv,
      ports as CommunityDependencies,
    );
  const named = (action: string, body = {}, token?: string) =>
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
  const login = async (account: PrivateKeyAccount) => {
    const ch = await named("challenge", { address: account.address });
    assert.equal(ch.status, 200, await ch.clone().text());
    const { id, message } = (await ch.json()) as { id: string; message: string };
    const signature = await account.signMessage({ message });
    const v = await named("verify", { id, signature });
    assert.equal(v.status, 200, await v.clone().text());
    const { token } = (await v.json()) as { token: string };
    const s = await named("session", {}, token);
    assert.equal(s.status, 200, await s.clone().text());
    const session = (await s.json()) as Record<string, unknown>;
    return { token, session };
  };
  const act = (path: string, token: string, method: "GET" | "POST" = "GET", body?: object) =>
    send(actionPrefix + path, {
      method,
      headers: {
        origin: page,
        "sec-fetch-site": "cross-site",
        authorization: "Bearer " + token,
        ...(body !== undefined ? json : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { db, media, current, owner, member, state, send, named, login, act };
}

test("named .eth session reports operator only for controller and admits owner moderation actions", async (t) => {
  const { db, current, owner, member, state, login, act } = await fixture(t);
  const ownerLogin = await login(owner);
  const memberLogin = await login(member);

  // Do not send `operator: true` on /api/named/session so older .eth pages
  // (202dbf89c) never show controls they cannot dispatch. Advertise via sessionActions.
  assert.equal(ownerLogin.session.operator, undefined);
  assert.deepEqual(ownerLogin.session.sessionActions, ["logout-all", "owner-moderation"]);
  assert.equal(memberLogin.session.operator, undefined);
  assert.deepEqual(memberLogin.session.sessionActions, ["logout-all"]);

  // Seed a published song revision so withdraw can act on it.
  const postId = h("1");
  await db
    .prepare(
      `INSERT INTO public_post_revisions(community_id,post_id,revision,author_id,configuration_revision,manifest_uri,manifest_sha256,manifest_json,block_number,block_hash,transaction_hash,log_index,quarantined)
       VALUES(?,?,1,?,2,?,?,?,1,?,?,0,0)`,
    )
    .bind(
      current.communityId,
      postId,
      String(ownerLogin.session.authorId),
      "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      h("2"),
      JSON.stringify({ schema: "pirate.post-manifest/1", title: "Test Song" }),
      h("3"),
      h("4"),
    )
    .run();

  // Song withdraw: member refused, owner reads video count and withdraws.
  assert.equal((await act(`operator/songs/${postId}/withdraw`, memberLogin.token, "GET")).status, 403);
  assert.equal((await act(`operator/songs/${postId}/withdraw`, memberLogin.token, "POST", {})).status, 403);

  const countRes = await act(`operator/songs/${postId}/withdraw`, ownerLogin.token, "GET");
  assert.equal(countRes.status, 200, await countRes.clone().text());
  assert.deepEqual(await countRes.json(), { videos: 0 });

  const withdrawRes = await act(`operator/songs/${postId}/withdraw`, ownerLogin.token, "POST", {});
  assert.equal(withdrawRes.status, 200, await withdrawRes.clone().text());
  assert.deepEqual(await withdrawRes.json(), { postId, withdrawn: true });

  // Block and unblock member: member refused, owner blocks, lists, and unblocks.
  const memberAuthorId = String(memberLogin.session.authorId);
  assert.equal((await act(`profile/operator/block/${memberAuthorId}`, memberLogin.token, "POST", { blocked: true })).status, 403);
  assert.equal((await act("profile/operator/blocked", memberLogin.token, "GET")).status, 403);

  const beforeBlock = await act(`profile/operator/block/${memberAuthorId}`, ownerLogin.token, "GET");
  assert.equal(beforeBlock.status, 200, await beforeBlock.clone().text());
  assert.deepEqual(await beforeBlock.json(), { blocked: false });

  const doBlock = await act(`profile/operator/block/${memberAuthorId}`, ownerLogin.token, "POST", { blocked: true });
  assert.equal(doBlock.status, 200, await doBlock.clone().text());
  assert.deepEqual(await doBlock.json(), { blocked: true });

  const blockedList = await act("profile/operator/blocked", ownerLogin.token, "GET");
  assert.equal(blockedList.status, 200, await blockedList.clone().text());
  const listBody = (await blockedList.json()) as { accounts: Array<{ authorId: string }> };
  assert.ok(listBody.accounts.some((entry) => entry.authorId === memberAuthorId));

  const doUnblock = await act(`profile/operator/block/${memberAuthorId}`, ownerLogin.token, "POST", { blocked: false });
  assert.equal(doUnblock.status, 200, await doUnblock.clone().text());
  assert.deepEqual(await doUnblock.json(), { blocked: false });

  // Member video revoke: seed a public-feed clip owned by member, member cannot revoke, owner revokes.
  const memberAccount = await db
    .prepare("SELECT account_id FROM community_accounts WHERE author_id=?")
    .bind(memberAuthorId)
    .first<{ account_id: string }>();
  assert.ok(memberAccount);
  const clipId = crypto.randomUUID();
  const repo = new MediaRepository(db, current.communityId);
  const clipBody = {
    id: clipId,
    communityId: current.communityId,
    accountId: memberAccount.account_id,
    authorId: memberAuthorId,
    requestId: crypto.randomUUID(),
    purpose: "public-feed",
    publicationConsent: VIDEO_CONSENT,
    state: "ready",
    revision: 1,
    createdAt: state.time,
    updatedAt: state.time,
    expiresAt: state.time + 3600_000,
    sourceBytes: 1024,
    contentType: "video/mp4",
  };
  await db
    .prepare(
      `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,body)
       VALUES(?,?,?,?,1,'ready','public-feed',?,?)`,
    )
    .bind(
      clipId,
      current.communityId,
      memberAccount.account_id,
      clipBody.requestId,
      clipBody.expiresAt,
      JSON.stringify(clipBody),
    )
    .run();

  assert.equal((await act(`media/${clipId}/revoke`, memberLogin.token, "POST")).status, 403);

  // If the owner's session ends while freshConfiguration is waiting on the chain,
  // the video removal is refused (401) and the video stays ready.
  const ownerLoginToEnd = await login(owner);
  state.onFreshConfig = async () => {
    state.onFreshConfig = undefined;
    await db.prepare("DELETE FROM community_sessions WHERE community_id=?").bind(current.communityId).run();
  };
  const midFlightRevoke = await act(`media/${clipId}/revoke`, ownerLoginToEnd.token, "POST");
  assert.equal(midFlightRevoke.status, 401);
  assert.equal((await repo.get(clipId)).state, "ready");

  // Fresh owner login removes the video cleanly.
  const ownerLoginFresh = await login(owner);
  const revokeRes = await act(`media/${clipId}/revoke`, ownerLoginFresh.token, "POST");
  assert.equal(revokeRes.status, 204, await revokeRes.clone().text());
  const revoked = await repo.get(clipId);
  assert.equal(revoked.state, "revoked");
});
