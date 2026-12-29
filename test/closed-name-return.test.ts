// A checked leaf could be mistaken for placement, an old decision could open
// the new site, or strict admission could prevent even a closed recheck. Private Live
// could come back on the lost writer: with its owner, its rights or a direct token.
import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { issue } from "./fixtures/primary-service-key.ts";
import type { PlaceReturn } from "../deploy/linux/web2-host-return.ts";
import type { ReturnedSite } from "../deploy/linux/community-return-finish.ts";

// Install the disposable public registrar pin before linking the host modules.
const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { checkReturnedVerification, permitHostReturn, placeHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { runHostCompose } = await import("../deploy/linux/web2-host-compose-cli.ts");
const { hash } = await import("../deploy/linux/backend-state.ts");
const { composeHost, composeHostIngress, measuredHostFingerprint } = await import("../deploy/linux/web2-host-compose.ts");
const { primaryAdmission, acceptPrimaryApproval } = await import("../deploy/linux/primary-admission.ts");
const { assertStartAllowed, RETURN_GUARD } = await import("../deploy/linux/maintenance-guard.ts");
const { finishCommunityReturn } = await import("../deploy/linux/community-return-finish.ts");
const { verifyRecord } = await import("../deploy/linux/installed-records.ts");
const { assertClosedNameReturn } = await import("../deploy/linux/closed-name-return.ts");

test("a private Live copy comes back only with a new writer, and brings no right or token of the old one", async t => {
  const f = await closedCopy(t, true);
  const { request, policy, original, look, ids } = f, { opened, state, keys, serverIpv4 } = request;
  const { live } = policy;
  assert(live?.enabled && "privateWriter" in live && live.paidOwner && live.privateWriter);
  assert.equal(live.privateWriter.serviceHash, original.swarmTokenSha256);
  const writer = { serviceHash: "8".repeat(64), paidOwner: "0x" + "8".repeat(40) };
  const place = (change?: object, other: typeof request = request) =>
    placeHostReturn({ ...other, hostnameMode: "hns-primary", ...change } as PlaceReturn, look);
  const inventory = async () => (await readdir(dirname(state), { recursive: true })).sort();
  const before = await inventory();
  await new Promise<void>(resolve => f.prior.close(() => resolve()));

  await t.test("nothing is read from the chain or placed without one", async () => {
    await assert.rejects(place(), { message: "private_live_writer_required" });
    // A guide lets an operator keep the old writer's key, and an address can be written in capitals.
    for (const reused of [{ ...writer, paidOwner: live.paidOwner! }, { ...writer, paidOwner: "0x" + live.paidOwner!.slice(2).toUpperCase() },
      { ...writer, serviceHash: live.privateWriter!.serviceHash }, { ...writer, serviceHash: live.privateWriter!.playbackHash }])
      await assert.rejects(place({ writer: reused }), { message: "private_live_writer_reused" });
    for (const bad of [{ ...writer, serviceHash: "8" }, { ...writer, serviceHash: "0".repeat(64) }, { ...writer, paidOwner: "0x8" }, {}])
      await assert.rejects(place({ writer: bad }), { message: "private_live_writer_invalid" });
    // The provision file is not signed. The policy beside it is.
    const backend = join(opened, "state/service/service-secrets/backend.json"), signed = await readFile(backend, "utf8");
    const forged = JSON.parse(signed);
    forged.bindingPolicy.body.live.paidOwner = "0x" + "6".repeat(40);
    await f.put(backend, forged);
    await assert.rejects(place({ writer: { ...writer, paidOwner: live.paidOwner } }), /record_signature_invalid/);
    await f.put(backend, signed);
    assert.deepEqual([f.methods, f.reads], [[], []]);
    assert.deepEqual(await inventory(), before);
  });

  const placed = await place({ writer });
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns && placed.placed);
  const { tls } = placed.names.hns.primary;
  await t.test("the reserved right takes the place of a token, also after a lost reply", async () => {
    await place({ writer });
    await assert.rejects(readFile(join(state, "inputs/swarm-auth.txt")), { code: "ENOENT" });
    const { identities } = await f.moved(tls, writer.serviceHash);
    assert.deepEqual(identities, { ...original, swarmTokenSha256: writer.serviceHash });
    await assert.rejects(f.moved(tls), /host_setup_identities_changed/);
  });

  const { facts, identities, services, issuer } = await f.moved(tls, writer.serviceHash);
  const hostFingerprint = await measuredHostFingerprint(facts), placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint };
  await t.test("the closed return accepts Live as it was signed, and not a site without it", async () => {
    const check = (liveSelected: boolean) => assertClosedNameReturn({ state, keys, installationId: facts.installationId,
      trust: issuer.trust, identities, controller: services.controller as string, liveSelected, approval: "prior",
      ingress: { ...policy.ingress, configurationFile: join(state, "Caddyfile"), tls: { kind: "hns-primary", entrance: tls, placement } } });
    await (await check(true))();
    await assert.rejects(check(false), { message: "hns_primary_live_refused" });
  });

  await t.test("the permit is refused for a plan that names the old writer after all", async () => {
    const provision = join(request.setup, "provision.json"), plans = join(state, "plans");
    const permit = async (change: object) => {
      const next = { ...live, privateWriter: { ...live.privateWriter, serviceIP: serverIpv4, serviceHash: writer.serviceHash,
        playbackHash: "9".repeat(64) }, paidOwner: writer.paidOwner, ...change };
      await f.put(provision, { bindingPolicyBody: { ...policy, hostFingerprint, live: next } });
      return permitHostReturn({ state, plans, issuerDir: join(keys, "issuer"), provision });
    };
    await assert.rejects(permit({ paidOwner: live.paidOwner }), { message: "private_live_writer_reused" });
    await assert.rejects(permit({ privateWriter: live.privateWriter }), { message: "private_live_writer_reused" });
    assert.deepEqual(await readdir(plans), []);
    await permit({});
    assert.deepEqual(await readdir(plans), ["web2-return.json"]);
    assert.equal(ids.communityId, original.communityId);
  });
});

