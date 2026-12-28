import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { hostServices } from "../deploy/linux/web2-host-compose.ts";
import { RewardClaims } from "../packages/rewards/claims.ts";
import { rewardProgramScope } from "../packages/rewards/validation.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import { decrypt, encrypt } from "../packages/rewards/very-transport.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";
import { manualRewardsFixture, rewardTestProfile } from "./manual-rewards-fixture.ts";
import { proofFixture } from "./very-fixture.ts";

// Setup must never infer consent from a prize, accept authority from text,
// or reopen a returned store. Only the host can derive the two purposes.
const features = ["karaoke", "rewards"] as const;
const setup = { rewardsProgramId: rewardTestProfile.programId };
const request = { requested: true, veryAppId: rewardTestProfile.veryAppId };

test("discussion registration is optional and preserves only the request on return", async () => {
  const communityId = h("a");
  const services = await hostServicesFixture(communityId, []);
  assert.equal(hostServices(services, []).songEngagement, undefined);
  const input = { ...services, songEngagement: request };
  const profile = hostServices(input, [], setup).songEngagement;
  assert.deepEqual(profile, {
    schema: "pirate.song-engagement/1", requested: true, purpose: "song-engagement",
    communityId, appId: request.veryAppId, scope: songEngagementScope(communityId),
    rewardsAppId: null, rewardsScope: null,
  });
  const returned = { ...setup, returning: true } as const;
  assert.deepEqual(hostServices(input, [], returned).songEngagement, profile);
  assert.throws(() => hostServices(input, [], { ...setup, returning: false as unknown as true }),
    /host_setup_song_engagement_invalid/);
  for (const change of [{ requested: 1 }, { enabled: true }, { enabled: false }, { veryAppId: "" },
    { scope: "4" }, { membership: {} }, { restoreClear: true }, { fetcher: "service" }])
    for (const selection of [setup, returned])
      assert.throws(() => hostServices({ ...input, songEngagement: { ...request, ...change } }, [], selection));
  const prizes = await hostServicesFixture(communityId, [...features]);
  assert.equal(hostServices(prizes, features, setup).songEngagement, undefined);
  const selected = { ...prizes, songEngagement: request };
  assert.throws(() => hostServices(selected, features));
  assert.throws(() => hostServices(selected, features, { ...returned, rewardsProgramId: h("0") }), /invalid_bytes32/);
  assert.throws(() => hostServices({ ...selected, rewards: { ...prizes.rewards, veryAppId: "" } }, features, returned),
    /host_setup_song_engagement_invalid/);
});

