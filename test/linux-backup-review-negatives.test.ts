import assert from "node:assert/strict";
import test from "node:test";
import { sameProcess, type ProcessIdentity } from "../deploy/linux/backend-state.ts";
import { containerProcessEvidence, requireLifetimeAbsent, requireObserverHostFrame, sameLifetime } from "../deploy/linux/writer-evidence.ts";

// Contract negatives, not Docker/host/durability acceptance.
const host: ProcessIdentity = { hostPid: 100, hostStartTicks: "200", hostGroup: 100, hostSession: 100,
  uid: 1000, pidNamespace: "pid:[1836]", networkNamespace: "net:[1833]" };

test("live same-lifetime writers with changed identity remain uncertainty", () => {
  for (const changed of [{ hostGroup: 101 }, { hostSession: 101 }, { uid: 1001 },
    { networkNamespace: "net:[9999]" }, { pidNamespace: "pid:[9998]" }]) {
    const observed = { ...host, ...changed };
    assert(sameLifetime(host, observed)); assert(!sameProcess(host, observed));
    assert.throws(() => requireLifetimeAbsent(host, observed), /identity_changed_uncertain/);
  }
  assert.throws(() => requireLifetimeAbsent(host, host), /lifetime_still_present/);
});
test("only observed absence or PID reuse proves the original lifetime gone", () => {
  assert.equal(requireLifetimeAbsent(host, null).disposition, "absent-at-observation");
  assert.equal(requireLifetimeAbsent(host, { ...host, hostStartTicks: "201" }).disposition, "original-lifetime-gone-pid-reused");
  assert.throws(() => requireLifetimeAbsent(host, { ...host, hostPid: 101 }), /wrong_pid_observation/);
  assert.throws(() => requireLifetimeAbsent(host, { ...host, hostStartTicks: "" }), /invalid_uncertain/);
});
test("host observer and normal private container namespace are validated separately", () => {
  assert.deepEqual(requireObserverHostFrame(host, host), host);
  assert.throws(() => requireObserverHostFrame(host, { ...host, pidNamespace: "pid:[9998]" }), /observer_host_frame_changed/);
  const container = { ...host, hostPid: 501, hostStartTicks: "700", hostGroup: 501, hostSession: 501,
    pidNamespace: "pid:[9001]", networkNamespace: "net:[9002]" };
  const evidence = containerProcessEvidence(host, "container-original", 501, container);
  assert.equal(evidence.observerHostFrame.pidNamespace, host.pidNamespace);
  assert.equal(evidence.containerProcess.pidNamespace, "pid:[9001]");
  assert.notEqual(evidence.containerProcess.pidNamespace, evidence.observerHostFrame.pidNamespace);
  assert.throws(() => containerProcessEvidence(host, "container-original", 502, container), /container_pid_unobservable/);
});
