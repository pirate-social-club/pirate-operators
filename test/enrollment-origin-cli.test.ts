import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { canonical, hashText, publicId } from "../packages/community/common.ts";
import { allOperations } from "../packages/community/hosted-enrollment-store.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { seal } from "../apps/managed-moderation/protected-data.ts";
import { enrollmentBindingState } from "../harness/enrollment-origin-provider.ts";
import { checkStoredService } from "../harness/enrollment-origin-alchemy.ts";
import { verifyStockPackage } from "../harness/enrollment-origin-package.ts";
import { runOrigin, type OriginPorts } from "../harness/enrollment-origin.ts";

// Live version and settings shapes from beta.85, with synthetic identities.
test("enrollment readback pins all five runtime fields before and after arming", () => {
  const prefix = "fixture-enrollment", accountId = "a".repeat(32), databaseId = randomUUID();
  const configuration = { profile: "fixture" }, raw = canonical(configuration);
  const text = (name: string, value: string) => ({ name, type: "plain_text", text: value });
  const metadata = [
    text("ALCHEMY_CLOUDFLARE_ACCOUNT_ID", accountId),
    text("ALCHEMY_PHASE", "runtime"),
    text("ALCHEMY_STACK_NAME", prefix),
    text("ALCHEMY_STAGE", "managed"),
    text("ALCHEMY_WORKER_NAME", prefix),
  ];
  const db = { name: "DB", type: "d1", id: databaseId, database_id: databaseId };
  const fixed = [db, text("HOSTED_COMMUNITY_CONFIGURATION_JSON", raw),
    text("HOSTED_COMMUNITY_CONFIGURATION_SHA256", hashText(raw)), text("HOSTED_COMMUNITY_PROFILE", "hosted-enrollment")];
  const signer = { name: "HOSTED_REGISTRAR_PRIVATE_KEY", type: "secret_text" };
  const until = text("HOSTED_REGISTRAR_UNTIL", "1800000000");
  const read = (rows: unknown[]) => enrollmentBindingState(rows, { accountId, databaseId, prefix, configuration });
  const refuse = (rows: unknown[]) => assert.throws(() => read(rows), { message: "worker_authority_changed" });
  const serviceId = randomUUID();
  const primary = { ...configuration, primary: { routes: [{ binding: "HNS_FIXTURE", serviceId }] } };
  const route = { name: "HNS_FIXTURE", service_id: serviceId, type: "vpc_service" };
  const enabled = [...metadata, db, fixed[3], text("HOSTED_COMMUNITY_CONFIGURATION_JSON", canonical(primary)),
    text("HOSTED_COMMUNITY_CONFIGURATION_SHA256", hashText(canonical(primary))),
    { name: "HOSTED_PRIMARY_KEYS", type: "secret_text" }];
  const inspect = (rows: unknown[]) => enrollmentBindingState(rows, { accountId, databaseId, prefix, configuration: primary });
  assert.equal(inspect([...enabled, route]), false);
  assert.equal(inspect([...enabled, route, signer, until]), true);
  for (const extra of [[], [route, route], [{ ...route, service_id: randomUUID() }], [{ ...route, type: "service" }]])
    assert.throws(() => inspect([...enabled, ...extra]), /worker_authority_changed/);
  refuse([...metadata, ...fixed, route]);
  for (const armed of [false, true]) {
    const app = armed ? [...fixed, signer, until] : fixed;
    const bindings = [...metadata, ...app];
    assert.equal(read(bindings), armed);
    assert.equal(read([...bindings].reverse()), armed);
    refuse(app);
    refuse([...bindings, text("ALCHEMY_EXTRA", "extra")]);
    for (const field of metadata) {
      const replace = (row: unknown) => bindings.map(item => item === field ? row : item);
      refuse(replace({ ...field, text: "wrong" }));
      refuse(replace({ ...field, type: "json" }));
      refuse(replace({ ...field, name: "ALCHEMY_UNKNOWN" }));
      refuse(replace({ ...field, name: "DB" }));
    }
    refuse(bindings.map(item => item === db ? { ...db, database_id: randomUUID() } : item));
    assert.throws(() => read(bindings.map(item => item.name === "HOSTED_COMMUNITY_PROFILE"
      ? text(item.name, "other") : item)), { message: "worker_configuration_changed" });
  }
  refuse([...metadata, ...fixed, text(signer.name, "unexpected"), until]);
  // A key without an end time, or an end time that is none, is not a known state.
  refuse([...metadata, ...fixed, signer]);
  refuse([...metadata, ...fixed, until]);
  for (const value of ["", "never", "1800000000\n"]) refuse([...metadata, ...fixed, signer, { ...until, text: value }]);
});

