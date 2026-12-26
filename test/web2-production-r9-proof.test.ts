import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { acquireOperation, processIdentity, privateDirectory } from "../deploy/linux/backend-state.ts";
import { KeyServiceRefused } from "../deploy/linux/key-service-refusal.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { canonicalDigest, signRecord, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease, FullRelease } from "../deploy/linux/installed-release.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openWeb2ConfigurationPins } from "../deploy/linux/web2-configuration-pins.ts";
import { filebaseBuckets } from "./fixtures/filebase-buckets.ts";

const digestBytes = async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
async function makeLargeBootstrap(root: string, trust: TrustAnchor, issuer: Uint8Array) {
  const releaseRoot = join(root, "release");
  const files = new Map<string, Uint8Array>();
  const put = (path: string, text: string) => files.set(path, new TextEncoder().encode(text));
  put("toolchain/node", "disposable node executable bytes\n");
  put("toolchain/node_modules/tsx/dist/loader.mjs", "export {}\n");
  put("toolchain/node_modules/tsx/package.json", JSON.stringify({ name: "tsx", version: "4.20.6" }));
  put("source/package.json", JSON.stringify({ type: "module" }));
  for (const path of [
    "source/backend.ts", "source/deploy/linux/local-install-main.ts", "source/deploy/linux/local-installation.ts",
    "source/deploy/linux/web2-local-installation.ts", "source/deploy/linux/web2-launch.ts", "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-runtime-binding.ts", "source/packages/community/web2-native-business-binding.ts",
    "source/services/community-application.ts", "source/services/linux-community.ts",
  ]) put(path, "// disposable inventory byte identity\n");
  put("wizard/index.html", "<!doctype html><title>disposable inventory</title>\n");
  for (const path of ["application.mjs", "queue.mjs", "maintenance.mjs", "database.worker.js", "bucket.worker.js",
    "object-entry.worker.js", "shared.worker.js", "zod.worker.js", "assets.worker.mjs", "asset-index.json", "egress-policy.worker.mjs",
    "deny.worker.mjs", "full-gateway.worker.mjs", "full-startup.worker.mjs", "selected-handler-observer.worker.mjs", "maintenance.bootstrap.mjs",
    "cold-reconcile.worker.mjs", "workerd", "workerd.capnp", "full-launch.mjs", "migration-plan.json"]) put(path, "disposable native module\n");
  for (let index = 0; index < 1500; index++) put(`assets/filler-${String(index).padStart(4, "0")}`, `disposable inventory ${index}\n`);
  for (const [path, bytes] of files) {
    const target = join(releaseRoot, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { mode: 0o600 });
  }
  const inventory: Record<string, string> = {}, sourceHashes: Record<string, string> = {};
  for (const [path, bytes] of files) {
    inventory[path] = await digestBytes(bytes);
    if (path.startsWith("source/") && !path.split("/").includes("node_modules")) sourceHashes[path.slice(7)] = inventory[path]!;
  }
  const body: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1", sourceHead: "a".repeat(40), sourceTree: "b".repeat(40),
    root: releaseRoot, sourceRoot: join(releaseRoot, "source"),
    execution: { node: "toolchain/node", nodeSha256: inventory["toolchain/node"]!, nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs", tsxVersion: "4.20.6", backend: "source/backend.ts" },
    files: Object.fromEntries([...files.keys()].sort().map((path) => [path, inventory[path]!])),
    sourceHashes, imageId: "sha256:" + "c".repeat(64),
    artifactDigest: "0x" + canonicalDigest(inventory), sourceDigest: "0x" + canonicalDigest(sourceHashes),
  };
  // The signed record is outside the immutable tree. Every inventoried file and
  // directory is made read-only before admission verification walks it.
  async function freeze(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await freeze(path);
    }
    await chmod(directory, 0o555);
  }
  for (const path of files.keys()) await chmod(join(releaseRoot, path), 0o444);
  await freeze(releaseRoot);
  const signed = signRecord(body, trust, issuer);
  const file = join(root, "bootstrap-record.json");
  await writeFile(file, canonical(signed), { mode: 0o600 });
  return { body, signed, file, releaseRoot };
}
async function restoreWritable(root: string) {
  async function walk(directory: string) {
    await chmod(directory, 0o700).catch(() => {});
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else await chmod(path, 0o600).catch(() => {});
    }
  }
  await walk(root);
}

