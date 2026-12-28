// A placement mismatch alone proves neither the prior approval nor the return.
// Keep the original move witness independent of these damaged-copy cases.
import assert from "node:assert/strict";
import { readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { ReturnedSite } from "../deploy/linux/community-return-finish.ts";
import { issue } from "./fixtures/primary-service-key.ts";
import { hash } from "../deploy/linux/backend-state.ts";

const { closedCopy, freshPrimary } = await import("./fixtures/closed-name-return.ts");
const { placeHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { composeHost, composeHostIngress, measuredHostFingerprint } = await import("../deploy/linux/web2-host-compose.ts");
const { RETURN_GUARD } = await import("../deploy/linux/maintenance-guard.ts");
const { primaryAdmission, acceptPrimaryApproval } = await import("../deploy/linux/primary-admission.ts");

test("fresh private Live refuses the legacy direct token", async t => {
  const { fresh } = await freshPrimary(t, "legacy");
  assert(fresh.facts.playback && !Object.hasOwn(fresh.facts, "returning"));
  assert.equal(hash(await readFile(join(fresh.facts.paths.state, "inputs/swarm-auth.txt"))), fresh.identities.swarmTokenSha256);
  await assert.rejects(composeHost(fresh), { message: "private_live_direct_token" });
});

test("strict ingress checks the writer of a site with private Live", async t => {
  const { fresh } = await closedCopy(t, true);
  const { facts, identities } = fresh;
  const verified = { identities, hostFingerprint: await measuredHostFingerprint(facts) };
  const playback = facts.playback!;
  const wrong = { ...playback, privateWriter: { ...playback.privateWriter, serviceHash: "7".repeat(64) } };
  assert.notEqual(wrong.privateWriter.serviceHash, identities.swarmTokenSha256);
  await composeHostIngress(facts, identities, verified);
  await assert.rejects(composeHostIngress({ ...facts, playback: wrong }, identities, verified),
    { message: "hns_primary_live_refused" });
});

// Setup could refuse what placement accepted, name the lost writer, start a site that asks
// for comments without a way to its verifier, or stop checking the hold once the owner approves.
test("a return with private Live is composed with its new writer and asks for its comments again", async t => {
  const f = await closedCopy(t, true);
  const { state, serverIpv4 } = f.request;
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  const writer = { serviceHash: "8".repeat(64), paidOwner: "0x" + "8".repeat(40) };
  const placed = await placeHostReturn({ ...f.request, hostnameMode: "hns-primary", writer }, f.look);
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns);
  const moved = await f.moved(placed.names.hns.primary.tls, writer.serviceHash), old = moved.facts.playback!;
  const playback = { ...old, paidOwner: writer.paidOwner, privateWriter: { ...old.privateWriter, playbackHash: "9".repeat(64) } };
  const site = { ...moved, firstSetup: false, facts: { ...moved.facts, playback },
    services: { ...moved.services, songEngagement: { requested: true, veryAppId: "members" } } };
  const { live, graph, ingress } = (await composeHost(site)).provision.bindingPolicyBody;
  assert(live?.enabled && "privateWriter" in live);
  assert.deepEqual([live.paidOwner, live.privateWriter], [writer.paidOwner, playback.privateWriter]);
  assert.equal(live.privateWriter!.serviceIP, serverIpv4);
  for (const origin of ["https://bridge.very.org", "https://verify.very.org"]) assert(graph.allowedOrigins.includes(origin), origin);
  assert.equal(await primaryAdmission(ingress, f.ids, true), "hns_primary_approval_mismatch");

  const placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint: await measuredHostFingerprint(moved.facts) };
  await acceptPrimaryApproval(ingress, f.ids, issue({ ...f.approval, ...placement, sequence: 5 }));
  await composeHost(site);
  await f.put(join(state, "maintenance/maintenance-guard.json"), { schema: RETURN_GUARD, copySha256: "0".repeat(64) });
  await assert.rejects(composeHost(site), { message: "community_return_guard_changed" });
});

