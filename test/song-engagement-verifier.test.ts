import assert from "node:assert/strict";
import test from "node:test";
import { rewardProgramScope } from "../packages/rewards/validation.ts";
import { decrypt, encrypt } from "../packages/rewards/very-transport.ts";
import { songEngagementVerifier, type SongServeAdmission } from "../services/song-engagement-verifier.ts";
import { membershipStore, songEngagementScope } from "../services/song-verification.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import { proofFixture } from "./very-fixture.ts";

const communityId = "0x" + "ab".repeat(32), purpose = "song-engagement";
const scope = songEngagementScope(communityId), appId = rewardTestProfile.veryAppId;
const prize = rewardProgramScope(rewardTestProfile.programId).externalNullifier;
const profile = { schema: "pirate.song-engagement/1", requested: true, communityId, purpose,
  scope, appId, rewardsScope: prize, rewardsAppId: appId };
const command = { communityId, purpose, accountId: "member", sessionHash: "session",
  postId: "post", action: "vote", command: "up" } as const;
const signal = new AbortController().signal, confirm = async () => {};
const open = "POST https://bridge.very.org/api/v1/sessions";
const poll = "GET https://bridge.very.org/api/v1/session/offline";
const verify = "POST https://verify.very.org/api/v1/verify";

// Only identity is used for the store. No database, device or network runs here.
function fixture() {
  const env = { DB: {} as D1Database, SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify(profile),
    REWARDS_PROFILE_JSON: JSON.stringify(rewardTestProfile) };
  const calls: string[] = [];
  let envelope: unknown, response: unknown;
  const state = { current: true, enabled: true, revocationsCurrent: true, restoreClear: true,
    expireAt: "", verdict: "valid" };
  const fetcher: typeof fetch = async (url, init) => {
    const route = init?.method + " " + String(url);
    calls.push(route);
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.credentials, "omit");
    assert.deepEqual([...new Headers(init?.headers).keys()].sort(),
      route === poll ? ["accept"] : ["accept", "content-type"]);
    if (route === state.expireAt) state.current = false;
    if (route === open) {
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline" });
    }
    if (route === poll) return Response.json({ status: "completed", response });
    assert.equal(route, verify);
    return Response.json({ status: state.verdict });
  };
  const admission: SongServeAdmission = Object.freeze({
    mode: "serve", installationId: "fixture", bootId: "a".repeat(64), generation: 1,
    database: env.DB, communityId, purpose, scope, appId, fetcher,
    current: () => state.current, enabled: () => state.enabled,
    revocationsCurrent: () => state.revocationsCurrent, restoreClear: () => state.restoreClear,
  });
  function answer(launch: string, source = scope) {
    const key = Buffer.from(new URL(launch).searchParams.get("key")!, "base64");
    const request = JSON.parse(decrypt(envelope, key));
    assert.equal(request.appId, appId);
    const { options } = JSON.parse(request.idpQuery);
    assert.equal(options.externalNullifier, scope);
    const proof = JSON.parse(proofFixture(source, options.pseudonym));
    proof.publicSignals[5] = options.expiredAtLowerBound;
    response = encrypt(JSON.stringify(proof), key);
  }
  return { env, admission, calls, state, answer };
}

test("setup, fixtures and incomplete or mismatched serve admission stay inert", () => {
  const { env, admission, calls } = fixture();
  assert.equal(songEngagementVerifier(env, undefined), undefined);
  for (const change of [{ mode: "initialize" }, { bootId: "" }, { generation: 0 }, { installationId: "" },
    { database: {} }, { communityId: "0x" + "cd".repeat(32) }, { scope: prize }, { purpose: "prize" },
    { appId: "other" }, { current: undefined }, { enabled: () => 1 }, { fetcher: undefined },
    { revocationsCurrent: () => false }, { restoreClear: () => { throw Error(); } }]) {
    const invalid = Object.freeze({ ...admission, ...change }) as SongServeAdmission;
    assert.equal(songEngagementVerifier(env, invalid), undefined);
  }
  for (const change of [{ SONG_ENGAGEMENT: async () => null }, { SONG_ENGAGEMENT_VERY: admission },
    { SONG_ENGAGEMENT_PROFILE_JSON: undefined }, { REWARDS_PROFILE_JSON: undefined },
    { SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify({ ...profile, requested: false }) },
    { SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify({ ...profile, rewardsScope: scope }) }])
    assert.equal(songEngagementVerifier({ ...env, ...change }, Object.freeze({ ...admission })), undefined);
  assert.deepEqual(calls, []);
});