async function custodyFixture(options: {
  web2Signing?: (root: string) => NonNullable<Parameters<typeof startManagedKeyAgent>[0]["web2Signing"]>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "web2-r9-custody-"));
  await privateDirectory(root);
  for (const name of ["lease", "keys", "handoff", "wizard"]) await mkdir(join(root, name), { mode: 0o700 });
  const identity = await processIdentity(process.pid);
  assert(identity);
  const installationId = "r9-proof-" + randomBytes(8).toString("hex");
  const lease = await acquireOperation(join(root, "lease"), "r9-proof", installationId, { disposable: true }, identity.pidNamespace);
  const pair = generateKeyPairSync("ed25519");
  const issuer = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = { keyId: "r9-disposable-issuer", spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  await writeFile(join(root, "keys/host-issuer"), issuer, { mode: 0o600 });
  const master = randomBytes(32);
  await writeFile(join(root, "keys/community-media"), master, { mode: 0o600 });
  master.fill(0);
  const authenticationKey = randomBytes(32);
  const agent = await startManagedKeyAgent({
    socket: join(root, "keys/agent.sock"), directory: join(root, "keys"), installationId, authenticationKey, lease,
    keys: [{ ref: "community-media", generation: 1, path: join(root, "keys/community-media"), bytes: 32 }],
    signingKeyFile: join(root, "keys/host-issuer"), trust, permittedProfileDigests: new Set(),
    ...(options.web2Signing ? { web2Signing: options.web2Signing(root) } : {}), capturedRoots: [join(root, "wizard")],
  });
  const key = await createManagedKeyClient({ socket: join(root, "keys/agent.sock"), installationId, authenticationKey, lease,
    web2SigningDirectory: join(root, "handoff") });
  let closed = false;
  return { root, installationId, lease, key, agent, trust, issuer,
    async close() {
      if (closed) return;
      closed = true;
      key.dispose();
      await agent.close();
      await restoreWritable(root);
      await rm(root, { recursive: true, force: true });
    } };
}

test("large full-release and projection signing use bounded owned-intent handoff", { timeout: 30000 }, async (t) => {
  const durableScope = "ab".repeat(32);
  let bootstrapFile = "";
  const fixture = await custodyFixture({
    web2Signing: (root) => {
      bootstrapFile = join(root, "bootstrap-record.json");
      return { directory: join(root, "handoff"), admissions: [
        { purpose: "full-release", generation: 1, bootstrapFile, durableScope },
        { purpose: "application-release", generation: 1, bootstrapFile, durableScope },
      ] };
    },
  });
  t.after(() => fixture.close());
  const bootstrap = await makeLargeBootstrap(fixture.root, fixture.trust, fixture.issuer);
  assert.equal(bootstrap.file, bootstrapFile);
  const graph: FullRelease["graph"] = {
    installationId: fixture.installationId, durableScope, releaseRoot: bootstrap.body.root,
    schemaPath: join(bootstrap.body.root, "workerd.capnp"),
    stateRoots: {
      configuration: join(fixture.root, "state/configuration"), database: join(fixture.root, "state/database"),
      objects: join(fixture.root, "state/objects"), jobs: join(fixture.root, "state/jobs"),
      scheduler: join(fixture.root, "state/scheduler"), readiness: join(fixture.root, "state/readiness"),
    },
    socket: join(fixture.root, "state/application.sock"), applicationBindings: [], actors: [], requiredRoles: ["application"],
    queueConfiguration: { scope: durableScope }, maintenanceConfiguration: { scope: durableScope },
    directoryRuntimeBinding: "disposable-directory-runtime-binding", allowedOrigins: ["https://community.test"], secretBindings: [],
    listenAddress: "127.0.0.1:443", tls: { keyFile: join(fixture.root, "state/tls.key"), certificateFile: join(fixture.root, "state/tls.crt") },
    migrationPlanFile: join(fixture.root, "state/migration.json"), probePlanFile: join(fixture.root, "state/probe.json"),
    readbackKeyFile: join(fixture.root, "state/readback.key"),
  };
  const full: FullRelease = { ...bootstrap.body, schema: "pirate.complete-linux-web2-release/1", requiredRoles: graph.requiredRoles, graph };
  assert(Buffer.byteLength(canonical(full)) > 65536, "the self-contained inventory must exceed the ordinary channel limit");
  const signedFull = await fixture.key.signWeb2Record({ purpose: "full-release", body: full, generation: 1 }) as SignedRecord<FullRelease>;
  assert.deepEqual(verifyRecord(signedFull, fixture.trust), full);
  const application = web2ApplicationReleaseBody(full);
  const signedApplication = await fixture.key.signWeb2Record({ purpose: "application-release", body: application, generation: 1 });
  assert.deepEqual(verifyRecord(signedApplication as SignedRecord<typeof application>, fixture.trust), application);
  const crossed = { ...application, artifactDigest: "0x" + "00".repeat(32) };
  await assert.rejects(
    fixture.key.signWeb2Record({ purpose: "application-release", body: crossed, generation: 1 }),
    /web2_record_signing_denied|key_channel_incomplete/,
  );
  const artifact = {
    schema: "pirate.web2-r9-signing-proof/1", artifactDigest: bootstrap.body.artifactDigest, sourceDigest: bootstrap.body.sourceDigest,
    intentBytes: Buffer.byteLength(canonical(full)), ordinaryChannelLimit: 65536,
    signedFullSha256: hashText(canonical(signedFull)), signedApplicationSha256: hashText(canonical(signedApplication)),
    inventoryFiles: Object.keys(bootstrap.body.files).length, selfContained: true,
  };
  if (process.env.R9_EVIDENCE_DIRECTORY) {
    await mkdir(process.env.R9_EVIDENCE_DIRECTORY, { recursive: true });
    await writeFile(join(process.env.R9_EVIDENCE_DIRECTORY, "signing-proof.json"), JSON.stringify(artifact, null, 2), { mode: 0o600 });
  }
});

