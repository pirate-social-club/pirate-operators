import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync, rmSync } from "node:fs";
import { chmod, chown, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { encodeAbiParameters, keccak256, toHex } from "viem";
import { tmpdir } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { Writable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { Miniflare } from "miniflare";
import { serveCommunityCopy } from "../deploy/linux/web2-community-copy-cli.ts";
import { copyWriter, publicKeyArgument, readPublicKey } from "../deploy/linux/community-copy-format.ts";
import { clearCopyWork, writeCommunityCopy } from "../deploy/linux/community-copy.ts";
import { LAST_COMPLETE_COPY, readBackupCopy, recordCompleteCopy } from "../deploy/linux/community-copy-status.ts";
import { damagedTogether, type CopiedSite } from "../deploy/linux/community-copy-checks.ts";
import { copiedNames, returnedRedirect } from "../deploy/linux/community-return-names.ts";
import { returnedHost } from "../deploy/linux/community-return-files.ts";
import { firstImport, refusedApproval, verifyAttendedRole } from "../deploy/linux/web2-attended-import.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
import { placeHostReturn } from "../deploy/linux/web2-host-return.ts";
import { requireCanonicalTrust } from "../deploy/linux/shared-ingress.ts";
import { policyFiles } from "../deploy/linux/community-copy-files.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { settlePinJournal } from "../deploy/linux/community-return-settle.ts";
import { videoPinRequest, videoPinScope } from "../packages/community-media/video-pin.ts";
import { signServiceRequest } from "../packages/moderation/pairing.ts";
import { OWNER_PIN_REMOVE_PATH, pinOperationId } from "../packages/release/artifacts.ts";
import { ownerReleaseKey } from "../packages/release/owner-release.ts";
import { inspectPinJournal } from "../deploy/linux/web2-pin-status.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import { preparePin, publicGateways } from "../packages/community/ipfs.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { publisher } from "./fixtures/release-admission.ts";
import { openSqliteD1, sqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { renderFullNativeConfig } from "../deploy/linux/full-native-config.ts";
import { checkLiveLink } from "./fixtures/community-copy-live.ts";
import { archiveSongs } from "./fixtures/community-copy-stems.ts";
import { copyPlan, copyRelease, manifest, copyChecks, recordSchema } from "./fixtures/community-copy-plan.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import { web2HostIssuerPublic } from "../deploy/linux/web2-host-issuer.ts";
import { createHostIdentities, createRedirectLeaf } from "../deploy/linux/web2-host-keys.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { createKey, openCopy, pull, runCopyCommand } from "../harness/community-copy.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { quicknetRuntimePin } from "../packages/rewards/validation.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { web2NativeOriginal, web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { UNREGISTERED_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { removeSongArtwork, saveSongArtwork } from "../packages/community/song-artwork.ts";
import { artworkKey, postArtwork } from "../packages/community/song-artwork-version.ts";
import { encodeProfilePng } from "../packages/community-profile/png.ts";
import { readProfileImage, saveProfile } from "../packages/community-profile/media.ts";
import { CommunityProfileStore } from "../packages/community-profile/store.ts";
import { profileMutation } from "../packages/community-profile/validation.ts";
import { accountSession } from "../packages/community/accounts.ts";
import { Bee, Bytes } from "@ethersphere/bee-js";
import { bindPrivateWriter } from "../services/live-private-writer.ts";
import { LIVE_BROADCAST_VERSION, LIVE_VERSION, type LiveBroadcastView } from "../packages/community/live.ts";
import { RELEASE_POLICY } from "../packages/community/manifest-core.ts";
import { ownedSubmission, reserveSubmission, sealSubmission } from "../packages/community/submissions.ts";
import { communityLiveApi } from "../services/community-live.ts";
import { createSwarmLiveTransport } from "../services/community-live-swarm.ts";
import { communityReleaseApi } from "../services/community-release-api.ts";
import { cleanupUnfinishedUploads, UNFINISHED_UPLOAD_RETENTION_MS } from "../services/unfinished-upload-cleanup.ts";
import { removeProfileMedia } from "../services/community-profile-removal.ts";
import { privateKeyToAccount } from "viem/accounts";
import { siteAddresses, siteIssuer, siteKeys } from "./fixtures/site-keys.ts";
import { a, h, web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { firstWallet, hostname, walletSwitchFixture } from "./fixtures/web2-wallet-switch.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import * as ensSite from "./fixtures/web2-host-ens.ts";

const SITE = "community-example";
const root = join(import.meta.dirname, "..");
/** Every one of these holds a marker, and none may be in a copy. */
const NEVER = {
  "state/wizard/telegram-bot/bot-token.secret": "token",
  "state/wizard/telegram-bot/webhook-secret-g1.secret": "token",
  // Left by a power cut between the write and the rename.
  "state/wizard/telegram-bot/.bot-token-g2.secret.4711.0a1b2c.tmp": "token",
  "state/wizard/ens-mirror/filebase-ipns.token": "token",
  "state/inputs/swarm-auth.txt": "token",
  // The policy names this one as a token, so its ordinary name does not help it.
  "state/inputs/drawing.hex": "token",
  "state/inputs/live-writer-token.txt": "unknown",
  "state/wizard/new-provider.json": "unknown",
  "state/plans/web2-new-record.json": "unknown",
  "keys/roles/new-provider.bin": "unknown",
  "keys/new-folder/note": "unknown",
  "setup/public/new-record.json": "unknown",
  "setup/public/host-0123456789abcdef/private-author.json": "made again",
  "setup/public/host-0123456789abcdef/private-live-units.json": "made again",
  // Only like the folder that setup unpacks its tools into.
  "setup/tools-note.json": "unknown",
  "setup/tools-k3_x9ab2-old/record.json": "unknown",
  "setup/tmp-note.json": "unknown",
};
const NEVER_FOLDERS = {
  "state/private-playback": "made again",
  "state/wizard/community-media-vault": "token",
  "state/wizard/community-speech-vault": "token",
  "state/maintenance/backups": "older database",
  "setup/attended": "work of setup, with the owner's link",
  "setup/tools-k3_x9ab2": "downloaded release",
};
const HOSTNAME = "community.example.test", COMMUNITY_KEY = `0x${"c".repeat(64)}` as const;
const durableScope = "a".repeat(64);
const IDENTITIES = JSON.stringify({ schema: "pirate.web2-host-identities/1", hostname: HOSTNAME, communityKey: COMMUNITY_KEY,
  communityId: directoryInstanceId(6343, COMMUNITY_KEY), durableScope, rewardsProgramId: "0x" + "e".repeat(64), addresses: siteAddresses, upstreamCaSha256: createHash("sha256").update("certificate").digest("hex") });
const PROVISION = JSON.stringify({ dns: { serverIpv4: "192.0.2.1" }, rpcTransportUrl: "https://rpc.example.test" });
const REGISTERED = JSON.stringify({ schema: "pirate.web2-wizard-original/1", revision: 1,
  enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
const ISSUER_KEY = "keys/issuer/issuer-ed25519.pkcs8.der", ISSUER_PUBLIC = "keys/issuer/issuer-public.json";
const BACKEND = "state/service/service-secrets/backend.json";
const ISSUER = siteIssuer(), TRUST = web2HostIssuerPublic(JSON.parse(ISSUER[ISSUER_PUBLIC])).trust;
const RUNTIME = { installationId: SITE, origin: "https://" + HOSTNAME, generation: 1 };
const KEPT: Record<string, string | Buffer> = {
  ...siteKeys,
  ...ISSUER,
  [BACKEND]: JSON.stringify({ bindingPolicy: signRecord(RUNTIME, TRUST, ISSUER[ISSUER_KEY]) }),
  "state/installation-owner.json": "{}",
  "state/inputs/upstream-ca.crt": "certificate",
  "state/wizard/telegram-bot/state.json": JSON.stringify({ schema: "pirate.web2-telegram-setup/1", state: "disconnected", generation: 1, updatedAt: 1 }),
  "state/plans/web2-original.json": "{\"original\":true}",
  "keys/gen-2-0123456789abcdef-1798067670/owner-approval.json": "{}",
  "keys/custom/signing.key": "a key at a path that only the policy names",
  "setup/public/identities.json": IDENTITIES,
  "setup/public/host-0123456789abcdef/provision.json": PROVISION,
  "state/wizard/web2-wizard-original.json": REGISTERED,
};
const MARKER = "must-not-be-in-a-copy";
const sqlString = (value: string) => "'" + value.replaceAll("'", "''") + "'";

const INSTALLATION = await copyInstallation();
async function copyInstallation(returnedSha256?: string, upgradedSha256?: string, beforeRegistration = false) {
  const { config, profile, records } = await web2DirectoryFixture(1, "", undefined, { chainId: 6343, controller: a("4") });
  const { enrollmentPlan, enrollmentOf } = await import("./fixtures/wizard-operator-enrollment.ts");
  const { enrollmentDocument } = await import("../packages/community/hosted-enrollment.ts");
  const planned = beforeRegistration ? await enrollmentPlan(config) : undefined;
  const enrollment = planned && enrollmentDocument(enrollmentOf(planned, 1_800_000_000));
  const profileDoc = web2ProfileDocument(profile), enrollmentId = planned?.id ?? h("9"), txHash = h("8");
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
      operations: enrollment ? [] : [{ kind: "registration", state: "consumed", transactionHash: txHash, receipt: null }],
    },
    // The native reader authenticates the host record. The controller proof is opaque here.
    ...(enrollment ? { authorization: { enrollment, controllerSignature: h("1") } } : {}),
  });
  const privateKey = ISSUER[ISSUER_KEY], trust = TRUST;
  const evidence = {
    schema: "pirate.linux-web2-enrollment-evidence/1" as const, transactionHash: txHash, registrationBlock: "51",
    registrationBlockHash: h("7"), configurationRevision: returnedSha256 ? 2 : 1, configurationSha256: returnedSha256 ?? "4".repeat(64),
  };
  const body = {
    schema: "pirate.linux-web2-install-plan/1" as const, planId: "web2-" + enrollmentId.slice(2), installationId: SITE,
    durableScope, generation: 1, draft, releaseArtifactDigest: h("1"), releaseSourceDigest: h("2"), targetDigest: "3".repeat(64),
    hostFingerprint: "copy-fixture-host",
    enrollment: enrollment ? {
      schema: "pirate.linux-web2-installation-authorization/1", enrollmentId, controller: config.controller,
      enrollmentSha256: canonicalDigest(enrollment), expiresAt: String(enrollment.expiresAt), safeBlock: "50",
      safeBlockHash: h("c"), observedAt: "1799999999", configurationRevision: 1, configurationSha256: canonicalDigest(config),
    } : evidence,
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
  const originalJson = nativeCanonical(original), originalDigest = nativeDigest(original);
  await web2NativeOriginal(originalJson);
  const upgradeBody = { ...body, generation: 2, releaseArtifactDigest: h("5"), releaseSourceDigest: h("6"),
    enrollment: upgradedSha256 ? { ...evidence, configurationRevision: 2, configurationSha256: upgradedSha256 } : evidence };
  const upgradeRelease = { ...release, artifactDigest: upgradeBody.releaseArtifactDigest, sourceDigest: upgradeBody.releaseSourceDigest };
  const releaseSha256 = "7".repeat(64);
  const upgrade = {
    schema: "pirate.web2-native-application-upgrade/1" as const, originalDigest, previousGeneration: 1,
    previousPlanDigest: nativeDigest(body), previousReleaseSha256: "8".repeat(64), releaseSha256,
    record: signRecord(upgradeBody, trust, privateKey), release: signRecord(upgradeRelease, trust, privateKey), trust, durableScope,
  };
  const upgradeJson = nativeCanonical(upgrade), upgradeDigest = nativeDigest(upgrade);
  await web2NativeUpgrade(upgradeJson, originalJson);
  const { communityId } = draft.enrollment, { origin } = draft;
  const identity = `INSERT INTO application_identity(id,community_id,community_origin) VALUES(1,${sqlString(communityId)},${sqlString(origin)})`;
  const sql = [
    "CREATE TABLE native_application_original(singleton INTEGER PRIMARY KEY,original_digest TEXT NOT NULL,original_json TEXT NOT NULL)",
    "CREATE TABLE application_identity(id INTEGER PRIMARY KEY CHECK(id=1),community_id TEXT NOT NULL,community_origin TEXT NOT NULL)", identity,
    // Keep the digest check independent of foreign keys so either failure can be detected alone.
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
  return { config, originalDigest, originalJson, upgradeDigest, upgradeJson, releaseSha256, communityId, origin, identity, sql };
}

async function put(folder: string, files: Record<string, string | Buffer>) {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(folder, path, ".."), { recursive: true, mode: 0o700 });
    await writeFile(join(folder, path), text, { mode: 0o600 });
  }
}

/** The database and object store of a community, in the runtime that it uses. */
const site = (state: string) => new Miniflare({
  modules: true, compatibilityDate: "2026-07-30",
  d1Databases: { DB: "community" }, d1Persist: join(state, "data/db"),
  r2Buckets: { MEDIA: "media" }, r2Persist: join(state, "data/objects"),
  script: `
    const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
    const sha = async bytes => hex(await crypto.subtle.digest("SHA-256", bytes));
    export default { async fetch(request, env) {
      const url = new URL(request.url), n = Number(url.searchParams.get("n"));
      if (url.pathname === "/begin") {
        await env.DB.batch([...${JSON.stringify(INSTALLATION.sql)},
          "CREATE TABLE credits(id INTEGER PRIMARY KEY AUTOINCREMENT, filler BLOB)",
          "CREATE TABLE media(key TEXT PRIMARY KEY, sha TEXT, etag TEXT)",
          "CREATE TABLE media_submissions(object_key TEXT, upload_state TEXT, audio_bytes INTEGER, object_etag TEXT, audio_sha256 TEXT)",
          "CREATE TABLE media_stems(object_key TEXT,state TEXT,byte_length INTEGER,object_etag TEXT,sha256 TEXT,duration_ms INTEGER)",
          "CREATE TRIGGER song_in AFTER INSERT ON media BEGIN INSERT INTO media_submissions VALUES(new.key,'sealed',20000,new.etag,'0x'||new.sha); END",
          "CREATE TRIGGER song_out AFTER DELETE ON media BEGIN DELETE FROM media_submissions WHERE object_key=old.key; END",
          "CREATE TABLE debits(id INTEGER PRIMARY KEY AUTOINCREMENT, credit INTEGER)"].map(sql => env.DB.prepare(sql)));
        for (let i = 0; i < 16; i++) await env.DB.batch([
          env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO credits(filler) SELECT randomblob(4096) FROM n"),
          env.DB.prepare("INSERT INTO debits(credit) SELECT id FROM credits WHERE id NOT IN (SELECT credit FROM debits)")]);
        await env.DB.batch(["CREATE TABLE community_sessions(session_hash TEXT PRIMARY KEY, csrf_token TEXT)",
          "CREATE TABLE login_challenges(challenge_id TEXT PRIMARY KEY, message TEXT)",
          "INSERT INTO community_sessions VALUES('one','${MARKER}')", "INSERT INTO login_challenges VALUES('one','${MARKER}')",
          ${JSON.stringify(recordSchema)}].map(sql => env.DB.prepare(sql)));
        if (url.searchParams.has("empty")) return new Response("done");
        const upload = await env.MEDIA.createMultipartUpload("large"), part = new Uint8Array(5 * 1024 ** 2).fill(7);
        await upload.complete([await upload.uploadPart(1, part), await upload.uploadPart(2, new Uint8Array(1000).fill(8))]);
        const hash = await sha(part), stem = await env.MEDIA.put("stem", part, { customMetadata: { sha: hash, sha256: "0x" + hash } });
        await env.DB.prepare("INSERT INTO media_stems VALUES('stem','sealed',?,?,?,1000)").bind(part.length, stem.etag, "0x" + hash).run();
      }
      if (url.pathname === "/write") await env.DB.batch([
        env.DB.prepare("INSERT INTO credits(filler) VALUES(randomblob(4096))"),
        env.DB.prepare("INSERT INTO debits(credit) SELECT max(id) FROM credits")]);
      if (url.pathname === "/media") {
        // As the site does: a row always has its object, first written and last removed.
        const bytes = crypto.getRandomValues(new Uint8Array(20000)), hash = await sha(bytes);
        const saved = await env.MEDIA.put("song-" + n, bytes, { customMetadata: { sha: hash, sha256: "0x" + hash } });
        await env.DB.prepare("INSERT INTO media VALUES(?,?,?)").bind("song-" + n, hash, saved.etag).run();
        await env.DB.prepare("DELETE FROM media WHERE key=?").bind("song-" + (n - 20)).run();
        await env.MEDIA.delete("song-" + (n - 20));
      }
      if (url.pathname === "/check") {
        const objects = [];
        for (const { key } of (await env.MEDIA.list()).objects) {
          const found = await env.MEDIA.get(key), bytes = await found.arrayBuffer();
          objects.push({ key, sha: found.customMetadata?.sha, size: bytes.byteLength, right: key === "large" || await sha(bytes) === found.customMetadata.sha });
        }
        const { results: media } = await env.DB.prepare("SELECT key, sha FROM media").all();
        return Response.json({ objects, media, ...await env.DB.prepare(
          "SELECT (SELECT count(*) FROM credits) AS credits, (SELECT max(id) FROM credits) AS last, (SELECT count(*) FROM debits) AS debits, " +
          "(SELECT count(*) FROM debits JOIN credits ON credits.id=debits.credit) AS pairs, " +
          "(SELECT count(*) FROM community_sessions)+(SELECT count(*) FROM login_challenges) AS signedIn").first() });
      }
      return new Response("done");
    } }`,
});

async function call(running: Miniflare, path: string) {
  const answer = await running.dispatchFetch("http://site" + path);
  const text = await answer.text();
  assert.equal(answer.status, 200, text);
  return text;
}

test("a copy of a community that never stops writing is whole, private and opens again", { timeout: 300_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const state = join(folder, "state"), copies = join(folder, "copies");
  const marked = [...Object.keys(NEVER), ...Object.keys(NEVER_FOLDERS).map(name => name + "/file")];
  await put(folder, { ...KEPT, ...Object.fromEntries(marked.map(name => [name, MARKER])) });
  const { privateKey, publicKey } = await createKey(join(folder, "copy-key"));

  // As SSH, it gets the remote command last: sudo -n bash -s -- SITE KEY
  const ssh = async (name: string, line: string) => {
    const file = join(folder, name);
    await writeFile(file, `#!/bin/bash
cat >/dev/null
set -- \${@: -1}
site=$6 key=$7
copy() { "${process.execPath}" "${root}/test/fixtures/community-copy-server.ts" "${folder}" "$site" "$key" "$@"; }
${line}
`, { mode: 0o700 });
    return file;
  };
  const run = (program: string) => pull({ server: "admin@server.example", site: SITE, publicKeyFile: publicKey, folder: copies, ssh: program });

  const live = site(state);
  t.after(() => live.dispose());
  await call(live, "/begin");
  let writing = true, written = 0, media = 0;
  const writers = [0, 1, 2].map(async () => { while (writing) { await call(live, "/write"); written++; } });
  for (let i = 0; i < 3; i++) writers.push((async () => { while (writing) await call(live, `/media?n=${media++}`); })());
  while (written < 20 || media < 60) await new Promise(done => setTimeout(done, 20));
  const before = written;
  const done = await run(await ssh("ssh-good", "copy")) as { copy: string; objects: number; notComplete: unknown[]; leftOut: { path: string; reason: string }[] };
  assert.deepEqual(done.notComplete, [], "what the site removes meanwhile is not missing");
  const during = written - before;
  writing = false;
  await Promise.all(writers);
  assert(during > 0, "the site must have written during the copy");
  t.diagnostic(`${during} transactions and ${media} media writes; ${done.objects} objects copied`);

  assert.match(done.copy, new RegExp(`/copies/${SITE}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}Z\\.copy$`));
  assert.deepEqual(await readdir(copies), [done.copy.slice(copies.length + 1)]);
  assert.equal((await stat(done.copy)).mode & 0o777, 0o600);
  const leftovers = async () => (await readdir(state)).filter(name => name.startsWith("copy-work"));
  assert.deepEqual(await leftovers(), [], "nothing stays on the server");

  const opened = join(folder, "opened");
  const about = await openCopy({ copy: done.copy, privateKeyFile: privateKey, folder: opened });
  assert.equal(about.site, SITE);
  assert.equal(`${SITE}-${about.createdAt.slice(0, 19).replaceAll(":", "-")}Z.copy`, basename(done.copy));
  for (const [path, text] of Object.entries(KEPT)) assert.deepEqual(await readFile(join(opened, path)), typeof text === "string" ? Buffer.from(text) : text);
  assert.equal(await readFile(join(opened, "setup/steps.json"), "utf8"), "{\"choices\":1}");
  // Neither a token, nor an unknown file, nor a session is in it, under any name,
  // and the result lists each file with its reason.
  const search = spawnSync("grep", ["-rlaF", MARKER, opened], { encoding: "utf8" });
  assert.equal(search.status, 1, search.stdout + search.stderr);
  assert.deepEqual(Object.fromEntries(done.leftOut.map(row => [row.path, row.reason])), { ...NEVER, ...NEVER_FOLDERS });
  assert.deepEqual([about.notComplete, about.leftOut], [done.notComplete, done.leftOut], "opening says what pulling said");

  // The runtime starts on the copy. Every transaction in it is whole, none that
  // was finished before the copy is missing, and each object has its own bytes.
  const returned = site(join(opened, "state"));
  t.after(() => returned.dispose());
  const found = JSON.parse(await call(returned, "/check")) as
    { objects: { key: string; sha?: string; size: number; right: boolean }[]; media: { key: string; sha: string }[]; credits: number; last: number; debits: number; pairs: number; signedIn: number };
  assert.equal(found.signedIn, 0);
  assert.equal(found.credits, found.last);
  assert.equal(found.debits, found.credits);
  assert.equal(found.pairs, found.credits);
  assert(found.credits >= 8000 + before && found.credits <= 8000 + written, `${found.credits} rows, ${before} to ${written} written`);
  assert(found.objects.length > 10 && found.objects.every(row => row.right), JSON.stringify(found.objects.filter(row => !row.right)));
  // The database and the media are of one moment: each row still has its object.
  const kept = new Map(found.objects.map(row => [row.key, row.sha]));
  assert(found.media.length > 10);
  assert.deepEqual(found.media.filter(row => kept.get(row.key) !== row.sha), []);
  assert.equal(found.objects.find(row => row.key === "large")!.size, 5 * 1024 ** 2 + 1000);
  assert.equal(found.objects.find(row => row.key === "stem")!.size, 5 * 1024 ** 2);

  // Pulling removes only what a killed run for this site left on an earlier day.
  const old = new Date(Date.now() - 2 * 86_400_000), mine = `.${SITE}-12-1700000000000.partial`, today = `.${SITE}-13-1700000000000.partial`;
  const others = [".film.partial", `.${SITE}-notes.partial`, `.${SITE}-2-12-1700000000000.partial`, `.${SITE}-12-1700000000000.partial.partial`];
  for (const name of [mine, today, ...others]) await writeFile(join(copies, name), "");
  const linked = `.${SITE}-14-1700000000000.partial`, inside = `.${SITE}-15-1700000000000.partial`;
  await symlink(join(copies, others[0]!), join(copies, linked));
  await mkdir(join(copies, inside));
  for (const name of [mine, inside, ...others]) await utimes(join(copies, name), old, old);
  await assert.rejects(run(await ssh("ssh-none", "exit 1")), /copy_incomplete/);
  assert.deepEqual((await readdir(copies)).sort(), [basename(done.copy), today, linked, inside, ...others].sort());
  for (const name of [today, linked, inside, ...others]) await rm(join(copies, name), { recursive: true });

  // Nothing that failed or is cut off gets a name, and the good copy stays.
  const names = await readdir(copies), prior = await readFile(join(state, LAST_COMPLETE_COPY));
  const failing: [name: string, line: string, code: string][] = [
    // The connection ends early and says nothing, or it breaks after the last byte.
    ["ssh-cut", "copy 2>/dev/null | head -c 3000000", "copy_incomplete"],
    ["ssh-lost", "copy; exit 255", "copy_incomplete"],
    ["ssh-full", "copy 1000000000", "copy_space_insufficient"],
    // What arrived is not what the server says it sent.
    ["ssh-other", `copy 2> >(sed 's/"bytes":/"bytes":1/' >&2)`, "copy_not_what_the_server_sent"],
  ];
  for (const [name, line, code] of failing) {
    await assert.rejects(run(await ssh(name, line)), (error: Error) => error.message === code, name);
    assert.deepEqual(await readdir(copies), names, name);
    assert.deepEqual(await readFile(join(state, LAST_COMPLETE_COPY)), prior, name);
    assert.deepEqual(await leftovers(), [], name);
  }

  // No copy while an upgrade or a restore is unfinished.
  for (const name of ["state/plans/web2-upgrade-journal.json", "state/plans/web2-restore-journal.json",
    "state/maintenance/maintenance-guard.json", "state/control/active-web2-service.json"]) {
    await put(folder, { [name]: "{\"ownerKind\":\"web2-upgrade-cli\"}" });
    await assert.rejects(run(await ssh("ssh-good", "copy")), /copy_upgrade_unfinished/, name);
    await rm(join(folder, name));
  }

  // The policy names a key that is in none of the folders.
  await rm(join(folder, "keys/custom"), { recursive: true });
  await assert.rejects(run(await ssh("ssh-good", "copy")), /copy_key_outside_folders/);

  // The site's start removes what a killed copy left, and not a copy that runs.
  // `spawn` returns before the kernel has filled in the command line. Until then the
  // process has no name. A real copy makes its folder itself, so it always has one.
  const running = spawn("bash", ["-c", "echo started; sleep 30 >/dev/null; :", "community-copy"], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await once(running.stdout, "data");
    const mine = `copy-work-${running.pid}`;
    await put(state, { [`${mine}/0`]: "", "copy-work-999999999/0": "" });
    await clearCopyWork(state);
    assert.deepEqual(await leftovers(), [mine]);
  } finally { running.kill(); }

  // One changed bit, a missing end and another key are each noticed.
  const bytes = await readFile(done.copy), bad = join(folder, "bad.copy");
  bytes[bytes.length >> 1]! ^= 1;
  await writeFile(bad, bytes);
  await assert.rejects(openCopy({ copy: bad, privateKeyFile: privateKey, folder: join(folder, "bad-1") }), /copy_changed/);
  bytes[bytes.length >> 1]! ^= 1;
  await writeFile(bad, bytes.subarray(0, bytes.length - 40));
  await assert.rejects(openCopy({ copy: bad, privateKeyFile: privateKey, folder: join(folder, "bad-2") }), /copy_incomplete/);
  const other = await createKey(join(folder, "other-key"));
  await assert.rejects(openCopy({ copy: done.copy, privateKeyFile: other.privateKey, folder: join(folder, "bad-3") }), /copy_made_for_another_key/);
  // Only the digest at the end is wrong, or something follows it.
  const digest = Buffer.from(bytes);
  digest[digest.length - 1]! ^= 1;
  for (const [name, content] of [["bad-4", digest], ["bad-5", Buffer.concat([bytes, Buffer.of(0)])]] as const) {
    await writeFile(bad, content);
    await assert.rejects(openCopy({ copy: bad, privateKeyFile: privateKey, folder: join(folder, name) }), /copy_incomplete/);
  }
  assert.deepEqual((await readdir(folder)).filter(name => /^bad-/.test(name)), [], "no keys stay where opening failed");
});

/** Copies the folders in this process, and opens the copy. */
async function copyAndOpen(folder: string, readSpace: () => Promise<{ device: number; free: number }>, policy: ReturnType<typeof policyFiles> = { keys: [], tokens: [] }, place = folder, about?: CopiedSite, write = writeCommunityCopy) {
  const { privateKey, publicKey } = await createKey(join(place, "copy-key")), copy = join(place, "a.copy"), opened = join(place, "opened");
  const done = await write({ site: SITE, publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(copy),
    state: join(folder, "state"), keys: join(folder, "keys"), setup: join(folder, "setup"), steps: Buffer.from("{}"),
    ...copyRelease, policy, readSpace, ...(about ? { about } : {}) });
  const { notComplete, leftOut } = await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
  assert.deepEqual({ notComplete, leftOut }, { notComplete: done.notComplete, leftOut: done.leftOut });
  return { opened, done };
}
const roomy = async () => ({ device: 1, free: 2 ** 50 });

// Exercise the receipt decision and reopen even the incomplete copies. A refused
// key, like a damaged archive, must leave the Settings reminder overdue.
async function archiveChecks(folder: string, about?: CopiedSite) {
  const state = join(folder, "state"), at = Date.now() - 3 * 86_400_000;
  await recordCompleteCopy(state, new Date(at).toISOString());
  const { privateKey, publicKey } = await createKey(join(folder, "recipient"));
  const argument = publicKeyArgument(readPublicKey(await readFile(publicKey)));
  return async (policy: ReturnType<typeof policyFiles> = { keys: [], tokens: [] }, readSpace = roomy) => {
    const place = await mkdtemp(join(folder, "archive-")), copy = join(place, "site.copy"), opened = join(place, "opened");
    const out = createWriteStream(copy);
    try {
      const input = { site: SITE, state, out, keys: join(folder, "keys"),
        setup: join(folder, "setup"), steps: Buffer.from("{}"), ...copyRelease, policy, readSpace, about };
      const result = await serveCommunityCopy(argument, input);
      const report = await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
      assert("notComplete" in result && Array.isArray(report.notComplete));
      assert.deepEqual(report.notComplete, result.notComplete);
      assert.equal("receipt" in result, !report.notComplete.length);
      if (report.notComplete.length) {
        const digest = (await readFile(copy)).subarray(-32).toString("hex");
        assert.equal(digest, result.sha256);
        await assert.rejects(serveCommunityCopy("saved-" + digest, input), /copy_receipt_mismatch|ENOENT/);
      }
      const withoutEvidence = "liveOrdersWithoutLinkEvidence" in report ? report.liveOrdersWithoutLinkEvidence : undefined;
      assert.equal(withoutEvidence, "liveOrdersWithoutLinkEvidence" in result ? result.liveOrdersWithoutLinkEvidence : undefined);
      return { opened, sha256: result.sha256, problems: report.notComplete.map(row => row.object).sort(),
        ...(typeof withoutEvidence === "number" ? { withoutEvidence } : {}) };
    } finally {
      out.destroy();
      assert.deepEqual(await readBackupCopy(state), { at, overdue: true });
    }
  };
}

test("archive checks the readback format even when the length is right", async t => {
  const { folder } = await smallSite(t), copy = await archiveChecks(folder), path = "state/inputs/readback.key";
  const valid = randomBytes(32).toString("hex");
  await put(folder, { [path]: valid });
  const good = await copy();
  assert.deepEqual(good.problems, []);
  assert((await readFile(join(good.opened, path), "utf8")) === valid);
  for (const text of [valid.slice(1), "G" + valid.slice(1), "A" + valid.slice(1), Buffer.alloc(64, 0xe1)]) {
    await put(folder, { [path]: text });
    await assert.rejects(copy(), { message: "copy_key_damaged", detail: { path } });
  }
});

for (const account of ["operator", "publisher", "live-feed"] as const)
test(`archive checks the copied ${account} address after the first read`, async t => {
  const { folder } = await smallSite(t), copy = await archiveChecks(folder);
  assert.deepEqual((await copy()).problems, []);
  const changed = JSON.stringify({ ...JSON.parse(IDENTITIES), addresses: { ...siteAddresses,
    [account]: siteAddresses[account === "operator" ? "publisher" : "operator"] } });
  let round = 0;
  const { opened, problems } = await copy(undefined, async () => {
    if (++round === 2) await put(folder, { [identitiesFile]: changed });
    return roomy();
  });
  assert((await readFile(join(opened, identitiesFile), "utf8")) === changed);
  assert.deepEqual(problems, [identitiesFile]);
});

test("archive checks the authority against the copied identities after the first read", async t => {
  const { folder } = await smallSite(t), copy = await archiveChecks(folder);
  assert.deepEqual((await copy()).problems, []);
  const changed = JSON.stringify({ ...JSON.parse(IDENTITIES), upstreamCaSha256: hashText("other authority").slice(2) });
  let round = 0;
  const { opened, problems } = await copy(undefined, async () => {
    if (++round === 2) await put(folder, { [identitiesFile]: changed });
    return roomy();
  });
  assert.equal(await readFile(join(opened, identitiesFile), "utf8"), changed);
  assert.equal(await readFile(join(opened, "state/inputs/upstream-ca.crt"), "utf8"), "certificate");
  assert.deepEqual(problems, ["state/inputs/upstream-ca.crt"]);
});

test("archive checks the optional phone identity of a named site", async t => {
  const { folder, policy, sign } = await primarySite(t), copy = await archiveChecks(folder);
  const selected = policyFiles(policy);
  assert.deepEqual((await copy(selected)).problems, []);
  const path = "state/phone/address-ed25519.pkcs8.der";
  const pair = generateKeyPairSync("ed25519");
  const phone = { publicKey: pair.publicKey.export({ format: "jwk" }).x };
  await put(folder, { [BACKEND]: sign({ ...policy, ingress: { ...policy.ingress, phone } }) });
  // Supply the policy-selected file just as a phone-enabled installation does.
  selected.keys.push(join(folder, path));
  const save = async (key: typeof pair.privateKey) => {
    const bytes = key.export({ format: "der", type: "pkcs8" });
    await put(folder, { [path]: bytes });
    const { opened, problems } = await copy(selected);
    assert(bytes.equals(await readFile(join(opened, path))));
    return problems;
  };
  assert.deepEqual(await save(pair.privateKey), []);
  assert.deepEqual(await save(generateKeyPairSync("ed25519").privateKey), [path]);
});

// An unused pair must not replace the signed primary. Moving the copy must keep
// the name and pins, even though setup cannot install a primary yet.
async function primarySite(t: TestContext, name = "site.hns-test") {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "h-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const origin = "https://" + name, backend = BACKEND;
  const sign = (body: object) => JSON.stringify({ bindingPolicy: signRecord(body, TRUST, ISSUER[ISSUER_KEY]) });
  await put(folder, { ...KEPT, "state/data/db/.keep": "", "plan.json": JSON.stringify(copyPlan),
    "setup/public/identities.json": JSON.stringify({ ...JSON.parse(IDENTITIES), hostname: name }) });
  const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
  db.exec(INSTALLATION.sql.join(";\n"));
  db.close();
  const page = "redirects/" + name;
  for (const path of ["redirect", page]) await mkdir(join(folder, "keys", path), { recursive: true, mode: 0o700 });
  const unused = await createRedirectLeaf(join(folder, "keys/redirect"), name);
  const leaf = await createRedirectLeaf(join(folder, "keys", page), name);
  const entrance = { ...leaf, allowedSpkiSha256: [...unused.allowedSpkiSha256, ...leaf.allowedSpkiSha256] };
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstreamServerName: name, upstream: "https://127.0.0.1:43443",
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy", executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy", httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance },
  };
  const policy = { installationId: SITE, origin, graph: {}, ingress } as unknown as Web2RuntimeBindingPolicy;
  await put(folder, { [backend]: sign(policy) });
  const copy = async () => copyAndOpen(folder, roomy, policyFiles(policy), await mkdtemp(join(folder, "try-")));
  return { folder, policy, name, entrance, unused, page, copy, backend, sign };
}

test("primary Handshake return asks for the missing mode before taking credentials or changing the host", async t => {
  const { copy, folder, name, backend } = await primarySite(t);
  const { opened } = await copy();
  const marker = join(folder, "recognition-key.json"), file = join(folder, "choices.json");
  const copySha256 = "a".repeat(64);
  await put(opened, { "copy-sha256": copySha256 });
  await writeFile(marker, "untouched", { mode: 0o600 });
  const before = await stat(join(opened, backend));
  const run = async (mode: string | undefined, ...args: string[]) => load(mode, "", args);
  const load = async (mode: string | undefined, pin: string, args: string[] = []) => {
    await writeFile(file, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: name, hostnameMode: mode,
      serviceUser: "operator", serverIpv4: "192.0.2.10", features: [],
      shipment: { directory: folder, sha256: "1".repeat(64) }, returning: { directory: opened, copySha256 },
      services: { file: join(folder, "services"), sha256: "2".repeat(64) },
      recognition: { binding: join(folder, "binding"), credentials: marker } }));
    return JSON.parse(execFileSync("/usr/bin/python3", ["-I", "-B", "-c", `
import contextlib, importlib.util, io, json, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
class Machine(m.Host):
    setup = keys = library = runtime = Path(sys.argv[2]).parent
    def check(self): raise m.Stop("host_touched")
    def own(self, path): raise AssertionError("ownership changed")
${pin}
with contextlib.redirect_stderr(io.StringIO()) as output:
    assert m.main(sys.argv[2:], Machine()) == 1
print(output.getvalue())`, join(root, "deploy/linux/web2-host-setup-cli.py"), file, ...args], { encoding: "utf8" }));
  };
  for (const args of [[], ["--names"], ["--approve", "1".repeat(64)], ["--stop-attended"]]) {
    const refused = await run(undefined, ...args);
    assert.equal(refused.error, "hns_primary_choice_required");
    assert.match(refused.next, /hostnameMode.*hns-primary/);
    assert.equal(await readFile(marker, "utf8"), "untouched");
  }
  // The corrected repeat needs the registrar pin before it takes the key or reaches the host.
  assert.equal((await load("hns-primary", "m.PRIMARY_REGISTRAR_SHA256 = None")).error, "hns_primary_trust_unavailable");
  assert.equal(await readFile(marker, "utf8"), "untouched");
  assert.equal((await run("hns-primary")).error, "host_touched");
  assert.equal(existsSync(marker), false);
  assert.equal((await stat(join(opened, backend))).ctimeMs, before.ctimeMs);
  assert(!existsSync(join(folder, name.replaceAll(".", "-"), "steps.json")));
});

test("primary Handshake copy refuses an unavailable or substituted identity", async t => {
  const { copy, folder, entrance, unused } = await primarySite(t);
  await writeFile(entrance.tlsCertFile, await readFile(unused.tlsCertFile));
  await writeFile(entrance.tlsKeyFile, await readFile(unused.tlsKeyFile));
  await assert.rejects(copy(), /hns_primary_identity_unavailable/);
  await rm(entrance.tlsKeyFile);
  await assert.rejects(copy(), /hns_primary_identity_unavailable/);
  assert.equal(existsSync(join(folder, "state", LAST_COMPLETE_COPY)), false);
});

test("primary Handshake return preserves only the checked identity at a new address before placement", async t => {
  const { copy, folder, policy, name, entrance, page, backend, sign, unused } = await primarySite(t);
  const { opened, done } = await copy();
  assert.deepEqual(done.notComplete, []);
  const copySha256 = "a".repeat(64), target = join(folder, "new"), serverIpv4 = "203.0.113.10";
  await put(opened, { "copy-sha256": copySha256 });
  const place = (hostname = name, hnsHostname?: string) => placeHostReturn({
    opened, copySha256, hostname, hnsHostname, serverIpv4, oldServer: JSON.parse(PROVISION).dns.serverIpv4,
    state: join(target, "state"), keys: join(target, "keys"), setup: join(target, "setup"), migrationPlan: join(folder, "plan.json"),
  }, { addresses: async () => assert.fail("no lookup before refusal") });
  const { tlsCertSha256, allowedSpkiSha256 } = entrance;
  const names = await copiedNames(opened);
  assert.deepEqual(names.hns, { name, folder: page, primary: { tlsCertSha256, allowedSpkiSha256 } });
  assert.deepEqual(await place(), { primary: { name, tlsCertSha256, allowedSpkiSha256, records: [
    name + ". A " + serverIpv4, ...allowedSpkiSha256.map(pin => "_443._tcp." + name + ". TLSA 3 1 1 " + pin),
  ] } });
  assert.throws(() => requireCanonicalTrust(policy.ingress), /hns_primary_trust_unavailable/);
  await assert.rejects(returnedRedirect(join(target, "keys"), names.hns!, serverIpv4), /hns_primary_not_redirect/);
  await assert.rejects(place(HOSTNAME), /community_return_other_hostname/);
  await assert.rejects(place(name, name), /hns_primary_not_redirect/);
  await assert.rejects(place(name, "other.hns-test"), /hns_primary_not_redirect/);
  for (const change of [{ origin: "https://" + HOSTNAME }, { ingress: { ...policy.ingress, hnsRedirect: unused } }]) {
    const conflicting = { ...policy, ...change };
    await put(opened, { [backend]: sign(conflicting) });
    await assert.rejects(place(), /hns_primary_selection_invalid/);
    assert.throws(() => policyFiles(conflicting), /hns_primary_selection_invalid/);
  }
  await put(opened, { [backend]: sign(policy) });
  const pair = join(opened, "keys", page);
  await writeFile(join(pair, "leaf.key"), await readFile(unused.tlsKeyFile));
  await assert.rejects(place(), /hns_primary_identity_unavailable/);
  await writeFile(join(pair, "leaf.pem"), await readFile(unused.tlsCertFile));
  await assert.rejects(place(), /hns_primary_identity_unavailable/);
  await rm(join(pair, "leaf.key"));
  await assert.rejects(place(), /hns_primary_identity_unavailable/);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(join(pair, "leaf.key")), false);
});

// A checked identity could be saved as placement, dropped on a repeat or
// silently replaced by an ordinary site when the chosen mode no longer fits.
test("primary Handshake preparation keeps the opened copy and distinguishes a checked pair from placement", async t => {
  const { copy, folder, name, entrance, backend, sign, page, policy } = await primarySite(t);
  const { opened } = await copy();
  const copySha256 = "a".repeat(64), serverIpv4 = "203.0.113.10", oldServer = JSON.parse(PROVISION).dns.serverIpv4;
  // What the lost site signed names its machine.
  const hostFingerprint = "9".repeat(64), placement = { ipv4: oldServer, ipv6: null, hostFingerprint };
  await put(opened, { "copy-sha256": copySha256,
    [backend]: sign({ ...policy, hostFingerprint, ingress: { ...policy.ingress, tls: { ...policy.ingress.tls, placement } } }) });
  const target = join(folder, "new"), request = { opened, copySha256, hostname: name, hostnameMode: "hns-primary" as const,
    serverIpv4, oldServer, state: join(target, "state"), keys: join(target, "keys"), setup: join(target, "setup"),
    migrationPlan: join(folder, "plan.json"), machine: { daemonId: "ENGINE", installationId: SITE } };
  const check = (change = {}) => placeHostReturn({ ...request, ...change }, { addresses: async () => assert.fail("no DNS fallback") });
  await assert.rejects(check({ oldServer: serverIpv4 }), /community_return_old_server_not_confirmed/);
  await assert.rejects(check({ copySha256: "b".repeat(64) }), /community_return_other_copy/);
  // This release has the registrar pin, so the return goes on to the chain, which does not answer here.
  await assert.rejects(check(), /community_return_chain_unreadable/);
  assert.equal(existsSync(target), false);
  // A release without the pin only reports the identity that it checked.
  const reply = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
import { registerHooks } from "node:module";
registerHooks({ load: (url, context, next) => url.endsWith("/primary-registrar.ts") ? { shortCircuit: true, format: "module",
  source: "export const primaryRegistrarKeys = []" } : next(url, context) });
const { placeHostReturn } = await import(${JSON.stringify(new URL("../deploy/linux/web2-host-return.ts", import.meta.url).href)});
console.log(JSON.stringify(await placeHostReturn(${JSON.stringify(request)}, { addresses: async () => { throw Error("no DNS fallback"); } })));`],
    { encoding: "utf8" })) as Extract<Awaited<ReturnType<typeof check>>, { primary: unknown }>;
  assert("primary" in reply && !("placed" in reply));
  const { tlsCertSha256, allowedSpkiSha256 } = entrance;
  const identity = { name, tlsCertSha256, allowedSpkiSha256, origin: "https://" + name };
  const setup = (answer: object, resume = false) => JSON.parse(execFileSync("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, io, json, sys
from contextlib import redirect_stdout
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
r, answer, resume = json.loads(sys.argv[2])
class Machine(m.Host):
    setup = library = Path(r["setup"])
    keys = setup.parent / "k"  # Leave room for the agent socket under a long temporary path.
    def interactive(self): return True
    def ask(self, prompt): return r["oldServer"]
    def own(self, path): pass
    def account(self, *args): pass
class Setup(m.Setup):
    def together(self, *args): pass
    def place(self, *args): pass
    def directory(self, *args): pass
    def request(self, action, value): self.sent = value; return "request"
    def node(self, *args, **kwargs): return answer
    def issuer(self): raise m.Stop("issuer_reached")
    def save(self, name, value): self.done[name] = value
    def timing(self, *args): pass
s = Setup(Machine(), {"hostname": r["hostname"], "hostnameMode": r["hostnameMode"], "serverIpv4": r["serverIpv4"],
    "features": [], "serviceUser": "u", "returning": {"directory": r["opened"], "copySha256": r["copySha256"]}})
s.state, s.fixed, s.sent = Path(r["state"]), {}, {}
sys.modules["web2_host_setup_record"].settle = lambda path: None  # This machine makes no folder to sync.
s.done = {"verify": {}, "clear": True, "tools": str(Path(r["migrationPlan"]).parent), "engine": {"daemonId": "ENGINE"}}
if resume: s.done["returned"] = answer
try:
    with redirect_stdout(io.StringIO()): s.steps()
except m.Stop as stop:
    print(json.dumps([stop.report, s.sent.get("hostnameMode"), "returned" in s.done]))
`, join(root, "deploy/linux/web2-host-setup-cli.py"), JSON.stringify([request, answer, resume])], { encoding: "utf8" }));
  const [stop, mode, saved] = setup(reply);
  assert.equal(stop.error, "hns_primary_trust_unavailable");
  assert.deepEqual([stop.checkedPrimary, stop.placed, mode, saved], [identity, false, "hns-primary", false]);
  for (const bad of [{}, { placed: 1 }, { ...reply, placed: 1 }, { primary: null },
    { primary: { ...reply.primary, name: "other.hns-test" } },
    { primary: { ...reply.primary, tlsCertSha256: "short" } },
    { primary: { ...reply.primary, allowedSpkiSha256: allowedSpkiSha256.slice(1) } }]) {
    const [failure, , recorded] = setup(bad);
    assert(!failure.checkedPrimary && !recorded && failure.error !== "issuer_reached");
  }
  assert.equal(setup(reply, true)[0].error, "return_placement_unconfirmed");
  assert.equal(existsSync(target), false);
  assert((await readFile(join(opened, "keys", page, "leaf.key"))).equals(await readFile(entrance.tlsKeyFile)));
  await assert.rejects(check({ hostnameMode: "ordinary" }), /hns_primary_selection_invalid/);
  await put(opened, { [backend]: sign({ installationId: SITE, origin: identity.origin, graph: {}, ingress: {} }) });
  await assert.rejects(check(), /hns_primary_selection_invalid/);
  assert.equal(existsSync(target), false);
});

test("primary Handshake controls keep plain and recoverable redirect copies distinct", async t => {
  const { folder, backend, sign, entrance, name, page } = await primarySite(t);
  const read = async (ingress: object) => {
    const body = { installationId: SITE, origin: "https://" + HOSTNAME, graph: {}, ingress };
    await put(folder, { [backend]: sign(body) });
    const policy = policyFiles(body as Web2RuntimeBindingPolicy);
    const { opened, done } = await copyAndOpen(folder, roomy, policy, await mkdtemp(join(folder, "try-")));
    return { hns: (await copiedNames(opened)).hns, missing: done.notComplete };
  };
  assert.deepEqual(await read({}), { hns: null, missing: [] });
  const redirect = { hnsRedirect: { ...entrance, allowedSpkiSha256: entrance.allowedSpkiSha256.slice(1) } };
  assert.deepEqual(await read(redirect), { hns: { name, folder: page }, missing: [] });
  await rm(entrance.tlsKeyFile);
  const { hns, missing } = await read(redirect);
  assert.deepEqual(hns, { name, folder: null });
  assert.equal(missing[0]?.object, "keys/" + page + "/leaf.key");
  const recovered = await returnedRedirect(join(folder, "keys"), hns!, "203.0.113.10");
  assert.equal(recovered.newKey, true);
  assert.notDeepEqual(recovered.redirect.tls.allowedSpkiSha256, redirect.hnsRedirect.allowedSpkiSha256);
});

/** One row is missing from its index. Only the full check of SQLite sees that. */
async function damagedDatabase(file: string) {
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE jobs(n INTEGER); CREATE INDEX jobs_n ON jobs(n) WHERE n<200");
  db.exec("WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<300) INSERT INTO jobs SELECT n FROM c");
  db.close();
  const bytes = await readFile(file);
  bytes.write("n<999", bytes.indexOf("n<200"));
  await writeFile(file, bytes);
  const found = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(found.prepare("PRAGMA quick_check(1)").get()!.quick_check, "ok"); } finally { found.close(); }
}

test("a damaged database is named, on the server and when a copy is opened, and opening keeps the rest", async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const name = "state/data/jobs/queue.sqlite", file = join(folder, name);
  await put(folder, KEPT);
  await damagedDatabase(file);
  await assert.rejects(copyAndOpen(folder, roomy), (error: Error & { detail?: unknown }) => {
    assert.equal(error.message, "copy_database_damaged");
    assert.deepEqual(error.detail, { path: name });
    return true;
  });
  assert.deepEqual((await readdir(join(folder, "state"))).filter(entry => entry.startsWith("copy-work")), []);

  const { privateKey, publicKey } = await createKey(join(folder, "key")), copy = join(folder, "b.copy"), opened = join(folder, "kept");
  const writer = copyWriter(createWriteStream(copy), SITE, readPublicKey(await readFile(publicKey))), bytes = await readFile(file);
  await writer.file(name, bytes.length, [bytes]);
  await writer.file("keys/after", 3, [Buffer.from("key")]);
  await writer.finish({});
  await assert.rejects(openCopy({ copy, privateKeyFile: privateKey, folder: opened }), (error: Error & { detail?: { damaged?: string[]; folder?: string } }) => {
    assert.equal(error.message, "copy_database_damaged");
    assert.deepEqual([error.detail?.damaged, error.detail?.folder], [[name], opened]);
    return true;
  });
  assert(bytes.equals(await readFile(join(opened, name))));
  assert.equal(await readFile(join(opened, "keys/after"), "utf8"), "key");
});

test("an object whose file is missing, too short or changed on the server is named, and the rest is copied", { timeout: 120_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  const media = async (state: string) => (await readdir(join(state, "data/objects"), { recursive: true })).filter(path => /\/blobs\/[0-9a-f]+$/.test(path));
  const state = join(folder, "state"), live = site(state);
  t.after(() => live.dispose());
  await call(live, "/begin?empty");
  await call(live, "/media?n=1");
  const [gone, ...others] = await media(state);
  assert(gone && !others.length);
  await call(live, "/media?n=2");
  await rm(join(state, "data/objects", gone));
  const cut = (await media(state)).at(-1)!;
  await call(live, "/media?n=3");
  await call(live, "/media?n=4");
  const before = await media(state);
  await call(live, "/media?n=5");
  const [changed] = (await media(state)).filter(path => !before.includes(path)), bent = await readFile(join(state, "data/objects", changed!));
  bent[9000]! ^= 1;
  await writeFile(join(state, "data/objects", changed!), bent);
  const empty = before.filter(path => path !== cut);
  await truncate(join(state, "data/objects", cut), 100);
  await truncate(join(state, "data/objects", empty[0]!), 0);
  const { opened, done } = await copyAndOpen(folder, roomy);
  const reasons = new Map(done.notComplete.map(row => [row.object, row.reason]));
  assert.equal(reasons.get("song-1"), "its file is missing on the server");
  assert.equal(reasons.get("song-2"), "its file has another length than the index says");
  assert.equal(reasons.get("song-5"), "its file has other content than the index says");
  // One of these two is empty and the other is whole.
  assert.equal(["song-3", "song-4"].filter(name => reasons.get(name) === "its file has another length than the index says").length, 1);
  assert.equal(reasons.size, 4);
  assert.equal(done.objects, 4);
  const kept = (await media(state)).sort();
  assert.equal(kept.length, 4);
  assert.deepEqual((await media(join(opened, "state"))).sort(), kept);

  // The commands themselves, as a daily timer runs them: the alarm goes off, and the copy is there.
  const server = async (from: string) => {
    const file = join(from, "ssh");
    await writeFile(file, `#!/bin/bash
cat >/dev/null
set -- \${@: -1}
exec "${process.execPath}" "${root}/test/fixtures/community-copy-server.ts" "${from}" "$6" "$7"
`, { mode: 0o700 });
    return file;
  };
  const output = { log: [] as string[], error: [] as string[] };
  const told = async (from: string) => {
    const program = await server(from);
    output.log = []; output.error = [];
    const { log, error } = console;
    console.log = (text: string) => { output.log.push(text); };
    console.error = (text: string) => { output.error.push(text); };
    try { return await runCopyCommand(["pull", "--server", "admin@server.example", "--site", SITE,
      "--public-key", join(folder, "copy-key.pub"), "--to", join(from, "copies")], program); } finally { console.log = log; console.error = error; }
  };
  assert.equal(await told(folder), 3, output.error.join());
  const pulled = JSON.parse(output.log[0]!), names = (rows: { object: string }[]) => rows.map(row => row.object).sort();
  assert.deepEqual(names(pulled.notComplete), [...reasons.keys()].sort());
  const alarm = JSON.parse(output.error[0]!);
  assert.deepEqual([alarm.error, names(alarm.notComplete)], ["copy_not_complete", names(pulled.notComplete)]);
  assert.deepEqual(await readdir(join(folder, "copies")), [basename(pulled.copy)]);
  const command = (copy: string, to: string) => spawnSync(process.execPath, [...process.execArgv, join(root, "harness/community-copy.ts"), "open",
    "--copy", copy, "--private-key", join(folder, "copy-key"), "--to", join(folder, to)], { cwd: root, encoding: "utf8" });
  const shown = command(pulled.copy, "shown");
  assert.equal(shown.status, 3, shown.stderr);
  assert.equal(JSON.parse(shown.stderr.trim().split("\n").at(-1)!).error, "copy_not_complete");
  assert.deepEqual(names(JSON.parse(shown.stdout).notComplete), names(pulled.notComplete));
  assert.deepEqual((await media(join(folder, "shown/state"))).sort(), kept);

  // A site that lacks nothing gives 0, and no copy at all gives 1.
  const healthy = join(folder, "healthy");
  await put(healthy, KEPT);
  const whole = site(join(healthy, "state"));
  t.after(() => whole.dispose());
  await call(whole, "/begin?empty");
  await call(whole, "/media?n=1");
  assert.equal(await told(healthy), 0, output.error.join());
  assert.deepEqual([output.error, JSON.parse(output.log[0]!).notComplete], [[], []]);
  assert.equal(command(JSON.parse(output.log[0]!).copy, "whole").status, 0);
  await rm(join(healthy, "keys/custom"), { recursive: true });
  assert.equal(await told(healthy), 1);
  assert.deepEqual(output.log, []);
});

// Round 2 asks for the free room between its look at the folders and the moment that it holds.
for (const upload of [0, 1, 2]) test(`a community without media can be copied${["", ", also when its first upload comes meanwhile", ", also when its first upload comes just before the site is held"][upload]}`, { timeout: 120_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  const live = site(join(folder, "state"));
  t.after(() => live.dispose());
  await call(live, "/begin?empty");
  // The free room is asked for after the first look at the folders.
  let asked = 0;
  const { opened, done } = await copyAndOpen(folder, async () => {
    if (++asked === upload) await call(live, "/media?n=1");
    return { device: 1, free: 2 ** 50 };
  });
  const returned = site(join(opened, "state"));
  t.after(() => returned.dispose());
  const found = JSON.parse(await call(returned, "/check")) as { objects: { key: string; right: boolean }[]; credits: number };
  assert.equal(found.credits, 8000);
  assert.deepEqual(done.notComplete, []);
  assert.deepEqual(found.objects.map(row => [row.key, row.right]), upload ? [["song-1", true]] : []);
});

// Ways to fail: a lost key is not told, also when it goes while the copy runs; it
// refuses the whole copy; a site that has everything, or no such name, is accused;
// a damaged key, or the key of another certificate, passes because it is there.
test("a copy without the key or certificate of a Handshake name says so and keeps the rest", { timeout: 120_000 }, async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  const live = site(join(folder, "state"));
  t.after(() => live.dispose());
  await call(live, "/begin?empty");
  const redirect = join(folder, "keys/redirects/example");
  const policy = (hnsRedirect?: object) => policyFiles({ graph: {}, ingress: { hnsRedirect } } as unknown as Web2RuntimeBindingPolicy);
  const named = policy({ hnsHostname: "example", tlsKeyFile: join(redirect, "leaf.key"), tlsCertFile: join(redirect, "leaf.pem") });
  const missing = async (chosen: ReturnType<typeof policy>, readSpace = roomy) => {
    await rm(join(folder, "a"), { recursive: true, force: true });
    await mkdir(join(folder, "a"));
    const { done } = await copyAndOpen(folder, readSpace, chosen, join(folder, "a"));
    return done.notComplete;
  };
  const gone = (what: string, file: string) => ({ object: `keys/redirects/example/${file}`, reason: `the ${what} of the Handshake name example is missing on the server` });
  for (const place of [redirect, join(folder, "other")]) {
    await mkdir(place, { recursive: true, mode: 0o700 });
    await createRedirectLeaf(place, "club.77c");
  }
  assert.deepEqual(await missing(named), []);
  const key = await readFile(join(redirect, "leaf.key"));
  for (const wrong of [await readFile(join(folder, "other/leaf.key")), key.subarray(0, 90), ""]) {
    await writeFile(join(redirect, "leaf.key"), wrong);
    assert.deepEqual(await missing(named),
      [{ object: "keys/redirects/example/leaf.key", reason: "the key of the Handshake name example does not fit its certificate" }]);
  }
  await writeFile(join(redirect, "leaf.key"), key);
  // The room is asked for again after the last look at the folders, so this one was seen there.
  let looks = 0;
  assert.deepEqual(await missing(named, async () => { if (++looks === 2) await rm(join(redirect, "leaf.key")); return roomy(); }), [gone("key", "leaf.key")]);
  assert.equal(looks, 2);
  await rm(redirect, { recursive: true });
  assert.deepEqual(await missing(named), [gone("key", "leaf.key"), gone("certificate", "leaf.pem")]);
  assert.deepEqual(await missing(policy()), []);
});

// Ways to fail: the copy looks whole and cannot bring the community back, or a
// store that only happens to lie beside the database is counted as one.
test("no copy without the community's own database, a key that setup made or a record that a return reads", async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  let tries = 0;
  const attempt = async () => {
    const place = join(folder, `try-${tries++}`);
    await mkdir(place);
    const { publicKey } = await createKey(join(place, "key"));
    return writeCommunityCopy({ site: SITE, publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(join(place, "a.copy")),
      state: join(folder, "state"), keys: join(folder, "keys"), setup: join(folder, "setup"), steps: Buffer.from("{}"),
      ...copyRelease, policy: { keys: [], tokens: [] }, readSpace: roomy });
  };
  const refused = (code: string, detail: unknown) => assert.rejects(attempt(), (error: Error & { detail?: unknown }) => {
    assert.deepEqual([error.message, error.detail], [code, detail]);
    return true;
  });
  const database = async (name: string, sql: string) => {
    await mkdir(join(folder, name, ".."), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(folder, name));
    db.exec(sql);
    db.close();
  };
  await database("state/data/db/main/metadata.sqlite", "CREATE TABLE alarms(n INTEGER)");
  await refused("copy_community_database_not_one", { found: [] });
  const own = INSTALLATION.sql.join(";\n");
  await database("state/data/db/main/one.sqlite", own);
  assert.equal((await attempt()).databases, 2);
  await database("state/data/db/other/two.sqlite", own);
  await assert.rejects(attempt(), (error: Error & { detail?: { found?: string[] } }) => {
    assert.equal(error.message, "copy_community_database_not_one");
    assert.deepEqual(error.detail?.found?.sort(), ["state/data/db/main/one.sqlite", "state/data/db/other/two.sqlite"]);
    return true;
  });
  await rm(join(folder, "state/data/db/other"), { recursive: true });
  for (const path of ["keys/roles/channel.bin", "keys/roles/media.bin", "keys/roles/speech.bin", "keys/roles/publisher.bin",
    "keys/issuer/issuer-ed25519.pkcs8.der", "state/inputs/operator.hex", "state/inputs/live-feed.hex"]) {
    await rm(join(folder, path));
    await refused("copy_key_missing", { path });
    await put(folder, { [path]: KEPT[path]! });
  }
  for (const [path, named] of [["setup/public/identities.json"], ["state/wizard/web2-wizard-original.json"],
    ["keys/issuer/issuer-public.json"], ["state/inputs/upstream-ca.crt"],
    ["setup/public/host-0123456789abcdef/provision.json", "setup/public/host-*/provision.json"]] as [string, string?][]) {
    await rm(join(folder, path));
    await refused("copy_record_missing", { path: named ?? path });
    await put(folder, { [path]: KEPT[path]! });
  }
  // Ways to fail: media is gone and the copy says nothing, also when the site has made and
  // filled a new index; a healthy site whose old media was removed is called not complete;
  // a Live of thousands of files fills the answer.
  assert.deepEqual((await attempt()).notComplete, []);
  const noIndex = { object: "state/data/objects", reason: "the index of all media is missing on the server" };
  const main = "state/data/db/main/one.sqlite", old = Date.now() - 400 * 86_400_000, later = Date.now() + 86_400_000;
  const song = "song", etag = createHash("md5").update(song).digest("hex");
  await database(main, `CREATE TABLE media_submissions(object_key TEXT,upload_state TEXT,audio_bytes INTEGER,object_etag TEXT,audio_sha256 TEXT);
    CREATE TABLE media_stems(object_key TEXT,state TEXT,byte_length INTEGER,object_etag TEXT,sha256 TEXT,duration_ms INTEGER);
    CREATE TABLE community_media(state TEXT,purpose TEXT,expires_at INTEGER,ready_at INTEGER,body TEXT);
    ${await readFile(join(root, "apps/community-wizard/infra/migrations/0029_live.sql"), "utf8")} ${recordSchema}`);
  const video = (state: string, ready: number, body: object, purpose = "public-feed", expires = 9e15) =>
    `INSERT INTO community_media VALUES('${state}','${purpose}',${expires},${ready},'${JSON.stringify({ ...body,
      sourceBytes: song.length, recordingSha256: hashText(song).slice(2), rendition: { bytes: song.length, sha256: hashText(song).slice(2) } })}');`;
  const parts = await replayParts(folder);
  const live = (id: string, state: string, body: object, community = "c") => `
    INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
    VALUES('${community}','${id}','${id}','a','${id}','${id}','${state}','${JSON.stringify(body)}',1,1);
    ${replayJournal(id, parts, state === "ended", community).sql}`;
  // Nothing of these has to be there.
  await database(main, `INSERT INTO media_submissions VALUES('staging/open','uploading',4,NULL,'${hashText(song)}'); INSERT INTO media_stems(object_key,state) VALUES(NULL,'reserved');
    ${video("expired", old, {}, "public-feed", old)} ${video("ready", old, { renditionKey: "video/old", renditionTrimmed: true })}
    ${video("ready", Date.now(), { renditionKey: "video/review-over" }, "private-review", old)}
    ${live("over", "ended", { replayUntilMs: old })} ${live("lost", "ended", { replayUntilMs: later, replayLostAtMs: 1 })}
    ${live("unseen", "preparing", { replayUntilMs: later }, "other")}`);
  assert.deepEqual((await attempt()).notComplete, [], "no index, and nothing that needs one");
  await put(folder, { "state/data/objects/media/blobs/0a": "song" });
  assert.deepEqual((await attempt()).notComplete, [noIndex], "files that nothing names");
  await rm(join(folder, "state/data/objects"), { recursive: true });

  await database(main, `INSERT INTO media_submissions VALUES('song/a','sealed',4,'${etag}','${hashText(song)}'),('song/b','sealed',4,'${etag}','${hashText(song)}'); INSERT INTO media_stems VALUES('stem/a','sealed',4,'${etag}','${hashText(song)}',1000);
    ${video("queued", 0, { sourceKey: "video/queued" })} ${video("publishing", 0, { sourceKey: "video/source", renditionKey: "video/publishing" })}
    ${video("ready", Date.now(), { renditionKey: "video/new" })} ${video("ready", old, { renditionKey: "video/dance", danceIntent: "new_choreography" })}
    ${video("ready", old, { renditionKey: "video/review" }, "private-review")} ${video("ready", old, { renditionKey: "video/unconfirmed" })}
    ${live("replay", "ended", { replayUntilMs: later })} ${live("now", "live", { replayUntilMs: later })}`);
  const keys = ["song/a", "song/b", "stem/a", "video/queued", "video/publishing", "video/new", "video/dance", "video/review", "video/unconfirmed"];
  const lives = ["live/c/broadcast/replay", "live/c/broadcast/now"], all = [...keys, ...lives].sort();
  const missing = async () => {
    const { notComplete } = await attempt();
    assert(notComplete.every(row => row.object === noIndex.object || row.reason === "the site's index of media does not name it"));
    return notComplete.map(row => row.object).sort();
  };
  assert.deepEqual(await missing(), [...all, noIndex.object].sort(), "no index");
  // What the site writes into a new index by itself, soon after a start.
  const index = "state/data/objects/miniflare-R2BucketObject/index.sqlite";
  const ids = new Map(keys.map((key, i) => [key, i.toString(16).padStart(2, "0")]));
  await put(folder, Object.fromEntries([...ids.values()].map(id => ["state/data/objects/media/blobs/" + id, song])));
  const store = (key: string) => ids.has(key)
    ? `INSERT INTO _mf_objects VALUES('${ids.get(key)}','${key}',4,'${etag}','{"sha256":"${hashText(song)}"}');`
    : `INSERT INTO _mf_objects(blob_id,key,size) VALUES(NULL,'${key}',0);`;
  await database(index, `CREATE TABLE _mf_objects(blob_id TEXT,key TEXT,size INTEGER,etag TEXT,custom_metadata TEXT); ${store("public-checked-state/v1/c.json")} ${store("public-ipfs/one")}`);
  assert.deepEqual(await missing(), all, "a new index that the site has filled");
  await database(index, store("song/b"));
  assert.deepEqual(await missing(), all.filter(key => key !== "song/b"), "a song that was uploaded since");
  const versions = lives.flatMap(prefix => parts.map(p => ({ ...p, key: prefix + p.suffix })));
  const versionRows = await Promise.all(versions.map(async ({ key, bytes, digest, sequence }, i) => {
    const id = (keys.length + i).toString(16).padStart(2, "0");
    await put(folder, { ["state/data/objects/media/blobs/" + id]: bytes });
    const tag = createHash("md5").update(bytes).digest("hex");
    return { sequence, sql: `INSERT INTO _mf_objects VALUES('${id}','${key}',${bytes.length},'${tag}','{"ingestsha256":"${digest}"}');` };
  }));
  await database(index, keys.filter(key => key !== "song/b").map(store).join("") +
    versionRows.filter(row => row.sequence === 1).map(row => row.sql).join(""));
  assert.deepEqual(await missing(), [...lives].sort(), "a Live without all its files");
  await database(index, versionRows.filter(row => row.sequence > 1).map(row => row.sql).join(""));
  assert.deepEqual(await missing(), [], "all of it is there");
  await database(index, "UPDATE _mf_objects SET blob_id=NULL,size=0 WHERE key='stem/a' OR key LIKE 'live/%'");
  assert.deepEqual((await attempt()).notComplete.map(row => row.object).sort(), [...lives, "stem/a"].sort());
  assert.deepEqual((await readdir(join(folder, "state"))).filter(name => name.startsWith("copy-work")), []);
});

/** A small site and its copies, made without the runtime. */
async function smallSite(t: TestContext, installation = INSTALLATION) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, KEPT);
  const database = async (name: string, sql: string) => {
    await mkdir(join(folder, name, ".."), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(folder, name));
    db.exec(sql);
    db.close();
  };
  await database("state/data/db/one.sqlite", installation.sql.join(";\n"));
  return { folder, database, notComplete: async (about?: CopiedSite) =>
    (await copyAndOpen(folder, roomy, { keys: [], tokens: [] }, await mkdtemp(join(folder, "a-")), about)).done.notComplete };
}

// Exercise both trips through the pulling tool. The transport can lose a reply,
// alter the receipt or fail the local save after the last byte arrived.
async function receiptPull(folder: string, publicKeyFile: string, transfer = "copy", receipt = "copy") {
  const place = await mkdtemp(join(folder, "pull-")), ssh = join(place, "ssh");
  await writeFile(ssh, `#!/bin/bash
cat >/dev/null
set -- \${@: -1}
site=$6 key=$7
copy() { "${process.execPath}" "${root}/test/fixtures/community-copy-server.ts" "${folder}" "$site" "$key"; }
place="${place}"
if [[ $key = saved-* ]]; then
  test -f "$place"/*.copy || exit 1
  ${receipt}
else
  ${transfer}
fi
`, { mode: 0o700 });
  return { place, run: () => pull({ server: "fixture", site: SITE, publicKeyFile, folder: place, ssh }) };
}

test("a finished stream alone leaves the older backup and reminder in Settings", async t => {
  const { folder, notComplete } = await smallSite(t), state = join(folder, "state");
  const at = Date.now() - 3 * 86_400_000;
  await recordCompleteCopy(state, new Date(at).toISOString());
  assert.deepEqual(await notComplete(), []);
  assert.deepEqual(await readBackupCopy(state), { at, overdue: true });
});

test("a failed verification or local save leaves the previous backup time intact", async t => {
  const { folder } = await smallSite(t), state = join(folder, "state");
  const { publicKey } = await createKey(join(folder, "recipient"));
  const at = Date.now() - 3 * 86_400_000;
  await recordCompleteCopy(state, new Date(at).toISOString());
  for (const [transfer, failure] of [
    [`copy 2> >(sed 's/"bytes":/"bytes":1/' >&2)`, /copy_not_what_the_server_sent/],
    ['copy && unlink "$place"/.*.partial', /ENOENT/],
  ] as const) {
    const { run, place } = await receiptPull(folder, publicKey, transfer);
    await assert.rejects(run(), failure);
    assert.deepEqual(await readdir(place), ["ssh"]);
    assert.deepEqual(await readBackupCopy(state), { at, overdue: true });
  }
});

test("only the receipt for the verified saved file advances the backup time", { timeout: 120_000 }, async t => {
  const { folder } = await smallSite(t), state = join(folder, "state"), marker = join(state, LAST_COMPLETE_COPY);
  const { privateKey, publicKey } = await createKey(join(folder, "recipient"));
  const at = Date.now() - 3 * 86_400_000;
  await recordCompleteCopy(state, new Date(at).toISOString());
  const prior = await readFile(marker);
  for (const [label, receipt] of [["lost", "exit 255"], ["different", `key=saved-${"0".repeat(64)}; copy`]] as const) {
    const { place, run } = await receiptPull(folder, publicKey, "copy", receipt);
    await assert.rejects(run(), /copy_receipt_unconfirmed/, label);
    assert.deepEqual(await readFile(marker), prior, label);
    assert.deepEqual(await readBackupCopy(state), { at, overdue: true });
    const names = await readdir(place);
    const copies = names.filter(name => name.endsWith(".copy"));
    assert.equal(copies.length, 1);
    const opened = await openCopy({ copy: join(place, copies[0]!), privateKeyFile: privateKey, folder: join(place, "opened") });
    assert.deepEqual(opened.notComplete, []);
  }
  const { run } = await receiptPull(folder, publicKey);
  const saved = await run();
  assert.deepEqual(saved.notComplete, []);
  assert.deepEqual(await readBackupCopy(state), { at: Date.parse(String(saved.createdAt)), overdue: false });
});

test("a pull from an older site needs no second command", async t => {
  const { folder } = await smallSite(t);
  const { privateKey, publicKey } = await createKey(join(folder, "recipient"));
  const { run, place } = await receiptPull(folder, publicKey, `copy 2> >(sed 's/,"receipt":"sha256"//g' >&2)`, "exit 1");
  const saved = await run();
  const opened = await openCopy({ copy: String(saved.copy), privateKeyFile: privateKey, folder: join(place, "opened") });
  assert.deepEqual(opened.notComplete, []);
});

// A posted video needs both of its own purchases. Another post can own the same
// bytes. The publication intent alone predates even the first storage request.
const videoJournal = "state/wizard/community-pin-journal/pin-journal.sqlite";
const published = {
  postId: h("6"), transactionHash: h("7"), operation: { retryAt: 1 },
  video: await preparePin(Buffer.from("fixture video"), "video/mp4"),
  manifest: await preparePin(Buffer.from("fixture page"), "application/json"),
};
const videoId = (role: "video" | "manifest", postId = published.postId) =>
  hashJson(videoPinScope(INSTALLATION.config, postId, role));

// A direct archive write does not tell the site that a recipient saved it.
async function savedStorageCopy(folder: string) {
  const place = await mkdtemp(join(folder, "copy-")), copy = join(place, "a.copy"), opened = join(place, "opened");
  const { privateKey, publicKey } = await createKey(join(place, "copy-key"));
  const out = createWriteStream(copy);
  try {
    const input = { site: SITE, state: join(folder, "state"), out, keys: join(folder, "keys"),
      setup: join(folder, "setup"), steps: Buffer.from("{}"), ...copyRelease, policy: { keys: [], tokens: [] }, readSpace: roomy };
    const done = await serveCommunityCopy(publicKeyArgument(readPublicKey(await readFile(publicKey))), input);
    assert("notComplete" in done);
    const report = await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
    assert.deepEqual(report.notComplete, done.notComplete);
    assert.deepEqual(report.leftOut, done.leftOut);
    if (done.notComplete.length) assert(!("receipt" in done));
    else {
      assert("receipt" in done && done.receipt === "sha256");
      const sha256 = (await readFile(copy)).subarray(-32).toString("hex");
      assert.equal(sha256, done.sha256);
      assert.deepEqual(await serveCommunityCopy("saved-" + sha256, input), { status: "confirmed", sha256 });
    }
    return { opened, done };
  } finally { out.destroy(); }
}

// Keep the actual rendered bytes in the site store when only the purchase journal is in doubt.
async function publishingRendition(folder: string, bytes: Uint8Array, video: { sha256: string }, renditionKey = "video/rendered") {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal("0x" + sha256, video.sha256);
  await withStore(folder, media => media.put(renditionKey, Uint8Array.from(bytes)));
  return { renditionKey, rendition: { bytes: bytes.byteLength, sha256 } };
}

function videoRows(db: DatabaseSync, state: string, videoPost: object, local?: Awaited<ReturnType<typeof publishingRendition>>) {
  db.exec(`CREATE TABLE community_media(state TEXT,purpose TEXT,expires_at INTEGER,ready_at INTEGER,body TEXT); ${recordSchema}`);
  db.prepare("INSERT INTO community_media VALUES(?,'public-feed',9000000000000,1,?)")
    .run(state, JSON.stringify({ publicationConsent: "pirate.public-video/1", videoPost, ...(local ?? { renditionTrimmed: true }) }));
}

async function storedVideo(folder: string, fault: string, role: "video" | "manifest" = "video") {
  if (fault === "no journal") return;
  await mkdir(join(folder, videoJournal, ".."), { recursive: true, mode: 0o700 });
  const pins = new DatabaseSync(join(folder, videoJournal));
  try {
    pins.exec(`CREATE TABLE pin_installation(id INTEGER PRIMARY KEY,installation_id TEXT);
      CREATE TABLE funded_pins(operation_id TEXT PRIMARY KEY,request_hash TEXT,grant_hash TEXT,intent_json TEXT,
        state TEXT,provider_receipt_json TEXT,result_json TEXT,created_at INTEGER);
      CREATE TABLE pin_credentials(operation_id TEXT PRIMARY KEY,generation INTEGER);
      CREATE TABLE video_pin_removals(operation_id TEXT PRIMARY KEY,completed INTEGER NOT NULL DEFAULT 0)`);
    pins.prepare("INSERT INTO pin_installation VALUES(1,?)").run(fault === "other installation" ? "other" : SITE);
    if (fault === "empty replacement") return;
    for (const postId of [published.postId, h("8")]) for (const role of ["video", "manifest"] as const) {
      const id = videoId(role, postId);
      const intent = published[role], sha256 = hashJson({ ...videoPinScope(INSTALLATION.config, postId, role), role: "video-post" });
      const request = hashJson({ grant: { sha256, period: "1-2", maximumAdds: 3 }, intent });
      const result = canonical({ ...intent, retained: true, verifiedAt: 1, gateway: publicGateways[0] });
      pins.prepare("INSERT INTO funded_pins VALUES(?,?,?,?,'confirmed',NULL,?,1)").run(id, request, sha256, canonical(intent), result);
      pins.prepare("INSERT INTO pin_credentials VALUES(?,1)").run(id);
    }
    const id = videoId(role);
    if (fault === "prepared" || fault === "refused") {
      const refused = fault === "refused";
      pins.prepare("UPDATE funded_pins SET state=?,provider_receipt_json=?,result_json=NULL WHERE operation_id=?")
        .run(refused ? "uncertain" : "prepared", refused ? canonical({ status: 400, bodySha256: hashText("refused") }) : null, id);
      if (!refused) pins.prepare("DELETE FROM pin_credentials WHERE operation_id=?").run(id);
    }
    if (fault === "old completion") {
      pins.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(id);
      pins.prepare("INSERT INTO video_pin_removals VALUES(?,1)").run(id);
    }
    if (fault === "wrong grant") pins.prepare("UPDATE funded_pins SET grant_hash=? WHERE operation_id=?").run(h("4"), id);
    if (fault === "wrong result") pins.prepare("UPDATE funded_pins SET result_json='{}' WHERE operation_id=?").run(id);
    if (fault === "missing video" || fault === "missing manifest")
      pins.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(videoId(fault === "missing video" ? "video" : "manifest"));
    if (fault === "other intent")
      pins.prepare("UPDATE funded_pins SET intent_json=? WHERE operation_id=?").run(canonical(published.manifest), videoId("video"));
    if (fault === "missing generation")
      pins.prepare("DELETE FROM pin_credentials WHERE operation_id=?").run(videoId("video"));
  } finally { pins.close(); }
}

for (const fault of ["no journal", "empty replacement", "missing video", "missing manifest", "other intent", "other installation", "missing generation"])
  test(`published video copy keeps the last complete time with ${fault}`, async t => {
    await checkCopies(t, false, [["unused site", ""], [fault, async (folder, db) => {
      videoRows(db, "ready", published);
      await storedVideo(folder, fault);
      return videoJournal;
    }]], /video/);
  });

test("published video copy with both operations and shared content opens complete", async t => {
  await checkCopies(t, true, [["complete", async (folder, db) => {
    videoRows(db, "ready", published);
    await storedVideo(folder, "complete");
    return undefined;
  }]]);
});

test("published video copy needs no pins for a never dispatched intent or a finished withdrawal", async t => {
  await checkCopies(t, false, [["no outstanding files", async (_, db) => {
    videoRows(db, "withdrawn", { ...published, hide: { retryAt: 2 }, removed: true });
    db.prepare("INSERT INTO community_media VALUES('withdrawn','public-feed',1,1,?)")
      .run(JSON.stringify({ videoPost: { ...published, postId: h("9"), operation: undefined, transactionHash: undefined } }));
    return undefined;
  }]]);
});

// A stale refusal or preparation can hide a later successful upload. Conversely,
// settlement also marks genuinely unfinished uploads which need no deletion.
const returnConfig = { ...INSTALLATION.config, publisher: publisher.address.toLowerCase() as typeof publisher.address };
const returnGrant = {
  schema: "pirate.owner-publishing-grant/1" as const, sha256: h("1"), communityId: returnConfig.communityId,
  communityOrigin: returnConfig.app.origin, ownerWallet: returnConfig.controller, policy: returnConfig.policies.admission,
  destination: returnConfig, validFrom: 1, expiresAt: 2,
  limits: { songs: 1, pinAdds: 3, pinBytes: "2000", recognitionRequests: 1, postFeeWei: "1" },
};

async function returnedVideo(t: TestContext, opened: string, cut = false, transport?: (request: Request) => Promise<Response>) {
  const host = await communityStorageHost(SITE);
  t.after(host.close);
  const at = (path: string) => join(host.root, path);
  for (const path of ["state/maintenance", "state/data", "state/plans", "state/wizard", "state/service", "setup/public"])
    await mkdir(at(path), { recursive: true, mode: 0o700 });
  const target = { opened, copySha256: "a".repeat(64), state: at("state"), keys: at("keys"), setup: at("setup") };
  if (cut) {
    // Interrupt on each side of the inventory transaction, then after identities.
    for (const path of ["keys/roles/channel.bin", "state/wizard/community-media-vault/returned-tokens.json", "state/returned/placed.json"]) {
      await mkdir(at(path), { recursive: true, mode: 0o700 });
      await assert.rejects(placeCommunityReturn(target), { code: "EISDIR" });
      await rm(at(path), { recursive: true });
      assert(existsSync(at("state/maintenance/maintenance-guard.json")));
    }
  }
  const placed = await placeCommunityReturn(target);
  if (cut) assert.deepEqual(await placeCommunityReturn(target), placed);
  settlePinJournal(at(videoJournal));
  const stateRoot = at("state/wizard"), installationId = SITE, { lease, channel } = host;
  let calls = 0;
  let replacing = false;
  const send = async (request: Request) => {
    if (transport) return transport(request);
    if (replacing && new URL(request.url).pathname.endsWith("/pin/ls")) return filebasePinLs(new URL(request.url), []);
    calls++;
    throw Error("unexpected storage request");
  };
  const vault = await openCommunityMediaVault({ stateRoot, installationId, lease, channel, keyRef: "community-media", keyGeneration: 1, send });
  const config = returnConfig, grant = returnGrant;
  const probes = t.mock.method(vault, "recheckIfUnavailable");
  const generation = t.mock.method(vault, "removalGeneration");
  const token = t.mock.method(vault, "useToken");
  const file = at(videoJournal);
  const start = async () => {
    const pins = await openCommunityPinExecutor({ stateRoot, lease, vault, installationId, send });
    const request = async (postId: string, role: "video" | "manifest", bytes?: Buffer) =>
      pins.video(await videoPinRequest(config, publisher, postId, role, published[role], bytes),
        config, grant, async () => assert.fail("unexpected purchase"));
    const removeSong = async (role = "audio") => {
      const { communityId, configurationRevision, communityKey, installationId, directory, controller } = config;
      const origin = config.app.origin, issuedAt = Math.floor(Date.now() / 1000);
      const signed = await signServiceRequest(publisher, {
        action: "release_pin_remove", serviceOrigin: origin, communityOrigin: origin, communityId, configurationRevision,
        nonce: hashText(randomUUID()), issuedAt, expiresAt: issuedAt + 120,
      }, { jobId: songJob, role });
      return pins.remove(new Request(origin + OWNER_PIN_REMOVE_PATH, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(signed),
      }), {
        origin, ownerGrant: grant, currentConfiguration: async () => config,
        pairings: [{ schema: "pirate.managed-pairing/2", chainId: 6343, communityKey, installationId, communityId,
          directory, controller, communityOrigin: origin, serviceOrigin: origin, enabled: true, budgetPeriod: "test", requestCap: 10 }],
      });
    };
    return { pins, request, removeSong };
  };
  const replace = async () => {
    replacing = true;
    try { return await vault.checkAndSave({ requestId: "b".repeat(32), token: "replacement", baseGeneration: null, oldStorageGone: true }); }
    finally { replacing = false; }
  };
  return { start, file, stateRoot, vault, lease, placed, application: at(mediaDb), replace, checkIdle() {
    assert.deepEqual([calls, probes.mock.callCount(), generation.mock.callCount(), token.mock.callCount()], [0, 0, 0, 0]);
  } };
}

const kept = async (response: Promise<Response>) =>
  assert.deepEqual(await (await response).json(), { kept: "community_return" });

for (const role of ["video", "manifest"] as const)
  for (const fault of role === "video"
    ? ["no journal", "empty replacement", "missing video", "prepared", "refused", "wrong grant", "wrong result", "missing generation", "old completion", "other intent"]
    : ["missing manifest", "prepared", "refused"])
    test(`published video withdrawal ends kept after return with ${fault} for ${role}`, async t => {
      const { folder } = await smallSite(t);
      const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
      try { videoRows(db, "ready", published); } finally { db.close(); }
      await storedVideo(folder, fault, role);
      const { opened, done } = await copyAndOpen(folder, roomy);
      assert.deepEqual(done.notComplete.map(row => row.object), [videoJournal]);
      const returned = await returnedVideo(t, opened);
      for (let attempt = 0; attempt < 2; attempt++) {
        const { pins, request } = await returned.start();
        try {
          const before = await pins.journal(videoId(role));
          const retry = () => request(published.postId, role, Buffer.from(role === "video" ? "fixture video" : "fixture page"));
          const [add] = await Promise.allSettled([retry()]);
          await kept(request(published.postId, role));
          assert.equal(add.status, "rejected");
          if (add.status === "rejected") assert.match(add.reason.message, attempt || fault === "old completion" ? /video_pin_withdrawn/ : /video_pin_outcome_unknown/);
          await assert.rejects(retry(), /video_pin_withdrawn/);
          assert.deepEqual(await pins.journal(videoId(role)), before);
          await kept(request(h("9"), role)); // Even a later request names the saved address.
        } finally { await pins.close(); }
        const journal = new DatabaseSync(returned.file, { readOnly: true });
        try {
          assert.equal(journal.prepare("SELECT completed FROM video_pin_removals WHERE operation_id=?").get(videoId(role))?.completed, 1);
          assert.equal(journal.prepare("SELECT count(*) AS n FROM spending_reservations").get()?.n, 0);
        } finally { journal.close(); }
        returned.checkIdle();
      }
    });

for (const fault of ["prepared", "refused"])
  test(`published video controls allow withdrawal of an unposted ${fault} operation after settlement`, async t => {
    const { folder } = await smallSite(t);
    const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
    try { videoRows(db, "withdrawn", { ...published, operation: undefined, transactionHash: undefined }); } finally { db.close(); }
    await storedVideo(folder, fault);
    const { opened, done } = await copyAndOpen(folder, roomy);
    assert.deepEqual(done.notComplete, []);
    const returned = await returnedVideo(t, opened);
    const { pins, request } = await returned.start();
    try {
      await kept(request(published.postId, "video"));
    } finally { await pins.close(); }
    returned.checkIdle();
  });

// The intact post must be able to let go without deleting the missing owner's
// file. A later journal that looks whole cannot undo an earlier return hold.
for (const fault of ["missing video", "prepared", "refused", "complete"])
  test(`published video protects shared bytes across a second copy with ${fault}`, async t => {
    const { folder } = await smallSite(t);
    const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
    try {
      videoRows(db, "ready", published);
      db.prepare("INSERT INTO community_media SELECT state,purpose,expires_at,ready_at,json_set(body,'$.videoPost.postId',?) FROM community_media")
        .run(h("8"));
    } finally { db.close(); }
    await storedVideo(folder, fault);
    if (fault === "complete") {
      // An ordinary returned doubt can outlive successful reconciliation.
      const pins = new DatabaseSync(join(folder, videoJournal));
      try {
        pins.exec("CREATE TABLE pin_returned_doubt(operation_id TEXT PRIMARY KEY)");
        pins.prepare("INSERT INTO pin_returned_doubt VALUES(?)").run(videoId("video"));
      } finally { pins.close(); }
    }
    const first = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
    const { pins, request } = await first.start();
    try {
      for (const role of ["video", "manifest"] as const)
        await kept(request(h("8"), role));
    } finally { await pins.close(); }
    first.checkIdle();
    const journal = new DatabaseSync(first.file);
    try {
      if (fault === "prepared" || fault === "refused") {
        journal.prepare("UPDATE funded_pins SET state='confirmed',provider_receipt_json=NULL,result_json=? WHERE operation_id=?")
          .run(canonical({ ...published.video, retained: true, verifiedAt: 1, gateway: publicGateways[0] }), videoId("video"));
        journal.prepare("INSERT OR IGNORE INTO pin_credentials VALUES(?,1)").run(videoId("video"));
      }
    } finally { journal.close(); }
    // This control copies the second post after its withdrawal started.
    changeDb(join(folder, mediaDb), db => db.prepare("UPDATE community_media SET state='withdrawn' WHERE json_extract(body,'$.videoPost.postId')=?").run(h("8")));
    await put(folder, { [videoJournal]: await readFile(first.file) });
    const { opened, done } = await copyAndOpen(folder, roomy, { keys: [], tokens: [] }, await mkdtemp(join(folder, "next-")));
    assert.deepEqual(done.notComplete, []);
    assert.equal(Reflect.get(done, "carriedVideoHolds") ?? 0, fault === "complete" ? 0 : 1);
    if (fault === "complete") return;
    const again = await returnedVideo(t, opened);
    const second = await again.start();
    try {
      await kept(second.request(published.postId, "video"));
    } finally { await second.pins.close(); }
    again.checkIdle();
  });

// A previous hold can mask the next loss, a stale row can masquerade as a
// second owner, and a completed tombstone can hide an outstanding withdrawal.
// Exercise placement, the signed requests and offline inspection on the same files.
const mediaDb = "state/data/db/one.sqlite";
const songJob = "early-song";
const songKey = ownerReleaseKey(returnGrant, songJob);
const otherAudio = await preparePin(Buffer.from("other recording"), "audio/mpeg");
const songId = pinOperationId(songKey, "audio");

function changeDb(file: string, change: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  try { change(db); } finally { db.close(); }
}

// A signed withdrawal can reach the storage journal ahead of the copy
// of the site. Only a post already being withdrawn may have that mark.
for (const completed of [0, 1]) {
  test(`published video still visible with removal completed=${completed} remains an owner`, async t => {
    const { folder } = await smallSite(t);
    const copy = () => savedStorageCopy(folder);
    await copy();
    const marker = join(folder, "state", LAST_COMPLETE_COPY), before = await readFile(marker);
    changeDb(join(folder, mediaDb), db => {
      videoRows(db, "ready", published);
      db.prepare("INSERT INTO community_media SELECT state,purpose,expires_at,ready_at,json_set(body,'$.videoPost.postId',?) FROM community_media")
        .run(h("8"));
    });
    await storedVideo(folder, "complete");
    changeDb(join(folder, videoJournal), db => {
      db.exec(`CREATE TABLE pin_storage_buckets(operation_id TEXT PRIMARY KEY,bucket TEXT);
        INSERT INTO pin_storage_buckets SELECT operation_id,'media-files' FROM funded_pins`);
      db.prepare("INSERT INTO video_pin_removals VALUES(?,?)").run(videoId("video"), completed);
    });
    const { done, opened } = await copy();
    const site = await returnedVideo(t, opened);
    const { pins, request } = await site.start();
    try {
      await kept(request(h("8"), "video"));
      await kept(request(published.postId, "video"));
    } finally { await pins.close(); }
    site.checkIdle();
    assert.deepEqual(done.notComplete.map(row => row.object), [videoJournal]);
    assert.match(done.notComplete[0].reason, new RegExp("new losses: 1.*" + videoId("video")));
    assert.deepEqual(await readFile(marker), before);
  });
}

test("published video half withdrawn can have a completed role", async t => {
  await checkCopies(t, false, [["one role left", async (folder, db) => {
    videoRows(db, "withdrawn", published);
    await storedVideo(folder, "complete");
    changeDb(join(folder, videoJournal), pins => pins.prepare("INSERT INTO video_pin_removals VALUES(?,1)").run(videoId("video")));
    return undefined;
  }]]);
});

const postedJob = "posted-song", postedKey = ownerReleaseKey(returnGrant, postedJob);
const songFiles = {
  audio: otherAudio,
  lyrics: await preparePin(Buffer.from("shared lyrics"), "application/json"),
  post_manifest: await preparePin(Buffer.from("posted manifest"), "application/json"),
};
function retainedSongFile(role: keyof typeof songFiles) {
  return { ...songFiles[role], retained: true, verifiedAt: 1, gateway: publicGateways[0] };
}
function songPurchase(db: DatabaseSync, key: string, role: keyof typeof songFiles) {
  const id = pinOperationId(key, role), intent = songFiles[role];
  const request = hashJson({ grant: { sha256: key, period: "1-2", maximumAdds: 5 }, intent });
  db.prepare("INSERT INTO funded_pins VALUES(?,?,?,?,'confirmed',NULL,?,1)")
    .run(id, request, key, canonical(intent), canonical(retainedSongFile(role)));
  db.prepare("INSERT INTO pin_credentials VALUES(?,1)").run(id);
}
async function postedSong(folder: string, db: DatabaseSync, fault: string) {
  db.exec(`CREATE TABLE publication_jobs(job_id TEXT,phase TEXT,authority_json TEXT,progress_json TEXT);
    CREATE TABLE external_operations(job_id TEXT,step TEXT,status TEXT); ${recordSchema}`);
  const execution = { ownerScope: `owner:${returnGrant.communityId}:${returnGrant.ownerWallet}:${returnGrant.policy.version}`,
    ownerWindow: "1-2", pinOrigin: returnConfig.app.origin };
  const progress = { pin_audio: { pin: retainedSongFile("audio") }, pin_lyrics: { pin: retainedSongFile("lyrics") },
    pin_manifest: { pin: retainedSongFile("post_manifest") } };
  const confirming = fault === "post_manifest";
  db.prepare("INSERT INTO publication_jobs VALUES(?,?,?,?)")
    .run(postedJob, confirming ? "catalog_confirm" : "published", canonical({ execution }), canonical(progress));
  if (confirming) db.prepare("INSERT INTO external_operations VALUES(?,'publication','confirmed')").run(postedJob);
  if (fault === "no journal") return;
  await storedVideo(folder, "empty replacement");
  changeDb(join(folder, videoJournal), pins => {
    for (const role of ["audio", "lyrics", "post_manifest"] as const)
      if (role !== fault) songPurchase(pins, postedKey, role);
    const id = pinOperationId(postedKey, "lyrics");
    if (fault === "no generation") pins.prepare("DELETE FROM pin_credentials WHERE operation_id=?").run(id);
    if (fault === "removed") pins.prepare("INSERT INTO video_pin_removals VALUES(?,1)").run(id);
  });
}

for (const fault of ["complete", "audio", "lyrics", "post_manifest", "no generation", "removed", "no journal"])
  test(`posted song copy checks every purchase with ${fault}`, async t => {
    await checkCopies(t, false, [["empty", ""], [fault, async (folder, db) => {
      await postedSong(folder, db, fault);
      return fault === "complete" ? undefined : videoJournal;
    }]], new RegExp("new losses: " + (fault === "no journal" ? 3 : 1) + ".*" +
      pinOperationId(postedKey, fault === "audio" || fault === "post_manifest" ? fault : "lyrics")));
  });

test("return preserves song withdrawal and protects both purchases of shared audio", { timeout: 240_000 }, async t => {
  const { web2FirstSongFixture } = await import("./fixtures/web2-first-song.ts");
  const { communityId, communityKey, installationId, app } = INSTALLATION.config;
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true,
    member: { communityKey, installationId, hostInstallationId: SITE, label: app.label }, origin: app.origin });
  t.after(f.close);
  const owner = await f.login(), controller = await f.login("controller");
  const first = await f.publish(owner), second = await f.publish(owner);
  assert.equal((await f.application.fetch("/api/feed")).status, 200);
  const { db, grant, env } = f.application;
  const post = await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?").bind(first.submissionId).first<string>("post_id");
  const withdrawn = await controller.write(`/api/operator/songs/${post}/withdraw`, "POST", "{}", { "content-type": "application/json" });
  assert.equal(withdrawn.status, 200, await withdrawn.clone().text());
  const changeKey = `publicSong:${communityId}:${post}`;
  const { value } = (await db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(changeKey).first<{ value: string }>())!;
  assert.ok(JSON.parse(value).withdrawnAt > 0);
  const manifest = JSON.parse(first.job.progress_json).pin_manifest.pin.uri;
  const audio = JSON.parse(first.job.progress_json).pin_audio.pin.uri;
  assert.equal(f.chain.contents.has(manifest.slice(7)), true);
  assert.equal(JSON.parse(second.job.progress_json).pin_audio.pin.uri, audio);
  assert.equal(f.chain.contents.has(audio.slice(7)), true);

  // Use the two real jobs and their storage journal in the copy fixture.
  const { folder } = await smallSite(t), journal = join(folder, videoJournal);
  await mkdir(join(journal, ".."), { recursive: true, mode: 0o700 });
  f.pinJournal(pins => pins.prepare("VACUUM INTO ?").run(journal));
  for (const [table, columns] of Object.entries({
    publication_jobs: "job_id,submission_id,phase,authority_json,progress_json",
    external_operations: "job_id,step,status,request_json,result_json",
    media_submissions: "submission_id,post_id,object_key,upload_state,audio_bytes,object_etag,audio_sha256",
    karaoke_state: "key,value",
  })) {
    const { results } = await db.prepare(`SELECT ${columns} FROM ${table}`).all<Record<string, string | number | null>>();
    changeDb(join(folder, mediaDb), copy => {
      copy.exec(`CREATE TABLE ${table}(${columns})`);
      const fields = columns.split(","), insert = copy.prepare(`INSERT INTO ${table} VALUES(${fields.map(() => "?")})`);
      for (const row of results) insert.run(...fields.map(field => row[field]!));
    });
  }
  changeDb(join(folder, mediaDb), copy => copy.exec(recordSchema));
  await withStore(folder, async media => {
    for (const song of [first, second]) {
      const key = await db.prepare("SELECT object_key FROM media_submissions WHERE submission_id=?").bind(song.submissionId).first<string>("object_key");
      await media.put(key!, song.audio, { customMetadata: (await env.MEDIA.head(key!))!.customMetadata });
    }
  });
  const { opened, done } = await savedStorageCopy(folder);
  assert.deepEqual(done.notComplete, []);
  assert.deepEqual((await savedStorageCopy(folder)).done.notComplete, []);
  const restored = await returnedVideo(t, opened);
  assert.equal(restored.placed.storageWarning, undefined);
  changeDb(restored.application, copy => {
    assert.equal(copy.prepare("SELECT value FROM karaoke_state WHERE key=?").get(changeKey)?.value, value);
  });
  changeDb(restored.file, pins => {
    for (const song of [first, second]) {
      const rows = pins.prepare("SELECT role,uri,withdrawn,lost FROM pin_returned_files WHERE source=? ORDER BY role").all(song.jobId);
      const progress = JSON.parse(song.job.progress_json);
      assert.deepEqual(rows.map(row => Object.values(row)), [
        ["audio", audio, 0, 0], ["lyrics", progress.pin_lyrics.pin.uri, 0, 0], ["post_manifest", progress.pin_manifest.pin.uri, 0, 0],
      ]);
    }
    assert.equal(pins.prepare("SELECT count(*) AS n FROM pin_returned_doubt").get()?.n, 0);
  });
  const active = pinOperationId(ownerReleaseKey(grant, second.jobId), "audio");
  changeDb(journal, pins => pins.prepare("DELETE FROM pin_credentials WHERE operation_id=?").run(active));
  const loss = (await savedStorageCopy(folder)).done.notComplete;
  assert.equal(loss.length, 1);
  assert.match(loss[0]!.reason, new RegExp("new losses: 1.*song audio purchase " + active));
  // A recorded removal on the withdrawn post also invalidates a copy.
  const removed = pinOperationId(ownerReleaseKey(grant, first.jobId), "post_manifest");
  changeDb(journal, pins => pins.prepare("INSERT INTO video_pin_removals(operation_id,completed) VALUES(?,1)").run(removed));
  const missing = await savedStorageCopy(folder);
  assert.match(missing.done.notComplete[0]!.reason, new RegExp("new losses: 2.*song post_manifest purchase " + removed));
  const damaged = await returnedVideo(t, missing.opened);
  changeDb(damaged.file, pins => {
    assert.equal(pins.prepare("SELECT lost FROM pin_returned_files WHERE operation_id=? AND uri=?").get(removed, manifest)?.lost, 1);
  });
  changeDb(journal, pins => {
    for (const role of ["audio", "lyrics"] as const)
      pins.prepare("DELETE FROM pin_credentials WHERE operation_id=?").run(pinOperationId(ownerReleaseKey(grant, first.jobId), role));
  });
  assert.match((await savedStorageCopy(folder)).done.notComplete[0]!.reason, /new losses: 4/);
  for (const bad of ["{", '{"withdrawnAt":true}', '{"withdrawnAt":0}']) {
    changeDb(join(folder, mediaDb), copy => copy.prepare("UPDATE karaoke_state SET value=? WHERE key=?").run(bad, changeKey));
    assert.match((await savedStorageCopy(folder)).done.notComplete[0]!.reason, /new losses: 4/);
  }
  changeDb(join(folder, mediaDb), copy => copy.prepare("UPDATE karaoke_state SET value=? WHERE key=?").run(value, changeKey));
  changeDb(join(folder, mediaDb), copy => copy.prepare("UPDATE external_operations SET request_json=json_set(request_json,'$.publication.postId',?) WHERE step='publication' AND job_id=?")
    .run(h("e"), first.jobId));
  assert.match((await savedStorageCopy(folder)).done.notComplete[0]!.reason, /new losses: 4/);
  changeDb(join(folder, mediaDb), copy => copy.prepare("UPDATE external_operations SET request_json=json_set(request_json,'$.publication.postId',?) WHERE step='publication' AND job_id=?")
    .run(post, first.jobId));
  changeDb(join(folder, mediaDb), copy => copy.prepare("UPDATE karaoke_state SET key=? WHERE key=?")
    .run(`publicSong:${h("a")}:${post}`, changeKey));
  assert.match((await savedStorageCopy(folder)).done.notComplete[0]!.reason, /new losses: 4/);
});

for (const missing of [false, true])
  test(`posted song protects shared lyrics after return with ${missing ? "no journal" : "one purchase missing"}`, async t => {
    const { folder } = await smallSite(t);
    const db = new DatabaseSync(join(folder, mediaDb));
    try {
      await postedSong(folder, db, missing ? "no journal" : "lyrics");
      db.prepare("INSERT INTO publication_jobs SELECT ?,'failed',authority_json,progress_json FROM publication_jobs").run(songJob);
    }
    finally { db.close(); }
    if (!missing) changeDb(join(folder, videoJournal), pins => songPurchase(pins, songKey, "lyrics"));
    const site = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
    const id = pinOperationId(songKey, "lyrics");
    for (let attempt = 0; attempt < 2; attempt++) {
      const { pins, removeSong } = await site.start();
      try {
        await kept(removeSong("lyrics"));
      } finally { await pins.close(); }
      site.checkIdle();
      changeDb(site.file, db => assert.equal(db.prepare("SELECT completed FROM video_pin_removals WHERE operation_id=?").get(id)?.completed, 1));
    }
  });

// A receipt can precede progress, and posting can precede its receipt.
for (const phase of ["catalog_reserve", "publication"])
  test(`song copy checks purchases during ${phase} before local confirmation`, async t => {
    await checkCopies(t, false, [["empty", ""], [phase, async (folder, db) => {
      await postedSong(folder, db, "audio");
      db.prepare("UPDATE publication_jobs SET phase=?").run(phase);
      db.exec(`ALTER TABLE external_operations ADD COLUMN result_json TEXT; ${recordSchema}`);
      if (phase === "catalog_reserve") {
        db.exec("UPDATE publication_jobs SET progress_json='{}'");
        db.prepare("INSERT INTO external_operations VALUES(?,'pin_audio','confirmed',?)")
          .run(postedJob, canonical({ pin: retainedSongFile("audio") }));
      } else db.prepare("INSERT INTO external_operations VALUES(?,'publication','uncertain',NULL)").run(postedJob);
      return videoJournal;
    }]], new RegExp("song audio purchase " + pinOperationId(postedKey, "audio")));
  });

for (const signed of [true, false])
  test(`publishing video needs its purchases before confirmation, signed=${signed}`, async t => {
    await checkCopies(t, false, [["empty", ""], ["publishing", async (folder, db) => {
      videoRows(db, "publishing", { ...published, operation: signed ? published.operation : undefined, transactionHash: undefined },
        await publishingRendition(folder, Buffer.from("fixture video"), published.video));
      await storedVideo(folder, signed ? "complete" : "missing video");
      if (signed) changeDb(join(folder, videoJournal), pins =>
        pins.prepare("INSERT INTO video_pin_removals VALUES(?,0)").run(videoId("video")));
      return videoJournal;
    }]], new RegExp("video purchase " + videoId("video")));
  });

async function disputedPost(t: TestContext, fault: string, song = false) {
  const { folder } = await smallSite(t);
  const copy = () => savedStorageCopy(folder);
  await copy();
  const marker = join(folder, "state", LAST_COMPLETE_COPY), before = await readFile(marker);
  changeDb(join(folder, mediaDb), db => videoRows(db, "ready", published));
  await storedVideo(folder, fault);
  changeDb(join(folder, videoJournal), db => {
    // No unrelated backup owner of either file.
    for (const role of ["manifest", "video"] as const)
      db.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(videoId(role, h("8")));
    if (song) {
      const intent = fault === "other intent" ? otherAudio : { ...published.video, mediaType: "audio/mpeg" };
      const result = { ...intent, retained: true, verifiedAt: 1, gateway: publicGateways[0] };
      db.prepare("INSERT INTO funded_pins VALUES(?,?,?,?,'confirmed',NULL,?,1)")
        .run(songId, hashJson({ grant: { sha256: songKey, period: "1-2", maximumAdds: 3 }, intent }), songKey, canonical(intent), canonical(result));
      db.prepare("INSERT INTO pin_credentials VALUES(?,1)").run(songId);
      if (fault === "other intent") {
        // The disputed row points at the song, not at its posted file.
        db.prepare("UPDATE funded_pins SET intent_json=?,result_json=? WHERE operation_id=?")
          .run(canonical(intent), canonical(result), videoId("video"));
      }
    }
  });
  const first = await returnedVideo(t, (await copy()).opened);
  const next = async (loss = true) => {
    await put(folder, { [mediaDb]: await readFile(first.application), [videoJournal]: await readFile(first.file) });
    const result = await copy();
    if (loss) assert.deepEqual(await readFile(marker), before);
    else {
      assert.notDeepEqual(await readFile(marker), before);
      assert.equal(JSON.parse(await readFile(marker, "utf8")).createdAt, result.done.createdAt);
    }
    return result;
  };
  return { first, next };
}

for (const loss of [false, true])
  test(`published video counts one carried hold and ${Number(loss)} new losses behind it`, async t => {
    const { first, next } = await disputedPost(t, "prepared");
    changeDb(first.application, db => db.exec("INSERT INTO community_media SELECT * FROM community_media"));
    if (loss) changeDb(first.file, db => db.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(videoId("manifest")));
    const { done } = await next(loss);
    assert.deepEqual(done.notComplete.map(row => row.object), loss ? [videoJournal] : []);
    assert.equal(Reflect.get(done, "carriedVideoHolds"), 1);
    if (loss) {
      assert.match(done.notComplete[0].reason, /new losses: 1\b/);
      assert.match(done.notComplete[0].reason, new RegExp("manifest.*" + videoId("manifest")));
    }
  });

for (const scheduled of [false, true])
  test(`published video ${scheduled ? "scheduled" : "manual"} copy separates a carried hold from a later lost manifest`, async t => {
    const { first } = await disputedPost(t, "missing video");
    await checkCopies(t, scheduled, [
      ["carried", async (folder, db) => {
        videoRows(db, "ready", published);
        await put(folder, { [videoJournal]: await readFile(first.file) });
        return undefined;
      }, 1],
      ["new loss", async (folder, db) => {
        videoRows(db, "ready", published);
        changeDb(join(folder, videoJournal), pins => pins.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(videoId("manifest")));
        return videoJournal;
      }, 1],
    ], new RegExp("manifest.*" + videoId("manifest")));
  });

async function offlineRemovals(site: Awaited<ReturnType<typeof returnedVideo>>) {
  const runtimeProfileFile = join(site.stateRoot, "profile.json"), entry = join(site.stateRoot, "service.json");
  await put(site.stateRoot, {
    "profile.json": JSON.stringify({ installationId: SITE, wizardDirectory: site.stateRoot, backendConfigurationFile: entry,
      pairingNonceDirectory: site.stateRoot, frontPort: 12340, innerPort: 12341 }),
    "service.json": JSON.stringify({ schema: "pirate.web2-local-installation/1", runtimeProfileFile, trust: TRUST }),
  });
  const status = await inspectPinJournal(entry, SITE, TRUST);
  assert(status.available);
  assert.equal(status.providerPresenceChecked, false);
  return ["protectedRemovals", "pendingRemovals", "completedRemovals"].map(key => Reflect.get(status, key));
}

test("published video offline inspection separates protected, ordinary pending and completed withdrawals", async t => {
  const { first } = await disputedPost(t, "old completion");
  const { pins, request } = await first.start();
  try {
    await kept(request(h("9"), "video"));
    await kept(request(published.postId, "manifest"));
  } finally { await pins.close(); }
  changeDb(first.file, db => db.exec("INSERT INTO video_pin_removals VALUES('unrelated',0),('done',1)"));
  assert.deepEqual(await offlineRemovals(first), [3, 1, 1], "even before retry of the old completion");
  const retry = await first.start();
  try { await kept(retry.request(published.postId, "video")); }
  finally { await retry.pins.close(); }
  assert.deepEqual(await offlineRemovals(first), [3, 1, 1]);
});

for (const videoFirst of [true, false]) {
  const order = videoFirst ? "video first" : "song first";
  test(`published video and song keep both references without a token, ${order}`, async t => {
    const { first } = await disputedPost(t, "missing video", true);
    for (const video of [videoFirst, !videoFirst, videoFirst, !videoFirst]) {
      const { pins, request, removeSong } = await first.start();
      try {
        if (video) await kept(request(published.postId, "video"));
        else await kept(removeSong());
      } finally { await pins.close(); }
      first.checkIdle();
    }
    assert.deepEqual(await offlineRemovals(first), [2, 0, 0]);
  });

  for (const song of [false, true])
    test(`published video stale and posted addresses both protect the ${song ? "song" : "manifest"} owner, disputed row ${videoFirst ? "first" : "last"}`, async t => {
      const { first } = await disputedPost(t, "other intent", song);
      for (const disputed of [videoFirst, !videoFirst, false]) {
        const { pins, request, removeSong } = await first.start();
        try {
          if (disputed) await kept(request(published.postId, "video"));
          else await kept(song ? removeSong() : request(published.postId, "manifest"));
        } finally { await pins.close(); }
      }
      assert.deepEqual(await offlineRemovals(first), [2, 0, 0]);
    });
}

test("published video holds survive a second return with a newer withdrawal and no outstanding purchase", async t => {
  const { first, next } = await disputedPost(t, "refused");
  changeDb(first.application, db => db.exec("UPDATE community_media SET state='withdrawn',body=json_set(body,'$.videoPost.removed',json('false'))"));
  const one = await first.start();
  try { await kept(one.request(published.postId, "video")); }
  finally { await one.pins.close(); }
  changeDb(first.file, db => {
    db.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(videoId("manifest"));
    db.prepare("UPDATE funded_pins SET state='confirmed',provider_receipt_json=NULL,result_json=? WHERE operation_id=?")
      .run(canonical({ ...published.video, retained: true, verifiedAt: 1, gateway: publicGateways[0] }), videoId("video"));
  });
  const second = await returnedVideo(t, (await next(false)).opened, true);
  changeDb(second.application, db => assert.equal(db.prepare("SELECT state FROM community_media").get()?.state, "withdrawn"));
  const two = await second.start();
  try {
    for (const role of ["video", "manifest"] as const)
      await kept(two.request(published.postId, role));
  } finally { await two.pins.close(); }
  second.checkIdle();
  assert.deepEqual(await offlineRemovals(second), [2, 0, 0]);
  changeDb(second.file, db => {
    const files = db.prepare("SELECT uri,source,withdrawn FROM kept_storage ORDER BY uri").all();
    assert.deepEqual(files.map(row => [row.uri, row.source, row.withdrawn]),
      [published.video.uri, published.manifest.uri].sort().map(uri => [uri, published.postId, 1]));
  });
});

type AddReply = "lost" | "ack" | "newline" | "wrong root" | "nonfinal" | "extra field";

// Compare the dispatch and all three holds with the original journal. Replaying
// a confirmation must transfer the reserved amounts to spent only once.
function interruptedPurchase(file: string, id: string, cid: string, reply: AddReply, bytes: number) {
  const read = (path: string, placed: boolean) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const sent = db.prepare(`SELECT operation_id,request_hash,generation,bucket,sent_at,provider_receipt_json
        FROM funded_pins JOIN pin_credentials USING(operation_id) JOIN pin_storage_buckets USING(operation_id)
        JOIN pin_adds_sent USING(operation_id) WHERE operation_id=?`).get(id);
      assert(sent);
      if (placed) assert.deepEqual(db.prepare("SELECT * FROM pin_returned_readbacks WHERE operation_id=?").get(id), sent);
      const purchase = db.prepare("SELECT state,result_json,intent_json,grant_hash FROM funded_pins WHERE operation_id=?").get(id)!;
      const holds = db.prepare(`SELECT r.*,b.reserved,b.spent FROM spending_reservations r
        JOIN spending_budgets b USING(scope,period,asset) WHERE reservation_id IN (?,?,?) ORDER BY asset`)
        .all(id, id + ":adds", id + ":bytes").map(row => ({ ...row }));
      return { sent, purchase, holds };
    } finally { db.close(); }
  };
  const original = read(file, false);
  const body = reply === "extra field" ? JSON.stringify({ Hash: cid, Name: "content" }) :
    JSON.stringify({ Hash: reply === "wrong root" ? otherAudio.uri.slice(7) : cid }) + (reply === "newline" ? "\n" : "");
  assert.equal(original.sent.provider_receipt_json, reply === "lost" ? null :
    canonical({ status: reply === "nonfinal" ? 202 : 200, bodySha256: hashText(body) }));
  assert.equal(original.purchase.state, "uncertain");
  assert.equal(original.purchase.result_json, null);
  assert.deepEqual(original.holds.map(r => [r.status, r.actual, r.amount]),
    ["1", "1", String(bytes)].map(amount => ["reserved", null, amount]));
  return (path: string, settled = false, placed = true) => {
    const current = read(path, placed);
    if (!settled) return assert.deepEqual(current, original);
    assert.deepEqual(current.sent, original.sent);
    assert.equal(current.purchase.state, "confirmed");
    assert.equal(current.purchase.intent_json, original.purchase.intent_json);
    assert.equal(current.purchase.grant_hash, original.purchase.grant_hash);
    const result = JSON.parse(String(current.purchase.result_json));
    assert.equal(result.uri, "ipfs://" + cid);
    assert.equal(result.retained, true);
    assert.deepEqual(current.holds, original.holds.map(r => ({ ...r, status: "settled", actual: r.amount,
      reserved: String(Number(r.reserved) - Number(r.amount)), spent: String(Number(r.spent) + Number(r.amount)) })));
  };
}

async function publishingSite(t: TestContext, cut: "video" | "manifest" | "hide" | "refusal", reply: AddReply = "lost") {
  const { ownerSongFixture } = await import("./fixtures/owner-song-job.ts");
  const { ownerPostsFixture } = await import("./fixtures/owner-posts.ts");
  const { fixture, actor } = await import("./community-media-fixture.ts");
  const { songKeyOf } = await import("../packages/protocol/records.ts");
  const { ownerGrantDigest } = await import("../packages/release/owner-grant.ts");
  const owner = await ownerSongFixture();
  t.after(owner.dispose);
  const config = returnConfig, { communityId, postsContract } = config;
  const posts = ownerPostsFixture(publisher, config);
  const grant = { ...owner.grant, communityId };
  grant.sha256 = ownerGrantDigest(grant);
  const posting = { ...owner.ports.posting, config, currentConfiguration: async () => config,
    ownerGrant: grant, client: posts.client, profile: posts.profile };
  const media = await fixture(t, { communityId,
    songKey: songKeyOf({ communityId, chainId: 6343, posts: postsContract, postId: h("2") }),
    publication: { postId: h("2"), manifestSha256: h("3") } });
  await media.db.prepare("INSERT INTO community_accounts VALUES(?,?,?)").bind(actor.accountId, owner.session.author_id, Date.now()).run();
  media.allowPublic();

  const objects = new Map<string, Uint8Array>();
  const uploads: string[] = [];
  const faults = { damaged: "", retrieved: new Set<string>() };
  const removed: string[] = [];
  const send = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, objects.keys());
    if (url.pathname === "/api/v0/add") {
      const file = (await request.formData()).get("file") as File;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
      uploads.push(cid);
      if (cut === "video" && uploads.length === 1) throw Error("add never reached storage");
      if (cut === "refusal" && uploads.length === 1) return new Response("full", { status: 402 });
      objects.set(cid, bytes);
      if ((cut === "refusal" || cut === "manifest") && uploads.length === 2) {
        if (reply === "lost") throw Error("lost add reply");
        // Let the executor save the actual add answer, then fail retrieval.
        faults.damaged = cid;
        if (reply === "newline") return new Response(JSON.stringify({ Hash: cid }) + "\n");
        if (reply === "wrong root") return Response.json({ Hash: otherAudio.uri.slice(7) });
        if (reply === "nonfinal") return Response.json({ Hash: cid }, { status: 202 });
        if (reply === "extra field") return Response.json({ Hash: cid, Name: "content" });
      }
      return Response.json({ Hash: cid });
    }
    if (cut === "hide" && url.pathname === "/api/v0/pin/rm") {
      const cid = url.searchParams.get("arg")!;
      removed.push(cid);
      objects.delete(cid);
      return Response.json({ Pins: [cid] });
    }
    assert.equal(request.method, "GET");
    const cid = url.pathname.slice(6), bytes = objects.get(cid)!;
    if (cid !== faults.damaged) faults.retrieved.add(cid);
    return new Response(cid === faults.damaged ? new Uint8Array(bytes.length) : Uint8Array.from(bytes));
  };
  const token = Buffer.from("fixture:offline:media-files").toString("base64");
  const connect = async (vault: Awaited<ReturnType<typeof openCommunityMediaVault>>) =>
    assert.equal((await vault.checkAndSave({ token, baseGeneration: null, requestId: randomUUID().replaceAll("-", "") })).state, "saved");
  const host = await communityStorageHost(SITE);
  t.after(host.close);
  const stateRoot = join(host.root, "pins"), installationId = SITE;
  const vault = await openCommunityMediaVault({ ...host, stateRoot, installationId, send, keyGeneration: 1, keyRef: "community-media" });
  await connect(vault);
  const open = () => openCommunityPinExecutor({ stateRoot, lease: host.lease, vault, installationId, send });
  const original = await open();
  media.service.ports.video = { posting: () => posting, currentConfiguration: posting.currentConfiguration,
    reads: { client: posts.client, profile: posts.profile, transport: send },
    pin: req => original.video(req, config, grant, async () => {}) };
  const journal = join(stateRoot, "community-pin-journal/pin-journal.sqlite");
  return { actor, config, media, posts, grant, original, open, vault, lease: host.lease, journal, objects, uploads, removed, send, connect, faults };
}

for (const reason of ["withdrawn", "revoked", "expired"])
for (const path of [
  "restart worker", "restart operator", "returned worker", "returned operator",
  ...(reason === "withdrawn" ? ["worker", "operator", "conflicting inventory", "missing purchase",
    "second conflict worker", "second conflict operator", "newline worker", "newline operator",
    "wrong root", "nonfinal", "extra field"] : []),
])
  test(`same video bytes after a ${reason} refusal and a return: ${path}`, async t => {
    const { ownerBudgetKey } = await import("../packages/release/owner-grant.ts");
    const { reconcileVideoPurchase } = await import("../deploy/linux/reconcile-video-purchase.ts");
    const restart = path.startsWith("restart");
    const conflict = path.startsWith("second conflict");
    const reply: AddReply = path.startsWith("returned") || conflict ? "ack" : path.startsWith("newline") ? "newline" :
      path === "wrong root" || path === "nonfinal" || path === "extra field" ? path : "lost";
    const pending = !restart && reply !== "ack" && reply !== "newline";
    const { actor, config, media, posts, grant, original, journal, objects, uploads, send, connect, faults, open, vault, lease } =
      await publishingSite(t, "refusal", reply);
    const consent = { purpose: "public-feed", publicConsent: true, publicationConsent: "pirate.public-video/1" } as const;
    const refused = await media.ready(consent);
    assert.equal(objects.size, 0);
    if (reason === "withdrawn") await media.service.withdraw(refused.id, actor);
    else if (reason === "revoked") await media.service.revoke(refused.id, (await import("./community-media-fixture.ts")).reviewer);
    else {
      const video = media.service.ports.video!, posting = video.posting;
      const next = { ...config, configurationRevision: config.configurationRevision + 1 };
      video.posting = () => ({ ...posting(), config: next });
      try { await media.service.process(refused.id); }
      finally { video.posting = posting; }
      await media.service.erase(await media.repository.get(refused.id));
    }
    const closed = await media.repository.get(refused.id);
    assert.equal(closed.state, reason);
    const prior = closed.videoPost!;
    assert.equal(prior.removed, true);
    const old = videoId("video", prior.postId);
    const earlier = await original.journal(old);
    const item = await media.ready({ ...consent, requestId: "request_0002" });
    faults.damaged = "";
    await original.close();
    const post = item.videoPost!, cid = post.video.uri.slice(7);
    assert.deepEqual(post.video, prior.video);
    assert.notEqual(post.postId, prior.postId);
    assert.deepEqual(uploads, [cid, cid]);
    const { folder } = await smallSite(t);
    assert(item.renditionKey);
    await publishingRendition(folder, media.source, post.video, item.renditionKey);
    changeDb(join(folder, mediaDb), db => {
      videoRows(db, reason, prior);
      db.prepare("INSERT INTO community_media VALUES('publishing','public-feed',9000000000000,1,?)").run(JSON.stringify(item));
    });
    const place = async (file: string) => {
      await put(folder, { [videoJournal]: await readFile(file) });
      const site = await returnedVideo(t, (await copyAndOpen(folder, roomy, undefined, await mkdtemp(join(folder, "copy-")))).opened, false, send);
      await connect(site.vault);
      return site;
    };
    let site = restart ? { file: journal, vault, lease, start: async () => ({ pins: await open() }) } : await place(journal);
    const scope = videoPinScope(config, post.postId, "video"), id = hashJson(scope);
    const disputed = conflict || path === "conflicting inventory" || path === "missing purchase";
    if (!restart) changeDb(site.file, db => {
      const saved = db.prepare(`SELECT a.intent,f.provider_receipt_json FROM pin_returned_files a
        JOIN funded_pins f USING(operation_id) WHERE a.operation_id=? AND a.uri=? AND a.withdrawn=?`).get(old, post.video.uri, Number(reason === "withdrawn"));
      assert.equal(saved?.intent, canonical(post.video));
      assert.equal(JSON.parse(String(saved?.provider_receipt_json)).status, 402);
      if (conflict || path === "conflicting inventory") db.prepare("UPDATE pin_returned_files SET intent=? WHERE operation_id=?")
        .run(canonical({ ...post.video, sha256: h("8") }), old);
      if (path === "missing purchase") db.prepare("DELETE FROM funded_pins WHERE operation_id=?").run(old);
    });
    const check = interruptedPurchase(journal, id, cid, reply, post.video.byteLength);
    assert(!faults.retrieved.has(cid));
    check(site.file, false, !restart);
    if (conflict || reply === "newline") {
      site = await place(site.file);
      check(site.file);
    }
    if (!path.endsWith("worker")) {
      const db = openSqliteD1(site.file);
      try {
        assert.deepEqual(await reconcileVideoPurchase(db as unknown as D1Database, scope,
          ownerBudgetKey(grant, "pin_adds").scope, site.vault, site.lease, send), { state: disputed ? "shared_root" : pending ? "pending" : "confirmed" });
      } finally { db.close(); }
    }
    const { pins } = await site.start();
    try {
      const retry = async () => pins.video(await videoPinRequest(config, publisher, post.postId, "video", post.video, objects.get(cid)!),
        config, grant, async () => assert.fail("another purchase"));
      if (disputed) await assert.rejects(retry(), /video_pin_outcome_unknown/);
      else if (pending) {
        assert.deepEqual(await (await retry()).json(), { state: "uncertain" });
        check(site.file);
        media.service.ports.video!.pin = req => pins.video(req, config, grant, async () => assert.fail("another purchase"));
        await media.service.process(item.id);
      } else {
        assert.deepEqual(await (await retry()).json(), { retained: post.video });
        assert(faults.retrieved.has(cid));
        check(site.file, true, !restart);
        assert.deepEqual(await (await retry()).json(), { retained: post.video });
      }
      check(site.file, !disputed && !pending, !restart);
      assert.equal((await pins.journal(id))?.state, disputed || pending ? "uncertain" : "confirmed");
      if (path !== "missing purchase") assert.deepEqual(await pins.journal(old), earlier);
      assert.equal(await pins.journal(videoId("manifest", post.postId)), null);
      assert.equal((await media.repository.get(item.id)).state, "publishing");
      assert.equal(posts.broadcasts(), 0);
      changeDb(site.file, db => {
        const holds = db.prepare("SELECT status,actual FROM spending_reservations WHERE reservation_id IN (?,?,?)");
        assert.deepEqual(holds.all(old, old + ":adds", old + ":bytes").map(r => [r.status, r.actual]), Array(3).fill(["reserved", null]));
        assert.deepEqual(holds.all(id, id + ":adds", id + ":bytes").map(r => r.status),
          Array(3).fill(disputed || pending ? "reserved" : "settled"));
      });
      if (!restart) await kept(pins.video(await videoPinRequest(config, publisher, h("9"), "video", post.video), config, grant, async () => {}));
      assert.deepEqual(uploads, [cid, cid]);
      assert.equal(objects.size, 1);
    } finally { await pins.close(); }
  });

for (const path of ["saved intent", "later operator", "later worker"])
test(`same video bytes bought after the copy cannot settle an earlier interrupted add: ${path}`, async t => {
  const { config, media, posts, grant, original, open, journal, objects, uploads, send, connect } = await publishingSite(t, "video");
  const { ownerBudgetKey } = await import("../packages/release/owner-grant.ts");
  const { reconcileVideoPurchase } = await import("../deploy/linux/reconcile-video-purchase.ts");
  const consent = { purpose: "public-feed", publicConsent: true, publicationConsent: "pirate.public-video/1" } as const;
  const item = await media.ready(consent);
  const post = item.videoPost!;
  const scope = videoPinScope(config, post.postId, "video"), id = hashJson(scope);
  assert.equal((await original.journal(id))?.state, "uncertain");
  await original.close();
  // A second post can be in transit at copy time, or created entirely afterwards.
  const { folder } = await smallSite(t);
  const rendition = await publishingRendition(folder, media.source, post.video, item.renditionKey);
  changeDb(join(folder, mediaDb), db => videoRows(db, "publishing", post, rendition));
  await put(folder, { [videoJournal]: await readFile(journal) });
  const snapshot = path === "saved intent" ? undefined : await copyAndOpen(folder, roomy);
  const pending: Request[] = [];
  media.service.ports.video!.pin = async req => { pending.push(req); return new Response(null, { status: 503 }); };
  const other = await media.ready({ ...consent, requestId: "request_0002" });
  assert.equal(pending.length, 1);
  assert.deepEqual(other.videoPost!.video, post.video);
  assert.notEqual(other.videoPost!.manifest.uri, post.manifest.uri);
  assert.equal(objects.size, 0);
  if (!snapshot) {
    assert(other.renditionKey);
    await publishingRendition(folder, media.source, other.videoPost!.video, other.renditionKey);
    changeDb(join(folder, mediaDb), db => {
      db.prepare("INSERT INTO community_media VALUES('publishing','public-feed',9000000000000,1,?)").run(JSON.stringify(other));
    });
  }
  const { opened } = snapshot ?? await copyAndOpen(folder, roomy);
  const later = await open();
  try {
    assert.equal((await later.video(pending[0], config, grant, async () => {})).status, 200);
  } finally { await later.close(); }
  assert.equal(objects.size, 1);
  const site = await returnedVideo(t, opened, false, send);
  await connect(site.vault);
  changeDb(site.file, db => {
    const captured = db.prepare("SELECT provider_receipt_json FROM pin_returned_readbacks WHERE operation_id=?").get(id);
    assert.equal(captured?.provider_receipt_json, null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM pin_returned_files WHERE uri=?").get(post.video.uri)?.n,
      snapshot ? 1 : 2);
  });
  let result;
  if (path !== "later worker") {
    const db = openSqliteD1(site.file);
    try {
      result = await reconcileVideoPurchase(db as unknown as D1Database, scope,
        ownerBudgetKey(grant, "pin_adds").scope, site.vault, site.lease, send);
    } finally { db.close(); }
  }
  const { pins } = await site.start();
  try {
    media.service.ports.video!.pin = req => pins.video(req, config, grant, async () => assert.fail("another purchase"));
    await media.service.process(item.id);
    const purchase = await pins.journal(id);
    changeDb(site.file, db => {
      const holds = db.prepare("SELECT status,actual FROM spending_reservations WHERE reservation_id IN (?,?,?)")
        .all(id, id + ":adds", id + ":bytes");
      assert.deepEqual(holds.map(r => [r.status, r.actual]), Array(3).fill(["reserved", null]));
    });
    if (path !== "later worker") assert.deepEqual(result, { state: snapshot ? "pending" : "shared_root" });
    assert.equal((await media.repository.get(item.id)).state, "publishing");
    assert.equal(await pins.journal(videoId("manifest", post.postId)), null);
    assert.equal(purchase?.state, "uncertain");
    assert.equal(posts.broadcasts(), 0);
    assert.deepEqual(uploads, [post.video.uri.slice(7), post.video.uri.slice(7)]);
  } finally { await pins.close(); }
});

test("pending hide retries completed removals after placement without listing deleted files", async t => {
  const { actor, config, media, posts, grant, original, journal, objects, removed } = await publishingSite(t, "hide");
  const item = await media.ready({ purpose: "public-feed", publicConsent: true, publicationConsent: "pirate.public-video/1" });
  posts.mine();
  await media.service.process(item.id);
  assert.equal((await media.repository.get(item.id)).state, "ready");
  const sweep = async (pins: typeof original, action: () => Promise<unknown>) => {
    const outcomes: unknown[] = [];
    media.service.ports.video!.pin = async req => {
      if (outcomes.length === 2) return new Response(null, { status: 503 });
      const reply = await pins.video(req, config, grant, async () => assert.fail("unexpected purchase"));
      outcomes.push(await reply.clone().json());
      return reply;
    };
    await action();
    return outcomes;
  };
  try {
    assert.deepEqual(await sweep(original, () => media.service.withdraw(item.id, actor)), [{ removed: true }, { removed: true }]);
  } finally { await original.close(); }
  const pending = await media.repository.get(item.id);
  assert.equal(pending.erasePending, true);
  assert.equal(pending.videoPost!.removed, undefined);
  assert.equal(removed.length, 2);
  assert.equal(objects.size, 0);
  const { folder } = await smallSite(t);
  changeDb(join(folder, mediaDb), db => videoRows(db, "withdrawn", pending.videoPost!));
  await put(folder, { [videoJournal]: await readFile(journal) });
  const site = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
  const inventory = () => changeDb(site.file, db => assert.equal(db.prepare("SELECT files FROM kept_storage_count").get()?.files, 0));
  inventory();
  const { pins } = await site.start();
  try {
    const replay = await sweep(pins, () => media.service.recover());
    inventory();
    assert.deepEqual(replay, [{ removed: true }, { removed: true }]);
  } finally { await pins.close(); }
  site.checkIdle();
  assert.equal(posts.broadcasts(), 1);
});

for (const [operator, orphan] of [[false, ""], [true, ""], [false, "unrelated"], [true, "shared"], [true, "lost row"]] as const)
for (const reply of ["lost", operator ? "newline" : "ack"] as const)
  test(`publishing after a lost manifest reply or interrupted read and a return, operator readback=${operator}${orphan && ", damaged orphan=" + orphan}, response=${reply}`, async t => {
    const { ownerBudgetKey } = await import("../packages/release/owner-grant.ts");
    const { reconcileVideoPurchase } = await import("../deploy/linux/reconcile-video-purchase.ts");
    const { config, media, posts, grant, original, journal, objects, uploads, send, connect, faults } = await publishingSite(t, "manifest", reply);
    const item = await media.ready({ purpose: "public-feed", publicConsent: true, publicationConsent: "pirate.public-video/1" });
    const video = videoId("video", item.videoPost!.postId);
    const preceding = await original.journal(video);
    assert.equal(preceding?.state, "confirmed");
    faults.damaged = "";
    await original.close();
    assert.equal(item.state, "publishing");
    const post = item.videoPost!;
    assert.equal(post.operation, undefined);
    const expected = [post.video.uri.slice(7), post.manifest.uri.slice(7)];
    assert.deepEqual(uploads, expected);
    const { folder } = await smallSite(t);
    const rendition = await publishingRendition(folder, media.source, post.video, item.renditionKey);
    changeDb(join(folder, mediaDb), db => videoRows(db, "publishing", post, rendition));
    const copy = async (file: string) => {
      await put(folder, { [videoJournal]: await readFile(file) });
      return copyAndOpen(folder, roomy, undefined, await mkdtemp(join(folder, "copy-")));
    };
    if (orphan) changeDb(journal, db => {
      const file = orphan === "unrelated" ? otherAudio : post.manifest;
      db.prepare("INSERT INTO funded_pins VALUES('broken','r','g','{','confirmed',NULL,?,2)")
        .run(canonical({ ...file, retained: true, verifiedAt: 1, gateway: publicGateways[0] }));
      db.prepare("INSERT INTO funded_pins VALUES('broken-result','r','g',?,'confirmed',NULL,'{',2)")
        .run(canonical(otherAudio));
    });
    const first = await copy(journal);
    assert.deepEqual(first.done.notComplete.map(row => row.object), [videoJournal]);
    assert.match(first.done.notComplete[0].reason, /manifest/);
    let site = await returnedVideo(t, first.opened, false, send);
    if (orphan) assert.match(site.placed.storageWarning ?? "", /unknown.*deletion disabled/i);
    await connect(site.vault);
    const scope = videoPinScope(config, post.postId, "manifest"), id = hashJson(scope);
    const shared = orphan === "shared" || orphan === "lost row";
    const pending = shared || reply === "lost";
    const check = interruptedPurchase(journal, id, expected[1]!, reply, post.manifest.byteLength);
    assert(!faults.retrieved.has(expected[1]!));
    check(site.file);
    if (operator) {
      const db = openSqliteD1(site.file);
      try {
        assert.deepEqual(await reconcileVideoPurchase(db as unknown as D1Database, scope,
          ownerBudgetKey(grant, "pin_adds").scope, site.vault, site.lease, send), { state: shared ? "shared_root" : pending ? "pending" : "confirmed" });
      } finally { db.close(); }
      check(site.file, !pending);
      if (!pending) assert(faults.retrieved.has(expected[1]!));
      if (orphan === "lost row") changeDb(site.file, db =>
        assert.equal(db.prepare("DELETE FROM funded_pins WHERE operation_id='broken'").run().changes, 1));
      site = await returnedVideo(t, (await copy(site.file)).opened, false, send);
      await connect(site.vault);
    } else {
      const opened = (await copy(site.file)).opened;
      for (const sql of [
        "DELETE FROM pin_credentials WHERE operation_id=?",
        "UPDATE pin_storage_buckets SET bucket='different-files' WHERE operation_id=?",
        "UPDATE funded_pins SET request_hash='changed' WHERE operation_id=?",
        "DELETE FROM funded_pins WHERE operation_id=?",
      ]) {
        const changed = await returnedVideo(t, opened);
        changeDb(changed.file, db => db.prepare(sql).run(id));
        const { pins } = await changed.start();
        try {
          const req = await videoPinRequest(config, publisher, post.postId, "manifest", post.manifest, objects.get(expected[1]!)!);
          await assert.rejects(pins.video(req, config, grant, async () => assert.fail("another purchase")), /video_pin_outcome_unknown/);
        } finally { await pins.close(); }
        changed.checkIdle();
      }
      site = await returnedVideo(t, opened, false, send);
      await connect(site.vault);
    }
    check(site.file, operator && !pending);
    const { pins } = await site.start();
    try {
      media.service.ports.video!.pin = req => pins.video(req, config, grant, async () => assert.fail("another purchase"));
      if (!operator) {
        faults.damaged = expected[1]!;
        await media.service.process(item.id);
        assert.equal(posts.broadcasts(), 0);
        assert.equal((await pins.journal(id))?.state, "uncertain");
        check(site.file);
        faults.damaged = "";
      }
      if (pending) {
        for (let replay = 0; replay < 2; replay++) {
          await media.service.process(item.id);
          check(site.file);
          assert.equal(posts.broadcasts(), 0);
          assert.equal((await pins.journal(id))?.state, "uncertain");
          assert.deepEqual(await pins.journal(video), preceding);
          const saved = await media.repository.get(item.id);
          assert.equal(saved.state, "publishing");
          assert.equal(saved.videoPost?.operation, undefined);
          assert.deepEqual(uploads, expected);
          assert.equal(objects.size, 2);
        }
        return;
      }
      await media.service.process(item.id);
      assert(faults.retrieved.has(expected[1]!));
      check(site.file, true);
      assert.equal(posts.broadcasts(), 1);
      posts.mine();
      await media.service.process(item.id);
      assert.equal((await media.repository.get(item.id)).state, "ready");
      assert.equal(posts.broadcasts(), 1);
      assert.deepEqual(await pins.journal(video), preceding);
      check(site.file, true);
      assert.equal((await pins.journal(id))?.state, "confirmed");
      await kept(pins.video(await videoPinRequest(config, publisher, post.postId, "manifest", post.manifest), config, grant, async () => {}));
      assert.deepEqual(uploads, expected);
      assert.equal(objects.size, 2);
    } finally { await pins.close(); }
  });

for (const loss of ["none", "legacy", "video marker"])
test(`a second return after a mixed withdrawal, loss=${loss}`, async t => {
  const { folder } = await smallSite(t);
  changeDb(join(folder, mediaDb), db => videoRows(db, "ready", published));
  await storedVideo(folder, "complete");
  const postId = h("9"), video = Buffer.from("fixture video"), page = Buffer.from("another page");
  const post = { ...published, postId, manifest: await preparePin(page, "application/json") };
  const roots = new Set([published.video.uri.slice(7), published.manifest.uri.slice(7)]);
  const removed: string[] = [];
  const first = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened, false, async request => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, roots);
    if (url.pathname === "/api/v0/pin/rm") {
      const cid = url.searchParams.get("arg")!;
      removed.push(cid);
      roots.delete(cid);
      return Response.json({ Pins: [cid] });
    }
    if (url.pathname === "/api/v0/add") {
      const file = (await request.formData()).get("file") as File;
      const cid = (await preparePin(new Uint8Array(await file.arrayBuffer()), "application/json")).uri.slice(7);
      roots.add(cid);
      return Response.json({ Hash: cid });
    }
    assert.equal(request.method, "GET");
    return new Response(Uint8Array.from(url.pathname.endsWith(post.video.uri.slice(7)) ? video : page));
  });
  const token = Buffer.from("fixture:offline:media-files").toString("base64");
  assert.equal((await first.vault.checkAndSave({ token, baseGeneration: null, requestId: "a".repeat(32) })).state, "saved");
  const { pins, request } = await first.start();
  const now = Math.floor(Date.now() / 1000), grant = { ...returnGrant, validFrom: now - 60, expiresAt: now + 3600 };
  try {
    for (const role of ["video", "manifest"] as const) {
      const req = await videoPinRequest(returnConfig, publisher, postId, role, post[role], role === "video" ? video : page);
      assert.deepEqual(await (await pins.video(req, returnConfig, grant, async () => {})).json(), { retained: post[role] });
    }
    await kept(request(postId, "video"));
    const remove = await videoPinRequest(returnConfig, publisher, postId, "manifest", post.manifest);
    assert.deepEqual(await (await pins.video(remove, returnConfig, grant, async () => {})).json(), { removed: true });
    assert.deepEqual(removed, [post.manifest.uri.slice(7)]);
  } finally { await pins.close(); }
  changeDb(join(folder, mediaDb), db => db.prepare("INSERT INTO community_media VALUES('withdrawn','public-feed',1,1,?)")
    .run(JSON.stringify({ videoPost: { ...post, kept: "community_return", hiddenBefore: 1 } })));
  if (loss === "legacy") changeDb(first.file, db => db.exec("DROP TABLE IF EXISTS video_pin_removed"));
  if (loss === "video marker") changeDb(first.file, db => {
    assert.equal(db.prepare("DELETE FROM pin_removals_impossible WHERE operation_id=?").run(videoId("video", postId)).changes, 1);
    assert.equal(db.prepare("SELECT intent FROM video_pin_removed WHERE operation_id=?").get(videoId("manifest", postId))?.intent,
      canonical(post.manifest));
  });
  await put(folder, { [videoJournal]: await readFile(first.file), "state/returned/placed.json": JSON.stringify(first.placed) });
  const next = await copyAndOpen(folder, roomy, undefined, await mkdtemp(join(folder, "second-")));
  const site = await returnedVideo(t, next.opened);
  if (loss === "legacy") {
    changeDb(site.file, db => {
      assert.equal(db.prepare("SELECT files FROM kept_storage_count").get()?.files, "unknown");
      assert.deepEqual(db.prepare("SELECT uri FROM kept_storage ORDER BY uri").all().map(r => r.uri),
        [post.video.uri, post.manifest.uri].sort());
    });
    assert.match(site.placed.storageWarning ?? "", /deletion disabled/i);
    site.checkIdle();
    return;
  }
  if (loss === "video marker") assert.match(site.placed.storageWarning ?? "", /unknown.*deletion disabled/i);
  else assert.equal(site.placed.storageWarning, undefined);
  changeDb(site.file, db => {
    assert.deepEqual(db.prepare("SELECT source,uri,withdrawn FROM kept_storage").all().map(r => [r.source,r.uri,r.withdrawn]),
      [[postId, post.video.uri, 1]]);
    assert.equal(db.prepare("SELECT files FROM kept_storage_count").get()?.files, loss === "video marker" ? "unknown" : 1);
  });
  assert.deepEqual(await offlineRemovals(site), [1, 0, 1]);
  const replay = await site.start();
  try {
    await kept(replay.request(postId, "video"));
    const remove = await videoPinRequest(returnConfig, publisher, postId, "manifest", post.manifest);
    assert.deepEqual(await (await replay.pins.video(remove, returnConfig, grant, async () => {})).json(), { removed: true });
    if (loss === "video marker") {
      const unrelated = await videoPinRequest(returnConfig, publisher, h("7"), "video", otherAudio);
      await kept(replay.pins.video(unrelated, returnConfig, grant, async () => {}));
    }
  } finally { await replay.pins.close(); }
  site.checkIdle();
});

for (const loss of ["journal", "kept table", "kept rows", "single marker"])
  test(`finished withdrawals are listed immediately after losing the ${loss}`, async t => {
    const { folder } = await smallSite(t);
    changeDb(join(folder, mediaDb), db => videoRows(db, "ready", published));
    await storedVideo(folder, "complete");
    const first = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
    const { request, pins } = await first.start();
    try {
      for (const role of ["video", "manifest"] as const) await kept(request(published.postId, role));
    } finally { await pins.close(); }
    changeDb(join(folder, mediaDb), db => {
      db.exec(`UPDATE community_media SET state='withdrawn',body=json_set(body,'$.videoPost.kept','community_return','$.videoPost.hiddenBefore',1)`);
      if (loss === "single marker") return;
      const add = db.prepare("INSERT INTO community_media VALUES(?,'public-feed',1,1,?)");
      add.run("expired", JSON.stringify({ videoPost: { ...published, postId: h("8"), kept: "community_return" } }));
      add.run("withdrawn", JSON.stringify({ videoPost: { ...published, postId: h("9"), removed: true } }));
    });
    await put(folder, { "state/returned/placed.json": JSON.stringify(first.placed) });
    if (loss === "journal") await rm(join(folder, videoJournal));
    else {
      if (loss === "single marker") changeDb(first.file, db =>
        assert.equal(db.prepare("DELETE FROM pin_removals_impossible WHERE operation_id=?").run(videoId("manifest")).changes, 1));
      else changeDb(first.file, db => db.exec(loss === "kept table" ? "DROP TABLE pin_removals_impossible" : "DELETE FROM pin_removals_impossible"));
      await put(folder, { [videoJournal]: await readFile(first.file) });
    }
    const next = await copyAndOpen(folder, roomy, undefined, await mkdtemp(join(folder, "second-")));
    const site = await returnedVideo(t, next.opened);
    changeDb(site.file, db => {
      assert.deepEqual(db.prepare("SELECT source,uri,withdrawn FROM kept_storage").all().map(r => [r.source,r.uri,r.withdrawn]),
        (loss === "single marker" ? [published.postId] : [published.postId, h("8")]).flatMap(source => [published.manifest.uri, published.video.uri].sort()
          .map(uri => [source, uri, Number(source === published.postId)])));
      assert.equal(db.prepare("SELECT files FROM kept_storage_count").get()?.files, "unknown");
    });
    assert.match(site.placed.storageWarning ?? "", /deletion disabled/i);
    site.checkIdle();
  });

for (const prior of [true, false])
  test(`damaged confirmed orphan is excluded from storage evidence, prior complete copy=${prior}`, async t => {
    const { folder } = await smallSite(t);
    changeDb(join(folder, mediaDb), db => videoRows(db, "ready", published));
    await storedVideo(folder, "complete");
    const damage = (root: string) => changeDb(join(root, videoJournal), db => {
      db.exec(`CREATE TABLE pin_storage_buckets(operation_id TEXT PRIMARY KEY,bucket TEXT);
        INSERT INTO pin_storage_buckets SELECT operation_id,'media-files' FROM funded_pins;
        INSERT INTO pin_storage_buckets VALUES('broken','wrong-files');
        INSERT INTO pin_credentials VALUES('broken',2)`);
      db.prepare("INSERT INTO funded_pins VALUES('broken','r','g','{','confirmed',NULL,?,2)")
        .run(canonical({ ...otherAudio, retained: true, verifiedAt: 1, gateway: publicGateways[0] }));
    });
    if (!prior) damage(folder);
    const { opened, done } = await copyAndOpen(folder, roomy);
    if (prior) {
      assert.deepEqual(done.notComplete, []);
      damage(opened);
    } else {
      assert.deepEqual(done.notComplete.map(row => row.object), [videoJournal]);
      assert(!existsSync(join(folder, "state", LAST_COMPLETE_COPY)));
    }
    const site = await returnedVideo(t, opened);
    assert.match(site.placed.storageWarning ?? "", /incomplete.*unknown.*deletion disabled/i);
    const tokens = JSON.parse(await readFile(join(site.stateRoot, "community-media-vault/returned-tokens.json"), "utf8"));
    assert.equal(tokens.bucket, "media-files");
    assert.deepEqual(tokens.roots.sort(), [published.video.uri.slice(7), published.manifest.uri.slice(7)].sort());
    changeDb(site.file, db => {
      assert.equal(db.prepare("SELECT files FROM kept_storage_count").get()?.files, "unknown");
      assert(db.prepare("SELECT 1 FROM pin_returned_files WHERE uri=?").get(otherAudio.uri));
    });
    const { request, pins } = await site.start();
    try { await kept(request(h("9"), "video")); } finally { await pins.close(); }
    site.checkIdle();
  });

test("an unreadable purchase keeps even unknown addresses and reports an incomplete inventory", async t => {
  const { folder } = await smallSite(t);
  changeDb(join(folder, mediaDb), db => videoRows(db, "ready", published));
  await storedVideo(folder, "complete");
  changeDb(join(folder, videoJournal), db => db.exec("INSERT INTO funded_pins VALUES('broken','r','g','{}','prepared',NULL,NULL,1)"));
  const site = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
  assert.match(site.placed.storageWarning ?? "", /incomplete.*unknown.*deletion disabled/i);
  const { pins } = await site.start();
  try {
    const request = await videoPinRequest(returnConfig, publisher, h("9"), "video", otherAudio);
    await kept(pins.video(request, returnConfig, returnGrant, async () => {}));
  } finally { await pins.close(); }
  site.checkIdle();
  changeDb(site.file, db => assert.equal(db.prepare("SELECT files FROM kept_storage_count").get()?.files, "unknown"));
});

test("a return remembers a video before it has any purchase or intent and a song before progress", async t => {
  const { folder } = await smallSite(t);
  const mediaId = "waiting";
  const postId = hashJson({ schema: "pirate.video-id/1", communityId: returnConfig.communityId, mediaId });
  changeDb(join(folder, mediaDb), db => {
    videoRows(db, "queued", {});
    db.prepare("UPDATE community_media SET body=?").run(canonical({ id: mediaId, communityId: returnConfig.communityId }));
    db.exec("CREATE TABLE publication_jobs(job_id TEXT,phase TEXT,authority_json TEXT,progress_json TEXT)");
    const ownerScope = `owner:${returnGrant.communityId}:${returnGrant.ownerWallet}:${returnGrant.policy.version}`;
    db.prepare("INSERT INTO publication_jobs VALUES(?,'catalog_reserve',?,'{}')")
      .run(songJob, canonical({ execution: { pinOrigin: returnConfig.app.origin, ownerScope } }));
  });
  await storedVideo(folder, "empty replacement");
  const site = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
  changeDb(site.file, db => songPurchase(db, songKey, "audio"));
  const { pins, request, removeSong } = await site.start();
  try {
    await kept(request(postId, "video"));
    await kept(removeSong());
  } finally { await pins.close(); }
  site.checkIdle();
  changeDb(site.file, db => assert.deepEqual(db.prepare("SELECT DISTINCT uri FROM kept_storage ORDER BY uri").all().map(r => r.uri),
    [published.video.uri, otherAudio.uri].sort()));
});

test("published video protection survives losing all purchase doubts", async t => {
  const { first } = await disputedPost(t, "missing video", true);
  changeDb(first.file, db => db.exec("DELETE FROM pin_returned_doubt"));
  for (let attempt = 0; attempt < 2; attempt++) {
    const { pins, removeSong } = await first.start();
    try { await kept(removeSong()); }
    finally { await pins.close(); }
    first.checkIdle();
  }
  changeDb(first.file, db => assert.equal(db.prepare("SELECT completed FROM video_pin_removals WHERE operation_id=?").get(songId)?.completed, 1));
});

test("published video withdrawal reports the original address even when a replacement bucket answers", async t => {
  const { first } = await disputedPost(t, "other intent");
  const { pins, request } = await first.start();
  try {
    await kept(request(published.postId, "video"));
    const saved = await first.replace();
    await kept(request(published.postId, "video"));
    assert.equal(saved.state, "saved");
    assert.deepEqual(saved.notRemoved, [published.video.uri]);
  } finally { await pins.close(); }
  assert.deepEqual(await offlineRemovals(first), [1, 0, 0]);
});

// Ways to fail: placement makes the removal records before this server has bought a file,
// and the first key cannot be saved; the owner does not read which files stay; a removal
// of an unknown file, or a journal that lost its purchases, passes for a new one.
for (const keeps of [false, true])
  test(`the first storage key after a return needs no purchase here, ${keeps ? "with" : "without"} kept files`, async t => {
    const { folder, database } = await smallSite(t);
    await database("state/wizard/web2-configuration-pins/configuration-pins.sqlite",
      `CREATE TABLE setup_pins(operation_id TEXT,uri TEXT,generation INTEGER,state TEXT,created_at INTEGER);
      INSERT INTO setup_pins VALUES('rev1','ipfs://bafyrev1',1,'confirmed',1)`);
    if (keeps) changeDb(join(folder, mediaDb), db =>
      videoRows(db, "withdrawn", { ...published, kept: "community_return", hiddenBefore: 1 }));
    const site = await returnedVideo(t, (await copyAndOpen(folder, roomy)).opened);
    const forget = "DELETE FROM video_pin_removals WHERE operation_id='unknown'";
    for (const [damage, repair] of [
      ["INSERT INTO video_pin_removals VALUES('unknown',0)", forget],
      ["INSERT INTO video_pin_removals VALUES('unknown',2)", forget],
      ["CREATE TABLE pin_credentials(operation_id TEXT PRIMARY KEY,generation INTEGER)", "DROP TABLE pin_credentials"],
      ["DELETE FROM pin_returned_files WHERE operation_id='!'",
        "INSERT INTO pin_returned_files(operation_id,uri,source,role) VALUES('!','','','')"],
    ] as const) {
      changeDb(site.file, db => db.exec(damage));
      await assert.rejects(site.replace(), Error, damage);
      assert.equal(await site.vault.activeGeneration(), null, damage);
      changeDb(site.file, db => db.exec(repair));
    }
    // Saved once each damage is undone, so nothing else refused it.
    const saved = await site.replace();
    assert.equal(saved.state, "saved");
    assert.deepEqual([...saved.notRemoved ?? []].sort(), keeps ? [published.video.uri, published.manifest.uri].sort() : []);
  });

// Way to fail: the site wrote into its new index by itself, so the index is not empty
// and the copy says that nothing is missing. This is its own test, because an older
// program already fails the one above at another place.
test("an index that the site has made anew and filled does not hide the songs that are gone", async t => {
  const { folder, database, notComplete } = await smallSite(t);
  await database("state/data/db/one.sqlite", `CREATE TABLE media_submissions(object_key TEXT,upload_state TEXT,audio_bytes INTEGER,object_etag TEXT,audio_sha256 TEXT); INSERT INTO media_submissions VALUES('song/a','sealed',4,NULL,'${hashText("song")}'); ${recordSchema}`);
  await database("state/data/objects/miniflare-R2BucketObject/index.sqlite",
    "CREATE TABLE _mf_objects(blob_id TEXT,key TEXT,size INTEGER,etag TEXT); INSERT INTO _mf_objects(blob_id,key,size) VALUES('0b','public-checked-state/v1/c.json',2)");
  await put(folder, { "state/data/objects/media/blobs/0b": "{}" });
  assert.deepEqual(await notComplete(), [{ object: "song/a", reason: "the site's index of media does not name it" }]);
});

// Ways to fail: a key that setup will refuse goes into a copy that is called good, and
// the older copies are deleted; the right key of another account passes; damaged
// identities blame a good key; the answer shows the key; an issuer's key that is damaged,
// or of another issuer, passes because it is there.
test("no copy with a key that a return would refuse", async t => {
  const { folder, notComplete } = await smallSite(t);
  await put(folder, { "state/inputs/readback.key": "a".repeat(64) });
  assert.deepEqual(await notComplete(), []);
  const operator = siteKeys["state/inputs/operator.hex"]!, record = "setup/public/identities.json";
  const issuerKey = "keys/issuer/issuer-ed25519.pkcs8.der", issuerRecord = "keys/issuer/issuer-public.json", bent = Buffer.from(KEPT[issuerKey]!);
  bent[bent.length - 1]! ^= 1;
  for (const [path, text, code] of [
    ["keys/roles/channel.bin", ""], ["keys/roles/media.bin", "short"], ["keys/roles/speech.bin", "x".repeat(33)],
    ["keys/roles/publisher.bin", "x".repeat(32)], ["state/inputs/readback.key", "a".repeat(63)],
    ["state/inputs/publisher.hex", operator], ["state/inputs/operator.hex", operator + "\n"],
    ["state/inputs/operator.hex", operator.toUpperCase()], ["state/inputs/live-feed.hex", "0x" + "0".repeat(64)],
    [record, "{}", "copy_record_damaged"], [record, IDENTITIES.slice(0, -5), "copy_record_damaged"],
    [issuerKey, ""], [issuerKey, "issuer-key"], [issuerKey, bent], [issuerKey, siteIssuer()[issuerKey]],
    [issuerRecord, "{}", "copy_record_damaged"], [issuerRecord, "{", "copy_record_damaged"],
  ] as [string, string | Buffer, string?][]) {
    await put(folder, { [path]: text });
    await assert.rejects(notComplete(), (error: Error & { detail?: unknown }) => {
      assert.deepEqual([error.message, error.detail], [code ?? "copy_key_damaged", { path }]);
      return true;
    });
    await put(folder, { [path]: KEPT[path] ?? "a".repeat(64) });
  }
  assert.deepEqual(await notComplete(), []);
});

// Ways to fail: a return stops at the registration of a copy that is called good, and the older
// copies are deleted; the copy is refused, though its databases and keys are whole.
test("a copy names a registration record that a return cannot read", async t => {
  const { folder, notComplete } = await smallSite(t), object = "state/wizard/web2-wizard-original.json";
  for (const text of ["", "{}", REGISTERED.slice(0, -5), REGISTERED.replace("consumed", "prepared")]) {
    await put(folder, { [object]: text });
    assert.deepEqual(await notComplete(), [{ object, reason: "it is damaged or names no finished registration, and a return stops without one" }], text);
  }
  await put(folder, { [object]: REGISTERED });
  assert.deepEqual(await notComplete(), []);
});

// A copy can lose the Wizard's only return evidence, accept a different approval,
// or treat a template, an unfinished request or publishing alone as applied practice.
async function practiceCopyRecords(start = 1_800_000_000) {
  const { web2ActivationProposal } = await import("../apps/community-wizard/server/web2-activation-setup.ts");
  const { record: { body: plan } } = await web2NativeOriginal(INSTALLATION.originalJson);
  const { communityId, directory } = plan.draft.configuration, learningRecords = a("7"), danceVerdicts = a("8");
  const { sidecar } = await web2ActivationProposal(plan.draft, { communityId, directoryAddress: directory,
    learningRecords, danceVerdicts }, start);
  const template = { schema: "pirate.web2-private-practice-policy/1", dance: { policy: { configurationRevision: 2 },
    source: { domain: { communityId, verifier: danceVerdicts }, pin: { learningRecords, directory } } } };
  const live = { ...sidecar, transactionHash: h("a"), confirmedOnChain: true, live: true, restartElapsedMs: 100 };
  const activation = { schema: "pirate.web2-private-practice-activation/1", installationId: SITE, planId: plan.planId,
    generation: plan.generation, draftDigest: hashJson(plan.draft), communityId, configurationRevision: 2,
    configurationUri: live.configurationUri, configurationSha256: live.configurationSha256,
    activationTransactionHash: live.transactionHash, learningRecords, danceVerdicts,
    danceOwnerContextExpiresAtSeconds: live.expiresAtSeconds, privatePractice: template, privatePracticeDigest: hashJson(template) };
  const applied = { schema: "pirate.web2-private-practice-activation-applied/1", planId: plan.planId,
    planDigest: canonicalDigest(plan), activationDigest: canonicalDigest(activation), configurationRevision: 2,
    activationTransactionHash: live.transactionHash, learningRecords, danceVerdicts,
    danceOwnerContextExpiresAtSeconds: live.expiresAtSeconds, restartElapsedMs: live.restartElapsedMs,
    containers: [{ key: "app", id: "a".repeat(64), startedAt: "2026-12-01T00:00:00Z" }] };
  return { sidecar, live, applied, template, signed: canonical(signRecord(activation, TRUST, ISSUER[ISSUER_KEY])),
    backend: canonical({ bindingPolicy: signRecord({ ...RUNTIME, privatePracticeTemplate: template }, TRUST, ISSUER[ISSUER_KEY]) }) };
}

const practiceSidecar = "state/wizard/web2-activation-sidecar.json";
const practiceReceipt = "state/plans/web2-private-practice-activation-applied.json";
const practiceAdmission = "state/admission/web2-private-practice-activation.json";
const practiceLine = (value: object) => canonical(value) + "\n";

test("a reopened copy needs the Wizard approval after practice activation", async t => {
  const { folder, notComplete } = await smallSite(t), copy = await archiveChecks(folder);
  const { sidecar, live, applied, signed, backend, publishing, admission, publishingText, activation, practice,
    original: published } = await practiceRestartRecords();
  const missing = [{ object: practiceSidecar, reason: "the Wizard approval for the existing practice activation is missing from the copy" }];
  await put(folder, { [BACKEND]: backend, [practiceReceipt]: canonical(applied) });
  const lost = await copy();
  assert.deepEqual(lost.problems, [practiceSidecar]);
  assert.equal(await readFile(join(lost.opened, practiceReceipt), "utf8"), canonical(applied));
  assert(!existsSync(join(lost.opened, practiceSidecar)));
  assert.deepEqual(await notComplete(), missing);
  await put(folder, { [practiceSidecar]: canonical({ ...live, transactionHash: h("b") }) });
  assert.deepEqual(await notComplete(), [{ object: practiceSidecar,
    reason: "the Wizard approval is unreadable or does not match the existing practice activation" }]);
  await rm(join(folder, practiceSidecar));
  await rm(join(folder, practiceReceipt));
  assert.deepEqual(await notComplete(), [], "template alone");
  const intent = "state/plans/web2-private-practice-activation-restart.json";
  await put(folder, { [intent]: canonical({ schema: "pirate.web2-private-practice-activation-restart/1",
    planId: applied.planId, planDigest: applied.planDigest, activationDigest: applied.activationDigest,
    containers: applied.containers.map(row => ({ ...row, running: true })) }) });
  assert.deepEqual((await copy()).problems, [], "restart intent alone");
  await rm(join(folder, intent));
  await put(folder, { [practiceAdmission]: "" });
  const dormant = await copy();
  assert.deepEqual(dormant.problems, []);
  assert.equal((await stat(join(dormant.opened, practiceAdmission))).size, 0);
  await put(folder, { [publishing]: canonical(published) });
  assert.deepEqual(await notComplete(), [], "publishing alone");
  const paired = { ...published, privatePracticeActivationDigest: applied.activationDigest };
  for (const invalid of [{}, { ...published, planDigest: "e".repeat(64) }, { ...published, containers: [] },
    { ...published, privatePracticeDigest: applied.activationDigest }, { ...paired, activationDigest: null },
    { ...paired, privatePracticeActivationDigest: "" }, { ...paired, containers: [{}] }]) {
    await put(folder, { [publishing]: canonical(invalid) });
    assert.deepEqual((await copy()).problems, [publishing]);
  }
  await put(folder, { [publishing]: canonical(published) });
  const pending = { ...sidecar, activationPending: true, transactionHash: live.transactionHash };
  await put(folder, { [practiceSidecar]: canonical(pending) });
  assert.deepEqual(await notComplete(), [], "waiting for confirmation");
  await rm(join(folder, practiceSidecar));
  await put(folder, { [publishing]: canonical({ ...published, privatePracticeActivationDigest: applied.activationDigest }) });
  assert.deepEqual(await notComplete(), missing, "publishing also recorded practice");
  await rm(join(folder, practiceAdmission));
  await put(folder, { [practiceSidecar]: canonical(live) });
  assert.deepEqual((await copy()).problems, [], "only the paired receipt survives");
  const other = await practiceCopyRecords(live.validFromSeconds + 1);
  assert.notEqual(other.applied.activationDigest, applied.activationDigest);
  await put(folder, { [practiceSidecar]: canonical(other.live) });
  const changed = await copy();
  assert.deepEqual(changed.problems, [practiceSidecar], "same targets and transaction, different approved window");
  assert.equal(await readFile(join(changed.opened, practiceSidecar), "utf8"), canonical(other.live));
  await rm(join(folder, practiceSidecar));
  await rm(join(folder, publishing));
  await put(folder, { [practiceAdmission]: signed });
  assert.deepEqual(await notComplete(), missing, "signed activation before the restart receipt");
  await put(folder, { [practiceSidecar]: canonical({ ...pending, confirmedOnChain: true }) });
  assert.deepEqual(await notComplete(), [], "confirmed and waiting for restart");
  await put(folder, { [practiceReceipt]: canonical(applied), [practiceSidecar]: canonical(live) });
  assert.deepEqual((await copy()).problems, []);
  if (process.getuid && process.getuid() !== 0) {
    const path = join(folder, practiceSidecar);
    await chmod(path, 0);
    try { assert.deepEqual((await copy()).problems, [practiceSidecar]); }
    finally { await chmod(path, 0o600); }
  }
  for (const text of ["{", canonical(sidecar), canonical({ ...live, transactionHash: h("b") }),
    canonical({ ...live, validFromSeconds: live.validFromSeconds + 1 }),
    canonical({ ...live, commandHash: h("c") }), canonical({ ...live, batch: other.live.batch, requestDigest: other.live.requestDigest }),
    canonical({ ...live, communityId: h("c") }), canonical({ ...live, configurationSha256: h("d") }),
    canonical({ ...live, learningRecords: a("9") }), canonical({ ...live, expiresAtSeconds: live.expiresAtSeconds + 1 })]) {
    await put(folder, { [practiceSidecar]: text });
    const damaged = await copy();
    assert.deepEqual(damaged.problems, [practiceSidecar]);
    assert.equal(await readFile(join(damaged.opened, practiceSidecar), "utf8"), text);
  }
  await put(folder, { [practiceSidecar]: canonical(live), [practiceReceipt]: "{" });
  assert.deepEqual((await copy()).problems, [practiceReceipt]);
  await put(folder, { [practiceReceipt]: canonical({ ...applied, activationDigest: "f".repeat(64) }) });
  assert.deepEqual((await copy()).problems, [practiceReceipt]);
  await put(folder, { [practiceAdmission]: signed + "\n", [admission]: publishingText(activation),
    [practiceSidecar]: practiceLine(live), [practiceReceipt]: practiceLine(practice),
    [publishing]: practiceLine({ ...published, privatePracticeActivationDigest: "d".repeat(64) }) });
  assert.deepEqual((await copy()).problems, [publishing]);
  await rm(join(folder, publishing));
  await put(folder, { [practiceAdmission]: "{}" });
  assert.deepEqual((await copy()).problems, [practiceAdmission]);
  for (const publishingActivationDigest of ["", "a".repeat(64)]) {
    await put(folder, { [practiceAdmission]: signed + "\n", [publishing]: practiceLine(paired),
      [practiceReceipt]: practiceLine({ ...applied, publishingActivationDigest }) });
    assert.deepEqual((await copy()).problems, [practiceReceipt]);
  }
});

test("a second copy needs the returned template's approval before the host signs it again", async t => {
  const { sidecar, live, template, backend } = await practiceCopyRecords();
  const returned = await copyInstallation(live.configurationSha256.slice(2));
  const { folder } = await smallSite(t, returned), copy = await archiveChecks(folder);
  await put(folder, { [BACKEND]: canonical({ bindingPolicy: signRecord({ ...RUNTIME, privatePractice: template }, TRUST, ISSUER[ISSUER_KEY]) }) });
  assert.deepEqual((await copy()).problems, [], "static practice has no Wizard activation");
  await put(folder, { [BACKEND]: backend });
  const lost = await copy();
  assert.deepEqual(lost.problems, [practiceSidecar]);
  assert(!existsSync(join(lost.opened, practiceSidecar)));
  await put(folder, { [practiceAdmission]: "", [practiceSidecar]: canonical(sidecar) });
  assert.deepEqual((await copy()).problems, [], "the browser never reported the transaction");
  const pending = { ...live, live: false, confirmedOnChain: false, activationPending: true };
  await put(folder, { [practiceSidecar]: canonical(pending) });
  assert.deepEqual((await copy()).problems, [], "waiting for the Wizard to confirm again");
  await put(folder, { [practiceSidecar]: canonical({ ...pending, validFromSeconds: pending.validFromSeconds + 1 }) });
  assert.deepEqual((await copy()).problems, [practiceSidecar]);
  const other = await smallSite(t, await copyInstallation("f".repeat(64)));
  await put(other.folder, { [BACKEND]: backend, [practiceSidecar]: canonical(pending) });
  const otherCopy = await archiveChecks(other.folder);
  assert.deepEqual((await otherCopy()).problems, [practiceSidecar], "another signed configuration");
});

// Losing all four local records must not hide a signed change of revision.
// A different valid approval can have the same configuration but a different
// activation digest. An unrelated or damaged completion cannot attest it.
async function upgradedPracticeSite(t: TestContext, installation = INSTALLATION, priorPolicyDigest = "1".repeat(64)) {
  const { original, upgrade, originalDigest, upgradeDigest } = await web2NativeUpgrade(installation.upgradeJson, installation.originalJson);
  const { generation } = upgrade.record.body;
  const { folder } = await smallSite(t, installation);
  const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
  try { addUpgrade(db, installation, generation); db.exec(recordSchema); } finally { db.close(); }
  const { template, applied } = await practiceCopyRecords();
  const bindingPolicy = signRecord({ ...RUNTIME, generation, privatePracticeTemplate: template }, TRUST, ISSUER[ISSUER_KEY]);
  await put(folder, { [BACKEND]: canonical({ bindingPolicy }) });
  const completed = { schema: "pirate.web2-state-preserving-upgrade-completed/1", installationId: SITE, durableScope,
    originalDigest, originalPlanDigest: canonicalDigest(original.record.body), upgradeDigest, generation, previousGeneration: upgrade.previousGeneration,
    releaseSha256: upgrade.releaseSha256, previousReleaseSha256: upgrade.previousReleaseSha256,
    targetDigest: upgrade.record.body.targetDigest, successorPolicyDigest: canonicalDigest(bindingPolicy),
    priorPolicyDigest, successorBootstrapDigest: "2".repeat(64), controllerApprovalDigest: "3".repeat(64) };
  const publishingPin = { publishingActivationDigest: "b".repeat(64), priorPublishingReceiptSha256: "d".repeat(64),
    priorContainers: [{ ...applied.containers[0]!, id: "e".repeat(64) }], successorContainers: applied.containers };
  return { folder, copy: await archiveChecks(folder), completed, publishingPin };
}

const completedUpgrade = "state/plans/web2-upgrade-completed.json";

test("the signed successor alone can establish practice after all local evidence is lost", async t => {
  const { sidecar } = await practiceCopyRecords();
  for (const authorized of [false, true]) {
    const active = await copyInstallation(undefined, sidecar.configurationSha256.slice(2), authorized);
    const { folder, copy } = await upgradedPracticeSite(t, active);
    const lost = await copy();
    assert.deepEqual(lost.problems, [practiceSidecar]);
    for (const file of [practiceSidecar, practiceAdmission, practiceReceipt, completedUpgrade,
      "state/plans/web2-publishing-activation-applied.json"]) assert(!existsSync(join(lost.opened, file)));
    await put(folder, { [practiceSidecar]: canonical(sidecar) });
    assert.deepEqual((await copy()).problems, [], "no activation digest binds a transaction");
  }
  const other = await upgradedPracticeSite(t, await copyInstallation(undefined, "f".repeat(64)));
  await put(other.folder, { [practiceSidecar]: canonical(sidecar) });
  assert.deepEqual((await other.copy()).problems, [practiceSidecar], "wrong signed successor configuration");
});

test("only a matching completion can bind the activation window and transaction", async t => {
  const { live, applied } = await practiceCopyRecords();
  const site = await upgradedPracticeSite(t, await copyInstallation(undefined, live.configurationSha256.slice(2)));
  const { folder, copy, completed, publishingPin } = site;
  const activationPin = { ...publishingPin, privatePracticeActivationDigest: applied.activationDigest,
    priorPrivatePracticeReceiptSha256: "c".repeat(64), restartElapsedMs: 100 };
  const receipt = { ...completed, activationPin };
  await put(folder, { [completedUpgrade]: canonical(receipt), [practiceSidecar]: canonical(live) });
  assert.deepEqual((await copy()).problems, []);
  const other = await practiceCopyRecords(live.validFromSeconds + 1);
  assert.equal(other.live.configurationSha256, live.configurationSha256);
  for (const changed of [other.live, { ...live, transactionHash: h("b") }, { ...live, restartElapsedMs: 101 }]) {
    await put(folder, { [practiceSidecar]: canonical(changed) });
    assert.deepEqual((await copy()).problems, [practiceSidecar]);
  }
  await put(folder, { [practiceSidecar]: canonical(live) });
  for (const change of [{ installationId: "another" }, { activationPins: activationPin }, { originalDigest: "a".repeat(64) }, { generation: 3 },
    { originalPlanDigest: "b".repeat(64) }, { upgradeDigest: "a".repeat(64) }, { releaseSha256: "e".repeat(64) },
    { successorPolicyDigest: "c".repeat(64) }, { activationPin: {} }, { activationPin: { ...activationPin, successorContainers: [] } },
    { activationPin: { ...activationPin, privatePracticeActivationDigest: null } },
    { activationPin: { ...publishingPin, restartElapsedMs: 100 } }]) {
    const text = canonical({ ...receipt, ...change });
    await put(folder, { [completedUpgrade]: text });
    const rejected = await copy();
    assert.deepEqual(rejected.problems, [completedUpgrade]);
    assert.equal(await readFile(join(rejected.opened, completedUpgrade), "utf8"), text);
  }
  const paired = { ...applied, publishingActivationDigest: publishingPin.publishingActivationDigest };
  await put(folder, { [practiceReceipt]: canonical(paired), [completedUpgrade]: canonical({ ...completed,
    activationPin: { ...activationPin, privatePracticeActivationDigest: other.applied.activationDigest } }) });
  assert.deepEqual((await copy()).problems, [completedUpgrade]);
});

async function practiceRestartRecords() {
  const { sidecar, applied, live, signed, backend } = await practiceCopyRecords();
  const publishing = "state/plans/web2-publishing-activation-applied.json";
  const admission = "state/admission/web2-publishing-activation.json";
  const { record } = await web2NativeOriginal(INSTALLATION.originalJson), plan = record.body;
  const { selectionFor } = await import("../packages/release/managed-publishing-admission.ts");
  const { ownerAuthorizationTypedData } = await import("../packages/community/owner-authorization-typed-data.ts");
  const { web2PublishingActivationBodyFor } = await import("../packages/community/web2-publishing-activation.ts");
  const { configuration, deployment, enrollment } = plan.draft;
  const fixture = await renewalFixture(undefined, { publisher: configuration.publisher, attendedInstallationId: SITE });
  const registration = fixture.config("copy", 1_800_000_000, 1_800_003_600).registrations[0]!.body;
  const selection = selectionFor({ ...registration, scope: { ...registration.scope, controller: configuration.controller,
    deploymentDigest: hashJson(deployment), enrollmentId: enrollment.enrollmentId } });
  const { communityId, ownerWallet, policy, validFrom, expiresAt } = selection.grant;
  const authorization = { schema: "pirate.owner-publishing-authorization/2" as const, communityId, ownerWallet, policy, validFrom, expiresAt };
  const attachment = { schema: "pirate.web2-publishing-attachment/1" as const, selection,
    authorization: { authorization, signature: await fixture.controller.signTypedData(ownerAuthorizationTypedData(authorization, configuration)) },
    custodyBindingDigest: fixture.custodyBindingDigest };
  const activation = web2PublishingActivationBodyFor({ plan, attachment: { ...attachment, digest: hashJson(attachment) } });
  const rotation = { ...activation, managedProfileHash: h("e"), managedProfileGeneration: 2 };
  const original = { schema: "pirate.web2-publishing-activation-applied/1", planId: applied.planId,
    planDigest: applied.planDigest, activationDigest: canonicalDigest(activation), containers: applied.containers };
  const practice = { ...applied, publishingActivationDigest: original.activationDigest };
  const published = { ...original, privatePracticeActivationDigest: applied.activationDigest };
  const publishingText = (current: typeof activation | null) => current ? canonical(signRecord(current, TRUST, ISSUER[ISSUER_KEY])) + "\n" : "{}\n";
  return { record, sidecar, applied, live, signed, backend, publishing, admission, activation, rotation, original, practice, published, publishingText } as const;
}

// An older link can hide a lost later one. Different spellings can also hide
// equal starts, and a partial rollback can split the ordered set of containers.
for (const scheduled of [false, true])
test(`${scheduled ? "scheduled" : "manual"} copies check practice receipts after a restart`, { timeout: 120_000 }, async t => {
  const { applied, live, signed, backend, publishing, admission, activation, rotation, original, practice, published,
    publishingText } = await practiceRestartRecords();
  const app = applied.containers[0]!, worker = { ...app, key: "worker", id: "f".repeat(64) };
  const later = { ...app, startedAt: "2026-12-01T00:00:00.000000001Z" };
  const same = [{ ...app, startedAt: "2026-12-01T01:00:00.000+01:00" }];
  const rotated = { ...original, activationDigest: canonicalDigest(rotation), containers: [later] };
  const linkedRotation = { ...rotated, privatePracticeActivationDigest: applied.activationDigest };

  function scenario(label: string, pub: object | null, active: object | null, problem?: string,
    current: typeof activation | null = activation): CopyChanges[number] {
    const files: Record<string, string> = { [BACKEND]: backend };
    if (pub || active) files[practiceSidecar] = canonical(live) + "\n";
    if (pub && active) {
      files[practiceAdmission] = signed + "\n";
      files[admission] = publishingText(current);
    }
    if (pub) files[publishing] = canonical(pub) + "\n";
    if (active) files[practiceReceipt] = canonical(active) + "\n";
    const absent = [publishing, practiceReceipt, practiceAdmission, admission, practiceSidecar].filter(path => !(path in files));
    return [label, async folder => {
      for (const path of absent) await rm(join(folder, path), { force: true });
      await put(folder, files);
      return problem;
    }, async opened => {
      for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(opened, path), "utf8"), text, label);
      for (const path of absent) assert(!existsSync(join(opened, path)), label);
    }];
  }

  await checkCopies(t, scheduled, [
    scenario("dormant template", null, null),
    scenario("equivalent instants", published, { ...practice, containers: same }),
    scenario("equal starts need publishing link", original, { ...practice, containers: same }, publishing),
    scenario("equal starts need practice link", { ...published, containers: same }, applied, practiceReceipt),
    scenario("practice started last", original, { ...practice, containers: [later] }),
    scenario("missing later practice link", original, { ...applied, containers: [later] }, practiceReceipt),
    scenario("only older publishing links", published, { ...applied, containers: [later] }, practiceReceipt),
    scenario("publishing started last", { ...published, containers: [later] }, applied),
    scenario("missing later publishing link", { ...original, containers: [later] }, applied, publishing),
    scenario("only older practice links", { ...original, containers: [later] }, practice, publishing),
    scenario("later practice names another activation", original,
      { ...practice, publishingActivationDigest: rotated.activationDigest, containers: [later] }, practiceReceipt),
    scenario("later publishing names another activation",
      { ...published, privatePracticeActivationDigest: "d".repeat(64), containers: [later] }, applied, publishing),
    scenario("stale link after rotation", rotated, practice, publishing, rotation),
    scenario("rotation names practice", linkedRotation, practice, undefined, rotation),
    scenario("unverifiable publishing admission", published, practice, admission, null),
    scenario("receipts agree but publishing was superseded", published, practice, publishing, rotation),
    scenario("only one container restarted", { ...published, containers: [later, worker] },
      { ...applied, containers: [app, worker] }),
    scenario("mixed starts despite both links", { ...published, containers: [later, worker] },
      { ...practice, containers: [app, { ...worker, startedAt: later.startedAt }] }, publishing),
    scenario("partial rollback", { ...published, containers: [{ ...later, id: worker.id }] }, practice, publishing),
    scenario("return with practice alone", null, practice),
    scenario("return with publishing alone", published, null),
  ]);
});

// The restart pins both admissions before either write. A first publishing
// receipt can lose its practice link. Even after intent removal, confirmation
// can leave damaged bytes for upgrade. A live pair also needs confirmed approval.
type RestartEvidenceFiles = Record<string, string>;

async function buildPracticeRestartEvidence() {
  const { record, applied, live, signed, backend, publishing, admission, activation, rotation, original, practice, published,
    publishingText } = await practiceRestartRecords();
  const start = "state/plans/web2-start-intent.json", restart = "state/plans/web2-private-practice-activation-restart.json" as const;
  const line = practiceLine;
  const { planId, planDigest } = applied;
  const common = { [BACKEND]: backend, "state/plans/web2-original.json": line(record),
    [start]: line({ planId, planDigest, targetDigest: record.body.targetDigest, installationId: SITE }) };
  const dormant = { ...common, [practiceAdmission]: "", [admission]: "" };
  const only = { ...common, [admission]: publishingText(activation), [publishing]: line(original) };
  const linked = { ...common, [admission]: only[admission], [practiceAdmission]: signed + "\n", [publishing]: line(published) };
  const intent = { schema: "pirate.web2-private-practice-activation-restart/1", planId, planDigest,
    activationDigest: applied.activationDigest, publishingActivationDigest: original.activationDigest,
    containers: applied.containers.map(row => ({ ...row, running: true, startedAt: "2026-11-30T00:00:00Z" })) };
  const before = { ...common, [admission]: only[admission], [practiceAdmission]: linked[practiceAdmission],
    [restart]: line(intent), [practiceSidecar]: line({ ...live, live: false, activationPending: true, restartElapsedMs: null }) };
  const interrupted = { ...before, [publishing]: linked[publishing] };
  const settled = { ...linked, [practiceReceipt]: line(practice), [practiceSidecar]: line(live) };
  const pending = { ...settled, [practiceSidecar]: interrupted[practiceSidecar] };
  const reopened = { ...settled,
    [practiceSidecar]: line({ ...live, live: false, activationPending: true, confirmedOnChain: false }) };
  const app = applied.containers[0]!, worker = { ...app, key: "worker", id: "f".repeat(64) };
  const prior = intent.containers[0]!;
  const two = { ...interrupted, [restart]: line({ ...intent,
    containers: [{ ...prior, key: worker.key, id: worker.id }, prior] }),
    [publishing]: line({ ...published, containers: [app, worker] }) };

  function copy(label: string, files: RestartEvidenceFiles, problem?: string): CopyChanges[number] {
    const absent = [restart, publishing, practiceReceipt, admission, practiceAdmission, practiceSidecar].filter(path => !(path in files));
    return [label, async folder => {
      for (const path of absent) await rm(join(folder, path), { force: true });
      await put(folder, files);
      return problem;
    }, async opened => {
      for (const [path, text] of Object.entries(files))
        assert.deepEqual(await readFile(join(opened, path)), Buffer.from(text), path);
      for (const path of absent) assert(!existsSync(join(opened, path)), path);
    }];
  }
  // Each fault gets its own successful copy and marker, even if another case fails.
  function faultFor(t: TestContext, scheduled: boolean) {
    return (label: string, good: RestartEvidenceFiles, path: string, replacement: string | undefined, problem = path) =>
      t.test(label, { timeout: 60_000 }, child => {
        const changed = { ...good };
        assert(Object.hasOwn(good, path));
        assert.notEqual(good[path], replacement);
        if (replacement === undefined) delete changed[path];
        else changed[path] = replacement;
        return checkCopies(child, scheduled, [copy("unchanged control for " + label, good), copy(label, changed, problem)]);
      });
  }
  return { applied, live, signed, publishing, admission, rotation, original, practice, published, publishingText,
    restart, line, planId, planDigest, dormant, only, intent, before, interrupted, settled, pending, reopened,
    app, worker, prior, two, copy, faultFor };
}

let cachedPracticeRestartEvidence: ReturnType<typeof buildPracticeRestartEvidence> | undefined;
function practiceRestartEvidence() {
  return cachedPracticeRestartEvidence ??= buildPracticeRestartEvidence();
}

for (const scheduled of [false, true])
describe(`${scheduled ? "scheduled" : "manual"} copies retain practice restart evidence`, () => {
  test("valid setup stages", { timeout: 120_000 }, async t => {
    const { publishing, admission, original, practice, line, dormant, only, before, interrupted, pending, reopened,
      app, worker, prior, two, copy } = await practiceRestartEvidence();
    await checkCopies(t, scheduled, [
      copy("dormant empty slots", dormant),
      copy("retry parses the publishing admission as JSON", { ...interrupted, [admission]: only[admission].slice(0, -1) }),
      copy("both writes before restart intent removal", { ...interrupted, [practiceReceipt]: line(practice) }),
      copy("both receipts before the Wizard saves completion", pending),
      copy("reopened for confirmation", reopened),
      copy("publishing predates the intent", { ...before, [publishing]: line({ ...original,
        containers: [{ ...app, startedAt: "2026-11-29T00:00:00Z" }] }) }),
      copy("publishing at the intent start", { ...before, [publishing]: line({ ...original,
        containers: [{ ...app, startedAt: prior.startedAt }] }) }),
      copy("only one start advanced", { ...two, [publishing]: line({ ...original,
        containers: [app, { ...worker, startedAt: prior.startedAt }] }) }),
    ]);
  });

  test("before either receipt", { timeout: 120_000 }, async t => {
    const { applied, signed, admission, rotation, restart, line, planId, planDigest, intent, before,
      faultFor } = await practiceRestartEvidence();
    const fault = faultFor(t, scheduled);
    for (const path of [admission, practiceAdmission]) {
      await fault("before either receipt missing " + path, before, path, undefined);
      await fault("before either receipt with empty " + path, before, path, "");
    }
    await fault("before either receipt missing practice LF", before, practiceAdmission, signed);
    await fault("before either receipt with a different practice pin", before, restart,
      line({ ...intent, activationDigest: "f".repeat(64) }));
    await fault("before either receipt with a different publishing pin", before, restart,
      line({ ...intent, publishingActivationDigest: canonicalDigest(rotation) }));
    await fault("before either receipt missing the publishing pin", before, restart,
      line({ schema: intent.schema, planId, planDigest, activationDigest: applied.activationDigest, containers: intent.containers }));
  });

  test("interrupted restart links and pins", { timeout: 120_000 }, async t => {
    const { publishing, admission, rotation, original, published, restart, line, intent, interrupted,
      app, worker, prior, two, faultFor } = await practiceRestartEvidence();
    const fault = faultFor(t, scheduled);
    await fault("first publishing write lost the practice link", interrupted, publishing, line(original));
    await fault("both starts advanced without the link", two, publishing, line({ ...original, containers: [app, worker] }));
    await fault("first write and intent name different containers", interrupted, restart,
      line({ ...intent, containers: [{ ...prior, id: worker.id }] }));
    await fault("interrupted with stale publishing receipt", interrupted, publishing,
      line({ ...published, activationDigest: canonicalDigest(rotation) }));
    await fault("interrupted with unreadable publishing admission", interrupted, admission, "{\n");
    await fault("interrupted with a different publishing pin", interrupted, restart,
      line({ ...JSON.parse(interrupted[restart]), publishingActivationDigest: canonicalDigest(rotation) }));
  });

  test("interrupted restart admissions and line endings", { timeout: 120_000 }, async t => {
    const { publishing, admission, interrupted, faultFor } = await practiceRestartEvidence();
    const fault = faultFor(t, scheduled);
    for (const path of [publishing, practiceAdmission] as const) {
      const text = interrupted[path];
      assert(text.endsWith("\n"));
      await fault("interrupted missing final LF in " + path, interrupted, path, text.slice(0, -1));
    }
    for (const path of [admission, practiceAdmission]) {
      await fault("interrupted missing " + path, interrupted, path, undefined);
      await fault("interrupted with empty " + path, interrupted, path, "");
    }
  });

  test("pending and reopened confirmation", { timeout: 120_000 }, async t => {
    const { publishing, admission, pending, reopened, faultFor } = await practiceRestartEvidence();
    const fault = faultFor(t, scheduled);
    for (const [stage, files] of [["pending", pending], ["reopened", reopened]] as const) {
      await fault(stage + " missing publishing admission", files, admission, undefined);
      await fault(stage + " with empty publishing admission", files, admission, "");
      for (const path of [publishing, practiceAdmission] as const)
        await fault(stage + " missing final LF in " + path, files, path, files[path].slice(0, -1));
    }
  });

  test("live pair admissions and line endings", { timeout: 120_000 }, async t => {
    const { publishing, admission, settled, faultFor } = await practiceRestartEvidence();
    const fault = faultFor(t, scheduled);
    for (const path of [admission, practiceAdmission]) {
      await fault("live pair missing " + path, settled, path, undefined);
      await fault("live pair with empty " + path, settled, path, "");
    }
    for (const path of [publishing, practiceReceipt, practiceAdmission, practiceSidecar] as const) {
      const text = settled[path];
      assert(text.endsWith("\n"));
      await fault("live pair missing final LF in " + path, settled, path, text.slice(0, -1));
    }
  });

  test("live confirmation, envelopes and publishing alone", { timeout: 120_000 }, async t => {
    const { live, signed, publishing, admission, rotation, publishingText, line, only, settled,
      faultFor } = await practiceRestartEvidence();
    const fault = faultFor(t, scheduled);
    await fault("publishing alone after rotation", only, admission, publishingText(rotation), publishing);
    await fault("live without confirmation", settled, practiceSidecar, line({ ...live, confirmedOnChain: false }));
    await fault("live and still pending", settled, practiceSidecar, line({ ...live, activationPending: true }));
    await fault("neither live nor pending", settled, practiceSidecar, line({ ...live, live: false }));
    await fault("extra practice envelope field", settled, practiceAdmission, line({ ...JSON.parse(signed), extra: true }));
    await fault("publishing alone missing receipt LF", only, publishing, only[publishing].slice(0, -1));
  });

  test("publishing admission only needs JSON", { timeout: 60_000 }, async t => {
    const { admission, settled, copy } = await practiceRestartEvidence();
    await checkCopies(t, scheduled, [
      copy("live publishing admission without LF", { ...settled, [admission]: settled[admission].slice(0, -1) }),
    ]);
  });
});

// A rollback can replace publishing and stop before writing practice. Neither
// the activation digests nor the absence of a completion exposes the split.
test("a rollback to the original plan must leave compatible applied receipts", async t => {
  const { folder } = await smallSite(t), copy = await archiveChecks(folder);
  const { applied, live, signed, backend, publishing, admission, activation, rotation, original: publishingOnly,
    practice, published, publishingText } = await practiceRestartRecords();
  const records = { [BACKEND]: backend, [practiceAdmission]: signed + "\n", [admission]: publishingText(activation),
    [practiceSidecar]: practiceLine(live), [practiceReceipt]: practiceLine(practice), [publishing]: practiceLine(published) };
  await put(folder, records);
  assert.deepEqual((await copy()).problems, []);
  // Drop just one companion digest from an otherwise valid pair.
  for (const [path, unlinked] of [[publishing, publishingOnly], [practiceReceipt, applied]] as const) {
    const bytes = { ...records, [path]: canonical(unlinked) + "\n" };
    await put(folder, bytes);
    const incomplete = await copy();
    assert.deepEqual(incomplete.problems, [path]);
    for (const [file, text] of Object.entries(bytes))
      assert.equal(await readFile(join(incomplete.opened, file), "utf8"), text);
  }
  await put(folder, records);
  const app = applied.containers[0]!, replacement = { ...app, id: "f".repeat(64) };
  const worker = { ...replacement, key: "worker" };
  for (const containers of [[replacement], [{ ...app, key: "other" }], [app, worker]]) {
    const text = canonical({ ...published, containers }) + "\n";
    await put(folder, { [publishing]: text });
    const split = await copy();
    assert.deepEqual(split.problems, [publishing]);
    for (const [path, bytes] of Object.entries({ ...records, [publishing]: text }))
      assert.equal(await readFile(join(split.opened, path), "utf8"), bytes);
  }
  await put(folder, { [practiceReceipt]: practiceLine({ ...applied, containers: [app, worker] }),
    [publishing]: practiceLine({ ...published, containers: [worker, app] }) });
  assert.deepEqual((await copy()).problems, [publishing], "order matters even without a publishing link on practice");

  const restarted = [{ ...app, startedAt: "2026-12-02T00:00:00Z" }];
  await put(folder, { [practiceReceipt]: practiceLine(applied), [publishing]: practiceLine({ ...published, containers: restarted }) });
  assert.deepEqual((await copy()).problems, [], "practice predates publishing");
  await put(folder, { [practiceReceipt]: practiceLine({ ...practice, containers: restarted }), [publishing]: practiceLine(published) });
  assert.deepEqual((await copy()).problems, [], "practice restarted later");
  const rotated = { ...published, activationDigest: canonicalDigest(rotation) };
  await put(folder, { [admission]: publishingText(rotation), [publishing]: practiceLine(rotated) });
  assert.deepEqual((await copy()).problems, [practiceReceipt], "an older receipt cannot explain a later publishing rotation");
  await put(folder, { [practiceReceipt]: records[practiceReceipt], [publishing]: practiceLine({ ...rotated, containers: restarted }) });
  assert.deepEqual((await copy()).problems, [], "publishing rotated on the same containers");
  await put(folder, { [practiceSidecar]: practiceLine({ ...live, restartElapsedMs: 101 }) });
  assert.deepEqual((await copy()).problems, [practiceSidecar], "the live Wizard and practice receipt disagree");
  await put(folder, { [practiceSidecar]: practiceLine({ ...live, live: false, activationPending: true, restartElapsedMs: null }) });
  assert.deepEqual((await copy()).problems, [], "the Wizard has yet to record the restart");
});

// Recovery replaces containers but keeps the activation digests. A stale
// completion must not pass just because the Wizard and both receipts agree.
test("a recovered pair must name the successor containers in the copy", async t => {
  const { applied, live, signed, publishing, admission, activation, rotation, practice, published,
    publishingText } = await practiceRestartRecords();
  const { folder, copy, completed, publishingPin } = await upgradedPracticeSite(t,
    await copyInstallation(undefined, live.configurationSha256.slice(2)));
  const activationPin = { ...publishingPin, publishingActivationDigest: published.activationDigest,
    privatePracticeActivationDigest: applied.activationDigest, priorPrivatePracticeReceiptSha256: "c".repeat(64),
    restartElapsedMs: applied.restartElapsedMs };
  const records = { [practiceAdmission]: signed + "\n", [admission]: publishingText(activation),
    [practiceSidecar]: practiceLine(live), [practiceReceipt]: practiceLine(practice), [publishing]: practiceLine(published) };
  const current = canonical({ ...completed, activationPin });
  await put(folder, { ...records, [completedUpgrade]: current });
  assert.deepEqual((await copy()).problems, []);
  const stale = canonical({ ...completed, activationPin: { ...activationPin,
    successorContainers: [{ ...applied.containers[0]!, id: "f".repeat(64) }] } });
  await put(folder, { [completedUpgrade]: stale });
  const rejected = await copy();
  assert.deepEqual(rejected.problems, [completedUpgrade]);
  for (const [path, text] of Object.entries({ ...records, [completedUpgrade]: stale }))
    assert.equal(await readFile(join(rejected.opened, path), "utf8"), text);

  const restarted = [{ ...applied.containers[0]!, startedAt: "2026-12-02T00:00:00Z" }];
  for (const changed of [{ ...activationPin, successorContainers: restarted },
    { ...activationPin, restartElapsedMs: 101 }, { ...activationPin, publishingActivationDigest: "e".repeat(64) }]) {
    await put(folder, { [completedUpgrade]: canonical({ ...completed, activationPin: changed }) });
    assert.deepEqual((await copy()).problems, [completedUpgrade]);
  }
  await put(folder, { [completedUpgrade]: stale });
  await rm(join(folder, publishing));
  assert.deepEqual((await copy()).problems, [completedUpgrade], "practice alone exposes the stale pin");
  await put(folder, { [completedUpgrade]: current });
  assert.deepEqual((await copy()).problems, [], "practice does not require a new publishing receipt");
  const rotated = { ...published, activationDigest: canonicalDigest(rotation), containers: restarted };
  await put(folder, { [admission]: publishingText(rotation), [publishing]: practiceLine(rotated) });
  assert.deepEqual((await copy()).problems, [], "publishing rotated after a restart on the same IDs");
  await rm(join(folder, practiceReceipt));
  for (const changed of [{ ...published, containers: restarted },
    { ...rotated, containers: [{ ...restarted[0]!, startedAt: "2026-11-30T00:00:00Z" }] }]) {
    await put(folder, { [publishing]: practiceLine(changed),
      [admission]: publishingText(changed.activationDigest === published.activationDigest ? activation : rotation) });
    assert.deepEqual((await copy()).problems, [completedUpgrade]);
  }
  await put(folder, { [publishing]: canonical(rotated) + "\n", [completedUpgrade]: stale });
  assert.deepEqual((await copy()).problems, [completedUpgrade], "only the rotated publishing receipt survives");
});

// The first upgrade cannot point back to another upgrade. A later completion
// must refer to the predecessor of the signed active release.
test("a copy checks the predecessor before treating a completion as publishing alone", async t => {
  const first = await upgradedPracticeSite(t);
  const receipt = { ...first.completed, activationPin: first.publishingPin };
  const impossible = canonical({ ...receipt, predecessorDigest: "a".repeat(64) });
  await put(first.folder, { [completedUpgrade]: impossible });
  const refused = await first.copy();
  assert.deepEqual(refused.problems, [completedUpgrade]);
  assert.equal(await readFile(join(refused.opened, completedUpgrade), "utf8"), impossible);

  const { upgrade, upgradeDigest } = await web2NativeUpgrade(INSTALLATION.upgradeJson, INSTALLATION.originalJson);
  const next = { ...upgrade, previousGeneration: upgrade.record.body.generation, previousUpgradeDigest: upgradeDigest,
    previousPlanDigest: nativeDigest(upgrade.record.body), previousReleaseSha256: upgrade.releaseSha256,
    releaseSha256: "9".repeat(64), record: signRecord({ ...upgrade.record.body, generation: 3 }, TRUST, ISSUER[ISSUER_KEY]) };
  const { folder, copy, completed, publishingPin } = await upgradedPracticeSite(t, { ...INSTALLATION,
    upgradeJson: nativeCanonical(next), upgradeDigest: nativeDigest(next), releaseSha256: next.releaseSha256 }, receipt.successorPolicyDigest);
  const prior = { upgrade, receipt, launchDigest: "4".repeat(64), successorPolicyDigest: completed.successorPolicyDigest };
  const predecessorDigest = canonicalDigest(prior), path = "state/plans/web2-upgrade-predecessor-" + predecessorDigest + ".json";
  const later = { ...completed, activationPin: publishingPin };
  await put(folder, { [path]: canonical(prior), [completedUpgrade]: canonical({ ...later, predecessorDigest }) });
  assert.deepEqual((await copy()).problems, []);
  for (const row of [later, { ...later, predecessorDigest: "bad" }, { ...later, predecessorDigest: "f".repeat(64) }]) {
    const text = canonical(row);
    await put(folder, { [completedUpgrade]: text });
    const rejected = await copy();
    assert.deepEqual(rejected.problems, [completedUpgrade]);
    assert.equal(await readFile(join(rejected.opened, completedUpgrade), "utf8"), text);
  }
  const changed = { ...prior, successorPolicyDigest: "f".repeat(64) }, digest = canonicalDigest(changed);
  await put(folder, { ["state/plans/web2-upgrade-predecessor-" + digest + ".json"]: canonical(changed),
    [completedUpgrade]: canonical({ ...later, predecessorDigest: digest }) });
  assert.deepEqual((await copy()).problems, [completedUpgrade], "the named predecessor belongs to another successor");
});

// A publishing-only pin still describes the successor containers. Recovery
// can leave the old pin with a new receipt or the reverse.
test("a publishing-only completion checks each surviving receipt across restarts", async t => {
  const { folder, copy, completed, publishingPin: pin } = await upgradedPracticeSite(t);
  const { applied, live, signed, publishing, admission, activation, rotation, original: published,
    publishingText } = await practiceRestartRecords();
  const publishingPin = { ...pin, publishingActivationDigest: published.activationDigest };
  const app = applied.containers[0]!, restarted = [{ ...app, startedAt: "2026-12-02T00:00:00Z" }];
  const current = canonical({ ...completed, activationPin: publishingPin });
  const stale = canonical({ ...completed, activationPin: { ...publishingPin,
    successorContainers: [{ ...app, id: "f".repeat(64) }] } });
  const text = canonical(published) + "\n";
  await put(folder, { [completedUpgrade]: current, [publishing]: text, [admission]: publishingText(activation) });
  assert.deepEqual((await copy()).problems, [], "no practice approval needed");
  await put(folder, { [completedUpgrade]: stale });
  const rejected = await copy();
  assert.deepEqual(rejected.problems, [completedUpgrade]);
  assert.equal(await readFile(join(rejected.opened, completedUpgrade), "utf8"), stale);
  assert.equal(await readFile(join(rejected.opened, publishing), "utf8"), text);

  const rotated = { ...published, activationDigest: canonicalDigest(rotation), containers: restarted };
  await put(folder, { [admission]: publishingText(rotation), [publishing]: practiceLine(rotated) });
  assert.deepEqual((await copy()).problems, [completedUpgrade], "rotation cannot replace containers");
  await put(folder, { [completedUpgrade]: current });
  assert.deepEqual((await copy()).problems, [], "rotation after a restart");
  for (const changed of [{ ...published, containers: restarted },
    { ...rotated, containers: [{ ...app, startedAt: "2026-11-30T00:00:00Z" }] }]) {
    await put(folder, { [publishing]: practiceLine(changed),
      [admission]: publishingText(changed.activationDigest === published.activationDigest ? activation : rotation) });
    assert.deepEqual((await copy()).problems, [completedUpgrade]);
  }

  const practice = { ...applied, publishingActivationDigest: published.activationDigest, containers: restarted };
  await put(folder, { [publishing]: text, [practiceReceipt]: practiceLine(practice), [admission]: publishingText(activation),
    [practiceAdmission]: signed + "\n", [practiceSidecar]: practiceLine(live) });
  assert.deepEqual((await copy()).problems, [], "practice began after the publishing-only upgrade");
  const unlinked = canonical({ ...applied, containers: restarted }) + "\n";
  await put(folder, { [practiceReceipt]: unlinked });
  const missingLink = await copy();
  assert.deepEqual(missingLink.problems, [practiceReceipt]);
  for (const [path, bytes] of Object.entries({ [completedUpgrade]: current, [publishing]: text, [practiceReceipt]: unlinked }))
    assert.equal(await readFile(join(missingLink.opened, path), "utf8"), bytes);
  await put(folder, { [practiceReceipt]: practiceLine(practice),
    [publishing]: practiceLine({ ...published, privatePracticeActivationDigest: applied.activationDigest }) });
  assert.deepEqual((await copy()).problems, [completedUpgrade], "the original publishing receipt cannot acquire a link");
  await put(folder, { [admission]: publishingText(rotation), [publishing]: practiceLine({ ...rotated,
    privatePracticeActivationDigest: applied.activationDigest,
    containers: [{ ...app, startedAt: "2026-12-03T00:00:00Z" }] }) });
  assert.deepEqual((await copy()).problems, [], "later rotation records practice");
  await rm(join(folder, publishing));
  assert.deepEqual((await copy()).problems, [], "only later practice survives");
  await put(folder, { [completedUpgrade]: stale });
  assert.deepEqual((await copy()).problems, [completedUpgrade], "later practice still uses the successor IDs");
});

test("a publishing-only upgrade allows both dormant and later practice", async t => {
  const { folder, copy, completed, publishingPin } = await upgradedPracticeSite(t);
  const { applied, live } = await practiceCopyRecords();
  assert.deepEqual((await copy()).problems, []);
  await put(folder, { [completedUpgrade]: canonical(completed) });
  assert.deepEqual((await copy()).problems, [], "no activation at upgrade");
  await put(folder, { [completedUpgrade]: canonical({ ...completed, activationPin: publishingPin }) });
  assert.deepEqual((await copy()).problems, []);
  await put(folder, { [practiceReceipt]: canonical(applied) });
  assert.deepEqual((await copy()).problems, [practiceSidecar]);
  await put(folder, { [practiceSidecar]: canonical(live) });
  assert.deepEqual((await copy()).problems, []);
  // A recovered completion can retain a later activation while the plan still says revision one.
  await rm(join(folder, practiceReceipt));
  await rm(join(folder, practiceSidecar));
  await put(folder, { [completedUpgrade]: canonical({ ...completed, activationPin: { ...publishingPin,
    privatePracticeActivationDigest: applied.activationDigest, priorPrivatePracticeReceiptSha256: "c".repeat(64), restartElapsedMs: 100 } }) });
  assert.deepEqual((await copy()).problems, [practiceSidecar]);
});

test("an observed practice record cannot disappear into the exclusions", async t => {
  const { folder } = await smallSite(t), copy = await archiveChecks(folder);
  const { backend, signed } = await practiceCopyRecords();
  await put(folder, { [BACKEND]: backend, [practiceAdmission]: signed });
  const path = join(folder, practiceAdmission);
  const removed = await copy(undefined, async () => { await rm(path, { force: true }); return roomy(); });
  assert.deepEqual(removed.problems, [practiceAdmission]);
  assert(!existsSync(join(removed.opened, practiceAdmission)));
  await symlink(join(folder, BACKEND), path);
  const linked = await copy();
  assert.deepEqual(linked.problems, [practiceAdmission]);
  assert(!existsSync(join(linked.opened, practiceAdmission)));
  await rm(path);
  assert.deepEqual((await copy()).problems, [], "absent from the outset");
  await put(folder, { [completedUpgrade]: "{}" });
  assert.deepEqual((await copy()).problems, [completedUpgrade], "no active upgrade in the snapshot");
});

// Ways to fail: a return stops at one of these in a copy that is called good, after the older
// copies were deleted; or a whole one is named.
test("a copy names every other record with which a return stops", async t => {
  const { folder, notComplete } = await smallSite(t);
  const provision = "setup/public/host-0123456789abcdef/provision.json", authority = "state/inputs/upstream-ca.crt";
  const publishing = "state/wizard/web2-signing-sidecar.json", activation = "state/wizard/web2-activation-sidecar.json";
  const hex = (digit: string, length = 64) => "0x" + digit.repeat(length), batch = { calls: [] };
  const chosen = { schema: "pirate.web2-signing-sidecar/1", selection: { selectionDigest: hex("1") }, custodyBindingDigest: hex("2"),
    authorization: {}, accepted: null, attachmentPending: false, attachment: null };
  await put(folder, { "state/wizard/web2-signing-selection.json": JSON.stringify(chosen) });
  const whole = { [provision]: PROVISION, [authority]: "certificate",
    [publishing]: JSON.stringify(chosen),
    [activation]: JSON.stringify({ schema: "pirate.web2-activation-sidecar/1", communityId: hex("1"), configurationRevision: 2,
      configurationUri: "ipfs://bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy", configurationSha256: hex("2"),
      learningRecords: hex("3", 40), danceVerdicts: hex("4", 40), validFromSeconds: 1, expiresAtSeconds: 2, commandId: hex("5"),
      commandHash: hex("6"), batch, requestDigest: hashJson(batch), transactionHash: null, confirmedOnChain: false,
      activationPending: false, live: false, restartElapsedMs: null }),
    "keys/roles/service-auth.txt": "c".repeat(43),
    "keys/issuer/issuer-public.json": String(KEPT["keys/issuer/issuer-public.json"]),
    "state/wizard/telegram-bot/state.json": String(KEPT["state/wizard/telegram-bot/state.json"]),
    "state/wizard/ens-mirror/web2-ens-mirror-original.json": JSON.stringify({ schema: "pirate.web2-ens-mirror-original/1", revision: 0,
      communityId: null, canonicalOrigin: null, ens: null, published: null, check: null }) };
  await put(folder, whole);
  assert.deepEqual(await notComplete(), []);
  // An issuer's record without its public key is refused, as the test above says.
  const bad = (object: string, text: string) => object.includes("issuer-public") ? [text.replace("test-issuer", "test issuer")] : ["", "{}", text.slice(0, -5)];
  for (const [object, text] of Object.entries(whole)) for (const damaged of bad(object, text)) {
    await put(folder, { [object]: damaged });
    assert.deepEqual(await notComplete(), [{ object, reason: "it is damaged, and a return stops with it" }], object);
    await put(folder, { [object]: text });
  }
  // Whole by itself, and not what the owner chose.
  const initialized = "state/wizard/web2-signing-initialized.json";
  await put(folder, { [initialized]: JSON.stringify({ schema: "pirate.web2-signing-initialized/1", selectionDigest: hex("1") }) });
  assert.deepEqual(await notComplete(), []);
  await put(folder, { [initialized]: JSON.stringify({ schema: "pirate.web2-signing-initialized/1", selectionDigest: hex("7") }) });
  assert.deepEqual((await notComplete()).map(row => row.object), [initialized]);
});

// Ways to fail: the site of a copy that is called good cannot serve its certificate, so it never
// starts; a certificate of another authority or hostname passes because it reads; a good pair is named.
test("a copy names a server certificate, key or identities that do not belong together", async t => {
  const { folder, notComplete } = await smallSite(t), at = (...path: string[]) => join(folder, ...path);
  const record = "setup/public/identities.json", certificate = "state/inputs/server.crt", key = "state/inputs/server.key";
  for (const path of Object.keys(KEPT)) if (/^(keys\/roles|state\/inputs)\//.test(path) || path === record) await rm(at(path));
  const generated = await createHostIdentities({ record: at("setup/public"), inputs: at("state/inputs"), roles: at("keys/roles"), hostname: HOSTNAME });
  await put(folder, { [record]: JSON.stringify({ ...generated, durableScope }) });
  for (const path of ["other", "other/public", "other/inputs", "other/roles"]) await mkdir(at(path), { mode: 0o700 });
  await createHostIdentities({ record: at("other/public"), inputs: at("other/inputs"), roles: at("other/roles"), hostname: HOSTNAME });
  const about = { installationId: SITE, origin: "https://" + HOSTNAME };
  assert.deepEqual(await notComplete(about), []);
  const identities = JSON.parse(await readFile(at(record), "utf8"));
  const other = (name: string) => readFile(at("other/inputs", name));
  for (const [object, damaged] of [[certificate, ""], [certificate, await other("server.crt")], [key, ""], [key, await other("server.key")],
    [record, JSON.stringify({ ...identities, communityId: "0x" + "1".repeat(64) })]] as [string, string | Buffer][]) {
    const good = await readFile(at(object));
    await put(folder, { [object]: damaged });
    assert.deepEqual((await notComplete(about)).map(row => row.object), [object]);
    await put(folder, { [object]: good });
  }
  assert.deepEqual((await notComplete({ ...about, origin: "https://other.example.test" })).map(row => row.object), [record]);
});

// Ways to fail: the Wizard is just writing a record that it made empty, or the disk is full or fails for
// a moment, and a healthy site is called damaged or gets no copy; what was not checked passes as whole.
test("a record that is just being written, or a disk that fails, does not make a healthy site damaged", async t => {
  const { folder } = await smallSite(t), hex = (digit: string) => "0x" + digit.repeat(64);
  const selection = "state/wizard/web2-signing-selection.json";
  const text = JSON.stringify({ schema: "pirate.web2-signing-sidecar/1", selection: { selectionDigest: hex("1") }, custodyBindingDigest: hex("2"),
    authorization: {}, accepted: null, attachmentPending: false, attachment: null });
  await put(folder, { [selection]: "" });
  // The free room is asked for the second time right before the files are read.
  let asked = 0, writing: Promise<void> | undefined;
  const { done, opened } = await copyAndOpen(folder, async () => {
    if (++asked === 2) writing = pause(300).then(() => writeFile(join(folder, selection), text));
    return { device: 1, free: 2 ** 50 };
  });
  await writing;
  assert.deepEqual(done.notComplete, []);
  assert.equal(await readFile(join(opened, selection), "utf8"), text);

  // A folder that cannot be written stands for a full disk. One that comes back stands for a passing error.
  const work = join(folder, "work"), check = (body: string) => damagedTogether(new Map([[selection, Buffer.from(body)]]), work, {} as never, undefined, false);
  assert.deepEqual(await check(text), { damaged: new Set(), unchecked: new Set([selection]), nameless: undefined });
  const back = pause(300).then(() => mkdir(work, { mode: 0o700 }));
  assert.deepEqual(await check(text), { damaged: new Set(), unchecked: new Set(), nameless: undefined });
  await back;
  assert.deepEqual(await check("{}"), { damaged: new Set([selection]), unchecked: new Set(), nameless: undefined });
  assert.deepEqual(await readdir(work), []);
});

// Ways to fail: the .eth name of a copy that is called good comes back without its key, so the name goes
// dark; the file of an older page is blamed or accepted; a site without a name is asked for one.
test("a copy names the signed file of the .eth name if a return would not find it whole", async t => {
  const { folder, notComplete } = await smallSite(t), f = await ensSite.ensHost(t);
  const page = await prepareHostEns(f.request, request => hostEnsName(request, async () => ({ kind: "none" })));
  assert(page.state === "ready");
  const good = await readFile(page.admissionFile, "utf8");
  const about = { installationId: ensSite.installationId, origin: "https://" + ensSite.hostname };
  const sha256 = createHash("sha256").update(good).digest("hex");
  const eth = async (policy: { ensMirrorAdmissionSha256?: string }, more: { configured?: string } = {}) =>
    (await notComplete({ ...about, ens: { trust: f.trust, policy: { ...about, ...policy }, ...more } })).filter(row => /admission/.test(row.object)).map(row => row.object);
  assert.deepEqual(await eth({}), [], "a site without a name");
  // Setup makes a folder for the file. An operator who signs it puts it where the setup guide says.
  // The policy names the digest. An older one does not, and then the service's own file counts.
  for (const object of ["keys" + page.admissionFile.slice(f.at("keys").length), "keys/ens/admission.json"])
    for (const policy of [{ ensMirrorAdmissionSha256: sha256 }, {}]) {
      const more = { configured: "/srv/site/" + object };
      assert.deepEqual(await eth(policy, more), [object], "it is gone");
      await put(folder, { [object]: good, "keys/ens/0f/admission.json": "{}" });
      assert.deepEqual(await eth(policy, more), []);
      for (const damaged of ["", good.replace(ensSite.hostname, "b.community.example")]) {
        await put(folder, { [object]: damaged });
        assert.deepEqual(await eth(policy, more), [object]);
      }
      await rm(join(folder, object));
    }
  const byDefault = "state/wizard/web2-ens-mirror-admission.json";
  await put(folder, { [byDefault]: good });
  assert.deepEqual(await eth({}), []);
  await put(folder, { [byDefault]: good.slice(0, -9) });
  assert.deepEqual(await eth({}), [byDefault]);
});

// Ways to fail: the answer is longer than what the pulling machine keeps, so it cannot be read and the
// new copy is deleted, just when media is lost; the short answer hides a file that the site needs.
test("a copy of a site that lost thousands of files arrives, with all of them named inside", { timeout: 120_000 }, async t => {
  const { folder, database } = await smallSite(t), lost = 17_000, files = join(folder, "copies"), ssh = join(folder, "ssh");
  await database("state/data/objects/miniflare-R2BucketObject/index.sqlite", `CREATE TABLE _mf_objects(blob_id TEXT,key TEXT,size INTEGER,etag TEXT);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${lost})
    INSERT INTO _mf_objects SELECT printf('%08x',i),printf('%01000d',i),1,'' FROM n`);
  await put(folder, { "state/plans/web2-renewal-promotion.json": "{}", "keys/custom/signing.key": "key" });
  await writeFile(ssh, `#!/bin/bash
cat >/dev/null
set -- \${@: -1}
exec "${process.execPath}" "${root}/test/fixtures/community-copy-server.ts" "${folder}" "$6" "$7"
`, { mode: 0o700 });
  const { privateKey, publicKey } = await createKey(join(folder, "copy-key"));
  const pulled = await pull({ server: "server.example", site: SITE, publicKeyFile: publicKey, folder: files, ssh });
  assert(existsSync(String(pulled.copy)));
  const rows = pulled.notComplete as { object: string }[];
  assert.deepEqual([rows.length, rows[0]!.object, pulled.all], [200, "publishing permission", { notComplete: lost + 1 }]);
  const { notComplete } = await openCopy({ copy: String(pulled.copy), privateKeyFile: privateKey, folder: join(folder, "opened") });
  assert.equal((notComplete as unknown[]).length, lost + 1);
});

// Way to fail: a store that nobody can read any more is taken for somebody else's folder, and
// the copy without it is called whole. The names are the ones that the runtime is given.
test("the folder of each of the site's stores is the site's own, whoever owns it by now", () => {
  const scope = "a".repeat(64), state = (role: string) => "/fixture/" + role, unreadable = "/root";
  const config = renderFullNativeConfig({ installationId: "opaque-installation", durableScope: scope, releaseRoot: "/fixture/release",
    schemaPath: "/fixture/release/workerd.capnp", stateRoots: Object.fromEntries(["database", "objects", "jobs", "scheduler", "readiness", "telegram", "operator"]
      .map(role => [role, state(role)])), socket: "/fixture/control.sock", applicationBindings: [], secretBindings: [],
    actors: [{ service: "operator", module: "operator.mjs", role: "operator", bindings: [], namespaces: [{ className: "ServiceState", key: "operator-state-v1-" + scope }] }],
    requiredRoles: [], queueConfiguration: { scope }, maintenanceConfiguration: { scope }, directoryRuntimeBinding: "binding", allowedOrigins: [],
    listenAddress: "127.0.0.1:8443", tls: { keyFile: "/fixture/key", certificateFile: "/fixture/certificate" }, migrationPlanFile: "/fixture/plan.json",
    probePlanFile: "/fixture/probes.json", readbackKeyFile: "/fixture/readback" }, "serve", "1".repeat(64));
  const names = [...config.matchAll(/uniqueKey="([^"]+)"|name="MINIFLARE_NAMESPACE",text="([^"]+)"/g)].map(row => row[1] ?? row[2]!);
  for (const start of ["database", "objects", "queue", "maintenance", "telegram", "operator"]) assert(names.some(name => name.startsWith(start)), start);
  // Root can read everything, so a process of its own asks, and gives up root once the code is loaded.
  const answers = execFileSync(process.execPath, ["--input-type=module", "-e", `
const { notOurs } = await import(process.argv[1]);
if (process.getuid() === 0) { process.setgroups([]); process.setgid(65534); process.setuid(65534); }
const answers = [];
for (const name of JSON.parse(process.argv[2])) answers.push([name, await notOurs("state", "data/objects/" + name, process.argv[3])]);
console.log(JSON.stringify(answers));`, new URL("../deploy/linux/community-copy-files.ts", import.meta.url).href, JSON.stringify([...names, "other"]), unreadable], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(answers), [...names.map(name => [name, false]), ["other", true]]);
});

// Ways to fail: a drawing key that a return refuses, or one of another wallet, goes into a
// copy that is called good; a good key is refused; the refusal shows the key.
test("no copy with a drawing key that does not open or belongs to another wallet", async t => {
  const { folder } = await smallSite(t);
  const path = "keys/drawing/drawing.hex", good = siteKeys["state/inputs/operator.hex"]!, other = siteKeys["state/inputs/publisher.hex"]!;
  const policy = policyFiles({ graph: {}, privatePracticeTemplate: { rewards: {
    drawingKeyFile: join(folder, path), profile: { drawingWallet: privateKeyToAccount(good as `0x${string}`).address } } } } as unknown as Web2RuntimeBindingPolicy);
  let tries = 0;
  const attempt = async (text: string) => {
    const place = join(folder, `drawing-${tries++}`);
    await mkdir(place);
    await put(folder, { [path]: text });
    return copyAndOpen(folder, roomy, policy, place);
  };
  for (const text of ["", "key", good.slice(0, -1), good + "\n", "0x" + "0".repeat(64), other])
    await assert.rejects(attempt(text), (error: Error & { detail?: unknown }) => {
      assert.deepEqual([error.message, error.detail], ["copy_key_damaged", { path }]);
      return true;
    });
  const { opened } = await attempt(good);
  assert.equal(await readFile(join(opened, path), "utf8"), good);
});

// The store is the same on both sides of the copy. Close it between uses so that
// even the damaged cases have a consistent index and no live writer.
async function withStore(folder: string, use: (media: R2Bucket) => Promise<unknown>) {
  const running = site(join(folder, "state"));
  try { await use(await running.getR2Bucket("MEDIA") as unknown as R2Bucket); }
  finally { await running.dispose(); }
}

// The store and its index agree with each other after every replacement.
// Only the application snapshot still knows what the member supplied.
for (const purpose of ["private-review", "public-feed"])
test("archive verifies the accepted retryable recording for " + purpose, async t => {
  const { folder, database } = await smallSite(t), copy = await archiveChecks(folder);
  const key = "video/retry", bytes = "original", expiresAt = Date.now() + 86_400_000;
  const failed = { state: "failed", purpose, error: "media_processor_busy", attempts: purpose === "public-feed" ? 3 : 2,
    sourceKey: key, sourceBytes: bytes.length, recordingSha256: hashText(bytes).slice(2), expiresAt };
  await database(app, `CREATE TABLE community_media(state TEXT,purpose TEXT,expires_at INTEGER,ready_at INTEGER,body TEXT);
    INSERT INTO community_media VALUES('failed','${purpose}',${expiresAt},NULL,'${JSON.stringify(failed)}'); ${recordSchema}`);
  await withStore(folder, async media => {
    await media.put(key, bytes);
    assert.deepEqual((await copy()).problems, []);
    await media.put(key, "replaced");
    const changed = await copy();
    await withStore(changed.opened, async saved => assert.equal(await (await saved.get(key))?.text(), "replaced"));
    await media.put(key, bytes);
    await database(app, "UPDATE community_media SET body=json_set(body,'$.sourceBytes',9)");
    const length = await copy();
    await database(app, "UPDATE community_media SET expires_at=1,body=json_set(body,'$.expiresAt',1)");
    assert.deepEqual((await copy()).problems, [], "expired");
    assert.deepEqual([changed.problems, length.problems], [[key], [key]]);
  });
});

for (const state of ["queued", "processing", "ready"])
test("archive checks the accepted video bytes while " + state, async t => {
  const { folder, database } = await smallSite(t), copy = await archiveChecks(folder);
  const key = "video/" + state, bytes = "original", digest = hashText(bytes).slice(2);
  const body = state === "ready" ? { renditionKey: key, rendition: { bytes: bytes.length, sha256: digest } }
    : { sourceKey: key, sourceBytes: bytes.length, recordingSha256: digest };
  await database(app, `CREATE TABLE community_media(state TEXT,purpose TEXT,expires_at INTEGER,ready_at INTEGER,body TEXT);
    INSERT INTO community_media VALUES('${state}','private-review',9e15,1,'${JSON.stringify(body)}'); ${recordSchema}`);
  await withStore(folder, async media => {
    await media.put(key, bytes);
    assert.deepEqual((await copy()).problems, []);
    await media.delete(key);
    assert.deepEqual((await copy()).problems, [key]);
    await media.put(key, "replaced");
    const changed = await copy();
    await withStore(changed.opened, async returned => assert.equal(await (await returned.get(key))?.text(), "replaced"));
    assert.deepEqual(changed.problems, [key]);
  });
});

for (const state of ["publishing", "ready"])
test("archive needs a rendition key after the source is removed while " + state, async t => {
  const { folder, database } = await smallSite(t), copy = await archiveChecks(folder);
  const key = "video/rendered", bytes = "rendered";
  const body = { sourceKey: "video/just-removed", renditionKey: key,
    rendition: { bytes: bytes.length, sha256: hashText(bytes).slice(2) } };
  await database(app, `CREATE TABLE community_media(state TEXT,purpose TEXT,expires_at INTEGER,ready_at INTEGER,body TEXT);
    INSERT INTO community_media VALUES('${state}','public-feed',9e15,${Date.now()},'${JSON.stringify(body)}'); ${recordSchema}`);
  await withStore(folder, async media => {
    await media.put(body.sourceKey, "source");
    await media.put(key, bytes);
    await media.delete(body.sourceKey);
    const good = await copy();
    assert.deepEqual(good.problems, []);
    await withStore(good.opened, async returned => assert.equal(await (await returned.get(key))?.text(), bytes));
    await database(app, "UPDATE community_media SET body=json_remove(body,'$.renditionKey')");
    assert.deepEqual((await copy()).problems, ["rendered video"]);
  });
});

for (const state of ["uploaded", "sealed"])
test("archive checks the " + state + " master against its metadata and measured bytes", async t => {
  const { folder, database } = await smallSite(t), copy = await archiveChecks(folder);
  const key = "staging/master/audio", bytes = "original", sha256 = hashText(bytes);
  await withStore(folder, async media => {
    const { etag } = (await media.put(key, bytes, { customMetadata: { sha256 } }))!;
    await database(app, `CREATE TABLE media_submissions(object_key TEXT,upload_state TEXT,audio_bytes INTEGER,object_etag TEXT,audio_sha256 TEXT);
      INSERT INTO media_submissions VALUES('${key}','${state}',${bytes.length},'${etag}','${sha256}'); ${recordSchema}`);
    const good = await copy();
    assert.deepEqual(good.problems, []);
    await withStore(good.opened, async returned => {
      const track = (await returned.get(key))!;
      assert.deepEqual([track.etag, track.customMetadata?.sha256, await track.text()], [etag, sha256, bytes]);
    });
    assert.equal((await media.put(key, bytes))!.etag, etag);
    const missing = await copy();
    assert.equal((await media.put(key, bytes, { customMetadata: { sha256: hashText("other") } }))!.etag, etag);
    const altered = await copy();
    // Even the recorded ETag agrees with this replacement. Only the measured digest differs.
    const replaced = (await media.put(key, "replaced", { customMetadata: { sha256 } }))!;
    await database(app, `UPDATE media_submissions SET object_etag='${replaced.etag}'`);
    const changed = await copy();
    await media.put(key, bytes);
    await database(app, `UPDATE media_submissions SET object_etag='${etag}',audio_sha256=NULL`);
    const absent = await copy();
    assert.deepEqual([missing.problems, altered.problems, changed.problems, absent.problems], Array(4).fill([key]));
  });
});

for (const slot of ["instrumental", "vocals"])
test("archive checks the sealed Karaoke " + slot + " and its playback metadata", async t => {
  const { folder, database } = await smallSite(t), copy = await archiveChecks(folder);
  const key = "stem/" + slot, bytes = "original-" + slot, sha256 = hashText(bytes);
  await withStore(folder, async media => {
    const save = (value: string, digest: string) => media.put(key, value, { customMetadata: { sha256: digest } });
    const { etag } = (await save(bytes, sha256))!;
    await database(app, `CREATE TABLE media_stems(object_key TEXT,slot TEXT,state TEXT,byte_length INTEGER,object_etag TEXT,sha256 TEXT,duration_ms INTEGER);
      INSERT INTO media_stems VALUES('${key}','${slot}','sealed',${bytes.length},'${etag}','${sha256}',1000); ${recordSchema}`);
    const good = await copy();
    assert.deepEqual(good.problems, []);
    await withStore(good.opened, async returned => {
      const track = (await returned.get(key))!;
      assert.deepEqual([track.size, track.etag, track.customMetadata?.sha256, await track.text()], [bytes.length, etag, sha256, bytes]);
    });
    await media.delete(key);
    assert.deepEqual((await copy()).problems, [key]);
    for (const damaged of ["", bytes.slice(1)]) {
      await save(damaged, sha256);
      assert.deepEqual((await copy()).problems, [key]);
    }
    await save(bytes, hashText("other"));
    const metadata = await copy();
    await save("replaced-" + slot, sha256);
    const changed = await copy();
    await withStore(changed.opened, async returned => assert.equal(await (await returned.get(key))?.text(), "replaced-" + slot));
    assert.deepEqual([metadata.problems, changed.problems], [[key], [key]]);
  });
});

const hostAccount = "host", hostWallet = a("1"), paidOwner = a("2");
const context = { communityId: INSTALLATION.communityId, origin: INSTALLATION.origin };
const token = "ba".repeat(32), csrf = "cd".repeat(32);
const headers = { origin: context.origin, cookie: "__Host-community_session=" + token, "x-csrf-token": csrf };
const login = `INSERT INTO community_sessions VALUES('${hashText(token)}','${context.communityId}','${context.origin}',
  '${hostAccount}','binding','${csrf}',9999999999999);`;
const app = "state/data/db/one.sqlite";
async function mediaSite(t: TestContext, migrations: string[], extra: string) {
  const { folder, database } = await smallSite(t);
  const files = ["0001_setup.sql", "0002_first_song.sql", "0008_karaoke.sql", ...migrations];
  await database(app, ["DROP TABLE application_identity;", ...await Promise.all(files.map(name =>
    readFile(join(root, "apps/community-wizard/infra/migrations", name), "utf8"))), INSTALLATION.identity + ";",
    `INSERT INTO community_accounts VALUES('${hostAccount}','${h("4")}',1);
     INSERT INTO credential_bindings VALUES('binding','${hostAccount}','moss',6343,'${hostWallet}',1);`,
    extra, recordSchema].join("\n"));
  return folder;
}

for (const slot of ["instrumental", "vocals", "both"])
test("archive detects missing sealed Karaoke rows for " + slot, async t => {
  const folder = await mediaSite(t, ["0006_song_stems.sql"], ""), copy = await archiveChecks(folder);
  const id = slot === "both" ? "catalog" : "current";
  await withStore(folder, async media => {
    const db = new DatabaseSync(join(folder, app));
    try { await archiveSongs(db, media); } finally { db.close(); }
    assert.deepEqual((await copy()).problems, [], "intact seals, draft and historical attachment");
    changeDb(join(folder, app), saved => {
      const removed = saved.prepare("DELETE FROM media_stems WHERE submission_id=? AND (slot=? OR ?='both')").run(id, slot, slot);
      assert.equal(removed.changes, slot === "both" ? 2 : 1);
    });
    const partial = await copy(), slots = slot === "both" ? ["instrumental", "vocals"] : [slot];
    await withStore(partial.opened, async saved => {
      for (const name of slots) {
        const key = "stems/" + id + "/" + name + "/upload";
        assert.equal(await (await saved.get(key))?.text(), key);
      }
    });
    assert.deepEqual(partial.problems, slots.map(name => "stems/" + id + "/" + name));
  });
});

// An acknowledged PUT must survive a return before the first seal. A reservation
// and a sweep interrupted after taking back a row must not claim missing files.
for (const scheduled of [false, true])
test(`${scheduled ? "scheduled" : "manual"} copies need accepted audio until posting or cleanup`, async t => {
  const folder = await mediaSite(t, ["0006_song_stems.sql"], `
    ALTER TABLE native_business_bindings ADD COLUMN account_id TEXT;
    ALTER TABLE native_business_bindings ADD COLUMN request_id TEXT;
    ALTER TABLE native_business_bindings ADD COLUMN submission_id TEXT;
    ALTER TABLE native_business_bindings ADD COLUMN proof_json TEXT;
    CREATE UNIQUE INDEX business_record ON native_business_bindings(kind,record_id);
    INSERT INTO creator_bindings VALUES('host','https://wallet.example','fixture','sui','dwallet','cap','share','${a("5")}','{}',1000);
    ${login}`);
  const profile = { communityId: context.communityId, chainId: 6343, postsContract: a("1"),
    configurationRevision: 1, publisher: a("2"), moderationSigner: a("3") };
  const audio = "fixture recording";
  const input = { title: "Recording", language: "en", lyrics: "Verse", original: true,
    acceptedPolicy: RELEASE_POLICY, audioSha256: hashText(audio), audioBytes: audio.length };
  const db = openSqliteD1(join(folder, app)) as unknown as D1Database & { close(): void };
  const session = await accountSession(new Request(context.origin, { headers }), db, context);
  const reserve = (time: number) => reserveSubmission(db, session, profile, input, randomUUID(), time);
  let key: string, id: string, post: string;
  try {
    const old = await reserve(1000), accepted = await reserve(2000);
    await reserve(3000);
    id = accepted.submission_id;
    post = accepted.post_id;
    await withStore(folder, async media => {
      for (const row of [old, accepted]) {
        const request = new Request(context.origin + "/api/uploads/" + row.submission_id + "/audio", {
          method: "PUT", headers: { ...headers, "content-type": "audio/mpeg" }, body: audio });
        const reply = await communityReleaseApi(request, { DB: db, MEDIA: media, JOBS: { send: async () => assert.fail() } },
          context, async () => assert.fail(), value => Response.json(value));
        assert(reply);
        assert.equal(reply.status, 200);
        assert.deepEqual(await reply.json(), { uploaded: true });
      }
      // Between sending the first round of media and taking the database snapshot.
      let rounds = 0;
      const { done } = await copyAndOpen(folder, async () => {
        if (++rounds === 2) {
          const interrupted = { list: media.list.bind(media), async delete(keys: string[]) {
            await media.delete(keys);
            throw new Error("sweep interrupted");
          } } as unknown as R2Bucket;
          await assert.rejects(cleanupUnfinishedUploads(db, interrupted, context.communityId,
            () => 1000 + UNFINISHED_UPLOAD_RETENTION_MS), /sweep interrupted/);
          assert.equal((await ownedSubmission(db, old.submission_id, hostAccount)).upload_state, "uploading");
        }
        return roomy();
      });
      assert(rounds >= 2);
      assert.deepEqual(done.notComplete, []);
    });
    key = (await ownedSubmission(db, id, hostAccount)).object_key;
  } finally { db.close(); }

  const objects = join(folder, "state/data/objects");
  const index = (await readdir(objects, { recursive: true })).find(path => path.endsWith(".sqlite"));
  assert(index);
  const changeIndex = (sql: string): CopyFixture => async () => {
    const store = new DatabaseSync(join(objects, index));
    try { assert.equal(store.prepare(sql).run(key).changes, 1); }
    finally { store.close(); }
    return key;
  };
  const replaceAudio = (body: string): CopyFixture => async () => {
    await withStore(folder, media => media.put(key, body));
    return key;
  };
  await checkSiteCopies(folder, scheduled, [
    ["accepted", "", opened => withStore(opened, async media => {
      const returned = openSqliteD1(join(opened, app)) as unknown as D1Database & { close(): void };
      try {
        assert.equal(await (await media.get(key))?.text(), audio);
        await returned.prepare(login).run();
        const member = await accountSession(new Request(context.origin, { headers }), returned, context);
        const seal = () => sealSubmission(returned, media, member, profile, id);
        const first = await seal();
        assert.equal(first.postId, post);
        assert.deepEqual(await seal(), first);
        assert.equal(await returned.prepare("SELECT count(*) AS n FROM publication_jobs").first("n"), 1);
      } finally { returned.close(); }
    })],
    ["wrong acknowledged length", async (_, db) => {
      assert.equal(db.prepare("UPDATE media_submissions SET audio_bytes=audio_bytes+1 WHERE object_key=?").run(key).changes, 1);
      return key;
    }],
    ["empty replacement", replaceAudio("")],
    ["same length replacement", replaceAudio("x".repeat(audio.length))],
    ["index row without backing bytes", async (folder, db) => {
      await withStore(folder, media => media.put(key, audio));
      return changeIndex("UPDATE _mf_objects SET blob_id=NULL WHERE key=?")(folder, db);
    }],
    ["missing index row", changeIndex("DELETE FROM _mf_objects WHERE key=?")],
  ], /index/);
});

// A draft can lose its selected version before seal, or retain a different image
// under the right key. Removal and cleanup must still allow a complete copy.
for (const scheduled of [false, true])
test(`${scheduled ? "scheduled" : "manual"} copies check the selected draft cover before seal`, { timeout: 120_000 }, async t => {
  const { communityId, origin } = context, post = h("8"), audio = "song", master = "staging/draft/audio";
  const folder = await mediaSite(t, [], `
    INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
      metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,created_at)
    VALUES('draft','${hostAccount}','${h("4")}','${post}','draft','${hashText("draft")}',
      '{"acceptedPolicy":"${UNREGISTERED_OWNER_POLICY_VERSION}"}','${hostWallet}','null','${hashText(audio)}',4,'${master}','reserved',1);`);
  const picture = (red: number) => encodeProfilePng({ width: 1, height: 1, pixels: Buffer.from([red, 2, 3, 255]) });
  const selected = picture(10), other = picture(20);
  const db = new DatabaseSync(join(folder, app));
  let key: string, metadata: string;
  try {
    const d1 = sqliteD1(db) as unknown as D1Database;
    await withStore(folder, async media => {
      for (const body of [other, selected])
        await saveSongArtwork(d1, media, communityId, hostAccount, "draft",
          new Request(origin, { method: "PUT", body: new Uint8Array(body) }));
      const { etag } = (await media.put(master, audio, { customMetadata: { sha256: hashText(audio) } }))!;
      db.prepare("UPDATE media_submissions SET upload_state='uploaded',object_etag=?").run(etag);
    });
    metadata = (await ownedSubmission(d1, "draft", hostAccount)).metadata_json;
    key = `song-artwork/${communityId}/${post}/${JSON.parse(metadata).draftArtwork.version}`;
  } finally { db.close(); }

  const retained = (expected?: Buffer) => async (opened: string) => {
    const copy = new DatabaseSync(join(opened, app), { readOnly: true });
    try { assert.equal(copy.prepare("SELECT metadata_json FROM media_submissions").get()?.metadata_json, metadata); }
    finally { copy.close(); }
    await withStore(opened, async media => {
      assert.equal(await (await media.get(master))?.text(), audio);
      const cover = await media.get(key);
      assert.deepEqual(cover && Buffer.from(await cover.arrayBuffer()), expected ?? null);
    });
  };
  const beforeAudio = (state: "reserved" | "uploading", lease: string | null, problem?: string): CopyFixture => async (_, db) => {
    db.prepare("UPDATE media_submissions SET upload_state=?,object_etag=NULL,upload_lease=?").run(state, lease);
    return problem;
  };
  await checkSiteCopies(folder, scheduled, [
    ["selected replacement", "", retained(selected)],
    ["missing digest", async (_, db) => {
      db.exec("UPDATE media_submissions SET metadata_json=json_remove(metadata_json,'$.draftArtwork.sha256')");
      return key;
    }],
    ["different digest", async (_, db) => {
      db.prepare("UPDATE media_submissions SET metadata_json=json_set(metadata_json,'$.draftArtwork.sha256',?)").run(h("0"));
      return key;
    }],
    ["missing cover version", async (_, db) => {
      db.exec("UPDATE media_submissions SET metadata_json=json_remove(metadata_json,'$.draftArtwork.version')");
      return `song cover for ${post}`;
    }],
    ["changed image", async () => {
      await withStore(folder, media => media.put(key, new Uint8Array(other)));
      return key;
    }, retained(other)],
    ["missing selection", async () => {
      await withStore(folder, async media => {
        await media.delete(key);
        await media.put(`song-artwork/${communityId}/${post}/${randomUUID()}`, new Uint8Array(selected));
        await media.put(key.replace(communityId, h("9")), new Uint8Array(selected));
      });
      return key;
    }, retained()],
    ["reserved", beforeAudio("reserved", null, key)],
    ["active upload", beforeAudio("uploading", "upload", key)],
    ["cleanup owns the upload", beforeAudio("uploading", "cleanup:taken")],
    ["deliberate removal", async (_, db) => {
      await withStore(folder, media => removeSongArtwork(sqliteD1(db) as unknown as D1Database, media, communityId, hostAccount, "draft"));
      return undefined;
    }],
  ], /index/);
});

// Retain the ingest bytes. The feed payload replaces local paths with published references.
async function replayParts(folder: string) {
  const cwd = await mkdtemp(join(folder, "capture-"));
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=size=64x64:rate=8", "-t", "2",
    "-c:v", "libx264", "-threads", "1", "-g", "8", "-f", "hls", "-hls_time", "1", "-hls_segment_type", "fmp4",
    "-hls_fmp4_init_filename", "init.m4s", "-start_number", "1", "-hls_segment_filename", "segment-%d.m4s", "live.m3u8"], { cwd });
  return Promise.all(["init.m4s", "segment-1.m4s", "segment-2.m4s", "live.m3u8"].map(async (path, i) => {
    const bytes = await readFile(join(cwd, path)), sequence = i + 1;
    return { path, sequence, bytes, digest: createHash("sha256").update(bytes).digest("hex"),
      kind: path === "live.m3u8" ? "playlist" : "media", suffix: "/swarm-version/0000000" + sequence + "/" + path };
  }));
}

const replayNode = "https://writer.invalid", gatewayUrl = "https://playback.invalid";
const feedOwner = siteAddresses["live-feed"].slice(2);
type ReplayPart = Awaited<ReturnType<typeof replayParts>>[number];

function replayJournal(id: string, parts: ReplayPart[], closed: boolean, community = "c", gateway = gatewayUrl) {
  const topic = hashText(`pirate-live/${community}/${id}`).slice(2);
  const playlists = parts.filter(p => p.kind === "playlist").map((p, i) => {
    const media = parts.filter(part => part.kind === "media" && part.sequence < p.sequence).reverse();
    const text = media.reduce((body, part) => body.replace(part.path, gateway + "/bzz/" + part.digest + "/"), p.bytes.toString());
    const reference = Buffer.byteLength(text) > 3800 ? hashText(text).slice(2) : undefined;
    const payload = reference ? JSON.stringify({ schema: "pirate.live-playlist-reference/1", reference }) : text;
    return { ...p, text, payload, reference, index: i.toString(16).padStart(16, "0"), hash: hashText(payload).slice(2) };
  });
  const final = playlists.at(-1)!;
  const publication = `INSERT INTO live_swarm_publications
    (community_id,broadcast_id,feed_owner,feed_topic,gateway_url,next_sequence,final_sequence,final_feed_index,final_payload_sha256,final_confirmed_at_ms,created_at_ms,updated_at_ms)
    VALUES('${community}','${id}','${feedOwner}','${topic}','${gateway}',${final.sequence + 1},
      ${closed ? `${final.sequence},'${final.index}','${final.hash}',2` : "NULL,NULL,NULL,NULL"},1,2);`;
  const sql = publication + parts.map(part => {
    const version = playlists.find(p => p.sequence === part.sequence);
    const reference = version ? version.reference : part.digest;
    return `INSERT INTO live_swarm_publication_events
      (community_id,broadcast_id,sequence,path,kind,status,byte_length,received_at_ms,attempts,ingest_sha256,reference,feed_index,payload_sha256,confirmed_at_ms)
      VALUES('${community}','${id}',${part.sequence},'${part.path}','${part.kind}','confirmed',${part.bytes.length},1,1,'${part.digest}',
        ${reference ? `'${reference}'` : "NULL"},${version ? `'${version.index}','${version.hash}'` : "NULL,NULL"},2);`;
  }).join("\n");
  return { sql, topic, final, gateway };
}

// Simulate only the feed wire and its signed envelope. The viewer must select the
// exact slot and verify the returned playlist against the reopened journal and bucket.
async function viewReplay(opened: string, media: R2Bucket, { topic, final, gateway }: ReturnType<typeof replayJournal>, savedGateway = gateway) {
  const feedPrivateKey = (await readFile(join(opened, "state/inputs/live-feed.hex"), "utf8")).slice(2);
  const db = openSqliteD1(join(opened, app)) as unknown as D1Database & { close(): void };
  const site = { installationId: SITE, generation: "1", origin: "https://site.invalid", communityId: "c" };
  const writer = { nodeUrl: replayNode, paidOwner: a("2"), hostWallet: a("3"), feedOwner };
  const identifier = keccak256(`0x${topic}${final.index}`).slice(2);
  const chunk = keccak256(`0x${identifier}${feedOwner}`).slice(2);
  const binding = { ...site, ...writer, async fetch(request: Request) {
    assert.equal(request.method, "GET");
    if (request.url === replayNode + "/chunks/" + chunk) return new Response(final.payload);
    if (final.reference && request.url === replayNode + "/bzz/" + final.reference + "/") return new Response(final.text);
    throw new Error("unexpected replay request");
  } };
  const privateWriter = bindPrivateWriter({ ...site, current: () => binding }, writer);
  const viewer = createSwarmLiveTransport(db, media, { ...writer, privateWriter, gatewayUrl: gateway, feedPrivateKey }, { recoverOnStart: false });
  try {
    const saved = await db.prepare("SELECT gateway_url FROM live_swarm_publications WHERE broadcast_id='replay'").first<{ gateway_url: string }>();
    assert.equal(saved?.gateway_url, savedGateway);
    const row = await db.prepare("SELECT broadcast_json FROM live_broadcasts WHERE broadcast_id='replay'").first<{ broadcast_json: string }>();
    const bytes = await viewer.readPlaylist(JSON.parse(row!.broadcast_json));
    assert.equal(new TextDecoder().decode(bytes!), final.text);
  } finally { viewer.close(); db.close(); }
}

test("a retained replay needs the published playlist, initialization and every referenced segment", async t => {
  const { folder, database } = await smallSite(t), copy = await archiveChecks(folder);
  const parts = await replayParts(folder), broadcast = "live/c/broadcast/replay";
  const view: LiveBroadcastView = { schema: LIVE_BROADCAST_VERSION, id: "replay", communityId: "c", setupId: "s",
    accountId: "a", postId: "p", slug: "slug", postPath: "/posts/slug/", title: "Replay", state: "ended",
    startedAtMs: 1, endedAtMs: 2, createdAtMs: 1, updatedAtMs: 2, replayUntilMs: Date.now() + 86_400_000,
    playlistPath: "live.m3u8", mediaTransport: "swarm" };
  const direct = replayJournal(view.id, parts, true);
  await database(app, `${await readFile(join(root, "apps/community-wizard/infra/migrations/0029_live.sql"), "utf8")}
    INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,admission_state,broadcast_json,created_at_ms,updated_at_ms)
    VALUES('c','replay','s','a','p','slug','ended','${JSON.stringify(view)}',1,1);
    ${direct.sql} ${recordSchema}`);
  t.mock.method(Bee.prototype, "unmarshalSingleOwnerChunk", (bytes: Uint8Array) =>
    ({ payload: new Bytes(bytes), span: { toBigInt: () => BigInt(bytes.length) } }));
  await withStore(folder, async media => {
    const save = (part: typeof parts[number], bytes = part.bytes, digest = part.digest) =>
      media.put(broadcast + part.suffix, new Uint8Array(bytes), { customMetadata: { ingestsha256: digest } });
    for (const part of parts) await save(part);
    // An inline slot carries the whole playlist, even without the local segment reference.
    await database(app, "UPDATE live_swarm_publication_events SET reference=NULL WHERE sequence=3");
    const good = await copy();
    assert.deepEqual(good.problems, []);
    await withStore(good.opened, async returned => {
      await viewReplay(good.opened, returned, direct);
      const cwd = await mkdtemp(join(folder, "play-"));
      for (const part of parts) {
        const file = (await returned.get(broadcast + part.suffix))!;
        assert.equal(file.customMetadata?.ingestsha256, part.digest);
        const bytes = Buffer.from(await file.arrayBuffer());
        assert.deepEqual(bytes, part.bytes);
        await writeFile(join(cwd, part.path), bytes);
      }
      execFileSync("ffmpeg", ["-v", "error", "-xerror", "-protocol_whitelist", "file", "-allowed_extensions", "ALL",
        "-i", "live.m3u8", "-f", "null", "-"], { cwd });
    });
    const missed: string[] = [];
    const check = async (label: string) => {
      const { opened, problems } = await copy();
      if (problems.length !== 1 || problems[0] !== broadcast) missed.push(label);
      return opened;
    };
    // Keep a complete older slot and every object while damaging only the final evidence.
    const bytes = Buffer.from(direct.final.bytes.toString().replace("#EXTM3U", "#EXTM3U\n#" + "x".repeat(3900)));
    const last = { ...direct.final, sequence: 5, suffix: "/swarm-version/00000005/live.m3u8",
      bytes, digest: createHash("sha256").update(bytes).digest("hex") };
    const pointed = replayJournal(view.id, [...parts, last], true);
    assert(pointed.final.reference);
    await save(last);
    const reset = (sql: string) => database(app, "DELETE FROM live_swarm_publications; DELETE FROM live_swarm_publication_events;" + sql);
    for (const [label, damage] of [
      ["publication missing", "DELETE FROM live_swarm_publications"],
      ["final sequence missing", "UPDATE live_swarm_publications SET final_sequence=NULL"],
      ["final slot missing", "UPDATE live_swarm_publications SET final_feed_index=NULL"],
      ["final digest missing", "UPDATE live_swarm_publications SET final_payload_sha256=NULL"],
      ["only older playlist confirmed", "UPDATE live_swarm_publication_events SET status='pending' WHERE sequence=5"],
      ["only older playlist recorded", "DELETE FROM live_swarm_publication_events WHERE sequence=5"],
      ["wrong slot", "UPDATE live_swarm_publication_events SET feed_index='0000000000000000' WHERE sequence=5"],
      ["wrong payload", `UPDATE live_swarm_publication_events SET payload_sha256='${direct.final.hash}' WHERE sequence=5`],
      ["missing initialization reference", "UPDATE live_swarm_publication_events SET reference=NULL WHERE sequence=1"],
      ["missing segment reference", "UPDATE live_swarm_publication_events SET reference=NULL WHERE sequence=3"],
      ["recovered pointer without segment reference", "UPDATE live_swarm_publication_events SET reference=NULL WHERE sequence IN (3,5)"],
    ] as const) {
      await reset(pointed.sql + damage);
      const opened = await check(label);
      if (label === "missing segment reference") await withStore(opened, async returned => {
        for (const part of [...parts, last]) {
          const file = await returned.get(broadcast + part.suffix);
          assert.deepEqual(Buffer.from(await file!.arrayBuffer()), part.bytes);
        }
        await assert.rejects(viewReplay(opened, returned, pointed), /live_playlist_unavailable/);
      });
    }
    await reset(pointed.sql);
    const repaired = await copy();
    assert.deepEqual(repaired.problems, []);
    await withStore(repaired.opened, returned => viewReplay(repaired.opened, returned, pointed));

    for (const journal of [direct, pointed]) {
      const kind = journal.final.reference ? "pointer" : "inline";
      await reset(journal.sql + `UPDATE live_swarm_publications SET feed_owner='${siteAddresses.operator.slice(2)}'`);
      const wrongOwner = await check(kind + " different feed owner");
      await withStore(wrongOwner, returned => assert.rejects(viewReplay(wrongOwner, returned, journal), /live_playlist_unavailable/));

      const withPath = replayJournal(view.id, journal === direct ? parts : [...parts, last], true, "c", gatewayUrl + ":8443/Media/%2F");
      await reset(withPath.sql);
      const accepted = await copy();
      assert.deepEqual(accepted.problems, []);
      await withStore(accepted.opened, returned => viewReplay(accepted.opened, returned, withPath));

      // The viewer compares the saved string exactly. Even an empty query or fragment is disallowed.
      for (const [label, stored] of [
        ["trailing slash", gatewayUrl + "/"], ["leading space", " " + gatewayUrl], ["trailing space", gatewayUrl + " "],
        ["query", gatewayUrl + "?mode=live"], ["fragment", gatewayUrl + "#live"],
        ["empty query", gatewayUrl + "?"], ["empty fragment", gatewayUrl + "#"],
        ["relative path", "/media"], ["insecure remote", "http://playback.invalid"],
      ] as const) {
        await reset(journal.sql + "UPDATE live_swarm_publications SET gateway_url=" + sqlString(stored));
        const opened = await check(kind + " gateway with " + label);
        await withStore(opened, returned => assert.rejects(viewReplay(opened, returned, journal, stored), /live_playlist_unavailable/));
      }
    }

    // Replace the last segment with a distinct valid fragment (an empty MP4 free box).
    // The older feed slot still names the first version. The final pointer names the second.
    const prior = parts[2]!;
    const nextBytes = Buffer.concat([prior.bytes, Buffer.from([0, 0, 0, 8]), Buffer.from("free")]);
    const next = { ...prior, sequence: 5, suffix: "/swarm-version/00000005/" + prior.path,
      bytes: nextBytes, digest: createHash("sha256").update(nextBytes).digest("hex") };
    const closing = { ...last, sequence: 6, suffix: "/swarm-version/00000006/live.m3u8" };
    const replaced = replayJournal(view.id, [...parts, next, closing], true);
    assert(replaced.final.reference);
    assert(replaced.final.text.includes(gatewayUrl + "/bzz/" + next.digest + "/"));
    assert(!replaced.final.text.includes(prior.digest));
    await save(next);
    await save(closing);
    await reset(replaced.sql + "UPDATE live_swarm_publication_events SET reference=NULL WHERE sequence=5");
    const broken = await check("missing replacement reference");
    await withStore(broken, async returned => {
      for (const part of [prior, next]) {
        const file = await returned.get(broadcast + part.suffix);
        assert.deepEqual(Buffer.from(await file!.arrayBuffer()), part.bytes);
      }
      await assert.rejects(viewReplay(broken, returned, replaced), /live_playlist_unavailable/);
    });
    await database(app, `UPDATE live_swarm_publication_events SET reference='${next.digest}' WHERE sequence=5`);
    const restored = await copy();
    assert.deepEqual(restored.problems, []);
    await withStore(restored.opened, returned => viewReplay(restored.opened, returned, replaced));
    await media.delete(broadcast + next.suffix);
    await media.delete(broadcast + closing.suffix);
    await reset("");
    await database(app, "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.mediaTransport','local-service')");
    assert.deepEqual((await copy()).problems, []);
    await database(app, `UPDATE live_broadcasts SET broadcast_json=json_set('${JSON.stringify(view)}','$.replayPending',1)`);
    await reset(replayJournal(view.id, parts, false).sql);
    assert.deepEqual((await copy()).problems, []);
    await database(app, `UPDATE live_broadcasts SET broadcast_json='${JSON.stringify(view)}'`);
    await reset(direct.sql);
    await media.delete(broadcast + last.suffix);
    for (const part of parts) {
      await media.delete(broadcast + part.suffix);
      await check(part.path + " missing");
      await media.put(broadcast + part.suffix, new Uint8Array(part.bytes));
      await check(part.path + " missing ingest metadata");
      await save(part, Buffer.alloc(0));
      await check(part.path + " empty");
      await save(part, part.bytes.subarray(0, -1));
      await check(part.path + " truncated");
      const other = Buffer.from(part.bytes);
      other[0] = other[0]! ^ 1;
      await save(part, other, createHash("sha256").update(other).digest("hex"));
      await check(part.path + " replaced");
      await save(part);
    }
    const playlist = parts.at(-1)!;
    const invalid = Buffer.from("#EXTM3U\n#EXT-X-ENDLIST\n"), digest = createHash("sha256").update(invalid).digest("hex");
    await save(playlist, invalid, digest);
    await database(app, `UPDATE live_swarm_publication_events SET byte_length=${invalid.length},ingest_sha256='${digest}' WHERE kind='playlist'`);
    await check("playlist with no playable media");
    await save(playlist);
    await database(app, `UPDATE live_swarm_publication_events SET byte_length=${playlist.bytes.length},ingest_sha256='${playlist.digest}' WHERE kind='playlist'`);
    // The object is intact but the publication evidence for the last segment is gone.
    await database(app, "DELETE FROM live_swarm_publication_events WHERE path='segment-2.m4s'");
    await check("unrecorded segment");
    await database(app, "DELETE FROM live_swarm_publication_events WHERE kind='playlist'");
    await check("unrecorded playlist");
    await database(app, "DELETE FROM live_swarm_publication_events");
    await check("empty journal");
    await database(app, "UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json,'$.replayLostAtMs',1)");
    assert.deepEqual((await copy()).problems, []);
    await database(app, `UPDATE live_broadcasts SET broadcast_json='{"replayUntilMs":1}'`);
    assert.deepEqual((await copy()).problems, []);
    assert.deepEqual(missed, []);
  });
});

for (const issuer of ["host", "payer"] as const)
test("archive and same-writer return of a Live receipt link issued by the " + issuer, { timeout: 120_000 }, async t => {
  const folder = await mediaSite(t, ["0029_live.sql", "0031_live_paid_orders.sql"], login);
  await checkLiveLink(issuer, folder, context, headers, withStore, archiveChecks);
});

async function paidLiveSite(t: TestContext, id: string) {
  const { communityId } = context;
  return mediaSite(t, ["0029_live.sql", "0031_live_paid_orders.sql"], `
    INSERT INTO live_paid_orders(community_id,setup_id,account_id,host_wallet,owner,payer,nonce,
      price_per_block,per_chunk,first_block,last_block,expires_ms,tx,height,block_hash,log_index)
    VALUES('${communityId}','${id}','${hostAccount}','${hostWallet}','${paidOwner}','${a("3")}','${h("4")}','1','1',1,2,3,'${h("5")}',1,'${h("6")}',1);`);
}

// Only the default for newly created setups differs in this release. Both
// readers must still accept a paid setup sold under the other default.
async function shorterReplayRelease() {
  const live = new URL("../services/community-live.ts?short", import.meta.url).href;
  const copy = new URL("../deploy/linux/community-copy.ts?short", import.meta.url).href;
  const setup = new URL("../services/community-live-setup.ts?short", import.meta.url).href;
  const receipt = new URL("../services/community-live-receipt.ts", import.meta.url).href;
  const policy = `export * from "${receipt}"; export const replayHours = 24;`;
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === live || context.parentURL === copy || context.parentURL === setup) {
        if (name.endsWith("/community-live-setup.ts")) return { shortCircuit: true, url: setup };
        if (name === "./community-live-receipt.ts")
          return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(policy) };
      }
      return next(name, context);
    },
  });
  try {
    const api: typeof import("../services/community-live.ts") = await import(live);
    const archive: typeof import("../deploy/linux/community-copy.ts") = await import(copy);
    return { serve: api.communityLiveApi, write: archive.writeCommunityCopy };
  } finally { hooks.deregister(); }
}

for (const [savedHours, defaultHours] of [[72, 24], [24, 72]] as const)
test(`a paid ${savedHours}-hour replay survives copy, start and retry with a ${defaultHours}-hour default`, async t => {
  const { serve, write } = defaultHours === 24 ? await shorterReplayRelease() :
    { serve: communityLiveApi, write: writeCommunityCopy };
  const { communityId, origin } = context, id = randomUUID(), payer = a("3"), order = h("4");
  const folder = await paidLiveSite(t, id);
  await withStore(folder, media => media.put(`live/${communityId}/setup/${id}.json`, JSON.stringify({
    schema: LIVE_VERSION, id, communityId, accountId: hostAccount, paidOwner,
    title: "Broadcast", createdAtMs: 1, updatedAtMs: 1, replayHours: savedHours,
  })));
  const { done, opened } = await copyAndOpen(folder, roomy, undefined, await mkdtemp(join(folder, "copy-")), undefined, write);
  assert.deepEqual(done.notComplete, []);
  await withStore(opened, async media => {
    const db = openSqliteD1(join(opened, app)) as unknown as D1Database & { close(): void };
    const nodeUrl = "https://writer.invalid", feedPrivateKey = hashText("public test fixture only").slice(2);
    const liveTransport = createSwarmLiveTransport(db, media, { paidOwner, hostWallet, nodeUrl, gatewayUrl: nodeUrl, feedPrivateKey },
      { recoverOnStart: false });
    try {
      await db.prepare(login).run();
      const capture = randomUUID();
      const call = async (suffix: string, status: number, body?: string) => {
        const response = await serve(new Request(origin + "/api/live/setup" + suffix, {
          method: suffix === "/" + id ? "GET" : "POST", body,
          headers: { ...headers, "x-live-capture": capture, ...(body ? { "content-type": "application/json" } : {}) },
        }), { DB: db, MEDIA: media, LIVE_HOST_WALLET: hostWallet, LIVE_PAID_OWNER: paidOwner,
          LIVE_SWARM_NODE_URL: nodeUrl, LIVE_SWARM_GATEWAY_URL: nodeUrl, LIVE_SWARM_FEED_PRIVATE_KEY: feedPrivateKey },
        context, (value, code) => Response.json(value, { status: code ?? 200 }),
        async () => ({ ports: { liveTransport } }), Date.now,
        { owner: paidOwner, async read() {
          const now = Date.now();
          return { community: communityId, setup: keccak256(toHex(JSON.stringify([communityId, id]))),
            accountId: hostAccount, hostWallet, owner: paidOwner, payer, order, tx: h("5"),
            chainId: 100, finalized: true, total: "2097152", verifiedAt: now, observedAt: now, fundedUntilMs: now + 604_800_000,
            batch: keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [payer, order])) };
        } });
        assert.equal(response?.status, status);
        return await response!.json() as { setup: { replayHours: number }; broadcast: { id: string; startedAtMs: number; replayUntilMs: number } };
      };
      const fresh = await call("", 201, JSON.stringify({ requestId: randomUUID(), title: "New broadcast" }));
      assert.equal(fresh.setup.replayHours, defaultHours);
      assert.equal((await call("/" + id, 200)).setup.replayHours, savedHours);
      const path = "/" + id + "/go-live";
      const started = await call(path, 201);
      assert.equal(started.setup.replayHours, savedHours);
      assert.equal(started.broadcast.replayUntilMs, started.broadcast.startedAtMs + savedHours * 3_600_000);
      const retry = await call(path, 200);
      assert.equal(retry.setup.replayHours, savedHours);
      assert.equal(retry.broadcast.id, started.broadcast.id);
      assert.equal(retry.broadcast.replayUntilMs, started.broadcast.replayUntilMs);
    } finally { liveTransport.close(); db.close(); }
  });
});

// Even a matching digest can describe an unusable setup. Check a real return
// through the host start route, stopping at the simulated purchase reader.
for (const scheduled of [false, true])
test(`${scheduled ? "scheduled" : "manual"} copies require readable paid Live setups for the right order`, { timeout: 120_000 }, async t => {
  const id = randomUUID(), { communityId, origin } = context, key = `live/${communityId}/setup/${id}.json`;
  const setup = { schema: LIVE_VERSION, id, communityId, accountId: hostAccount, paidOwner,
    title: "Broadcast", createdAtMs: 1, updatedAtMs: 1, replayHours: 72 };
  const folder = await paidLiveSite(t, id);
  const save = (body: string, valid = false): CopyFixture => async () => {
    await withStore(folder, media => media.put(key, body));
    return valid ? undefined : key;
  };
  await checkSiteCopies(folder, scheduled, [
    ["valid", save(JSON.stringify(setup), true), opened => withStore(opened, async media => {
      const db = openSqliteD1(join(opened, app)) as unknown as D1Database & { close(): void };
      const nodeUrl = "https://writer.invalid", feedPrivateKey = hashText("public test fixture only").slice(2);
      const liveTransport = createSwarmLiveTransport(db, media, { paidOwner, hostWallet, nodeUrl, gatewayUrl: nodeUrl, feedPrivateKey },
        { recoverOnStart: false });
      try {
        await db.prepare(login).run();
        const seen: unknown[] = [];
        const request = new Request(origin + "/api/live/setup/" + id + "/go-live", {
          method: "POST", headers: { ...headers, "x-live-capture": randomUUID() } });
        await assert.rejects(communityLiveApi(request, { DB: db, MEDIA: media, LIVE_HOST_WALLET: hostWallet,
          LIVE_PAID_OWNER: paidOwner, LIVE_SWARM_NODE_URL: nodeUrl, LIVE_SWARM_GATEWAY_URL: nodeUrl,
          LIVE_SWARM_FEED_PRIVATE_KEY: feedPrivateKey }, context, value => Response.json(value),
          async () => ({ ports: { liveTransport } }), Date.now,
          { owner: paidOwner, async read(scope) { seen.push(scope); return null; } }), /live_purchase_required/);
        assert.deepEqual(seen, [{ communityId, accountId: hostAccount, hostWallet, setupId: id }]);
      } finally { liveTransport.close(); db.close(); }
    })],
    ["shortest replay", save(JSON.stringify({ ...setup, replayHours: 1 }), true)],
    ["older setup", save(JSON.stringify({ ...setup, replayHours: undefined }), true)],
    ["invalid replay duration", save(JSON.stringify({ ...setup, replayHours: 0 }))],
    ["empty", save("")], ["malformed", save("{")],
    ["wrong owner", save(JSON.stringify({ ...setup, paidOwner: a("7") }))],
    ["wrong account", save(JSON.stringify({ ...setup, accountId: "other" }))],
    ["wrong community", save(JSON.stringify({ ...setup, communityId: h("8") }))],
    ["wrong setup", save(JSON.stringify({ ...setup, id: randomUUID() }))],
    ["invalid title", save(JSON.stringify({ ...setup, title: null }))],
  ]);
});

// Ways to fail: a payment whose Live can no longer start is not told; an unpaid order,
// or one whose Live took place, is; a broadcast that never began counts as one that did.
test("a paid Live that has not begun needs its setup in the copy", async t => {
  const { folder, database, notComplete } = await smallSite(t), one = "state/data/db/one.sqlite";
  const migration = (name: string) => readFile(join(root, "apps/community-wizard/infra/migrations", name), "utf8");
  const order = (id: string, paid: boolean) => `INSERT INTO live_paid_orders(community_id,setup_id,account_id,host_wallet,owner,payer,nonce,
    price_per_block,per_chunk,first_block,last_block,expires_ms,tx,height,block_hash,log_index)
    VALUES('c','${id}','a','h','o','p','${id}','1','1',1,2,3,${paid ? `'t-${id}',1,'b',1` : "NULL,NULL,NULL,NULL"});`;
  const broadcast = (id: string, state: string) => `INSERT INTO live_broadcasts(community_id,broadcast_id,setup_id,account_id,post_id,slug,
    admission_state,broadcast_json,created_at_ms,updated_at_ms) VALUES('c','${id}','${id}','a','${id}','${id}','${state}','{}',1,1);`;
  await database(one, ["CREATE TABLE setup_schema(version INTEGER);", ...await Promise.all(["0011_manual_rewards.sql", "0029_live.sql",
    "0031_live_paid_orders.sql"].map(migration)), "PRAGMA foreign_keys=OFF;", order("waiting", true), order("failed", true), order("done", true),
    order("unpaid", false), broadcast("failed", "unpublished"), broadcast("done", "ended"), recordSchema].join("\n"));
  const ids = ["failed", "waiting"], key = (id: string) => `live/c/setup/${id}.json`;
  await withStore(folder, media => media.put("other", "{}"));
  assert.deepEqual((await notComplete()).map(row => row.object).sort(), ids.map(key));
  await withStore(folder, async media => {
    for (const id of ids) await media.put(key(id), JSON.stringify({ schema: LIVE_VERSION, id, communityId: "c",
      accountId: "a", paidOwner: "o", title: "Live", replayHours: 72, createdAtMs: 1, updatedAtMs: 1 }));
  });
  assert.deepEqual(await notComplete(), []);
});

// Ways to fail: a missing song cover, profile avatar or profile cover is not named in
// notComplete; an index that vanished on a site with only profile pictures is not
// noticed; a replaced or removed cover or profile picture raises a false warning.
test("a copy names a missing song cover or profile picture, and ignores replaced or removed ones", { timeout: 120_000 }, async t => {
  const { folder, database, notComplete } = await smallSite(t);
  const one = "state/data/db/one.sqlite";
  const copy = await archiveChecks(folder);
  const migration = (name: string) => readFile(join(root, "apps/community-wizard/infra/migrations", name), "utf8");
  const { communityId, origin, identity } = INSTALLATION;
  const ownerWallet = `0x${"22".repeat(20)}` as const;
  const memberWallet = `0x${"33".repeat(20)}` as const;
  const ownerAuthor = `0x${"44".repeat(32)}` as const;
  const memberAuthor = `0x${"55".repeat(32)}` as const;
  const sessionToken = "aa".repeat(32);
  const csrf = "bb".repeat(32);

  await database(one, [
    "DROP TABLE application_identity;",
    ...await Promise.all(["0001_setup.sql", "0002_first_song.sql", "0008_karaoke.sql", "0019_community_profiles.sql"].map(migration)), recordSchema + ";",
    identity + ";",
    `INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acct-owner','${ownerAuthor}',1),('acct-member','${memberAuthor}',1);`,
    `INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES('bind-owner','acct-owner','moss',6343,'${ownerWallet}',1),('bind-member','acct-member','moss',6343,'${memberWallet}',1);`,
    `INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES('${hashText(sessionToken)}','${communityId}','${origin}','acct-owner','bind-owner','${csrf}',9999999999999),('${hashText("cc".repeat(32))}','${communityId}','${origin}','acct-member','bind-member','${"dd".repeat(32)}',9999999999999);`,
  ].join("\n"));

  const sqliteD1 = openSqliteD1(join(folder, one));
  const d1 = sqliteD1 as unknown as D1Database;
  const running = site(join(folder, "state"));
  t.after(async () => { sqliteD1.close(); await running.dispose(); });
  const media = await running.getR2Bucket("MEDIA") as unknown as R2Bucket;
  const png = (red: number) => encodeProfilePng({ width: 1, height: 1, pixels: Buffer.from([red, 20, 30, 255]) });

  // Song covers: replaced before seal, removed before seal, and an unsealed draft cover.
  const picture = (sig: number[], fill: number) => {
    const bytes = new Uint8Array(512).fill(fill);
    bytes.set(sig);
    return new Request(`${origin}/artwork`, { method: "PUT", body: bytes });
  };
  const insertSubmission = async (id: string, postId: string, objectKey: string) => {
    const audio = new Uint8Array(128), sha256 = "0x" + createHash("sha256").update(audio).digest("hex");
    const { etag } = (await media.put(objectKey, audio, { customMetadata: { sha256 } }))!;
    await d1.prepare(
      `INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,object_etag,upload_state,created_at)
       VALUES(?,'acct-owner',?,?,?,?,'${JSON.stringify({ acceptedPolicy: UNREGISTERED_OWNER_POLICY_VERSION })}','${ownerWallet}','null',?,128,?,?,'uploaded',1)`,
    ).bind(id, ownerAuthor, postId, id, hashText(id), sha256, objectKey, etag).run();
  };
  const sealWithCurrentDraft = async (id: string, jobId: string) => {
    const row = await d1.prepare("SELECT metadata_json FROM media_submissions WHERE submission_id=?").bind(id).first<{ metadata_json: string }>();
    const { draftArtwork, ...rest } = JSON.parse(row!.metadata_json) as { draftArtwork?: { sha256: `0x${string}`; version: string }; [k: string]: unknown };
    await d1.prepare("UPDATE media_submissions SET upload_state='sealed',metadata_json=?,sealed_at=1 WHERE submission_id=?").bind(canonical(rest), id).run();
    const authority = { communityId, ...(draftArtwork ? { artwork: draftArtwork } : {}) };
    await d1.prepare("INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at) VALUES(?,?,?,?,'published',1,1,1)")
      .bind(jobId, id, hashText(jobId), canonical(authority)).run();
    return draftArtwork;
  };

  const keptPost = `0x${"66".repeat(32)}` as const;
  const removedPost = `0x${"77".repeat(32)}` as const;
  const draftPost = `0x${"88".repeat(32)}` as const;
  await insertSubmission("sub-kept", keptPost, "staging/sub-kept/audio");
  await saveSongArtwork(d1, media, communityId, "acct-owner", "sub-kept", picture([0xff, 0xd8, 0xff, 0xe0], 1));
  await saveSongArtwork(d1, media, communityId, "acct-owner", "sub-kept", new Request(origin, { method: "PUT", body: new Uint8Array(png(2)) }));
  const sealedArtwork = await sealWithCurrentDraft("sub-kept", "job-kept");
  assert(sealedArtwork);
  const sealedCoverKey = artworkKey(communityId, keptPost, sealedArtwork);

  await insertSubmission("sub-removed", removedPost, "staging/sub-removed/audio");
  await saveSongArtwork(d1, media, communityId, "acct-owner", "sub-removed", picture([0xff, 0xd8, 0xff, 0xe0], 3));
  await removeSongArtwork(d1, media, communityId, "acct-owner", "sub-removed");
  assert.equal(await sealWithCurrentDraft("sub-removed", "job-removed"), undefined);

  await insertSubmission("sub-draft", draftPost, "staging/sub-draft/audio");
  await saveSongArtwork(d1, media, communityId, "acct-owner", "sub-draft", picture([0xff, 0xd8, 0xff, 0xe0], 4));

  // Profile pictures: uploaded, replaced, member-removed, and operator-removed.
  const store = new CommunityProfileStore(d1, { communityId, origin });
  const ownerSession = {
    session_hash: hashText(sessionToken),
    account_id: "acct-owner",
    binding_id: "bind-owner",
    csrf_token: csrf,
    expires_at: 9999999999999,
    author_id: ownerAuthor,
    wallet: ownerWallet,
  };
  const memberSession = {
    session_hash: hashText("cc".repeat(32)),
    account_id: "acct-member",
    binding_id: "bind-member",
    csrf_token: "dd".repeat(32),
    expires_at: 9999999999999,
    author_id: memberAuthor,
    wallet: memberWallet,
  };
  const pixel = (r: number) => ({
    publicConsent: true as const,
    width: 1,
    height: 1,
    rgbaBase64: Buffer.from([r, 20, 30, 255]).toString("base64"),
  });

  const first = await saveProfile(
    store,
    ownerSession,
    profileMutation({ mutationId: randomUUID(), expectedRevision: 0, displayName: "Owner", bio: null, avatarRef: null, coverRef: null, uploads: { avatar: pixel(10), cover: pixel(20) } }, origin),
    media,
    () => 1,
  );
  // Replace avatar (old ref stays in community_profile_mutations) and remove cover.
  const second = await saveProfile(
    store,
    ownerSession,
    profileMutation({ mutationId: randomUUID(), expectedRevision: first.profile.revision, displayName: "Owner", bio: null, avatarRef: null, coverRef: null, uploads: { avatar: pixel(30) } }, origin),
    media,
    () => 2,
  );
  assert(second.profile.avatarRef);
  assert.equal(second.profile.coverRef, null);
  const ownerAvatarKey = `profile-media/${communityId}${second.profile.avatarRef}`;

  // Second member uploads both, then the operator removes the avatar while leaving the cover.
  const memberSaved = await saveProfile(
    store,
    memberSession,
    profileMutation({ mutationId: randomUUID(), expectedRevision: 0, displayName: "Member", bio: null, avatarRef: null, coverRef: null, uploads: { avatar: pixel(40), cover: pixel(50) } }, origin),
    media,
    () => 3,
  );
  assert(memberSaved.profile.avatarRef && memberSaved.profile.coverRef);
  await removeProfileMedia(
    new Request(`${origin}/api/profile/operator/remove-media`, {
      method: "POST",
      headers: {
        origin,
        cookie: `__Host-community_session=${sessionToken}`,
        "x-csrf-token": csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ mediaRef: memberSaved.profile.avatarRef, expectedRevision: memberSaved.profile.revision }),
    }),
    {
      db: d1,
      context: { communityId, origin },
      publicPosts: async () => ({ communityId, posts: [] }),
      media,
      freshController: async () => ownerWallet,
      now: () => 4,
    },
  );
  const memberCoverKey = `profile-media/${communityId}${memberSaved.profile.coverRef}`;

  // Healthy site after all replacements and removals: zero false warnings.
  assert.deepEqual(await notComplete(), []);

  const keys = [sealedCoverKey, ownerAvatarKey, memberCoverKey];
  const saved = await Promise.all(keys.map(async key => {
    const object = (await media.get(key))!;
    return { key, bytes: await object.arrayBuffer(), customMetadata: object.customMetadata };
  }));
  const restore = async () => {
    for (const { key, bytes, customMetadata } of saved) await media.put(key, bytes, { customMetadata });
  };
  await media.delete(sealedCoverKey);
  assert.deepEqual(await notComplete(), [{ object: sealedCoverKey, reason: "the site's index of media does not name it" }]);
  await restore();
  await media.delete([ownerAvatarKey, memberCoverKey]);
  assert.deepEqual((await notComplete()).map(row => row.object).sort(), [ownerAvatarKey, memberCoverKey].sort());
  const damage = [];
  for (const body of [new Uint8Array(), new Uint8Array(80), new Uint8Array(png(90))]) {
    for (const { key, customMetadata } of saved) await media.put(key, body, { customMetadata });
    damage.push((await copy()).problems);
  }
  await restore();
  const good = await copy();
  assert.deepEqual(good.problems, []);
  await withStore(good.opened, async returned => {
    assert(png(2).equals(Buffer.from(await (await returned.get(sealedCoverKey))!.arrayBuffer())));
    const reopened = openSqliteD1(join(good.opened, one));
    try {
      const db = reopened as unknown as D1Database;
      const cover = await postArtwork(db, returned, communityId, keptPost);
      assert(cover && png(2).equals(cover.bytes));
      assert.equal(await postArtwork(db, returned, communityId, removedPost), undefined);
    } finally { reopened.close(); }
    for (const [ref, red] of [[second.profile.avatarRef, 30], [memberSaved.profile.coverRef, 50]] as const) {
      assert(ref);
      const image = await readProfileImage(returned, communityId, ref);
      assert(image && png(red).equals(Buffer.from(image)));
    }
  });
  const locators = [];
  for (const path of ["$.artwork.version", "$.communityId"]) {
    await d1.prepare("UPDATE publication_jobs SET authority_json=json_remove(authority_json,?) WHERE job_id='job-kept'").bind(path).run();
    locators.push((await copy()).problems);
    await d1.prepare("UPDATE publication_jobs SET authority_json=? WHERE job_id='job-kept'")
      .bind(canonical({ communityId, artwork: sealedArtwork })).run();
  }
  assert.deepEqual(locators, [["song cover"], ["song cover"]]);
  // The keys can even survive in the index without a backing file.
  const objects = join(folder, "state/data/objects");
  const file = (await readdir(objects, { recursive: true })).find(path => path.endsWith(".sqlite"));
  assert(file);
  const index = new DatabaseSync(join(objects, file));
  try {
    const clear = index.prepare("UPDATE _mf_objects SET blob_id=NULL,size=0 WHERE key=?");
    for (const key of keys) assert.equal(clear.run(key).changes, 1);
    damage.push((await copy()).problems);
    assert.deepEqual(damage, Array(4).fill(keys.sort()));
  } finally { index.close(); }

  // Site with only a profile picture (no songs yet) and the entire media index missing.
  const onlyProfile = await smallSite(t);
  await onlyProfile.database(one, [
    "DROP TABLE application_identity;",
    ...await Promise.all(["0001_setup.sql", "0002_first_song.sql", "0019_community_profiles.sql"].map(migration)), recordSchema + ";",
    identity + ";",
    `INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acct-owner','${ownerAuthor}',1);`,
    `INSERT INTO community_profiles(community_id,account_id,revision,avatar_ref,cover_ref) VALUES('${communityId}','acct-owner',1,'${second.profile.avatarRef}',NULL);`,
  ].join("\n"));
  assert.deepEqual(
    (await onlyProfile.notComplete()).map(row => row.object).sort(),
    [ownerAvatarKey, "state/data/objects"].sort(),
  );
});

// Ways to fail: the owner learns only at the return that no copy since the renewal can
// come back; a site that was never renewed is told so.
test("a copy of a site whose publishing permission was renewed says that it cannot come back", async t => {
  const { folder, notComplete } = await smallSite(t);
  assert.deepEqual(await notComplete(), []);
  const told = [{ object: "publishing permission", reason: "it was renewed, and a return cannot bring such a site back yet" }];
  for (const path of ["state/service/service-secrets/managed-inputs.json.renewal", "state/plans/web2-renewal-promotion.json"]) {
    await put(folder, { [path]: "{}" });
    assert.deepEqual(await notComplete(), told, path);
    await rm(join(folder, path));
  }
});

// The installed backend still requires approval after the optional agent file disappears.
test("attended posting and every carried host survive a reopened copy", async t => {
  const { folder } = await smallSite(t);
  const record = "state/service/service-secrets/managed-inputs.json", credential = "keys/roles/service-auth.txt";
  const request = record + ".attended-request", proof = record + ".attended-proof";
  const first = "setup/public/host-0123456789abcdef/", agent = first + "agent.json";
  const second = "setup/public/host-fedcba9876543210/", provision = second + "provision.json";
  const token = "c".repeat(43);
  const fixture = await renewalFixture(token, { publisher: siteAddresses.publisher as `0x${string}`, attendedInstallationId: SITE });
  const installed = fixture.installed(fixture.config("offline-admission", fixture.clock.now - 30, fixture.clock.now + 3600));
  const gate = { managedInputsFile: join(folder, record), inputsTrust: fixture.host.trust };
  const packet = { commitment: hashText("install"), initialized: hashText("initialized"), record: installed };
  const receiver = { ...gate, schema: "pirate.attended-managed-import/1", installationId: SITE, planDigest: "a".repeat(64),
    credential: installed.body.registration.body.credential, registrationHash: fixture.transactionHash, sealDigest: hashJson(packet) };
  const approval = hashJson(receiver);
  const hint = JSON.stringify({ keys: [{ ref: "service-auth", attended: gate }] });
  await put(folder, { [credential]: token, [agent]: hint, [request]: canonical({ packet, receiver, approval }),
    [BACKEND]: JSON.stringify({ ...JSON.parse(String(KEPT[BACKEND])), managedInputsFile: gate.managedInputsFile, managedInputsTrust: gate.inputsTrust }) });
  const copy = await archiveChecks(folder, { ...RUNTIME, approval: gate });
  assert.deepEqual((await copy()).problems, [], "staged but not approved");
  const proposal = await firstImport(gate, SITE);
  assert(proposal);
  const mac = await verifyAttendedRole(gate, SITE, Buffer.from(token), approval);
  await put(folder, { [record]: canonical(installed), [proof]: canonical({ receipt: proposal.receipt, mac }) });
  await verifyAttendedRole(gate, SITE, Buffer.from(token));
  const files = { credential, request, proof, record };
  const read = async (base: string) => ({ credential: await readFile(join(base, credential)), request: await readFile(join(base, request)),
    proof: await readFile(join(base, proof)), record: await readFile(join(base, record)) });
  const whole = await read(folder), good = await copy();
  assert.deepEqual(good.problems, []);
  const opened = await read(good.opened);
  assert.deepEqual(opened, whole);
  assert.deepEqual(refusedApproval(gate, SITE, opened), []);
  const missed: string[] = [];
  const check = async (label: string, expected: string[]) => {
    const result = await copy();
    if (JSON.stringify(result.problems) !== JSON.stringify(expected.sort())) missed.push(label);
    return result.opened;
  };
  const remove = (path: string) => rm(join(folder, path), { force: true });
  for (const [label, absent, broken] of [
    ["missing agent and proof", [proof], undefined], ["malformed agent and missing proof", [proof], "{"],
    ["missing proof", [proof], hint], ["missing credential", [credential], hint], ["missing request", [request], hint],
    ["missing all posting files", Object.values(files), undefined],
  ] as const) {
    if (broken === undefined) await remove(agent);
    else await put(folder, { [agent]: broken });
    for (const path of absent) await remove(path);
    const saved = await check(label, [...absent]);
    for (const [part, path] of Object.entries(files)) {
      if (absent.some(name => name === path)) await assert.rejects(readFile(join(saved, path)), { code: "ENOENT" });
      else assert.deepEqual(await readFile(join(saved, path)), whole[part as keyof typeof files]);
      await put(folder, { [path]: whole[part as keyof typeof files] });
    }
  }
  await put(folder, { [agent]: hint });
  for (const part of ["record", "proof"] as const) {
    const path = files[part];
    await put(folder, { [path]: "{}" });
    const saved = await check("damaged " + part, [path]);
    assert.deepEqual(refusedApproval(gate, SITE, await read(saved)), [part]);
    await put(folder, { [path]: whole[part] });
  }

  // Whitespace changes the byte count without changing the receipt or MAC.
  for (const size of [2 ** 20, 2 ** 20 + 1]) {
    const padded = Buffer.concat([whole.proof, Buffer.alloc(size - whole.proof.length, 32)]);
    await put(folder, { [proof]: padded });
    const verify = verifyAttendedRole(gate, SITE, whole.credential);
    if (size === 2 ** 20) await verify;
    else await assert.rejects(verify, /backend_file_changed/);
    const saved = await check("proof bytes " + size, size === 2 ** 20 ? [] : [proof]);
    assert.deepEqual(await read(saved), { ...whole, proof: padded });
  }
  await put(folder, { [proof]: whole.proof });

  // A manual delivery has the same managed configuration but only these two files.
  const role = { ref: "service-auth", generation: 1, bytes: 43, path: join(folder, credential) };
  await remove(request);
  await remove(proof);
  for (const keys of [[], [{ ...role, attended: null }], [{ ...role, path: role.path + ".other" }]]) {
    await put(folder, { [agent]: JSON.stringify({ keys }) });
    await check("damaged manual role", [request, proof]);
  }
  await put(folder, { [agent]: JSON.stringify({ keys: [role] }) });
  const manual = await check("manual delivery with managed inputs", []);
  assert.deepEqual(await readFile(join(manual, credential)), whole.credential);
  assert.deepEqual(await readFile(join(manual, record)), whole.record);
  for (const file of [request, proof]) await assert.rejects(readFile(join(manual, file)), { code: "ENOENT" });
  await put(folder, { [agent]: hint, [request]: whole.request, [proof]: whole.proof });

  const retained = second + "receipt.json";
  await put(folder, { [retained]: "{}" });
  const partial = await check("second host missing provision", [provision]);
  assert.equal(await readFile(join(partial, retained), "utf8"), "{}");
  await assert.rejects(readFile(join(partial, provision)), { code: "ENOENT" });
  await put(folder, { [provision]: JSON.stringify({ ...JSON.parse(PROVISION), rpcTransportUrl: "invalid" }) });
  const malformed = await check("second host malformed provision", [provision]);
  const raw = await readFile(join(malformed, provision), "utf8");
  assert.throws(() => returnedHost(raw));
  await put(folder, { [provision]: PROVISION });
  const repaired = await copy();
  assert.deepEqual(repaired.problems, []);
  for (const host of [first, second])
    assert.deepEqual(returnedHost(await readFile(join(repaired.opened, host, "provision.json"), "utf8")), JSON.parse(PROVISION));
  assert.deepEqual(refusedApproval(gate, SITE, await read(repaired.opened)), []);
  assert.deepEqual(missed, []);
});

test("archive distinguishes a pending request from lost approval after publishing activation", async t => {
  const { folder } = await smallSite(t), copy = await archiveChecks(folder);
  const record = "state/service/service-secrets/managed-inputs.json", request = record + ".attended-request";
  const applied = "state/plans/web2-publishing-activation-applied.json", credential = "keys/roles/service-auth.txt";
  const agent = "setup/public/host-0123456789abcdef/agent.json";
  await put(folder, { [agent]: JSON.stringify({ keys: [{ ref: "service-auth", attended: { managedInputsFile: record } }] }),
    [request]: "{}", [credential]: "c".repeat(43) });
  const { applied: practice, live, signed, backend, admission, activation, publishingText,
    published: receipt } = await practiceRestartRecords();
  await put(folder, { [BACKEND]: backend, [practiceReceipt]: practiceLine(practice), [practiceSidecar]: practiceLine(live) });
  assert.deepEqual((await copy()).problems, [], "still waiting for publishing approval");
  await put(folder, { [applied]: practiceLine(receipt), [admission]: publishingText(activation), [practiceAdmission]: signed + "\n",
    [practiceReceipt]: practiceLine({ ...practice, publishingActivationDigest: receipt.activationDigest }) });
  const partial = await copy();
  for (const path of [request, credential, applied])
    assert.deepEqual(await readFile(join(partial.opened, path)), await readFile(join(folder, path)));
  assert.deepEqual(partial.problems, [record, record + ".attended-proof"]);
});

// Ways to fail: the copy of a site that cannot post is called whole; it is refused, so the
// owner has no new copy at all; a site that was not approved yet, or was installed by
// hand, is told that something is missing.
test("a copy of an approved site names what is missing for posting", async t => {
  const { folder, notComplete } = await smallSite(t);
  const inputs = "state/service/service-secrets/managed-inputs.json", credential = "keys/roles/service-auth.txt";
  const request = inputs + ".attended-request", proof = inputs + ".attended-proof", agent = "setup/public/host-0123456789abcdef/agent.json";
  const agentWith = (attended: object) => JSON.stringify({ keys: [{ ref: "channel" }, { ref: "service-auth", ...attended }] });
  const take = (path: string) => rm(join(folder, path));
  await put(folder, { [agent]: agentWith({ attended: { managedInputsFile: "/inputs" } }), [credential]: "c".repeat(43) });
  assert.deepEqual(await notComplete(), [], "nothing was delivered yet");
  await put(folder, { [request]: "{}" });
  assert.deepEqual(await notComplete(), [], "delivered, and not approved yet");
  await put(folder, { [proof]: "{}", [inputs]: "{}" });
  assert.deepEqual(await notComplete(), [], "approved and whole");
  const told = (...paths: string[]) => paths.map(object => ({ object, reason: "it is missing on the server, and nobody can post without it" }));
  for (const path of [credential, request, proof]) {
    await take(path);
    assert.deepEqual(await notComplete(), told(path));
    await put(folder, { [path]: path === credential ? "c".repeat(43) : "{}" });
  }
  // The proof shows that the site was approved.
  await take(inputs);
  assert.deepEqual(await notComplete(), told(inputs));
  await take(proof);
  assert.deepEqual(await notComplete(), [], "a request alone waits for the owner");
  await put(folder, { [inputs]: "{}" });
  for (const path of [credential, request]) await take(path);
  assert.deepEqual(await notComplete(), told(credential, request, proof));
  await put(folder, { [agent]: agentWith({}) });
  assert.deepEqual(await notComplete(), [], "installed by hand");
});

test("no copy without a key that the site is configured with, also when it goes after the last look at the folders", async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "community-copy-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await put(folder, { ...KEPT, "state/data/db/.keep": "" });
  const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
  db.exec(INSTALLATION.sql.join(";\n"));
  db.close();
  const { publicKey } = await createKey(join(folder, "copy-key"));
  const configured = ["keys/drawing/drawing.hex", "state/inputs/live-feed.hex", "keys/custom/signing.key"];
  for (const path of configured) {
    await put(folder, Object.fromEntries(configured.map(name => [name, KEPT[name] ?? "key"])));
    // The setup record goes out first, after the last look, and fills more than one frame.
    let asked = 0;
    const out = new Writable({ write(_part, _encoding, done) { if (asked === 2) rmSync(join(folder, path), { force: true }); done(); } });
    await assert.rejects(writeCommunityCopy({ site: SITE, publicKey: readPublicKey(await readFile(publicKey)), out,
      state: join(folder, "state"), keys: join(folder, "keys"), setup: join(folder, "setup"), steps: Buffer.alloc(3 * 1024 ** 2, " "),
      policy: { keys: configured.map(name => join(folder, name)), tokens: [] }, readSpace: () => { asked++; return roomy(); } }),
    (error: Error & { detail?: unknown }) => {
      assert.deepEqual([error.message, error.detail], ["copy_key_missing", { path }]);
      return true;
    });
  }
});

test("a copy of any length arrives, also one that ends exactly with a frame", async t => {
  const folder = await mkdtemp(join(tmpdir(), "community-copy-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { privateKey, publicKey } = await createKey(join(folder, "key"));
  const FRAME = 1024 ** 2, around = 4 + JSON.stringify({ path: "file", size: FRAME }).length + 4 + JSON.stringify({ end: true }).length;
  for (const total of [FRAME - 1, FRAME, FRAME + 1, FRAME + around, 2 * FRAME - 1, 2 * FRAME, 2 * FRAME + 1]) {
    const copy = join(folder, `${total}.copy`), opened = join(folder, String(total)), out = createWriteStream(copy);
    const body = Buffer.alloc(total - around, total % 251), writer = copyWriter(out, SITE, readPublicKey(await readFile(publicKey)));
    await writer.file("file", body.length, [body]);
    await writer.finish({});
    // It does not say what is missing, so opening refuses it and keeps what is there.
    await assert.rejects(openCopy({ copy, privateKeyFile: privateKey, folder: opened }), /copy_report_missing/);
    assert(body.equals(await readFile(join(opened, "file"))), String(total));
  }
});

test("the server's script finds the installation, takes its lock and works as the service account", {
  timeout: 120_000, skip: process.getuid!() !== 0 && "needs root, for a private mount namespace",
}, async t => {
  // The service account cannot enter root's temporary folder. /run is in memory and
  // can have less room than a copy leaves free.
  const folder = await mkdtemp("/var/tmp/community-copy-");
  t.after(() => rm(folder, { recursive: true, force: true }));
  await chmod(folder, 0o755);
  const owner = await stat(root), user = execFileSync("stat", ["-c", "%U", root], { encoding: "utf8" }).trim();
  const state = join(folder, "state"), release = join(folder, "release"), service = join(state, "service/web2-local-installation.json");
  const issuer = ISSUER, trust = TRUST;
  const signed = (body: unknown) => signRecord(body, trust, issuer[ISSUER_KEY]);
  const planFile = join(release, "migration-plan.json"), planBytes = JSON.stringify(copyPlan);
  const files = { "migration-plan.json": createHash("sha256").update(planBytes).digest("hex") };
  const artifactDigest = "0x" + canonicalDigest(files), sourceDigest = "0x" + "a".repeat(64);
  await put(folder, {
    "state/service/web2-local-installation.json": JSON.stringify({ trust, release: signed({
      schema: "pirate.linux-web2-bootstrap-release/1", root: release, files, artifactDigest, sourceDigest }) }),
    "state/service/service-secrets/backend.json": JSON.stringify({ bindingPolicy: signed({ installationId: SITE, origin: "https://" + HOSTNAME,
      bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest,
      target: { stateRoot: state }, graph: { releaseRoot: release, migrationPlanFile: planFile, stateRoots: { database: join(state, "data/db") }, secretBindings: [
        { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: join(state, "inputs/publisher.hex") }] },
      live: { enabled: true, feedKeyFile: join(state, "inputs/feed.key"), nodeAuthTokenFile: join(state, "inputs/writer.txt") } }) }),
    "state/inputs/feed.key": "feed-key", "state/inputs/writer.txt": MARKER,
    ...Object.fromEntries(Object.entries(siteKeys).map(([name, key]) => [name.replace(/^keys/, `keys/${SITE}`), key])),
    "state/inputs/upstream-ca.crt": "certificate",
    ...Object.fromEntries(Object.entries(issuer).map(([name, value]) => [name.replace(/^keys/, `keys/${SITE}`), value])),
    [`setup/${SITE}/public/identities.json`]: IDENTITIES,
    [`setup/${SITE}/public/host-0123456789abcdef/provision.json`]: PROVISION, "state/wizard/web2-wizard-original.json": REGISTERED,
    [`setup/${SITE}/steps.json`]: "{\"choices\":1}", [`setup/${SITE}/lock`]: "",
    [`setup/${SITE}/attended/output`]: "owner-link-marker",
    // Left by a setup that was killed. The service account cannot look into it.
    [`setup/${SITE}/tmpk3_x9ab2/caddy`]: "{}",
    [`setup/${SITE}/tools-k3_x9ab2/.pirate-stage-marker.json`]: "{}",
    [`setup/${SITE}/tools-k3_x9ab2/release/source/package.json`]: "{}",
  });
  await mkdir(join(state, "data/db"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(state, "data/db/community.sqlite"));
  db.exec(INSTALLATION.sql.join(";\n"));
  db.close();
  for (const part of ["state", `keys/${SITE}`]) execFileSync("chown", ["-R", `${owner.uid}:${owner.gid}`, join(folder, part)]);
  execFileSync("chown", ["-R", `${owner.uid}:${owner.gid}`, join(folder, "setup", SITE, "public")]);
  for (const part of ["setup", `setup/${SITE}`]) await chmod(join(folder, part), 0o755);
  await chown(join(folder, "keys"), 0, 0); await chmod(join(folder, "keys"), 0o755);
  // A disk of its own for the media, and somebody else's folder. Only root can look into them.
  for (const name of ["data/objects/lost+found", "data/objects/other"]) {
    await mkdir(join(state, name), { recursive: true });
    await chown(join(state, "data/objects"), owner.uid, owner.gid);
    await chmod(join(state, name), 0o700);
  }
  const passed = () => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    const { databaseBytes } = await import(${JSON.stringify(new URL("../deploy/linux/community-copy-files.ts", import.meta.url).href)});
    const passed = [];
    const bytes = await databaseBytes(${JSON.stringify(state)}, folder => passed.push(folder)).catch(error => error.code);
    console.log(JSON.stringify([bytes, passed.sort()]));`], { uid: owner.uid, gid: owner.gid, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  await mkdir(join(release, "toolchain/node_modules/tsx"), { recursive: true });
  await symlink(process.execPath, join(release, "toolchain/node"));
  await symlink(join(root, "apps/community-wizard/node_modules/tsx/dist"), join(release, "toolchain/node_modules/tsx/dist"));
  await mkdir(join(release, "source"));
  await writeFile(planFile, planBytes, { mode: 0o444 });
  await mkdir(join(folder, "units"));
  const unit = join(folder, "units", `pirate-web2-${SITE}.service`);
  const unitText = (name: string) => (
    `[Service]\nUser=${name}\nExecStart=${release}/toolchain/node --import x ${release}/source/deploy/linux/web2-service-boot.ts ${service}\n`);
  await writeFile(unit, unitText(user));
  const programs = await mkdtemp(join(tmpdir(), "community-copy-ssh-")), ssh = join(programs, "ssh");
  t.after(() => rm(programs, { recursive: true, force: true }));
  await writeFile(ssh, `#!/bin/bash
export COMMAND="\${@: -1}"
exec unshare --mount bash -ec '
  mount -t tmpfs none /var/lib
  mkdir /var/lib/pirate-web2-setup /var/lib/pirate-web2-keys
  mount --bind ${folder}/setup /var/lib/pirate-web2-setup
  mount --bind ${folder}/keys /var/lib/pirate-web2-keys
  mount --bind ${folder}/units /etc/systemd/system
  mount --bind ${root} ${release}/source
  eval "$COMMAND"'
`, { mode: 0o700 });
  const { privateKey, publicKey } = await createKey(join(folder, "copy-key"));
  const run = (name = SITE) => pull({ server: "server.example", site: name, publicKeyFile: publicKey, folder: join(folder, "copies"), ssh });

  const done = await run() as { copy: string; createdAt: string; notComplete: unknown; leftOut: { path: string; reason: string }[] };
  assert.deepEqual(done.notComplete, []);
  const recorded = await stat(join(state, LAST_COMPLETE_COPY));
  assert.deepEqual([recorded.uid, recorded.mode & 0o777], [owner.uid, 0o600]);
  assert.equal(JSON.parse(await readFile(join(state, LAST_COMPLETE_COPY), "utf8")).createdAt, done.createdAt);
  const opened = join(folder, "opened");
  await openCopy({ copy: done.copy, privateKeyFile: privateKey, folder: opened });
  assert.deepEqual(await readFile(join(opened, "keys/issuer/issuer-ed25519.pkcs8.der")), issuer["keys/issuer/issuer-ed25519.pkcs8.der"]);
  assert.equal(await readFile(join(opened, "state/inputs/publisher.hex"), "utf8"), siteKeys["state/inputs/publisher.hex"]);
  assert.equal(await readFile(join(opened, "state/inputs/feed.key"), "utf8"), "feed-key");
  assert.equal(await readFile(join(opened, "setup/steps.json"), "utf8"), "{\"choices\":1}");
  assert.equal(await readFile(join(opened, "setup/public/identities.json"), "utf8"), IDENTITIES);
  assert.deepEqual(Object.fromEntries(done.leftOut.map(row => [row.path, row.reason])), {
    "state/data/objects/lost+found": "not a folder of the site", "state/data/objects/other": "not a folder of the site",
    "state/inputs/writer.txt": "token", "setup/attended": "work of setup, with the owner's link", "setup/lock": "made again",
    "setup/tools-k3_x9ab2": "downloaded release", "setup/tmpk3_x9ab2": "work of a setup that was stopped" });
  // Even equivalent JSON fails if its bytes differ from the signed inventory.
  const marker = join(state, LAST_COMPLETE_COPY), before = await readFile(marker);
  for (const body of [undefined, planBytes + " ", "{"]) {
    await rm(planFile, { force: true });
    if (body) await writeFile(planFile, body, { mode: 0o444 });
    const result = await pull({ server: "fixture", site: SITE, publicKeyFile: publicKey, folder: await mkdtemp(join(folder, "proof-")), ssh });
    assert.deepEqual((result.notComplete as { object: string }[]).map(row => row.object), ["state/data/db/community.sqlite"]);
    assert.deepEqual(await readFile(marker), before);
    assert(typeof result.copy === "string");
    const recovered = result.copy + ".opened";
    const report = await openCopy({ copy: result.copy, privateKeyFile: privateKey, folder: recovered });
    assert.deepEqual(report.notComplete, result.notComplete);
    assert(existsSync(join(recovered, "state/data/db/community.sqlite")));
  }
  await rm(planFile);
  await writeFile(planFile, planBytes, { mode: 0o444 });
  const unreadable = await stat(join(folder, "setup", SITE, "tmpk3_x9ab2"));
  assert.deepEqual([unreadable.uid, unreadable.mode & 0o777], [0, 0o700]);

  // Uploads go on beside them as well. A folder of the site that nobody can read stops both.
  const bytes = (await stat(join(state, "data/db/community.sqlite"))).size;
  assert.deepEqual(passed(), [bytes, ["lost+found", "other"].map(name => join(state, "data/objects", name))]);
  await mkdir(join(state, "data/jobs/queue-v1-" + "a".repeat(64)), { recursive: true, mode: 0o700 });
  await chown(join(state, "data/jobs"), owner.uid, owner.gid);
  assert.equal(passed()[0], "EACCES");
  await assert.rejects(run(), /copy_failed/);
  await rm(join(state, "data/jobs"), { recursive: true });

  await assert.rejects(run("another-example"), /site_not_found/);
  // Its boot unit ends for good if it meets the lock, so the copy keeps away, and
  // says so before it says that the lock is taken.
  const boot = join(folder, "units", `community-upgrade-${SITE}.service`);
  await writeFile(boot, "");
  await assert.rejects(run(), /upgrade_unfinished/);
  await rm(boot);
  // The program never runs as root, and root reads no file of the service account.
  for (const text of [unitText("root"), unitText(user) + `User=${user}\n`]) {
    await writeFile(unit, text);
    await assert.rejects(run(), /installed_unit_unknown/);
  }
  await writeFile(unit, unitText(user));
  const steps = join(folder, "setup", SITE, "steps.json");
  await chown(steps, owner.uid, owner.gid);
  await assert.rejects(run(), /root_files_unsafe/);
  await chown(steps, 0, 0);
  const lock = join(folder, "setup", SITE, "lock");
  const held = execFileSync("bash", ["-c", `exec 9<"$1"; flock -n 9; (sleep 30) >/dev/null 2>&1 & echo $!`, "-", lock], { encoding: "utf8" }).trim();
  try { await assert.rejects(run(), /setup_or_upgrade_running/); } finally { process.kill(Number(held)); }
});

test("a writer without a release plan keeps the database but records no success", async t => {
  const { folder } = await smallSite(t), one = "state/data/db/one.sqlite";
  const { privateKey, publicKey } = await createKey(join(folder, "recipient"));
  const copy = join(folder, "a.copy"), opened = join(folder, "opened");
  const done = await writeCommunityCopy({ site: SITE, publicKey: readPublicKey(await readFile(publicKey)), out: createWriteStream(copy),
    state: join(folder, "state"), keys: join(folder, "keys"), setup: join(folder, "setup"), steps: Buffer.from("{}"),
    policy: { keys: [], tokens: [] }, readSpace: roomy });
  assert.deepEqual(done.notComplete.map(row => row.object), [one]);
  assert.equal(existsSync(join(folder, "state", LAST_COMPLETE_COPY)), false);
  const report = await openCopy({ copy, privateKeyFile: privateKey, folder: opened });
  assert.deepEqual(report.notComplete, done.notComplete);
  assert(existsSync(join(opened, one)));
});

function addUpgrade(db: DatabaseSync, installation = INSTALLATION, generation = 2) {
  db.exec("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)");
  db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,?,?,?,?)")
    .run(installation.originalDigest, generation, installation.upgradeDigest, installation.releaseSha256, installation.upgradeJson);
}

// Both the person pulling a copy and the daily command must keep the incomplete file,
// name the database on opening it, and leave the last complete copy alone.
for (const scheduled of [false, true]) for (const [check, changes] of copyChecks)
test(`${scheduled ? "scheduled" : "manual"} copies ${check}`, { timeout: 120_000 }, t => checkCopies(t, scheduled, changes));

// A valid schema and signed installation do not prove that the application still belongs to it.
for (const scheduled of [false, true]) for (const upgraded of [false, true])
for (const [label, change, reason] of [
  ["different community ID", `UPDATE application_identity SET community_id='${h("1")}' WHERE id=1`, /community ID/],
  ["different community origin", "UPDATE application_identity SET community_origin='https://other.example' WHERE id=1", /community origin/],
  ["missing identity", "DELETE FROM application_identity", /community identity is missing or unreadable/],
  ["unreadable identity", `DROP TABLE application_identity; CREATE TABLE application_identity(id INTEGER PRIMARY KEY); ${recordSchema}`,
    /community identity is missing or unreadable/],
] as const)
test(`${scheduled ? "scheduled" : "manual"} copies flag ${label} on ${upgraded ? "an upgraded" : "a fresh"} site`,
  { timeout: 120_000 }, t => checkCopies(t, scheduled, [["matching", ""], [label, change]], reason, upgraded));

// A valid scope can belong to another installation even when the community ID and origin match.
const identitiesFile = "setup/public/identities.json";
const otherScope = JSON.stringify({ ...JSON.parse(IDENTITIES), durableScope: "d".repeat(64) });
for (const scheduled of [false, true]) for (const upgraded of [false, true])
test(`${scheduled ? "scheduled" : "manual"} copies flag a different durable scope on ${upgraded ? "an upgraded" : "a fresh"} site`,
  { timeout: 120_000 }, t => checkCopies(t, scheduled, [["matching", ""], ["different scope", async folder => {
    await put(folder, { [identitiesFile]: otherScope });
    return identitiesFile;
  }]], /scope/, upgraded));

test("a copy checks the durable scope of the archived identities after the first read", async t => {
  const { folder } = await smallSite(t);
  let asked = 0;
  const { done, opened } = await copyAndOpen(folder, async () => {
    if (++asked === 2) await put(folder, { [identitiesFile]: otherScope });
    return roomy();
  });
  assert.equal(await readFile(join(opened, identitiesFile), "utf8"), otherScope);
  assert.deepEqual(done.notComplete.map(row => row.object), [identitiesFile]);
  assert(!existsSync(join(folder, "state", LAST_COMPLETE_COPY)));
});

// Only the archived selection identifies the program. Setup also reserves an ID on sites
// without prizes, and a selected program need not have a database row until first use.
const rewardProfile: RewardsProfile = {
  schema: "pirate.manual-rewards/1", mode: "simulated", chainId: 6343, programId: h("e"),
  token: a("1"), decimals: 6, operatorWallet: a("2"), payoutWallet: a("3"), ticketWallet: a("4"),
  veryAppId: "fixture", rpcUrl: "https://rpc.example", resultSourceHash: h("5"),
};
const otherProgram = JSON.stringify({ ...JSON.parse(IDENTITIES), rewardsProgramId: h("d") });
function rewardSite(selection: "privatePracticeTemplate" | "privatePractice" | "disabled",
  state: "empty" | "matching" | "host" | "database" | "unreadable" | "profile",
  profile: RewardsProfile = rewardProfile, storedHash: string = hashJson(profile)): CopyFixture {
  return async (folder, db) => {
    const practice = { rewards: { profile, ...(profile.mode === "simulated" ? { simulatedPrizeUsdcAtomic: "500" } : {}) } };
    const policy = selection === "disabled" ? RUNTIME : { ...RUNTIME, [selection]: practice };
    await put(folder, {
      [BACKEND]: JSON.stringify({ bindingPolicy: signRecord(policy, TRUST, ISSUER[ISSUER_KEY]) }),
      [identitiesFile]: state === "host" ? otherProgram : IDENTITIES,
    });
    if (state === "unreadable") db.exec("CREATE TABLE reward_programs(other TEXT)");
    else {
      db.exec("CREATE TABLE setup_schema(version INTEGER)");
      for (const name of ["0011_manual_rewards.sql", "0030_quicknet.sql"])
        db.exec(await readFile(join(root, "apps/community-wizard/infra/migrations", name), "utf8"));
    }
    if (state !== "empty" && state !== "unreadable")
      db.prepare("INSERT INTO reward_programs(program_id,profile_hash) VALUES(?,?)")
        .run(state === "database" ? h("d") : profile.programId, storedHash);
    db.exec(recordSchema);
    if (selection === "disabled") return;
    if (state === "host") return identitiesFile;
    if (state === "database" || state === "profile" || state === "unreadable") return "state/data/db/one.sqlite";
  };
}

// Funding and inventory reference the program independently. Losing either the
// inventory row or the Quicknet funding height leaves all foreign keys intact.
const quicknetProfile: RewardsProfile = { ...rewardProfile, mode: "quicknet-6343", ticketWallet: "",
  quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500", delayMs: 60000, sealMarginMs: 10000,
    verifierCodeHash: quicknetRuntimePin } };
function fundedSite(selection: "privatePracticeTemplate" | "privatePractice" | "disabled",
  profile: RewardsProfile, loss?: "inventory" | "height"): CopyFixture {
  return async (folder, db) => {
    await rewardSite(selection, "matching", profile)(folder, db);
    const transfer = { chainId: 6343, transactionHash: h("8"), blockHash: h("9"), blockNumber: "42", logIndex: 0,
      sender: a("7"), recipient: profile.payoutWallet, token: profile.token, amountAtomic: "500" };
    const source = { kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" };
    const input = hashJson({ hash: transfer.transactionHash, logIndex: 0, source });
    db.prepare(`INSERT INTO reward_funding(funding_id,program_id,kind,source_json,destination_json,input_hash,
      amount_atomic,transaction_hash,log_index) VALUES('deposit-1',?,'prefunding',?,?,?,'500',?,0)`)
      .run(profile.programId, JSON.stringify(source), JSON.stringify(transfer), input, transfer.transactionHash);
    if (loss !== "inventory")
      db.prepare("INSERT INTO reward_inventory(program_id,received_atomic,audit_cursor,funding_high) VALUES(?,'500','42',?)")
        .run(profile.programId, profile.mode === "quicknet-6343" && loss !== "height" ? "42" : null);
    if (loss && selection !== "disabled") return "state/data/db/one.sqlite";
  };
}

for (const scheduled of [false, true]) {
  const mode = scheduled ? "scheduled" : "manual";
  test(`${mode} copies keep incomplete funded archives without recording success`, { timeout: 120_000 }, t =>
    checkCopies(t, scheduled, [
      ["first copy without inventory", fundedSite("privatePractice", rewardProfile, "inventory")],
      ["first copy without funding height", fundedSite("privatePracticeTemplate", quicknetProfile, "height")],
      ["disabled with old funding", fundedSite("disabled", quicknetProfile, "inventory")],
      ["unused Quicknet", rewardSite("privatePracticeTemplate", "empty", quicknetProfile)],
      ["initialized without funding", rewardSite("privatePractice", "matching", quicknetProfile)],
      ["funded without Quicknet", fundedSite("privatePractice", rewardProfile)],
      ["Quicknet before first audit", fundedSite("privatePracticeTemplate", quicknetProfile)],
      ["lost inventory", fundedSite("privatePracticeTemplate", quicknetProfile, "inventory")],
      ["lost funding height", fundedSite("privatePractice", quicknetProfile, "height")],
    ], /rewards program.*(inventory|funding height)/));
  for (const selection of ["privatePracticeTemplate", "privatePractice"] as const)
    for (const change of ["host", "database"] as const)
      test(`${mode} copies flag a different rewards program in the ${change} for ${selection}`, t =>
        checkCopies(t, scheduled, [["matching", rewardSite(selection, "matching")], [change, rewardSite(selection, change)]],
          /rewards program/, selection === "privatePractice"));
  // A matching ID must not hide changed terms. A store may still hold its first
  // hash after several rollovers. Live admission still refuses rehearsal policies.
  test(`${mode} copies require the current rewards profile or an exact predecessor`, { timeout: 120_000 }, t => {
    const normalized = { ...rewardProfile, token: a("a") }, signed = { ...normalized, token: a("A") };
    const first = { schema: "pirate.reward-rehearsal/1", offerId: "practice-1", prizeUsdcAtomic: "500" } as const;
    const second = { ...first, offerId: "practice-2" };
    const original = { ...rewardProfile, mode: "live-testnet", rehearsal: first } as const;
    const previous = { ...original, rehearsal: second, rehearsalHistory: [first] };
    const current = { ...previous, rehearsal: { ...first, offerId: "practice-3" }, rehearsalHistory: [first, second] };
    return checkCopies(t, scheduled, [
      ["current", rewardSite("privatePracticeTemplate", "matching", signed, hashJson(normalized))],
      ["same ID, changed source", rewardSite("privatePracticeTemplate", "profile", signed,
        hashJson({ ...normalized, resultSourceHash: h("6") }))],
      ["malformed hash", rewardSite("privatePracticeTemplate", "profile", signed, "invalid")],
      ["invalid signed profile", async (folder, db) => {
        await rewardSite("privatePractice", "empty", { ...rewardProfile, decimals: 5 })(folder, db);
        return BACKEND;
      }],
      ["first", rewardSite("privatePractice", "matching", current, hashJson(original))],
      ["previous", rewardSite("privatePractice", "matching", current, hashJson(previous))],
      ["missing history", rewardSite("privatePractice", "profile", current, hashJson({ ...original, rehearsal: second }))],
    ], /rewards program.*profile/);
  });
  test(`${mode} copies distinguish an unused rewards program from an unreadable one`, t =>
    checkCopies(t, scheduled, [
      ["disabled", rewardSite("disabled", "database")],
      ["uninitialized", rewardSite("privatePracticeTemplate", "empty")],
      ["unreadable", rewardSite("privatePracticeTemplate", "unreadable")],
    ], /rewards program/));
}

test("a copy checks the rewards program of the archived identities before initialization", async t => {
  const { folder } = await smallSite(t);
  const db = new DatabaseSync(join(folder, "state/data/db/one.sqlite"));
  try { await rewardSite("privatePracticeTemplate", "empty")(folder, db); } finally { db.close(); }
  let asked = 0;
  const { done, opened } = await copyAndOpen(folder, async () => {
    if (++asked === 2) await put(folder, { [identitiesFile]: otherProgram });
    return roomy();
  });
  assert.equal(await readFile(join(opened, identitiesFile), "utf8"), otherProgram);
  assert.deepEqual(done.notComplete.map(row => row.object), [identitiesFile]);
  assert.match(done.notComplete[0]!.reason, /rewards program/);
  assert(!existsSync(join(folder, "state", LAST_COMPLETE_COPY)));
});

// Even an issuer that verifies its own policy must belong to the signed installation.
for (const scheduled of [false, true]) {
  const mode = scheduled ? "scheduled" : "manual";
  for (const replacePolicy of [false, true])
    test(`${mode} copies flag another installation's issuer${replacePolicy ? " with its own policy" : ""}`, async t => {
      const other = siteIssuer(), { trust } = web2HostIssuerPublic(JSON.parse(other[ISSUER_PUBLIC]));
      assert.equal(trust.keyId, TRUST.keyId);
      assert.notEqual(trust.spki, TRUST.spki);
      const bindingPolicy = signRecord({ ...RUNTIME, installationId: "other-site" }, trust, other[ISSUER_KEY]);
      await checkCopies(t, scheduled, [["matching", ""], ["other issuer", async folder => {
        await put(folder, { ...other, ...(replacePolicy && { [BACKEND]: JSON.stringify({ bindingPolicy }) }) });
        if (replacePolicy) assert.deepEqual(await copiedNames(folder), { hns: null, ens: null });
        return ISSUER_PUBLIC;
      }]], /installation/, replacePolicy);
    });

  for (const missing of [false, true])
    test(`${mode} copies flag a ${missing ? "missing" : "changed"} runtime policy`, t =>
      checkCopies(t, scheduled, [["matching", ""], ["policy", async folder => {
        if (missing) await rm(join(folder, BACKEND));
        else {
          const { bindingPolicy } = JSON.parse(String(KEPT[BACKEND]));
          bindingPolicy.body.generation++;
          await put(folder, { [BACKEND]: JSON.stringify({ bindingPolicy }) });
        }
        return BACKEND;
      }]], /policy/));

  // Every indexed file is there. Only Retry still needs the original of this failed recording.
  for (const purpose of ["public-feed", "private-review"])
    test(`${mode} copies require an unindexed ${purpose} original while Retry is offered`, async t => {
      const sourceKey = "video/" + purpose, later = Date.now() + 86_400_000;
      const index = "state/data/objects/miniflare-R2BucketObject/index.sqlite";
      const recording = (loss?: "file" | "index"): CopyFixture => async (folder, db) => {
        db.exec(`CREATE TABLE community_media(state TEXT,purpose TEXT,expires_at INTEGER,ready_at INTEGER,body TEXT); ${recordSchema}`);
        const failed = (key: string, extra: object = {}) => {
          const record = { state: "failed", purpose, sourceKey: key, sourceBytes: 5, recordingSha256: hashText("video").slice(2),
            error: "media_processor_busy", expiresAt: later,
            attempts: purpose === "public-feed" ? 3 : 2, ...extra };
          db.prepare("INSERT INTO community_media VALUES(?,?,?,NULL,?)").run(record.state, purpose, record.expiresAt, JSON.stringify(record));
        };
        failed(sourceKey);
        failed("video/expired", { expiresAt: Date.now() - 1 });
        failed("video/dropped", { filesDropped: true });
        failed("video/exhausted", { attempts: 3, error: "media_video_invalid" });
        // Signing rules out Retry and requires both purchases, even if the
        // post never made it onto the chain. Only the local original is absent.
        failed("video/signed", { videoPost: { ...published, transactionHash: undefined, operation: { retryAt: null } } });
        failed("");
        if (!loss) {
          await storedVideo(folder, "complete");
          await put(folder, { "state/data/objects/media/blobs/0a": "video", "state/data/objects/media/blobs/0b": "{}" });
          await mkdir(join(folder, index, ".."), { recursive: true });
        }
        const store = new DatabaseSync(join(folder, index));
        try {
          if (loss === "file") await rm(join(folder, "state/data/objects/media/blobs/0a"));
          else if (loss === "index") store.prepare("DELETE FROM _mf_objects WHERE key=?").run(sourceKey);
          else {
            store.exec("CREATE TABLE _mf_objects(blob_id TEXT,key TEXT,size INTEGER,etag TEXT)");
            store.prepare("INSERT INTO _mf_objects VALUES('0a',?,5,?),('0b','other',2,NULL)")
              .run(sourceKey, createHash("md5").update("video").digest("hex"));
          }
        } finally { store.close(); }
        return loss ? sourceKey : undefined;
      };
      await checkCopies(t, scheduled, [["retained", recording()], ["no file", recording("file")], ["unindexed", recording("index")]], /file is missing|index/);
    });
}

test("a copy must contain the current signed runtime policy even if the previous one still verifies", async t => {
  const { folder, notComplete } = await smallSite(t);
  const current = { ...RUNTIME, generation: 2 };
  const about = { ...current, runtimePolicyDigest: canonicalDigest(current) };
  await put(folder, { [BACKEND]: JSON.stringify({ bindingPolicy: signRecord(current, TRUST, ISSUER[ISSUER_KEY]) }) });
  assert.deepEqual(await notComplete(about), []);
  await put(folder, { [BACKEND]: KEPT[BACKEND]! });
  assert.deepEqual((await notComplete(about)).map(row => row.object), [BACKEND]);
});

// A complete copy must reopen under its signed host mode, even at the same URL.
for (const scheduled of [false, true]) for (const primary of [false, true])
test(`${scheduled ? "scheduled" : "manual"} copy flags a saved ${primary ? "ordinary request on a primary" : "primary request on an ordinary host"}`, async t => {
  const f = await walletSwitchFixture(t);
  // The copy reader checks the preparation time against its own wall clock.
  f.state.now = Math.floor(Date.now() / 1000);
  await f.prepare(await f.open(), firstWallet);
  const saved = await f.read(), { profile, uri } = saved.plan;
  const enrollment = {
    schema: "pirate.hosted-enrollment-status/1", enrollmentId: saved.prepared.enrollmentId,
    communityId: profile.communityId, installationId: profile.installationId, profile, configurationUri: uri,
    operations: [{ kind: "registration", state: "consumed", transactionHash: h("f"), receipt: null }],
  };
  const { folder, policy } = await primarySite(t, hostname);
  const binding = primary ? policy : { installationId: SITE, origin: policy.origin, graph: {} };
  const wizard = { policy: policyDocument(f.inputs.policy) };
  await put(folder, { [BACKEND]: JSON.stringify({ bindingPolicy: signRecord(binding, TRUST, ISSUER[ISSUER_KEY]), wizard }) });
  const file = "state/wizard/web2-wizard-original.json";
  const request = { ...saved.request, hostnameMode: "hns-primary", hostname, hostInstallationId: SITE };
  const select = (matches: boolean) => async () => {
    await put(folder, { [file]: JSON.stringify({ ...saved, enrollment, request: primary === matches ? request : saved.request }) });
    return matches ? undefined : file;
  };
  await checkSiteCopies(folder, scheduled, [["matching mode", select(true)], ["changed mode", select(false)]], undefined, false, true);
});

type CopyFixture = (folder: string, db: DatabaseSync) => Promise<string | undefined>;
type CopyChanges = readonly (readonly [string, string | CopyFixture, (number | ((opened: string) => Promise<void>))?])[];
async function checkCopies(t: TestContext, scheduled: boolean, changes: CopyChanges, reason?: RegExp, upgraded = false) {
  return checkSiteCopies((await smallSite(t)).folder, scheduled, changes, reason, upgraded);
}
async function checkSiteCopies(folder: string, scheduled: boolean, changes: CopyChanges, reason?: RegExp, upgraded = false, wizardSite = false) {
  const one = "state/data/db/one.sqlite", path = join(folder, one), original = await readFile(path);
  const marker = join(folder, "state", LAST_COMPLETE_COPY);
  const { privateKey, publicKey } = await createKey(join(folder, "recipient"));
  const ssh = join(folder, "pull-local");
  await writeFile(ssh, `#!/bin/bash
cat >/dev/null
set -- \${@: -1}
exec "${process.execPath}" "${root}/test/fixtures/community-copy-server.ts" "${folder}" "$6" "$7"${wizardSite ? ' "" wizard' : ""}
`, { mode: 0o700 });
  let good = "", goodBytes: Buffer;
  for (const [label, prepare, check] of changes) {
    await writeFile(path, original);
    const db = new DatabaseSync(path);
    let change: string | undefined;
    try {
      if (upgraded) addUpgrade(db);
      db.exec(`CREATE TABLE recovery(value TEXT,binding TEXT REFERENCES native_business_bindings(record_id));
        CREATE INDEX recovery_value ON recovery(value);
        INSERT INTO recovery VALUES('kept','first'); ${recordSchema}`);
      if (typeof prepare === "function") change = await prepare(folder, db);
      else if (prepare) { db.exec(prepare); change = one; }
    } finally { db.close(); }
    const before = await readFile(path);
    const prior = change && good ? await readFile(marker) : undefined;
    const place = await mkdtemp(join(folder, "copies-"));
    let result: Record<string, unknown>;
    if (scheduled) {
      const { log, error } = console, output: string[] = [], errors: string[] = [];
      console.log = text => { output.push(text); };
      console.error = text => { errors.push(text); };
      try {
        assert.equal(await runCopyCommand(["pull", "--server", "fixture", "--site", SITE,
          "--public-key", publicKey, "--to", place], ssh), change ? 3 : 0, label);
      } finally { console.log = log; console.error = error; }
      result = JSON.parse(output[0]!);
      assert.deepEqual(errors.map(line => JSON.parse(line)), change ? [{ error: "copy_not_complete", notComplete: result.notComplete }] : []);
    } else result = await pull({ server: "fixture", site: SITE, publicKeyFile: publicKey, folder: place, ssh });
    assert(Array.isArray(result.notComplete) && typeof result.copy === "string");
    assert.deepEqual(result.notComplete.map((row: { object: string }) => row.object), change ? [change] : [], label);
    if (change && reason) assert.match(result.notComplete[0].reason, reason, label);
    const opened = join(place, "opened");
    const report = await openCopy({ copy: result.copy, privateKeyFile: privateKey, folder: opened });
    assert.deepEqual(report.notComplete, result.notComplete, label);
    if (typeof check === "number") {
      assert.equal(result.carriedVideoHolds, check, label);
      assert.equal(Reflect.get(report, "carriedVideoHolds"), check, label);
    }
    for (const name of [ISSUER_PUBLIC, ISSUER_KEY, BACKEND, identitiesFile, "state/wizard/web2-wizard-original.json"]) {
      if (existsSync(join(folder, name))) assert.deepEqual(await readFile(join(opened, name)), await readFile(join(folder, name)), label);
      else assert(!existsSync(join(opened, name)), label);
    }
    const retained = new DatabaseSync(join(opened, one), { readOnly: true });
    try {
      assert.equal(retained.prepare("SELECT value FROM recovery").get()?.value, "kept", label);
      assert.deepEqual(await readFile(path), before, label);
      const source = new DatabaseSync(path, { readOnly: true });
      try {
        for (const table of ["reward_programs", "reward_funding", "reward_inventory"]) {
          if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table)) continue;
          const sql = `SELECT * FROM ${table} ORDER BY 1`;
          assert.deepEqual(retained.prepare(sql).all(), source.prepare(sql).all(), label);
        }
        for (const query of ["SELECT sql FROM sqlite_schema WHERE name='recovery_value'",
          "SELECT * FROM application_identity", "SELECT * FROM native_business_bindings ORDER BY record_id", "SELECT * FROM recovery", "PRAGMA foreign_key_check"])
          assert.deepEqual(retained.prepare(query).all(), source.prepare(query).all(), label);
      } finally { source.close(); }
    } finally { retained.close(); }
    if (typeof check === "function") await check(opened);
    if (change) {
      assert(!("receipt" in result), label);
      if (!good) {
        assert(!existsSync(marker), label);
        continue;
      }
      assert.deepEqual(await readFile(marker), prior, label);
      assert(existsSync(good), label);
      assert.deepEqual(await readFile(good), goodBytes!, label);
    } else {
      good = result.copy;
      goodBytes = await readFile(good);
      assert.equal(JSON.parse(await readFile(marker, "utf8")).createdAt, result.createdAt);
    }
  }
}

// Ways to fail: a copy whose database lacks the installation record, active upgrade row,
// schema ledgers or immutability triggers is called complete, or records a complete copy.
test("a copy without the record of the installation is not called complete and notes no complete copy", async t => {
  const one = "state/data/db/one.sqlite";
  const reason = "the record of the installation is missing or damaged, and a return stops without it";
  const cases: [label: string, change: (db: DatabaseSync) => void][] = [
    ["empty native_application_original", db => db.exec("DELETE FROM native_application_original")],
    ["wrong original digest", db => {
      db.exec("DROP TRIGGER native_original_no_update");
      db.exec(`UPDATE native_application_original SET original_digest='${"0".repeat(64)}' WHERE singleton=1`);
      db.exec("CREATE TRIGGER native_original_no_update BEFORE UPDATE ON native_application_original BEGIN SELECT RAISE(ABORT,'native_original_immutable'); END");
    }],
    ["damaged original json", db => {
      db.exec("DROP TRIGGER native_original_no_update");
      db.exec("UPDATE native_application_original SET original_json='{}' WHERE singleton=1");
      db.exec("CREATE TRIGGER native_original_no_update BEFORE UPDATE ON native_application_original BEGIN SELECT RAISE(ABORT,'native_original_immutable'); END");
    }],
    ["empty active release table", db => db.exec(
      "CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)")],
    ["damaged active release row", db => {
      db.exec("CREATE TABLE _pirate_web2_active_release(singleton INTEGER PRIMARY KEY,original_digest TEXT,generation INTEGER,upgrade_digest TEXT,release_sha256 TEXT,upgrade_json TEXT)");
      db.prepare("INSERT INTO _pirate_web2_active_release VALUES(1,?,2,?,?,?)").run(INSTALLATION.originalDigest, INSTALLATION.upgradeDigest, INSTALLATION.releaseSha256, "{}");
    }],
    ["empty migrations ledger", db => db.exec("DELETE FROM _pirate_linux_migrations")],
    ["empty schema record", db => db.exec("DELETE FROM _pirate_web2_schema")],
    ["missing original trigger", db => db.exec("DROP TRIGGER native_original_no_update")],
    ["missing business trigger", db => db.exec("DROP TRIGGER native_business_no_update")],
  ];
  for (const [label, change] of cases) {
    const { folder, notComplete } = await smallSite(t);
    const db = new DatabaseSync(join(folder, one));
    change(db);
    db.exec(recordSchema); // Isolate each missing installation fact from schema drift.
    db.close();
    assert.deepEqual(await notComplete(), [{ object: one, reason }], label);
    assert.equal(existsSync(join(folder, "state", LAST_COMPLETE_COPY)), false, label);
  }

  // A valid upgraded site is called complete and notes the time after the pull.
  const { folder, notComplete } = await smallSite(t);
  const db = new DatabaseSync(join(folder, one));
  addUpgrade(db);
  db.exec(recordSchema);
  db.close();
  assert.deepEqual(await notComplete(), []);
  const { publicKey } = await createKey(join(folder, "recipient"));
  const saved = await (await receiptPull(folder, publicKey)).run();
  assert.deepEqual(saved.notComplete, []);
  const status = await readBackupCopy(join(folder, "state"));
  assert.equal(status.at, Date.parse(String(saved.createdAt)));
  assert.equal(status.overdue, false);
  assert.equal(typeof status.at, "number");
});

// Ways to fail: running `key` a second time after moving the private key away writes a new
// mismatched private key beside the existing public key, or overwrites either half.
test("making the backup key a second time refuses before writing anything", async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "copy-key-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const key = join(folder, "community-copy-key"), pub = key + ".pub";
  const created = await createKey(key);
  const originalKey = await readFile(key), originalPub = await readFile(pub);
  assert.deepEqual([created.privateKey, created.publicKey], [key, pub]);

  // Both halves present: refuses and leaves both untouched.
  await assert.rejects(createKey(key), (error: Error & { detail?: unknown }) => {
    assert.deepEqual([error.message, error.detail], ["copy_key_exists", { path: key }]);
    return true;
  });
  assert(originalKey.equals(await readFile(key)));
  assert(originalPub.equals(await readFile(pub)));

  // Private key moved away (normal state on the operator's machine): refuses and writes no private key.
  await rm(key);
  await assert.rejects(createKey(key), (error: Error & { detail?: unknown }) => {
    assert.deepEqual([error.message, error.detail], ["copy_key_exists", { path: pub }]);
    return true;
  });
  assert.equal(existsSync(key), false);
  assert(originalPub.equals(await readFile(pub)));
  const errors: string[] = [];
  const origError = console.error;
  console.error = (line: string) => { errors.push(line); };
  try {
    assert.equal(await runCopyCommand(["key", "--name", key]), 1);
  } finally { console.error = origError; }
  assert.equal(existsSync(key), false);
  assert.deepEqual(JSON.parse(errors[0]!), { error: "copy_key_exists", path: pub });

  // Public key removed while private key stays: refuses and writes no public key.
  await writeFile(key, originalKey, { mode: 0o600 });
  await rm(pub);
  await assert.rejects(createKey(key), (error: Error & { detail?: unknown }) => {
    assert.deepEqual([error.message, error.detail], ["copy_key_exists", { path: key }]);
    return true;
  });
  assert.equal(existsSync(pub), false);
  assert(originalKey.equals(await readFile(key)));
});
