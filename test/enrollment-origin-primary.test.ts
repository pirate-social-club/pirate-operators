import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runOrigin, type OriginPorts } from "../harness/enrollment-origin.ts";
import { verifyStockPackage } from "../harness/enrollment-origin-package.ts";
import { hashJson, publicId } from "../packages/community/common.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";

test("operator reads the packaged Worker's exact preparation for each signed entrance", async t => {
  const route = { origin: "https://community.example", endpoint: "https://verifier.invalid/check",
    binding: "HNS_FIXTURE", serviceId: randomUUID() };
  const configuration = { ...signer("approval").trust, routes: [route] };
  const f = await hostedFixture({ maxBroadcastAttempts: 1 }, { packaged: true, primary: {
    configuration, keys: "{}", async check() { throw Error("unexpected verifier request"); },
  } });
  t.after(() => f.close());
  const worker = f.worker!;
  await worker.restart({ registrar: null, funder: null, primaryKeys: null });
  const pkg = await verifyStockPackage(worker.cwd, worker.pkg.profileHash, true, worker.pkg.dependencyInput);
  const host = signer("host"), installationId = "host-one";
  const root = await mkdtemp(join(tmpdir(), "readback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const primary of [true, false]) {
    const origin = primary ? route.origin : "https://ordinary.example";
    const { body } = await f.permissionless({ origin });
    const policy = { schema: "pirate.web2-runtime-binding-policy/1", installationId, origin,
      graph: { installationId }, target: { installationId }, issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER };
    // The launch host projects only the plan. The Wizard sends the mode to /prepare separately.
    const input = { hostInstallationId: installationId, trust: host.trust, preparation: body,
      hostPolicy: host.sign({ ...policy, ingress: registrationIngress(origin, primary) }) };
    let state = { versionId: "before", armed: false };
    const changes: boolean[] = [];
    const simulated: OriginPorts = {
      policy: f.policy, now: f.runtime.now, client: f.runtime.client,
      target: { prefix: pkg.prefix, accountId: "fixture", databaseId: "db", workerId: "worker", packageDigest: worker.pkg.profileHash },
      inspect: async () => state,
      query: async (sql, params) => (await f.db.prepare(sql).bind(...params).all()).results,
      async change(armed, before, authorize) {
        await authorize();
        assert.deepEqual(before, state);
        changes.push(armed);
        state = { versionId: randomUUID(), armed };
      },
    };
    const ports = { ...simulated, primary: pkg.configuration.primary ?? null };
    const journal = await mkdtemp(join(root, "journal-"));
    const { review, binding } = await runOrigin(journal, input, ports, "plan");
    const run = (action: string) => runOrigin(journal, input, ports, action, review);
    assert.equal((await run("arm-service")).phase, "armed");
    const prepared = await f.post("/prepare", primary ? { ...body, hostnameMode: "hns-primary" } : body);
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    assert.equal(prepared.body.enrollmentId, binding.enrollmentId);
    const fields = { plan: binding.commitment, policy: binding.policyHash, notice: binding.noticeSha256 };
    const ordinaryHash = hashJson(fields), primaryHash = hashJson({ ...fields, hostnameMode: "hns-primary" });
    const saved = await f.db.prepare("SELECT request_hash FROM hosted_preparations WHERE id=?")
      .bind(binding.enrollmentId).first("request_hash");
    assert.equal(saved, primary ? primaryHash : ordinaryHash);
    const mode = primary ? "listed primary" : "unlisted ordinary";
    const replace = (digest: string) => f.db.prepare("UPDATE hosted_preparations SET request_hash=? WHERE id=?")
      .bind(digest, binding.enrollmentId).run();
    await t.test(mode + " observes the stock preparation and removes independently", async () => {
      try {
        assert.equal((await run("observe")).phase, "prepared");
      } finally {
        await replace(publicId());
        await assert.rejects(run("observe"), /preparation_changed/);
        assert.equal((await run("disarm")).phase, "contained");
        assert.deepEqual(changes, [true, false]);
        await replace(String(saved));
      }
    });
    const next = await mkdtemp(join(root, "next-"));
    await t.test(mode + " rejects inconsistent or missing signed choices before opening", async () => {
      for (const choice of [policy, { ...policy, ingress: registrationIngress(origin, !primary) },
        { ...policy, ingress: { ...registrationIngress(origin), tls: { kind: "unknown" } } }]) {
        await assert.rejects(runOrigin(next, { ...input, hostPolicy: host.sign(choice) }, ports, "plan"),
          /host_selection_changed/);
      }
      await assert.rejects(runOrigin(next, { ...input, preparation: { ...body, hostnameMode: "hns-primary" } },
        ports, "plan"), /invalid_fields/);
      assert.deepEqual(changes, [true, false]);
    });
    await t.test(mode + " refuses the opposite digest and unrelated changes before opening", async () => {
      for (const digest of [primary ? ordinaryHash : primaryHash, publicId()]) {
        await replace(digest);
        const fresh = await mkdtemp(join(root, "refuse-"));
        await assert.rejects(runOrigin(fresh, input, ports, "plan"), /preparation_changed/);
        assert.deepEqual(changes, [true, false]);
      }
    });
    assert.equal(f.state.sendCount, 0);
    assert.equal(await f.db.prepare("SELECT count(*) FROM hosted_operations").first("count(*)"), 0);
    await worker.evidence(primary ? "listed" : "ordinary", { review, saved, changes, sends: f.state.sendCount });
  }
});
