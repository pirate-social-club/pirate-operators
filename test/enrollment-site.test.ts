// The one approved site of a running registrar. The ways in which the command
// could go wrong are listed in harness/enrollment-site.ts. The command, its
// provider checks, Alchemy with its encrypted state, the packaged stack and the
// SQL are real. Cloudflare and the secret store are simulated.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hostedCommunityPackage, writeHostedCommunityPackage } from "../harness/managed-package.ts";
import { ownedManagedPackageDependencies } from "../harness/managed-install-dependencies.ts";
import { canonical, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { enrollmentDocument, policyDocument, policyHash, type Enrollment, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { configuredHostedRuntime, type HostedCommunityEnv } from "../services/hosted-community-runtime.ts";
import { a, web2DirectoryFixture } from "./fixtures/web2-directory.ts";

type Row = Record<string, any>;
type Step = { journal: string; site: Row; packageDigest: string; review?: string };

// Three cases at a time. Each step is a process that loads Alchemy.
test("the approved site of a running registrar is set, read back and set again", { concurrency: 3 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "enrollment-site-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = generatePrivateKey(), prefix = "pirate-hosted-local-fixture", planId = publicId(), state = publicId();
  const { config, profile, records } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const { communityId, installationId, communityKey: _, ...deployment } = profile;
  const policy: HostedPolicy = { schema: "pirate.hosted-enrollment-policy/1", pilotId: "fixture",
    serviceOrigin: `https://${prefix}.fixture.workers.dev`, deployment,
    registrar: privateKeyToAccount(key).address.toLowerCase() as `0x${string}`, funder: a("8"), registrarRevision: "1",
    noticeSha256: hashText("notice"), inviteMaxSeconds: 3600, challengeSeconds: 1800, maxSafeBlockAgeSeconds: 300,
    broadcastRetrySeconds: 10, maxBroadcastAttempts: 1, registrationGas: "1500000", topupGas: "50000", maxFeePerGas: "2000000000",
    maxPriorityFeePerGas: "1000000000", extraFeeCeiling: "0", extraFeeField: "none", globalCeiling: "1000000000000000000",
    communityCeiling: "500000000000000000", recipientCeiling: "500000000000000000", controllerInitialWei: "0", publisherInitialWei: "0" };
  const plan = prepareWeb2Registration(profile, config, records[0]!.pin.uri, policy.registrar, 1n);
  const e: Enrollment = { schema: "pirate.hosted-enrollment/1", id: hashText("hosted-enrollment:" + plan.commitment), inviteId: null,
    allowanceId: null, expiresAt: 2_000_000_000, policyHash: policyHash(policy), noticeSha256: policy.noticeSha256, plan };

  const pair = generateKeyPairSync("ed25519");
  const route = (origin: string, binding: string) => ({ origin, endpoint: "https://verifier.invalid/check", binding, serviceId: randomUUID() });
  // The first site has songs only. The registrar knows the practice contract of the second.
  const routes = [route("https://community.example", "HNS_FIRST"), { ...route("https://second.example", "HNS_SECOND"),
    practice: { learningRecords: a("9"), learningRecordsRuntimeHash: hashText("learning") } }];
  const keyPair = () => ({ requestKey: publicId().slice(2), answerKey: publicId().slice(2) });
  const primary = JSON.stringify({ privateKey: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    routes: { HNS_FIRST: keyPair(), HNS_SECOND: keyPair() } });
  const pkg = await hostedCommunityPackage({ policy, rpcUrl: "https://rpc.example/", configurationGateway: "https://gateway.example/ipfs/",
    identity: { prefix, packageProfile: "hosted-enrollment", planId, state: { store: "pirate-encrypted-local", stack: prefix } },
    primary: { keyId: "current", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"), routes },
  }, await ownedManagedPackageDependencies());
  const ids = { accountId: "a".repeat(32), workerId: "b".repeat(32), databaseId: randomUUID(), projectId: randomUUID(),
    registrarReference: "FIXTURE" };

  async function child(folder: string, action: string, packageDigest: string, more: Row = {}): Promise<Row[]> {
    const file = join(folder, "cloud.json");
    const input = JSON.stringify({ directory: join(folder, "deployment"), file, state, key, primary,
      target: { ...ids, prefix, planId, packageDigest }, ...more });
    const running = spawn(process.execPath, ["test/fixtures/enrollment-alchemy-child.ts", action, input], { stdio: ["ignore", "ignore", "pipe"] });
    let text = "";
    running.stderr.on("data", part => { text += part; });
    const code = await new Promise(done => running.on("close", done));
    const ends = more.cut && !more.cut.startsWith("lost-");
    assert.equal(code, ends ? 9 : 0, action + " " + (more.cut ?? "") + " " + text.slice(-2000));
    return ends || action === "create" ? [] : JSON.parse(await readFile(file + ".states", "utf8"));
  }
  const run = async (folder: string, step: Step, cut?: string) => (await child(folder, "site", step.packageDigest, { steps: [step], cut }))[0]!;
  const journal = async (folder: string) => {
    const path = join(folder, "journal-" + randomUUID());
    await mkdir(path, { mode: 0o700 });
    return path;
  };
  const copy = async (from: string, name: string) => {
    const folder = join(root, name);
    await cp(from, folder, { recursive: true, verbatimSymlinks: true });
    return folder;
  };
  const cloud = async (folder: string): Promise<Row> => JSON.parse(await readFile(join(folder, "cloud.json"), "utf8"));
  const installed = async (folder: string) => readFile(join(folder, "deployment/managed-web2-package.json"), "utf8");
  const served = async (folder: string) => {
    const rows = (await cloud(folder)).bindings as Row[];
    return Object.fromEntries(rows.filter(row => row.type === "plain_text").map(row => [row.name, row.text]));
  };
  const sql = (folder: string, statement: string, ...values: (string | number)[]) => {
    const db = new DatabaseSync(join(folder, "cloud.json.sqlite"));
    try { return db.prepare(statement).run(...values); } finally { db.close(); }
  };

  const site = { origin: config.app.origin, communityId, installationId, enrollmentId: e.id, previousSequence: 0,
    hostFingerprint: "b".repeat(64), ipv4: "192.0.2.1", spkiSha256: "a".repeat(64), features: ["live"] };
  const entry = ({ features: _, ...row }: Row) => ({ ...row, ipv6: null, routeHash: hashJson(routes[0]!) });
  const start = join(root, "start"), first = pkg.profileHash;
  await writeHostedCommunityPackage(start, pkg);
  await writeFile(join(start, "cloud.json"), JSON.stringify({ version: 0, bindings: [], tags: [], log: [] }));
  await child(start, "create", first);
  const preparation = [e.id, publicId(), canonical(enrollmentDocument(e)), canonical(policyDocument(policy))];
  sql(start, "INSERT INTO hosted_preparations VALUES(?,NULL,?,?,?)", ...preparation);
  const original = await cloud(start), database = await readFile(join(start, "cloud.json.sqlite"));

  // One plan serves the interrupted cases below. Each copy keeps its journal.
  const planned = await copy(start, "planned"), kept = await journal(planned);
  const review = await run(planned, { journal: kept, site, packageDigest: first });
  assert.deepEqual([review.phase, review.change, review.previous], ["planned", "add", null], JSON.stringify(review));
  assert.deepEqual(review.site, entry(site));
  assert.equal(await installed(planned), canonical(pkg.profile));
  const apply = (folder: string): Step => ({ journal: join(folder, kept.slice(planned.length + 1)), site, packageDigest: first, review: review.review });

  /** Nothing else in the package, the service or the database may differ. */
  async function only(folder: string, expected: Row, result: Row) {
    const raw = await installed(folder), { configuration, ...rest } = JSON.parse(raw), { primary: list, ...other } = configuration;
    const { configuration: beforeConfiguration, ...before } = JSON.parse(canonical(pkg.profile));
    const { primary: beforeList, ...beforeOther } = beforeConfiguration;
    assert.deepEqual([rest, other], [before, beforeOther]);
    assert.deepEqual(list, { ...beforeList, installations: [entry(expected)] });
    assert.equal(result.phase, "approved", JSON.stringify(result));
    assert.equal(result.target.packageDigest, hashText(raw));
    const live = await cloud(folder), names = ["HOSTED_COMMUNITY_CONFIGURATION_JSON", "HOSTED_COMMUNITY_CONFIGURATION_SHA256"];
    const others = (rows: Row[]) => rows.filter(row => !names.includes(row.name));
    assert.deepEqual(others(live.bindings), others(original.bindings));
    // What the Worker itself reads from its values.
    const { DB: _db, ...env } = { ...await served(folder), DB: undefined };
    const runtime = configuredHostedRuntime({ ...env, DB: { prepare() {} } } as unknown as HostedCommunityEnv);
    assert.deepEqual(runtime.primary!.installation(expected.origin), entry(expected));
    assert.equal(runtime.primary!.installation("https://second.example"), undefined);
    assert.deepEqual((await readdir(join(folder, "deployment"))).sort(), (await readdir(join(start, "deployment"))).sort());
  }

  // A recheck that was planned and not applied. Both cases below start from a copy.
  const recheck = async () => {
    const folder = await copy(planned, "recheck"), { target } = await run(folder, apply(folder));
    sql(folder, "INSERT INTO hosted_enrollments(id,community_id,installation_id) VALUES(?,?,?)", e.id, communityId, installationId);
    for (const sequence of [0, 1]) sql(folder, "INSERT INTO hosted_primary VALUES(?,?,?,?,?)", installationId, e.id, sequence, publicId(), "{}");
    const step = { journal: await journal(folder), site: { ...site, previousSequence: 1, ipv4: "192.0.2.2" }, packageDigest: target.packageDigest };
    const second = await run(folder, step);
    assert.equal(second.phase, "planned", JSON.stringify(second));
    return { folder, step: { ...step, review: second.review as string }, digest: second.packageDigest as string };
  };
  let shared: ReturnType<typeof recheck> | undefined;

  const journeys = {
    "a first approval, the opening after it, and a later recheck": async (name: string) => {
      const folder = await copy(planned, name), result = await run(folder, apply(folder));
      await only(folder, site, result);
      assert.deepEqual(await readFile(join(folder, "cloud.json.sqlite")), database);
      assert.deepEqual((await cloud(folder)).log, ["upload", "upload"]);
      // The same command and a new plan for the same list only read.
      const digest = result.target.packageDigest, again = { journal: await journal(folder), site, packageDigest: digest };
      const reads = await child(folder, "site", digest, { steps: [apply(folder), again, { ...again, packageDigest: first }] });
      assert.deepEqual(reads.map(row => row.phase ?? row.error), ["approved", "approved", "stock_package_changed"]);
      assert.equal((await cloud(folder)).log.length, 2);
      // The registrar opens and closes with the new package.
      assert.deepEqual((await child(folder, "arm", digest)).map(row => row.armed), [false, true]);
      const next = { ...site, previousSequence: 1, ipv4: "192.0.2.2" }, step = { journal: await journal(folder), site: next, packageDigest: digest };
      assert.deepEqual(await run(folder, step), { error: "site_registrar_open" });
      assert.deepEqual((await child(folder, "disarm", digest)).map(row => row.armed), [true, false]);
      // The first approval was signed meanwhile. Only its sequence is accepted.
      sql(folder, "INSERT INTO hosted_enrollments(id,community_id,installation_id) VALUES(?,?,?)", e.id, communityId, installationId);
      for (const sequence of [0, 1]) sql(folder, "INSERT INTO hosted_primary VALUES(?,?,?,?,?)", installationId, e.id, sequence, publicId(), "{}");
      const stored = await readFile(join(folder, "cloud.json.sqlite"));
      assert.deepEqual(await run(folder, { ...step, site: { ...next, previousSequence: 0 } }),
        { error: "site_sequence_outdated", newestSequence: 1 });
      const second = await run(folder, step);
      assert.deepEqual([second.phase, second.change, second.previous], ["planned", "change", [entry(site)]], JSON.stringify(second));
      await only(folder, next, await run(folder, { ...step, review: second.review }));
      assert.deepEqual(await readFile(join(folder, "cloud.json.sqlite")), stored);
    },
    "every wrong request is refused without a change": async (name: string) => {
      const folder = await copy(start, name), fresh = { site, packageDigest: first };
      const other = { ...site, origin: "https://second.example" };
      const wrong: [string, Row][] = [
        ["site_preparation_mismatch", other],
        ["site_preparation_mismatch", { ...other, features: ["study", "karaoke", "dance"] }],
        ...["study", "karaoke", "dance"].map((name): [string, Row] => ["site_practice_pin_missing", { ...site, features: ["live", name] }]),
        ["site_features_missing", { ...site, features: undefined }],
        ["site_route_missing", { ...site, origin: "https://third.example" }],
        ["site_preparation_missing", { ...site, enrollmentId: publicId() }],
        ["site_preparation_mismatch", { ...site, communityId: publicId() }],
        ["site_preparation_mismatch", { ...site, installationId: publicId() }],
        ["site_sequence_outdated", { ...site, previousSequence: 1 }],
        ["hosted_primary_configuration_invalid", { ...site, ipv4: "192.0.2.256" }],
        ["invalid_fields", { ...site, routeHash: publicId() }],
      ];
      const steps = await Promise.all(wrong.map(async ([, row]) => ({ ...fresh, site: row, journal: await journal(folder) })));
      const results = await child(folder, "site", first, { steps });
      assert.deepEqual(results.map(row => row.error), wrong.map(([code]) => code));
      for (const step of steps) assert.deepEqual(await readdir(step.journal), []);
      assert.deepEqual(await cloud(folder), original);
      // A review of other values, and a package that another operator changed.
      const reviewed = await copy(planned, name + "-reviewed"), step = apply(reviewed);
      assert.deepEqual((await child(reviewed, "site", first, { steps: [{ ...step, review: publicId() }, { ...step, site: { ...site, ipv4: "192.0.2.9" } }] }))
        .map(row => row.error), ["site_review_changed", "site_review_changed"]);
      const path = join(reviewed, "deployment/managed-web2-package.json");
      await writeFile(path, (await readFile(path, "utf8")).replace("rpc.example", "rpd.example"));
      assert.deepEqual(await run(reviewed, step), { error: "stock_package_changed" });
      await writeFile(path, canonical(pkg.profile));
      // The service moved on after the plan.
      const moved = { ...original, version: original.version + 1 };
      await writeFile(join(reviewed, "cloud.json"), JSON.stringify(moved));
      assert.deepEqual(await run(reviewed, step), { error: "alchemy_readback_mismatch" });
      assert.deepEqual(await cloud(reviewed), moved);
      assert(!(await readdir(step.journal)).includes("intent.json"));
    },
    "a second site is refused while another one is approved": async (name: string) => {
      const folder = await copy(planned, name), { target } = await run(folder, apply(folder)), before = await cloud(folder);
      const step = { journal: await journal(folder), site: { ...site, origin: "https://second.example" }, packageDigest: target.packageDigest };
      assert.deepEqual(await run(folder, step), { error: "site_other_already_approved" });
      assert.deepEqual(await cloud(folder), before);
    },
    ...Object.fromEntries([
      // Nothing was sent, the upload never arrived, or its result was not recorded.
      ["installed", 1], ["before-upload", 1], ["after-upload", 2], ["lost-upload", 2],
    ].map(([cut, uploads]) => [`the change goes on after a break: ${cut}`, async (name: string) => {
      const folder = await copy(planned, name), result = await run(folder, apply(folder), cut as string);
      if (cut === "lost-upload") assert.deepEqual(result, { error: "site_outcome_unknown" });
      assert.equal(hashText(await installed(folder)), review.packageDigest);
      const sent = (await cloud(folder)).log.length;
      await only(folder, site, await run(folder, apply(folder)));
      assert.equal((await cloud(folder)).log.length, 1 + Number(uploads), "sent before the repetition: " + (sent - 1));
    }])),
    // The new list serves although its answer was lost, so the site gets its next approval first.
    ...Object.fromEntries(["after-upload", "lost-upload"].map(cut => [`a recheck goes on after its approval was signed: ${cut}`, async (name: string) => {
      const base = await (shared ??= recheck()), folder = await copy(base.folder, name);
      const step = { ...base.step, journal: join(folder, base.step.journal.slice(base.folder.length + 1)) };
      await run(folder, step, cut);
      sql(folder, "INSERT INTO hosted_primary VALUES(?,?,?,?,?)", installationId, e.id, 2, publicId(), "{}");
      const stored = await readFile(join(folder, "cloud.json.sqlite"));
      await only(folder, step.site, await run(folder, step));
      // The registrar can be changed again, from its newest approval.
      const later = { journal: await journal(folder), site: { ...step.site, previousSequence: 2 }, packageDigest: base.digest };
      assert.equal((await run(folder, later)).phase, "planned");
      assert.deepEqual(await readFile(join(folder, "cloud.json.sqlite")), stored);
    }])),
  };
  const evidence: string[] = [];
  await Promise.all(Object.entries(journeys).map(([name, journey], number) => t.test(name, async () => {
    const began = Date.now();
    await journey("case-" + number);
    evidence.push(`${name}: ${Date.now() - began} ms`);
  })));
  t.diagnostic(evidence.join("\n"));
});
