// A late stage can steal a successor's decision, a fresh read can change
// the opening, and a failed or hung owner can let work escape the drain.
// Exercise the byte boundary with the actual service lock and both peers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, link, lstat, mkdir, mkdtemp, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer as httpServer, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { canonicalDigest } from "../deploy/linux/installed-records.ts";
import { listenCollectorAuthority } from "../deploy/linux/web2-collector-authority.ts";
import { foregroundCollector, type CollectorSource } from "../deploy/linux/web2-foreground-collector.ts";
import type { Web2HostAdmission } from "../deploy/linux/web2-profile-authority.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { collectorVerifier } from "../services/linux-collector-authority.ts";
import { siteStart, startupCollector, type SitePins, type SiteVerifier } from "../services/linux-collector-binding.ts";
import { linuxCollectorPeer } from "../services/linux-collector-peer.ts";
import { siteCollectorSelection } from "../services/linux-recognition-confirmation.ts";
import "./fixtures/service-user.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const boot = "a".repeat(64), digest = "b".repeat(64), tx = `0x${digest}` as const;
const loaded = JSON.stringify({ bootId: boot, digest });
const pins: SitePins = {
  choice: { generation: 1, targetDigest: digest }, installationId: "offline", planDigest: digest,
  originalSha256: tx, registrationTransaction: tx, managedProfileHash: tx, managedProfileGeneration: 1,
  attachmentDigest: tx, custodyBindingDigest: tx, selectionDigest: tx,
  safe: { schema: "pirate.linux-web2-enrollment-evidence/1", transactionHash: tx, registrationBlock: "4",
    registrationBlockHash: tx, safeBlock: "17", safeBlockHash: tx, observedAt: "101",
    configurationRevision: 1, configurationSha256: digest },
};
const opening = siteStart(boot, pins);
const gate = () => Promise.withResolvers<void>();

// Only this transport stands in for workerd's private Unix HTTP binding.
function transport(socketPath: string) {
  return (input: Request) => new Promise<Response>((resolve, reject) => {
    const url = new URL(input.url);
    const req = request({ socketPath, path: url.pathname + url.search, method: input.method,
      agent: false, signal: input.signal }, res => {
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
        status: res.statusCode, headers: { "content-type": res.headers["content-type"]! },
      }));
    });
    req.on("error", reject).end();
  });
}

async function setup(t: TestContext, installationId = "offline") {
  const stateRoot = await realpath(await mkdtemp(join(tmpdir(), "ca-")));
  const inputs = join(stateRoot, "inputs"), control = join(stateRoot, "control");
  const path = join(inputs, "collector.sock");
  const cleanup: Array<() => Promise<unknown>> = [() => rm(stateRoot, { recursive: true, force: true })];
  t.after(async () => { for (const done of cleanup) await done(); });
  await mkdir(inputs, { mode: 0o700 });
  await mkdir(control, { mode: 0o700 });
  const { lease, closeControl } = await acquireWeb2ServiceControl(control, installationId, { ownerKind: "web2-service" });
  cleanup.unshift(closeControl);
  const mount = { source: inputs, target: inputs, readOnly: true };
  const target = { installationId, stateRoot, allowedReadOnlyRoots: [inputs],
    allowedWritableRoots: [join(stateRoot, "data")], containers: [{ key: "application", ingress: true,
      user: process.getuid!() + ":" + process.getgid!(), mounts: [mount] }] };
  const listen = () => listenCollectorAuthority(lease, target, join(inputs, "readback.key"));
  return { lease, listen, target, cleanup, mount, stateRoot, inputs, path, send: transport(path) };
}

async function exchange(t: TestContext) {
  const { listen, cleanup, stateRoot, send } = await setup(t);
  const host = await listen();
  const loss = new AbortController(), stages: string[] = [];
  const owner = { safe: pins.safe, expiresAt: Date.now() + 60_000, async refresh() {} };
  const verify: SiteVerifier = async (stage, id) => {
    stages.push(stage);
    return { bootId: id, pins: structuredClone({ ...pins, safe: owner.safe }), expectedLoaded: loaded, expiresAt: owner.expiresAt,
      lost: loss.signal, check() { loss.signal.throwIfAborted(); }, beforeEnter: () => owner.refresh() };
  };
  const publish = () => host.publish(boot, opening, verify);
  const current = publish();
  cleanup.unshift(() => host.close());
  const read = (stage: "startup" | "application", id: string = current.id) =>
    collectorVerifier(send, stage, id)(stage, boot, t.signal);
  return { current, read, loss, owner, stages, send, publish, cleanup, stateRoot };
}

