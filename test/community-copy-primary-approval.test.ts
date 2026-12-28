// Primary Handshake backups must establish the latest committed approval from
// the actual copied bytes, without repairing the source or burdening ordinary sites.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { issue } from "./fixtures/primary-service-key.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";

// Install the disposable public registrar pin before linking modules that may reach primary-registrar.ts.
const { copyPlan, copyRelease, manifest, recordSchema } = await import("./fixtures/community-copy-plan.ts");
const { siteAddresses, siteIssuer, siteKeys } = await import("./fixtures/site-keys.ts");
const { a, h, web2DirectoryFixture } = await import("./fixtures/web2-directory.ts");
const { createKey, openCopy } = await import("../harness/community-copy.ts");
const { hash } = await import("../deploy/linux/backend-state.ts");
const { BACKEND } = await import("../deploy/linux/community-copy-checks.ts");
const { publicKeyArgument, readPublicKey } = await import("../deploy/linux/community-copy-format.ts");
const { readBackupCopy, recordCompleteCopy } = await import("../deploy/linux/community-copy-status.ts");
const { canonicalDigest, signRecord } = await import("../deploy/linux/installed-records.ts");
const { canonicalProfile } = await import("../deploy/linux/profile-canonical.ts");
const { web2HostIssuerPublic } = await import("../deploy/linux/web2-host-issuer.ts");
const { nativeCanonical, nativeDigest } = await import("../packages/community/native-business-binding.ts");
const { directoryInstanceId } = await import("../packages/community/shared-identity.ts");
const { web2ProfileDocument } = await import("../packages/community/web2-directory.ts");
const { web2NativeOriginal, web2NativeUpgrade } = await import("../packages/community/web2-native-business-binding.ts");
const { linuxWeb2DraftFrom } = await import("../packages/community-setup/linux-web2-profile.ts");
const { serveCommunityCopy } = await import("../deploy/linux/web2-community-copy-cli.ts");
const { policyFiles } = await import("../deploy/linux/community-copy-files.ts");
const { createRedirectLeaf } = await import("../deploy/linux/web2-host-keys.ts");
const { PRIMARY_APPROVAL_CURRENT } = await import("../deploy/linux/community-copy-primary-approval.ts");

const SITE = "community-example";
const HOSTNAME = "community.example";
const ORIGIN = "https://" + HOSTNAME;
const IPV4 = "192.0.2.10";
const HOST_FINGERPRINT = "1".repeat(64);
const DURABLE_SCOPE = "a".repeat(64);
const COMMUNITY_KEY = h("d");
const ISSUER_KEY = "keys/issuer/issuer-ed25519.pkcs8.der";
const ISSUER_PUBLIC = "keys/issuer/issuer-public.json";
const ISSUER = siteIssuer();
const TRUST = web2HostIssuerPublic(JSON.parse(ISSUER[ISSUER_PUBLIC])).trust;
const ROOMY = async () => ({ device: 1, free: 2 ** 50 });
const sqlString = (value: string) => "'" + value.replaceAll("'", "''") + "'";

function readProblems(value: unknown): { object: string; reason: string }[] {
  assert(Array.isArray(value));
  return value.map((row: unknown) => {
    assert(typeof row === "object" && row !== null && "object" in row && "reason" in row);
    assert(typeof row.object === "string" && typeof row.reason === "string");
    return { object: row.object, reason: row.reason };
  });
}

function readLeftOut(value: unknown): { path: string; reason: string }[] {
  assert(Array.isArray(value));
  return value.map((row: unknown) => {
    assert(typeof row === "object" && row !== null && "path" in row && "reason" in row);
    assert(typeof row.path === "string" && typeof row.reason === "string");
    return { path: row.path, reason: row.reason };
  });
}

function assertProblems(
  actual: readonly { object: string; reason: string }[],
  expected: Record<string, string>,
  label: string,
) {
  assert.deepEqual(actual.map(row => row.object).sort(), Object.keys(expected).sort(), label);
  for (const row of actual) {
    assert(Object.hasOwn(expected, row.object), `${label}: unexpected ${row.object}`);
    assert.equal(row.reason, expected[row.object], `${label}: ${row.object}`);
  }
}

