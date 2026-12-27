import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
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
const { startPublicIngress, publicIngressFrom, inspectCommunityIngress } = await import("../../deploy/linux/public-ingress.ts");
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
  const inputs = { hostedOrigin: undefined, primaryChoice, primaryIngress: p };
  const page = await setup.open(inputs);
  const saved = await page.send("identity-save", { revision: page.snapshot().revision, name: "Studio" });
  await page.send("prepare", { revision: saved.revision, ...roles, ...primaryChoice });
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
} finally {
  await f.close();
  for (const fn of cleanup) await fn();
  await rm(f.root, { recursive: true, force: true });
}
process.stdout.write(JSON.stringify(results));