test("only matching private openings enter and stop waits for the inner call", { timeout: 15_000 }, async t => {
  const { current, send, stages, cleanup, stateRoot } = await exchange(t);
  const start = startupCollector(), application = linuxCollectorPeer(true);
  const ready = async () => ({ initialized: true, bootId: boot });
  const jobs: Promise<void>[] = [], wait = (job: Promise<void>) => { jobs.push(job); };
  const entered = gate(), finish = gate(), stopping = gate();
  const socketPath = join(await mkdtemp(join(stateRoot, "boot-")), "serve.sock");
  // Model the private path hook, keeping the peer's existing URL and frames.
  const server = httpServer((req, res) => {
    const id = req.url!.slice("/collector/".length);
    const init = { method: "POST", headers: { "content-type": req.headers["content-type"]! },
      body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: "half" };
    void start(new Request("http://private/collector", init), boot, ready, held => application(held, boot, ready, async (appBoot, signal) => {
      const grant = await collectorVerifier(send, "application", id)("application", appBoot, signal);
      assert.equal(grant.expectedLoaded, loaded);
      assert.deepEqual(grant.pins.safe, pins.safe);
      return { ...grant, expectedStart: siteStart(appBoot, grant.pins), run: session => session.enter(async () => {
        session.signal.addEventListener("abort", () => stopping.resolve(), { once: true });
        entered.resolve();
        await finish.promise;
      }) };
    }, wait), collectorVerifier(send, "startup", id), wait).then(async reply => {
      res.writeHead(reply.status);
      res.flushHeaders();
      res.end(await reply.text());
    }).catch(() => res.destroy());
  });
  server.listen(socketPath);
  await once(server, "listening");
  cleanup.unshift(async () => { finish.resolve(); server.close(); server.closeAllConnections(); });
  let drained = false;
  const call = request({ socketPath, method: "POST", path: "/collector/" + current.id,
    headers: { "content-type": "application/x-ndjson" }, agent: false, signal: t.signal });
  const body = once(call, "response").then(async ([response]) => {
    let text = "";
    for await (const part of response) text += part;
    drained = true;
    return text;
  });
  call.write(opening);
  await entered.promise;
  call.end('{"action":"stop","stopId":"00000000-0000-4000-8000-000000000001"}\n');
  await stopping.promise;
  assert.deepEqual(stages, ["startup", "application"]);
  assert.equal(drained, false);
  finish.resolve();
  assert.equal(await body, '{"status":"drained","stopId":"00000000-0000-4000-8000-000000000001"}\n');
  await Promise.all(jobs);
  await current.retire();
});

test("a stage is single use, ordered and tied to one opening even on the same boot", async t => {
  const { read, current, publish, stages } = await exchange(t);
  await assert.rejects(read("application"));
  const first = await read("startup");
  await assert.rejects(read("startup"));
  await first.beforeEnter();
  const app = await read("application");
  await assert.rejects(read("application"));
  await current.retire();
  const next = publish();
  await assert.rejects(app.beforeEnter());
  await assert.rejects(read("startup"));
  await (await read("startup", next.id)).beforeEnter();
  assert.deepEqual(stages, ["startup", "application", "startup"]);
});

test("a second safe observation cannot silently replace the opening", async t => {
  const { read, owner } = await exchange(t);
  await (await read("startup")).beforeEnter();
  owner.safe = { ...pins.safe, safeBlock: "18", observedAt: "102" };
  await assert.rejects(read("application"));
});

for (const reason of ["expired", "refused", "revoked", "displaced", "changed", "stalled"]) {
  test("no new work when owner is " + reason, { timeout: 12_000 }, async t => {
    const { read, current, owner, loss, stateRoot } = await exchange(t);
    if (reason === "expired") {
      owner.expiresAt = Date.now() - 1;
      return assert.rejects(read("startup"));
    }
    await (await read("startup")).beforeEnter();
    const app = await read("application");
    const checking = gate(), release = gate();
    owner.refresh = async () => {
      checking.resolve();
      if (reason === "refused") throw Error("held");
      await release.promise;
    };
    const denied = assert.rejects(app.beforeEnter());
    await checking.promise;
    const lock = join(stateRoot, "control/active-web2-service.json");
    if (reason === "displaced") await rename(lock, lock + ".held");
    if (reason === "revoked") loss.abort();
    let retired = false;
    const drain = reason === "changed" ? current.retire().then(() => { retired = true; }) : undefined;
    if (reason === "stalled") await denied;
    if (drain) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(retired, false);
    release.resolve();
    try { await denied; }
    finally { if (reason === "displaced") await rename(lock + ".held", lock); }
    await drain;
    assert(current.signal.aborted);
    assert.throws(app.check);
  });
}

