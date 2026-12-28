import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, cp, link, mkdir, mkdtemp, open as openFile, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Miniflare } from "miniflare";
import { hashText } from "../../packages/community/common.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { decrypt, encrypt } from "../../packages/rewards/very-transport.ts";
import { web2ApplicationRelease } from "../../services/application-native-readback.ts";
import linux, { createInstalledLinuxCommunity, createLinuxCommunity, type LinuxCommunityEnv } from "../../services/linux-community.ts";
import { linuxDiscussion, type LinuxSongBoot } from "../../services/linux-song-engagement.ts";
import { songEngagementScope } from "../../services/song-verification.ts";
import { discussionRequest, renderFullNativeConfig, requireDiscussionContinuity, type NativeGraph } from "../../deploy/linux/full-native-config.ts";
import { canonicalDigest } from "../../deploy/linux/installed-records.ts";
import { createDiscussionLaunchHandler } from "../../deploy/linux/web2-launch.ts";
import { proofFixture } from "../very-fixture.ts";
import { web2FirstSongFixture } from "./web2-first-song.ts";
import { returnPermit } from "./return-files.ts";

test("only a live discussion boot can enroll, retry or change a vote", async t => {
  const interfaces = (await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2);
  assert.deepEqual(interfaces.map(row => row.split(":")[0]!.trim()), ["lo"]);
  const stock = createLinuxCommunity();
  const root = await mkdtemp(join(tmpdir(), "discussion-"));
  const open = (name: string) => new Miniflare({
    modules: true, script: "export default {fetch(){throw Error('unused')}}", compatibilityDate: "2026-08-06",
    d1Databases: ["DB"], d1Persist: join(root, name, "db"), r2Buckets: ["MEDIA"], r2Persist: join(root, name, "objects"),
  });
  let runtime = open("original"), close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await close?.(); } finally { await runtime.dispose(); await rm(root, { recursive: true, force: true }); }
  });
  const f = await web2FirstSongFixture({ runtime, http: true, localStorage: true, nativeOriginal: true, discussionUpgrade: true, discussionRenewal: true,
    authorizationVersion: 2, evidenceDirectory: join(root, "trace") });
  close = f.close;
  const app = f.application, { env, db, deployment } = app;
  const account = await f.login(), { communityId } = app.configuration();
  const { post } = await f.assertPublicSong(await f.publish(account));
  const postId = post.manifest.postId, url = deployment.origin + "/api/posts/" + postId + "/engagement";
  for (const name of ["0019_community_profiles.sql", "0033_song_engagement.sql"]) {
    const sql = await readFile(join("apps/community-wizard/infra/migrations", name), "utf8");
    await db.batch(sql.replace(/^--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }

  const release = await web2ApplicationRelease(env), { original } = release, plan = original.record.body;
  assert.equal(release.generation, 1);
  const identity = { communityId, purpose: "song-engagement", appId: "offline-song", scope: songEngagementScope(communityId) } as const;
  const profile = JSON.stringify({ ...identity, schema: "pirate.song-engagement/1", requested: true,
    rewardsScope: null, rewardsAppId: null });
  // Simulate the host's verified launch snapshot, read-only plans disk and lifetime.
  // Only the application original is real here. This does not run the launcher.
  const launch = { schema: "pirate.linux-web2-launch/1", minimumGeneration: 1,
    applicationRelease: original.release, trust: original.trust };
  const files = new Map<string, unknown>([
    ["web2-launch.json", launch], ["web2-original.json", original.record],
    ["web2-start-intent.json", { installationId: plan.installationId, planId: plan.planId,
      planDigest: nativeDigest(plan), targetDigest: plan.targetDigest }],
  ]);
  let unreadable = "", held = false, serial = 0, expectedReceipt = "";
  let onPlansFetch: ((name: string) => void | Promise<void>) | undefined;
  const plans = { async fetch(input: string) {
    const name = new URL(input).pathname.slice(1);
    if (onPlansFetch) await onPlansFetch(name);
    if (name === unreadable) return new Response(null, { status: 503 });
    if (!files.has(name)) return new Response(null, { status: 404 });
    const value = files.get(name);
    return new Response(typeof value === "string" ? value : JSON.stringify(value) + "\n");
  } } as unknown as Fetcher;
  const installed = (): LinuxCommunityEnv => ({ ...env, COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    SONG_ENGAGEMENT_PROFILE_JSON: profile, UPGRADE_HOLD: plans });

  // Simulate only the remote session and verdict. Use the actual verifier and challenge.
  let installedRequest = false;
  let onVeryFetch: ((path: string) => void | Promise<void>) | undefined;
  let envelope: unknown, response: unknown;
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert(held || installedRequest);
    const path = new URL(String(input)).pathname;
    if (onVeryFetch) await onVeryFetch(path);
    calls.push(path);
    if (path === "/api/v1/sessions") {
      envelope = JSON.parse(String(init?.body));
      return Response.json({ sessionId: "offline" });
    }
    if (path === "/api/v1/session/offline") return Response.json({ status: "completed", response });
    assert.equal(path, "/api/v1/verify");
    return Response.json({ status: "valid" });
  };
  function start() {
    const database = app.db, id = ++serial;
    const state = { current: true, revoked: false, enabled: true, clear: true, busy: false };
    const admission = Object.freeze({ ...identity, database, installationId: plan.installationId, mode: "serve" as const,
      bootId: id.toString(16).padStart(64, "0"), generation: 1, fetcher,
      current: () => held && serial === id && database === app.db && state.current,
      enabled: () => state.enabled, revocationsCurrent: () => !state.revoked, restoreClear: () => state.clear });
    const entry = createLinuxCommunity(Object.freeze({ admission, plans, profile,
      originalDigest: nativeDigest(original), launchDigest: hashText(JSON.stringify(launch) + "\n").slice(2),
      async acquire() {
        if (state.busy || serial !== id || held) return;
        held = true;
        return { admission, async release() {
          assert(held);
          if (expectedReceipt) {
            assert.equal(await database.prepare("SELECT count(*) AS n FROM song_commands WHERE request_id=?")
              .bind(expectedReceipt).first("n"), 1);
            expectedReceipt = "";
          }
          held = false;
        } };
      },
    }));
    return { state, entry };
  }
  // Read the actual rendered application bindings. Only the local launcher's
  // live readback and the remote verdict use fixture responses.
  const upgrade = JSON.parse(app.nextNativeRelease!);
  const scope = original.durableScope;
  const graph: NativeGraph = {
    installationId: plan.installationId, durableScope: scope, releaseRoot: "/fixture", schemaPath: "/fixture/workerd.capnp",
    stateRoots: { configuration: "/plans", database: "/db", objects: "/objects", jobs: "/jobs",
      scheduler: "/scheduler", readiness: "/readiness" }, socket: "/run/site/control.sock",
    applicationBindings: [{ name: "SONG_ENGAGEMENT_PROFILE_JSON", text: profile }],
    secretBindings: [], actors: [], requiredRoles: ["application"], queueConfiguration: { scope },
    maintenanceConfiguration: { scope }, directoryRuntimeBinding: JSON.stringify(deployment),
    allowedOrigins: ["https://bridge.very.org", "https://verify.very.org"],
    listenAddress: "localhost:8443", tls: { keyFile: "/fixture/tls", certificateFile: "/fixture/cert" },
    migrationPlanFile: "/fixture/migration-plan.json", probePlanFile: "/fixture/probes", readbackKeyFile: "/fixture/readback",
  };
  const empty = { ...graph, applicationBindings: [] };
  requireDiscussionContinuity(graph, structuredClone(graph));
  assert.throws(() => requireDiscussionContinuity(graph, empty));
  assert.throws(() => requireDiscussionContinuity(empty, graph));
  assert.throws(() => requireDiscussionContinuity(graph, { ...graph, allowedOrigins: graph.allowedOrigins.slice(1) }));
  const dormant = { ...graph, allowedOrigins: [] };
  assert.equal(discussionRequest(dormant, { dormant: true }), profile);
  assert.throws(() => discussionRequest(dormant), /discussion_official_transport_required/);
  const dormantRendered = renderFullNativeConfig(dormant, "serve", "f".repeat(64), "/fixture/original",
    "/run/site/boot-123456/serve.sock", true, false, false, false, undefined, "/plans", undefined, undefined);
  assert(dormantRendered.includes('(name="SONG_ENGAGEMENT_PROFILE_JSON",text=' + JSON.stringify(profile) + ")"));
  assert(!dormantRendered.includes("NATIVE_DISCUSSION_JSON") && !dormantRendered.includes("DISCUSSION_LAUNCH"));
  const originalDigest = nativeDigest(original), upgradeDigest = nativeDigest(upgrade);
  const successor = { ...launch, minimumGeneration: 2, upgradeDigest, applicationRelease: upgrade.release };
  let commitCheck: { reads: number; requestId: string; found: number | null } | undefined;
  let sequence = 0;
  function rendered(generation: number, source = graph, mode: "serve" | "initialize" = "serve") {
    const bootId = (++sequence).toString(16).padStart(64, "0");
    const launchDigest = hashText(JSON.stringify(files.get("web2-launch.json")) + "\n").slice(2);
    const text = renderFullNativeConfig(source, mode, bootId, "/fixture/original", "/run/site/boot-123456/serve.sock",
      true, false, false, false, generation === 2 ? "/fixture/upgrade" : undefined, "/plans", undefined,
      { generation, communityId, originalDigest, launchDigest, upgradeDigest: generation === 2 ? upgradeDigest : null });
    const application = text.split('(name="application",worker=(')[1]!.split("globalOutbound=")[0]!;
    const bindings: Record<string, string> = {};
    for (const match of application.matchAll(/\(name="([A-Z_]+)",text=("(?:[^"\\]|\\.)*")\)/g))
      bindings[match[1]!] = JSON.parse(match[2]!);
    const raw = bindings.NATIVE_DISCUSSION_JSON!;
    assert.equal(JSON.parse(raw).bootId, bootId);
    assert.equal(bindings.SONG_ENGAGEMENT_PROFILE_JSON, profile);
    assert(application.includes('(name="DISCUSSION_LAUNCH",service="discussion-launch")'));
    const state: {
      status: number; digest: string; expiresAt: number;
      lastNonce?: string; replayNonce?: string; onFetch?: () => void | Promise<void>;
      transport?: (init?: RequestInit) => Promise<Response>;
    } = { status: 200, digest: hashText(raw).slice(2), expiresAt: Date.now() + 120000 };
    const local = { async fetch(input: string, init?: RequestInit) {
      const parsed = new URL(input);
      assert.equal(parsed.origin, "http://discussion-launch");
      assert.equal(parsed.pathname, "/current");
      const nonce = parsed.searchParams.get("nonce")!;
      assert.match(nonce, /^[0-9a-f]{64}$/);
      assert.equal(parsed.search, "?nonce=" + nonce);
      state.lastNonce = nonce;
      const replyNonce = state.replayNonce ?? nonce;
      if (state.onFetch) await state.onFetch();
      if (commitCheck && ++commitCheck.reads === 2)
        commitCheck.found = await app.db.prepare("SELECT count(*) AS n FROM song_commands WHERE request_id=?")
          .bind(commitCheck.requestId).first<number>("n");
      if (state.transport) return state.transport(init);
      if (state.status === 423)
        return Response.json({ status: "cutover", digest: state.digest, expiresAt: state.expiresAt, nonce: replyNonce }, { status: 423 });
      if (state.status === 425 || state.status === 503)
        return new Response(null, { status: state.status });
      return Response.json({ digest: state.digest, expiresAt: state.expiresAt, nonce: replyNonce }, { status: state.status });
    } } as unknown as Fetcher;
    return { state, bindings: { ...installed(), NATIVE_DISCUSSION_JSON: raw, DISCUSSION_LAUNCH: local,
      ...(generation === 2 && { NATIVE_APPLICATION_UPGRADE_JSON: app.nextNativeRelease }) } };
  }
  assert.throws(() => rendered(1, graph, "initialize"));
  for (const name of ["NATIVE_DISCUSSION_JSON", "DISCUSSION_LAUNCH", "UPGRADE_HOLD"])
    assert.throws(() => rendered(1, { ...graph, secretBindings: [{ name, path: "/fixture/other" }] }));
  assert.throws(() => rendered(1, { ...graph, applicationBindings: [...graph.applicationBindings, ...graph.applicationBindings] }));
  assert.throws(() => rendered(1, { ...graph, allowedOrigins: [] }));
  assert.throws(() => rendered(1, { ...graph, applicationBindings: [{ name: "SONG_ENGAGEMENT_PROFILE_JSON",
    text: JSON.stringify({ ...JSON.parse(profile), requested: false }) }] }));
  let site = start();
  async function call(data?: object, entry = site.entry, bindings = installed()) {
    const headers = { cookie: account.cookie, origin: deployment.origin, "x-csrf-token": account.session.csrf,
      "content-type": "application/json" };
    const answer = await entry.fetch(new Request(url, data ? { headers, method: "POST", body: JSON.stringify(data) } : { headers }),
      { ...bindings });
    assert(!held);
    return answer;
  }
  async function ok(answer: Response) {
    assert.equal(answer.status, 200);
    return answer.json() as Promise<{ viewer: { authorId: string; access: string }; state: string; launchUrl: string;
      requestId: string; targetId: string; score: number; voteVersion: number; comments: { id: string; parentId: string | null; body: string }[] }>;
  }
  async function denied(answer: Response, code = "verification_unavailable", status = 503) {
    assert.equal(answer.status, status);
    assert.equal((await answer.json() as { error: string }).error, code);
  }
  async function heldOnReturn(answer: Response) {
    assert.equal(answer.headers.get("cache-control"), "no-store");
    await denied(answer, "song_discussion_temporarily_unavailable");
  }
  async function publicRead(entry: typeof stock, bindings = installed(), query = "?view=vote") {
    const publicUrl = deployment.origin + "/api/public/posts/" + postId + "/engagement" + query;
    return entry.fetch(new Request(publicUrl), { ...bindings });
  }
  async function invited(entry: typeof stock, bindings = installed()) {
    const answer = await publicRead(entry, bindings);
    assert.equal(answer.status, 200);
    return (await answer.json() as { participation?: true }).participation;
  }
  assert.equal(await invited(stock), undefined);
  assert.equal(await invited(site.entry), true);
  const { authorId, access } = (await ok(await call())).viewer;
  assert.equal(access, "verify");
  const command = () => ({ communityId, authorId, requestId: crypto.randomUUID() });
  const vote = { ...command(), kind: "vote", vote: "up", commentId: null, version: 0 };
  const comment = { ...command(), kind: "comment", body: "First", parentId: null };
  await denied(await call({ ...vote, verification: "open" }, stock));
  assert.deepEqual(calls, []);
  const begin = async () => {
    const pending = await ok(await call({ ...vote, verification: "open" }));
    assert.equal(pending.state, "pending");
    return pending.launchUrl;
  };
  const restart = async (name: string) => {
    const previous = app.db;
    site.state.current = false;
    await runtime.dispose();
    if (name === "copy") await cp(join(root, "original"), join(root, name), { recursive: true });
    runtime = open(name);
    await app.rebind(runtime);
    assert.notEqual(app.db, previous);
    assert.deepEqual(await web2ApplicationRelease(env), release);
    site = start();
  };
  const network = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (async (input, init) => {
    if (typeof input === "string" && graph.allowedOrigins.includes(new URL(input).origin)) {
      assert.equal(init?.redirect, "manual");
      return fetcher(input, init);
    }
    return network(input, init);
  }) as typeof fetch);
  const first = rendered(1);
  const noBinding = createInstalledLinuxCommunity();
  assert.equal(await invited(noBinding), undefined);
  await denied(await call(vote, noBinding, first.bindings));
  first.state.status = 425;
  await denied(await call(vote, linux, first.bindings));
  first.state.status = 200;
  installedRequest = true;
  const started = await ok(await call({ ...vote, verification: "open" }, linux, first.bindings));
  assert.equal(started.state, "pending");
  installedRequest = false;
  await denied(await call(vote, linux, { ...first.bindings, NATIVE_DISCUSSION_JSON: rendered(1).bindings.NATIVE_DISCUSSION_JSON }));
  await denied(await call(vote, linux, first.bindings));
  site = start();
  await begin();
  await restart("original");
  await denied(await call({ ...vote, verification: "poll" }), "verification_changed", 409);
  const renewal = app.discussionRenewal!;
  const archivePromotion = "renewal-archives/" + renewal.pin + "/web2-renewal-promotion.json";
  const enterCutover = (withPromotion = true) => {
    files.set("web2-publishing-activation-applied.json", renewal.applied);
    files.set(archivePromotion, renewal.promotion);
    if (withPromotion) files.set("web2-renewal-promotion.json", renewal.promotion);
    files.set("web2-renewal-cutover.json", renewal.cutover);
  };
  const leaveCutover = () => {
    files.delete("web2-renewal-promotion.json");
    files.delete("web2-renewal-cutover.json");
  };
  const serving = createInstalledLinuxCommunity(), live = rendered(1);
  const sendInstalled = (body?: object) => call(body, serving, live.bindings);
  installedRequest = true;
  await denied(await sendInstalled({ ...vote, verification: "poll" }), "verification_changed", 409);
  // Open a pending challenge before cutover, then cross a verified same-site
  // publishing renewal cutover on the same isolate: guest GET and writes refuse
  // during cutover without retiring the isolate, pre-cutover challenge is invalidated,
  // and fresh matching authority resumes on the same isolate.
  assert.equal((await ok(await sendInstalled({ ...vote, verification: "open" }))).state, "pending");
  enterCutover(true);
  live.state.status = 423;
  assert.equal(await invited(serving, live.bindings), undefined);
  assert.equal((await ok(await sendInstalled())).viewer.access, "unavailable");
  await denied(await sendInstalled({ ...vote, verification: "poll" }));
  files.delete("web2-renewal-promotion.json");
  live.state.status = 200;
  assert.equal(await invited(serving, live.bindings), undefined);
  await denied(await sendInstalled(vote));
  leaveCutover();
  assert.equal(await invited(serving, live.bindings), true);
  assert.equal((await ok(await sendInstalled())).viewer.access, "verify");
  await denied(await sendInstalled({ ...vote, verification: "poll" }), "verification_changed", 409);
  const launchUrl = (await ok(await sendInstalled({ ...vote, verification: "open" }))).launchUrl;
  const key = Buffer.from(new URL(launchUrl).searchParams.get("key")!, "base64");
  const request = JSON.parse(decrypt(envelope, key));
  assert.equal(request.appId, identity.appId);
  const { options } = JSON.parse(request.idpQuery);
  assert.equal(options.externalNullifier, identity.scope);
  const proof = JSON.parse(proofFixture(identity.scope, options.pseudonym));
  proof.publicSignals[5] = options.expiredAtLowerBound;
  response = encrypt(JSON.stringify(proof), key);
  assert.equal((await ok(await sendInstalled({ ...vote, verification: "poll" }))).state, "complete");
  installedRequest = false;
  assert.equal((await ok(await sendInstalled())).viewer.access, "verified");

  const commit = async (body: { requestId: string }) => {
    commitCheck = { requestId: body.requestId, reads: 0, found: null };
    const receipt = await ok(await sendInstalled(body));
    assert.equal(commitCheck.found, 1);
    commitCheck = undefined;
    assert.equal(receipt.requestId, body.requestId);
    assert.ok(receipt.targetId);
    assert.deepEqual(await ok(await sendInstalled(body)), receipt);
    return receipt.targetId;
  };
  assert.equal(await commit(vote), postId);
  const parentId = await commit(comment);
  const reply = { ...command(), kind: "comment", body: "Second", parentId };
  const childId = await commit(reply);
  const commands = [vote, comment, reply];
  const receipts = async () => (await app.db.prepare(
    "SELECT request_id,attempt,payload_hash,target_id FROM song_commands ORDER BY request_id").all()).results;
  const before = await receipts();
  assert.deepEqual(before.map(row => row.request_id), commands.map(c => c.requestId).sort());
  async function unchanged() {
    assert.deepEqual(await receipts(), before);
    assert.deepEqual(await app.db.prepare(`SELECT (SELECT count(*) FROM song_votes) votes,
      (SELECT count(*) FROM song_votes WHERE version=1 AND choice=1) upvotes,
      (SELECT count(*) FROM song_comments) comments, (SELECT count(*) FROM song_memberships) members,
      (SELECT count(*) FROM song_participants) participants, count(*) enrolled FROM song_memberships m
      JOIN song_participants p USING(community_id,account_id,subject_hash)
      JOIN song_commands c USING(request_id,attempt) WHERE m.active=1 AND m.request_id=?`).bind(vote.requestId).first(),
      { votes: 1, upvotes: 1, comments: 2, members: 1, participants: 1, enrolled: 1 });
  }
  await unchanged();
  await restart("original");
  const view = await ok(await call());
  assert.deepEqual([view.viewer.authorId, view.viewer.access, view.score, view.voteVersion], [authorId, "verified", 1, 1]);
  assert.deepEqual(view.comments.map(c => [c.id, c.parentId, c.body]), [[parentId, null, "First"], [childId, parentId, "Second"]]);
  for (const [index, body] of commands.entries()) {
    expectedReceipt = body.requestId;
    assert.deepEqual(await ok(await call(body)), { requestId: body.requestId, targetId: [postId, parentId, childId][index] });
    assert.equal(expectedReceipt, "");
  }
  await denied(await call({ ...comment, body: "Changed" }), "engagement_conflict", 409);
  await unchanged();
  const next = { ...vote, requestId: crypto.randomUUID(), version: 1, vote: "down" };
  for (const body of [...commands, next]) await denied(await call(body, stock));
  const originalEntry = site.entry;
  site.state.revoked = true;
  await denied(await call(next));
  site.state.revoked = false;
  await denied(await call(vote));
  for (const change of [{ current: false }, { clear: false }, { enabled: false }, { busy: true }]) {
    site = start();
    Object.assign(site.state, change);
    await denied(await call(next));
  }
  await denied(await call(vote, originalEntry));
  for (const change of [{ UPGRADE_HOLD: undefined }, { NATIVE_APPLICATION_UPGRADE_JSON: "" }, { SONG_ENGAGEMENT_PROFILE_JSON: undefined },
    { SONG_ENGAGEMENT_PROFILE_JSON: JSON.stringify({ ...JSON.parse(profile), requested: false }) },
    { REWARDS_PROFILE_JSON: "{}" }]) {
    site = start();
    await denied(await call(next, site.entry, { ...installed(), ...change }));
  }
  await unchanged();

  const replaced = rendered(1), observing = createInstalledLinuxCommunity();
  await ok(await call(vote, observing, replaced.bindings));
  replaced.state.status = 503;
  await denied(await call(next, observing, replaced.bindings));
  replaced.state.status = 200;
  await denied(await call(vote, observing, replaced.bindings));
  const stale = rendered(1);
  files.set("web2-launch.json", { ...launch, minimumGeneration: 2 });
  await denied(await call(next, createInstalledLinuxCommunity(), stale.bindings));
  await denied(await call(next, createInstalledLinuxCommunity(), rendered(1).bindings));
  files.set("web2-launch.json", launch);
  const fresh = rendered(1);
  const active = createInstalledLinuxCommunity();
  for (const body of commands) await ok(await call(body, active, fresh.bindings));
  for (const change of [{ NATIVE_DISCUSSION_JSON: undefined }, { NATIVE_DISCUSSION_JSON: "{}" },
    { DISCUSSION_LAUNCH: undefined }, { UPGRADE_HOLD: undefined }, { REWARDS_PROFILE_JSON: "{}" },
    { SONG_ENGAGEMENT_PROFILE_JSON: profile + " " }, { NATIVE_DISCUSSION_JSON: rendered(1).bindings.NATIVE_DISCUSSION_JSON }]) {
    const isolated = createInstalledLinuxCommunity();
    await denied(await call(next, isolated, { ...fresh.bindings, ...change }));
    await denied(await call(next, isolated, fresh.bindings));
  }
  for (const fault of [{ status: 503 }, { expiresAt: 1 }, { digest: "a".repeat(64) }, { replayNonce: "0".repeat(64) }]) {
    const boot = rendered(1);
    Object.assign(boot.state, fault);
    await denied(await call(next, createInstalledLinuxCommunity(), boot.bindings));
  }

  // Both sides of publishing renewal cutover on one isolate (guest GET, member GET,
  // writes, interruption, in-flight interruption, no-replay, pre-stop upgrade rollback).
  const cutoverBoot = rendered(1), cutoverIsolate = createInstalledLinuxCommunity();
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), true);
  assert.equal((await ok(await call(undefined, cutoverIsolate, cutoverBoot.bindings))).viewer.access, "verified");
  assert.deepEqual(await ok(await call(vote, cutoverIsolate, cutoverBoot.bindings)), { requestId: vote.requestId, targetId: postId });
  enterCutover(true);
  cutoverBoot.state.status = 423;
  // Interrupted cutover stays refused across repeated guest GETs, member GETs and writes.
  for (let i = 0; i < 2; i++) {
    assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), undefined);
    assert.equal((await ok(await call(undefined, cutoverIsolate, cutoverBoot.bindings))).viewer.access, "unavailable");
    await denied(await call(next, cutoverIsolate, cutoverBoot.bindings));
  }
  // Launcher 200 racing a written cutover file is also refused without retiring.
  cutoverBoot.state.status = 200;
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), undefined);
  await denied(await call(next, cutoverIsolate, cutoverBoot.bindings));
  // Verified same-site completion resumes on the same isolate with fresh matching authority.
  leaveCutover();
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), true);
  assert.equal((await ok(await call(undefined, cutoverIsolate, cutoverBoot.bindings))).viewer.access, "verified");
  assert.deepEqual(await ok(await call(comment, cutoverIsolate, cutoverBoot.bindings)), { requestId: comment.requestId, targetId: parentId });
  // In-flight request interrupted at release by verified cutover suppresses reply without retiring.
  let inflightReads = 0;
  cutoverBoot.state.onFetch = () => {
    if (++inflightReads === 2) {
      enterCutover(false);
      cutoverBoot.state.status = 423;
    }
  };
  await denied(await call(vote, cutoverIsolate, cutoverBoot.bindings));
  cutoverBoot.state.onFetch = undefined;
  cutoverBoot.state.status = 200;
  leaveCutover();
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), true);
  assert.deepEqual(await ok(await call(vote, cutoverIsolate, cutoverBoot.bindings)), { requestId: vote.requestId, targetId: postId });
  // Pre-stop upgrade staging + rollback (including Stage 1 prior backups and
  // rollbackEffectsApplied: true) on one isolate suspends and resumes cleanly.
  const preStopJournal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "staged",
    installationId: plan.installationId,
    durableScope: scope,
    originalPlanDigest: nativeDigest(plan),
    originalNativeDigest: originalDigest,
    previousGeneration: 1,
    targetGeneration: 2,
    previousReleaseSha256: upgrade.previousReleaseSha256,
    targetReleaseSha256: upgrade.releaseSha256,
  };
  const stageFiles = [
    "web2-upgrade-prior-ingress.caddyfile", "web2-upgrade-prior-admission.json", "web2-upgrade-prior-launch.json",
    "web2-upgrade-staged.json", "web2-upgrade-bound-runtime.json", "web2-upgrade-admission.json",
  ];
  files.set("web2-upgrade-journal.json", preStopJournal);
  for (const name of stageFiles) files.set(name, {});
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), undefined);
  await denied(await call(next, cutoverIsolate, cutoverBoot.bindings));
  files.set("web2-upgrade-journal.json", {
    ...preStopJournal, phase: "rolling_back", rollbackFromPhase: "staged", rollbackEffectsApplied: true,
  });
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), undefined);
  await denied(await call(next, cutoverIsolate, cutoverBoot.bindings));
  for (const name of stageFiles) files.delete(name);
  files.delete("web2-upgrade-journal.json");
  assert.equal(await invited(cutoverIsolate, cutoverBoot.bindings), true);
  assert.deepEqual(await ok(await call(vote, cutoverIsolate, cutoverBoot.bindings)), { requestId: vote.requestId, targetId: postId });

  // No replay on resume: replaying a captured pre-cutover nonce permanently retires the isolate.
  const replayBoot = rendered(1), replayIsolate = createInstalledLinuxCommunity();
  assert.equal(await invited(replayIsolate, replayBoot.bindings), true);
  const capturedNonce = replayBoot.state.lastNonce!;
  assert.match(capturedNonce, /^[0-9a-f]{64}$/);
  enterCutover(false);
  replayBoot.state.status = 423;
  assert.equal(await invited(replayIsolate, replayBoot.bindings), undefined);
  leaveCutover();
  replayBoot.state.status = 200;
  replayBoot.state.replayNonce = capturedNonce;
  await denied(await call(next, replayIsolate, replayBoot.bindings));
  replayBoot.state.replayNonce = undefined;
  assert.equal(await invited(replayIsolate, replayBoot.bindings), undefined);
  await denied(await call(vote, replayIsolate, replayBoot.bindings));

  // Permanent refusal regressions: malformed cutover, missing/untrusted archive,
  // missing/altered applied receipt during or after cutover, stale activation,
  // recovery alongside cutover, revocation/expiry during cutover, post-open 425,
  // post-stop upgrade journal, and orphaned upgrade staging file all retire permanently.
  const expectPermanent = async (
    fault: (boot: ReturnType<typeof rendered>, isolate: ReturnType<typeof createInstalledLinuxCommunity>) => Promise<void>,
    cleanup: (boot: ReturnType<typeof rendered>) => void,
  ) => {
    const boot = rendered(1), isolate = createInstalledLinuxCommunity();
    assert.equal(await invited(isolate, boot.bindings), true);
    await fault(boot, isolate);
    cleanup(boot);
    assert.equal(await invited(isolate, boot.bindings), undefined);
    await denied(await call(vote, isolate, boot.bindings));
  };
  await expectPermanent(async (boot, isolate) => {
    files.set("web2-renewal-cutover.json", {});
    await denied(await call(next, isolate, boot.bindings));
  }, () => { files.delete("web2-renewal-cutover.json"); });
  await expectPermanent(async (boot, isolate) => {
    enterCutover(false);
    files.delete(archivePromotion);
    await denied(await call(next, isolate, boot.bindings));
  }, () => { leaveCutover(); files.set(archivePromotion, renewal.promotion); });
  await expectPermanent(async (boot, isolate) => {
    enterCutover(false);
    files.set(archivePromotion, renewal.foreignPromotion);
    await denied(await call(next, isolate, boot.bindings));
  }, () => { leaveCutover(); files.set(archivePromotion, renewal.promotion); });
  await expectPermanent(async (boot, isolate) => {
    enterCutover(false);
    files.delete("web2-publishing-activation-applied.json");
    await denied(await call(next, isolate, boot.bindings));
  }, () => { leaveCutover(); files.set("web2-publishing-activation-applied.json", renewal.applied); });
  await expectPermanent(async (boot, isolate) => {
    enterCutover(false);
    boot.state.status = 423;
    assert.equal(await invited(isolate, boot.bindings), undefined);
    leaveCutover();
    boot.state.status = 200;
    files.delete("web2-publishing-activation-applied.json");
    await denied(await call(next, isolate, boot.bindings));
  }, () => { files.set("web2-publishing-activation-applied.json", renewal.applied); });
  const validReturnHold = {
    schema: "pirate.community-return-hold/1" as const,
    copySha256: "c".repeat(64),
    returnId: "b".repeat(64),
  };
  await expectPermanent(async (boot, isolate) => {
    enterCutover(false);
    boot.state.status = 503;
    await denied(await call(next, isolate, boot.bindings));
  }, (boot) => { leaveCutover(); boot.state.status = 200; });
  await expectPermanent(async (boot, isolate) => {
    enterCutover(false);
    boot.state.status = 423;
    boot.state.expiresAt = 1;
    await denied(await call(next, isolate, boot.bindings));
  }, (boot) => { leaveCutover(); boot.state.status = 200; boot.state.expiresAt = Date.now() + 120000; });
  await expectPermanent(async (boot, isolate) => {
    boot.state.status = 425;
    await denied(await call(next, isolate, boot.bindings));
  }, (boot) => { boot.state.status = 200; });
  await expectPermanent(async (boot, isolate) => {
    files.set("web2-upgrade-journal.json", {
      schema: "pirate.web2-state-preserving-upgrade-journal/1",
      phase: "stopped",
      installationId: plan.installationId,
      durableScope: scope,
      originalPlanDigest: nativeDigest(plan),
      originalNativeDigest: originalDigest,
      previousGeneration: 1,
      targetGeneration: 2,
    });
    await denied(await call(next, isolate, boot.bindings));
  }, () => { files.delete("web2-upgrade-journal.json"); });
  await expectPermanent(async (boot, isolate) => {
    files.set("web2-upgrade-journal.json", {
      schema: "pirate.web2-state-preserving-upgrade-journal/1",
      phase: "rolling_back",
      rollbackFromPhase: "stopped",
      rollbackEffectsApplied: true,
      installationId: plan.installationId,
      durableScope: scope,
      originalPlanDigest: nativeDigest(plan),
      originalNativeDigest: originalDigest,
      previousGeneration: 1,
      targetGeneration: 2,
    });
    await denied(await call(next, isolate, boot.bindings));
  }, () => { files.delete("web2-upgrade-journal.json"); });
  for (const orphan of ["web2-upgrade-staged.json", "web2-upgrade-prior-admission.json", "web2-upgrade-prior-launch.json"]) {
    await expectPermanent(async (boot, isolate) => {
      files.set(orphan, {});
      await denied(await call(next, isolate, boot.bindings));
    }, () => { files.delete(orphan); });
  }
  // Stale pre-restart activation binding must fail closed permanently during cutover.
  const staleActBoot = rendered(1), staleActIsolate = createInstalledLinuxCommunity();
  const staleActBindings = { ...staleActBoot.bindings, WEB2_PUBLISHING_ACTIVATION_JSON: renewal.previousActivation };
  assert.equal(await invited(staleActIsolate, staleActBindings), true);
  enterCutover(false);
  await denied(await call(next, staleActIsolate, staleActBindings));
  leaveCutover();
  assert.equal(await invited(staleActIsolate, staleActBindings), undefined);
  await denied(await call(vote, staleActIsolate, staleActBindings));
  await unchanged();

  // Reopen a stopped copy with the identical signed original. One signal alone must
  // suffice to hold, and none may stop the service from starting.
  await restart("copy");
  const returnHoldSignals: Array<[string, unknown]> = [
    ["web2-return.json", { schema: "pirate.community-return/1" }],
    ["web2-return-hold.json", validReturnHold],
    ["web2-return-hold.json", {}],
  ];
  for (const [name, content] of returnHoldSignals) {
    files.set(name, content);
    site = start();
    await heldOnReturn(await call());
    await heldOnReturn(await publicRead(site.entry, installed(), ""));
    await heldOnReturn(await publicRead(site.entry));
    await heldOnReturn(await call(undefined, stock));
    await heldOnReturn(await publicRead(stock));
    for (const body of [...commands, next]) await heldOnReturn(await call(body));
    files.delete(name);
    assert.equal(await invited(site.entry), true);
    // One service at a time may open a database, so the installed one comes after it.
    files.set(name, content);
    const returnedBoot = rendered(1), returnedIsolate = createInstalledLinuxCommunity();
    await heldOnReturn(await call(undefined, returnedIsolate, returnedBoot.bindings));
    await heldOnReturn(await publicRead(returnedIsolate, returnedBoot.bindings));
    await heldOnReturn(await call(next, returnedIsolate, returnedBoot.bindings));
    files.delete(name);
    assert.equal(await invited(returnedIsolate, returnedBoot.bindings), true);
  }
  // A site that came back keeps both files. Only "Start comments" for this return opens it.
  files.set("web2-return-hold.json", validReturnHold);
  files.set("web2-return.json", returnPermit(validReturnHold));
  site = start();
  const backBoot = rendered(1), backIsolate = createInstalledLinuxCommunity();
  const press = (work: string, returnId = validReturnHold.returnId) => app.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
    .bind(`communityReturn:${returnId}:${work}`, JSON.stringify({ releasedAt: 1 })).run();
  await press("broadcasts");
  await press("comments", "e".repeat(64));
  await heldOnReturn(await call(undefined, backIsolate, backBoot.bindings));
  await heldOnReturn(await call(next, backIsolate, backBoot.bindings));
  await press("comments");
  for (const [entry, bindings] of [[backIsolate, backBoot.bindings], [site.entry, installed()]] as const) {
    const back = await ok(await call(undefined, entry, bindings));
    assert.deepEqual([back.viewer.access, back.score, back.voteVersion], ["verified", 1, 1]);
    assert.deepEqual(back.comments.map(c => [c.id, c.parentId, c.body]), [[parentId, null, "First"], [childId, parentId, "Second"]]);
    // A copied receipt answers again and counts nothing twice.
    for (const [index, body] of commands.entries())
      assert.deepEqual(await ok(await call(body, entry, bindings)), { requestId: body.requestId, targetId: [postId, parentId, childId][index] });
  }
  files.delete("web2-return-hold.json");
  files.delete("web2-return.json");
  await app.db.prepare("DELETE FROM karaoke_state WHERE key LIKE 'communityReturn:%'").run();
  await unchanged();
  for (const name of ["web2-upgrade-journal.json",
    "web2-upgrade-completed.json", "web2-restore-journal.json", "web2-restore-completed.json"]) {
    files.set(name, {});
    site = start();
    const unavailable = await ok(await call());
    assert.equal(unavailable.viewer.access, "unavailable");
    assert.equal(await invited(site.entry), undefined);
    for (const body of [...commands, next]) await denied(await call(body));
    await denied(await call(next, createInstalledLinuxCommunity(), rendered(1).bindings));
    files.delete(name);
    await denied(await call(next));
  }
  for (unreadable of ["web2-return.json", "web2-return-hold.json"]) {
    site = start();
    await heldOnReturn(await call());
    await heldOnReturn(await publicRead(site.entry));
    await heldOnReturn(await call(next));
    unreadable = "";
    assert.equal(await invited(site.entry), true);
  }
  for (unreadable of ["web2-original.json", "web2-launch.json", "web2-restore-completed.json"]) {
    site = start();
    await denied(await call(next));
  }
  unreadable = "";
  files.set("web2-launch.json", { ...launch, upgradeDigest: "unsettled" });
  site = start();
  await denied(await call(next));
  await unchanged();
  await app.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')")
    .bind("communityReturn:songComments:" + communityId + ":" + postId).run();
  await denied(await call(comment), "song_discussion_temporarily_unavailable");
  await denied(await call(next));
  await unchanged();
  // Upgrade the original, never the returned copy. Model the installer writing
  // the verified active row and finishing promotion after the new child starts.
  files.set("web2-launch.json", successor);
  files.set("web2-original-native.json", original);
  files.set("web2-upgrade.json", upgrade);
  const completion = { schema: "pirate.web2-state-preserving-upgrade-completed/1", generation: 2, previousGeneration: 1,
    originalDigest, upgradeDigest, installationId: plan.installationId, durableScope: scope, originalPlanDigest: nativeDigest(plan),
    targetDigest: upgrade.record.body.targetDigest, previousReleaseSha256: upgrade.previousReleaseSha256,
    releaseSha256: upgrade.releaseSha256, priorPolicyDigest: "a".repeat(64), successorPolicyDigest: "b".repeat(64),
    successorBootstrapDigest: "c".repeat(64), controllerApprovalDigest: "d".repeat(64) };
  files.set("web2-upgrade-journal.json", { schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "starting", targetGeneration: 2, previousGeneration: 1, originalPlanDigest: nativeDigest(plan),
    originalNativeDigest: originalDigest, installationId: plan.installationId, durableScope: scope,
    previousReleaseSha256: upgrade.previousReleaseSha256, targetReleaseSha256: upgrade.releaseSha256, upgradeDigest });
  files.set("web2-upgrade-prior-admission.json", {});
  files.set("web2-upgrade-prior-launch.json", {});
  await restart("original");
  const second = rendered(2), upgraded = createInstalledLinuxCommunity();
  await denied(await call(next, createInstalledLinuxCommunity(), second.bindings), "web2_native_upgrade_uninitialized");
  await app.db.prepare("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)").run();
  await app.db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
    .bind(originalDigest, 2, upgradeDigest, upgrade.releaseSha256, app.nextNativeRelease!).run();
  env.NATIVE_APPLICATION_UPGRADE_JSON = app.nextNativeRelease!;
  await denied(await call(next, upgraded, second.bindings));
  files.set("web2-upgrade-completed.json", completion);
  files.set("web2-upgrade-journal.json", { schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "completed", targetGeneration: 2, previousGeneration: 1, originalPlanDigest: nativeDigest(plan),
    originalNativeDigest: originalDigest, installationId: plan.installationId, durableScope: scope,
    previousReleaseSha256: upgrade.previousReleaseSha256, targetReleaseSha256: upgrade.releaseSha256, upgradeDigest });
  await denied(await call(next, upgraded, second.bindings));
  files.delete("web2-upgrade-prior-admission.json");
  files.delete("web2-upgrade-prior-launch.json");
  files.delete("web2-upgrade-journal.json");
  await denied(await call(next, active, second.bindings));
  await denied(await call(next, createInstalledLinuxCommunity(), { ...second.bindings,
    NATIVE_DISCUSSION_JSON: fresh.bindings.NATIVE_DISCUSSION_JSON, DISCUSSION_LAUNCH: fresh.bindings.DISCUSSION_LAUNCH }));
  assert.equal((await ok(await call(undefined, upgraded, second.bindings))).viewer.access, "verified");
  for (const [i, body] of commands.entries())
    assert.deepEqual(await ok(await call(body, upgraded, second.bindings)),
      { requestId: body.requestId, targetId: [postId, parentId, childId][i] });
  for (const change of [{ generation: 3 }, { previousGeneration: 0 }, { upgradeDigest: originalDigest },
      { releaseSha256: "0".repeat(64) }, { installationId: "other" }]) {
    files.set("web2-upgrade-completed.json", { ...completion, ...change });
    await denied(await call(next, createInstalledLinuxCommunity(), second.bindings));
  }
  files.delete("web2-upgrade-completed.json");
  await denied(await call(next, createInstalledLinuxCommunity(), second.bindings));
  files.set("web2-upgrade-completed.json", completion);
  for (const name of ["web2-restore-completed.json", "web2-restore-journal.json"]) {
    files.set(name, {});
    await denied(await call(next, createInstalledLinuxCommunity(), second.bindings));
    files.delete(name);
  }
  for (const [name, content] of returnHoldSignals) {
    files.set(name, content);
    const heldGen2 = createInstalledLinuxCommunity();
    await heldOnReturn(await call(undefined, heldGen2, second.bindings));
    await heldOnReturn(await publicRead(heldGen2, second.bindings));
    await heldOnReturn(await call(next, heldGen2, second.bindings));
    files.delete(name);
    assert.equal(await invited(heldGen2, second.bindings), true);
  }
  await unchanged();
  // Generation two also survives verified same-site publishing renewal cutover on one isolate.
  enterCutover(false);
  second.state.status = 423;
  assert.equal(await invited(upgraded, second.bindings), undefined);
  await denied(await call(next, upgraded, second.bindings));
  leaveCutover();
  second.state.status = 200;
  assert.equal(await invited(upgraded, second.bindings), true);
  const changed = await ok(await call(next, upgraded, second.bindings));
  assert.equal(changed.requestId, next.requestId);
  assert.equal((await ok(await call(undefined, upgraded, second.bindings))).voteVersion, 2);
  await runtime.dispose();
  runtime = open("original");
  await app.rebind(runtime);
  const again = rendered(2), reopened = createInstalledLinuxCommunity();
  assert.deepEqual(await ok(await call(next, reopened, again.bindings)), changed);
  assert.equal((await receipts()).length, 4);
  assert.equal((await ok(await call(undefined, reopened, again.bindings))).voteVersion, 2);
  assert.deepEqual(calls, ["/api/v1/sessions", "/api/v1/sessions", "/api/v1/sessions", "/api/v1/sessions", "/api/v1/session/offline", "/api/v1/verify"]);

  // Deterministic interleaving regressions covering serialized launcher resume,
  // verified post-open unlink cleanup without weakening storage checks, real
  // pre-stop/rollback/Stage-5 journal states, in-flight cutover suspension,
  // stale pre-cutover 200 invalidation, and sticky permanent revocation.
  type Deferred<T = void> = {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
  };
  const deferred = <T = void>(): Deferred<T> => {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  };
  const planDir = await realpath(await mkdtemp(join(root, "plans-")));
  await chmod(planDir, 0o700);
  const writePrivate = async (rel: string, content: string) => {
    const target = join(planDir, rel);
    await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
    const tmp = join(planDir, ".tmp-" + crypto.randomUUID());
    await writeFile(tmp, content, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, target);
    return target;
  };
  await writePrivate("web2-launch.json", JSON.stringify(launch) + "\n");
  await writePrivate("web2-publishing-activation-applied.json", renewal.applied);
  await writePrivate(archivePromotion, renewal.promotion);
  const originalPlanDigest = canonicalDigest(plan);
  const startLaunchServer = async (opts: {
    generation: number;
    upgradeDigest?: string;
    upgradeReleaseSha256?: string;
    onAdmission?: () => Promise<void>;
  }) => {
    const digest = "b".repeat(64);
    const handler = createDiscussionLaunchHandler({
      digest,
      planDirectory: planDir,
      generation: opts.generation,
      originalPlan: plan,
      originalPlanDigest,
      originalDigest,
      durableScope: scope,
      trust: original.trust,
      upgradeDigest: opts.upgradeDigest,
      upgradeReleaseSha256: opts.upgradeReleaseSha256,
      bootActivationBytes: renewal.successorActivation,
      ready: () => true,
      stopped: () => false,
      admission: async () => {
        if (opts.onAdmission) await opts.onAdmission();
        return { generation: opts.generation, expiresAt: Date.now() + 120_000 };
      },
    });
    const server = createServer((req, res) => { void handler(req, res).catch(() => res.destroy()); });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const addr = server.address();
    assert(addr && typeof addr === "object");
    const baseUrl = "http://127.0.0.1:" + addr.port;
    const fetchNonce = async () => {
      const nonce = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
      const res = await network(baseUrl + "/current?nonce=" + nonce, { redirect: "manual" });
      const text = await res.text();
      return { status: res.status, nonce, body: text ? JSON.parse(text) as Record<string, unknown> : null };
    };
    return { digest, fetchNonce };
  };

  // 1. Concurrent launcher requests at cutover completion serialize cleanly (no undefined crash).
  let admissionGate: Deferred<void> | undefined;
  let admissionEntered: Deferred<void> | undefined;
  const gen1Launch = await startLaunchServer({
    generation: 1,
    onAdmission: async () => {
      if (admissionGate) {
        const gate = admissionGate;
        const entered = admissionEntered;
        admissionGate = undefined;
        admissionEntered = undefined;
        entered?.resolve();
        await gate.promise;
      }
    },
  });
  assert.equal((await gen1Launch.fetchNonce()).status, 200);
  await writePrivate("web2-renewal-promotion.json", renewal.promotion);
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  assert.equal((await gen1Launch.fetchNonce()).status, 423);
  await unlink(join(planDir, "web2-renewal-promotion.json"));
  await unlink(join(planDir, "web2-renewal-cutover.json"));
  const gate = deferred<void>();
  const entered = deferred<void>();
  admissionGate = gate;
  admissionEntered = entered;
  const concurrent1 = gen1Launch.fetchNonce();
  const concurrent2 = gen1Launch.fetchNonce();
  try {
    const enteredState = await Promise.race([
      entered.promise.then(() => "entered" as const),
      Promise.allSettled([concurrent1, concurrent2]).then(() => "settled" as const),
    ]);
    assert.equal(enteredState, "entered");
    gate.resolve();
    const [res1, res2] = await Promise.all([concurrent1, concurrent2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(res1.body?.nonce, res1.nonce);
    assert.equal(res2.body?.nonce, res2.nonce);
  } finally {
    admissionGate = undefined;
    admissionEntered = undefined;
    gate.resolve();
    await Promise.allSettled([concurrent1, concurrent2]);
  }

  const appliedActivationDigest = (JSON.parse(renewal.applied) as { activationDigest: string }).activationDigest;
  // Strict privatePracticeActivationDigest equality on launcher transition.
  const mismatchLaunch = await startLaunchServer({ generation: 1 });
  await writePrivate("web2-renewal-promotion.json", renewal.promotion);
  assert.equal((await mismatchLaunch.fetchNonce()).status, 423);
  await unlink(join(planDir, "web2-renewal-promotion.json"));
  await writePrivate("web2-publishing-activation-restart.json", JSON.stringify({
    schema: "pirate.web2-publishing-activation-restart/1",
    planId: plan.planId,
    planDigest: originalPlanDigest,
    activationDigest: appliedActivationDigest,
    privatePracticeActivationDigest: "f".repeat(64),
    containers: [{ key: "app", id: "1".repeat(64), running: true, startedAt: "2026-12-28T00:00:00Z" }],
  }) + "\n");
  assert.equal((await mismatchLaunch.fetchNonce()).status, 503);
  await unlink(join(planDir, "web2-publishing-activation-restart.json"));

  // 2. Verified post-open unlink cleanup race (both fstat windows) + strict tamper refusal.
  const probeHandle = await openFile(join(planDir, "web2-launch.json"), "r");
  let FileHandleProto: {
    stat: (this: unknown, ...args: unknown[]) => Promise<unknown>;
  };
  try {
    FileHandleProto = Object.getPrototypeOf(probeHandle) as {
      stat: (this: unknown, ...args: unknown[]) => Promise<unknown>;
    };
  } finally {
    await probeHandle.close();
  }
  const origHandleStat = FileHandleProto.stat;
  const withStatHook = async (
    onStat: (callCount: number) => Promise<void> | void,
    work: () => Promise<void>,
  ) => {
    let count = 0;
    const mocked = t.mock.method(FileHandleProto, "stat", async function (this: unknown, ...args: unknown[]) {
      await onStat(++count);
      return origHandleStat.apply(this, args);
    });
    try { await work(); } finally { mocked.mock.restore(); }
  };
  const cutoverPath = join(planDir, "web2-renewal-cutover.json");
  const promotionPath = join(planDir, "web2-renewal-promotion.json");
  const restartPath = join(planDir, "web2-publishing-activation-restart.json");
  // Window 1 (post-open a.nlink === 0n) on cutover lock removal.
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  assert.equal((await gen1Launch.fetchNonce()).status, 423);
  await withStatHook(async n => { if (n === 1) await unlink(cutoverPath); }, async () => {
    assert.equal((await gen1Launch.fetchNonce()).status, 200);
  });
  // Window 2 (mid-read b.nlink === 0n + ctimeNs update) on cutover lock removal.
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  assert.equal((await gen1Launch.fetchNonce()).status, 423);
  await withStatHook(async n => { if (n === 2) await unlink(cutoverPath); }, async () => {
    assert.equal((await gen1Launch.fetchNonce()).status, 200);
  });
  // Window 1 on promotion removal while cutover lock stays present.
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  await writePrivate("web2-renewal-promotion.json", renewal.promotion);
  await withStatHook(async n => { if (n === 3) await unlink(promotionPath); }, async () => {
    assert.equal((await gen1Launch.fetchNonce()).status, 423);
  });
  await unlink(cutoverPath);
  assert.equal((await gen1Launch.fetchNonce()).status, 200);
  // Window 1 on publishing activation restart intent removal.
  const validRestart = JSON.stringify({
    schema: "pirate.web2-publishing-activation-restart/1",
    planId: plan.planId,
    planDigest: originalPlanDigest,
    activationDigest: appliedActivationDigest,
    containers: [{ key: "app", id: "1".repeat(64), running: true, startedAt: "2026-12-28T00:00:00Z" }],
  }) + "\n";
  await writePrivate("web2-publishing-activation-restart.json", validRestart);
  assert.equal((await gen1Launch.fetchNonce()).status, 423);
  await withStatHook(async n => { if (n === 1) await unlink(restartPath); }, async () => {
    assert.equal((await gen1Launch.fetchNonce()).status, 200);
  });
  // Negative storage checks: mode 0644, dangling symlink, hard link, atomic rename to invalid fence,
  // and repeated post-open unlink beyond the single bounded retry must all return 503.
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  await chmod(cutoverPath, 0o644);
  assert.equal((await gen1Launch.fetchNonce()).status, 503);
  await unlink(cutoverPath);
  await symlink(join(planDir, "dangling-missing-target"), cutoverPath);
  assert.equal((await gen1Launch.fetchNonce()).status, 503);
  await unlink(cutoverPath);
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  const hardlinkPath = join(planDir, "extra-link.json");
  await link(cutoverPath, hardlinkPath);
  assert.equal((await gen1Launch.fetchNonce()).status, 503);
  await unlink(hardlinkPath);
  await unlink(cutoverPath);
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  const badFence = await writePrivate(".bad-fence.tmp", "{}\n");
  await withStatHook(async n => { if (n === 1) await rename(badFence, cutoverPath); }, async () => {
    assert.equal((await gen1Launch.fetchNonce()).status, 503);
  });
  await unlink(cutoverPath);
  await writePrivate("web2-renewal-cutover.json", renewal.cutover);
  await withStatHook(async n => {
    if (n === 1) {
      await unlink(cutoverPath);
      await writeFile(cutoverPath, renewal.cutover, { mode: 0o600 });
      await chmod(cutoverPath, 0o600);
    } else if (n === 2) {
      await unlink(cutoverPath);
    }
  }, async () => {
    assert.equal((await gen1Launch.fetchNonce()).status, 503);
  });

  // 3. Real launcher upgrade/rollback/Stage-5 journal classification.
  for (const name of stageFiles) await writePrivate(name, "{}\n");
  await writePrivate("web2-upgrade-journal.json", JSON.stringify(preStopJournal) + "\n");
  assert.equal((await gen1Launch.fetchNonce()).status, 423);
  await writePrivate("web2-upgrade-journal.json", JSON.stringify({
    ...preStopJournal, phase: "rolling_back", rollbackFromPhase: "staged", rollbackEffectsApplied: true,
  }) + "\n");
  assert.equal((await gen1Launch.fetchNonce()).status, 423);
  for (const name of stageFiles) await unlink(join(planDir, name));
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  assert.equal((await gen1Launch.fetchNonce()).status, 200);
  await writePrivate("web2-upgrade-prior-admission.json", "{}\n");
  assert.equal((await gen1Launch.fetchNonce()).status, 503);
  await unlink(join(planDir, "web2-upgrade-prior-admission.json"));
  await writePrivate("web2-upgrade-journal.json", JSON.stringify({
    ...preStopJournal, phase: "rolling_back", rollbackFromPhase: "stopped", rollbackEffectsApplied: true,
  }) + "\n");
  assert.equal((await gen1Launch.fetchNonce()).status, 503);
  // Fresh unopened gen-1 launcher defers on post-stop rollback startup, then opens cleanly.
  const rollbackStartLaunch = await startLaunchServer({ generation: 1 });
  assert.equal((await rollbackStartLaunch.fetchNonce()).status, 425);
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  assert.equal((await rollbackStartLaunch.fetchNonce()).status, 200);
  // Fresh unopened gen-2 launcher defers during Stage 5 startup with retained prior backups,
  // opens cleanly after cleanup, and rejects reappearance of startup journal after open.
  const gen2Launch = await startLaunchServer({
    generation: 2, upgradeDigest, upgradeReleaseSha256: upgrade.releaseSha256,
  });
  const stage5Journal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "starting",
    installationId: plan.installationId,
    durableScope: scope,
    originalPlanDigest,
    originalNativeDigest: originalDigest,
    previousGeneration: 1,
    targetGeneration: 2,
    previousReleaseSha256: upgrade.previousReleaseSha256,
    targetReleaseSha256: upgrade.releaseSha256,
    upgradeDigest,
  };
  await writePrivate("web2-upgrade-prior-admission.json", "{}\n");
  await writePrivate("web2-upgrade-prior-launch.json", "{}\n");
  await writePrivate("web2-upgrade-journal.json", JSON.stringify(stage5Journal) + "\n");
  assert.equal((await gen2Launch.fetchNonce()).status, 425);
  await writePrivate("web2-upgrade-journal.json", JSON.stringify({ ...stage5Journal, phase: "completed" }) + "\n");
  assert.equal((await gen2Launch.fetchNonce()).status, 425);
  await unlink(join(planDir, "web2-upgrade-prior-admission.json"));
  await unlink(join(planDir, "web2-upgrade-prior-launch.json"));
  await unlink(join(planDir, "web2-upgrade-journal.json"));
  assert.equal((await gen2Launch.fetchNonce()).status, 200);
  await writePrivate("web2-upgrade-journal.json", JSON.stringify(stage5Journal) + "\n");
  assert.equal((await gen2Launch.fetchNonce()).status, 503);
  await unlink(join(planDir, "web2-upgrade-journal.json"));

  // 4. Deterministic isolate interleavings: in-flight request across 423 start (while R2
  // is still inside freshPlans), stale pre-cutover 200 racing cutover, and sticky revocation.
  const other = await f.login("other");
  const callAs = async (
    actor: typeof other,
    data: object | undefined,
    entry: ReturnType<typeof createInstalledLinuxCommunity>,
    bindings: LinuxCommunityEnv,
  ) => {
    const headers = { cookie: actor.cookie, origin: deployment.origin, "x-csrf-token": actor.session.csrf,
      "content-type": "application/json" };
    return entry.fetch(new Request(url, data ? { headers, method: "POST", body: JSON.stringify(data) } : { headers }),
      { ...bindings });
  };
  const raceBoot = rendered(2), raceIsolate = createInstalledLinuxCommunity();
  const otherView = await ok(await callAs(other, undefined, raceIsolate, raceBoot.bindings));
  assert.equal(otherView.viewer.access, "verify");
  const otherOpen = () => ({
    communityId, authorId: otherView.viewer.authorId, requestId: crypto.randomUUID(),
    kind: "vote", vote: "up", commentId: null, version: 0, verification: "open",
  });
  // 4a. R1 in run(verify) finishes while R2 (423) is still paused inside freshPlans:
  // R1 is suppressed (503) without retiring the isolate, and fresh post-cutover R3 resumes.
  let veryEntered = deferred<void>();
  let veryRelease = deferred<void>();
  const plansEntered = deferred<void>();
  const plansRelease = deferred<void>();
  let inflightR1: Promise<Response> | undefined;
  let cutoverR2: Promise<true | undefined> | undefined;
  try {
    onVeryFetch = async () => { veryEntered.resolve(); await veryRelease.promise; };
    installedRequest = true;
    inflightR1 = callAs(other, otherOpen(), raceIsolate, raceBoot.bindings);
    const r1Entered = await Promise.race([
      veryEntered.promise.then(() => "entered" as const),
      inflightR1.then(() => "settled" as const, () => "settled" as const),
    ]);
    assert.equal(r1Entered, "entered");
    onPlansFetch = async name => {
      if (name === "web2-launch.json") {
        onPlansFetch = undefined;
        plansEntered.resolve();
        await plansRelease.promise;
      }
    };
    enterCutover(true);
    raceBoot.state.status = 423;
    cutoverR2 = invited(raceIsolate, raceBoot.bindings);
    const r2Entered = await Promise.race([
      plansEntered.promise.then(() => "entered" as const),
      cutoverR2.then(() => "settled" as const, () => "settled" as const),
    ]);
    assert.equal(r2Entered, "entered");
    onVeryFetch = undefined;
    veryRelease.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 10));
    plansRelease.resolve();
    const [r1Out, r2Out] = await Promise.all([inflightR1, cutoverR2]);
    installedRequest = false;
    assert.equal(r2Out, undefined);
    await denied(r1Out);
  } finally {
    onVeryFetch = undefined;
    onPlansFetch = undefined;
    veryRelease.resolve();
    plansRelease.resolve();
    await Promise.allSettled([inflightR1, cutoverR2]);
    installedRequest = false;
    leaveCutover();
    raceBoot.state.status = 200;
  }
  assert.equal(await invited(raceIsolate, raceBoot.bindings), true);
  // 4b. Pre-cutover 200 arriving after cutover begins on disk does not admit or restore confirmation,
  // and an in-flight request releasing after cutover already cleared returns 503 without retiring.
  veryEntered = deferred<void>();
  veryRelease = deferred<void>();
  let preCutoverR1: Promise<Response> | undefined;
  try {
    onVeryFetch = async () => { veryEntered.resolve(); await veryRelease.promise; };
    installedRequest = true;
    preCutoverR1 = callAs(other, otherOpen(), raceIsolate, raceBoot.bindings);
    const preEntered = await Promise.race([
      veryEntered.promise.then(() => "entered" as const),
      preCutoverR1.then(() => "settled" as const, () => "settled" as const),
    ]);
    assert.equal(preEntered, "entered");
    enterCutover(true);
    raceBoot.state.status = 423;
    assert.equal(await invited(raceIsolate, raceBoot.bindings), undefined);
    leaveCutover();
    raceBoot.state.status = 200;
    onVeryFetch = undefined;
    veryRelease.resolve();
    await denied(await preCutoverR1);
    installedRequest = false;
  } finally {
    onVeryFetch = undefined;
    veryRelease.resolve();
    await Promise.allSettled([preCutoverR1]);
    installedRequest = false;
    leaveCutover();
    raceBoot.state.status = 200;
  }
  assert.equal(await invited(raceIsolate, raceBoot.bindings), true);
  const launchEntered = deferred<void>();
  const launchRelease = deferred<void>();
  let launchHit = 0;
  let staleR1: Promise<Response> | undefined;
  let queuedR2: Promise<true | undefined> | undefined;
  try {
    raceBoot.state.onFetch = async () => {
      const hit = ++launchHit;
      if (hit === 1) {
        launchEntered.resolve();
        await launchRelease.promise;
      } else if (hit === 2) {
        raceBoot.state.status = 423;
        raceBoot.state.onFetch = undefined;
      }
    };
    staleR1 = call(vote, raceIsolate, raceBoot.bindings);
    queuedR2 = invited(raceIsolate, raceBoot.bindings);
    const lEntered = await Promise.race([
      launchEntered.promise.then(() => "entered" as const),
      Promise.allSettled([staleR1, queuedR2]).then(() => "settled" as const),
    ]);
    assert.equal(lEntered, "entered");
    enterCutover(true);
    launchRelease.resolve();
    const [staleOut, queuedOut] = await Promise.all([staleR1, queuedR2]);
    await denied(staleOut);
    assert.equal(queuedOut, undefined);
  } finally {
    raceBoot.state.onFetch = undefined;
    launchRelease.resolve();
    await Promise.allSettled([staleR1, queuedR2]);
    leaveCutover();
    raceBoot.state.status = 200;
  }
  assert.equal(await invited(raceIsolate, raceBoot.bindings), true);
  assert.deepEqual(await ok(await call(vote, raceIsolate, raceBoot.bindings)), { requestId: vote.requestId, targetId: postId });
  // 4c. True revocation (503) during an in-flight request permanently retires the isolate.
  veryEntered = deferred<void>();
  veryRelease = deferred<void>();
  let revokedR1: Promise<Response> | undefined;
  try {
    onVeryFetch = async () => { veryEntered.resolve(); await veryRelease.promise; };
    installedRequest = true;
    revokedR1 = callAs(other, otherOpen(), raceIsolate, raceBoot.bindings);
    const revEntered = await Promise.race([
      veryEntered.promise.then(() => "entered" as const),
      revokedR1.then(() => "settled" as const, () => "settled" as const),
    ]);
    assert.equal(revEntered, "entered");
    raceBoot.state.status = 503;
    assert.equal(await invited(raceIsolate, raceBoot.bindings), undefined);
    raceBoot.state.status = 200;
    onVeryFetch = undefined;
    veryRelease.resolve();
    await denied(await revokedR1);
    installedRequest = false;
  } finally {
    onVeryFetch = undefined;
    veryRelease.resolve();
    await Promise.allSettled([revokedR1]);
    installedRequest = false;
    raceBoot.state.status = 200;
  }
  assert.equal(await invited(raceIsolate, raceBoot.bindings), undefined);
  await denied(await call(vote, raceIsolate, raceBoot.bindings));
  // 4a-ii. In-flight handler returning HTTP 200 while R2 (423) is paused inside freshPlans
  // sees the shared epoch already advanced and suppresses its reply without retiring.
  {
    let sharedEpoch = 0, sharedLost = false, sharedConfirmed = true, sharedLeases = 0;
    let bootStatus: "ok" | "cutover" = "ok";
    const sharedSuspend = () => { sharedEpoch++; sharedConfirmed = false; };
    const sharedRetire = () => { sharedLost = true; sharedConfirmed = false; };
    const sharedAdmission = Object.freeze({
      ...identity, database: app.db, installationId: plan.installationId, mode: "serve" as const,
      bootId: (++sequence).toString(16).padStart(64, "0"), generation: 2, fetcher,
      current: () => sharedLeases > 0 && !sharedLost,
      enabled: () => !sharedLost && sharedConfirmed,
      revocationsCurrent: () => !sharedLost && sharedConfirmed,
      restoreClear: () => !sharedLost && sharedLeases > 0,
    });
    const sharedBoot: LinuxSongBoot = Object.freeze({
      admission: sharedAdmission,
      originalDigest,
      launchDigest: hashText(JSON.stringify(successor) + "\n").slice(2),
      profile,
      plans,
      binding: raceBoot.bindings.NATIVE_DISCUSSION_JSON,
      upgrade: app.nextNativeRelease,
      activation: renewal.successorActivation,
      epoch: () => sharedEpoch,
      suspend: sharedSuspend,
      retire: sharedRetire,
      async acquire() {
        if (sharedLost) return;
        if (bootStatus === "cutover") { sharedSuspend(); return "cutover"; }
        const acquiredEpoch = sharedEpoch;
        let admitted = false;
        return {
          admission: sharedAdmission,
          admit() {
            if (sharedLost) throw Error();
            if (acquiredEpoch !== sharedEpoch) return false;
            sharedConfirmed = true;
            admitted = true;
            sharedLeases++;
            return true;
          },
          suspend: sharedSuspend,
          async release() {
            if (!admitted) return;
            admitted = false;
            sharedLeases--;
            if (sharedLost) throw Error();
            if (bootStatus === "cutover") { sharedSuspend(); return "cutover"; }
            if (acquiredEpoch !== sharedEpoch) return "stale";
          },
        };
      },
    });
    const sharedEnv: LinuxCommunityEnv = {
      ...installed(),
      NATIVE_DISCUSSION_JSON: raceBoot.bindings.NATIVE_DISCUSSION_JSON,
      NATIVE_APPLICATION_UPGRADE_JSON: app.nextNativeRelease,
      WEB2_PUBLISHING_ACTIVATION_JSON: renewal.successorActivation,
    };
    const sharedRelease = await web2ApplicationRelease(sharedEnv);
    const disc = linuxDiscussion(sharedBoot);
    const handlerEntered = deferred<void>();
    const handlerRelease = deferred<void>();
    const r2PlansEntered = deferred<void>();
    const r2PlansRelease = deferred<void>();
    let r1: Promise<Response> | undefined;
    let r2: Promise<Response> | undefined;
    try {
      r1 = disc.bind(sharedEnv, sharedRelease)(Date.now, async verify => {
        assert(verify);
        handlerEntered.resolve();
        await handlerRelease.promise;
        return new Response("ok", { status: 200 });
      });
      const r1Entered = await Promise.race([
        handlerEntered.promise.then(() => "entered" as const),
        r1.then(() => "settled" as const, () => "settled" as const),
      ]);
      assert.equal(r1Entered, "entered");
      onPlansFetch = async name => {
        if (name === "web2-launch.json") {
          onPlansFetch = undefined;
          r2PlansEntered.resolve();
          await r2PlansRelease.promise;
        }
      };
      enterCutover(true);
      bootStatus = "cutover";
      r2 = disc.bind(sharedEnv, sharedRelease)(Date.now, async verify => {
        assert.equal(verify, undefined);
        return new Response("deferred", { status: 200 });
      });
      const r2Entered = await Promise.race([
        r2PlansEntered.promise.then(() => "entered" as const),
        r2.then(() => "settled" as const, () => "settled" as const),
      ]);
      assert.equal(r2Entered, "entered");
      handlerRelease.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 10));
      r2PlansRelease.resolve();
      const [, r2Res] = await Promise.all([
        assert.rejects(r1, { code: "verification_unavailable", status: 503 }),
        r2,
      ]);
      assert.equal(r2Res.status, 200);
    } finally {
      onPlansFetch = undefined;
      handlerRelease.resolve();
      r2PlansRelease.resolve();
      await Promise.allSettled([r1, r2]);
      leaveCutover();
      bootStatus = "ok";
    }
    const r3 = await disc.bind(sharedEnv, sharedRelease)(Date.now, async verify => {
      assert(verify?.available?.(communityId) === true);
      return new Response("resumed", { status: 200 });
    });
    assert.equal(r3.status, 200);
  }

  // 5. A check that got no whole answer is the only temporary failure. It can fail by:
  // reviving authority or a palm scan from before it; replaying an action whose reply
  // was lost; turning a real refusal afterwards into something temporary; closing the
  // site for good when it comes before the first opening; or holding up other visitors
  // behind a check that hangs or whose visitor has left.
  let fault: "drop" | "cut" | "hang" = "drop";
  const unreachable = createServer((_req, res) => {
    if (fault === "hang") return;
    if (fault === "drop") return void res.destroy();
    res.writeHead(200, { "content-type": "application/json", "content-length": "200" });
    res.write('{"digest":"', () => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    unreachable.once("error", reject);
    unreachable.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    unreachable.closeAllConnections();
    await new Promise<void>(resolve => unreachable.close(() => resolve()));
  });
  const unreachableAddress = unreachable.address();
  assert(unreachableAddress && typeof unreachableAddress === "object");
  const down = (init?: RequestInit) => network("http://127.0.0.1:" + unreachableAddress.port + "/current", init);
  const lossBoot = rendered(2), lossIsolate = createInstalledLinuxCommunity();
  const sendLoss = (body?: object) => call(body, lossIsolate, lossBoot.bindings);
  const saved = async () => (await app.db.prepare(`SELECT (SELECT count(*) FROM song_comments) comments,
    (SELECT count(*) FROM song_commands) commands`).first<{ comments: number; commands: number }>())!;

  // 5a. Before the first opening, a lost check still leaves the start-up answer usable.
  lossBoot.state.transport = down;
  await denied(await sendLoss(next));
  lossBoot.state.transport = undefined;
  lossBoot.state.status = 425;
  await denied(await sendLoss(next));
  lossBoot.state.status = 200;
  assert.equal(await invited(lossIsolate, lossBoot.bindings), true);

  // 5b. On entry: dropped, cut off part-way, and never answered within the real limit.
  for (fault of ["drop", "cut", "hang"] as const) {
    const pending = otherOpen();
    installedRequest = true;
    assert.equal((await ok(await callAs(other, pending, lossIsolate, lossBoot.bindings))).state, "pending");
    lossBoot.state.transport = down;
    await denied(await sendLoss(next));
    const lostNonce = lossBoot.state.lastNonce;
    lossBoot.state.transport = undefined;
    await denied(await callAs(other, { ...pending, verification: "poll" }, lossIsolate, lossBoot.bindings),
      "verification_changed", 409);
    installedRequest = false;
    assert.notEqual(lossBoot.state.lastNonce, lostNonce);
    assert.deepEqual(await ok(await sendLoss(next)), changed);
  }
  fault = "drop";

  // 5c. On release, after the comment is saved: no reply, one effect, one receipt.
  let checks = 0;
  const beforeLoss = await saved();
  const lostReply = { ...command(), kind: "comment", body: "Saved once", parentId: null };
  lossBoot.state.onFetch = () => { if (++checks === 2) lossBoot.state.transport = down; };
  await denied(await sendLoss(lostReply));
  assert.equal(checks, 2);
  lossBoot.state.onFetch = undefined;
  lossBoot.state.transport = undefined;
  const afterLoss = { comments: beforeLoss.comments + 1, commands: beforeLoss.commands + 1 };
  assert.deepEqual(await saved(), afterLoss);
  const lostReceipt = await ok(await sendLoss(lostReply));
  assert.equal(lostReceipt.requestId, lostReply.requestId);
  assert.deepEqual(await ok(await sendLoss(lostReply)), lostReceipt);
  assert.deepEqual(await saved(), afterLoss);

  // 5d. Someone already admitted when another visitor's check is lost gets no reply either.
  veryEntered = deferred<void>();
  veryRelease = deferred<void>();
  let admittedR1: Promise<Response> | undefined;
  try {
    onVeryFetch = async () => { veryEntered.resolve(); await veryRelease.promise; };
    installedRequest = true;
    admittedR1 = callAs(other, otherOpen(), lossIsolate, lossBoot.bindings);
    assert.equal(await Promise.race([
      veryEntered.promise.then(() => "entered" as const),
      admittedR1.then(() => "settled" as const, () => "settled" as const),
    ]), "entered");
    lossBoot.state.transport = down;
    assert.equal(await invited(lossIsolate, lossBoot.bindings), undefined);
    lossBoot.state.transport = undefined;
    onVeryFetch = undefined;
    veryRelease.resolve();
    await denied(await admittedR1);
  } finally {
    onVeryFetch = undefined;
    lossBoot.state.transport = undefined;
    veryRelease.resolve();
    await Promise.allSettled([admittedR1]);
    installedRequest = false;
  }
  assert.equal(await invited(lossIsolate, lossBoot.bindings), true);

  // 5e. A visitor leaves during the entry check, then during the release check, with
  // another waiting behind. The work must already be registered with the runtime, and
  // the one waiting shares the failure instead of spending a whole limit of its own.
  // Node keeps abandoned work alive by itself, so this does not prove workerd does.
  const visit = (body: object) => {
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => { kept.push(work); }, passThroughOnException() {} };
    const answer = lossIsolate.fetch(new Request(url, { method: "POST", body: JSON.stringify(body), headers: {
      cookie: account.cookie, origin: deployment.origin, "x-csrf-token": account.session.csrf,
      "content-type": "application/json" } }), { ...lossBoot.bindings }, ctx as unknown as ExecutionContext);
    answer.catch(() => {});
    return { answer, kept };
  };
  const left = { ...command(), kind: "comment", body: "Left early", parentId: null };
  for (const [body, at] of [[next, 1], [left, 2]] as const) {
    const checkEntered = deferred<void>(), checkRelease = deferred<void>();
    checks = 0;
    lossBoot.state.onFetch = async () => {
      if (++checks !== at) return;
      lossBoot.state.transport = down;
      checkEntered.resolve();
      await checkRelease.promise;
    };
    const leaving = visit(body);
    try {
      assert.equal(await Promise.race([
        checkEntered.promise.then(() => "entered" as const),
        leaving.answer.then(() => "settled" as const, () => "settled" as const),
      ]), "entered");
      assert(leaving.kept.length > 0);
      const waiting = visit(next);
      for (let i = 0; i < 500 && !waiting.kept.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert(waiting.kept.length > 0);
      checkRelease.resolve();
      await Promise.all(leaving.kept);
      await denied(await waiting.answer);
      assert.equal(checks, at);
    } finally {
      checkRelease.resolve();
      await Promise.allSettled([leaving.answer]);
      lossBoot.state.onFetch = undefined;
      lossBoot.state.transport = undefined;
    }
    assert.deepEqual(await ok(await sendLoss(next)), changed);
  }
  const leftReceipt = await ok(await sendLoss(left));
  assert.equal(leftReceipt.requestId, left.requestId);
  assert.deepEqual(await saved(), { comments: afterLoss.comments + 1, commands: afterLoss.commands + 1 });

  // 5f. After a lost check, every real refusal is still permanent for this instance.
  const refusals: ((boot: ReturnType<typeof rendered>) => Partial<LinuxCommunityEnv> | void)[] = [
    boot => { boot.state.status = 503; },
    boot => { boot.state.status = 425; },
    boot => { boot.state.expiresAt = 1; },
    boot => { boot.state.digest = "a".repeat(64); },
    boot => { boot.state.replayNonce = boot.state.lastNonce; },
    boot => { boot.state.transport = async () => new Response("{"); },
    () => { files.set("web2-restore-journal.json", {}); },
    () => { files.set("web2-renewal-cutover.json", {}); },
    () => { files.set("web2-launch.json", launch); },
    () => ({ REWARDS_PROFILE_JSON: "{}" }),
    () => ({ NATIVE_DISCUSSION_JSON: rendered(2).bindings.NATIVE_DISCUSSION_JSON }),
  ];
  for (const refuse of refusals) {
    const boot = rendered(2), isolate = createInstalledLinuxCommunity(), { digest } = boot.state;
    assert.equal(await invited(isolate, boot.bindings), true);
    boot.state.transport = down;
    assert.equal(await invited(isolate, boot.bindings), undefined);
    boot.state.transport = undefined;
    const change = refuse(boot);
    assert.equal((await call(next, isolate, { ...boot.bindings, ...change })).status, 503);
    Object.assign(boot.state, { status: 200, digest, expiresAt: Date.now() + 120000, replayNonce: undefined, transport: undefined });
    for (const name of ["web2-restore-journal.json", "web2-renewal-cutover.json"]) files.delete(name);
    files.set("web2-launch.json", successor);
    assert.equal(await invited(isolate, boot.bindings), undefined);
    await denied(await call(next, isolate, boot.bindings));
  }
  // The hold of a return refuses after a lost check too, but it is not permanent.
  const holdBoot = rendered(2), holdIsolate = createInstalledLinuxCommunity();
  assert.equal(await invited(holdIsolate, holdBoot.bindings), true);
  holdBoot.state.transport = down;
  assert.equal(await invited(holdIsolate, holdBoot.bindings), undefined);
  holdBoot.state.transport = undefined;
  files.set("web2-return-hold.json", validReturnHold);
  await heldOnReturn(await call(next, holdIsolate, holdBoot.bindings));
  await heldOnReturn(await publicRead(holdIsolate, holdBoot.bindings));
  files.delete("web2-return-hold.json");
  assert.equal(await invited(holdIsolate, holdBoot.bindings), true);

  t.diagnostic("One enrollment, serialized cutover continuity, cleanup-race and interleaving checks, three stable replays and one vote change on generation two");
});