test("setup pin lost reply reconciles original generation and never adds twice", { timeout: 30000 }, async (t) => {
  const fixture = await custodyFixture();
  t.after(() => fixture.close());
  const fbKey = (id: string, bucket = "community-a") => Buffer.from(`${id}:secret-${id}:${bucket}`).toString("base64");
  const tokenGen1 = fbKey("gen1"), tokenGen2 = fbKey("gen2");
  const accepted = new Map<string, Map<string, Uint8Array>>();
  const bucket = new Map<string, Uint8Array>();
  accepted.set(tokenGen1, bucket);
  accepted.set(tokenGen2, bucket);
  let addCount = 0, dropNextAdd = true;
  const transport = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === "https://rpc.filebase.io") {
      const token = request.headers.get("authorization")?.slice(7) ?? "";
      const pins = accepted.get(token);
      if (!pins) return new Response("refused", { status: 401 });
      if (url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, pins.keys());
      if (url.pathname === "/api/v0/add") {
        addCount++;
        const form = await request.formData(), file = form.get("file");
        assert(file instanceof File);
        const bytes = new Uint8Array(await file.arrayBuffer()), prepared = await preparePin(bytes, "application/json");
        pins.set(prepared.uri.slice(7), bytes);
        if (dropNextAdd) { dropNextAdd = false; throw Error("explicit lost add reply after retained provider effect"); }
        return new Response(JSON.stringify({ Hash: prepared.uri.slice(7), Name: "configuration", Size: bytes.length }) + "\n", { status: 200 });
      }
    }
    if (url.pathname.startsWith("/ipfs/")) {
      const cid = url.pathname.slice(6);
      for (const pins of accepted.values()) {
        const bytes = pins.get(cid);
        if (bytes) return new Response(bytes.buffer as ArrayBuffer, { status: 200 });
      }
    }
    return new Response("missing", { status: 404 });
  };
  const vault = await openCommunityMediaVault({ stateRoot: join(fixture.root, "wizard"), lease: fixture.lease, channel: fixture.key,
    keyRef: "community-media", keyGeneration: 1, installationId: fixture.installationId, send: transport });
  t.after(() => vault.dispose());
  const save = await vault.checkAndSave({ requestId: "aa".repeat(16), token: tokenGen1, baseGeneration: null });
  assert.equal(save.state, "saved");
  const pins = await openWeb2ConfigurationPins({ stateRoot: join(fixture.root, "wizard"), vault, lease: fixture.lease,
    installationId: fixture.installationId, send: transport });
  t.after(() => pins.close());
  const operationId = hashText("original setup commitment") as `0x${string}`;
  const bytes = new TextEncoder().encode(canonical({ schema: "disposable-configuration", operationId }));
  const prepared = await preparePin(bytes, "application/json");
  await assert.rejects(pins.pin({ operationId, uri: prepared.uri, bytes, sha256: prepared.sha256 }), /lost add reply/);
  const uncertain = await pins.journal(operationId);
  assert.equal(uncertain?.state, "uncertain");
  assert.equal(uncertain?.providerReceipt, null, "a reply lost before receipt cannot invent a provider receipt");
  assert.equal(addCount, 1);
  const replacement = await vault.checkAndSave({ requestId: "bb".repeat(16), token: tokenGen2, baseGeneration: 1 });
  assert.equal(replacement.state, "saved");
  await pins.pin({ operationId, uri: prepared.uri, bytes, sha256: prepared.sha256 });
  const journal = await pins.journal(operationId);
  assert.equal(journal?.state, "confirmed");
  assert.equal(journal?.generation, 2, "retry after same-bucket rotation reconciles under active generation");
  assert.equal(journal?.providerReceipt, null, "reconcile-only recovery does not fabricate the lost original receipt");
  assert.equal(addCount, 1, "an absent or lost reply never authorized a second non-idempotent add");
  const secondOperation = hashText("genuinely new setup commitment") as `0x${string}`;
  const secondBytes = new TextEncoder().encode(canonical({ schema: "disposable-configuration", operationId: secondOperation }));
  const secondPrepared = await preparePin(secondBytes, "application/json");
  await pins.pin({ operationId: secondOperation, uri: secondPrepared.uri, bytes: secondBytes, sha256: secondPrepared.sha256 });
  const secondJournal = await pins.journal(secondOperation);
  assert.equal(secondJournal?.generation, 2);
  assert.deepEqual(Object.keys(secondJournal!.providerReceipt!).sort(), ["bodySha256", "status"]);
  assert.equal(addCount, 2, "only the genuinely new operation used the active rotated generation");
  if (process.env.R9_EVIDENCE_DIRECTORY) {
    const artifact = {
      schema: "pirate.web2-r9-setup-pin-proof/1", operationId, uri: prepared.uri, sha256: prepared.sha256,
      firstGeneration: journal?.generation, secondGeneration: secondJournal?.generation, addCount,
      originalReceipt: journal?.providerReceipt, successfulReceiptKeys: Object.keys(secondJournal!.providerReceipt!).sort(),
      recoveredState: journal?.state,
    };
    await mkdir(process.env.R9_EVIDENCE_DIRECTORY, { recursive: true });
    await writeFile(join(process.env.R9_EVIDENCE_DIRECTORY, "setup-pin-proof.json"), JSON.stringify(artifact, null, 2), { mode: 0o600 });
  }
});