test("missing host, writable mount, open parent and foreign sockets fail closed", async t => {
  const { listen, inputs, mount, path, send, cleanup } = await setup(t);
  await assert.rejects(collectorVerifier(send, "startup", crypto.randomUUID())("startup", boot, t.signal));
  mount.readOnly = false;
  await assert.rejects(listen());
  mount.readOnly = true;
  await chmod(inputs, 0o755);
  await assert.rejects(listen());
  await chmod(inputs, 0o700);
  const host = await listen();
  await rename(path, path + ".moved");
  const other = createServer();
  other.listen(path);
  await once(other, "listening");
  cleanup.unshift(async () => { other.close(); await once(other, "close"); });
  const inode = (await lstat(path)).ino;
  await assert.rejects(host.close());
  await assert.rejects(listen());
  assert.equal((await lstat(path)).ino, inode);
});

test("a service running as root never opens the socket", async t => {
  const { listen, target, cleanup } = await setup(t);
  const [app] = target.containers, { user } = app!;
  // The container agrees, so that only the refusal of root itself is left. A
  // later refusal would name the private directory, which root does not own.
  app!.user = "0:" + process.getgid!();
  const root = t.mock.method(process as { getuid(): number }, "getuid", () => 0);
  await assert.rejects(listen(), error => error instanceof assert.AssertionError && !/backend_private/.test(error.message));
  root.mock.restore();
  app!.user = user;
  const host = await listen();
  cleanup.unshift(() => host.close());
});

// Leave only the published link, as when a service dies after publication.
// A live listener, changed ownership or an unsafe entry must prevent reuse.
function abandon(path: string) {
  execFileSync(process.execPath, ["--input-type=commonjs", "-e", `
    const fs = require("node:fs"), { join, dirname } = require("node:path");
    const path = process.argv[1], staged = join(dirname(path), "s");
    require("node:net").createServer().listen(staged, () => {
      fs.chmodSync(staged, 0o600);
      fs.linkSync(staged, path);
      fs.unlinkSync(staged);
      process.exit(0);
    });
  `, path], { timeout: 5000 });
}

test("only the service owner can recover a private abandoned authority socket", async t => {
  const { listen, cleanup, stateRoot, path, send } = await setup(t);
  abandon(path);
  const stale = await lstat(path, { bigint: true });
  assert(stale.isSocket());
  const lock = join(stateRoot, "control/active-web2-service.json");
  await rename(lock, lock + ".held");
  try { await assert.rejects(listen()); }
  finally { await rename(lock + ".held", lock); }
  assert.equal((await lstat(path, { bigint: true })).ino, stale.ino);
  await link(path, path + ".alias");
  await assert.rejects(listen());
  assert.equal((await lstat(path)).nlink, 2);
  await unlink(path + ".alias");
  await chmod(path, 0o666);
  await assert.rejects(listen());
  assert.equal((await lstat(path, { bigint: true })).ino, stale.ino);
  await chmod(path, 0o600);

  const host = await listen();
  cleanup.unshift(() => host.close());
  const live = await lstat(path, { bigint: true });
  assert(live.isSocket() && live.nlink === 1n && (live.mode & 0o777n) === 0o600n);
  await assert.rejects(listen());
  assert.equal((await lstat(path, { bigint: true })).ino, live.ino);
  const current = host.publish(boot, opening, async () => ({
    bootId: boot, pins, expectedLoaded: loaded, lost: t.signal, expiresAt: Date.now() + 30_000,
    check() {}, async beforeEnter() {},
  }));
  await (await collectorVerifier(send, "startup", current.id)("startup", boot, t.signal)).beforeEnter();
  await host.close();
  await assert.rejects(lstat(path), { code: "ENOENT" });
  await writeFile(path, "occupied", { mode: 0o600 });
  const file = await lstat(path);
  await assert.rejects(listen());
  assert.equal((await lstat(path)).ino, file.ino);
});