test("a copy without private Live takes no writer, and memberships keep the verification they were made with", async t => {
  const f = await closedCopy(t, false);
  const { request, look, policy } = f, { opened, state, keys } = request;
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  const place = (change?: object) => placeHostReturn({ ...request, hostnameMode: "hns-primary", ...change }, look);
  await assert.rejects(place({ writer: { serviceHash: "8".repeat(64), paidOwner: "0x" + "8".repeat(40) } }),
    { message: "private_live_return_refused" });
  const asking = (appId: string) => ({ ...policy, graph: { ...policy.graph, applicationBindings: [...policy.graph.applicationBindings,
    { name: "SONG_ENGAGEMENT_PROFILE_JSON", text: JSON.stringify({ requested: true, appId }) }] } });
  await f.put(join(opened, "state/service/service-secrets/backend.json"), { bindingPolicy: f.sign(asking("members")) });
  const placed = await place();
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns);
  const { facts, services, issuer, bootstrap } = await f.moved(placed.names.hns.primary.tls);
  const provision = join(request.setup, "provision.json"), plans = join(state, "plans");
  const setupFile = (name: string) => join(request.setup, name);
  const compose = async (songEngagement?: object) => {
    const text = JSON.stringify({ ...services, ...(songEngagement && { songEngagement }) });
    await f.put(setupFile("services.json"), text);
    await f.put(setupFile("bootstrap.json"), bootstrap);
    await f.put(setupFile("compose.json"), { facts, services: setupFile("services.json"), servicesSha256: hash(text), issuer,
      identities: setupFile("public/identities.json"), bootstrap: setupFile("bootstrap.json"), output: setupFile("public/host-1") });
    return await runHostCompose("compose", setupFile("compose.json")) as { review: { communityId: string } };
  };
  // The services file can be corrected until setup prepares what is signed. So it is refused before that.
  for (const wrong of [{ requested: true, veryAppId: "others" }, { enabled: false, veryAppId: "members" }, undefined]) {
    await assert.rejects(compose(wrong), { message: "community_return_other_verification" });
    assert.deepEqual((await readdir(setupFile("public"))).filter(name => name.startsWith("host-1")), []);
    assert.deepEqual(await readdir(plans), []);
  }
  const permit = async (body: object) => {
    await f.put(provision, { bindingPolicyBody: body });
    return permitHostReturn({ state, plans, issuerDir: join(keys, "issuer"), provision });
  };
  // Every copied membership names this app. With another one no member could write again.
  for (const wrong of [asking("others"), policy])
    await assert.rejects(permit(wrong), { message: "community_return_other_verification" });
  assert.deepEqual(await readdir(plans), []);
  await permit(asking("members"));
  assert.equal((await compose({ requested: true, veryAppId: "members" })).review.communityId, f.original.communityId);

  // A site that had no comments does not get them by the way either.
  await f.put(join(state, "returned/state/service/service-secrets/backend.json"), { bindingPolicy: f.sign(policy) });
  await assert.rejects(permit(asking("members")), { message: "community_return_other_verification" });
  await permit(policy);
});

