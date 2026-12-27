// A placement mismatch alone proves neither the prior approval nor the return.
// Keep the original move witness independent of these damaged-copy cases.
import assert from "node:assert/strict";
import { readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { ReturnedSite } from "../deploy/linux/community-return-finish.ts";
import "./fixtures/primary-service-key.ts";

const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { placeHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { composeHost, composeHostIngress, measuredHostFingerprint } = await import("../deploy/linux/web2-host-compose.ts");
const { primaryAdmission } = await import("../deploy/linux/primary-admission.ts");

test("only an intact guarded move can prepare unsigned inputs with the prior decision", async t => {
  const f = await closedCopy(t);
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

  await t.test("first setup, a different installation, writer or extra leaf pin cannot use the exception", async () => {
    const change = (patch: Partial<typeof facts>) => composeHost({ ...moved, facts: { ...facts, ...patch } });
    await assert.rejects(change({ returning: undefined }), /hns_primary_approval_mismatch/);
    await assert.rejects(change({ installationId: "other-host" }), /community_return_other_community/);
    const playback = facts.playback!;
    await assert.rejects(change({ playback: { ...playback, privateWriter: {
      ...playback.privateWriter, serviceHash: "7".repeat(64) } } }), /hns_primary_live_refused/);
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