async function registrationPorts(f: Awaited<ReturnType<typeof hostedFixture>>, lostUpdate = false) {
  const worker = f.worker!;
  const selection = await f.permissionless();
  const hostInstallationId = "host-one";
  const keys = generateKeyPairSync("ed25519");
  const trust = { keyId: "issuer", spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const sign = (selected: typeof selection) => signRecord({
    schema: "pirate.web2-runtime-binding-policy/1", installationId: hostInstallationId,
    graph: { installationId: hostInstallationId }, target: { installationId: hostInstallationId },
    ingress: registrationIngress(selected.config.app.origin),
    origin: selected.config.app.origin, publisherCustody: { publisher: selected.config.publisher },
    preassignedCommunityKey: selected.profile.communityKey, issuedAt: 1, expiresAt: Number.MAX_SAFE_INTEGER,
  }, trust, keys.privateKey.export({ format: "der", type: "pkcs8" }));
  const directory = await mkdtemp(join(tmpdir(), "origin-"));
  const input = { hostInstallationId, hostPolicy: sign(selection), trust, preparation: selection.body };
  let current = { versionId: randomUUID().toString(), armed: false };
  let updates = 0;
  const ports: OriginPorts = {
    primary: null, policy: f.policy, client: f.runtime.client, now: f.runtime.now,
    target: { prefix: worker.pkg.profile.prefix, accountId: "disposable", workerId: "worker",
      databaseId: "database", packageDigest: worker.pkg.profileHash },
    inspect: async () => current,
    query: async (sql, params) => (await f.db.prepare(sql).bind(...params).all()).results,
    async change(armed, before, authorize) {
      await authorize();
      assert.deepEqual(before, current);
      updates++;
      await worker.restart(armed ? { funder: null } : { registrar: null, funder: null });
      current = { versionId: randomUUID(), armed };
      if (lostUpdate && updates === 1) throw Error("lost provider response");
    },
  };
  return { selection, hostInstallationId, trust, sign, directory, input, ports,
    get current() { return current; }, set current(state) { current = state; }, get updates() { return updates; } };
}

// Real packaged Worker, persistent D1, signatures and Directory. Only the
// provider's binding update is replaced by a local Worker restart.
test("service-wide activation reconciles a lost update, one original and removal", async () => {
  const f = await hostedFixture({ maxBroadcastAttempts: 1 }, { packaged: true });
  try {
    const worker = f.worker!;
    await worker.restart({ registrar: null, funder: null });
    const pkg = await verifyStockPackage(worker.cwd, worker.pkg.profileHash, true, worker.pkg.dependencyInput);
    assert.equal(pkg.configuration.policy.registrar, f.policy.registrar);
    await assert.rejects(verifyStockPackage(worker.cwd, publicId(), false), /stock_package_changed/);
    const local = await registrationPorts(f, true);
    const { selection, hostInstallationId, trust, sign, directory, input, ports, current } = local;
    // Simulate an interrupted deployment by retaining the encrypted prior
    // state while the provider already reports a different Worker version.
    const retained = publicId();
    const relative = pkg.prefix + "/managed/";
    const store = join(worker.cwd, ".alchemy/state", relative);
    await mkdir(store, { recursive: true, mode: 0o700 });
    const save = async (logical: string, row: unknown) => {
      const label = logical + ".json";
      await writeFile(join(store, label), seal(JSON.stringify(row), retained, "alchemy-state:" + relative + label),
        { mode: 0o600, flag: "wx" });
    };
    const resource = { status: "created", providerMode: "live" };
    await save("HostedDatabase", { ...resource, resourceType: "Cloudflare.D1Database", logicalId: "HostedDatabase",
      attr: { accountId: "disposable", databaseId: "database", databaseName: pkg.prefix + "-hosted-db" } });
    await save("HostedService", { ...resource, resourceType: "Cloudflare.Worker", logicalId: "HostedService",
      attr: { accountId: "disposable", workerId: "worker", versionId: current.versionId, workerName: pkg.prefix,
        url: f.policy.serviceOrigin }, props: { env: {
        HOSTED_COMMUNITY_CONFIGURATION_JSON: canonical(pkg.configuration),
        HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(canonical(pkg.configuration)),
        HOSTED_COMMUNITY_PROFILE: "hosted-enrollment", DB: { databaseId: "database" },
      } } });
    await save("__stack_output__", { profile: "hosted-enrollment", origin: f.policy.serviceOrigin,
      planId: pkg.identity.planId, database: "database" });
    const stored = (observed: typeof current) => checkStoredService(worker.cwd, ports.target, pkg, retained, observed);
    await stored(current);
    await assert.rejects(stored({ ...current, versionId: randomUUID() }), /alchemy_readback_mismatch/);
    await assert.rejects(stored({ ...current, armed: true }), /alchemy_readback_mismatch/);
    const invoke = (action: string, review?: string) => runOrigin(directory, input, ports, action, review);
    await assert.rejects(runOrigin(directory, { ...input, hostInstallationId: "other" }, ports, "plan"));
    await assert.rejects(runOrigin(directory, { ...input, preparation: {
      ...selection.body, uri: (await f.permissionless()).body.uri,
    } }, ports, "plan"), /configuration_cid_mismatch/);
    const prior = await f.prepare(await f.permissionless());
    const preview = await invoke("plan");
    assert.equal(preview.phase, "disarmed");
    assert.equal(preview.binding.origin, selection.config.app.origin);
    assert.equal(preview.binding.directoryInstallationId, selection.profile.installationId);
    assert.equal(preview.binding.hostInstallationId, hostInstallationId);
    assert.equal(preview.binding.scope, "service-wide");
    assert.equal((await invoke("plan")).review, preview.review);
    assert.equal(await f.db.prepare("SELECT count(*) FROM hosted_preparations").first("count(*)"), 1);
    await assert.rejects(invoke("arm-service", publicId()));
    await assert.rejects(runOrigin(directory, input, { ...ports, target: { ...ports.target, workerId: "other" } },
      "arm-service", preview.review));
    assert.equal(local.updates, 0);
    const prepared = await f.prepare(selection);
    assert.equal(preview.binding.enrollmentId, prepared.e.id);
    await assert.rejects(invoke("arm-service", preview.review), /lost provider response/);
    assert.equal((await invoke("arm-service", preview.review)).phase, "armed");
    assert.equal((await invoke("observe", preview.review)).phase, "prepared");
    assert.equal(local.updates, 1);
    assert.equal(f.state.sendCount, 0);
    f.state.dropSend = 1;
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 200);
    const [original] = await allOperations(f.db, prepared.e.id);
    assert(original?.tx_hash && original.raw);
    await f.mine();
    assert.equal((await f.post("/status", prepared.auth)).status, 200);
    f.state.failRpc = true;
    await assert.rejects(invoke("observe", preview.review));
    f.state.failRpc = false;
    const receipt = await invoke("observe", preview.review);
    assert.equal(receipt.phase, "safe");
    assert.equal(receipt.registration?.transactionHash, original.tx_hash);
    assert.equal(receipt.registration?.nonce, original.nonce);
    assert(!JSON.stringify(receipt).includes(original.raw));
    f.state.failRpc = true;
    assert.equal((await invoke("disarm", preview.review)).phase, "contained");
    f.state.failRpc = false;
    assert.equal((await invoke("disarm", preview.review)).phase, "closed");
    const recovery = await mkdtemp(join(tmpdir(), "recovery-"));
    const recovered = await runOrigin(recovery, input, ports, "plan");
    assert.equal(recovered.phase, "observe-only");
    assert.equal(recovered.originalHash, original.tx_hash);
    await assert.rejects(runOrigin(recovery, input, ports, "arm-service", recovered.review), /observe_original_only/);
    assert.equal((await runOrigin(recovery, input, ports, "observe", recovered.review)).registration?.transactionHash,
      original.tx_hash);
    await assert.rejects(invoke("arm-service", preview.review));
    assert.equal(local.updates, 2);
    assert.equal(f.state.sendCount, 1);
    assert.deepEqual(await allOperations(f.db, prior.e.id), []);
    const proof = await readFile(join(directory, "registration.json"), "utf8");
    assert(!proof.includes(original.raw));
    assert.equal(JSON.parse(proof).transactionHash, original.tx_hash);
    await worker.evidence("enrollment-origin", { review: preview.review, receipt, proofSha256: hashText(proof) });

    // An older registrar could reserve its original before an unarmed refusal.
    const second = await f.permissionless();
    const stranded = await f.prepare(second);
    await f.planWithoutSigning(stranded.registrationAuth);
    const [held] = await allOperations(f.db, stranded.e.id);
    assert.equal(held?.state, "planned");
    const next = await mkdtemp(join(tmpdir(), "origin-"));
    const unrelated = await f.permissionless();
    await assert.rejects(runOrigin(next, { ...input, hostPolicy: sign(unrelated), preparation: unrelated.body },
      ports, "plan"), /other_registration_pending/);
    const resume = (action: string, review?: string) => runOrigin(next,
      { ...input, hostPolicy: sign(second), preparation: second.body }, ports, action, review);
    const planned = await resume("plan");
    assert.equal(planned.pending?.nonce, held.nonce);
    assert.equal((await resume("arm-service", planned.review)).phase, "armed");
    assert.equal((await resume("observe", planned.review)).phase, "planned");
    assert.deepEqual(await allOperations(f.db, stranded.e.id), [held]);
    f.state.failRpc = true;
    assert.equal((await resume("disarm", planned.review)).phase, "contained");
    f.state.failRpc = false;
    await assert.rejects(resume("arm-service", planned.review));
    assert.equal(local.updates, 4);
    assert.equal(f.state.sendCount, 1);
  } finally { await f.close(); }
});