test("a setup file that never left is sent by the repeat, and by the same call after a short pause of the key service", { timeout: 30000 }, async (t) => {
  const fixture = await custodyFixture();
  t.after(() => fixture.close());
  const stored = new Map<string, Uint8Array>();
  let adds = 0;
  const send = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/v0/pin/ls")
      return filebasePinLs(url, stored.keys());
    if (url.pathname === "/api/v0/add") {
      adds++;
      const bytes = new Uint8Array(await ((await request.formData()).get("file") as File).arrayBuffer());
      const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
      stored.set(cid, bytes);
      return Response.json({ Hash: cid });
    }
    const bytes = stored.get(url.pathname.slice(6));
    return bytes ? new Response(bytes.slice()) : new Response("missing", { status: 404 });
  };
  const directory = join(fixture.root, "wizard");
  const vault = await openCommunityMediaVault({ stateRoot: directory, lease: fixture.lease, channel: fixture.key,
    keyRef: "community-media", keyGeneration: 1, installationId: fixture.installationId, send });
  t.after(() => vault.dispose());
  await vault.checkAndSave({ requestId: "aa".repeat(16), token: "token-generation-1", baseGeneration: null });
  // What the key client reports while the key service is away.
  const failures: Error[] = [];
  const useToken: typeof vault.useToken = async (...use) => {
    const failure = failures.shift();
    if (failure) throw failure;
    return vault.useToken(...use);
  };
  const pins = await openWeb2ConfigurationPins({ stateRoot: directory, vault: { ...vault, useToken }, lease: fixture.lease,
    installationId: fixture.installationId, send });
  t.after(() => pins.close());
  const file = async (name: string) => {
    const bytes = new TextEncoder().encode(canonical({ schema: "disposable-configuration", name })), prepared = await preparePin(bytes, "application/json");
    return { operationId: hashText(name) as `0x${string}`, uri: prepared.uri, bytes, sha256: prepared.sha256 };
  };

  const first = await file("first");
  failures.push(new Error("key service away for longer"));
  await assert.rejects(pins.pin(first), /away for longer/);
  assert.equal((await pins.journal(first.operationId))?.state, "prepared");
  assert.equal(adds, 0);
  await pins.pin(first);
  assert.equal((await pins.journal(first.operationId))?.state, "confirmed");
  assert.equal(adds, 1);

  const second = await file("second");
  failures.push(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), new Error("key_channel_incomplete"));
  await pins.pin(second);
  assert.equal((await pins.journal(second.operationId))?.state, "confirmed");
  assert.equal(adds, 2);
  await pins.pin(second);
  assert.equal(adds, 2);
});