const INSTALLATION = await (async () => {
  const { config, profile, records } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const profileDoc = web2ProfileDocument(profile), enrollmentId = h("9"), txHash = h("8");
  const deployment = {
    schema: "pirate.community-deployment/2" as const, origin: config.app.origin, name: config.app.label,
    planId: "b".repeat(64), postingPeriod: "60", rpcUrl: "https://rpc.example", ipfsGateways: ["https://ipfs.example"],
    managedOrigin: "https://hosted.example", directoryProfile: profileDoc,
    posts: { address: config.postsContract, runtimeCodeHash: h("4"), deploymentBlock: "1" },
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1", name: config.app.label, origin: config.app.origin, deployment, configuration: config,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1", enrollmentId, communityId: profileDoc.communityId,
      installationId: profileDoc.installationId, profile: profileDoc, configurationUri: records[0]!.pin.uri,
      operations: [{ kind: "registration", state: "consumed", transactionHash: txHash, receipt: null }],
    },
  });
  const body = {
    schema: "pirate.linux-web2-install-plan/1" as const, planId: "web2-" + enrollmentId.slice(2), installationId: SITE,
    durableScope: DURABLE_SCOPE, generation: 1, draft, releaseArtifactDigest: h("1"), releaseSourceDigest: h("2"),
    targetDigest: "3".repeat(64), hostFingerprint: HOST_FINGERPRINT,
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const, transactionHash: txHash, registrationBlock: "51",
      registrationBlockHash: h("7"), configurationRevision: 1, configurationSha256: "4".repeat(64),
    },
    registrationAuthority: { registrar: a("1"), registrarRevision: "3", maxSafeBlockAgeSeconds: "600" },
  };
  const release = {
    schema: "pirate.complete-linux-web2-release/1" as const, artifactDigest: body.releaseArtifactDigest,
    sourceDigest: body.releaseSourceDigest,
    graph: { installationId: SITE, durableScope: DURABLE_SCOPE, directoryRuntimeBinding: nativeCanonical(draft.deployment) },
  };
  const original = {
    schema: "pirate.web2-native-application-original/1" as const,
    record: signRecord(body, TRUST, ISSUER[ISSUER_KEY]),
    release: signRecord(release, TRUST, ISSUER[ISSUER_KEY]),
    trust: TRUST, durableScope: DURABLE_SCOPE,
  };
  const originalJson = nativeCanonical(original), originalDigest = nativeDigest(original);
  await web2NativeOriginal(originalJson);
  const upgradeBody = { ...body, generation: 2, releaseArtifactDigest: h("5"), releaseSourceDigest: h("6") };
  const upgradeRelease = { ...release, artifactDigest: upgradeBody.releaseArtifactDigest, sourceDigest: upgradeBody.releaseSourceDigest };
  const releaseSha256 = "7".repeat(64);
  const upgrade = {
    schema: "pirate.web2-native-application-upgrade/1" as const, originalDigest, previousGeneration: 1,
    previousPlanDigest: nativeDigest(body), previousReleaseSha256: "8".repeat(64), releaseSha256,
    record: signRecord(upgradeBody, TRUST, ISSUER[ISSUER_KEY]),
    release: signRecord(upgradeRelease, TRUST, ISSUER[ISSUER_KEY]),
    trust: TRUST, durableScope: DURABLE_SCOPE,
  };
  const upgradeJson = nativeCanonical(upgrade), upgradeDigest = nativeDigest(upgrade);
  await web2NativeUpgrade(upgradeJson, originalJson);
  const sql = [
    "CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY,original_digest TEXT NOT NULL,original_json TEXT NOT NULL)",
    "CREATE TABLE application_identity(id INTEGER PRIMARY KEY CHECK(id=1),community_id TEXT NOT NULL,community_origin TEXT NOT NULL)",
    `INSERT INTO application_identity(id,community_id,community_origin) VALUES(1,${sqlString(draft.enrollment.communityId)},${sqlString(draft.origin)})`,
    "CREATE TABLE native_business_bindings(kind TEXT NOT NULL,record_id TEXT PRIMARY KEY,original_digest TEXT NOT NULL)",
    `INSERT INTO native_business_bindings VALUES('media','first',${sqlString(originalDigest)})`,
    "CREATE TABLE _pirate_linux_migrations(ordinal INTEGER,name TEXT,sha256 TEXT)",
    "CREATE TABLE _pirate_web2_schema(singleton INTEGER PRIMARY KEY,manifest_sha256 TEXT NOT NULL,schema_json TEXT NOT NULL)",
    "CREATE TRIGGER native_original_no_update BEFORE UPDATE ON native_application_original BEGIN SELECT RAISE(ABORT,'native_original_immutable'); END",
    "CREATE TRIGGER native_business_no_update BEFORE UPDATE ON native_business_bindings BEGIN SELECT RAISE(ABORT,'native_business_binding_immutable'); END",
    `INSERT INTO native_application_original VALUES(1,${sqlString(originalDigest)},${sqlString(originalJson)})`,
    ...copyPlan.migrations.map(({ name, sha256 }, i) => `INSERT INTO _pirate_linux_migrations VALUES(${i + 1},'${name}','${sha256}')`),
    `INSERT INTO _pirate_web2_schema VALUES(1,'${manifest}','[]')`, recordSchema,
  ];
  return {
    ids: { communityId: draft.enrollment.communityId, installationId: draft.enrollment.installationId, enrollmentId },
    originalDigest, upgradeDigest, upgradeJson, releaseSha256, sql,
  };
})();

