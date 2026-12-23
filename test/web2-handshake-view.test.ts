import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { handshakeRecords } from "../apps/community-wizard/server/web2-handshake-records.ts";
import { createWeb2Setup, type Web2SetupInputs } from "../apps/community-wizard/server/web2-setup.ts";
import type { LinuxWeb2Installation } from "../packages/community-setup/linux-web2-profile.ts";
import { wizardInputs } from "./fixtures/web2-wizard-inputs.ts";

const name = handshakeRecords({ hnsHostname: "club.hns-test", allowedSpkiSha256: ["a".repeat(64), "b".repeat(64)] }, "203.0.113.10");

async function view(t: TestContext, extra: Partial<Web2SetupInputs>) {
  const directory = await mkdtemp(join(tmpdir(), "web2-handshake-view-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const setup = await createWeb2Setup(directory, { ...(await wizardInputs()), ...extra });
  return () => setup.snapshot().handshake;
}

test("the Wizard shows every signed Handshake record and follows the running redirect", async (t) => {
  let served: boolean | undefined;
  const refuse = async () => assert.fail("the Handshake view must only read the ingress state");
  const installation: LinuxWeb2Installation = {
    prepare: refuse, apply: refuse, status: refuse, close: async () => {}, handshakeRedirectServed: () => served,
  };
  const read = await view(t, { handshake: name, installation });
  assert.deepEqual(read(), name, "before the site runs there is no redirect state");
  assert.deepEqual(name.records.map((record) => record.value), ["203.0.113.10", "3 1 1 " + "a".repeat(64), "3 1 1 " + "b".repeat(64)]);
  served = true;
  assert.deepEqual(read(), { ...name, redirectRunning: true });
  // The site can fall back to Web2 alone at a restart.
  served = false;
  assert.deepEqual(read(), { ...name, redirectRunning: false });
});

test("a policy without a Handshake name differs from a host that does not report one", async (t) => {
  assert.equal((await view(t, { handshake: null }))(), null);
  assert.equal((await view(t, {}))(), undefined);
});