// Providers rebuild a server under its old address, and its owner could never come back. Allowed
// too widely, the old machine or a snapshot of it opens on the decision that it already has.
test("a rebuilt server comes back under its old address, and stays closed until the new decision", async t => {
  const f = await closedCopy(t, false);
  const { request, look, leaf, approval, ids, original } = f, { state, oldServer: serverIpv4 } = request;
  const placed = await placeHostReturn({ ...request, serverIpv4, hostnameMode: "hns-primary" }, look);
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns);
  const { tls } = placed.names.hns.primary, rebuilt = await f.moved(tls);
  const moved = { ...rebuilt, facts: { ...rebuilt.facts, serverIpv4 } };
  const hostFingerprint = await measuredHostFingerprint(moved.facts), placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint };
  const { ingress } = (await composeHost(moved)).provision.bindingPolicyBody;
  assert.deepEqual(ingress.tls, { kind: "hns-primary", entrance: tls, placement });
  assert.equal(await primaryAdmission(ingress, ids, true), "hns_primary_approval_mismatch");
  await acceptPrimaryApproval(ingress, ids, issue({ ...approval, ...placement, sequence: 5 }));
  assert.equal(await primaryAdmission(ingress, ids, true), null);

  // The old server cannot be asked at an address that leads here. What it sends still gives it away.
  const file = join(request.setup, "provision.json"), plans = join(state, "plans");
  await f.put(file, (await composeHost(moved)).provision);
  await permitHostReturn({ state, plans, issuerDir: moved.facts.paths.issuer, provision: file });
  const { readAt } = JSON.parse(await readFile(join(state, "returned/site.json"), "utf8")) as ReturnedSite;
  await assert.rejects(finishCommunityReturn({ maintenance: join(state, "maintenance"), plans, hostFingerprint, now: () => readAt + 300_001,
    stores: { database: join(state, "data/db") }, plan: f.nativePlan(hostFingerprint), migrationPlan: async () => f.plan,
    sourceHead: request.sourceHead, look: { ...look, primaryPins: leaf.allowedSpkiSha256 },
    assertStopped: async () => {}, assertApproved: async () => assert.fail("unsettled transactions"),
    transactions: async address => address === original.addresses.operator ? 6 : 5 }), /community_return_keys_in_use/);
});