async function put(folder: string, files: Record<string, string | Buffer>) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(folder, path, ".."), { recursive: true, mode: 0o700 });
    await writeFile(join(folder, path), body, { mode: 0o600 });
  }
}

async function wizardSnapshot(folder: string) {
  const dir = join(folder, "state/wizard");
  const names = (await readdir(dir)).sort();
  return Object.fromEntries(await Promise.all(names.map(async name => [name, (await readFile(join(dir, name))).toString("hex")])));
}

async function clearApprovals(folder: string) {
  const dir = join(folder, "state/wizard");
  for (const name of await readdir(dir))
    if (/^primary-approval(-[1-9][0-9]*)?\.(json|done)$/.test(name)) await rm(join(dir, name));
}

async function buildSite(t: TestContext, mode: "placed-primary" | "unplaced-primary" | "ordinary") {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "primary-copy-approval-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const identities = JSON.stringify({
    schema: "pirate.web2-host-identities/1", hostname: HOSTNAME, communityKey: COMMUNITY_KEY,
    communityId: directoryInstanceId(6343, COMMUNITY_KEY), durableScope: DURABLE_SCOPE,
    rewardsProgramId: "0x" + "e".repeat(64), addresses: siteAddresses,
    upstreamCaSha256: createHash("sha256").update("certificate").digest("hex"),
  });
  await put(folder, {
    ...siteKeys,
    ...ISSUER,
    "state/inputs/upstream-ca.crt": "certificate",
    "setup/public/identities.json": identities,
    "setup/public/host-0123456789abcdef/provision.json": JSON.stringify({
      dns: { serverIpv4: IPV4 }, rpcTransportUrl: "https://rpc.example.test",
    }),
    "state/wizard/web2-wizard-original.json": JSON.stringify({
      schema: "pirate.web2-wizard-original/1", revision: 1,
      enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
    }),
    "state/data/db/.keep": "",
  });
  const dbPath = join(folder, "state/data/db/one.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(INSTALLATION.sql.join(";\n"));
  db.close();

  let entrance: Awaited<ReturnType<typeof createRedirectLeaf>> | undefined;
  let spkiSha256 = "";
  if (mode !== "ordinary") {
    const page = "redirects/" + HOSTNAME;
    await mkdir(join(folder, "keys", page), { recursive: true, mode: 0o700 });
    entrance = await createRedirectLeaf(join(folder, "keys", page), HOSTNAME);
    spkiSha256 = hash(new X509Certificate(await readFile(entrance.tlsCertFile)).publicKey.export({ type: "spki", format: "der" }));
  }
  const placement = { ipv4: IPV4, ipv6: null, hostFingerprint: HOST_FINGERPRINT };
  const ingress = mode === "ordinary" ? {} : {
    schema: "pirate.linux-public-ingress/1", origin: ORIGIN, upstreamServerName: HOSTNAME, upstream: "https://127.0.0.1:43443",
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy", executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy", httpPort: 80, httpsPort: 443,
    tls: mode === "placed-primary" ? { kind: "hns-primary", entrance: entrance!, placement } : { kind: "hns-primary", entrance: entrance! },
  };
  const policy = {
    installationId: SITE, origin: ORIGIN, hostFingerprint: HOST_FINGERPRINT, graph: {}, ingress,
  } as unknown as Web2RuntimeBindingPolicy;
  await put(folder, { [BACKEND]: JSON.stringify({ bindingPolicy: signRecord(policy, TRUST, ISSUER[ISSUER_KEY]) }) });

  const state = join(folder, "state"), at = Date.now() - 3 * 86_400_000;
  await recordCompleteCopy(state, new Date(at).toISOString());
  const { privateKey, publicKey } = await createKey(join(folder, "recipient"));
  const argument = publicKeyArgument(readPublicKey(await readFile(publicKey)));

  function encodeApproval(sequence: number, overrides: Record<string, unknown> = {}, signer = issue) {
    const body = {
      schema: "pirate.hns-primary-approval/1", origin: ORIGIN, ...INSTALLATION.ids, ...placement,
      spkiSha256, issuedAt: 1_766_000_000 + sequence, sequence, ...overrides,
    };
    const signed = signer(body);
    const bytes = canonicalProfile(signed) + "\n";
    return { signed, bytes, digest: hash(bytes) };
  }

  async function writeCommitted(sequence: number, overrides: Record<string, unknown> = {}, signer = issue) {
    const record = encodeApproval(sequence, overrides, signer);
    await put(folder, {
      [PRIMARY_APPROVAL_CURRENT]: record.bytes,
      [`state/wizard/primary-approval-${sequence}.json`]: record.bytes,
      [`state/wizard/primary-approval-${sequence}.done`]: record.digest,
    });
    return record;
  }

  async function runCopy(readSpace = ROOMY) {
    const before = await wizardSnapshot(folder);
    const place = await mkdtemp(join(folder, "archive-")), copy = join(place, "site.copy"), opened = join(place, "opened");
    const out = createWriteStream(copy);
    try {
      const input = {
        site: SITE, state, out, keys: join(folder, "keys"), setup: join(folder, "setup"),
        steps: Buffer.from("{}"), ...copyRelease, policy: policyFiles(policy), readSpace,
        about: { installationId: SITE, origin: ORIGIN, runtimePolicyDigest: canonicalDigest(policy) },
      };
      const result = await serveCommunityCopy(argument, input);
      const report = await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
      assert("notComplete" in result);
      const notComplete = readProblems(report.notComplete);
      const leftOut = readLeftOut(report.leftOut);
      assert.deepEqual(report.notComplete, result.notComplete);
      assert.deepEqual(report.leftOut, result.leftOut);
      assert.equal("receipt" in result, !notComplete.length);
      if (notComplete.length) {
        const digest = (await readFile(copy)).subarray(-32).toString("hex");
        assert.equal(digest, result.sha256);
        await assert.rejects(serveCommunityCopy("saved-" + digest, input), /copy_receipt_mismatch|ENOENT/);
        assert.deepEqual(await readBackupCopy(state), { at, overdue: true });
      }
      // Copying must never repair, create or rewrite source approval files.
      assert.deepEqual(await wizardSnapshot(folder), before);
      return { opened, result, report: { ...report, notComplete, leftOut } };
    } finally {
      out.destroy();
    }
  }

  return { folder, dbPath, encodeApproval, writeCommitted, runCopy };
}

