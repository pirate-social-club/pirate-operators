import assert from "node:assert/strict";
import test from "node:test";
import { FINAL_GATEWAY_TIMEOUT_MS, PRIMARY_GATEWAY_TIMEOUT_MS } from "../packages/community/ipfs.ts";
import { web2RequestTimeoutMs } from "../packages/community-setup/web2-request-timeout.ts";

test("paired publishing and native planning have action-specific POST deadlines", () => {
  const expected = {
    "publishing-prepare": 180_000,
    "publishing-authorize": 180_000,
    "publishing-attach": 420_000,
    "publishing-reconcile": 420_000,
    "installation-prepare": 420_000,
    "installation-status": 180_000,
    "installation-observe": 180_000,
    "installation-reselect": 180_000,
    install: 360_000,
    "ens-check": 180_000,
    "ens-publish": 600_000,
    "storage-save": 180_000,
    "storage-reconcile": 180_000,
    "storage-check": 180_000,
    prepare: 60_000,
    "resume-prepare": 60_000,
    authorize: 60_000,
    redeem: 60_000,
    "registration-status": 60_000,
    reconcile: 60_000,
    topup: 60_000,
    "coin-confirm-launch": 45_000,
    "coin-prepare-launch": 45_000,
    "coin-refresh": 45_000,
    "coin-funds": 30_000,
    state: 30_000,
    "publishing-unknown": 30_000,
    "redeem?extra=1": 30_000,
    "installation-prepare?extra=1": 30_000,
  };
  for (const [action, timeout] of Object.entries(expected)) {
    const path = "/api/web2/" + action;
    assert.equal(web2RequestTimeoutMs("POST", path), timeout, action);
    assert.equal(web2RequestTimeoutMs("GET", path), 30_000, action);
  }
  // Storage actions must outlast two full public-gateway readback cycles.
  const longestTwoGatewayLooks = 2 * (2 * PRIMARY_GATEWAY_TIMEOUT_MS + FINAL_GATEWAY_TIMEOUT_MS);
  for (const action of ["storage-save", "storage-reconcile", "storage-check"]) {
    assert.ok(
      web2RequestTimeoutMs("POST", "/api/web2/" + action) > longestTwoGatewayLooks,
      `${action} timeout must exceed two gateway cycles (${longestTwoGatewayLooks} ms)`,
    );
  }
});