test("a redeem sent before arming does not block the reviewed arming or its one registration", async () => {
  const f = await hostedFixture({ maxBroadcastAttempts: 1 }, { packaged: true });
  try {
    const worker = f.worker!;
    await worker.restart({ registrar: null, funder: null });
    const local = await registrationPorts(f);
    const { directory, input, ports, selection } = local;
    const prepared = await f.prepare(selection);
    const preview = await runOrigin(directory, input, ports, "plan");
    const execute = (action: string) => runOrigin(directory, input, ports, action, preview.review);
    const early = await f.post("/redeem", prepared.registrationAuth);
    assert.equal(early.status, 503);
    assert.equal(early.body.error, "hosted_effect_key_unavailable");
    assert.deepEqual(await allOperations(f.db, prepared.e.id), []);
    assert.equal(await f.db.prepare("SELECT count(*) FROM spending_reservations").first("count(*)"), 0);
    // The early request keeps its enrollment row. Arming accepts that row
    // under the review taken before the request.
    assert.equal(await f.db.prepare("SELECT count(*) FROM hosted_enrollments").first("count(*)"), 1);
    assert.equal((await execute("arm-service")).phase, "armed");
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 200);
    await f.mine();
    assert.equal((await f.post("/status", prepared.auth)).status, 200);
    const operations = await allOperations(f.db, prepared.e.id);
    assert.equal(operations.length, 1);
    assert.equal(operations[0]!.state, "consumed");
    assert.equal((await execute("observe")).registration?.transactionHash, operations[0]!.tx_hash);
    assert.equal((await execute("disarm")).phase, "closed");
    assert.equal(f.state.sendCount, 1);
    assert.equal(local.updates, 2);
    await worker.evidence("early-redeem-then-arm", { review: preview.review, transactionHash: operations[0]!.tx_hash });
  } finally { await f.close(); }
});