test("primary backup distinguishes pending first approval from missing established and intact replacement", async t => {
  const site = await buildSite(t, "placed-primary");

  // Pending first approval: zero approval files on first-generation placed primary.
  const pending = await site.runCopy();
  assertProblems(pending.report.notComplete, {
    [PRIMARY_APPROVAL_CURRENT]: "the first primary Handshake approval is still pending or missing, and a closed return needs a committed approval",
  }, "pending first approval");
  assert.equal((await readFile(join(pending.opened, "setup/public/identities.json"), "utf8")).includes(HOSTNAME), true);

  // Intact committed approval skipping lower sequences 1..3.
  const first = await site.writeCommitted(4);
  const good = await site.runCopy();
  assert.deepEqual(good.report.notComplete, []);
  assert.equal(await readFile(join(good.opened, PRIMARY_APPROVAL_CURRENT), "utf8"), first.bytes);
  assert.equal(await readFile(join(good.opened, "state/wizard/primary-approval-4.done"), "utf8"), first.digest);

  // Intact replacement sequence 7 alongside retained older sequence 4 (even with an older IP).
  await clearApprovals(site.folder);
  const older = site.encodeApproval(4, { ipv4: "198.51.100.4" });
  const newer = site.encodeApproval(7);
  await put(site.folder, {
    "state/wizard/primary-approval-4.json": older.bytes,
    "state/wizard/primary-approval-4.done": older.digest,
    "state/wizard/primary-approval-7.json": newer.bytes,
    "state/wizard/primary-approval-7.done": newer.digest,
    [PRIMARY_APPROVAL_CURRENT]: newer.bytes,
  });
  const replaced = await site.runCopy();
  assert.deepEqual(replaced.report.notComplete, []);
  assert.equal(await readFile(join(replaced.opened, PRIMARY_APPROVAL_CURRENT), "utf8"), newer.bytes);

  // Upgraded primary site with all approval files deleted cannot be pending first approval.
  await clearApprovals(site.folder);
  const db = new DatabaseSync(site.dbPath);
  try {
    db.exec("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)");
    db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,2,?,?,?)")
      .run(INSTALLATION.originalDigest, INSTALLATION.upgradeDigest, INSTALLATION.releaseSha256, INSTALLATION.upgradeJson);
    db.exec(recordSchema);
  } finally { db.close(); }
  const upgradedMissing = await site.runCopy();
  assertProblems(upgradedMissing.report.notComplete, {
    [PRIMARY_APPROVAL_CURRENT]: "the established primary Handshake approval is missing on the server, and a return stops without it",
  }, "upgraded primary missing approval");
  assert.doesNotMatch(upgradedMissing.report.notComplete[0]!.reason, /still pending/i);
});

