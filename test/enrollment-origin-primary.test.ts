import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runOrigin, type OriginPorts } from "../harness/enrollment-origin.ts";
import { verifyStockPackage } from "../harness/enrollment-origin-package.ts";
import { read } from "../harness/launch-break-inputs.ts";
import { firstOpeningCheck } from "../harness/launch-setup.ts";
import { configureBudget, reserveBudget } from "../packages/community/budgets.ts";
import { loadEnrollment, renewPreparation } from "../packages/community/hosted-enrollment-store.ts";
import { canonical, hashJson, object, publicId } from "../packages/community/common.ts";
import { primaryConfiguration } from "../services/hosted-primary-runtime.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { registrationIngress, signer } from "./fixtures/origin-signer.ts";

test("operator reads the packaged Worker's exact preparation for each signed entrance", async t => {
  const route = { origin: "https://community.example", endpoint: "https://verifier.invalid/check",
    binding: "HNS_FIXTURE", serviceId: randomUUID() };
  const configuration = { ...signer("approval").trust, routes: [route] };
  // The comparison fixture needs room on both sides of one day.
  const f = await hostedFixture({
    maxBroadcastAttempts: 1, challengeSeconds: 172_800, inviteMaxSeconds: 172_800,
  }, { packaged: true, primary: {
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
    const ports: OriginPorts = {
      primary: pkg.configuration.primary ?? null,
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
    if (primary) await t.test("an approved site that differs from the signed host opens nothing and still closes", async () => {
      await replace(String(saved));
      const placement = { ipv4: "192.0.2.1", ipv6: null, hostFingerprint: "b".repeat(64) };
      const signed = (placed: object) => {
        const ingress = registrationIngress(origin, true);
        return { ...input, hostPolicy: host.sign({ ...policy, ingress: { ...ingress, tls: { ...ingress.tls, ...placed } } }) };
      };
      const entry = { origin, communityId: binding.communityId, installationId: binding.directoryInstallationId,
        enrollmentId: binding.enrollmentId, routeHash: hashJson(route), previousSequence: 0, ...placement, spkiSha256: "3".repeat(64) };
      let service = { versionId: "before", armed: false };
      const listing = (site: object): OriginPorts => ({ ...ports,
        primary: primaryConfiguration({ ...pkg.configuration.primary, installations: [site] }),
        inspect: async () => service,
        async change(armed, _before, authorize) {
          await authorize();
          service = { versionId: randomUUID(), armed };
        } });
      const request = signed({ placement }), folder = () => mkdtemp(join(root, "approved-"));
      const wrong = [{ ipv4: "192.0.2.2" }, { hostFingerprint: "c".repeat(64) }, { spkiSha256: "4".repeat(64) }]
        .map(row => listing({ ...entry, ...row }));
      const right = listing(entry), empty = await folder();
      for (const other of wrong) await assert.rejects(runOrigin(empty, request, other, "plan"), /approved_site_mismatch/);
      // The registrar approves IPv4 only, and an unplaced server cannot be compared.
      for (const placed of [{}, { placement: { ...placement, ipv6: "2001:db8::1" } }])
        await assert.rejects(runOrigin(empty, signed(placed), right, "plan"), /approved_site_mismatch/);
      assert.deepEqual(await readdir(empty), []);
      const opening = await folder(), planned = await runOrigin(opening, request, right, "plan");
      const act = (io: OriginPorts, action: string) => runOrigin(opening, request, io, action, planned.review);
      for (const other of wrong) await assert.rejects(act(other, "arm-service"), /approved_site_mismatch/);
      assert.deepEqual([await readdir(opening), service.armed], [["preview.json"], false]);
      assert.equal((await act(right, "arm-service")).phase, "armed");
      assert.equal((await act(wrong[0]!, "disarm")).phase, "contained");
      assert.equal(service.armed, false);
    });
    if (primary) await t.test("a retained primary claim survives removal without an operation", async claim => {
      await replace(String(saved));
      const original = await loadEnrollment(f.db, binding.enrollmentId);
      const { profile, config, uri } = body;
      const approval = {
        name: original.plan.config.app.label, preparation: { profile, config, uri },
        hostPolicy: input.hostPolicy, hostTrust: input.trust, credential: { ref: "service" },
        signed: { primary, registrar: binding.registrar, registrarRevision: binding.registrarRevision,
          commitment: binding.commitment, policyHash: binding.policyHash, noticeSha256: binding.noticeSha256,
          challenge: prepared.body },
      };
      const capture = () => firstOpeningCheck(installationId, approval);
      const first = capture();
      const preview = await runOrigin(next, input, ports, "plan");
      const savedPreview = await read(join(next, "preview.json"));
      const selected = { binding: preview.binding, plan: original.plan, enrollmentId: original.id, primary };
      const boundary = original.expiresAt - 86_400;
      const compare = (check = capture(), answer: Record<string, unknown> = approval,
        now = () => boundary, query = ports.query) =>
        check(async () => answer, { ...ports, now, query }, selected, savedPreview, preview.review);

      await claim.test("the last clock sample needs a full day and fresh evidence", async () => {
        await compare(first);
        await assert.rejects(compare(first), /first_opening_already_checked/);
        await compare(capture(), approval, () => boundary - 1);
        await assert.rejects(compare(capture(), approval, () => boundary + 1), /first_preparation_inactive/);
        let clock = boundary;
        await assert.rejects(compare(capture(), approval, () => clock++), /first_preparation_inactive/);
        const missing = capture();
        await assert.rejects(compare(missing, { waiting: true }), /first_approval_changed/);
        await assert.rejects(compare(missing), /first_opening_already_checked/);
        await assert.rejects(compare(capture(), approval, undefined, async () => []), /ambiguous_registration/);
        // Simulate the left join when the schema is present but the preparation is absent.
        await assert.rejects(compare(capture(), approval, undefined, async (sql, params) =>
          (await ports.query(sql, params)).map(row => ({ ...object(row), body: null, policy: null, preparation_hash: null }))),
          /first_preparation_inactive/);
        assert.deepEqual(changes, [true, false]);
      });

      // Advance the store to expiry. Replay the earlier comparison time so that
      // both deadlines have a day left and time alone cannot explain refusal.
      const oldJournal = capture(), changedJournal = capture();
      const renewed = await renewPreparation(f.db, original, original.expiresAt + 86_400, original.expiresAt);
      assert.equal(renewed.id, original.id);
      assert.equal(renewed.expiresAt, original.expiresAt + 86_400);
      const refreshed = await f.post("/prepare", { ...body, hostnameMode: "hns-primary" });
      assert.equal(refreshed.status, 200);
      assert.equal(refreshed.body.enrollmentId, original.id);
      assert.equal(refreshed.body.expiresAt, renewed.expiresAt);
      const latest = { ...approval, signed: { ...approval.signed, challenge: refreshed.body } };
      await assert.rejects(compare(oldJournal), /first_preparation_inactive/);
      await assert.rejects(compare(changedJournal, latest), /first_approval_changed/);
      const compareLatest = () => compare(firstOpeningCheck(installationId, latest), latest);
      await compareLatest();
      // A request admitted earlier commits after the last read, before allocating a nonce.
      const { enrollmentId, communityId, directoryInstallationId, chainId, directory } = binding;
      await f.db.prepare("INSERT INTO hosted_enrollments(id,community_id,installation_id) VALUES(?,?,?)")
        .bind(enrollmentId, communityId, directoryInstallationId).run();
      await assert.rejects(compareLatest(), /registration_work_unresolved/);
      const observed = await run("observe");
      assert.equal(observed.phase, "claim-unresolved");
      assert.deepEqual([observed.pending, observed.originalHash, observed.registration], [null, null, undefined]);
      await assert.rejects(run("observe-inclusion"), /registration_nonce_changed/);
      await assert.rejects(runOrigin(next, input, ports, "plan"), /registration_claim_unresolved/);
      await assert.rejects(runOrigin(next, input, ports, "arm-service", preview.review), /registration_claim_unresolved/);

      // The same interruption can leave a matching hold before operation creation.
      const p = f.policy, { plan } = await loadEnrollment(f.db, enrollmentId);
      const payload = canonical({ to: directory, data: plan.data, value: "0", gas: p.registrationGas,
        maxFeePerGas: p.maxFeePerGas, maxPriorityFeePerGas: p.maxPriorityFeePerGas, extraFeeCeiling: p.extraFeeCeiling });
      const key = { scope: "hosted:" + p.pilotId + ":global", period: "lifetime", asset: "native:" + chainId };
      await configureBudget(f.db, key, p.globalCeiling);
      await reserveBudget(f.db, enrollmentId + ":registration:" + directory,
        hashJson({ enrollmentId, kind: "registration", sender: p.registrar, payload, chainId }), [key],
        String(BigInt(p.registrationGas) * BigInt(p.maxFeePerGas) + BigInt(p.extraFeeCeiling)));
      await assert.rejects(compareLatest(), /registration_work_unresolved/);
      const report = await run("diagnose");
      assert.equal(report.phase, "unresolved");
      assert.equal(report.diagnostic?.state, "claim-unresolved");
      assert.equal(report.diagnostic?.holds.selected, true);
      assert.equal(report.diagnostic?.holds.unmatched, 1);
      const fresh = await mkdtemp(join(root, "retained-"));
      await assert.rejects(runOrigin(fresh, input, ports, "plan"), /registration_claim_unresolved/);
      assert.deepEqual(changes, [true, false]);
    });
    assert.equal(f.state.sendCount, 0);
    assert.equal(await f.db.prepare("SELECT count(*) FROM hosted_operations").first("count(*)"), 0);
    await worker.evidence(primary ? "listed" : "ordinary", { review, saved, changes, sends: f.state.sendCount });
  }
});
