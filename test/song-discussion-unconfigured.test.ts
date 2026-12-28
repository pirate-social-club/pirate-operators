import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostServices } from "../deploy/linux/web2-host-compose.ts";
import { createInstalledLinuxCommunity, type LinuxCommunityEnv } from "../services/linux-community.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";
import { plansFolder, returnFiles, returnPermit } from "./fixtures/return-files.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";

// The page hides votes and comments only when the installed server says that the
// route is absent. That answer can fail by: staying 200 on a site that never asked
// for discussion or turned it off; hiding a profile that is not exactly the disabled
// one from setup; missing the headers a named page needs; depending on the account
// or the song; hiding a requested discussion that is only refused at the moment, or
// held after a return; calling comments held, or offering to start them, on a returned
// site that never had them; or weakening the refusal of a write.
test("only a site without discussion, or with it turned off, answers that the route is absent", { timeout: 180_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "no-discussion-"));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    // The fixture writes the final HTTP status into the trace directory on close.
    try { await close?.(); } finally { await rm(root, { recursive: true, force: true }); }
  });
  const f = await web2FirstSongFixture({ http: true, localStorage: true, nativeOriginal: true, discussionRenewal: true,
    authorizationVersion: 2, evidenceDirectory: join(root, "trace") });
  close = f.close;
  const { env, db, deployment, configuration } = f.application, { communityId } = configuration();
  const account = await f.login();
  const { post } = await f.assertPublicSong(await f.publish(account));
  const { postId } = post.manifest;

  // Simulated plans disk. The entry, the signed original, the store and the chain reads are real.
  const files = new Map<string, number>();
  const plans = { async fetch(input: string) {
    return new Response("{}", { status: files.get(new URL(input).pathname.slice(1)) ?? 404 });
  } } as unknown as Fetcher;
  const never = { ...env, UPGRADE_HOLD: plans } as LinuxCommunityEnv;
  assert(!("SONG_ENGAGEMENT_PROFILE_JSON" in never));
  const identity = { schema: "pirate.song-engagement/1", purpose: "song-engagement", communityId,
    appId: "offline-song", scope: songEngagementScope(communityId) };
  // The profile text comes from the real setup code, not from this test.
  const off = hostServices({ ...await hostServicesFixture(communityId, []),
    songEngagement: { enabled: false, veryAppId: identity.appId } }, []).songEngagement!;
  const turnedOff: LinuxCommunityEnv = { ...never, SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify(off) };
  const besidePrizes = { ...turnedOff, REWARDS_PROFILE_JSON: JSON.stringify(rewardTestProfile) };
  const unselected = [never, turnedOff];
  const requested = JSON.stringify({ ...identity, requested: true, rewardsAppId: null, rewardsScope: null });
  const send = (bindings: LinuxCommunityEnv, path: string, init?: RequestInit) =>
    createInstalledLinuxCommunity().fetch(new Request(deployment.origin + path, init), { ...bindings });
  const guestPath = (id = postId) => "/api/public/posts/" + id + "/engagement";
  const memberPath = "/api/posts/" + postId + "/engagement";
  const member = { headers: { cookie: account.cookie } };
  const reads: [string, RequestInit?][] = [
    [guestPath()], [guestPath() + "?view=vote"], [guestPath() + "?cursor=" + "a".repeat(64)],
    [memberPath, member], [memberPath + "?view=vote", member],
  ];
  const absent = async (bindings: LinuxCommunityEnv, path: string, init?: RequestInit) => {
    const answer = await send(bindings, path, init);
    assert.equal(answer.status, 404, path);
    assert.equal(answer.headers.get("cache-control"), "no-store");
    if (path.startsWith("/api/public/")) assert.equal(answer.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await answer.json(), { error: "not_found" });
  };
  const view = async (bindings: LinuxCommunityEnv, path: string, init?: RequestInit) => {
    const answer = await send(bindings, path, init);
    assert.equal(answer.status, 200, await answer.clone().text());
    return await answer.json() as { viewer: { authorId: string; access: string } | null; participation?: boolean;
      commentCount: number; comments: { body: string }[] };
  };
  const refused = async (answer: Response, error: string, status: number) => {
    assert.equal(answer.status, status);
    assert.equal((await answer.json() as { error: string }).error, error);
  };
  const { authorId } = (await view({ ...never, SONG_ENGAGEMENT_PROFILE_JSON: requested }, memberPath, member)).viewer!;
  const write = (bindings: LinuxCommunityEnv, action: object, csrf = account.session.csrf) => send(bindings, memberPath, { method: "POST",
    headers: { cookie: account.cookie, origin: deployment.origin, "x-csrf-token": csrf, "content-type": "application/json" },
    body: JSON.stringify({ communityId, authorId, requestId: crypto.randomUUID(), ...action }) });
  const vote = { kind: "vote", vote: "up", commentId: null, version: 0 };
  const comment = { kind: "comment", body: "Never saved", parentId: null };
  const unavailable = "verification_unavailable";

  for (const migrated of [false, true]) {
    if (migrated) for (const name of ["0019_community_profiles.sql", "0033_song_engagement.sql"]) {
      const sql = await readFile(join("apps/community-wizard/infra/migrations", name), "utf8");
      await db.batch(sql.replace(/^--.*$/gm, "").split(";").map(part => part.trim()).filter(Boolean).map(part => db.prepare(part)));
    }
    for (const bindings of unselected) {
      for (const [path, init] of reads) await absent(bindings, path, init);
      // Neither a missing session nor an unknown song changes the answer.
      await absent(bindings, memberPath);
      await absent(bindings, guestPath("0x" + "9".repeat(64)));
      for (const action of [vote, comment, { ...vote, verification: "open" }])
        await refused(await write(bindings, action), unavailable, 503);
      assert.equal((await write(bindings, vote, "wrong")).status, 403);
    }
  }
  for (const [path, init] of [reads[0]!, reads[3]!]) await absent(besidePrizes, path, init);
  assert.equal(await db.prepare(`SELECT (SELECT count(*) FROM song_commands) + (SELECT count(*) FROM song_participants) +
    (SELECT count(*) FROM song_votes) + (SELECT count(*) FROM song_comments) AS n`).first("n"), 0);

  // Setup gives a returned site the choice of the lost one. So this site never had
  // comments: a return holds none back, whatever its files say or whether they can be read.
  for (const name of ["web2-return-hold.json", "web2-return.json"]) for (const status of [200, 503]) {
    files.set(name, status);
    for (const bindings of unselected) for (const [path, init] of [reads[0]!, reads[1]!, reads[3]!])
      await absent(bindings, path, init);
    files.delete(name);
  }
  const hold = { schema: "pirate.community-return-hold/1" as const, copySha256: "a".repeat(64), returnId: "b".repeat(64),
    copiedAt: "2026-12-28T03:00:00.000Z" };
  const returned = (bindings: LinuxCommunityEnv, plans = returnFiles(hold)) =>
    ({ ...bindings, UPGRADE_HOLD: plansFolder(plans) }) as LinuxCommunityEnv;
  const owner = await f.login("controller"), operatorPath = "/api/operator/return";
  const settings = async (bindings: LinuxCommunityEnv, work?: string) => {
    const answer = await send(bindings, operatorPath + (work ? "/release" : ""), work ? { method: "POST", body: JSON.stringify({ work }),
      headers: { cookie: owner.cookie, origin: deployment.origin, "x-csrf-token": owner.session.csrf, "content-type": "application/json" } }
      : { headers: { cookie: owner.cookie } });
    return [answer.status, await answer.json()];
  };
  for (const bindings of unselected) {
    // The right record, a lost one and the one of another copy.
    for (const plans of [returnFiles(hold), returnFiles(undefined, returnPermit(hold)),
      returnFiles({ ...hold, copySha256: "d".repeat(64) }, returnPermit(hold))]) {
      for (const [path, init] of reads) await absent(returned(bindings, plans), path, init);
      assert.equal((await write(returned(bindings, plans), vote)).status, 503);
    }
    assert.deepEqual(await settings(returned(bindings)), [200, { held: ["broadcasts", "payouts", "drawings"], drawings: [] }]);
    assert.deepEqual(await settings(returned(bindings), "comments"), [400, { error: "invalid_return_release" }]);
  }
  // With comments the same return holds them, and says so.
  const chosen = returned({ ...never, SONG_ENGAGEMENT_PROFILE_JSON: requested });
  await refused(await send(chosen, guestPath()), "song_discussion_temporarily_unavailable", 503);
  assert.deepEqual(await settings(chosen), [200,
    { held: ["broadcasts", "comments", "payouts", "drawings"], drawings: [], copiedAt: hold.copiedAt }]);
  for (const { UPGRADE_HOLD: _, ...unbound } of unselected) {
    assert.equal((await view(unbound, guestPath())).viewer, null);
    assert.equal((await view(unbound, memberPath, member)).viewer?.access, "unavailable");
  }

  // Asked for but not admitted now, or settings that cannot be trusted to say that
  // discussion is off: the saved thread stays readable and offers nothing.
  await db.prepare(`INSERT INTO song_comments(id,community_id,post_id,account_id,created_at,body)
    SELECT ?,?,?,account_id,?,'Kept' FROM community_accounts WHERE author_id=?`)
    .bind("c".repeat(64), communityId, postId, Date.now(), authorId).run();
  const outage = { fetch: async () => { throw Error("launcher offline"); } } as unknown as Fetcher;
  const { appId: _app, ...withoutApp } = off, other = h("b");
  const nearMisses: unknown[] = [
    { ...off, enabled: true }, { ...off, enabled: 0 }, { ...off, enabled: "false" }, { ...off, requested: false },
    { ...off, schema: "pirate.song-engagement/2" }, { ...off, purpose: "rewards" }, withoutApp,
    { ...off, appId: "" }, { ...off, appId: "bad id" }, { ...off, communityId: other },
    { ...off, communityId: other, scope: songEngagementScope(other) }, { ...off, scope: songEngagementScope(other) },
    { ...off, scope: Number(off.scope) }, [off], null,
  ];
  const configured: Partial<LinuxCommunityEnv>[] = [
    { SONG_ENGAGEMENT_PROFILE_JSON: requested },
    { SONG_ENGAGEMENT_PROFILE_JSON: requested, NATIVE_DISCUSSION_JSON: "{}", DISCUSSION_LAUNCH: outage },
    ...nearMisses.map(row => ({ SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify(row) })),
    { SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify(off).slice(0, -1) },
    // Setup refuses one app for both purposes, and a damaged prize profile proves nothing.
    ...[JSON.stringify({ ...rewardTestProfile, veryAppId: off.appId }), "{}"].map(REWARDS_PROFILE_JSON =>
      ({ SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify(off), REWARDS_PROFILE_JSON })),
    { SONG_ENGAGEMENT_PROFILE_JSON: "" },
    { SONG_ENGAGEMENT_PROFILE_JSON: undefined },
  ];
  for (const change of configured) {
    const bindings = { ...never, ...change };
    const guest = await view(bindings, guestPath()), own = await view(bindings, memberPath, member);
    assert.deepEqual([guest.viewer, guest.participation, guest.commentCount], [null, undefined, 1]);
    assert.deepEqual([own.viewer?.access, own.comments.map(row => row.body)], ["unavailable", ["Kept"]]);
  }
  t.diagnostic(JSON.stringify({ absentReads: 2 * unselected.length * (reads.length + 2) + 2,
    returnedReads: (12 + 3 * reads.length) * unselected.length, configuredStates: configured.length }));
});