test("primary backup flags missing pieces and interrupted or newer partial history without falling back", async t => {
  const site = await buildSite(t, "placed-primary");
  const seq4 = site.encodeApproval(4);
  const seq5 = site.encodeApproval(5);

  const cases: [label: string, files: Record<string, string | Buffer>, expected: Record<string, string>][] = [
    ["missing completion digest on latest sequence", {
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
      "state/wizard/primary-approval-4.json": seq4.bytes,
    }, {
      "state/wizard/primary-approval-4.done": "the completion digest for the latest primary Handshake approval is missing, and a return stops without it",
    }],
    ["missing numbered archive for latest sequence", {
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
    }, {
      "state/wizard/primary-approval-4.json": "the latest numbered primary Handshake approval archive is missing, and a return stops without it",
    }],
    ["missing current decision for latest sequence", {
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval is missing for sequence 4, and a return stops without it",
    }],
    ["orphan current decision without numbered history", {
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval has no matching numbered archive or completion digest, and a return stops with it",
    }],
    ["interrupted replacement archive above intact sequence 4", {
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
      "state/wizard/primary-approval-5.json": seq5.bytes,
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval is older than sequence 5, and a return stops without falling back",
      "state/wizard/primary-approval-5.done": "the completion digest for the latest primary Handshake approval is missing, and a return stops without it",
    }],
    ["interrupted replacement after current write before done marker", {
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
      "state/wizard/primary-approval-5.json": seq5.bytes,
      [PRIMARY_APPROVAL_CURRENT]: seq5.bytes,
    }, {
      "state/wizard/primary-approval-5.done": "the completion digest for the latest primary Handshake approval is missing, and a return stops without it",
    }],
    ["orphan newer done marker above intact sequence 4", {
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
      "state/wizard/primary-approval-5.done": seq5.digest,
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval is older than sequence 5, and a return stops without falling back",
      "state/wizard/primary-approval-5.json": "the latest numbered primary Handshake approval archive is missing, and a return stops without it",
      "state/wizard/primary-approval-5.done": "the completion digest does not match the copied primary Handshake approval, and a return stops with it",
    }],
    ["corrupted newer done marker above intact sequence 4", {
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
      "state/wizard/primary-approval-5.done": "not-a-digest",
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval is older than sequence 5, and a return stops without falling back",
      "state/wizard/primary-approval-5.json": "the latest numbered primary Handshake approval archive is missing, and a return stops without it",
      "state/wizard/primary-approval-5.done": "the completion digest for the latest primary Handshake approval is damaged, and a return stops with it",
    }],
    ["current rolled back to older sequence 4 below committed sequence 5", {
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
      "state/wizard/primary-approval-5.json": seq5.bytes,
      "state/wizard/primary-approval-5.done": seq5.digest,
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval is older than sequence 5, and a return stops without falling back",
    }],
  ];

  for (const [label, files, expected] of cases) {
    await clearApprovals(site.folder);
    await put(site.folder, files);
    const { report } = await site.runCopy();
    assertProblems(report.notComplete, expected, label);
  }
});