// Isolate the guard with a simulated receipt, without a placement.
test("a signed private policy cannot become ordinary before or after new approval", async t => {
  const f = await closedCopy(t, true);
  const { opened, keys, state, copySha256, serverIpv4 } = f.request;
  const backend = "state/service/service-secrets/backend.json";
  const identities = { ...f.original, swarmTokenSha256: "8".repeat(64) };
  const tls = { ...f.leaf, tlsKeyFile: join(keys, "redirect/leaf.key"), tlsCertFile: join(keys, "redirect/leaf.pem") };
  await f.put(tls.tlsKeyFile, await readFile(f.leaf.tlsKeyFile));
  await f.put(tls.tlsCertFile, await readFile(f.leaf.tlsCertFile));
  for (const file of await readdir(join(opened, "state/wizard")))
    await f.put(join(state, "wizard", file), await readFile(join(opened, "state/wizard", file)));
  await f.put(join(state, "returned", backend), await readFile(join(opened, backend)));
  await f.put(join(state, "returned/placed.json"), { copySha256, placed: 1, kept: [backend],
    identitiesSha256: hash(JSON.stringify(identities) + "\n") });
  const guard = join(state, "maintenance/maintenance-guard.json");
  await f.put(guard, { schema: RETURN_GUARD, copySha256 });
  const moved = f.replacement(tls, identities);
  const { live, ...services } = moved.services;
  const { playback, ...ordinary } = moved.facts;
  assert(live && playback && f.policy.live?.enabled);
  await assert.rejects(composeHost({ ...moved, facts: { ...moved.facts, returning: undefined } }),
    { message: "hns_primary_approval_mismatch" });
  const refuseDowngrade = async () => {
    await assert.rejects(composeHost({ ...moved, services, facts: { ...ordinary, features: [] } }),
      { message: "hns_primary_live_refused" });
    assert.deepEqual(JSON.parse(await readFile(guard, "utf8")), { schema: RETURN_GUARD, copySha256 });
    assert.deepEqual(await readdir(join(state, "plans")), []);
  };
  const placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint: await measuredHostFingerprint(moved.facts) };
  const ingress = { ...f.policy.ingress, configurationFile: join(state, "Caddyfile"),
    tls: { kind: "hns-primary" as const, entrance: tls, placement } };
  assert.equal(await primaryAdmission(ingress, f.ids, true), "hns_primary_approval_mismatch");
  await refuseDowngrade();
  await acceptPrimaryApproval(ingress, f.ids, issue({ ...f.approval, ...placement, sequence: 5 }));
  assert.equal(await primaryAdmission(ingress, f.ids, true), null);
  await refuseDowngrade();
});