// Ways to fail: the site that came back looks for its setup file in the lost bucket for
// ever and cannot be activated; the file is sent again on every repeat; one error of
// Filebase, or a power cut before the file is sent, ends it for good; a file that arrived is sent twice; a key that was replaced
// and revoked is still needed.
test("a setup file of a bucket that is gone is stored in the new one, also after an error or a change of the key", { timeout: 30000 }, async (t) => {
  const fixture = await custodyFixture();
  t.after(() => fixture.close());
  const published = new Map<string, Uint8Array>(), filebase = filebaseBuckets(published), directory = join(fixture.root, "wizard"), { send } = filebase;
  const file = async (name: string) => {
    const bytes = new TextEncoder().encode(canonical({ schema: "disposable-configuration", name })), prepared = await preparePin(bytes, "application/json");
    return { operationId: hashText(name) as `0x${string}`, uri: prepared.uri, bytes, sha256: prepared.sha256 };
  };
  const [first, second, third, fourth] = await Promise.all([file("first"), file("second"), file("third"), file("fourth")]);
  const open = async () => {
    const vault = await openCommunityMediaVault({ stateRoot: directory, lease: fixture.lease, channel: fixture.key,
      keyRef: "community-media", keyGeneration: 1, installationId: fixture.installationId, send });
    const pins = await openWeb2ConfigurationPins({ stateRoot: directory, vault, lease: fixture.lease, installationId: fixture.installationId, send });
    return { vault, pins };
  };
  const fbKey = (id: string, bucket: string) => Buffer.from(`${id}:secret-${id}:${bucket}`).toString("base64");
  const oldBucketKey = fbKey("old", "community-old");
  const newBucketKey1 = fbKey("new1", "community-new");
  const newBucketKey2 = fbKey("new2", "community-new");
  filebase.key(oldBucketKey);
  const lost = await open();
  await lost.vault.checkAndSave({ requestId: "aa".repeat(16), token: oldBucketKey, baseGeneration: null });
  for (const one of [first, second, third]) await lost.pins.pin(one);
  await lost.pins.close();
  lost.vault.dispose();

  published.clear();
  filebase.revoke(oldBucketKey);
  const tokens = join(directory, "community-media-vault");
  await rename(tokens, tokens + "-lost");
  await mkdir(tokens, { mode: 0o700 });
  await writeFile(join(tokens, "returned-tokens.json"), JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 0,
    bucket: "community-old", roots: [first.uri.slice(7)] }), { mode: 0o600 });
  const { vault, pins } = await open();
  t.after(() => vault.dispose());
  t.after(() => pins.close());
  const state = async (one: typeof first) => {
    const row = await pins.journal(one.operationId);
    return [row?.state, row?.generation, filebase.adds];
  };
  filebase.key(newBucketKey1);
  const save = { requestId: "bb".repeat(16), token: newBucketKey1, baseGeneration: null };
  assert.deepEqual(await vault.checkAndSave(save), { state: "other-bucket" });
  assert.deepEqual(await vault.checkAndSave({ ...save, oldStorageGone: true }), { state: "saved", generation: 2, recovered: false });
  await pins.pin(first);
  await pins.pin(first);
  assert.deepEqual(await state(first), ["confirmed", 2, 4]);

  // An error answer: Filebase does not have it, so it is sent again.
  filebase.failNextAdd("refused");
  await assert.rejects(pins.pin(second), /pin_provider_unavailable/);
  assert.deepEqual(await state(second), ["uncertain", 2, 5]);
  await pins.pin(second);
  assert.deepEqual(await state(second), ["confirmed", 2, 6]);

  // The power went after the file was marked as being sent and before it was.
  const cut = new DatabaseSync(join(directory, "web2-configuration-pins/configuration-pins.sqlite"));
  assert.equal(cut.prepare("INSERT INTO setup_pins(operation_id,uri,sha256,byte_length,generation,state,created_at) VALUES(?,?,?,?,2,'running',1)")
    .run(fourth.operationId, fourth.uri, fourth.sha256, fourth.bytes.length).changes, 1);
  cut.close();
  await pins.pin(fourth);
  assert.deepEqual(await state(fourth), ["confirmed", 2, 7]);

  // The file arrived without an answer, and its key was replaced and revoked since.
  filebase.failNextAdd("lost");
  await assert.rejects(pins.pin(third), /answer was lost/);
  filebase.key(newBucketKey2, newBucketKey1);
  assert.deepEqual(await vault.checkAndSave({ requestId: "cc".repeat(16), token: newBucketKey2, baseGeneration: 2 }),
    { state: "saved", generation: 3, recovered: false });
  filebase.revoke(newBucketKey1);
  await pins.pin(third);
  assert.deepEqual(await state(third), ["confirmed", 3, 8], "it is not sent twice");
  for (const one of [first, second, fourth]) await pins.pin(one);
  assert.equal(filebase.adds, 8);
});

