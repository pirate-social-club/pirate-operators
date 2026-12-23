import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { infisicalRoleStore, type RoleSdk } from "../harness/create-install-roles.ts";
import { withBreakJournal } from "../harness/launch-break-journal.ts";
import { ensureApprovals, recognizeDenial, checkWindow, machinePolicy, validateLook, freshLook } from "../harness/launch-break-approvals.ts";

for (const scenario of ["allowed", "unproven", "denied", "partial", "wrong-field", "extra", "existing",
  "lost", "held", "version", "folder", "changed-scope", "expired"]) {
  test("machine approvals / " + scenario, async t => {
    const dir = await mkdtemp(join(tmpdir(), "break-access-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const prefix = "pirate-test", projectId = "automation", cloudTokenId = "b".repeat(32);
    const target = { accountId: "a".repeat(32), prefix, profileHash: "fixture", packageDir: dir, bindingDigest: "binding" };
    const policy = machinePolicy(prefix, projectId, cloudTokenId);
    const access = { lookedAtMs: Date.now(), machineReadOnly: true,
      operatorProfile: "operator", separate: true, projectId, canCreate: scenario !== "unproven" };
    if (scenario === "changed-scope") policy.secretPath += "/elsewhere";
    const saved = new Map<string, string>();
    if (scenario === "existing") saved.set(policy.names[1]!, "exists");
    let writes = 0, pastes = 0;
    const sdk: RoleSdk = {
      auth: () => ({ getAccessToken: () => "synthetic" }),
      secrets: () => ({
        listSecrets: async () => ({ secrets: Array.from(saved.keys(), secretKey => ({ secretKey })) }),
        getSecret: async ({ environment, secretName, secretPath }) => ({
          environment, secretKey: secretName, secretPath: scenario === "folder" ? "/" : secretPath,
          type: "shared", workspaceId: projectId, secretValue: saved.get(secretName), version: scenario === "version" ? 2 : 1,
        }),
      }),
    };
    const store = infisicalRoleStore(sdk, projectId, recognizeDenial(async (url, _, body) => {
      const key = url.split("/").at(-1)!;
      writes++;
      if (scenario === "partial" && writes === 2 || ["denied","wrong-field","extra"].includes(scenario)) return { status: 403, body: "" };
      if (scenario === "held") return { status: 200, body: '{"approval":{}}' };
      assert(!saved.has(key));
      saved.set(key, JSON.parse(body).secretValue);
      if (scenario === "lost" && writes === 1) throw Error("lost");
      return { status: 200, body: JSON.stringify({ secret: { secretKey: key, version: 1 } }) };
    }));
    const stamp = Date.now();
    const run = () => withBreakJournal(dir, "c".repeat(64), async step => {
      for (const group of ["initial", "finish"] as const) await ensureApprovals({
      group,
      dir, step, policy, access, target, projectId, cloudTokenId, commitment: "fixture",
      store: async () => store, wait: async () => { assert(pastes > 0); },
      paste(block) {
        pastes++;
        assert.equal(Object.keys(block).length, scenario === "partial" ? 1 : 2);
        for (const [name, value] of Object.entries(block)) {
          assert(!saved.has(name));
          const row = JSON.parse(value);
          if (scenario === "wrong-field") row.scope = "changed";
          if (scenario === "extra") row.more = true;
          saved.set(name, JSON.stringify(row));
        }
      },
    }); });
    if (["held","version","folder","existing","extra","wrong-field","changed-scope"].includes(scenario)) {
      await assert.rejects(run());
      if (scenario === "changed-scope") assert.equal(writes, 0);
      return;
    }
    if (scenario === "lost") await assert.rejects(run());
    await run();
    await run();
    assert.equal(saved.size, 4);
    assert(!saved.has(policy.names[0]!));
    assert.equal(writes, scenario === "unproven" ? 0 : scenario === "partial" ? 4 : scenario === "denied" ? 2 : 4);
    if (scenario === "expired") assert.throws(() => checkWindow(stamp, stamp + policy.lifetimeMs - 900000));
  });
}

test("only consecutive reviews with read-only machine access are usable", () => {
  const now = Date.now(), hour = 3600000;
  const row = { schema: "pirate.launch-rights/1", pin: "pin", previous: null, number: 1, role: "administrator",
    machine: { roles: ["read-this-folder"], groupRoles: [], additionalPrivileges: [], folderGrants: [], temporary: [] },
    canCreate: false, lookedAtMs: now - 25 * hour };
  const first = validateLook(row, "pin", 1, null, 0);
  assert.throws(() => freshLook(first, true, first.lookedAtMs + 22 * hour + 60000));
  assert.throws(() => freshLook(first, false, first.lookedAtMs + 24 * hour + 60000));
  const next = { ...row, previous: "prior", number: 2, lookedAtMs: now };
  freshLook(validateLook(next, "pin", 2, "prior", first.lookedAtMs));
  for (const change of [{ pin: "other" }, { number: 3 }, { previous: "different" }, { id: "wrong" },
    { machine: { ...row.machine, additionalPrivileges: ["write"] } }])
    assert.throws(() => validateLook({ ...next, ...change }, "pin", 2, "prior", first.lookedAtMs));
});