// Use the restart fixture's settled first activation so that inspection
// succeeds and a real socket collision occurs before the serve request.
test("a refused listener cannot strand change or shutdown, even during startup", { timeout: 120_000 }, async t => {
  const { lease, listen, cleanup, stateRoot: root, path } = await setup(t, "web2-first-song-fixture-installation");
  const site = await web2FirstSongFixture({ nativeOriginal: true, discussionRenewal: true, authorizationVersion: 2,
    evidenceDirectory: join(root, "evidence"),
    offlineCollector: { targetDigest: "d".repeat(64), transport: async () => assert.fail("no question") } });
  cleanup.unshift(site.close);
  const { application, chain } = site, { env, grant, deployment } = application;
  const original = env.NATIVE_APPLICATION_ORIGINAL_JSON!, activation = env.WEB2_PUBLISHING_ACTIVATION_JSON!;
  const { record: { body: plan } } = await web2NativeOriginal(original);
  const { installationId, generation, targetDigest, draft, hostFingerprint, releaseArtifactDigest } = plan;
  const { scope, admissionReference } = JSON.parse(activation).body.attachment.selection;
  const { service: issuer, host } = await renewalFixture(), first = application.configuration();
  const custody = { keyReference: "publisher", generation: 1, installationId, publisher: scope.publisher };
  const registration = issuer.sign<ManagedPublishingRegistration>({
    schema: "pirate.managed-publishing-registration/1", issuerKeyId: issuer.trust.keyId,
    scope, grant, admissionReference, deployment, serviceOrigin: deployment.managedOrigin,
    configurationSha256: hashJson(first), registrationOriginal: { plan: planDocument(chain.original.plan),
      transactionHash: chain.original.transactionHash, rawTransaction: chain.original.rawTransaction },
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { keyReference: "unused", generation: 1, sha256: hashJson("unused") },
    moderation: { budgetPeriod: "offline", requestCap: 1 },
  });
  const running = [{ key: "app", id: "1".repeat(64), startedAt: "2026-12-28T00:01:00Z" }];
  const issuedAt = Date.now() - 1000;
  const admission = host.sign<Web2HostAdmission>({ schema: "pirate.linux-web2-host-admission/1", installationId,
    directoryInstallationId: scope.installationId, communityId: scope.communityId, generation, hostFingerprint,
    releaseArtifactDigest, targetDigest, draftDigest: canonicalDigest(draft), revokedPlanIds: [],
    issuedAt, expiresAt: issuedAt + 180_000 });
  const selection = siteCollectorSelection(first), slots = { original: issuer.sign(selection) };
  const receipt = chain.enrolled.receipt;
  const socketPath = join(await mkdtemp(join(root, "boot-")), "serve.sock");
  const source: Omit<CollectorSource, "bind"> = {
    socketPath, bootId: boot, expectedLoaded: loaded, original, policy: { generation, targetDigest }, running,
    trust: host.trust, managedTrust: issuer.trust, managedProfileHash: hashText("actual Web2 fixture managed"),
    managedProfileGeneration: 2,
    async observe() { return { bootId: boot, digest }; },
    async read() {
      const current = await application.directorySnapshot();
      assert.equal(current.eligibility.status, "available");
      return { bootId: boot, running, admission, primary: true, retired: true, holds: [], storagePins: [hashJson(first)],
        activation, applied: application.discussionRenewal!.applied, registration, slots,
        lost: t.signal, configuration: current.config, transaction: current.configurationEvidence.log.transactionHash,
        safe: { schema: "pirate.linux-web2-enrollment-evidence/1", registrationBlock: String(receipt.blockNumber),
          registrationBlockHash: receipt.blockHash, transactionHash: receipt.transactionHash,
          observedAt: String(Math.floor(Date.now() / 1000)), safeBlock: String(current.blockNumber),
          safeBlockHash: current.blockHash, configurationRevision: 1, configurationSha256: hashJson(current.config).slice(2) } };
    },
  };
  const owner = await listen();
  cleanup.unshift(() => owner.close());
  const inode = (await lstat(path)).ino;
  for (const when of ["after", "change", "close", "late success"]) {
    if (when === "late success") await owner.close();
    const entered = gate(), release = gate();
    let selected = true, finished = false;
    const holder = foregroundCollector(lease, t.signal, async () => selected ? {
      ...source, async listen() {
        entered.resolve();
        await release.promise;
        try { return await listen(); }
        finally { finished = true; }
      },
    } : undefined);
    const attempt = holder.run();
    await Promise.race([entered.promise, attempt.then(() => assert.fail("listener skipped"))]);
    selected = false;
    const outcome = when === "late success" ? attempt.then(value => assert.equal(value, "cancelled"))
      : assert.rejects(attempt, /community_socket_not_reclaimable/);
    if (when === "after") {
      release.resolve();
      await outcome;
    }
    const done = when === "close" ? holder.close() : holder.change(async () => { assert(finished); });
    release.resolve();
    await done;
    assert(finished);
    await outcome;
    await holder.close();
    if (when === "late success") await assert.rejects(lstat(path), { code: "ENOENT" });
    else assert.equal((await lstat(path)).ino, inode);
    await lease.assertHeld();
  }
});