// Ways to fail: an empty-body 403 or 500 sends again while storage is unreachable and
// may already hold the file; a 500 refusal or a power-cut running row stays stuck once
// storage confirms the file is missing; a power-cut running row whose file arrived is
// sent a second time.
test("a setup file in doubt waits while storage is unreachable and recovers once storage answers", { timeout: 30000 }, async (t) => {
  const fixture = await custodyFixture();
  t.after(() => fixture.close());
  const stored = new Map<string, Uint8Array>();
  let adds = 0;
  let pinLsUnavailable = false;
  let nextAddResponse: (() => Response) | undefined;
  const send = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/ipfs/")) {
      const bytes = stored.get(url.pathname.slice(6));
      return bytes ? new Response(bytes.slice()) : new Response("missing", { status: 404 });
    }
    if (url.pathname === "/api/v0/pin/ls") {
      if (pinLsUnavailable) return new Response("unavailable", { status: 503 });
      return filebasePinLs(url, stored.keys());
    }
    assert.equal(url.pathname, "/api/v0/add");
    adds++;
    if (nextAddResponse) {
      const reply = nextAddResponse;
      nextAddResponse = undefined;
      return reply();
    }
    const bytes = new Uint8Array(await ((await request.formData()).get("file") as File).arrayBuffer());
    const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
    stored.set(cid, bytes);
    return Response.json({ Hash: cid });
  };
  const directory = join(fixture.root, "wizard");
  const vault = await openCommunityMediaVault({
    stateRoot: directory,
    lease: fixture.lease,
    channel: fixture.key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId: fixture.installationId,
    send,
  });
  t.after(() => vault.dispose());
  await vault.checkAndSave({ requestId: "aa".repeat(16), token: "token-1", baseGeneration: null });
  const pins = await openWeb2ConfigurationPins({
    stateRoot: directory,
    vault,
    lease: fixture.lease,
    installationId: fixture.installationId,
    send,
  });
  t.after(() => pins.close());
  const file = async (name: string) => {
    const bytes = new TextEncoder().encode(canonical({ schema: "disposable-configuration", name }));
    const prepared = await preparePin(bytes, "application/json");
    return { operationId: hashText(name) as `0x${string}`, uri: prepared.uri, bytes, sha256: prepared.sha256 };
  };

  // Empty-body 403 proves nothing: stays uncertain while pin/ls is unreachable, then resends when missing.
  const empty403 = await file("empty-403");
  nextAddResponse = () => new Response("", { status: 403 });
  await assert.rejects(pins.pin(empty403), /pin_provider_unavailable/);
  assert.equal(adds, 1);
  pinLsUnavailable = true;
  await assert.rejects(pins.pin(empty403), /community_storage_access_unconfirmed/);
  assert.equal(adds, 1, "an unreachable storage must not trigger a blind second add");
  pinLsUnavailable = false;
  await pins.pin(empty403);
  assert.equal(adds, 2);
  assert.equal((await pins.journal(empty403.operationId))?.state, "confirmed");

  // 500 refusal without storing: resends once storage reports missing.
  const server500 = await file("server-500");
  nextAddResponse = () => new Response("server error", { status: 500 });
  await assert.rejects(pins.pin(server500), /pin_provider_unavailable/);
  assert.equal(adds, 3);
  await pins.pin(server500);
  assert.equal(adds, 4);
  assert.equal((await pins.journal(server500.operationId))?.state, "confirmed");

  // Power-cut running rows (normal install, goneThrough === 0): missing resends, held reconciles.
  const cutMissing = await file("cut-missing");
  const cutHeld = await file("cut-held");
  stored.set(cutHeld.uri.slice(7), cutHeld.bytes);
  const db = new DatabaseSync(join(directory, "web2-configuration-pins/configuration-pins.sqlite"));
  const insert = db.prepare("INSERT INTO setup_pins(operation_id,uri,sha256,byte_length,generation,state,created_at) VALUES(?,?,?,?,1,'running',1)");
  insert.run(cutMissing.operationId, cutMissing.uri, cutMissing.sha256, cutMissing.bytes.length);
  insert.run(cutHeld.operationId, cutHeld.uri, cutHeld.sha256, cutHeld.bytes.length);
  db.close();
  await pins.pin(cutMissing);
  assert.equal(adds, 5);
  assert.equal((await pins.journal(cutMissing.operationId))?.state, "confirmed");
  await pins.pin(cutHeld);
  assert.equal(adds, 5, "a power-cut row whose file is already held must not be sent again");
  assert.equal((await pins.journal(cutHeld.operationId))?.state, "confirmed");
});