test("after a pause disarmed with nothing sent, only a new journal arms again and registers once", async () => {
  const f = await hostedFixture({ maxBroadcastAttempts: 1 }, { packaged: true });
  try {
    await f.worker!.restart({ registrar: null, funder: null });
    const local = await registrationPorts(f);
    const { directory, input, ports, selection } = local;
    const prepared = await f.prepare(selection);
    const first = await runOrigin(directory, input, ports, "plan");
    assert.equal((await runOrigin(directory, input, ports, "arm-service", first.review)).phase, "armed");
    assert.equal((await runOrigin(directory, input, ports, "disarm", first.review)).phase, "contained");
    assert.equal(local.current.armed, false);
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 503);
    await assert.rejects(runOrigin(directory, input, ports, "arm-service", first.review), /registration_window_closed/);
    await assert.rejects(runOrigin(directory, input, ports, "plan"), /existing_operation_requires_observation/);

    const again = await mkdtemp(join(tmpdir(), "origin-"));
    const second = await runOrigin(again, input, ports, "plan");
    assert.equal(second.phase, "disarmed");
    assert.notEqual(second.review, first.review, "the new plan needs its own review");
    await assert.rejects(runOrigin(again, input, ports, "arm-service", first.review), /origin_review_required/);
    // Somebody deploys the service between the plan and its opening.
    const planned = local.current;
    local.current = { versionId: randomUUID(), armed: false };
    await assert.rejects(runOrigin(again, input, ports, "arm-service", second.review), /enrollment_worker_changed/);
    assert.equal(local.updates, 2, "nothing was opened");
    await assert.rejects(readFile(join(again, "arm-intent.json")), { code: "ENOENT" });
    local.current = planned;
    assert.equal((await runOrigin(again, input, ports, "arm-service", second.review)).phase, "armed");
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 200);
    await f.mine();
    assert.equal((await f.post("/status", prepared.auth)).status, 200);
    assert((await runOrigin(again, input, ports, "observe", second.review)).registration);
    assert.equal((await runOrigin(again, input, ports, "disarm", second.review)).phase, "closed");
    assert.equal(f.state.sendCount, 1);
    assert.equal(local.updates, 4);
  } finally { await f.close(); }
});

