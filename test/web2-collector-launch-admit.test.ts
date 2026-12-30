import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCollectorLaunchAdmission } from "../deploy/linux/web2-launch.ts";
import { web2CollectorLifetime } from "../deploy/linux/web2-collector-lifetime.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { canonical } from "../packages/community/common.ts";
import type { Web2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import { renewalInstallation } from "./fixtures/web2-renewal-installation.ts";

// A cold boot can miss every marker or find an obsolete receipt after recovery.
// A promotion can strand a predecessor, and a practice restart can leave only
// publishing applied. Stops, loss, a new hold or expiry can race verification.
// Neither a second caller nor disabled comments may bypass these checks.
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = (value: unknown) => sha(canonical(value));
const publishing = "web2-publishing-activation-applied.json";
const restart = "web2-publishing-activation-restart.json";
const promotion = "web2-renewal-promotion.json";
const practiceRestart = "web2-private-practice-activation-restart.json";

test("collector admission without comments requires this boot, current authority and applied evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "collector-admit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const maintenanceDirectory = join(root, "maintenance");
  await mkdir(maintenanceDirectory, { mode: 0o700 });
  const write = (name: string, value: string) => writeFile(join(root, name), value, { mode: 0o600 });
  const remove = (name: string) => unlink(join(root, name));
  const { first, second, draft, f: { host, scope } } = await renewalInstallation(true);
  const now = second.selection.grant.validFrom * 1000;
  t.mock.timers.enable({ apis: ["Date"], now });
  // Synthetic launch metadata and independent verifier output at the trusted
  // boundary. The promotion uses actual signed fixture activations.
  const plan = { planId: "fixture", installationId: scope.hostInstallationId, generation: 1, draft,
    enrollment: { schema: "pirate.linux-web2-installation-authorization/1" } } as unknown as Web2InstallPlan;
  const original = { record: host.sign(plan), trust: host.trust, durableScope: "1".repeat(64),
    release: host.sign({}) } as unknown as Web2NativeOriginal;
  const previous = host.sign(web2PublishingActivationBodyFor({ plan, attachment: first }));
  const successor = host.sign(web2PublishingActivationBodyFor({ plan, attachment: second }));
  const activationDigest = digest(successor.body), planDigest = digest(plan);
  const row = { planId: plan.planId, planDigest, activationDigest,
    containers: [{ key: "app", id: "2".repeat(64), startedAt: "2026-01-01T00:00:00Z" }] };
  const applied = canonical({ schema: "pirate.web2-publishing-activation-applied/1", ...row }) + "\n";
  const intent = canonical({ schema: "pirate.web2-publishing-activation-restart/1", ...row });
  const promote = canonical({ schema: "pirate.web2-renewal-promotion/1", previous, successor,
    proposal: { planDigest, previousActivationDigest: digest(previous.body), body: successor.body } });
  const bootId = "a".repeat(64), generation = 1, launchCanonicalDigest = "b".repeat(64);
  const expectedLoaded = JSON.stringify({ bootId, digest: "c".repeat(64) });
  const lost = new AbortController();
  const proof = { bootId, generation, launchCanonicalDigest, activationDigest,
    loaded: expectedLoaded, currentGrantSha256: second.selection.grant.sha256, settled: true, returnClear: true,
    publishingReceiptSha256: sha(applied), practice: "unselected",
    expiresAt: now + 9000, lost: lost.signal } as const;
  let checks = 0;
  const options = { bootId, generation, launchCanonicalDigest, expectedLoaded, original, planDirectory: root,
    maintenanceDirectory, bootActivationBytes: canonical(successor), practiceActivationDigest: null,
    ready: () => true, stopped: () => false, admission: async () => ({ generation, expiresAt: now + 5000 }),
    verifyCurrent: async () => { checks++; return proof; } };
  const signal = new AbortController().signal;
  const create = createCollectorLaunchAdmission;
  const admit: Parameters<typeof web2CollectorLifetime>[0]["admit"] = create(options);

  await t.test("cold start never borrows a missing or historical receipt", async () => {
    await assert.rejects(create(options)(signal));
    await write(publishing, applied.replace(row.containers[0].id, "3".repeat(64)));
    await assert.rejects(create(options)(signal));
    await write(publishing, applied);
    checks = 0;
    assert.deepEqual(await admit(signal), { applied: true, bootId, generation, expiresAt: now + 5000, lost: lost.signal });
    assert.equal(checks, 1);
    await assert.rejects(create({ ...options, verifyCurrent: async () => { throw Error("unreconciled"); } })(signal));
    const shorter = create({ ...options, verifyCurrent: async () => ({ ...proof, expiresAt: now + 1000 }) });
    const decision = await shorter(signal);
    assert(decision !== "pending" && decision.expiresAt === now + 1000);
    await remove(publishing);
    await assert.rejects(shorter(signal));
    await write(publishing, applied);
  });

  await t.test("a known renewal waits and cannot pass its successor to the old child", async () => {
    await write(promotion, promote);
    const current = create(options), old = create({ ...options, bootActivationBytes: canonical(previous) });
    checks = 0;
    assert.equal(await current(signal), "pending");
    assert.equal(await old(signal), "pending");
    assert.equal(checks, 0);
    await remove(promotion);
    await assert.rejects(old(signal));
    assert.notEqual(await current(signal), "pending");
  });

  await t.test("restart holds are exclusive and practice needs its own applied proof", async () => {
    await write(restart, intent);
    const fresh = create(options);
    assert.equal(await fresh(signal), "pending");
    await assert.rejects(admit(signal));
    const practiceActivationDigest = "e".repeat(64);
    await write(practiceRestart, canonical({ ...row, schema: "pirate.web2-private-practice-activation-restart/1",
      activationDigest: practiceActivationDigest, containers: [{ ...row.containers[0], running: true }] }));
    await assert.rejects(create(options)(signal));
    await remove(restart);
    const paired = create({ ...options, practiceActivationDigest, verifyCurrent: async () => ({ ...proof,
      practice: { activationDigest: practiceActivationDigest, receiptSha256: "f".repeat(64) } }) });
    assert.equal(await paired(signal), "pending");
    await remove(practiceRestart);
    await assert.rejects(paired(signal));
    assert.notEqual(await fresh(signal), "pending");
    await write(restart, "{");
    await assert.rejects(create(options)(signal));
    await remove(restart);
  });

  await t.test("wrong or incomplete authority, unready and late holds refuse", async () => {
    for (const patch of [{ bootId: "d".repeat(64) }, { generation: 2 }, { loaded: "" }, { currentGrantSha256: first.selection.grant.sha256 },
      { activationDigest: digest(previous.body) }, { returnClear: false }, { settled: false }, { expiresAt: now },
      { launchCanonicalDigest: "" }, { lost: AbortSignal.abort() }, { publishingReceiptSha256: undefined }]) {
      await assert.rejects(create({ ...options, verifyCurrent: async () => ({ ...proof, ...patch } as unknown as typeof proof) })(signal));
    }
    let renewed = false;
    await assert.rejects(create({ ...options, admission: async () => ({ generation: renewed ? 2 : 1, expiresAt: now + 5000 }),
      verifyCurrent: async () => { renewed = true; return proof; } })(signal));
    await assert.rejects(create({ ...options, ready: () => false })(signal));
    await assert.rejects(create({ ...options, stopped: () => true })(signal));
    await assert.rejects(create({ ...options, admission: async () => ({ generation: 2, expiresAt: now + 1 }) })(signal));
    for (const name of [restart, "maintenance/maintenance-guard.json"]) {
      await assert.rejects(create({ ...options, verifyCurrent: async () => {
        await write(name, name === restart ? intent : '{"schema":"pirate.community-return-guard/1"}');
        return proof;
      } })(signal));
      await remove(name);
    }
  });

  // A valid late read must not latch a rejected run, mark the boot opened
  // or start an exchange. Independent denial must still latch the failure.
  const lifetime = (admit: ReturnType<typeof create>) => web2CollectorLifetime({
    socketPath: join(root, "boot-abcdef", "serve.sock"), bootId, generation, signal, admit,
  });
  for (const pause of ["verifier", "final admission"]) {
    await t.test("close during " + pause + " cancels a valid late result without opening", async t => {
      const started = Promise.withResolvers<AbortSignal>();
      const resume = Promise.withResolvers<void>();
      let verifying: AbortSignal | undefined;
      const check = create({ ...options,
        verifyCurrent: async signal => {
          verifying = signal;
          if (pause === "verifier") {
            started.resolve(signal);
            await resume.promise;
          }
          return proof;
        },
        admission: async () => {
          if (pause === "final admission" && verifying) {
            started.resolve(verifying);
            await resume.promise;
          }
          return options.admission();
        },
      });
      const requests = channel("http.client.request.created");
      let count = 0;
      const observe = () => { count++; };
      requests.subscribe(observe);
      t.after(() => { requests.unsubscribe(observe); });
      const owner = lifetime(check);
      const running = owner.run();
      const checking = await started.promise;
      const closing = owner.close();
      assert(checking.aborted);
      resume.resolve();
      assert.deepEqual(await Promise.all([running, closing]), ["cancelled", undefined]);
      const next = owner.run();
      assert.notEqual(next, running);
      assert.equal(await next, "cancelled");
      assert.equal(count, 0);
      // A fresh attempt on the same adapter can still wait for a known restart.
      await write(restart, intent);
      try { assert.equal(await check(signal), "pending"); }
      finally { await remove(restart); }
    });
  }

  await t.test("independent verifier failure stays latched through close", async () => {
    const owner = lifetime(create({ ...options, verifyCurrent: async () => { throw Error("unreconciled"); } }));
    const failed = owner.run();
    await assert.rejects(failed, /unreconciled/);
    assert.equal(owner.run(), failed);
    await assert.rejects(owner.close(), /unreconciled/);
  });

  await t.test("serialized attempts recheck authority, cancellation and time", async () => {
    const stop = new AbortController();
    let active = 0, peak = 0;
    const check = create({ ...options, verifyCurrent: async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      stop.abort();
      return proof;
    } });
    const [cancelled, current] = await Promise.all([check(stop.signal), check(signal)]);
    assert.equal(cancelled, "pending");
    assert.notEqual(current, "pending");
    assert.equal(peak, 1);
    await assert.rejects(create({ ...options, verifyCurrent: async () => {
      t.mock.timers.tick(5000);
      return proof;
    } })(signal));
  });
});