test("request copies preserve the admitted discussion command and retire its grant on uncertainty", async () => {
  const { env, admission, calls, state, answer } = fixture();
  const check = songEngagementVerifier(env, admission)!;
  assert.equal(membershipStore(check)?.database, env.DB);
  assert.deepEqual(calls, []);
  const launch = await check.interact!(command, "open", signal, confirm);
  answer(launch.launchUrl!);
  const copy = songEngagementVerifier({ ...env }, admission)!;
  assert.equal((await copy.interact!(command, "poll", signal, confirm)).state, "complete");
  assert.deepEqual(calls, [open, poll, verify]);
  assert.equal(await copy(command, signal), null);
  const read = await copy({ ...command, action: "read" }, signal);
  read!.readBack!();
  const grant = await copy(command, signal);
  assert.equal(grant?.current?.(), true);
  state.revocationsCurrent = false;
  assert.equal(grant?.current?.(), false);
  state.revocationsCurrent = true;
  assert.equal(songEngagementVerifier(env, admission), undefined);
  assert.equal(grant?.current?.(), false);
});

test("replacement, omission, changed policy and store swaps cannot revive a pending launch", async () => {
  for (const kind of ["boot", "missing", "profile", "prize", "store"]) {
    const { env, admission, calls } = fixture();
    const check = songEngagementVerifier(env, admission)!;
    await check.interact!(command, "open", signal, confirm);
    if (kind === "boot") {
      const next = songEngagementVerifier(env, Object.freeze({ ...admission, bootId: "b".repeat(64) }))!;
      await assert.rejects(next.interact!(command, "poll", signal, confirm), /verification_changed/);
    } else {
      const change = kind === "store" ? { DB: {} as D1Database } :
        kind === "profile" ? { SONG_ENGAGEMENT_PROFILE_JSON: env.SONG_ENGAGEMENT_PROFILE_JSON + " " } :
        kind === "prize" ? { REWARDS_PROFILE_JSON: env.REWARDS_PROFILE_JSON + " " } : {};
      assert.equal(songEngagementVerifier({ ...env, ...change }, kind === "missing" ? undefined : admission), undefined);
    }
    assert.equal(check.available!(communityId), false);
    assert.equal(songEngagementVerifier(env, admission), undefined);
    assert.deepEqual(calls, [open]);
  }
});

test("a shared app rejects prize proofs, negative verdicts and custody loss between requests", async () => {
  for (const kind of ["prize", "invalid", poll, verify]) {
    const { env, admission, calls, answer, state } = fixture();
    state.expireAt = kind;
    if (kind === "invalid") state.verdict = "invalid";
    const check = songEngagementVerifier(env, admission)!;
    const launch = await check.interact!(command, "open", signal, confirm);
    answer(launch.launchUrl!, kind === "prize" ? prize : scope);
    await assert.rejects(check.interact!(command, "poll", signal, confirm), /verification_unavailable/);
    assert.deepEqual(calls, kind === "prize" || kind === poll ? [open, poll] : [open, poll, verify]);
    assert.equal(await check({ ...command, action: "read" }, signal), null);
    if (kind === poll || kind === verify) {
      state.current = true;
      assert.equal(check.available!(communityId), false);
    }
  }
});

test("discussion alone requires live enablement and restore clearance before opening", async () => {
  for (const guard of ["enabled", "restoreClear"] as const) {
    const { env, admission, calls, state } = fixture();
    const alone = { DB: env.DB, SONG_ENGAGEMENT_PROFILE_JSON:
      JSON.stringify({ ...profile, rewardsAppId: null, rewardsScope: null }) };
    const check = songEngagementVerifier(alone, admission)!;
    state[guard] = false;
    await assert.rejects(check.interact!(command, "open", signal, confirm), /verification_unavailable/);
    state[guard] = true;
    assert.equal(songEngagementVerifier(alone, admission), undefined);
    assert.deepEqual(calls, []);
  }
});