test("managed key channel signs the two install authorities and authenticates rediscovery", { timeout: 120000 }, async t => {
  const { installationAuthorityFixture } = await import("./fixtures/linux-web2-installation.ts");
  const { web2Controller } = await import("./fixtures/web2-first-song-chain.ts");
  const { authenticateWeb2InstallEnrollment, authenticateWeb2InstallationAuthorization } = await import("../deploy/linux/web2-profile-authority.ts");
  const { enrollmentDocument, enrollmentTypedData, parseEnrollment, planDocument } = await import("../packages/community/hosted-enrollment.ts");
  const chain = await installationAuthorityFixture();
  t.after(chain.close);
  const base = chain.draft, original = chain.chain.original;
  const authority = { registrar: original.plan.registrar, registrarRevision: String(original.plan.registrarRevision), maxSafeBlockAgeSeconds: "600" };
  const fixed = { durableScope: "a".repeat(64), hostFingerprint: "fixture-host", targetDigest: "b".repeat(64),
    releaseArtifactDigest: "0x" + "c".repeat(64), releaseSourceDigest: "0x" + "d".repeat(64) };
  const custody = await custodyFixture({web2Signing: root => ({
    directory: join(root, "handoff"), admissions: [{purpose: "install-plan", generation: 2, ...fixed, registeredPlan: {
      registrationAuthority: authority, currentAdmissionFile: join(root, "host.json"), boundRuntimeFile: join(root, "bound.json"),
    }}],
  })});
  t.after(custody.close);
  const document = parseEnrollment({schema: "pirate.hosted-enrollment/1", id: base.enrollment.enrollmentId,
    inviteId: null, allowanceId: null, expiresAt: Math.floor(Date.now()/1000) + 3600, policyHash: hashText("fixture policy"),
    noticeSha256: hashText("fixture notice"), plan: planDocument(original.plan)});
  const unsignedDraft = {...base, enrollment: {...base.enrollment, operations: []}, authorization: {
    enrollment: enrollmentDocument(document), controllerSignature: await web2Controller.signTypedData(enrollmentTypedData(document)),
  }};
  const authorization = await authenticateWeb2InstallationAuthorization(chain.authority, unsignedDraft);
  const plan = {schema: "pirate.linux-web2-install-plan/1" as const, planId: "web2-" + base.enrollment.enrollmentId.slice(2),
    installationId: custody.installationId, generation: 2, ...fixed, registrationAuthority: authority};
  const submit = (body: unknown, registrationWitness?: `0x${string}`) => custody.key.signWeb2Record({
    purpose: "install-plan", body, generation: 2, ...(registrationWitness ? {registrationWitness} : {}),
  });
  async function accepted(body: unknown, witness?: `0x${string}`) {
    assert.deepEqual(verifyRecord(await submit(body, witness) as SignedRecord<unknown>, custody.trust), body);
  }
  async function denied(body: unknown, witness?: `0x${string}`) {
    const signed = async () => (await readdir(join(custody.root, "handoff"))).filter(name => name.startsWith("web2-signed-")).sort();
    const before = await signed();
    // With the code of the refusal, or without an answer if it has none of ours.
    await assert.rejects(submit(body, witness), (error: Error) => error instanceof KeyServiceRefused || error.message === "key_channel_incomplete");
    assert.deepEqual(await signed(), before);
  }
  const authorize = async (draft: typeof base) => {
    const now = Date.now();
    const host = signRecord({schema:"pirate.linux-web2-host-admission/1", installationId: custody.installationId,
      directoryInstallationId:draft.enrollment.installationId, communityId:draft.enrollment.communityId, generation:2,
      issuedAt:now-10000, expiresAt:now+3600000, hostFingerprint:fixed.hostFingerprint, releaseArtifactDigest:fixed.releaseArtifactDigest,
      targetDigest:fixed.targetDigest,draftDigest:canonicalDigest(draft),revokedPlanIds:[]},custody.trust,custody.issuer);
    await writeFile(join(custody.root,"host.json"), JSON.stringify(host), {mode:0o600});
  };
  const release = signRecord({schema:"pirate.complete-linux-web2-release/1",artifactDigest:fixed.releaseArtifactDigest,
    sourceDigest:fixed.releaseSourceDigest,graph:{installationId:custody.installationId,durableScope:fixed.durableScope,
      directoryRuntimeBinding:JSON.stringify(base.deployment)}},custody.trust,custody.issuer);
  await writeFile(join(custody.root,"bound.json"), JSON.stringify({schema:"pirate.web2-bound-runtime/1",applicationRelease:release}),{mode:0o600});
  const prior = {...plan,draft:unsignedDraft,enrollment:authorization};
  await accepted(prior);
  await denied({...prior, enrollment:{...authorization, enrollmentId:hashText("crossed")}});
  let witness: `0x${string}` | undefined;
  const evidence = await authenticateWeb2InstallEnrollment(chain.authority, unsignedDraft, raw => {witness = raw;});
  assert(evidence.schema === "pirate.linux-web2-enrollment-evidence/1" && witness === original.rawTransaction);
  await authorize(unsignedDraft);
  const discovered = {...plan,draft:unsignedDraft,enrollment:evidence};
  await denied(discovered);
  await denied(discovered, "0x0102");
  await accepted(discovered, witness);

  const receipt = {transactionHash:evidence.transactionHash,blockNumber:evidence.registrationBlock,blockHash:evidence.registrationBlockHash};
  const consumed = {...base,enrollment:{...base.enrollment,operations:[{kind:"registration" as const,state:"consumed" as const,
    transactionHash:evidence.transactionHash,receipt}]}};
  await authorize(consumed);
  const registered = {...plan,draft:consumed,enrollment:evidence};
  await accepted(registered);
  const crossed = hashText("other transaction");
  await denied({...registered,planId:"web2-" + crossed.slice(2)});
  await denied({...registered,enrollment:{...evidence, schema:"unknown"}});
  await denied({...registered,enrollment:{...evidence, enrollmentId:consumed.enrollment.enrollmentId}});
  await denied({...registered,enrollment:{...evidence, transactionHash:crossed}});
  await denied({...registered,enrollment:{...evidence, registrationBlockHash:crossed}});
  await denied({...registered,enrollment:{...evidence, configurationSha256:crossed.slice(2)}});
  await denied({...registered,enrollment:{...evidence, safeBlock:"0"}});
  await denied({...registered,registrationAuthority:{...authority,registrarRevision:"99"}});
  await denied({...registered,publishingAttachmentDigest:crossed});
  for(const id of [crossed, "0x"+"0".repeat(64), consumed.enrollment.enrollmentId+"\n"]){
    const other = {...consumed,enrollment:{...consumed.enrollment,enrollmentId:id}};
    await denied({...registered,draft:other,planId:"web2-"+id.slice(2)});
  }
  const wrongReceipt = {...receipt,transactionHash:crossed};
  const other = {...consumed,enrollment:{...consumed.enrollment,operations:[{...consumed.enrollment.operations[0]!,receipt:wrongReceipt}]}};
  await authorize(other);
  await denied({...registered,draft:other});
});
