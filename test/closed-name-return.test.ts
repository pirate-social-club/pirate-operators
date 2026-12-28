// A checked leaf could be mistaken for placement, an old decision could open
// the new site, or strict admission could prevent even a closed recheck.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { issue } from "./fixtures/primary-service-key.ts";
import type { PlaceReturn } from "../deploy/linux/web2-host-return.ts";
import type { ReturnedSite } from "../deploy/linux/community-return-finish.ts";

// Install the disposable public registrar pin before linking the host modules.
const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { permitHostReturn, placeHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { composeHost, composeHostIngress, measuredHostFingerprint } = await import("../deploy/linux/web2-host-compose.ts");
const { primaryAdmission, acceptPrimaryApproval } = await import("../deploy/linux/primary-admission.ts");
const { assertStartAllowed, RETURN_GUARD } = await import("../deploy/linux/maintenance-guard.ts");
const { finishCommunityReturn } = await import("../deploy/linux/community-return-finish.ts");
const { verifyRecord, canonicalDigest } = await import("../deploy/linux/installed-records.ts");
const { checkPrivateLiveDisposition } = await import("../deploy/linux/private-live-return.ts");

test("a tokenless private Live copy is refused before chain reads or placement", async t => {
  const f = await closedCopy(t, true);
  const { request, policy, original } = f;
  const { opened, state } = request;
  const { live } = policy;
  assert(live?.enabled && "privateWriter" in live && live.paidOwner && live.privateWriter);
  assert.equal(live.privateWriter.serviceHash, original.swarmTokenSha256);
  assert.equal(live.privateWriter.feedOwner, original.addresses["live-feed"]);
  assert.equal(Object.hasOwn(live, "nodeAuthTokenFile"), false);
  await assert.rejects(readFile(join(opened, "state/inputs/swarm-auth.txt")), { code: "ENOENT" });
  const saved = await readFile(f.savedProvision, "utf8");
  const backend = JSON.parse(await readFile(join(opened, "state/service/service-secrets/backend.json"), "utf8"));
  const signed = verifyRecord(backend.bindingPolicy, f.fresh.issuer.trust);
  assert.deepEqual(signed, policy);
  assert.deepEqual(JSON.parse(saved).bindingPolicyBody, signed);
  const inventory = async () => (await readdir(dirname(state), { recursive: true })).sort();
  const before = await inventory();
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  await assert.rejects(placeHostReturn({ ...request, hostnameMode: "hns-primary" }, f.look),
    { message: "private_live_return_refused" });
  assert.deepEqual(f.methods, []);
  assert.deepEqual(f.reads, []);
  for (const file of ["returned/site.json", "returned/placed.json", "maintenance/maintenance-guard.json"])
    await assert.rejects(readFile(join(state, file)), { code: "ENOENT" });
  assert.deepEqual(await inventory(), before);
  assert.equal(await readFile(f.savedProvision, "utf8"), saved);
});

test("private Live evidence covers one move and the writer through loss, without granting placement", async t => {
  const f = await closedCopy(t, true);
  const { request, policy, original: identities, originalDigest, plan } = f;
  const { live } = policy;
  assert(live?.enabled && "privateWriter" in live && live.privateWriter);
  const previous = live.privateWriter;
  const input = { ...request, hostnameMode: "hns-primary" as const };
  const { copySha256, sourceHead, oldServer, serverIpv4 } = input;
  const release = { ok: true, copyRelease: sourceHead, thisRelease: sourceHead };
  const candidate = { input, policy, release, releaseSha256: plan.releaseSha256, savedIpv4: oldServer };
  const destination = { ipv4: serverIpv4, ipv6: null,
    hostFingerprint: await measuredHostFingerprint(f.replacement(f.leaf, identities).facts) };
  const writer = { ...previous, serviceIP: serverIpv4 };
  const checkpoint = { writerSha256: "1".repeat(64), batchesSha256: "2".repeat(64),
    accountingSha256: "3".repeat(64), usageSha256: "4".repeat(64) };
  const history = { kind: "reconciled" as const, throughLossSha256: "5".repeat(64),
    obligationsSha256: "6".repeat(64), orders: 2, closed: 2, unresolved: 0, reservations: 1, consumed: 1 };
  const policySha256 = canonicalDigest(policy);
  // Fixture values only. A retry keeps the hold. A second return of the same copy has a new ID.
  const current = { attemptSha256: "7".repeat(64), destination: { ...destination },
    hold: { schema: "pirate.community-return-hold/1" as const, copySha256, returnId: "a".repeat(64) } };
  const attemptSha256 = "7".repeat(64), returnId = "a".repeat(64);
  const observed = { identities, originalDigest, policySha256, destination, writer, attemptSha256, returnId,
    atLoss: checkpoint, surviving: { ...checkpoint }, history };
  const decision = { copySha256, sourceHead, releaseSha256: plan.releaseSha256, originalDigest, policySha256,
    identitiesSha256: canonicalDigest(identities), destination, writer, attemptSha256, returnId, checkpoint, history };
  const denied = /private_live_return_refused/;
  const check = (change: Partial<typeof candidate> = {}) =>
    checkPrivateLiveDisposition({ ...candidate, ...change }, observed, decision, current);
  assert.equal(check(), "reconciled");
  assert.equal(checkPrivateLiveDisposition(candidate, observed, decision, structuredClone(current)), "reconciled");
  assert.throws(() => checkPrivateLiveDisposition(candidate, observed, decision), denied);

  // Replay both proofs intact, even with the old request. Change only host-held facts.
  const next = { ...current, attemptSha256: "b".repeat(64),
    hold: { ...current.hold, returnId: "c".repeat(64) } };
  for (const host of [{ ...current, attemptSha256: next.attemptSha256 }, { ...current, hold: next.hold }, next,
    { ...current, hold: { ...current.hold, copySha256: "d".repeat(64) } },
    { ...current, destination: { ...current.destination, ipv4: "192.0.2.12" } },
    { ...current, destination: { ...current.destination, hostFingerprint: "d".repeat(64) } }])
    assert.throws(() => checkPrivateLiveDisposition(candidate, observed, decision, host), denied);
  for (const stale of [{ attemptSha256: next.attemptSha256 }, { returnId: next.hold.returnId }])
    assert.throws(() => checkPrivateLiveDisposition(candidate, { ...observed, ...stale }, decision, current), denied);
  const fresh = { attemptSha256: next.attemptSha256, returnId: next.hold.returnId };
  assert.equal(checkPrivateLiveDisposition(candidate, { ...observed, ...fresh },
    { ...decision, ...fresh }, next), "reconciled");

  const unused = { ...history, kind: "unused" as const, orders: 0, closed: 0, reservations: 0, consumed: 0,
    throughLossSha256: "8".repeat(64), obligationsSha256: "9".repeat(64) };
  assert.equal(checkPrivateLiveDisposition(candidate, { ...observed, history: unused },
    { ...decision, history: unused }, current), "unused");
  assert.throws(() => checkPrivateLiveDisposition(candidate, undefined, decision, current), denied);
  for (const evidence of [undefined, {}, { unused: true }, { ownerReleased: true }, { orders: [] },
    { ...decision, history: unused }, { ...decision, ownerReleased: true }])
    assert.throws(() => checkPrivateLiveDisposition(candidate, observed, evidence, current), denied);

  const other = "e".repeat(64);
  for (const field of ["copySha256", "sourceHead", "releaseSha256", "originalDigest",
    "policySha256", "identitiesSha256", "attemptSha256", "returnId"])
    assert.throws(() => checkPrivateLiveDisposition(candidate, observed, { ...decision, [field]: other }, current), denied);
  for (const change of [{ destination: { ...destination, hostFingerprint: other } },
    { destination: { ...destination, ipv4: oldServer } }, { writer: { ...writer, serviceHash: other } },
    { writer: { ...writer, playbackHash: other } }, { writer: { ...writer, feedOwner: live.hostWallet } }])
    assert.throws(() => checkPrivateLiveDisposition(candidate, observed, { ...decision, ...change }, current), denied);
  for (const field of Object.keys(checkpoint))
    assert.throws(() => checkPrivateLiveDisposition(candidate,
      { ...observed, surviving: { ...checkpoint, [field]: other } }, decision, current), denied);
  for (const bad of [{ ...unused, reservations: 1 }, { ...unused, consumed: 1 },
    { ...unused, orders: 1, closed: 1 }, { ...history, closed: 1 }, { ...history, unresolved: 1 },
    { ...history, orders: 0, closed: 0 }, { ...history, throughLossSha256: "" }, { ...history, obligationsSha256: "" }])
    assert.throws(() => checkPrivateLiveDisposition(candidate, { ...observed, history: bad },
      { ...decision, history: bad }, current), denied);
  assert.throws(() => check({ release: { ...release, copyRelease: "" } }), denied);
  assert.throws(() => check({ release: { ...release, thisRelease: "b".repeat(40) } }), denied);
  assert.throws(() => check({ savedIpv4: serverIpv4 }), denied);
  assert.throws(() => check({ policy: { ...policy, hostFingerprint: other } }), denied);
  const changed = { ...identities, swarmTokenSha256: other };
  assert.throws(() => checkPrivateLiveDisposition(candidate, { ...observed, identities: changed },
    { ...decision, identitiesSha256: canonicalDigest(changed) }, current), denied);
  const same = { ...destination, hostFingerprint: policy.hostFingerprint };
  assert.throws(() => checkPrivateLiveDisposition(candidate, { ...observed, destination: same },
    { ...decision, destination: same }, { ...current, destination: same }), denied);
  const prior = { ...destination, ipv4: oldServer };
  assert.throws(() => checkPrivateLiveDisposition({ ...candidate, input: { ...input, serverIpv4: oldServer } },
    { ...observed, destination: prior, writer: previous },
    { ...decision, destination: prior, writer: previous }, { ...current, destination: prior }), denied);

  // Request fields cannot supply independent observations.
  const forged = { ...input, observed, decision, current };
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  await assert.rejects(placeHostReturn(forged, f.look), { message: "private_live_return_refused" });
  assert.deepEqual(f.methods, []);
  await assert.rejects(readFile(join(input.state, "returned/placed.json")), { code: "ENOENT" });
});

test("move an approved primary without Live to a closed replacement", async t => {
  const f = await closedCopy(t, false);
  assert.equal(Object.hasOwn(f.policy, "live"), false);
  const { request, look, leaf, approval, ids, original } = f;
  const { state, keys, hostname, serverIpv4, copySha256 } = request;
  const maintenance = join(state, "maintenance"), plans = join(state, "plans");
  const read = (path: string) => readFile(join(state, path), "utf8");
  const site = async (): Promise<ReturnedSite> => JSON.parse(await read("returned/site.json"));
  const place = (change: Partial<PlaceReturn> = {}) =>
    placeHostReturn({ ...request, hostnameMode: "hns-primary", ...change }, look);
  const { allowedSpkiSha256, tlsCertSha256 } = leaf;
  const records = [hostname + ". A " + serverIpv4, "_443._tcp." + hostname + ". TLSA 3 1 1 " + allowedSpkiSha256[0]];
  await t.test("inspection gives identity only and pinned placement excludes the answering old site", async () => {
    assert.deepEqual(await placeHostReturn(request, look), { primary: { name: hostname, tlsCertSha256, allowedSpkiSha256, records } });
    await assert.rejects(place({ hostname: "other.example" }), /community_return_other_hostname/);
    await assert.rejects(place({ hnsHostname: hostname }), /hns_primary_not_redirect/);
    await assert.rejects(place({ oldServer: serverIpv4 }), /community_return_old_server_not_confirmed/);
    await assert.rejects(place({ copySha256: "b".repeat(64) }), /community_return_other_copy/);
    await assert.rejects(place(), /community_return_old_site_answers/);
    assert.deepEqual(f.reads, []);
    for (const path of [maintenance, keys, join(request.setup, "public"), join(state, "wizard")])
      assert.deepEqual(await readdir(path), []);
    await assert.rejects(read("returned/placed.json"), { code: "ENOENT" });
  });
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  await place(); // Lost reply. Only the receiver's files survive.
  const first = await site(), receipt = await read("returned/placed.json");
  const placed = await place();
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns && placed.placed);
  const { tls } = placed.names.hns.primary;
  const moved = await f.moved(tls), { facts, identities } = moved;
  const hostFingerprint = await measuredHostFingerprint(facts);
  const placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint };
  const current = "wizard/primary-approval.json", archive = "wizard/primary-approval-4.json";
  const oldBytes = await readFile(join(request.opened, "state", current), "utf8");
  const closed = async () => {
    assert.deepEqual(JSON.parse(await read("maintenance/maintenance-guard.json")), { schema: RETURN_GUARD, copySha256 });
    await assert.rejects(assertStartAllowed(maintenance), /deployment_in_maintenance_reconcile_original_operation/);
    await assertStartAllowed(maintenance, { returning: true });
  };
  await t.test("retry retains the copy, original name, community, approval and first counts under maintenance", async () => {
    assert.equal(JSON.parse(receipt).copySha256, copySha256);
    assert.equal(await read("returned/placed.json"), receipt);
    assert.deepEqual(await site(), first);
    assert.equal(first.hostname, hostname);
    assert.deepEqual(first.old, [request.oldServer]);
    assert(first.own.includes(serverIpv4));
    assert.deepEqual(f.reads.map(value => value.toLowerCase()).sort(), Object.values(original.addresses).sort());
    assert.deepEqual(first.accounts, Object.fromEntries(Object.entries(original.addresses)
      .map(([role, address]) => [role, { address, transactions: 5 }])));
    assert.deepEqual(placed.names?.hns, { name: hostname, newKey: false, primary: { tls: { hnsHostname: hostname,
      tlsKeyFile: join(keys, "redirect/leaf.key"), tlsCertFile: join(keys, "redirect/leaf.pem"), tlsCertSha256, allowedSpkiSha256 }, records } });
    assert.notEqual(identities.swarmTokenSha256, original.swarmTokenSha256);
    assert.deepEqual(identities, { ...original, swarmTokenSha256: identities.swarmTokenSha256 });
    assert.notEqual(hostFingerprint, approval.hostFingerprint);
    assert.equal(await read(current), oldBytes);
    assert.equal(await read(archive), oldBytes);
    await closed();
  });

  const strict = () => composeHostIngress(facts, identities, { identities, hostFingerprint });
  await t.test("the copied decision cannot admit the ordinary primary at the new address", async () => {
    await assert.rejects(strict(), /hns_primary_approval_mismatch/);
    await closed();
  });
  await t.test("setup can prepare a closed return to request fresh approval before serving", async () => {
    const { provision } = await composeHost(moved);
    assert.equal(Object.hasOwn(provision.bindingPolicyBody, "live"), false);
    const ingress = provision.bindingPolicyBody.ingress;
    assert.equal(ingress.origin, approval.origin);
    assert.deepEqual(ingress.tls, { kind: "hns-primary", entrance: tls, placement });
    assert.equal(await primaryAdmission(ingress, ids, true), "hns_primary_approval_mismatch");
    await closed();
  });

  // Independent control. Deliver the registrar's answer directly even when
  // setup cannot yet prepare the closed request. Never launch a listener here.
  await t.test("only a newer matching decision allows composition and survives a lost reply and another return", async () => {
    const ingress = { ...f.policy.ingress, configurationFile: join(state, "Caddyfile"),
      tls: { kind: "hns-primary" as const, entrance: tls, placement } };
    assert.equal(await read(current), oldBytes);
    const next = { ...approval, ...placement, sequence: 5 };
    const deliver = (body: object) => acceptPrimaryApproval(ingress, ids, issue(body));
    for (const body of [approval, { ...next, communityId: "0x" + "7".repeat(64) },
      { ...next, hostFingerprint: approval.hostFingerprint }, { ...next, ipv4: request.oldServer }])
      await assert.rejects(deliver(body), /hns_primary_approval_mismatch/);
    await assert.rejects(deliver({ ...next, sequence: 4 }), /hns_primary_approval_older/);
    await assert.rejects(strict(), /hns_primary_approval_mismatch/);
    await deliver(next);
    const approved = await read(current);
    await deliver(next);
    await place();
    assert.equal(await read(current), approved);
    assert.equal(await read(archive), oldBytes);
    assert.deepEqual(await site(), first);
    assert.equal(await primaryAdmission(await strict(), ids, true), null);
    await closed();
  });

  await t.test("permission binds the exact move and later transactions still prevent startup", async () => {
    const { provision } = await composeHost(moved);
    const policy = provision.bindingPolicyBody;
    assert.deepEqual(policy.ingress.tls, { kind: "hns-primary", entrance: tls, placement });
    assert.equal(await primaryAdmission(policy.ingress, ids, true), null);
    const file = join(request.setup, "provision.json");
    await f.put(file, provision);
    const permit = () => permitHostReturn({ state, plans, issuerDir: facts.paths.issuer, provision: file });
    await permit();
    const signed = await read("plans/web2-return.json");
    assert.deepEqual(verifyRecord(JSON.parse(signed), moved.issuer.trust), { schema: "pirate.web2-community-return/1",
      installationId: facts.installationId, durableScope: original.durableScope, communityId: ids.communityId,
      copySha256, originalDigest: f.originalDigest, hostFingerprint });
    await permit();
    assert.equal(await read("plans/web2-return.json"), signed);
    const finish = (now: number) => finishCommunityReturn({ maintenance, plans, hostFingerprint, now: () => now,
      stores: { database: join(state, "data/db") }, plan: f.nativePlan(hostFingerprint),
      migrationPlan: async () => f.plan, sourceHead: request.sourceHead, look: { ...look, primaryPins: allowedSpkiSha256 },
      assertStopped: closed, assertApproved: async () => assert.fail("unsettled transactions"),
      transactions: async address => address === original.addresses.operator ? 6 : 5 });
    await assert.rejects(finish(first.readAt), /community_return_too_early/);
    const later = first.readAt + 300_001;
    await assert.rejects(finish(later), /community_return_keys_in_use/);
    assert.equal((await site()).accounts.operator.transactions, 6);
    await place();
    await assert.rejects(finish(later + 1), /community_return_too_early/);
    await closed();
  });
});
