import assert from "node:assert/strict";
import test from "node:test";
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
    prepare: 60_000,
    redeem: 60_000,
    reconcile: 60_000,
    "publishing-unknown": 60_000,
  };
  for (const [action, timeout] of Object.entries(expected)) {
    const path = "/api/web2/" + action;
    assert.equal(web2RequestTimeoutMs("POST", path), timeout, action);
    assert.equal(web2RequestTimeoutMs("GET", path), 30_000, action);
  }
});
