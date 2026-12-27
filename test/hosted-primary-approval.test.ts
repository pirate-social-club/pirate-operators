import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Response as WorkerResponse, type Request as WorkerRequest } from "miniflare";
import { verifyRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { encodeFunctionData, keccak256, type Hex } from "viem";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { canonical, hashJson, hashText, publicId } from "../packages/community/common.ts";
import { authenticate, verifyTag } from "../packages/community/hns-verifier-exchange.ts";
import { hostedCommunityConfiguration } from "../services/hosted-community-runtime.ts";
import { createHostedEnrollmentClient } from "../packages/community-setup/hosted-enrollment-client.ts";
import { hostedFixture, lower } from "./fixtures/hosted-community-enrollment.ts";

// Exercise the packaged Worker, actual D1 migrations, signatures and Directory.
// Simulate only the private service here. The entrance suite exercises the TLS peer.
test("a private registration survives lost signing, controller rechecks and overlapping moves",
  t => exerciseRegistration(t, "moves"));
test("status recovers the first approval after private practice during a signing outage",
  t => exerciseRegistration(t, "practice"));
test("only the reviewed enrollment can claim a primary installation",
  t => exerciseRegistration(t, "competing"));

async function exerciseRegistration(t: TestContext, scenario: "moves" | "practice" | "competing") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "current", spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const route = { origin: "https://community.example", endpoint: "https://verifier.invalid/check",
    binding: "HNS_FIXTURE", serviceId: randomUUID() };
  const configuration = { ...trust, routes: [route] };
  const request = randomBytes(32), answer = randomBytes(32);
  const keys = { privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    routes: { HNS_FIXTURE: { requestKey: request.toString("hex"), answerKey: answer.toString("hex") } } };
  const observed = { ipv4: "192.0.2.10", ipv6: null, spkiSha256: randomBytes(32).toString("hex") };
  let reads = 0, fault = "", readSite: typeof fetch, wait: (() => Promise<void>) | undefined;
  async function check(req: WorkerRequest) {
    assert.equal(req.url, route.endpoint);
    const tag = req.headers.get("x-pirate-request")!;
    const input = new Uint8Array(await req.arrayBuffer());
    await verifyTag(new Uint8Array(request), tag, input);
    reads++;
    if (fault === "missing") return new WorkerResponse(null, { status: 503, headers: { "x-pirate-verifier": "hns_name_missing" } });
    const site = await readSite(JSON.parse(new TextDecoder().decode(input)).url);
    const bytes = Buffer.from(JSON.stringify({ observed }) + "\n" + await site.text());
    const mac = await authenticate(new Uint8Array(answer), bytes, tag);
    if (fault === "tamper") bytes[bytes.indexOf("192.0.2.10") + 9] = 49;
    if (wait) await wait();
    return new WorkerResponse(new Uint8Array(bytes), { headers: { "content-type": "application/json",
      "cache-control": "no-store", "x-pirate-answer": mac } });
  }
  const f = await hostedFixture({}, { packaged: true, primary: { configuration, keys: JSON.stringify(keys), check } });
  t.after(() => f.close());
  readSite = f.runtime.readInstallation!;
  const worker = f.worker!;
  if (scenario === "moves") {
    const pkg = worker.pkg;
    console.log("Primary package", pkg.profile.bundleSha256, pkg.profileHash, hashJson(pkg.profile.sourceHashes));
    assert.deepEqual(pkg.profile.configuration.primary, configuration);
    const profile = await worker.collectProfile(false);
    assert.equal(profile.exit, 0);
    assert.deepEqual(profile.resources.flatMap(r => r.secretNames), ["HOSTED_PRIMARY_KEYS"]);
    for (const routes of [[route, route], [route, { ...route, origin: "https://other.example/" }],
      [{ ...route, endpoint: "http://other.example/check" }], [{ ...route, binding: "DB" }],
      [{ ...route, serviceId: "bad" }]]) {
      assert.throws(() => hostedCommunityConfiguration({ ...pkg.profile.configuration,
        primary: { ...configuration, routes } }));
    }
  }

  const artifact = f.compiled.MockAccount!;
  const deploy = await f.wallet.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode });
  const controller = lower((await f.local.waitForTransactionReceipt({ hash: deploy })).contractAddress!);
  const init = await f.wallet.writeContract({ address: controller, abi: artifact.abi,
    functionName: "initialize", args: [f.accounts.controller.address] });
  await f.local.waitForTransactionReceipt({ hash: init });
  await f.mine();
  const site = await f.invite({ controller });
  const { registrationAuth, auth, e } = await f.prepare(site);
  const ids = { origin: route.origin, communityId: e.plan.profile.communityId,
    installationId: e.plan.profile.installationId, enrollmentId: e.id };
  const installation = { ...ids, ...observed, hostFingerprint: f.state.hostFingerprint,
    previousSequence: 0, routeHash: hashJson(route) };
  const reviewed = { ...configuration, installations: [installation] };
  const omitted = { ...configuration, routes: [{ ...route, origin: "https://other.example" }] };
  const status = () => f.post("/status", auth);
  const redeem = () => f.post("/redeem", registrationAuth);
  const body = (record: unknown) => verifyRecord(record as SignedRecord<Record<string, unknown>>, trust);
  if (scenario === "competing") {
    const listed = await f.prepare({ body: { ...site.body, inviteToken: null } });
    assert.equal(listed.e.plan.commitment, e.plan.commitment);
    assert.notEqual(listed.e.id, e.id);
    assert.equal(listed.e.inviteId, null);
    installation.enrollmentId = listed.e.id;
    await worker.restart({ primaryConfiguration: reviewed });
    assert.deepEqual(await redeem(), { status: 503, body: { error: "hns_verifier_unavailable" } });
    await t.test("refusing the invited ID leaves the installation and invite unused", async () => {
      const effects = await f.db.prepare(`SELECT
        (SELECT count(*) FROM hosted_enrollments) AS bindings,
        (SELECT count(*) FROM hosted_enrollments WHERE invite_id=?) AS consumed,
        (SELECT count(*) FROM hosted_invites WHERE id=? AND revoked=0) AS available,
        (SELECT count(*) FROM hosted_operations) AS operations,
        (SELECT count(*) FROM spending_reservations) AS reservations`).bind(site.id, site.id).first();
      assert.deepEqual({ ...effects, reads, direct: f.state.directReads, sent: f.state.sendCount },
        { bindings: 0, consumed: 0, available: 1, operations: 0, reservations: 0, reads: 0, direct: [], sent: 0 });
    });
    const claim = () => f.post("/redeem", listed.registrationAuth);
    const accepted = await claim();
    assert.equal(accepted.status, 200, JSON.stringify(accepted));
    assert.equal(body(accepted.body.primaryApproval).enrollmentId, listed.e.id);
    const count = reads;
    await f.mine();
    const settled = await f.post("/status", listed.auth);
    assert.deepEqual(settled.body.primaryApproval, accepted.body.primaryApproval);
    assert(Array.isArray(settled.body.operations));
    assert.deepEqual(settled.body.operations.map(op => [op.kind, op.state]), [["registration", "consumed"]]);
    assert.deepEqual(await claim(), settled);
    await worker.restart({ primaryConfiguration: configuration, primaryKeys: null });
    assert.deepEqual(await claim(), settled);
    assert.equal(reads, count);
    assert.equal(f.state.sendCount, 1);
    return;
  }

  async function preparePractice() {
    // Private practice changes exactly two fields. The controller account on
    // the disposable chain submits the same directory call as activation.
    const learning = f.compiled.LearningResultsV5!;
    const creation = await f.wallet.deployContract({ abi: learning.abi, bytecode: learning.bytecode,
      args: [f.directory, e.plan.profile.directoryCodeHash, ids.communityId] });
    const learningRecords = lower((await f.local.waitForTransactionReceipt({ hash: creation })).contractAddress!);
    const practice = { learningRecords, learningRecordsRuntimeHash: keccak256((await f.local.getCode({ address: learningRecords }))!) };
    const pinned = { ...reviewed, routes: [{ ...route, practice }] };
    const current = { ...e.plan.config, configurationRevision: 2, learningRecords };
    const publish = async (config: typeof current) => {
      const bytes = new TextEncoder().encode(canonical(config));
      const pin = await preparePin(bytes, "application/json");
      f.pins.set(pin.uri, bytes);
      const data = encodeFunctionData({ abi: directoryV3Abi, functionName: "configureHostedCommunity",
        args: [ids.communityId, BigInt(config.configurationRevision - 1), { controller, publisher: config.publisher,
          operatorPayments: config.operatorPayments, learningRecords, sha256Digest: pin.sha256, uri: pin.uri },
          hashText(config.app.origin)] });
      await f.rpc("anvil_impersonateAccount", [controller]);
      const hash = await f.rpc("eth_sendTransaction", [{ from: controller, to: f.directory, data, gas: "0x180000" }]) as Hex;
      await f.rpc("anvil_stopImpersonatingAccount", [controller]);
      assert.equal((await f.local.waitForTransactionReceipt({ hash })).status, "success");
      await f.mine();
    };
    await f.rpc("anvil_setBalance", [controller, "0x3635c9adc5dea00000"]);
    return { practice, pinned, current, publish };
  }

  if (scenario === "moves") {
    assert.equal((await status()).body.primaryApproval, undefined);
    await worker.restart({ primaryConfiguration: omitted });
    const client = createHostedEnrollmentClient(f.policy, (url, init) => worker.request(new URL(String(url)).pathname, init),
      undefined, async () => { throw Error("unexpected delivery"); });
    await t.test("Wizard primary selection requires a route before preparation", async () => {
      await assert.rejects(client.prepare(e.plan, site.secret), { code: "hns_verifier_unavailable" });
    });
    await t.test("dropping a prepared route cannot switch the installation to public HTTPS", async () => {
      const result = await redeem();
      assert.deepEqual({ status: result.status, direct: f.state.directReads, sent: f.state.sendCount },
        { status: 503, direct: [], sent: 0 });
      assert.deepEqual(result.body, { error: "hns_verifier_unavailable" });
    });
    const packageWith = (primary: object) => hostedCommunityConfiguration({ ...worker.pkg.profile.configuration, primary });
    assert.deepEqual(packageWith(reviewed).primary, reviewed);
    for (const bad of [
      { ...reviewed, routes: omitted.routes },
      { ...reviewed, routes: [{ ...route, serviceId: randomUUID() }] },
      { ...reviewed, installations: [installation, installation] },
    ]) assert.throws(() => packageWith(bad));
    for (const bad of [
      configuration,
      { ...reviewed, routes: omitted.routes },
      { ...reviewed, routes: [{ ...route, serviceId: randomUUID() }] },
      { ...reviewed, installations: [{ ...installation, enrollmentId: publicId() }] },
    ]) {
      await worker.restart({ primaryConfiguration: bad });
      assert.deepEqual(await redeem(), { status: 503, body: { error: "hns_verifier_unavailable" } });
    }
    assert.equal(reads, 0);
    await worker.restart({ primaryConfiguration: reviewed, primaryKeys: null });
    const prepared = await client.prepare(e.plan, site.secret);
    assert.equal(prepared.enrollmentId, e.id);
    await assert.rejects(client.redeem(prepared, auth.controllerSignature, registrationAuth.installationCommitment),
      { code: "hns_verifier_unavailable" });
    const unavailable = await redeem();
    assert.deepEqual(unavailable, { status: 503, body: { error: "hns_verifier_unavailable" } });
    assert.deepEqual(f.state.directReads, []);
    assert.equal(f.state.sendCount, 0);
    await worker.restart();
    observed.ipv4 = "192.0.2.99";
    assert.deepEqual(await redeem(), { status: 503, body: { error: "hns_primary_check_refused" } });
    assert.equal(f.state.sendCount, 0);
    observed.ipv4 = installation.ipv4;
    fault = "tamper";
    assert.equal((await redeem()).status, 503);
    assert.equal(f.state.sendCount, 0);
    fault = "";
    f.state.installationProofInvalid = true;
    assert.equal((await redeem()).status, 409);
    assert.equal(f.state.sendCount, 0);
    f.state.installationProofInvalid = false;
  }
  // A signing failure after a successful registration must not lose its commitment.
  const primaryKeys = JSON.stringify({ ...keys, privateKey: "missing" });
  await worker.restart({ primaryConfiguration: reviewed, primaryKeys });
  const sent = await redeem();
  assert.equal(sent.status, 200, JSON.stringify(sent));
  assert.equal(sent.body.primaryApproval, undefined);
  assert.equal(f.state.sendCount, 1);
  await f.mine();
  if (scenario === "practice") {
    const disarmed = { registrar: null, funder: null };
    const pending = async () => {
      const response = await status();
      assert.equal(response.status, 200, JSON.stringify(response));
      assert.equal(response.body.primaryApproval, undefined);
      return response.body.operations;
    };
    const registration = await pending();
    assert(Array.isArray(registration));
    assert.deepEqual(registration.map(op => [op.kind, op.state]), [["registration", "consumed"]]);
    const { pinned, current, publish } = await preparePractice();
    await worker.restart({ ...disarmed, primaryConfiguration: pinned, primaryKeys });
    await publish(current);
    Object.assign(site.config, current);
    assert.deepEqual(await pending(), registration);

    // Restoring signing cannot authorize an unreviewed target, an unrelated
    // edit, another host or a response without the publisher's proof.
    await worker.restart({ ...disarmed, primaryConfiguration: reviewed });
    await pending();
    await worker.restart({ ...disarmed, primaryConfiguration: pinned });
    Object.assign(site.config, e.plan.config);
    await pending();
    Object.assign(site.config, current);
    f.state.installationMismatch = true;
    await pending();
    f.state.installationMismatch = false;
    f.state.hostFingerprint = "2".repeat(64);
    await pending();
    f.state.hostFingerprint = registrationAuth.installationCommitment.hostFingerprint;
    f.state.installationProofInvalid = true;
    await pending();
    f.state.installationProofInvalid = false;

    const before = reads;
    const recovered = await status();
    assert.equal(recovered.status, 200, JSON.stringify(recovered));
    assert.deepEqual(recovered.body.operations, registration);
    assert.ok(recovered.body.primaryApproval, "missing first approval after practice");
    const first = body(recovered.body.primaryApproval);
    assert.deepEqual(first, { schema: "pirate.hns-primary-approval/1", ...ids, ...observed,
      issuedAt: first.issuedAt, hostFingerprint: registrationAuth.installationCommitment.hostFingerprint, sequence: 1 });
    assert(Number.isSafeInteger(first.issuedAt));
    assert.equal(reads, before + 1);
    await worker.restart({ ...disarmed, primaryKeys: null });
    assert.deepEqual(await status(), recovered);
    assert.equal(reads, before + 1);
    assert.deepEqual(f.state.directReads, []);
    assert.equal(f.state.sendCount, 1);
    return;
  }
  await worker.restart({ registrar: null, primaryConfiguration: omitted });
  const pendingReads = reads;
  assert.equal((await status()).body.primaryApproval, undefined);
  assert.equal(reads, pendingReads);
  assert.deepEqual(f.state.directReads, []);
  await worker.restart({ registrar: null, primaryConfiguration: reviewed });
  f.state.hostFingerprint = "2".repeat(64);
  assert.equal((await status()).body.primaryApproval, undefined);
  f.state.hostFingerprint = "1".repeat(64);
  const first = (await status()).body.primaryApproval;
  const signed = body(first);
  assert.deepEqual(signed, { schema: "pirate.hns-primary-approval/1", ...ids, ...observed,
    issuedAt: signed.issuedAt, hostFingerprint: f.state.hostFingerprint, sequence: 1 });
  assert(Number.isSafeInteger(signed.issuedAt));
  const before = reads;
  assert.deepEqual((await redeem()).body.primaryApproval, first);
  assert.equal(reads, before);

  const now = Math.floor(Date.now() / 1000);
  async function move(previousSequence: number, until = now + 30 * 86400, signer = f.accounts.controller) {
    const message = { ...ids, hostFingerprint: ("0x" + f.state.hostFingerprint) as `0x${string}`,
      previousSequence: String(previousSequence), nonce: publicId(), validUntil: String(until) };
    const controllerSignature = await signer.signTypedData({
      domain: { name: "Pirate Handshake Primary", version: "1", chainId: e.plan.profile.chainId, verifyingContract: f.directory },
      primaryType: "PrimaryRecheck", types: { PrimaryRecheck: [
        { name: "origin", type: "string" }, { name: "communityId", type: "bytes32" },
        { name: "installationId", type: "bytes32" }, { name: "enrollmentId", type: "bytes32" },
        { name: "hostFingerprint", type: "bytes32" }, { name: "previousSequence", type: "uint64" },
        { name: "nonce", type: "bytes32" }, { name: "validUntil", type: "uint64" },
      ] }, message: { ...message, previousSequence: BigInt(previousSequence), validUntil: BigInt(until) },
    });
    return { schema: "pirate.hns-primary-recheck/1", message, controllerSignature };
  }
  const recheck = (input: unknown) => f.post("/primary-recheck", input);
  const refused = async (input: unknown, reason: string) => {
    const response = await recheck(input);
    assert.equal(response.status, 409, JSON.stringify(response));
    assert.equal(response.body.error, "hns_primary_recheck_" + reason);
  };
  f.state.hostFingerprint = "2".repeat(64);
  const change = await move(1);
  await refused(await move(1, now - 1), "expired");
  await refused(await move(1, now + 91 * 86400), "expired");
  await refused({ ...change, ipv4: observed.ipv4 }, "unauthorized");
  await refused(await move(1, undefined, f.accounts.stranger), "unauthorized");
  assert.equal(reads, before);
  const destination = { ipv4: "192.0.2.11", spkiSha256: randomBytes(32).toString("hex") };
  const old = { ...observed };
  Object.assign(installation, destination, { previousSequence: 1, hostFingerprint: f.state.hostFingerprint });
  await worker.restart({ primaryConfiguration: reviewed });
  fault = "missing";
  const retry = await worker.request("/primary-recheck", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(change) });
  assert.equal(retry.status, 503);
  assert(Number(retry.headers.get("retry-after")) > 0);
  assert.deepEqual(await retry.json(), { error: "hns_primary_check_refused" });
  fault = "";
  for (const stale of [{ ...destination, ipv4: old.ipv4 }, { ...destination, spkiSha256: old.spkiSha256 }]) {
    Object.assign(observed, stale);
    assert.deepEqual(await recheck(change), { status: 503, body: { error: "hns_primary_check_refused" } });
    assert.deepEqual((await status()).body.primaryApproval, first);
  }
  Object.assign(observed, destination);
  const second = await recheck(change);
  assert.equal(second.status, 200, JSON.stringify(second));
  const moved = body(second.body.primaryApproval);
  assert.deepEqual(moved, { ...signed, ...observed, issuedAt: moved.issuedAt, sequence: 2, hostFingerprint: f.state.hostFingerprint });
  assert.deepEqual(second.body, { schema: "pirate.hns-primary-recheck-result/1", enrollmentId: e.id, primaryApproval: second.body.primaryApproval });

  const contenders = [await move(2), await move(2)];
  const beforeStale = reads;
  assert.deepEqual(await recheck(contenders[0]), { status: 503, body: { error: "hns_primary_check_refused" } });
  assert.deepEqual((await status()).body.primaryApproval, second.body.primaryApproval);
  assert.equal(reads - beforeStale, 0, "stale inventory must not call the private verifier");
  installation.previousSequence = 2;
  await worker.restart({ primaryConfiguration: reviewed });
  const gate = Promise.withResolvers<void>();
  let arrivals = 0;
  wait = async () => { if (++arrivals === 2) gate.resolve(); await gate.promise; };
  const timer = setTimeout(() => gate.resolve(), 4000);
  const replies = await Promise.all(contenders.map(recheck));
  clearTimeout(timer);
  assert.equal(arrivals, 2);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(replies.find(r => r.status === 409)!.body,
    { error: "hns_primary_recheck_outdated", newestSequence: 3 });
  const latest = replies.find(r => r.status === 200)!.body.primaryApproval;
  assert.equal(body(latest).sequence, 3);
  const count = reads;
  await worker.restart({ registrar: null, primaryConfiguration: omitted, primaryKeys: null });
  assert.deepEqual((await status()).body.primaryApproval, latest);
  assert.deepEqual(await recheck(change), second);
  assert.equal(reads, count);
  assert.equal(f.state.sendCount, 1);

  const { practice, pinned, current, publish } = await preparePractice();
  f.state.hostFingerprint = "3".repeat(64);
  Object.assign(installation, { previousSequence: 3, hostFingerprint: f.state.hostFingerprint,
    ipv4: "192.0.2.12", spkiSha256: randomBytes(32).toString("hex") });
  const next = await move(3);
  const snapshot = await f.rpc("evm_snapshot");
  await worker.restart({ primaryConfiguration: pinned });
  await publish({ ...current, app: { ...current.app, label: "Unrelated edit" } });
  await refused(next, "unauthorized");
  assert.equal(await f.rpc("evm_revert", [snapshot]), true);
  await publish(current);
  await worker.restart({ primaryConfiguration: reviewed });
  await refused(next, "unauthorized");
  await worker.restart({ primaryConfiguration: { ...reviewed, routes: [
    { ...route, practice: { ...practice, learningRecordsRuntimeHash: publicId() } },
  ] } });
  await refused(next, "unauthorized");
  assert.equal(reads, count);
  await worker.restart({ primaryConfiguration: pinned });
  const stale = await recheck(next);
  assert.deepEqual(stale, { status: 503, body: { error: "hns_primary_check_refused" } });
  Object.assign(site.config, current);
  observed.ipv4 = "192.0.2.12";
  observed.spkiSha256 = installation.spkiSha256;
  const fourth = await recheck(next);
  assert.equal(fourth.status, 200, JSON.stringify(fourth));
  const active = body(fourth.body.primaryApproval);
  assert.deepEqual(active, { ...signed, ...observed, issuedAt: active.issuedAt, sequence: 4, hostFingerprint: f.state.hostFingerprint });
  installation.previousSequence = 4;
  await worker.restart({ primaryConfiguration: pinned, primaryKeys: JSON.stringify({ routes: keys.routes }) });
  const withoutSigner = await recheck(await move(4));
  assert.deepEqual(withoutSigner, { status: 503, body: { error: "hns_primary_check_unavailable" } });
  const afterMove = reads;
  for (const primaryKeys of [null, "{"]) {
    await worker.restart({ primaryKeys });
    assert.deepEqual(await recheck(next), fourth);
    assert.deepEqual((await status()).body.primaryApproval, fourth.body.primaryApproval);
    const pending = await worker.request("/primary-recheck", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(await move(4)) });
    assert.equal(pending.status, 503);
    assert(Number(pending.headers.get("retry-after")) > 0);
    assert.deepEqual(await pending.json(), { error: "hns_primary_check_unavailable" });
  }
  assert.equal(reads, afterMove);
  assert.deepEqual(f.state.directReads, []);
  await worker.restart({ primaryConfiguration: { ...reviewed, routes: omitted.routes }, primaryKeys: null });
  const ordinary = await f.prepare(await f.invite({ origin: "https://ordinary.example" }));
  const registered = await f.post("/redeem", ordinary.registrationAuth);
  assert.equal(registered.status, 200, JSON.stringify(registered));
  assert(!("primaryApproval" in registered.body));
  await f.mine();
  const saved = await f.post("/status", ordinary.auth);
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert(!("primaryApproval" in saved.body));
  assert.deepEqual(f.state.directReads, ["https://ordinary.example"]);
  assert.equal(reads, afterMove);
  assert.equal(f.state.sendCount, 2);
  await worker.restart({ primaryConfiguration: pinned });
  await publish({ ...current, configurationRevision: 3 });
  await refused(await move(4), "unauthorized");
  assert.equal(reads, afterMove);
}
