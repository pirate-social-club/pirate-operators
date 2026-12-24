import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { infisicalRoleStore, type RoleSdk } from "../harness/create-install-roles.ts";
import { withBreakJournal } from "../harness/launch-break-journal.ts";
import { ensureApprovals, recognizeDenial, machinePolicy, validateLook, freshLook } from "../harness/launch-break-approvals.ts";
import { keptLogins } from "../harness/launch-login.ts";
import { infisicalLab } from "./fixtures/infisical-lab.ts";

for (const scenario of ["allowed", "unproven", "denied", "partial", "wrong-field", "extra", "existing",
  "lost", "unsent", "held", "login", "writer-login", "list", "window", "paste-stop", "partial-paste", "version", "folder", "expired", "expired-withdrawn", "create-withdrawn"]) {
  test("machine approvals / " + scenario, async t => {
    const dir = await mkdtemp(join(tmpdir(), "break-access-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const prefix = "pirate-test", projectId = "automation", cloudTokenId = "b".repeat(32);
    const target = { accountId: "a".repeat(32), prefix, profileHash: "fixture", packageDir: dir, bindingDigest: "binding" };
    const policy = machinePolicy(prefix);
    const access = { lookedAtMs: Date.now(), machineReadOnly: true,
      operatorProfile: "operator", separate: true, projectId, canCreate: !["unproven", "paste-stop", "partial-paste"].includes(scenario) };
    const saved = new Map<string, string>(), values = new Map<string, string>();
    if (scenario === "existing") saved.set(policy.names[1]!, "exists");
    let writers = 0, writes = 0, pastes = 0, logins = 0, lists = 0, stopped = false;
    const sdk: RoleSdk = {
      auth: () => ({ getAccessToken: () => "synthetic" }),
      secrets: () => ({
        listSecrets: async () => {
          if (scenario === "list" && ++lists === 6) throw Error("list");
          return { secrets: Array.from(saved.keys(), secretKey => ({ secretKey })) };
        },
        getSecret: async ({ environment, secretName, secretPath }) => ({
          environment, secretKey: secretName, secretPath: scenario === "folder" ? "/" : secretPath,
          type: "shared", workspaceId: projectId, secretValue: saved.get(secretName), version: scenario === "version" || renewed.has(secretName) ? 2 : 1,
        }),
      }),
    };
    const store = infisicalRoleStore(sdk, projectId, recognizeDenial(async (url, _, body) => {
      const key = url.split("/").at(-1)!;
      values.set(key.split("_").at(-1)!.toLowerCase(), JSON.parse(body).secretValue);
      writes++;
      if (scenario === "create-withdrawn" && writes === 1) return { status: 401, body: "" };
      if (scenario === "partial" && writes === 2 || ["denied","wrong-field","extra"].includes(scenario)) return { status: 403, body: "" };
      if (scenario === "held") return { status: 200, body: '{"approval":{}}' };
      // The connection fails, so nothing arrives.
      if (scenario === "unsent" && writes <= 2) throw Error("unsent");
      assert(!saved.has(key));
      saved.set(key, JSON.parse(body).secretValue);
      if (scenario === "lost" && writes === 1) throw Error("lost");
      return { status: 200, body: JSON.stringify({ secret: { secretKey: key, version: 1 } }) };
    }));
    // An approval that ends must not end the setup. Whoever goes on later gets a
    // new end time for the same approval, and no action starts without one.
    let refused = false;
    const renewed = new Set<string>();
    const guards: ((operation: string) => Promise<void>)[] = [];
    // The operator's login is withdrawn before the renewal. That needs no person.
    const lab = scenario.endsWith("-withdrawn") ? await infisicalLab(t, projectId, saved) : undefined;
    const kept = keptLogins<Awaited<ReturnType<NonNullable<typeof lab>["login"]>>>();
    if (scenario.startsWith("expired")) t.mock.timers.enable({ apis: ["Date"], now: access.lookedAtMs });
    const run = () => withBreakJournal(dir, "c".repeat(64), async journal => {
      const step: typeof journal = (key, policy, act, evidence, guard) =>
        journal(key, policy, async recovering => {
          await act(recovering);
          if (!stopped && scenario === "window" && key === "approval-window-initial") {
            stopped = true;
            throw Error("interrupted");
          }
        }, evidence, guard);
      for (const group of ["initial", "finish"] as const) guards.push(await ensureApprovals({
      group,
      dir, step, access, target, projectId, cloudTokenId, commitment: "fixture",
      store: async () => {
        if (scenario === "login" && ++logins === 2) throw Error("login");
        return { has: store.has, read: store.read, async writer() {
          if (scenario === "writer-login" && !writers++) throw Error("login");
          if (scenario === "create-withdrawn") return { create: (at, value) => kept.use("operator", lab!.login, () => store.create(at, value)) };
          return store;
        }, async replace(at, value) {
          if (refused) throw Error("refused");
          renewed.add(at.secretName);
          if (!lab) return void saved.set(at.secretName, value);
          await kept.use("operator", lab.login, sdk => sdk.secrets().updateSecret(at.secretName,
            { projectId, environment: "staging", secretPath: at.secretPath, secretValue: value }));
        } };
      }, wait: async () => {
        assert(pastes > 0);
        if (scenario === "partial-paste" && pastes === 1) throw Error("pause");
      },
      paste(block) {
        pastes++;
        if (refused) throw Error("nobody pastes");
        if (scenario === "paste-stop" && pastes === 1) throw Error("pause");
        assert.equal(Object.keys(block).length, scenario === "partial" || scenario === "partial-paste" && pastes === 2 ? 1 : 2);
        for (const [name, value] of Object.entries(block)) {
          assert(!saved.has(name));
          const row = JSON.parse(value);
          if (scenario === "wrong-field") row.scope = "changed";
          if (scenario === "extra") row.more = true;
          saved.set(name, JSON.stringify(row));
          if (scenario === "partial-paste" && pastes === 1) break;
        }
      },
    })); });
    if (["held","version","folder","existing","extra","wrong-field"].includes(scenario)) {
      await assert.rejects(run());
      if (scenario === "held") {
        await assert.rejects(run());
        // Both were sent once at the same time, and neither is sent again.
        assert.equal(writes, 2);
        assert.equal(pastes, 0);
        // The administrator of Infisical lets both through, and the same command goes on.
        for (const operation of ["init", "seal"]) saved.set("MANAGED_ACCESS_APPROVAL_" + operation.toUpperCase(), values.get(operation)!);
        await assert.rejects(run());
        assert.equal(writes, 4, "only attach and health were sent");
      }
      return;
    }
    if (["lost", "unsent", "writer-login", "login", "list", "window", "paste-stop", "partial-paste"].includes(scenario)) await assert.rejects(run());
    const old = scenario === "window" ? await readFile(join(dir, "approval-window-initial.json"), "utf8") : null;
    await run();
    await run();
    if (old) assert.equal(await readFile(join(dir, "approval-window-initial.json"), "utf8"), old);
    assert.equal(saved.size, 4);
    assert(!saved.has(policy.names[0]!));
    assert.equal(writes, !access.canCreate ? 0 : scenario === "unsent" ? 6 : scenario === "create-withdrawn" ? 5 : 4);
    if (scenario.startsWith("expired")) {
      const first = new Map(saved), last = guards.slice(-2), start = Date.now();
      const end = (name: string) => JSON.parse(saved.get(name)!).validUntilMs;
      for (const [guard, operation, lifetime] of [[last[0]!, "init", policy.lifetimeMs], [last[1]!, "health", policy.finishLifetimeMs]] as const) {
        const name = "MANAGED_ACCESS_APPROVAL_" + operation.toUpperCase();
        // With enough time left nothing changes.
        t.mock.timers.setTime(start + lifetime - 17 * 60_000);
        await guard(operation);
        assert.equal(saved.get(name), first.get(name));
        t.mock.timers.setTime(start + lifetime - 15 * 60_000);
        refused = true;
        await assert.rejects(guard(operation));
        const asked = pastes;
        assert.equal(saved.get(name), first.get(name));
        refused = false;
        if (lab) {
          await kept.get("operator", lab.login);
          lab.withdraw();
        }
        await guard(operation);
        if (lab) assert.equal(pastes, asked, "nobody is asked to paste");
        assert.equal(end(name), Date.now() + lifetime);
        assert.deepEqual({ ...JSON.parse(saved.get(name)!), validUntilMs: 0 }, { ...JSON.parse(first.get(name)!), validUntilMs: 0 });
      }
      // A later start knows the new windows, and still refuses a changed approval.
      await run();
      await guards.at(-1)!("health");
      saved.set("MANAGED_ACCESS_APPROVAL_HEALTH", "{}");
      await assert.rejects(guards.at(-1)!("health"));
      assert.equal(writes, 4);
    }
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
