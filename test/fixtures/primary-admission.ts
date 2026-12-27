import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { installationReadbackMessage, installationReadbackTypedData } from "../../packages/community/web2-installation-readback.ts";
import { canonicalProfile, profileDigest } from "../../deploy/linux/profile-canonical.ts";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import { sharedLeaf } from "./shared-ingress.ts";

assert.deepEqual((await readFile("/proc/net/dev", "utf8")).trim().split("\n").slice(2).map(line => line.split(":")[0].trim()), ["lo"]);
function signer(keyId: string) {
  const pair = generateKeyPairSync("ed25519");
  const trust = { keyId, spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  return { trust, sign: (body: object) => signRecord(body, trust, pair.privateKey.export({ type: "pkcs8", format: "der" })) };
}
const first = signer("current"), next = signer("successor"), other = signer("current");
// Substitute only the two public constants in this disposable process.
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([first.trust, next.trust])) };
  return resolve(name, context);
} });
const { primaryAdmission, acceptPrimaryApproval } = await import("../../deploy/linux/primary-admission.ts");
const { primaryReadback, startPublicIngress, publicIngressFrom, inspectCommunityIngress } = await import("../../deploy/linux/public-ingress.ts");
const { ingressFixture } = await import("./linux-web2-installation.ts");
const { hostedOriginFixture, roles } = await import("./web2-hosted-origin.ts");
const cleanup: (() => Promise<void>)[] = [];
const f = await ingressFixture();
const results: string[] = [];
try {
  const hostname = "upstream.test", origin = "https://" + hostname;
  const entrance = await sharedLeaf(f.root, "DNS:" + hostname, hostname);
  const ca = await readFile(entrance.tlsCertFile);
  const placement = { ipv4: "192.0.2.10", ipv6: null, hostFingerprint: "1".repeat(64) };
  const config = join(f.root, "config"), wizard = join(config, "wizard");
  await mkdir(wizard, { mode: 0o700 });
  function site(change = {}, leaf = entrance) {
    return publicIngressFrom({ ...f.ingress, origin, httpPort: 80, httpsPort: 443,
      tls: { kind: "hns-primary", entrance: leaf, placement: { ...placement, ...change } } });
  }
  const p = site();
  const setup = await hostedOriginFixture({ after(fn) { cleanup.push(fn); } });
  const primaryChoice = { hostnameMode: "hns-primary" as const, hostname };
  const mode = process.argv[2];
  const registration = mode === "funded" || mode === "unfunded";
  const publisher = privateKeyToAccount(generatePrivateKey());
  const address = publisher.address.toLowerCase() as Hex;
  setup.state.funded = mode === "funded";
  const statusTimes: number[] = [];
  let status: object | undefined, delivery: unknown;
  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/prepare") return setup.inputs.transport!(url, init);
    const { enrollmentId } = JSON.parse(String(init?.body));
    if (path === "/readiness")
      return Response.json({ schema: "pirate.hosted-enrollment-readiness/1", enrollmentId, registration: "open" });
    assert.equal(path, "/status");
    statusTimes.push(performance.now());
    return Response.json({ ...status, primaryApproval: delivery });
  };
  const inputs = { hostedOrigin: undefined, primaryChoice, primaryIngress: p,
    ...(registration ? { transport, settlementReadMs: 60, publisherProof: {
      ...setup.inputs.publisherProof!, selected: async () => ({ address, custodyBindingDigest: "0x" + "3".repeat(64) as Hex }),
    } } : {}) };
  const page = await setup.open(inputs);
  const saved = await page.send("identity-save", { revision: page.snapshot().revision, name: "Studio" });
  await page.send("prepare", { revision: saved.revision, ...roles, ...(registration ? { publisher: address } : {}), ...primaryChoice });
  const journal = await setup.read();
  assert.equal(journal.request.origin, origin);
  assert.deepEqual([setup.attempts.length, setup.pins.length, setup.preparations.length], [0, 1, 1]);
  assert.equal((await setup.open(inputs)).snapshot().primaryApproval, "hns_primary_approval_missing");
  results.push("prepared");

  const { communityId, installationId } = journal.plan.config;
  const ids = { communityId, installationId, enrollmentId: journal.prepared.enrollmentId };
  const challenge = "/.well-known/pirate-community.json?enrollmentId=" + ids.enrollmentId + "&communityId=" +
    communityId + "&installationId=" + installationId + "&nonce=0x" + randomBytes(32).toString("hex");
  const body = { schema: "pirate.hns-primary-approval/1", origin, ...ids, ...placement,
    spkiSha256: entrance.allowedSpkiSha256[0], issuedAt: 1700000000, sequence: 4 };
  const good = first.sign(body);
  const read = (path: string, host = hostname, method = "GET") => new Promise<number>((resolve, reject) => {
    request({ hostname: "127.0.0.1", port: 443, localAddress: "127.0.0.2", method, path, servername: hostname, ca,
      headers: { Host: host }, agent: false, signal: AbortSignal.timeout(3000) }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode!));
    }).once("error", reject).end();
  });
  f.setApplicationHandler((req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ schema: "pirate.community-application/1", infrastructure: "provisioned", signIn: "available" }));
      return;
    }
    if (mode === "upgrade" && req.url === "/api/feed") {
      res.end(JSON.stringify({ schema: "pirate.community-feed/1", communityId, posts: [] }));
      return;
    }
    if (mode === "upgrade" && req.url === "/api/public/community") {
      res.end(JSON.stringify({ communityId, name: "Studio", posts: [] }));
      return;
    }
    res.end(JSON.stringify(req.url === "/.well-known/pirate-client.json"
      ? { schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin } : { communityId }));
  });
  const launch = (ingress = p) => startPublicIngress(ingress, f.lease, () => f.lease.assertHeld(),
    communityId, { kind: "client", identity: ids });
  const opened = async () => {
    for (let i = 0; i < 80; i++) {
      if (await read("/") === 200) return;
      await delay(100);
    }
    assert.fail("still closed after durable approval");
  };
  if (registration) {
    const binding = { generation: 1, planId: "installation", durableScope: "1".repeat(64),
      releaseArtifactDigest: ("0x" + "2".repeat(64)) as Hex, releaseSourceDigest: ("0x" + "3".repeat(64)) as Hex,
      targetDigest: "4".repeat(64), hostFingerprint: placement.hostFingerprint };
    let config = journal.plan.config, registered = false;
    const installation = () => primaryReadback(p, communityId, {
      schema: "pirate.linux-web2-installation-authorization/1", enrollmentId: ids.enrollmentId,
      configurationSha256: profileDigest(config),
    }, { ...binding, configuration: config, enrollmentId: ids.enrollmentId });
    f.setApplicationHandler(async (req, res) => {
      const url = new URL(req.url!, origin);
      if (url.pathname === "/.well-known/pirate-community.json") {
        if (registered && mode === "unfunded") { res.writeHead(503).end(); return; }
        const message = installationReadbackMessage({ config, enrollmentId: ids.enrollmentId,
          nonce: url.searchParams.get("nonce") as Hex, installation: binding });
        const signature = await publisher.signTypedData(installationReadbackTypedData(config, message));
        res.end(JSON.stringify({ schema: "pirate.web2-installation-readback-response/1", configuration: config,
          proof: { schema: "pirate.web2-installation-readback/1", ...message, signature } }));
      } else if (url.pathname === "/.well-known/pirate-client.json") {
        res.end(JSON.stringify({ schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin }));
      } else res.end(JSON.stringify({ communityId }));
    });
    const listener = await startPublicIngress(p, f.lease, () => f.lease.assertHeld(), communityId, installation());
    try {
      assert.equal(await read("/"), 503);
      results.push("installed");
      const transactionHash = ("0x" + "5".repeat(64)) as Hex;
      status = { schema: "pirate.hosted-enrollment-status/1", ...ids, profile: journal.plan.profile,
        configurationUri: journal.plan.uri, operations: [{ kind: "registration", state: "consumed", transactionHash,
          receipt: { blockNumber: "10", blockHash: transactionHash, transactionHash } }] };
      delivery = first.sign({ ...body, ipv4: "192.0.2.14" });
      const authorized = await page.send("authorize", { revision: page.snapshot().revision, signature: "0x01" });
      const view = await page.send("registration-status", { revision: authorized.revision });
      assert.equal(view.enrollmentStep, "registered");
      assert.equal(view.fundingAvailable, mode === "funded");
      assert.equal(view.primaryApproval, "hns_primary_approval_mismatch");
      assert.equal((await setup.read()).enrollment.operations[0].transactionHash, transactionHash);
      registered = true;
      const proof = primaryReadback(p, communityId, { schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash, registrationBlockHash: transactionHash });
      assert.equal(await listener.recheckPrimary(communityId, proof), false);
      if (mode === "funded") {
        config = { ...config, configurationRevision: 2, learningRecords: "0x" + "7".repeat(40) };
        assert.equal(await listener.recheckPrimary(communityId, installation()), false);
      }
      results.push("registered");
      delivery = undefined;
      const before = statusTimes.length;
      for (let i = 0; i < 200 && statusTimes.length < before + 3; ++i) await delay(20);
      assert(statusTimes.length >= before + 3, "status must repeat after settlement");
      assert(statusTimes[before + 2]! - statusTimes[before + 1]! >= 110, "slow down after unchanged replies");
      delivery = good;
      await opened();
      assert.equal(page.snapshot().primaryApproval, undefined);
      results.push("opened");
      const stopped = statusTimes.length;
      await delay(1200);
      assert.equal(statusTimes.length, stopped);
      results.push("stopped polling");
    } finally { await page.settled(); await listener.stop(); }
  } else if (mode === "upgrade") {
    const { composeHostIngress } = await import("../../deploy/linux/web2-host-compose.ts");
    const local = { serviceIP: placement.ipv4, serviceHash: "2".repeat(64), playbackHash: "3".repeat(64),
      feedOwner: "0x" + "4".repeat(40), probeReference: "5".repeat(64), probeSha256: "6".repeat(64) };
    const identities = { hostname, communityId, upstreamCaSha256: f.ingress.upstreamCaSha256,
      swarmTokenSha256: local.serviceHash, addresses: { "live-feed": local.feedOwner } } as
      import("../../deploy/linux/web2-host-keys.ts").HostIdentities;
    const compose = (privateWriter = local) => composeHostIngress({
      schema: "pirate.web2-host-facts/1", hostname, primary: entrance, serverIpv4: placement.ipv4, features: ["live"],
      paths: { state: config, caddy: f.ingress.executable }, ports: { upstream: Number(new URL(f.ingress.upstream).port) },
      playback: { privateWriter, writerHost: "writer.example", gatewayHost: "gateway.example", paidOwner: "0x" + "7".repeat(40) },
    }, identities, { identities, hostFingerprint: placement.hostFingerprint });
    await assert.rejects(compose(), /hns_primary_approval_missing/);
    await acceptPrimaryApproval(p, ids, good);
    await assert.rejects(compose({ ...local, playbackHash: local.serviceHash }), /hns_primary_live_refused/);
    const selected = await compose();
    assert.deepEqual(selected.tls, p.tls);
    assert(!Object.hasOwn(selected, "writer"));
    const listener = await launch();
    try {
      assert.equal(await read("/health"), 200);
      const facts = { installationId: "site", communityId, origin, hostnameMode: "hns-primary",
        serverIpv4: placement.ipv4, service: "/service.json", generation: 1, nextGeneration: 2,
        stateRoot: "/state", priorRoot: "/old", primaryCertificate: ca.toString("utf8"),
        primaryPlacement: { ingressSha256: profileDigest(p), records: [hostname + ". A " + placement.ipv4,
          "_443._tcp." + hostname + ". TLSA 3 1 1 " + body.spkiSha256] }, writer: null,
        names: { hns: true, ens: false, primary: { name: hostname, tlsCertSha256: entrance.tlsCertSha256,
          allowedSpkiSha256: entrance.allowedSpkiSha256 } } };
      const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B",
        join(import.meta.dirname, "primary-upgrade-health.py"), JSON.stringify(facts), entrance.tlsCertFile,
        (await sharedLeaf(f.root, "DNS:" + hostname, hostname)).tlsCertFile]);
      results.push(...JSON.parse(stdout));
      const { captureWeb2HostContinuity } = await import("../../deploy/linux/web2-host-inspect-continuity.ts");
      const snapshot = await captureWeb2HostContinuity({
        capturedAt: Date.now(), ingress: p,
        identity: { installationId: "site", communityId, canonicalOrigin: origin, generation: 2,
          durableScope: "site", activeConfigurationRevision: 1 },
        wizard: { originalPresent: true, initializedMarkerPresent: true, initializedMarkerValid: true,
          phase: "running", registrationState: "registered" },
      }, { enabled: true });
      assert.equal(snapshot.public.feed.status, "empty");
    } finally { await listener.stop(); }
  } else if (mode === "recovery") {
    const current = join(wizard, "primary-approval.json");
    await acceptPrimaryApproval(p, ids, good);
    const later = first.sign({ ...body, sequence: 5, issuedAt: 4102444800 });
    const bytes = canonicalProfile(later) + "\n";
    await writeFile(join(wizard, "primary-approval-5.json"), bytes, { mode: 0o600 });
    const pending = join(wizard, ".primary-" + randomUUID());
    await writeFile(pending, "interrupted", { mode: 0o600 });
    const listener = await launch();
    try {
      assert.equal(await read("/"), 200);
      await assert.rejects(readFile(pending), { code: "ENOENT" });
      assert.equal(await readFile(current, "utf8"), bytes);
      results.push("recovered");
      await chmod(current, 0);
      await delay(2100);
      assert.equal(await read("/"), 200);
      await chmod(current, 0o600);
      results.push("read retried");
      await rm(current);
      await delay(2100);
      assert.equal(await read("/"), 503);
      assert.equal(await primaryAdmission(p, ids), "hns_primary_approval_missing");
      results.push("closed");
      await acceptPrimaryApproval(p, ids, later);
      await opened();
      const different = first.sign({ ...body, sequence: 5, issuedAt: 1700000001 });
      await writeFile(current, bytes.trimEnd());
      assert.equal(await primaryAdmission(p, ids), "hns_primary_approval_damaged");
      await assert.rejects(acceptPrimaryApproval(p, ids, different));
      await acceptPrimaryApproval(p, ids, later);
      assert.equal(await readFile(current, "utf8"), bytes);
      const numbered = join(wizard, "primary-approval-5.json");
      for (const damage of ["missing", "truncated"]) {
        if (damage === "missing") await rm(numbered);
        else await writeFile(numbered, bytes.slice(0, -8));
        assert(await primaryAdmission(p, ids));
        await assert.rejects(acceptPrimaryApproval(p, ids, good));
        await assert.rejects(acceptPrimaryApproval(p, ids, different));
        await acceptPrimaryApproval(p, ids, later);
        assert.equal(await readFile(numbered, "utf8"), bytes);
        assert.equal(await primaryAdmission(p, ids), null);
      }
    } finally { await listener.stop(); }
  } else {
  const edge = await launch();
  try {
    assert.equal(await read(challenge), 200);
    for (const path of ["/", "/api/feed", "/.well-known/pirate-client.json", challenge + "&extra=1",
      challenge.replace(communityId, "0x" + "a".repeat(64)), challenge.replace("nonce=", "noise="),
      challenge.replace("pirate-", "%70irate-")]) assert.equal(await read(path), 503, path);
    assert.equal(await read(challenge, hostname, "POST"), 503);
    for (const host of ["other.test", "127.0.0.1", hostname + ":444"]) assert.notEqual(await read(challenge, host), 200);
    results.push("challenge");
    for (const bad of [other.sign(body), { ...good, body: { ...body, sequence: 5 } }, ...[
      { schema: "wrong" }, { origin: "https://other.test" }, { installationId: "0x" + "b".repeat(64) },
      { enrollmentId: "0x" + "c".repeat(64) }, { communityId: "0x" + "d".repeat(64) },
      { ipv4: "192.0.2.11" }, { ipv6: "2001:db8::1" }, { hostFingerprint: "2".repeat(64) },
      { spkiSha256: "f".repeat(64) }, { sequence: 0 }, { issuedAt: -1 }, { extra: true },
    ].map(change => first.sign({ ...body, ...change }))]) await assert.rejects(acceptPrimaryApproval(p, ids, bad));
    assert.equal(await read("/"), 503);
    await acceptPrimaryApproval(p, ids, good);
    await acceptPrimaryApproval(p, ids, good);
    await opened();
    await inspectCommunityIngress(p, communityId, true);
    assert.equal(await primaryAdmission(p, ids), null);
    results.push("approved");
  } finally { await edge.stop(); }

  const current = join(wizard, "primary-approval.json"), savedBytes = await readFile(current);
  await writeFile(join(wizard, ".unfinished-primary-approval.json.cut"), "{", { mode: 0o600 });
  const resumed = await launch();
  try { assert.equal(await read("/"), 200); } finally { await resumed.stop(); }
  results.push("restart");
  await assert.rejects(acceptPrimaryApproval(p, ids, first.sign({ ...body, sequence: 3 })));
  await assert.rejects(acceptPrimaryApproval(p, ids, first.sign({ ...body, issuedAt: body.issuedAt + 1 })));
  assert.deepEqual(await readFile(current), savedBytes);
  assert.equal(await primaryAdmission(site({}, await sharedLeaf(f.root, "DNS:" + hostname, hostname)), ids),
    "hns_primary_approval_mismatch");
  assert.equal(await primaryAdmission(site({ hostFingerprint: "3".repeat(64) }), ids), "hns_primary_approval_mismatch");
  const moved = site({ ipv4: "192.0.2.11" });
  assert.equal(await primaryAdmission(moved, ids), "hns_primary_approval_mismatch");
  results.push("moved");
  await rm(p.configurationFile);
  const returned = await launch(moved);
  try {
    assert.equal(await read("/"), 503);
    assert.equal(await read(challenge), 200);
    await acceptPrimaryApproval(moved, ids, next.sign({ ...body, ipv4: "192.0.2.11", sequence: 5 }));
    await opened();
    results.push("reapproved");
  } finally { await returned.stop(); }
  await writeFile(current, savedBytes);
  assert.equal(await primaryAdmission(p, ids), "hns_primary_approval_older");
  await assert.rejects(acceptPrimaryApproval(p, ids, good));
  await writeFile(current, "{");
  assert.equal(await primaryAdmission(moved, ids), "hns_primary_approval_damaged");
  const closed = await launch(moved);
  try { assert.equal(await read("/"), 503); } finally { await closed.stop(); }
  results.push("rollback refused");
  }
} finally {
  await f.close();
  for (const fn of cleanup) await fn();
  await rm(f.root, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(results));
