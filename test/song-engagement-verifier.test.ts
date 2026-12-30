import assert from "node:assert/strict";
import test from "node:test";
import { CommunityError } from "../packages/community/common.ts";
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
    expireAt: "", verdict: "valid", status: "completed", fault: undefined as undefined | ((route: string) => void | Response) };
  const fetcher: typeof fetch = async (url, init) => {
    const route = init?.method + " " + String(url);
    calls.push(route);
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.credentials, "omit");
    assert.deepEqual([...new Headers(init?.headers).keys()].sort(),
      route === poll ? ["accept"] : ["accept", "content-type"]);
    if (route === state.expireAt) state.current = false;
    const fault = state.fault?.(route);
    if (fault) return fault;
    if (route === open) {
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline" });
    }
    if (route === poll) return Response.json({ status: state.status, response });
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
    await assert.rejects(check.interact!(command, "poll", signal, confirm),
      kind === "prize" || kind === "invalid" ? /verification_refused/ : /verification_unavailable/);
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

test("a scan outlives failed and lost questions, and ends with its own fifteen minutes", async () => {
  const { env, admission, calls, state, answer } = fixture();
  let time = 1_800_000_000_000;
  const start = time, check = songEngagementVerifier(env, admission, () => time)!;
  const ask = (from = signal, authority = confirm) => check.interact!(command, "poll", from, authority);
  answer((await check.interact!(command, "open", signal, confirm)).launchUrl!);

  // The provider, its verifier, the network and our own authority read fail in turn.
  const faults = [
    (route: string) => route === poll ? new Response("", { status: 502 }) : undefined,
    (route: string) => { if (route === poll) throw new TypeError("network"); },
    (route: string) => route === verify ? new Response("", { status: 503 }) : undefined,
  ];
  for (const fault of faults) {
    state.fault = fault;
    await assert.rejects(ask(), /verification_unavailable/);
    time += 60_000;
  }
  state.fault = undefined;
  // Recorded real-bridge stand-in: GET /session/<id> returns {"status":"initialized"} while open.
  state.status = "initialized";
  assert.deepEqual(await ask(), { state: "pending" });
  state.status = "pending";
  assert.deepEqual(await ask(), { state: "pending" });
  // A phone that switches apps drops its question. The answer to it still counts.
  state.status = "completed";
  const left = new AbortController();
  state.fault = route => { if (route === verify) left.abort(); };
  await assert.rejects(ask(left.signal), /request_cancelled/);
  state.fault = undefined;
  const asked = calls.length;
  const slow = async () => { throw new CommunityError("community_authority_unavailable", 503); };
  await assert.rejects(ask(signal, slow), /community_authority_unavailable/);
  time = start + 899_999;
  assert.deepEqual(await ask(), { state: "complete" });
  assert.equal(calls.length, asked, "a proved scan is not asked for again");
  assert.equal((await check({ ...command, action: "read" }, signal))?.expiresAt, start + 900_000);
  assert.equal(await check({ ...command, accountId: "other" }, signal), null);
  time = start + 900_000;
  assert.equal(await check({ ...command, action: "read" }, signal), null);
  await assert.rejects(ask(), /verification_changed/);

  // Nor does an unanswered one last longer.
  await check.interact!(command, "open", signal, confirm);
  time += 900_000;
  await assert.rejects(ask(), /verification_changed/);
});

test("bridge 404, 410, expired, and timeout end the scan at once with verification_changed", async () => {
  for (const kind of [404, 410, "expired", "timeout"] as const) {
    const { env, admission, state } = fixture();
    const check = songEngagementVerifier(env, admission)!;
    await check.interact!(command, "open", signal, confirm);
    if (typeof kind === "number")
      state.fault = route => route === poll ? new Response("", { status: kind }) : undefined;
    else state.status = kind;
    await assert.rejects(check.interact!(command, "poll", signal, confirm), /verification_changed/);
    // The ended operation is cleared immediately.
    state.fault = undefined;
    state.status = "initialized";
    await assert.rejects(check.interact!(command, "poll", signal, confirm), /verification_changed/);
  }
});