test("primary backup flags digest, canonical, signature, binding and mid-copy capture mismatches", async t => {
  const site = await buildSite(t, "placed-primary");
  const seq4 = site.encodeApproval(4);
  const unpinnedPair = generateKeyPairSync("ed25519");
  const unpinnedTrust = {
    keyId: "registrar",
    spki: unpinnedPair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const unpinnedSigner = (body: object) =>
    signRecord(body, unpinnedTrust, unpinnedPair.privateKey.export({ type: "pkcs8", format: "der" }));
  const unpinned = site.encodeApproval(4, {}, unpinnedSigner);
  const wrongIp = site.encodeApproval(4, { ipv4: "203.0.113.99" });
  const wrongSpki = site.encodeApproval(4, { spkiSha256: "f".repeat(64) });
  const wrongEnrollment = site.encodeApproval(4, { enrollmentId: h("2") });
  const wrongSequenceInside = site.encodeApproval(3);
  const nonCanonical = JSON.stringify(seq4.signed, null, 2) + "\n";

  const cases: [label: string, files: Record<string, string | Buffer>, expected: Record<string, string>][] = [
    ["mismatched completion digest", {
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": "0".repeat(64),
    }, {
      "state/wizard/primary-approval-4.done": "the completion digest does not match the latest primary Handshake approval archive, and a return stops with it",
    }],
    ["malformed completion digest", {
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": "not-a-digest",
    }, {
      "state/wizard/primary-approval-4.done": "the completion digest for the latest primary Handshake approval is damaged, and a return stops with it",
    }],
    ["non-canonical approval encoding even with matching digest", {
      [PRIMARY_APPROVAL_CURRENT]: nonCanonical,
      "state/wizard/primary-approval-4.json": nonCanonical,
      "state/wizard/primary-approval-4.done": hash(nonCanonical),
    }, {
      "state/wizard/primary-approval-4.json": "the latest numbered primary Handshake approval archive is damaged or does not match its sequence, and a return stops with it",
    }],
    ["body sequence disagrees with numbered filename", {
      [PRIMARY_APPROVAL_CURRENT]: wrongSequenceInside.bytes,
      "state/wizard/primary-approval-4.json": wrongSequenceInside.bytes,
      "state/wizard/primary-approval-4.done": wrongSequenceInside.digest,
    }, {
      "state/wizard/primary-approval-4.json": "the latest numbered primary Handshake approval archive is damaged or does not match its sequence, and a return stops with it",
    }],
    ["unpinned registrar signer", {
      [PRIMARY_APPROVAL_CURRENT]: unpinned.bytes,
      "state/wizard/primary-approval-4.json": unpinned.bytes,
      "state/wizard/primary-approval-4.done": unpinned.digest,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the latest primary Handshake approval signature cannot be verified with the pinned registrar keys",
    }],
    ["mismatched placement ipv4", {
      [PRIMARY_APPROVAL_CURRENT]: wrongIp.bytes,
      "state/wizard/primary-approval-4.json": wrongIp.bytes,
      "state/wizard/primary-approval-4.done": wrongIp.digest,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the latest primary Handshake approval does not match the copied site identity, placement or leaf key",
    }],
    ["mismatched leaf spki", {
      [PRIMARY_APPROVAL_CURRENT]: wrongSpki.bytes,
      "state/wizard/primary-approval-4.json": wrongSpki.bytes,
      "state/wizard/primary-approval-4.done": wrongSpki.digest,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the latest primary Handshake approval does not match the copied site identity, placement or leaf key",
    }],
    ["mismatched enrollment id", {
      [PRIMARY_APPROVAL_CURRENT]: wrongEnrollment.bytes,
      "state/wizard/primary-approval-4.json": wrongEnrollment.bytes,
      "state/wizard/primary-approval-4.done": wrongEnrollment.digest,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the latest primary Handshake approval does not match the copied site identity, placement or leaf key",
    }],
    ["oversized current approval file", {
      [PRIMARY_APPROVAL_CURRENT]: "x".repeat(9000),
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
    }, {
      [PRIMARY_APPROVAL_CURRENT]: "the current primary Handshake approval is damaged, and a return stops with it",
    }],
    ["unsafe sequence number in numbered filename", {
      [PRIMARY_APPROVAL_CURRENT]: seq4.bytes,
      "state/wizard/primary-approval-4.json": seq4.bytes,
      "state/wizard/primary-approval-4.done": seq4.digest,
      "state/wizard/primary-approval-99999999999999999999.json": seq4.bytes,
    }, {
      "state/wizard/primary-approval-99999999999999999999.json": "the primary Handshake approval sequence number is invalid, and a return stops with it",
    }],
  ];

  for (const [label, files, expected] of cases) {
    await clearApprovals(site.folder);
    await put(site.folder, files);
    const { report } = await site.runCopy();
    assertProblems(report.notComplete, expected, label);
  }

  // Mid-copy removal of the completion digest must be flagged from the actual captured set.
  await clearApprovals(site.folder);
  await site.writeCommitted(4);
  let round = 0;
  const donePath = join(site.folder, "state/wizard/primary-approval-4.done");
  const place = await mkdtemp(join(site.folder, "mid-copy-")), copy = join(place, "site.copy"), opened = join(place, "opened");
  const { privateKey, publicKey } = await createKey(join(place, "recipient"));
  const argument = publicKeyArgument(readPublicKey(await readFile(publicKey)));
  const out = createWriteStream(copy);
  try {
    const backend = JSON.parse(await readFile(join(site.folder, BACKEND), "utf8"));
    const policy = backend.bindingPolicy.body as Web2RuntimeBindingPolicy;
    const result = await serveCommunityCopy(argument, {
      site: SITE, state: join(site.folder, "state"), out, keys: join(site.folder, "keys"), setup: join(site.folder, "setup"),
      steps: Buffer.from("{}"), ...copyRelease, policy: policyFiles(policy),
      about: { installationId: SITE, origin: ORIGIN, runtimePolicyDigest: canonicalDigest(policy) },
      readSpace: async () => {
        if (++round === 2) await rm(donePath);
        return ROOMY();
      },
    });
    const report = await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
    assert("notComplete" in result);
    const notComplete = readProblems(report.notComplete);
    const leftOut = readLeftOut(report.leftOut);
    assert.deepEqual(report.notComplete, result.notComplete);
    assert.deepEqual(report.leftOut, result.leftOut);
    assertProblems(notComplete, {
      "state/wizard/primary-approval-4.done": "the completion digest for the latest primary Handshake approval is missing, and a return stops without it",
    }, "mid-copy removal of completion digest");
    assert.equal(leftOut.some(row => row.path === "state/wizard/primary-approval-4.done"), true);
    assert.equal("receipt" in result, false);
  } finally {
    out.destroy();
  }
});

test("ordinary sites and unplaced primary fixtures without approvals remain unaffected", async t => {
  const ordinary = await buildSite(t, "ordinary");
  assert.deepEqual((await ordinary.runCopy()).report.notComplete, []);

  const unplaced = await buildSite(t, "unplaced-primary");
  assert.deepEqual((await unplaced.runCopy()).report.notComplete, []);

  // Even on an unplaced primary policy, present approval files cannot claim completeness.
  await unplaced.writeCommitted(4);
  const unplacedWithApproval = await unplaced.runCopy();
  assertProblems(unplacedWithApproval.report.notComplete, {
    [PRIMARY_APPROVAL_CURRENT]: "the copied runtime policy lacks verified primary placement to check the copied approval",
  }, "unplaced primary with stray approval");
});