// A shared app could accept the other purpose's proof, skip confirmation,
// reuse stale challenges, or lose the store admission after enrollment.
test("one offline app keeps prize verification and discussion enrollment independent", { timeout: 180_000 }, async t => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const prize = await manualRewardsFixture();
  t.after(prize.dispose);
  const { db, env, configuration, fetch: call } = f.application;
  const { communityId } = configuration();
  const poster = await f.login();
  await f.publish(poster);
  const { posts } = await (await call("/api/feed")).json() as { posts: { manifest: { postId: string } }[] };
  const path = "/api/posts/" + posts[0].manifest.postId + "/engagement";
  for (const file of ["0019_community_profiles.sql", "0033_song_engagement.sql"]) {
    const schema = await readFile(`apps/community-wizard/infra/migrations/${file}`, "utf8");
    await db.batch(schema.split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }
  const read = async () => {
    const response = await call(path, { headers: { cookie: poster.cookie } });
    assert.equal(response.status, 200);
    return await response.json() as { viewer: { access: string; authorId: string } };
  };
  const comment = { communityId, authorId: (await read()).viewer.authorId, requestId: crypto.randomUUID(),
    kind: "comment", parentId: null, body: "first" };
  const send = (extra: object = {}) => poster.write(path, "POST", JSON.stringify({ ...comment, ...extra }),
    { "content-type": "application/json" });
  const open = () => send({ verification: "open" });
  const poll = () => send({ verification: "poll" });
  const song = songEngagementScope(communityId);
  const reward = rewardProgramScope(prize.store.program).externalNullifier;
  assert.notEqual(song, reward);
  const services = await hostServicesFixture(communityId, [...features]);
  const profile = hostServices({ ...services, songEngagement: request }, features, setup).songEngagement!;
  assert.equal(profile.scope, song);
  const installed: typeof env & { SONG_ENGAGEMENT_PROFILE_JSON?: string } = env;
  installed.SONG_ENGAGEMENT_PROFILE_JSON = JSON.stringify(profile);
  env.REWARDS_PROFILE_JSON = JSON.stringify(prize.store.profile);
  assert.equal((await open()).status, 503);

  // Simulate only the remote bridge and hosted proof verdict. Each synthetic
  // answer uses the destination's own challenge, envelope key and expiry.
  let envelope: unknown, response: unknown, opens = 0, verifies = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route.endsWith("/sessions")) {
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline-" + ++opens });
    }
    if (route.endsWith("/session/offline-" + opens)) return Response.json({ status: "completed", response });
    assert.ok(route.endsWith("/verify"));
    verifies++;
    return Response.json({ status: "valid" });
  };
  const challenges = new Set<string>();
  function answer(launch: string, destination: string, source: string) {
    const key = Buffer.from(new URL(launch).searchParams.get("key")!, "base64");
    const message = JSON.parse(decrypt(envelope, key));
    assert.equal(message.appId, request.veryAppId);
    const { options } = JSON.parse(message.idpQuery);
    assert.equal(options.externalNullifier, destination);
    assert.ok(!challenges.has(options.pseudonym));
    challenges.add(options.pseudonym);
    const proof = JSON.parse(proofFixture(source, options.pseudonym));
    proof.publicSignals[5] = options.expiredAtLowerBound;
    response = encrypt(JSON.stringify(proof), key);
  }

  let current = true, revocations = true, clear = true;
  const binding = { communityId, appId: request.veryAppId, purpose: "song-engagement", scope: song,
    fetcher, enabled: () => true, membership: { database: db, current: () => current },
    registration: { revocationsCurrent: () => revocations, restoreClear: () => clear } };
  for (const change of [{ enabled: undefined }, { enabled: () => false }, { membership: undefined }, { membership: { ...binding.membership, database: prize.db } },
    { registration: undefined }, { registration: { restoreClear: () => true } }, { fetcher: undefined },
    { registration: { revocationsCurrent: () => true } }, { scope: reward }, { appId: "other" }]) {
    Object.assign(env, { SONG_ENGAGEMENT_VERY: { ...binding, ...change } });
    assert.equal((await open()).status, 503);
  }
  for (const change of [{ requested: false }, { purpose: "prize" }, { communityId: h("b") }, { scope: reward },
    { rewardsScope: song }, { rewardsAppId: "different" }, { enabled: true }, { current: true }]) {
    env.SONG_ENGAGEMENT_VERY = { ...binding };
    installed.SONG_ENGAGEMENT_PROFILE_JSON = JSON.stringify({ ...profile, ...change });
    assert.equal((await open()).status, 503);
  }
  installed.SONG_ENGAGEMENT_PROFILE_JSON = JSON.stringify(profile);
  delete env.REWARDS_PROFILE_JSON;
  env.SONG_ENGAGEMENT_VERY = { ...binding };
  assert.equal((await open()).status, 503);
  const alone = await hostServicesFixture(communityId, []);
  installed.SONG_ENGAGEMENT_PROFILE_JSON = JSON.stringify(hostServices({ ...alone, songEngagement: request }, [], setup).songEngagement);
  env.SONG_ENGAGEMENT_VERY = { ...binding };
  assert.equal((await read()).viewer.access, "verify");
  env.REWARDS_PROFILE_JSON = JSON.stringify(prize.store.profile);
  assert.equal((await open()).status, 503);
  delete env.REWARDS_PROFILE_JSON;
  assert.equal((await open()).status, 503);
  env.REWARDS_PROFILE_JSON = JSON.stringify(prize.store.profile);
  env.SONG_ENGAGEMENT_VERY = { ...binding };
  delete installed.SONG_ENGAGEMENT_PROFILE_JSON;
  assert.equal((await open()).status, 503);
  installed.SONG_ENGAGEMENT_PROFILE_JSON = JSON.stringify(profile);
  env.SONG_ENGAGEMENT_VERY = binding;
  assert.equal(opens, 0);

  const claims = new RewardClaims(prize.store, rewardVeryProvider(fetcher), prize.now);
  const [account] = prize.principals;
  await prize.settle("offer_0001", "1");
  const checkPrize = async (scope: string) => {
    const intent = await claims.intent(account);
    assert.ok(intent.launch_url);
    answer(intent.launch_url, reward, scope);
    return (await claims.readIntent(account, intent.intent_id)).state;
  };
  const checkSong = async (scope: string) => {
    const launch = await open();
    assert.equal(launch.status, 200);
    answer((await launch.json() as { launchUrl: string }).launchUrl, song, scope);
    return (await poll()).status;
  };
  const effects = () => db.prepare(`SELECT (SELECT count(*) FROM song_commands) receipts,
    (SELECT count(*) FROM song_memberships) members, (SELECT count(*) FROM song_comments) comments,
    (SELECT count(*) FROM song_participants) participants`).first();
  assert.equal(await checkPrize(song), "expired");
  assert.equal(await checkSong(reward), 403);
  assert.equal(verifies, 0);
  assert.equal((await send()).status, 403);
  assert.deepEqual(await effects(), { receipts: 0, members: 0, comments: 0, participants: 0 });
  assert.equal(await prize.db.prepare("SELECT count(*) AS n FROM reward_subjects").first("n"), 0);
  const [credit] = await prize.store.credits(account.accountId);
  assert.equal((await claims.claim(account, credit.credit_id)).outcome, "verification_missing");

  assert.equal(await checkPrize(reward), "verified");
  assert.equal((await send()).status, 403);
  assert.equal(await checkSong(song), 200);
  assert.equal((await send()).status, 403);
  assert.equal((await read()).viewer.access, "verified");
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal((await send({ requestId: crypto.randomUUID(), body: "second" })).status, 200);
  assert.deepEqual(await effects(), { receipts: 2, members: 1, comments: 2, participants: 1 });
  assert.deepEqual([opens, challenges.size, verifies], [4, 4, 2]);

  for (const guard of ["custody", "revocations", "restore"]) {
    current = guard !== "custody";
    revocations = guard !== "revocations";
    clear = guard !== "restore";
    assert.equal((await send()).status, 503);
    current = revocations = clear = true;
    assert.equal((await send()).status, 503);
    env.SONG_ENGAGEMENT_VERY = { ...binding };
    assert.equal((await send()).status, 200);
  }
  delete installed.SONG_ENGAGEMENT_PROFILE_JSON;
  assert.equal((await send()).status, 503);
  installed.SONG_ENGAGEMENT_PROFILE_JSON = JSON.stringify(profile);
  assert.equal((await send()).status, 503);
  env.SONG_ENGAGEMENT_VERY = { ...binding, registration: { ...binding.registration,
    restoreClear: () => { throw Error("uncertain"); } } };
  assert.equal((await send()).status, 503);
  env.SONG_ENGAGEMENT_VERY = { ...binding };
  await db.prepare("UPDATE song_memberships SET active=0").run();
  assert.equal((await open()).status, 403);
  assert.equal((await send()).status, 403);
  assert.equal(opens, 4);
});