test("private Live comes back on a rebuilt server with the same address, and only with a new writer", async t => {
  const f = await closedCopy(t, true);
  const { request, policy, look, approval, ids } = f, { state, setup, oldServer: serverIpv4 } = request, { live } = policy;
  assert(live?.enabled && "privateWriter" in live && live.privateWriter);
  const writer = { serviceHash: "8".repeat(64), paidOwner: "0x" + "8".repeat(40) };
  const placed = await placeHostReturn({ ...request, serverIpv4, hostnameMode: "hns-primary", writer }, look);
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns);
  const { tls } = placed.names.hns.primary, { facts } = await f.moved(tls, writer.serviceHash);
  const hostFingerprint = await measuredHostFingerprint(facts), placement = { ipv4: serverIpv4, ipv6: null, hostFingerprint };
  const ingress = { ...policy.ingress, tls: { kind: "hns-primary" as const, entrance: tls, placement } };
  assert.equal(await primaryAdmission(ingress, ids, true), "hns_primary_approval_mismatch");
  await acceptPrimaryApproval(ingress, ids, issue({ ...approval, ...placement, sequence: 5 }));
  assert.equal(await primaryAdmission(ingress, ids, true), null);
  // The same address does not make the old writer the new one.
  const file = join(setup, "provision.json");
  const permit = async (privateWriter: object) => {
    await f.put(file, { bindingPolicyBody: { ...policy, hostFingerprint, live: { ...live, paidOwner: writer.paidOwner, privateWriter } } });
    return permitHostReturn({ state, plans: join(state, "plans"), issuerDir: facts.paths.issuer, provision: file });
  };
  await assert.rejects(permit(live.privateWriter), /private_live_writer_reused/);
  await permit({ ...live.privateWriter, serviceIP: serverIpv4, serviceHash: writer.serviceHash, playbackHash: "9".repeat(64) });
});

test("the old machine is refused with either address, before anything is placed and again when composing", async t => {
  const f = await closedCopy(t, false);
  const { request, look, leaf, policy, original } = f, { opened, state, oldServer, serverIpv4 } = request;
  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  const { ingress } = policy;
  assert(ingress.tls.kind === "hns-primary" && ingress.tls.placement);
  // The lost site ran here: its signed policy names this very machine.
  const hostFingerprint = await measuredHostFingerprint(f.replacement(leaf, original).facts);
  const here = { bindingPolicy: f.sign({ ...policy, hostFingerprint,
    ingress: { ...ingress, tls: { ...ingress.tls, placement: { ...ingress.tls.placement, hostFingerprint } } } }) };
  const backend = "state/service/service-secrets/backend.json", signed = await readFile(join(opened, backend), "utf8");
  const place = (address: string) => placeHostReturn({ ...request, serverIpv4: address, hostnameMode: "hns-primary" }, look);
  const inventory = async () => (await readdir(dirname(state), { recursive: true })).sort();
  const before = await inventory();
  await f.put(join(opened, backend), here);
  for (const address of [serverIpv4, oldServer]) {
    await assert.rejects(place(address), { message: "community_return_other_machine" });
    assert.deepEqual(await inventory(), before);
  }
  assert.deepEqual([f.methods, f.reads], [[], []]);

  await f.put(join(opened, backend), signed);
  const placed = await place(serverIpv4);
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns);
  const moved = await f.moved(placed.names.hns.primary.tls);
  await composeHost(moved);
  await f.put(join(state, "returned", backend), here);
  for (const address of [serverIpv4, oldServer])
    await assert.rejects(composeHost({ ...moved, facts: { ...moved.facts, serverIpv4: address } }), { message: "community_return_other_machine" });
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
    // Without what the lost site signed there is nothing to compare with, and that is no agreement.
    const lost = join(state, "returned/state/service/service-secrets/backend.json"), policyOfLost = await readFile(lost);
    await rm(lost);
    await assert.rejects(checkReturnedVerification(state, facts.paths.issuer, policy), { message: "community_return_copy_incomplete" });
    await assert.rejects(permit(), { message: "community_return_copy_incomplete" });
    assert.deepEqual(await readdir(plans), []);
    await f.put(lost, policyOfLost);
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
