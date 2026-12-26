/** A community that was upgraded loses its server and comes back from an encrypted
 * copy, through the real tools, the installation that the owner approves, and the
 * real application. Ways to fail: the site starts before the owner approved; it
 * starts on the old plan or not at all; it needs a new registration; a member
 * loses an account, a song or a private result; a lesson that was begun before the
 * upgrade cannot be opened any more; the old machine's records work; a grant that
 * was signed with the largest limits of an older release is refused or rewritten. */
import assert from "node:assert/strict";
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
import { readPublicKey } from "../deploy/linux/community-copy-format.ts";
import { writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, signRecord } from "../deploy/linux/installed-records.ts";
import { assertStartAllowed } from "../deploy/linux/maintenance-guard.ts";
import { permitHostReturn, placeHostReturn } from "../deploy/linux/web2-host-return.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { createWeb2Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { returnedDatabase, type ReturnedSite } from "../deploy/linux/community-return-finish.ts";
import { createKey, openCopy } from "../harness/community-copy.ts";
import { OLD_LARGEST_LIMITS } from "./fixtures/old-publishing-limits.ts";
import { createBranchBInstallation } from "./fixtures/web2-branch-b-installation.ts";
import { newLesson } from "../packages/study/lesson.ts";
import { composedPractice, nobodyAnswers } from "./fixtures/returned-community.ts";
import { siteAddresses, siteKeys } from "./fixtures/site-keys.ts";
import { runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

const run = promisify(execFile);
const sha = (character: string) => character.repeat(64);

test("an upgraded community comes back from its copy on a new machine", { timeout: 600_000 }, async (t) => {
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
  await put(lost("setup/public/identities.json"), { hostname: f.originHost, addresses: siteAddresses,
    upstreamCaSha256: createHash("sha256").update("upstream-ca.crt").digest("hex") });
  await put(lost("setup/public/host-0123456789abcdef/provision.json"), { dns: { serverIpv4: "127.0.0.4" }, rpcTransportUrl: f.proxyUrl });
  await put(lost("state/service/service-secrets/backend.json"), { bindingPolicy: signRecord(f.gen5PolicyBody, f.trust, f.signingKey) });

  const { privateKey, publicKey } = await createKey(join(root, "copy-key")), copy = join(root, "a.copy"), opened = join(root, "opened");
  const written = await writeCommunityCopy({ site: f.installationId, publicKey: readPublicKey(await readFile(publicKey)),
    out: createWriteStream(copy), state: lost("state"), keys: lost("keys"), setup: lost("setup"), steps: Buffer.from("{}"),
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
  // Stop after the batch commits, while the real guard is still in place.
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
  await mkdir(hold, { mode: 0o700 });
  await assert.rejects(port.apply(selection), { code: "EISDIR" });
  await stillStopped();
  const keptPlan = await readFile(join(root, "returned/plan.json"), "utf8");
  const file = await returnedDatabase(dirs.database);
  const committedPlan = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT original_digest,original_json FROM native_application_original WHERE singleton=1").get()!;
      assert.equal(canonicalDigest(JSON.parse(String(row.original_json)).record.body), selection.planDigest);
      assert.notEqual(row.original_digest, JSON.parse(keptPlan).digest);
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_pirate_web2_active_release'").get(), undefined);
      assert.equal(db.prepare("SELECT 1 FROM native_business_bindings WHERE original_digest<>?").get(row.original_digest!), undefined);
      // Replaying the replacement drops and recreates triggers even for identical rows.
      return { digest: row.original_digest, schema: db.prepare("PRAGMA schema_version").get() };
    } finally { db.close(); }
  };
  const committed = committedPlan(), settled = await f.storedRows();
  await rmdir(hold);
  t.diagnostic("replacement committed with the original guard intact and no start");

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
  const retryHold = existsSync(hold) ? await readFile(hold) : undefined;

  const observation = await port.apply(selection);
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
  for (const [label, read] of Object.entries(before)) if (!/session/.test(label))
    assert.deepEqual(after[label], read, label);
  const moving = new Set(["_pirate_web2_schema", "_pirate_linux_migrations", "_pirate_web2_active_release", "native_application_original",
    "native_business_bindings", "native_readback_nonces", "chain_scan_state", "community_sessions", "login_challenges"]);
  const gone = Object.entries(rows).filter(([table]) => !moving.has(table)).flatMap(([table, saved]) =>
    saved.filter((row) => !(kept[table] ?? []).includes(row)).map((row) => `${table}: ${String(row).slice(0, 200)}`));
  assert.deepEqual(gone, []);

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
    policy: { keys: [], tokens: [] }, readSpace: async () => ({ device: 1, free: 2 ** 50 }) });
  await openCopy({ copy: again, privateKeyFile: privateKey, folder: join(root, "opened-again") });
  const copied = openSqliteD1(await returnedDatabase(join(root, "opened-again/state/data/db")));
  t.after(() => copied.close());
  const held = (returnId: string) => heldAfterReturn({ DB: copied as unknown as D1Database, UPGRADE_HOLD: {
    fetch: async () => Response.json({ schema: "pirate.community-return-hold/1", copySha256: sha("a"), returnId }) } as unknown as Fetcher }, "payouts");
  assert.deepEqual([await held(returnId), await held(sha("b"))], [false, true]);
  await service.close();
});