test("server 256-entry cap evicts expired then oldest idle scan without touching opening, confirming, or proved checks", async () => {
  const { env, admission, state, answer } = fixture();
  let time = 1_800_000_000_000;
  const check = songEngagementVerifier(env, admission, () => time)!;
  state.status = "initialized";
  const acct = (n: number) => ({ ...command, accountId: "member-" + n });

  // Slot 0: proved and not yet used — must never be evicted.
  const provedLaunch = await check.interact!(acct(0), "open", signal, confirm);
  answer(provedLaunch.launchUrl!);
  state.status = "completed";
  assert.deepEqual(await check.interact!(acct(0), "poll", signal, confirm), { state: "complete" });
  state.status = "initialized";

  // Slot 1: currently inside confirm() — must never be evicted.
  let releaseConfirm!: () => void;
  const confirming = new Promise<void>(resolve => { releaseConfirm = resolve; });
  const pendingConfirm = check.interact!(acct(1), "open", signal, () => confirming);

  // Slots 2..255: idle pending scans (slot 2 is the oldest idle scan).
  for (let i = 2; i < 256; i++) await check.interact!(acct(i), "open", signal, confirm);

  // Opening slot 256 evicts oldest idle (slot 2), never refusing and never touching slot 0 (proved) or slot 1 (confirming).
  await check.interact!(acct(256), "open", signal, confirm);
  await assert.rejects(check.interact!(acct(2), "poll", signal, confirm), /verification_changed/);
  assert.deepEqual(await check.interact!(acct(3), "poll", signal, confirm), { state: "pending" });
  assert.deepEqual(await check.interact!(acct(256), "poll", signal, confirm), { state: "pending" });
  assert.notEqual(await check({ ...acct(0), action: "read" }, signal), null);

  // Slot 1's confirm() completes cleanly because it was never evicted.
  releaseConfirm();
  assert.equal((await pendingConfirm).state, "pending");

  // Expired entries are evicted before idle live ones.
  time += 900_000;
  await check.interact!(acct(257), "open", signal, confirm);
  assert.deepEqual(await check.interact!(acct(257), "poll", signal, confirm), { state: "pending" });

  // Disabling clears all entries and timers cleanly.
  state.enabled = false;
  assert.equal(check.available!(communityId), false);
});