// The connection can fail after the intent to close is saved and before the
// provider has it, or after the provider has it. Neither may leave the key.
test("closing is repeated when the first removal never reached the service", async () => {
  const f = await hostedFixture({ maxBroadcastAttempts: 1 }, { packaged: true });
  try {
    await f.worker!.restart({ registrar: null, funder: null });
    for (const reached of [false, true]) {
      const local = await registrationPorts(f);
      const { directory, input, ports, selection } = local;
      const prepared = await f.prepare(selection);
      const { review } = await runOrigin(directory, input, ports, "plan");
      await runOrigin(directory, input, ports, "arm-service", review);
      await assert.rejects(runOrigin(directory, input, { ...ports, async change(armed, before, authorize) {
        if (reached) await ports.change(armed, before, authorize);
        else await authorize();
        throw Error("connection lost");
      } }, "disarm", review), { code: "disarm_outcome_unknown" });
      assert.equal(local.current.armed, !reached);
      assert.equal((await runOrigin(directory, input, ports, "disarm", review)).phase, "contained");
      assert.equal(local.current.armed, false);
      assert.equal(local.updates, 2);
      assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 503);
      assert.equal((await runOrigin(directory, input, ports, "disarm", review)).phase, "contained");
      assert.equal(local.updates, 2, "a confirmed removal is not repeated");
    }
  } finally { await f.close(); }
});