test("only an intact guarded move without Live can prepare unsigned inputs with the prior decision", async t => {
  const f = await closedCopy(t, false);
  const { state, oldServer, serverIpv4 } = f.request;
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  const placed = await placeHostReturn({ ...f.request, hostnameMode: "hns-primary" }, f.look);
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns);
  const { tls } = placed.names.hns.primary;
  const moved = await f.moved(tls), { facts, identities } = moved;
  const prepare = () => composeHost(moved);
  const at = (file: string) => join(state, file);
  const guard = at("maintenance/maintenance-guard.json");
  const guarded = await readFile(guard);
  const history = async () => Promise.all((await readdir(at("wizard"))).sort()
    .filter(name => name.startsWith("primary-")).map(async name => [name, await readFile(at("wizard/" + name))]));
  const before = await history();
  const checkClosed = async () => {
    const { provision } = await prepare();
    const ingress = provision.bindingPolicyBody.ingress;
    assert.equal(await primaryAdmission(ingress, f.ids, true), "hns_primary_approval_mismatch");
    const verified = { identities, hostFingerprint: await measuredHostFingerprint(facts) };
    await assert.rejects(composeHostIngress(facts, identities, verified), /hns_primary_approval_mismatch/);
    assert.deepEqual(await readFile(guard), guarded);
    assert.deepEqual(await history(), before);
    assert.deepEqual(await readdir(at("plans")), []);
  };
  await checkClosed();

  await t.test("a different services controller cannot prepare a return or change the guard or history", async () => {
    const services = { ...moved.services, controller: "0x" + "4".repeat(40) };
    await assert.rejects(composeHost({ ...moved, services }), /community_return_other_community/);
    assert.deepEqual(await readFile(guard), guarded);
    assert.deepEqual(await history(), before);
    assert.deepEqual(await readdir(at("plans")), []);
  });

  await t.test("an unverified return, a different installation or extra leaf pin cannot use the exception", async () => {
    const change = (patch: Partial<typeof facts>) => composeHost({ ...moved, facts: { ...facts, ...patch } });
    await assert.rejects(change({ installationId: "other-host" }), /community_return_other_community/);
    await assert.rejects(composeHostIngress(facts, identities), /hns_primary_placement_invalid/);
    await assert.rejects(change({ primary: { ...tls, allowedSpkiSha256: [...tls.allowedSpkiSha256, "8".repeat(64)] } }),
      /community_return_primary_changed/);
  });

  await t.test("a missing guard or incomplete approval cannot be repaired during preparation", async () => {
    for (const file of [guard, at("wizard/primary-approval-4.done"), at("wizard/primary-approval.json")]) {
      await rename(file, file + ".saved");
      try {
        await assert.rejects(prepare(), /ENOENT|hns_primary_approval_(missing|damaged)/);
        await assert.rejects(readFile(file), { code: "ENOENT" });
      } finally { await rename(file + ".saved", file); }
    }
  });

  // Change one saved input at a time. Even a refusal must leave those bytes alone.
  const refuse = async <T = Record<string, unknown>>(path: string, change: (value: T) => unknown, reason: RegExp) => {
    const file = at(path), saved = await readFile(file);
    const altered = JSON.stringify(change(JSON.parse(saved.toString())));
    await f.put(file, altered);
    try {
      await assert.rejects(prepare(), reason);
      assert.equal(await readFile(file, "utf8"), altered);
    } finally { await f.put(file, saved); }
  };
  await t.test("the copy, measured identities, both addresses and first accounts must agree", async () => {
    await refuse("maintenance/maintenance-guard.json", row => ({ ...row, copySha256: "0".repeat(64) }),
      /community_return_guard_changed/);
    await refuse("returned/placed.json", row => ({ ...row, identitiesSha256: "0".repeat(64) }),
      /community_return_not_placed/);
    const site = "returned/site.json", reason = /community_return_site_invalid/;
    await refuse(site, row => ({ ...row, own: [oldServer] }), reason);
    await refuse(site, row => ({ ...row, old: [serverIpv4] }), reason);
    await refuse(site, row => ({ ...row, own: [serverIpv4, oldServer] }), reason);
    await refuse<ReturnedSite>(site, row => ({ ...row, accounts: { ...row.accounts, operator: row.accounts.publisher } }), reason);
    await refuse<ReturnedSite>(site, row => ({ ...row, accounts: { ...row.accounts, "live-feed": row.accounts.publisher } }), reason);
  });
  await t.test("a changed policy, enrollment or committed digest cannot explain a placement mismatch", async () => {
    const backend = "returned/state/service/service-secrets/backend.json";
    await refuse<{ bindingPolicy: { body: typeof f.policy } }>(backend, row => {
      row.bindingPolicy.body.hostFingerprint = "9".repeat(64);
      return row;
    }, /record_signature_invalid/);
    await refuse<{ enrollment: typeof f.ids }>("wizard/web2-wizard-original.json", row => {
      row.enrollment.enrollmentId = f.ids.communityId;
      return row;
    }, /community_return_other_community/);
    await refuse<{ enrollment: { operations: { transactionHash: string }[] } }>("wizard/web2-wizard-original.json", row => {
      row.enrollment.operations[0]!.transactionHash = f.ids.communityId;
      return row;
    }, /community_return_other_community/);
    const file = at("wizard/primary-approval-4.done"), saved = await readFile(file);
    await f.put(file, "0".repeat(64));
    try {
      await assert.rejects(prepare(), /hns_primary_approval_damaged/);
      assert.equal(await readFile(file, "utf8"), "0".repeat(64));
    } finally { await f.put(file, saved); }
  });
  await checkClosed();
});
