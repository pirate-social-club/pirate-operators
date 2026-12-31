/** A community that was upgraded loses its server and comes back from an encrypted
 * copy, through the real tools, the installation that the owner approves, and the
 * real application. Ways to fail: the site starts before the owner approved; it
 * starts on the old plan or not at all; it needs a new registration; a member
 * loses an account, a song or a private result; a lesson that was begun before the
 * upgrade cannot be opened any more; the old machine's records work; a grant that
 * was signed with the largest limits of an older release is refused or rewritten. */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { isIPv4 } from "node:net";
import tls from "node:tls";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, cp, lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { heldAfterReturn } from "../services/return-hold.ts";
import { RETURN_HOLD } from "../services/return-hold-file.ts";
import { plansFolder, returnFiles } from "./fixtures/return-files.ts";
import { readPublicKey } from "../deploy/linux/community-copy-format.ts";
import { writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, signRecord } from "../deploy/linux/installed-records.ts";
import { assertStartAllowed } from "../deploy/linux/maintenance-guard.ts";
import { permitHostReturn, placeHostReturn } from "../deploy/linux/web2-host-return.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { createWeb2Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { readReturnedPlan, replaceReturnedPlan, type CommunityReturn } from "../deploy/linux/community-return-plan.ts";
import { returnedDatabase, type ReturnedSite } from "../deploy/linux/community-return-finish.ts";
import { createKey, openCopy } from "../harness/community-copy.ts";
import { OLD_LARGEST_LIMITS } from "./fixtures/old-publishing-limits.ts";
import { createBranchBInstallation } from "./fixtures/web2-branch-b-installation.ts";
import { newLesson } from "../packages/study/lesson.ts";
import { composedPractice, copyReleaseFrom, nobodyAnswers } from "./fixtures/returned-community.ts";
import { siteAddresses, siteKeys } from "./fixtures/site-keys.ts";
import { runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

const run = promisify(execFile);
const sha = (character: string) => character.repeat(64);

// An interruption may lose the last discovery, replay settlement or create twice.
// Each case starts from a separate real copy, including the original guarded retry.
const cases = (["before-intent", "before-start"] as const).flatMap((cut) =>
  (["unread", "old-site", "absent"] as const).map((answer) => ({ cut, answer })));
for (const { scenario, destroyed } of [
  ...[undefined, ...cases].map((scenario) => ({ scenario, destroyed: false })),
  { scenario: undefined, destroyed: true },
])
test(destroyed ? "a destroyed host with an unreachable former address allows placement and one start" : scenario ? `return after guard removal / ${scenario.cut} / ${scenario.answer}` :
  "an upgraded community comes back from its copy on a new machine", { timeout: 600_000 }, async (t) => {
  const f = await createBranchBInstallation(t, { limits: OLD_LARGEST_LIMITS }), { root, dirs } = f;
  /** The grant that the running site is started with. Its text is written out here
   * as it was signed, so a changed field, number or digest shows. */
  const runningGrant = async () => {
    const launch = JSON.parse(await readFile(join(dirs.plan, "web2-launch.json"), "utf8"));
    const bindings = launch.release.body.graph.applicationBindings as { name: string; text?: string }[];
    const g = JSON.parse(bindings.find(({ name }) => name === "OWNER_GRANT_JSON")!.text!), d = g.destination;
    const signed = `{"communityId":"${g.communityId}","communityOrigin":"${g.communityOrigin}",` +
      `"destination":{"chainId":6343,"postsContract":"${d.postsContract}","publisher":"${d.publisher}"},"expiresAt":${g.expiresAt},` +
      `"limits":{"pinAdds":1000000,"pinBytes":"109951162777600","postFeeWei":"10000000000000000000","recognitionRequests":1000000,"songs":100000},` +
      `"ownerWallet":"${g.ownerWallet}","policy":{"sha256":"${g.policy.sha256}","version":"${g.policy.version}"},` +
      `"schema":"pirate.owner-publishing-grant/1","validFrom":${g.validFrom}}`;
    const { sha256, ...rest } = g;
    assert.deepEqual(rest, JSON.parse(signed));
    assert.equal(sha256, "0x" + createHash("sha256").update(signed).digest("hex"));
    return signed;
  };
  const signedGrant = await runningGrant();
  const upgraded = await runOperatorCli(await f.writeOperation(), "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  assert.equal(await runningGrant(), signedGrant);
  const before = await f.observe();

  // The server is lost. What it held, in the folders that setup gives a site.
  const [container] = (await f.docker.readState()).containers.filter((row) => row.State.Running);
  await run(f.docker.docker, ["container", "stop", "--time", "30", container!.Id]);
  // The member is at 3 of 10 in a lesson that names the settings of the first release.
  const lessonId = "lesson-half-finished";
  {
    const db = new DatabaseSync(await returnedDatabase(dirs.database));
    const { community_id: communityId } = db.prepare("SELECT community_id FROM study_lessons").get() as { community_id: string };
    const song = { chainId: 6343, postsContract: "0x" + "1".repeat(40), communityId, postId: f.song.postId, lyricRevision: 1 };
    const state = newLesson(song, Array.from({ length: 10 }, (_, i) => ({ ...song, lineId: "0x" + String(i + 1).padStart(64, "0"),
      lineVersion: 1, text: `Line ${i + 1}`, language: "en", manifestDigest: "0x" + sha("5") })), Date.now() - 60_000, "script_aware_token_phonetic_v5");
    for (const item of state.items.slice(0, 3)) Object.assign(item, { presentations: 1, mastered: true, resolved: true, firstPassOutcome: "correct" });
    db.prepare(`INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,song_json,state_json,started_at) VALUES(?,?,?,?,?,?,?)`)
      .run(lessonId, f.member.accountId, communityId, "lesson-request-half", JSON.stringify(song), JSON.stringify({ ...state,
        presentationCount: 3, currentIndex: 3, privateV5: { schema: "pirate.study-private-entry/5", version: 5,
          publication: { kind: "private" }, profileHash: f.studyProfileHash, learner: f.member.wallet } }), state.startedAt);
    const boundLesson = db.prepare(`INSERT INTO native_business_bindings(kind,record_id,account_id,request_id,original_digest,lesson_id)
      SELECT 'learning',b.lesson_id,b.account_id,b.request_id,o.original_digest,b.lesson_id
      FROM native_application_original o
      JOIN study_lessons b ON b.lesson_id=? AND b.account_id=? AND b.request_id=?
      WHERE o.singleton=1 AND b.community_id=json_extract(o.original_json,'$.record.body.draft.enrollment.communityId')`)
      .run(lessonId, f.member.accountId, "lesson-request-half");
    assert.equal(Number(boundLesson.changes), 1, "expected native learning binding for half-finished lesson");
    // Counted streak days and the moment counting began. Nothing can count them again.
    for (const [key, value] of [["launchDayStart:v1:" + communityId, '{"at":1794000000}'],
      ["launchDay:v1:6343:0x1:" + communityId + ":study:day", '{"kept":true}'], ["launchDayCounted:lesson", '{"version":1}']])
      db.prepare("INSERT OR REPLACE INTO karaoke_state(key,value) VALUES(?,?)").run(key!, value!);
    db.close();
  }
  const rows = await f.storedRows();
  const docker = await f.docker.readState();
  docker.containers = [];
  docker.daemonId = "DAEMON-NEW-MACHINE-01";
  await f.docker.writeState(docker);
  const lost = (...path: string[]) => join(root, "lost", ...path);
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, value instanceof Uint8Array || typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  };
  for (const [from, to] of [[dirs.database, "state/data/db"], [dirs.objects, "state/data/objects"], [f.wizardDir, "state/wizard"],
    [dirs.plan, "state/plans"], [dirs.admission, "state/admission"]] as const) {
    await mkdir(dirname(lost(to)), { recursive: true, mode: 0o700 });
    await rename(from, lost(to));
    await mkdir(from, { mode: 0o700 });
  }
  await run("chmod", ["-R", "go-rwx", lost()]);
  for (const [name, key] of Object.entries(siteKeys)) await put(lost(name), key);
  await put(lost("keys/issuer/issuer-ed25519.pkcs8.der"), f.signingKey);
  await put(lost("keys/issuer/issuer-public.json"), { schema: "pirate.web2-host-issuer-public/1", trust: f.trust,
    issuerDigest: canonicalPublicKeyIdentity(f.trust) });
  const inputs = ["upstream-ca.crt"];
  for (const name of inputs) await put(lost("state/inputs", name), name);
  await put(lost("setup/public/identities.json"), { hostname: f.originHost, addresses: siteAddresses, durableScope: f.durableScope,
    upstreamCaSha256: createHash("sha256").update("upstream-ca.crt").digest("hex") });
  await put(lost("setup/public/host-0123456789abcdef/provision.json"), { dns: { serverIpv4: "127.0.0.4" }, rpcTransportUrl: f.proxyUrl });
  await put(lost("state/service/service-secrets/backend.json"), { bindingPolicy: signRecord(f.gen5PolicyBody, f.trust, f.signingKey) });

  const { privateKey, publicKey } = await createKey(join(root, "copy-key")), copy = join(root, "a.copy"), opened = join(root, "opened");
  const written = await writeCommunityCopy({ site: f.installationId, publicKey: readPublicKey(await readFile(publicKey)),
    out: createWriteStream(copy), state: lost("state"), keys: lost("keys"), setup: lost("setup"), steps: Buffer.from("{}"),
    ...copyReleaseFrom(f.gen5PolicyBody.graph.migrationPlanFile),
    policy: { keys: [], tokens: [] }, readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
  assert.deepEqual(written.notComplete, []);
  await rm(lost(), { recursive: true });
  await openCopy({ copy, privateKeyFile: privateKey, folder: opened });

  // What a copy leaves out because setup makes it again. The new machine has none of the old.
  for (const path of [dirs.control, dirs.resources, dirs.output, dirs.maintenance]) {
    await rm(path, { recursive: true });
    await mkdir(path, { mode: 0o700 });
  }

  let retryLookup: ((query: Buffer) => boolean) | undefined;
  t.after(await nobodyAnswers((query) => retryLookup?.(query) ?? false));

  // The operator already confirmed destruction. An unreachable former address
  // can otherwise block placement even when both name lookups succeeded.
  let unreachable = 0;
  if (destroyed) {
    const { connect } = tls;
    const offline = new Proxy(connect, { apply(target, self, args) {
      const options = args[0];
      if (options?.host !== "127.0.0.4" || options.port !== 443 || options.servername !== f.originHost)
        return Reflect.apply(target, self, args);
      unreachable++;
      if (unreachable === 1) t.diagnostic("former address reports EHOSTUNREACH during placement");
      const socket = Object.assign(new EventEmitter(), { destroy() {} });
      queueMicrotask(() => socket.emit("error", Object.assign(Error("unreachable"), { code: "EHOSTUNREACH" })));
      return socket;
    } });
    Object.assign(tls, { connect: offline });
    syncBuiltinESMExports();
    t.after(() => { Object.assign(tls, { connect }); syncBuiltinESMExports(); });
  }

  // Setup on the new machine.
  for (const path of ["data", "plans", "service", "keys", "setup/public", "maintenance"]) await mkdir(join(root, path), { recursive: true, mode: 0o700 });
  await chmod(join(root, "setup"), 0o755); // As setup makes it. community-return-server.test.ts has its real owners.
  await rm(join(root, "service"), { recursive: true });
  await mkdir(join(root, "service"), { mode: 0o700 });
  await writeFile(join(opened, "copy-sha256"), sha("a") + "\n", { mode: 0o600 }); // The receiving script does it.
  const placed = await placeHostReturn({ opened, copySha256: sha("a"), state: root, keys: join(root, "keys"), setup: join(root, "setup"),
    hostname: f.originHost, serverIpv4: "127.0.0.9", oldServer: "127.0.0.4",
    migrationPlan: f.gen5PolicyBody.graph.migrationPlanFile });
  assert("placed" in placed);
  if (destroyed) assert(unreachable > 0, "setup skipped the former address");
  const gen5 = composedPractice(f.gen5PolicyBody, placed), body: Web2RuntimeBindingPolicy = { ...gen5, generation: 1,
    target: { ...gen5.target, daemonId: docker.daemonId },
    hostFingerprint: canonicalDigest({ machineId: (await readFile("/etc/machine-id", "utf8")).trim(), daemonId: docker.daemonId,
      installationId: f.installationId, stateRoot: root }) };
  delete body.retiredBindingPolicyFile;
  delete body.retiredBindingPolicyDigest;
  await put(join(root, "provision.json"), { bindingPolicyBody: body });
  await permitHostReturn({ state: root, plans: dirs.plan, issuerDir: join(root, "keys/issuer"), provision: join(root, "provision.json") });
  // This fixture keeps its stores in other folders than setup does.
  for (const [from, to] of [["data/db", dirs.database], ["data/objects", dirs.objects]] as const) {
    await rm(to, { recursive: true });
    await cp(join(root, from), to, { recursive: true });
    await run("chmod", ["-R", "go-rwx", to]);
  }
  // Setup read the accounts some minutes before the owner is ready.
  const site = JSON.parse(await readFile(join(root, "returned/site.json"), "utf8"));
  await writeFile(join(root, "returned/site.json"), JSON.stringify({ ...site, readAt: site.readAt - 600_000 }), { mode: 0o600 });
  await chmod(join(root, "returned/site.json"), 0o600);

  // The owner approves the new plan as the Wizard asks for it. No registration.
  await f.freshSafeBlock();
  const service = await f.openControlService(f.gen5Bootstrap, signRecord(body, f.trust, f.signingKey), { sign: true });
  t.after(() => service.close().catch(() => undefined)); // Only for a test that failed before its end.
  const { port } = service.installation;
  const store = await createWeb2Journal(f.wizardDir, f.hosted.policy, f.installationId, () => Math.floor(Date.now() / 1000));
  assert.equal(store.journal.phase, "registered");
  assert.equal(store.journal.installPlan, null);
  const plan = await port.prepare(store.enrollmentDraft());
  const selection = { planId: plan.planId, planDigest: plan.planDigest };
  await assert.rejects(port.apply(selection), /community_return_not_approved/);
  await assert.rejects(assertStartAllowed(dirs.maintenance), /deployment_in_maintenance/);
  assert.equal((await f.docker.readState()).containers.length, 0);
  assert.equal((await readdir(dirs.plan)).includes("web2-start-intent.json"), false);
  await port.checkRegisteredApproval!(selection, await f.approve(plan.binding));
  // First prove an unreadable return-hold path fails before settlement or plan
  // replacement; then stop after replacement commits while the guard remains.
  const hold = join(dirs.plan, RETURN_HOLD), guard = join(dirs.maintenance, "maintenance-guard.json");
  const guardBytes = await readFile(guard), { counts } = await f.docker.readState(), sends = f.hosted.state.sendCount;
  const stillStopped = async () => {
    assert.deepEqual(await readFile(guard), guardBytes);
    await assert.rejects(assertStartAllowed(dirs.maintenance), /deployment_in_maintenance/);
    await assert.rejects(lstat(join(dirs.plan, "web2-start-intent.json")), { code: "ENOENT" });
    const state = await f.docker.readState();
    assert.equal(state.containers.length, 0);
    assert.deepEqual(state.counts, counts);
    assert.equal(f.hosted.state.sendCount, sends);
  };
  const file = await returnedDatabase(dirs.database);
  const readPlanState = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT original_digest,original_json FROM native_application_original WHERE singleton=1").get()!;
      const sessions = Number(db.prepare("SELECT COUNT(*) AS count FROM community_sessions").get()!.count);
      const challenges = Number(db.prepare("SELECT COUNT(*) AS count FROM login_challenges").get()!.count);
      const sessionBindings = Number(db.prepare("SELECT COUNT(*) AS count FROM native_business_bindings WHERE kind='session'").get()!.count);
      const survivingBindings = Number(db.prepare("SELECT COUNT(*) AS count FROM native_business_bindings WHERE kind<>'session' AND original_digest=?").get(row.original_digest!)!.count);
      const textHolds = Number(db.prepare("SELECT COUNT(*) AS count FROM karaoke_state WHERE key LIKE 'communityReturn:profileText:%'").get()!.count);
      return {
        digest: String(row.original_digest),
        originalJson: String(row.original_json),
        activeRelease: db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_pirate_web2_active_release'").get(),
        mismatchedBinding: db.prepare("SELECT 1 FROM native_business_bindings WHERE original_digest<>?").get(row.original_digest!),
        schema: db.prepare("PRAGMA schema_version").get(),
        sessions,
        challenges,
        sessionBindings,
        survivingBindings,
        textHolds,
      };
    } finally { db.close(); }
  };
  const sourceBindings = rows.native_business_bindings ?? [];
  const sourceSessionBindings = sourceBindings.filter(
    (row) => (JSON.parse(String(row)) as { kind: string }).kind === "session",
  );
  const sourceSurvivingBindings = sourceBindings.filter(
    (row) => (JSON.parse(String(row)) as { kind: string }).kind !== "session",
  );
  assert((rows.community_sessions?.length ?? 0) >= 2, "expected source sessions before copy");
  assert((rows.login_challenges?.length ?? 0) >= 2, "expected source login challenges before copy");
  assert(sourceSessionBindings.length >= 2, "expected source session bindings before copy");
  assert(sourceSurvivingBindings.length >= 1, "expected surviving non-session binding before copy");
  const copiedRows: Record<string, unknown[]> = {
    ...rows,
    community_sessions: [],
    login_challenges: [],
    native_business_bindings: sourceSurvivingBindings,
  };
  const precommit = readPlanState();
  assert.equal(precommit.sessions, 0, "expected copy to omit sessions before return settlement");
  assert.equal(precommit.challenges, 0, "expected copy to omit login challenges before return settlement");
  assert.equal(precommit.sessionBindings, 0, "expected copy to omit session bindings before return settlement");
  assert.equal(precommit.survivingBindings, sourceSurvivingBindings.length, "expected surviving non-session binding before return settlement");
  assert.equal(precommit.textHolds, 0, "unexpected profile text holds before return settlement");
  assert.notEqual(precommit.activeRelease, undefined, "expected active release table before replacement");
  assert.equal(precommit.mismatchedBinding, undefined);
  assert.notEqual(canonicalDigest(JSON.parse(precommit.originalJson).record.body), selection.planDigest);
  assert.equal(rows.community_profiles?.length, 2);
  assert.deepEqual(await f.storedRows(), copiedRows);
  await mkdir(hold, { mode: 0o700 });
  const precommitSettlements = { sessions: 0, challenges: 0 };
  const { exec: realExec } = DatabaseSync.prototype;
  try {
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "DELETE FROM community_sessions") precommitSettlements.sessions++;
      if (sql === "DELETE FROM login_challenges") precommitSettlements.challenges++;
      return realExec.call(this, sql);
    };
    await assert.rejects(port.apply(selection), { code: "EISDIR" });
  } finally {
    DatabaseSync.prototype.exec = realExec;
  }
  await stillStopped();
  assert.deepEqual(precommitSettlements, { sessions: 0, challenges: 0 }, "EISDIR reached settlement");
  const keptPlan = await readFile(join(root, "returned/plan.json"), "utf8");
  const afterPrecommit = readPlanState();
  assert.equal(afterPrecommit.digest, JSON.parse(keptPlan).digest);
  assert.deepEqual(afterPrecommit, precommit);
  assert.deepEqual(await f.storedRows(), copiedRows);
  assert((await lstat(hold)).isDirectory());
  await rmdir(hold);
  await assert.rejects(lstat(hold), { code: "ENOENT" });
  t.diagnostic("EISDIR on return hold path refused before settlement and plan replacement");

  const postcommitCut = Error("postcommit_before_guard_removal");
  let guardRemovals = 0;
  const postcommitSettlements = { sessions: 0, challenges: 0 };
  const { rm: realRm } = fs;
  const cutGuardRemoval: typeof realRm = async (path, options) => {
    if (path === guard) {
      guardRemovals++;
      throw postcommitCut;
    }
    return realRm(path, options);
  };
  try {
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "DELETE FROM community_sessions") postcommitSettlements.sessions++;
      if (sql === "DELETE FROM login_challenges") postcommitSettlements.challenges++;
      return realExec.call(this, sql);
    };
    Object.assign(fs, { rm: cutGuardRemoval });
    syncBuiltinESMExports();
    await assert.rejects(port.apply(selection), (error: unknown) => error === postcommitCut);
  } finally {
    DatabaseSync.prototype.exec = realExec;
    Object.assign(fs, { rm: realRm });
    syncBuiltinESMExports();
  }
  assert.deepEqual(postcommitSettlements, { sessions: 1, challenges: 1 }, "postcommit did not settle sessions and challenges once");
  assert.equal(guardRemovals, 1, "postcommit interruption did not reach guard removal");
  await stillStopped();
  const committedHold = await readFile(hold);
  const committedHoldBody = JSON.parse(committedHold.toString("utf8")) as {
    schema: string;
    copySha256: string;
    returnId: string;
    copiedAt?: string;
  };
  assert.equal(new Date(committedHoldBody.copiedAt ?? "").toISOString(), committedHoldBody.copiedAt, "the time that the copy itself names");
  assert.equal(committedHoldBody.schema, "pirate.community-return-hold/1");
  assert.equal(committedHoldBody.copySha256, sha("a"));
  assert.match(committedHoldBody.returnId, /^[a-f0-9]{64}$/);
  const committedPlan = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT original_digest,original_json FROM native_application_original WHERE singleton=1").get()!;
      assert.equal(canonicalDigest(JSON.parse(String(row.original_json)).record.body), selection.planDigest);
      assert.notEqual(row.original_digest, JSON.parse(keptPlan).digest);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_pirate_web2_active_release'").get(), undefined);
      assert.equal(db.prepare("SELECT 1 FROM native_business_bindings WHERE original_digest<>?").get(row.original_digest!), undefined);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM native_business_bindings WHERE kind='learning' AND record_id=? AND original_digest=?").get(lessonId, row.original_digest!)!.count), 1);
      // Replaying the replacement drops and recreates triggers even for identical rows.
      return { digest: row.original_digest, schema: db.prepare("PRAGMA schema_version").get() };
    } finally { db.close(); }
  };
  const committed = committedPlan(), settled = await f.storedRows();
  const afterPostcommit = readPlanState();
  assert.equal(afterPostcommit.sessions, 0, "unexpected sessions after return settlement");
  assert.equal(afterPostcommit.challenges, 0, "unexpected login challenges after return settlement");
  assert.equal(afterPostcommit.sessionBindings, 0, "unexpected session bindings after return settlement");
  assert.equal(afterPostcommit.survivingBindings, sourceSurvivingBindings.length, "surviving non-session binding was not rebound to the new plan");
  assert.equal(afterPostcommit.textHolds, 2, "profile text holds were not recorded for both profiles");
  const communityId = (before["owner profile"]!.body as { profile: { communityId: string } }).profile.communityId;
  const expectedTextHolds = [f.owner.accountId, f.member.accountId].map((accountId) => JSON.stringify({
    key: `communityReturn:profileText:${communityId}:${accountId}`,
    value: JSON.stringify({ heldRevision: 1, active: 1 }),
  })).sort();
  assert.deepEqual(settled.community_profiles, rows.community_profiles);
  assert.equal(settled.karaoke_state!.filter(row => String(row).includes("launchDay")).length, 3, "counted days were lost");
  const permit = JSON.parse(await readFile(join(dirs.plan, "web2-return.json"), "utf8"));
  const marker = { key: "communityReturn:current", value: JSON.stringify({
    returnId: committedHoldBody.returnId, copySha256: sha("a"), permitSha256: canonicalDigest(permit),
  }) };
  assert.deepEqual(settled.karaoke_state, [...(rows.karaoke_state ?? []), ...expectedTextHolds, JSON.stringify(marker)].sort());
  assert.equal(await readFile(join(root, "returned/plan.json"), "utf8"), keptPlan);
  t.diagnostic("replacement committed with the original guard intact and no start");

  if (!scenario && !destroyed) {
    // Already committed. No retry may create another ID or settle on incomplete evidence.
    let settlements = 0;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === "DELETE FROM community_sessions") settlements++;
      return realExec.call(this, sql);
    };
    try {
      await rm(hold);
      await assert.rejects(port.apply(selection), { code: "ENOENT" });
      await assert.rejects(lstat(hold), { code: "ENOENT" });
      await stillStopped();
      await put(hold, { ...committedHoldBody, returnId: sha("b") });
      await assert.rejects(port.apply(selection), /community_return_hold_changed/);
      await stillStopped();
      await put(hold, committedHold);
      const db = new DatabaseSync(file);
      try {
        db.prepare("DELETE FROM karaoke_state WHERE key=?").run(marker.key);
        await assert.rejects(port.apply(selection), /community_return_hold_changed/);
        await stillStopped();
        db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)").run(marker.key, marker.value);
      } finally { db.close(); }
      assert.equal(settlements, 0);
      assert.deepEqual(await f.storedRows(), settled);
    } finally { DatabaseSync.prototype.exec = realExec; }
  }

  // The first discovery must finish before the account reads. Never count UDP
  // packets as checks. Refuse the next lookup only after all real counts match.
  const expected = Object.values((site as ReturnedSite).accounts);
  const pending = new Map(expected.map(({ address, transactions }) => [address.toLowerCase(), transactions]));
  assert(pending.size > 0);
  const labels = f.originHost.split(".").map((label) => Buffer.from([label.length, ...Buffer.from(label)]));
  const name = Buffer.concat([...labels, Buffer.of(0)]);
  const initial = new Set<number>(), refused = new Set<number>();
  const readCount = f.hosted.client.getTransactionCount;
  const spy = t.mock.method(f.hosted.client, "getTransactionCount", async (request: Parameters<typeof readCount>[0]) => {
    const value = await readCount(request);
    const address = request.address.toLowerCase();
    if (initial.has(1) && initial.has(28) && pending.get(address) === value) pending.delete(address);
    return value;
  });
  retryLookup = (query) => {
    const end = 12 + name.length;
    if (query.length < end + 4 || !query.subarray(12, end).equals(name)) return false;
    const type = query.readUInt16BE(end);
    if (type !== 1 && type !== 28) return false;
    if (pending.size) { initial.add(type); return false; }
    if (!existsSync(guard)) return false;
    refused.add(type);
    return true;
  };
  const outcome = await port.apply(selection).then((result) => result.state, (error: unknown) => {
    if (!(error instanceof Error)) throw error;
    return error;
  });
  retryLookup = undefined;
  spy.mock.restore();
  const unread = outcome instanceof Error && outcome.message === "community_return_address_unread";
  const afterRetry = await f.docker.readState();
  t.diagnostic(`retry first families=${initial.size}, unmatched accounts=${pending.size}, refused families=${refused.size}, ` +
    `guard=${existsSync(guard)}, intent=${existsSync(join(dirs.plan, "web2-start-intent.json"))}, ` +
    `starts=${afterRetry.counts.start - counts.start}, address unread=${unread}`);
  if (outcome instanceof Error && !unread) throw outcome;
  assert.equal(pending.size, 0, "first discovery and account reads did not finish");
  assert(refused.size > 0, "retry skipped fresh discovery after the initial checks");
  assert(unread, "expected community_return_address_unread");
  await stillStopped();
  assert.deepEqual(committedPlan(), committed);
  assert(await readFile(join(root, "returned/plan.json"), "utf8") === keptPlan, "saved plan changed");
  assert(JSON.stringify(await f.storedRows()) === JSON.stringify(settled), "retry changed settled rows");
  const retryHold = await readFile(hold);
  assert.deepEqual(retryHold, committedHold);

  const resumeAfterCut = async ({ cut, answer }: typeof cases[number]) => {
    const intentFile = join(dirs.plan, "web2-start-intent.json"), baseline = join(root, "returned/site.json");
    const siteBytes = await readFile(baseline), saved: ReturnedSite = JSON.parse(siteBytes.toString());
    assert.equal(saved.hostname, f.originHost);
    assert.equal(saved.old.length, 1);
    assert(isIPv4(saved.old[0]!) && saved.old[0]!.startsWith("127.") && !saved.own.includes(saved.old[0]!));
    const created = cut === "before-start", interruption = Error(cut);
    let stage: "cut" | "fault" | "clean" = "cut";
    const families = new Set<number>(), matched = new Set<string>();
    const effects: string[] = [], early: string[] = [];
    let probes = 0, refusedAAAA = false, settlements = 0;
    const complete = () => families.has(1) && families.has(28) && probes > 0 &&
      expected.every(({ address }) => matched.has(address.toLowerCase()));
    let atStart: ReturnType<typeof committedPlan> | undefined;
    const effect = (what: string) => {
      effects.push(what);
      if (what === "start") atStart = committedPlan();
      if (stage === "clean" && !complete()) early.push(what);
    };
    const { link } = fs, { spawn } = childProcess, { connect } = tls, { exec } = DatabaseSync.prototype;
    const reread = t.mock.method(f.hosted.client, "getTransactionCount", async (request: Parameters<typeof readCount>[0]) => {
      const value = await readCount(request), key = request.address.toLowerCase();
      if (probes && families.has(1) && families.has(28) &&
          expected.some(({ address, transactions }) => address.toLowerCase() === key && transactions === value)) matched.add(key);
      return value;
    });
    try {
      // Fail just before the intent becomes visible, or after a real create
      // and inspect, just before spawning the disposable start command.
      const linkIntent: typeof link = async (from, to) => {
        if (to === intentFile) {
          if (stage === "cut" && !created) throw interruption;
          effect("intent");
        }
        return link(from, to);
      };
      const observedSpawn = new Proxy(spawn, { apply(target, self, args) {
        const [command, argv] = args;
        if (command === f.docker.docker && Array.isArray(argv) && argv[4] === "container" &&
            (argv[5] === "create" || argv[5] === "start")) {
          if (stage === "cut" && created && argv[5] === "start") throw interruption;
          effect(argv[5]);
        }
        return Reflect.apply(target, self, args);
      } });
      // A real, unconditional session purge also detects a no-op settlement
      // replay. Calibrate against the guarded apply before trusting this count.
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === "DELETE FROM community_sessions") settlements++;
        return exec.call(this, sql);
      };
      const observedConnect = new Proxy(connect, { apply(target, self, args) {
        const options = args[0];
        if (options?.host === saved.old[0] && options.port === 443 && options.servername === saved.hostname) {
          probes++;
          if (stage !== "cut") {
            // A different certificate gives a definite negative control without
            // treating a timeout as absence. Keep the real hostname comparison.
            const san = stage === "fault" && answer === "old-site" ? saved.hostname : "unrelated.invalid";
            const peer = Object.assign(new EventEmitter(), { destroy() {},
              getPeerCertificate: () => ({ subjectaltname: "DNS:" + san }) });
            queueMicrotask(() => peer.emit("secureConnect"));
            return peer;
          }
        }
        return Reflect.apply(target, self, args);
      } });
      Object.assign(fs, { link: linkIntent });
      Object.assign(childProcess, { spawn: observedSpawn });
      Object.assign(tls, { connect: observedConnect });
      syncBuiltinESMExports();
      await assert.rejects(port.apply(selection), (error: unknown) => error === interruption);
      await assert.rejects(lstat(guard), { code: "ENOENT" });
      const held = await readFile(hold), stopped = await f.docker.readState();
      assert.equal(JSON.parse(held.toString()).copySha256, sha("a"));
      assert.deepEqual(effects, created ? ["intent", "create"] : []);
      assert.deepEqual(stopped.counts, { ...counts, create: counts.create + Number(created) });
      assert.equal(stopped.containers.length, Number(created));
      const prior = created ? await readFile(intentFile) : undefined;
      if (prior) {
        const { planId, planDigest } = JSON.parse(prior.toString());
        assert.deepEqual({ planId, planDigest }, selection);
        const { Status, Running, Pid, StartedAt } = stopped.containers[0]!.State;
        assert.deepEqual([Status, Running, Pid, StartedAt], ["created", false, 0, ""]);
      }
      t.diagnostic(`cut=${cut} guard absent, created=${stopped.containers.length}, starts=${stopped.counts.start - counts.start}`);
      assert.equal(settlements, 1, "guarded settlement witness missing or repeated");
      const unchanged = async () => {
        if (prior) assert.deepEqual(await readFile(intentFile), prior);
        else await assert.rejects(lstat(intentFile), { code: "ENOENT" });
        assert.deepEqual(await readFile(hold), held);
        assert.deepEqual(await readFile(baseline), siteBytes);
        assert(await readFile(join(root, "returned/plan.json"), "utf8") === keptPlan);
        assert.deepEqual(committedPlan(), committed);
        assert(JSON.stringify(await f.storedRows()) === JSON.stringify(settled), "post-cut settlement changed");
        assert.equal(settlements, 1);
        assert.equal(f.hosted.state.sendCount, sends);
        const state = await f.docker.readState();
        assert.deepEqual(state.counts, stopped.counts);
        assert.deepEqual(state.containers.map(({ Id, State }) => [Id, State]), stopped.containers.map(({ Id, State }) => [Id, State]));
      };
      await unchanged();
      const begin = (next: "fault" | "clean") => {
        stage = next;
        families.clear();
        matched.clear();
        probes = effects.length = 0;
        retryLookup = (query) => {
          const end = 12 + name.length;
          if (query.length < end + 4 || !query.subarray(12, end).equals(name)) return false;
          const type = query.readUInt16BE(end);
          if (type === 1 || type === 28) families.add(type);
          if (next !== "fault" || answer !== "unread" || type !== 28) return false;
          refusedAAAA = true;
          return true;
        };
      };
      if (answer !== "absent") {
        begin("fault");
        const result = await port.apply(selection).then((value) => value.state, (error: unknown) => error);
        t.diagnostic(`fault families=${families.size} probes=${probes} effects=${effects.join(",")} settlements=${settlements}`);
        if (!(result instanceof Error)) assert.fail("discovery did not block resume");
        assert.equal(result.message, answer === "unread" ? "community_return_address_unread" : "community_return_old_site_answers");
        if (answer === "unread") assert(refusedAAAA && families.has(1));
        else assert(families.has(1) && families.has(28) && probes > 0);
        assert.deepEqual(effects, []);
        await unchanged();
      }
      begin("clean");
      const running = await port.apply(selection);
      t.diagnostic(`clean families=${families.size} probes=${probes} accounts=${matched.size} effects=${effects.join(",")} settlements=${settlements}`);
      assert.deepEqual(effects, created ? ["start"] : ["intent", "create", "start"]);
      assert.deepEqual(atStart, committed);
      assert.deepEqual(early, [], "effects preceded fresh discovery and matching account reads");
      assert.equal(settlements, 1);
      assert.deepEqual(await readFile(hold), held);
      assert.deepEqual(await readFile(baseline), siteBytes);
      assert(await readFile(join(root, "returned/plan.json"), "utf8") === keptPlan);
      if (prior) {
        assert.deepEqual(await readFile(intentFile), prior);
        assert.equal((await f.docker.readState()).containers[0]!.Id, stopped.containers[0]!.Id);
      }
      return running;
    } finally {
      retryLookup = undefined;
      reread.mock.restore();
      DatabaseSync.prototype.exec = exec;
      Object.assign(fs, { link });
      Object.assign(childProcess, { spawn });
      Object.assign(tls, { connect });
      syncBuiltinESMExports();
    }
  };
  const beforeStart = unreachable;
  const observation = scenario ? await resumeAfterCut(scenario) : await port.apply(selection);
  if (destroyed) assert(unreachable > beforeStart, "first start skipped the former address");
  if (retryHold) assert.deepEqual(await readFile(hold), retryHold);
  assert.equal(observation.state, "running");
  const recovered = await f.docker.readState();
  assert.equal(recovered.counts.create, counts.create + 1);
  assert.equal(recovered.counts.start, counts.start + 1);
  const intent = JSON.parse(await readFile(join(dirs.plan, "web2-start-intent.json"), "utf8"));
  assert.deepEqual({ planId: intent.planId, planDigest: intent.planDigest }, selection);
  assert.equal(f.hosted.state.sendCount, sends);
  assert.equal(await runningGrant(), signedGrant);

  // Everyone who was signed in signs in again; what they had is there.
  await assert.rejects(lstat(join(dirs.maintenance, "maintenance-guard.json")), { code: "ENOENT" });
  const { returnId, copySha256: heldCopy } = JSON.parse(await readFile(join(dirs.plan, RETURN_HOLD), "utf8"));
  assert.equal(heldCopy, sha("a"));
  // Signed in on the lost server, and in the copy, is not signed in here.
  await f.ready();
  for (const { cookie } of [f.owner, f.member])
    assert.equal((await f.call("/api/session", { headers: { cookie } })).status, 401);
  Object.assign(f.owner, await f.signIn(f.hosted.accounts.controller));
  Object.assign(f.member, await f.signIn(f.hosted.accounts.stranger));
  // The member goes on with the lesson, and the finished ones are still listed.
  const lesson = await f.call(`/api/study/lessons/${lessonId}`, { headers: { cookie: f.member.cookie, origin: f.origin,
    "x-csrf-token": f.member.csrf, "x-study-account": f.member.wallet } });
  assert.equal(lesson.status, 200, lesson.body.toString("utf8"));
  const { status, progress, current } = JSON.parse(lesson.body.toString("utf8"));
  assert.deepEqual([status, progress.resolved, progress.total, current.line.text], ["active", 3, 10, "Line 4"]);
  const after = await f.observe(), kept = await f.storedRows();
  type ObservedProfileView = {
    profile: {
      schema: string;
      communityId: string;
      authorId: string;
      revision: number;
      displayName: string | null;
      bio: string | null;
      avatarRef: string | null;
      coverRef: string | null;
      returnHeld?: true;
    };
    [key: string]: unknown;
  };
  const expectedNames: Record<string, string> = {
    "owner profile": "Harbor Steward",
    "member profile": "Tide Singer",
    "owner activity": "Harbor Steward",
    "member activity": "Tide Singer",
  };
  const ownerProfileLabels = new Set(["owner profile", "member profile"]);
  const publicProfileLabels = new Set(["owner activity", "member activity"]);
  for (const label of [...ownerProfileLabels, ...publicProfileLabels]) {
    assert(Object.hasOwn(before, label), `missing pre-return observation: ${label}`);
    assert(Object.hasOwn(after, label), `missing post-return observation: ${label}`);
  }
  const heldProfile = (label: string, read: { status: number; body: unknown }, ownerView: boolean) => {
    assert.equal(read.status, 200, label);
    const body = read.body as ObservedProfileView;
    const expectedName = expectedNames[label]!;
    assert.equal(body.profile.revision, 1, label);
    assert.equal(body.profile.displayName, expectedName, label);
    assert.equal(body.profile.bio, `${expectedName} before the upgrade`, label);
    assert.equal(body.profile.avatarRef, null, label);
    assert.equal(body.profile.coverRef, null, label);
    assert.equal(Object.hasOwn(body.profile, "returnHeld"), false, label);
    return {
      status: read.status,
      body: {
        ...body,
        profile: {
          ...body.profile,
          displayName: null,
          bio: null,
          avatarRef: null,
          coverRef: null,
          ...(ownerView ? { returnHeld: true as const } : {}),
        },
      },
    };
  };
  for (const [label, read] of Object.entries(before)) {
    if (/session/.test(label)) continue;
    if (ownerProfileLabels.has(label)) {
      assert.deepEqual(after[label], heldProfile(label, read, true), label);
    } else if (publicProfileLabels.has(label)) {
      assert.deepEqual(after[label], heldProfile(label, read, false), label);
      assert.equal(Object.hasOwn((after[label]!.body as ObservedProfileView).profile, "returnHeld"), false, label);
    } else {
      assert.deepEqual(after[label], read, label);
    }
  }
  const moving = new Set(["_pirate_web2_schema", "_pirate_linux_migrations", "_pirate_web2_active_release", "native_application_original",
    "native_business_bindings", "native_readback_nonces", "chain_scan_state", "community_sessions", "login_challenges"]);
  const gone = Object.entries(rows).filter(([table]) => !moving.has(table)).flatMap(([table, saved]) =>
    saved.filter((row) => !(kept[table] ?? []).includes(row)).map((row) => `${table}: ${String(row).slice(0, 200)}`));
  assert.deepEqual(gone, []);
  assert.deepEqual(kept.community_profiles, rows.community_profiles);
  const keptTextHolds = (kept.karaoke_state ?? []).filter((row) =>
    String((JSON.parse(String(row)) as { key: string }).key).startsWith("communityReturn:profileText:"));
  assert.deepEqual(keptTextHolds, expectedTextHolds);

  // The owner releases payouts. A member cannot.
  const release = async (who: typeof f.owner) => {
    const { csrf } = JSON.parse((await f.call("/api/session", { headers: { cookie: who.cookie } })).body.toString("utf8"));
    return (await f.call("/api/operator/return/release", { method: "POST", body: JSON.stringify({ work: "payouts" }),
      headers: { cookie: who.cookie, origin: f.origin, "x-csrf-token": csrf, "content-type": "application/json" } })).status;
  };
  assert.equal(await release(f.member), 403);
  assert.equal(await release(f.owner), 200);

  // That release is in the next copy, and frees nothing after the next return.
  const [running] = (await f.docker.readState()).containers.filter((row) => row.State.Running);
  await run(f.docker.docker, ["container", "stop", "--time", "30", running!.Id]);
  const next = join(root, "next"), again = join(root, "again.copy");
  await mkdir(join(next, "state/data"), { recursive: true, mode: 0o700 });
  await cp(dirs.database, join(next, "state/data/db"), { recursive: true });
  for (const name of ["keys", "setup"]) await cp(join(root, name), join(next, name), { recursive: true });
  for (const name of inputs) await put(join(next, "state/inputs", name), name);
  for (const [name, key] of Object.entries(siteKeys)) if (name.startsWith("state/")) await put(join(next, name), key);
  await put(join(next, "state/wizard/web2-wizard-original.json"), await readFile(join(f.wizardDir, "web2-wizard-original.json")));
  await put(join(next, "setup/public/host-0123456789abcdef/provision.json"), {});
  await run("chmod", ["-R", "go-rwx", next]);
  await writeCommunityCopy({ site: f.installationId, publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(again),
    state: join(next, "state"), keys: join(next, "keys"), setup: join(next, "setup"), steps: Buffer.from("{}"),
    ...copyReleaseFrom(f.gen5PolicyBody.graph.migrationPlanFile),
    policy: { keys: [], tokens: [] }, readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
  await openCopy({ copy: again, privateKeyFile: privateKey, folder: join(root, "opened-again") });
  const copied = openSqliteD1(await returnedDatabase(join(root, "opened-again/state/data/db")));
  t.after(() => copied.close());
  const db = copied as unknown as D1Database;
  const held = (returnId: string, signed = permit) => heldAfterReturn({ DB: db, UPGRADE_HOLD: plansFolder(
    returnFiles({ schema: "pirate.community-return-hold/1", copySha256: sha("a"), returnId }, signed)) }, "payouts");
  assert.deepEqual([await held(returnId), await held(sha("b"))], [false, true]);
  assert.equal(await heldAfterReturn({ DB: db, UPGRADE_HOLD: plansFolder(returnFiles(undefined)) }, "payouts"), true);
  if (!scenario && !destroyed) {
    // Replace the plan in this copy. Reuse neither the current ID nor any earlier release.
    const prior = await readReturnedPlan(db), original = JSON.parse(prior.original), hostFingerprint = sha("f");
    const record = signRecord({ ...original.record.body, hostFingerprint }, f.trust, f.signingKey);
    const signed = signRecord<CommunityReturn>({ ...permit.body, hostFingerprint, originalDigest: prior.digest }, f.trust, f.signingKey);
    const migrationPlan = await copyReleaseFrom(f.gen5PolicyBody.graph.migrationPlanFile).migrationPlan();
    const replace = (id: string) => replaceReturnedPlan({ db, permit: signed, kept: prior, hostFingerprint,
      migrationPlan, plan: JSON.stringify({ ...original, record }), returnId: id,
      assertStopped: async () => {}, assertApproved: async () => {} });
    await assert.rejects(replace(returnId), /community_return_hold_changed/);
    await db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)").bind(`communityReturn:${sha("d")}:comments`, "{}").run();
    await assert.rejects(replace(sha("d")), /community_return_hold_changed/);
    assert.deepEqual(await readReturnedPlan(db), prior);
    assert.equal((await replace(sha("b"))).replaced, true);
    assert.equal((await replace(sha("b"))).replaced, false);
    await assert.rejects(replace(returnId), /community_return_hold_changed/);
    assert.equal(await held(returnId), true);
    assert.equal(await held(sha("b"), signed), true);
    const row = await db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(marker.key).first<string>("value");
    assert.deepEqual(JSON.parse(row!), { returnId: sha("b"), copySha256: sha("a"), permitSha256: canonicalDigest(signed) });
  }
  await service.close();
});