test("a disarmed registrar can witness inclusion while settlement remains pending", async () => {
  const f = await hostedFixture({ maxBroadcastAttempts: 1 }, { packaged: true });
  try {
    const worker = f.worker!;
    await worker.restart({ registrar: null, funder: null });
    const local = await registrationPorts(f);
    const { directory, input, ports, selection } = local;
    const preview = await runOrigin(directory, input, ports, "plan");
    const execute = (action: string) => runOrigin(directory, input, ports, action, preview.review);
    const prepared = await f.prepare(selection);
    assert.equal((await execute("arm-service")).phase, "armed");
    f.state.heldSafe = `0x${(await f.local.getBlock()).number.toString(16)}`;
    const parent = await f.rpc("evm_snapshot", []);
    assert.equal((await f.post("/redeem", prepared.registrationAuth)).status, 200);
    await f.mine();
    assert.equal((await f.post("/status", prepared.auth)).status, 200);
    const [before] = await allOperations(f.db, prepared.e.id);
    assert(before?.state === "dispatched" && before.receipt && before.raw);
    // Setup reads the registration while the service is still open, then closes.
    const open = await execute("observe-inclusion");
    assert.equal(open.phase, "included");
    const armedVersion = local.current.versionId;
    assert.equal((await execute("disarm")).phase, "contained");
    assert.notEqual(local.current.versionId, armedVersion);
    const result = await execute("observe-inclusion");
    assert.equal(result.phase, "included");
    const proof = JSON.parse(await readFile(join(directory, "inclusion.json"), "utf8"));
    assert.equal(proof.transactionHash, before.tx_hash);
    assert.equal(proof.blockHash, JSON.parse(before.receipt).blockHash);
    assert.equal(proof.armedVersionId, armedVersion);
    assert.equal(result.inclusionFile, open.inclusionFile, "the closed service confirms the same witness");
    assert.equal(proof.safeBlockHash, undefined);
    // The network makes no new safe block for a day. The registration was sent,
    // and asking about it answers so.
    assert.equal((await runOrigin(directory, input, { ...ports, now: () => ports.now() + 86_400 },
      "observe", preview.review)).phase, "dispatched");
    assert(!JSON.stringify(proof).includes(before.raw));
    assert(!JSON.stringify(result).includes(before.raw));
    await assert.rejects(readFile(join(directory, "registration.json")), { code: "ENOENT" });
    f.state.changeBlockHash = true;
    await assert.rejects(execute("observe-inclusion"));
    f.state.changeBlockHash = false;
    assert.deepEqual((await allOperations(f.db, prepared.e.id))[0], before);
    // The same transaction moves to another block before safe. The first
    // witness stays, and the next one follows only after the ledger moved.
    const first = await readFile(join(directory, "inclusion.json"), "utf8");
    await f.fork(parent, 4, [before.raw]);
    await assert.rejects(execute("observe-inclusion"), /registration_receipt_changed/);
    assert.equal((await f.post("/status", prepared.auth)).status, 200);
    const moved = await execute("observe-inclusion");
    assert.equal(moved.inclusionFile, "inclusion-2.json");
    assert.equal((await execute("observe-inclusion")).inclusionFile, "inclusion-2.json");
    const successor = JSON.parse(await readFile(join(directory, "inclusion-2.json"), "utf8"));
    assert.notEqual(successor.blockHash, proof.blockHash);
    assert.equal(successor.disarmedVersionId, local.current.versionId);
    const { disarmedVersionId: _closed, ...moved_ } = successor, { armedVersionId: _open, ...first_ } = proof;
    assert.deepEqual({ ...moved_, blockHash: proof.blockHash, blockNumber: proof.blockNumber }, first_);
    assert.equal(await readFile(join(directory, "inclusion.json"), "utf8"), first);
    await f.rpc("anvil_mine", ["0x4"]);
    f.state.heldSafe = undefined;
    assert.equal((await f.post("/status", prepared.auth)).status, 200);
    const settled = await execute("observe");
    assert.equal(settled.phase, "closed");
    assert.equal(settled.registration?.transactionHash, before.tx_hash);
    assert.equal(f.state.sendCount, 1);
    assert.equal(local.updates, 2);
  } finally { await f.close(); }
});

test("operator entrypoint refuses missing review and emits no input", async () => {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, ["harness/enrollment-origin-cli.ts", "arm-service", "/missing-input"],
    { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stdout), { error: "origin_arguments_invalid" });
  assert(!result.stderr.includes("missing-input"));
});
