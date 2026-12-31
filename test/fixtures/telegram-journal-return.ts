import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { createWeb2TelegramSetup } from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { publicKeyArgument, readPublicKey } from "../../deploy/linux/community-copy-format.ts";
import { readBackupCopy, recordCompleteCopy } from "../../deploy/linux/community-copy-status.ts";
import { placeCommunityReturn } from "../../deploy/linux/community-return-files.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { serveCommunityCopy } from "../../deploy/linux/web2-community-copy-cli.ts";
import { web2HostIssuerPublic } from "../../deploy/linux/web2-host-issuer.ts";
import { createKey, openCopy } from "../../harness/community-copy.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { actor } from "../telegram-fixture.ts";
import { copyPlan, copyRelease, manifest, recordSchema } from "./community-copy-plan.ts";
import { siteAddresses, siteIssuer, siteKeys } from "./site-keys.ts";
import { a, h, web2DirectoryFixture } from "./web2-directory.ts";

const SITE = "community-example", durableScope = "a".repeat(64);
const journal = join("data/telegram", "telegram-signup-free-v1-" + durableScope, "1".repeat(64) + ".sqlite");

// The small installation from community-copy.test.ts, with the same identity
// for the directory, copied database and guest. All issuer material is disposable.
export async function journalSite(t: TestContext, enabled = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "journal-return-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "state"), file = join(state, journal);
  const issuer = siteIssuer(), privateKey = issuer["keys/issuer/issuer-ed25519.pkcs8.der"];
  const { trust } = web2HostIssuerPublic(JSON.parse(issuer["keys/issuer/issuer-public.json"]));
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
    durableScope, generation: 1, draft, releaseArtifactDigest: h("1"), releaseSourceDigest: h("2"), targetDigest: "3".repeat(64),
    hostFingerprint: "copy-fixture-host",
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const, transactionHash: txHash, registrationBlock: "51",
      registrationBlockHash: h("7"), configurationRevision: 1, configurationSha256: "4".repeat(64),
    },
    registrationAuthority: { registrar: a("1"), registrarRevision: "3", maxSafeBlockAgeSeconds: "600" },
  };
  const release = {
    schema: "pirate.complete-linux-web2-release/1" as const, artifactDigest: body.releaseArtifactDigest,
    sourceDigest: body.releaseSourceDigest,
    graph: { installationId: SITE, durableScope, directoryRuntimeBinding: nativeCanonical(draft.deployment) },
  };
  const original = {
    schema: "pirate.web2-native-application-original/1" as const,
    record: signRecord(body, trust, privateKey), release: signRecord(release, trust, privateKey), trust, durableScope,
  };
  const { communityId, communityKey, app: { origin } } = config;
  const stateRoot = join(state, "data/telegram");
  const policy = { installationId: SITE, origin, generation: 1,
    graph: { stateRoots: enabled ? { telegram: stateRoot } : {} },
    ...(enabled && { telegram: { enabled, stateRoot, mode: "wizard-managed" } }) };
  const files = {
    ...siteKeys, ...issuer,
    "state/inputs/upstream-ca.crt": "certificate",
    "state/service/service-secrets/backend.json": { bindingPolicy: signRecord(policy, trust, privateKey) },
    "state/wizard/web2-wizard-original.json": { schema: "pirate.web2-wizard-original/1", revision: 1,
      enrollment: draft.enrollment },
    "setup/public/identities.json": { schema: "pirate.web2-host-identities/1", hostname: new URL(origin).hostname,
      communityId, communityKey, durableScope, addresses: siteAddresses, rewardsProgramId: h("e"),
      upstreamCaSha256: createHash("sha256").update("certificate").digest("hex") },
    "setup/public/host-0123456789abcdef/provision.json": { dns: { serverIpv4: "192.0.2.1" }, rpcTransportUrl: deployment.rpcUrl },
  };
  for (const [name, value] of Object.entries(files)) {
    const target = join(root, name);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, typeof value === "string" || value instanceof Uint8Array ? value : JSON.stringify(value), { mode: 0o600 });
  }
  await mkdir(join(state, "data/db"), { recursive: true, mode: 0o700 });
  if (enabled) {
    // workerd makes this alarm index at its first start, also when no bot is ever connected.
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const index = new DatabaseSync(join(dirname(file), "metadata.sqlite"));
    try {
      index.exec("CREATE TABLE _cf_ALARM(actor_id TEXT PRIMARY KEY, scheduled_time INTEGER, actor_name TEXT) WITHOUT ROWID");
    } finally { index.close(); }
  }
  const db = new DatabaseSync(join(state, "data/db/community.sqlite"));
  try {
    db.exec(`CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY,original_digest TEXT,original_json TEXT);
      CREATE TABLE application_identity(id INTEGER PRIMARY KEY,community_id TEXT,community_origin TEXT);
      CREATE TABLE native_business_bindings(kind TEXT,record_id TEXT PRIMARY KEY,original_digest TEXT);
      CREATE TABLE _pirate_linux_migrations(ordinal INTEGER,name TEXT,sha256 TEXT);
      CREATE TABLE karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE _pirate_web2_schema(singleton INTEGER PRIMARY KEY,manifest_sha256 TEXT,schema_json TEXT);
      CREATE TRIGGER native_original_no_update BEFORE UPDATE ON native_application_original BEGIN SELECT RAISE(ABORT,'immutable'); END;
      CREATE TRIGGER native_business_no_update BEFORE UPDATE ON native_business_bindings BEGIN SELECT RAISE(ABORT,'immutable'); END;`);
    db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").run(nativeDigest(original), nativeCanonical(original));
    db.prepare("INSERT INTO application_identity VALUES(1,?,?)").run(communityId, origin);
    for (const [i, row] of copyPlan.migrations.entries())
      db.prepare("INSERT INTO _pirate_linux_migrations VALUES(?,?,?)").run(i + 1, row.name, row.sha256);
    db.prepare("INSERT INTO _pirate_web2_schema VALUES(1,?,'[]')").run(manifest);
    db.exec(recordSchema);
  } finally { db.close(); }

  // Only simulate Bot API responses. The Wizard persists the generation and
  // omits its credentials from the copy even when the bot was still connected.
  const setup = (folder: string) => createWeb2TelegramSetup({
    directory: join(folder, "wizard/telegram-bot"), apiOrigin: "https://bot.invalid",
    async transport(input) {
      const method = String(input).split("/").at(-1);
      const ok = (result: unknown) => Response.json({ ok: true, result });
      if (method === "getMe") return ok({ id: Number(actor.botId), is_bot: true, username: "lessons_bot" });
      if (method === "getWebhookInfo") return ok({ url: "" });
      if (method === "setWebhook" || method === "deleteWebhook" || method === "setMyCommands") return ok(true);
      throw Error("unexpected_bot_request");
    },
  });
  const connect = async (folder: string, baseGeneration: number) => (await setup(folder)).act("telegram-connect", {
    baseGeneration, botToken: actor.botId + ":" + randomBytes(24).toString("base64url"), requestId: randomBytes(16).toString("hex"),
  }, { origin });

  async function copyAndPlace() {
    const previous = Date.now() - 86_400_000;
    await recordCompleteCopy(state, new Date(previous).toISOString());
    const keys = await createKey(join(root, "recipient")), copy = join(root, "archive"), opened = join(root, "opened");
    const out = createWriteStream(copy);
    const input = { site: SITE, state, keys: join(root, "keys"), setup: join(root, "setup"), out,
      steps: Buffer.from("{}"), ...copyRelease, policy: { keys: [], tokens: [] },
      readSpace: async () => ({ device: 1, free: 2 ** 50 }) };
    const argument = publicKeyArgument(readPublicKey(await readFile(keys.publicKey)));
    const done = await serveCommunityCopy(argument, input).finally(() => out.destroy());
    assert("notComplete" in done);
    const sha256 = (await readFile(copy)).subarray(-32).toString("hex");
    assert.equal(done.sha256, sha256);
    const report = await openCopy({ copy, privateKeyFile: keys.privateKey, folder: opened });
    assert.equal(report.site, SITE);
    assert.deepEqual(report.notComplete, done.notComplete);
    const receipt = "receipt" in done ? done.receipt : undefined;
    if (receipt === "sha256")
      assert.deepEqual(await serveCommunityCopy("saved-" + sha256, input), { status: "confirmed", sha256 });
    const marker = (await readBackupCopy(state)).at;
    assert.equal(marker, receipt === "sha256" ? Date.parse(report.createdAt) : previous);

    const target = join(root, "return"), placed = join(target, "state");
    for (const path of ["state/maintenance", "state/data", "state/plans", "state/wizard", "state/service", "keys", "setup/public"])
      await mkdir(join(target, path), { recursive: true, mode: 0o700 });
    await placeCommunityReturn({ opened, copySha256: sha256, state: placed, keys: join(target, "keys"), setup: join(target, "setup") });
    const identity = JSON.parse(await readFile(join(target, "setup/public/identities.json"), "utf8"));
    assert.equal(identity.communityId, communityId);
    assert.equal(identity.hostname, new URL(origin).hostname);
    return { placed, path: join(placed, journal), problems: done.notComplete, receipt, advanced: marker !== previous };
  }
  return { state, file, setup, connect, copyAndPlace, communityId, origin };
}