test("finished check retires on use, overwriting clears timer, same-account open waits, and 256 protected checks never refuse", async () => {
  const { env, admission, state, answer } = fixture();
  let time = 1_800_000_000_000;
  const check = songEngagementVerifier(env, admission, () => time)!;
  state.status = "initialized";
  const acct = (n: number, extra: { postId?: string; command?: string; sessionHash?: string } = {}) =>
    ({ ...command, accountId: "member-" + n, ...extra });

  // 1. Overwriting a completed slot clears the prior timer instead of leaking it.
  const origClear = globalThis.clearTimeout;
  let cleared = 0;
  globalThis.clearTimeout = ((...args: Parameters<typeof clearTimeout>) => {
    if (args[0] !== undefined) cleared++;
    return origClear(...args);
  }) as typeof clearTimeout;
  try {
    const firstLaunch = await check.interact!(acct(900), "open", signal, confirm);
    answer(firstLaunch.launchUrl!);
    state.status = "completed";
    assert.deepEqual(await check.interact!(acct(900), "poll", signal, confirm), { state: "complete" });
    state.status = "initialized";
    const beforeOverwrite = cleared;
    await check.interact!(acct(900, { command: "down" }), "open", signal, confirm);
    assert.ok(cleared > beforeOverwrite, "overwriting a completed slot must clear its timer");
  } finally {
    globalThis.clearTimeout = origClear;
  }

  // 2. An opening or confirming unproved check of the same account is never thrown out by a second open; the second waits.
  let releaseConfirm!: () => void;
  const holdConfirm = new Promise<void>(resolve => { releaseConfirm = resolve; });
  const slowLaunch = await check.interact!(acct(901, { postId: "post-a" }), "open", signal, confirm);
  answer(slowLaunch.launchUrl!);
  state.status = "completed";
  let secondResolved = false;
  const confirmingPoll = check.interact!(acct(901, { postId: "post-a" }), "poll", signal, () => holdConfirm);
  const secondOpen = check.interact!(acct(901, { postId: "post-b", command: "down" }), "open", signal, confirm)
    .then(result => { secondResolved = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(secondResolved, false, "second open for same account must wait while first is confirming");
  releaseConfirm();
  assert.deepEqual(await confirmingPoll, { state: "complete" });
  assert.equal((await secondOpen).state, "pending");
  // The completed check on post-a stays intact and is removed immediately once consumed.
  const readGrant = await check({ ...acct(901, { postId: "post-a" }), action: "read" }, signal);
  assert.ok(readGrant);
  readGrant.readBack!();
  const writeGrant = await check(acct(901, { postId: "post-a" }), signal);
  assert.ok(writeGrant);
  assert.equal(writeGrant.current!(), true);
  writeGrant.consumed!();
  assert.equal(writeGrant.current!(), true, "in-flight concurrent retry stays valid until revoked or expired");
  assert.equal(await check({ ...acct(901, { postId: "post-a" }), action: "read" }, signal), null, "finished check is gone once consumed");
  state.status = "initialized";

  // 3. Filling all 256 slots with proved-unused checks never refuses member 257 with 503.
  const usedGrants: NonNullable<Awaited<ReturnType<typeof check>>>[] = [];
  for (let i = 0; i < 256; i++) {
    const l = await check.interact!(acct(i), "open", signal, confirm);
    answer(l.launchUrl!);
    state.status = "completed";
    assert.deepEqual(await check.interact!(acct(i), "poll", signal, confirm), { state: "complete" });
    state.status = "initialized";
  }
  const overflow = await check.interact!(acct(256), "open", signal, confirm);
  assert.equal(overflow.state, "pending");
  // None of the 256 proved-unused checks was evicted; consuming them removes them immediately.
  for (let i = 0; i < 256; i++) {
    const r = await check({ ...acct(i), action: "read" }, signal);
    assert.ok(r, `proved check ${i} must survive`);
    r.readBack!();
    const w = await check(acct(i), signal);
    assert.ok(w);
    usedGrants.push(w);
    w.consumed!();
    assert.equal(await check({ ...acct(i), action: "read" }, signal), null);
  }
  assert.equal(usedGrants.length, 256);
  state.enabled = false;
  assert.equal(check.available!(communityId), false);
});

test("a refusal by the provider ends the scan", async () => {
  for (const refusal of ["error", "verdict"]) {
    const { env, admission, state, answer } = fixture();
    const check = songEngagementVerifier(env, admission)!;
    answer((await check.interact!(command, "open", signal, confirm)).launchUrl!);
    if (refusal === "error") state.status = "error";
    else state.verdict = "invalid";
    await assert.rejects(check.interact!(command, "poll", signal, confirm), /verification_refused/);
    Object.assign(state, { status: "completed", verdict: "valid" });
    await assert.rejects(check.interact!(command, "poll", signal, confirm), /verification_changed/);
  }
});

test("a member holds one open scan, whatever the song or the session", async () => {
  const { env, admission, state } = fixture();
  const check = songEngagementVerifier(env, admission)!;
  state.status = "pending";
  const step = (scope: Partial<typeof command> | object, verification: "open" | "poll") =>
    check.interact!({ ...command, ...scope }, verification, signal, confirm);
  const other = { accountId: "other" };
  await step(other, "open");
  let last: object = {};
  await step(last, "open");
  for (const next of [{ postId: "second" }, { sessionHash: "phone" }, { postId: "third", sessionHash: "phone" }]) {
    await step(next, "open");
    await assert.rejects(step(last, "poll"), /verification_changed/);
    assert.deepEqual(await step(next, "poll"), { state: "pending" });
    last = next;
  }
  assert.deepEqual(await step(other, "poll"), { state: "pending" });
});
