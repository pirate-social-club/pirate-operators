import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonical, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { acquireOperation, processIdentity, privateDirectory } from "../deploy/linux/backend-state.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { canonicalDigest, signRecord, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease, FullRelease } from "../deploy/linux/installed-release.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openWeb2ConfigurationPins } from "../deploy/linux/web2-configuration-pins.ts";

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
  const accepted = new Map<string, Map<string, Uint8Array>>();
  accepted.set("token-generation-1", new Map());
  accepted.set("token-generation-2", new Map());
  let addCount = 0, dropNextAdd = true;
  const transport = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === "https://rpc.filebase.io") {
      const token = request.headers.get("authorization")?.slice(7) ?? "";
      const pins = accepted.get(token);
      if (!pins) return new Response("refused", { status: 401 });
      if (url.pathname === "/api/v0/pin/ls") {
        const keys = Object.fromEntries([...pins.keys()].map((cid) => [cid, { Type: "recursive" }]));
        return new Response(JSON.stringify({ Keys: keys }), { status: 200 });
      }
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
  const save = await vault.checkAndSave({ requestId: "aa".repeat(16), token: "token-generation-1", baseGeneration: null });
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
  const replacement = await vault.checkAndSave({ requestId: "bb".repeat(16), token: "token-generation-2", baseGeneration: 1 });
  assert.equal(replacement.state, "saved");
  await pins.pin({ operationId, uri: prepared.uri, bytes, sha256: prepared.sha256 });
  const journal = await pins.journal(operationId);
  assert.equal(journal?.state, "confirmed");
  assert.equal(journal?.generation, 1, "retry after rotation used the first durable dispatch generation");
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
