// A site-only update keeps the published page. Return must neither switch it
// silently nor strand it. A lost key, changed authority, missing copy, wrong
// target or uncertain write must never turn into permission to publish B.
import assert from "node:assert/strict";
import { cp, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { EnsMirrorRenewalTickResult } from "../apps/community-wizard/server/web2-ens-mirror.ts";
import { ensPageState } from "../apps/community-wizard/src/setup/ens-mirror-model.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { DATABASES, FILES } from "../deploy/linux/community-copy-files.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { copiedNames } from "../deploy/linux/community-return-names.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, signRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { openInstalledCommunityEnsMirror } from "../deploy/linux/web2-ens-mirror.ts";
import { composeHost } from "../deploy/linux/web2-host-compose.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import type { HostIdentities } from "../deploy/linux/web2-host-keys.ts";
import { permitHostReturn } from "../deploy/linux/web2-host-return.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { extractConfiguredMirrors } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { filebaseMissing } from "./fixtures/filebase-pin-ls.ts";
import { ipns, syntheticProvider } from "./fixtures/web2-ens-provider.ts";
import { h, hostServicesFixture } from "./fixtures/web2-host-setup.ts";
import { createInstalledBootEntry } from "./fixtures/web2-upgrade-boot-entry.ts";
import { createDisposableInstallationFixture, GEN2_SOURCE_HEAD, QUALIFIED_MIRROR_CID as a, runOperatorCli } from "./fixtures/web2-upgrade-installation.ts";

const ens = "community-test.eth", archive = "updated archive";
const cid = async (value: string) => CID.createV1(0x70, await sha256.digest(Buffer.from(value))).toString();
const directory = (path: string) => mkdir(path, { recursive: true, mode: 0o700 });
async function put(path: string, data: unknown) {
  await directory(dirname(path));
  await writeFile(path, data instanceof Uint8Array ? data : JSON.stringify(data), { mode: 0o600 });
}

test("installed ENS after a site-only update, two returns and one confirmed switch", async t => {
  const b = await cid(archive), third = await cid("outside");
  const f = await createDisposableInstallationFixture(t, { retainedEns: "return", gen2ExtraFiles: {
    "listener/inventory.json": JSON.stringify({ version: "2", sourceCommit: GEN2_SOURCE_HEAD }),
    "listener/pack-listener.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
      const arg = name => process.argv[process.argv.indexOf("--" + name) + 1];
      mkdirSync(arg("out-dir") + "/car", { recursive: true });
      writeFileSync(arg("out-dir") + "/car/site.car", "${archive}");
      console.log(JSON.stringify({ schema: "pirate.listener-pack/1", canonicalOrigin: arg("canonical-origin"),
        expectedCommunityId: arg("expected-community-id"), sourceCommit: arg("source-commit"),
        rootCid: "${b}", carSha256: "${hash(archive)}", releaseManifestSha256: "${"e".repeat(64)}" }));`,
  } });
  const { trust, signingKey, installationId, origin, originHost: hostname, gen2Bootstrap: release } = f;
  const { communityId, profile } = f.gen1OriginalPlanBody.draft.enrollment;
  const boot = await createInstalledBootEntry(f), label = "pirate-" + installationId;
  Object.assign(boot.gen1BackendConfigObj, {
    speech: { keyRef: "speech-vault-v1", keyGeneration: 1 }, ensMirrorAdmissionFile: f.ensMirrorAdmissionFile,
  });
  await boot.writeGen1BootEntry();
  const provider = syntheticProvider(a, third, label, true), { calls, writes, fault } = provider;
  // Interrupt after the installed writer has reserved the switch, or prevent
  // saving its success. Keep the durable reservation for the next process.
  let cut: "dispatch" | "save" | undefined;
  let reservation: Buffer | undefined, lostConfirmation: Buffer | undefined;
  let missingPin = "";
  const fetcher: typeof fetch = async (request, init) => {
    if (missingPin && request instanceof Request && request.url.endsWith("pin/ls?arg=" + missingPin))
      return filebaseMissing(missingPin);
    if (cut && (request instanceof Request ? request.url : String(request)).includes("name/publish")) {
      reservation = await readFile(saved);
      if (cut === "dispatch") throw new Error("stopped before dispatch");
      await writeFile(saved, Buffer.concat([reservation, Buffer.from(" ")]));
    }
    return provider.fetcher(request, init);
  };
  const at = (path: string) => join(f.root, "back", path);
  const own = await processIdentity(process.pid);
  assert(own);
  let count = 0, now = 1_800_000_000, connected = true;
  async function open(wizard: string, policy: SignedRecord<Web2RuntimeBindingPolicy>, admissionFile: string,
    active = extractConfiguredMirrors(policy.body.graph)) {
    const phase = "mirror-" + ++count, control = join(f.root, phase);
    await directory(control);
    const lease = await acquireOperation(control, phase, installationId, {}, own!.pidNamespace);
    const tick = Promise.withResolvers<EnsMirrorRenewalTickResult>();
    const site = await openInstalledCommunityEnsMirror(wizard, { policy, trust, lease }, {
      admissionFile, canonicalIngress: { port: 443, caFile: at("ca") }, fetcher, clock: () => now,
      renewal: { onTick: tick.resolve },
      clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
        canonicalOrigin: origin, communityId, mirrors: active }),
    }, {
      status: async () => connected ? { generation: 1, savedAt: now, check: { checkedAt: now },
        observation: { outcome: "ok", checkedAt: now } } : null,
      async useToken(use) { assert(connected); return use("synthetic-token"); },
    });
    assert(site);
    const selection = { communityId, origin };
    return { ...site, tick: tick.promise, publish: (root: string, confirmPublish = true) => site.setup.act("ens-publish", {
      expectedEns: ens, expectedRootCid: root, expectedCarSha256: hash(root === a ? "invented archive" : archive), confirmPublish,
    }, selection), refresh: () => site.setup.act("ens-refresh", {}, selection), read: () => site.setup.read(selection) };
  }

  const first = await open(boot.gen1BackendConfigObj.wizardDirectory, f.priorPolicy, f.ensMirrorAdmissionFile!);
  assert.equal((await first.publish(a)).state, "published");
  await first.close();
  const journal = "ens-mirror/web2-ens-mirror-original.json";
  const oldJournal = join(boot.gen1BackendConfigObj.wizardDirectory, journal);
  const original = await readFile(oldJournal);
  assert(JSON.parse(original.toString()).publicationPin);
  const upgraded = await runOperatorCli(await f.writeCliConfig({ serviceConfigurationFile: boot.serviceConfigPath }), "upgrade");
  assert.equal(upgraded.exitCode, 0, upgraded.stderr);
  assert.deepEqual(JSON.parse(await readFile(boot.backendConfigPath, "utf8")).bindingPolicy, f.successorPolicy);
  assert.deepEqual(await readFile(oldJournal), original);
  assert.deepEqual(writes, ["/ipfs/" + a]);
  assert.equal(calls.filter(call => call === "key/gen").length, 1);
  calls.length = 0;
  provider.importPage(b);

  // Stage the subset of the opened copy used by placement and the permit.
  const opened = join(f.root, "opened"), copy = (path: string) => join(opened, path);
  const issuer = { schema: "pirate.web2-host-issuer-public/1", trust, issuerDigest: canonicalPublicKeyIdentity(trust) };
  const publisher = f.priorPolicy.body.publisherCustody!.publisher;
  const identities: HostIdentities = { schema: "pirate.web2-host-identities/1", hostname, communityId,
    communityKey: profile.communityKey, durableScope: f.durableScope, rewardsProgramId: h("a"),
    addresses: { publisher, operator: publisher, "live-feed": publisher }, swarmTokenSha256: hash("token"), upstreamCaSha256: hash("ca") };
  await put(copy("setup/public/identities.json"), identities);
  await put(copy("keys/issuer/issuer-public.json"), issuer);
  await put(copy("keys/issuer/issuer-ed25519.pkcs8.der"), signingKey);
  await cp(join(f.root, "keys/ens"), copy("keys/ens"), { recursive: true });
  const backend = "state/service/service-secrets/backend.json", installation = "state/service/web2-local-installation.json";
  await put(copy(backend), await readFile(boot.backendConfigPath));
  await put(copy(installation), await readFile(boot.serviceConfigPath));
  await put(copy("state/wizard/" + journal), original);
  await put(copy("state/wizard/web2-wizard-original.json"), { schema: "pirate.web2-wizard-original/1", revision: 1,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] } });
  await directory(copy("state/data/db"));
  const db = new DatabaseSync(copy("state/data/db/community.sqlite"));
  db.exec("CREATE TABLE application_identity(id INTEGER); CREATE TABLE native_application_original(singleton INTEGER,original_digest TEXT,original_json TEXT)");
  db.prepare("INSERT INTO native_application_original VALUES(1,?,?)").run("d".repeat(64),
    JSON.stringify({ record: { body: { draft: { enrollment: { communityId } } } } }));
  db.close();
  const state = at("state"), keys = at("keys"), setup = at("setup"), wizard = at("state/wizard");
  const issuerDir = at("keys/issuer"), plans = at("state/plans"), provision = at("provision.json");
  const saved = join(wizard, journal), sign = (body: Web2RuntimeBindingPolicy) => signRecord(body, trust, signingKey);
  const services = await hostServicesFixture(communityId, []);
  for (const name of ["ca", "docker", "caddy"]) await put(at(name), name);
  await put(at("bootstrap.json"), release.body);
  async function copyAgain(policy: SignedRecord<Web2RuntimeBindingPolicy>, admissionFile: string) {
    await put(at(backend), { bindingPolicy: policy, ensMirrorAdmissionFile: admissionFile });
    await put(at(installation), { release });
    await directory(opened);
    for (const root of ["keys", "state", "setup"] as const) {
      const inventory = root === "state" ? [...DATABASES, ...FILES.state] : FILES[root];
      await cp(at(root), copy(root), { recursive: true, filter: async path =>
        (await lstat(path)).isDirectory() || inventory.some(pattern => pattern.test(relative(at(root), path))) });
      await rm(at(root), { recursive: true });
    }
    assert(!calls.includes("key/gen"));
    calls.length = 0;
  }
  async function bringBack(round: number, source: string, destination: string) {
    const names = await copiedNames(opened);
    assert.deepEqual(names.ens?.ensKey, { label, ipns });
    assert.equal(names.ens?.publishedRootCid, source);
    const before = await readFile(copy("state/wizard/" + journal));
    for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys/ens", "setup/public"])
      await directory(at(path));
    await placeCommunityReturn({ opened, state, keys, setup, copySha256: String(round).repeat(64) });
    await rm(opened, { recursive: true });
    const page = await prepareHostEns({ installationId, hostname, communityId, ensName: names.ens!.ensName!,
      ensKey: names.ens!.ensKey, ensRpcUrl: names.ens!.ensRpcUrl, issuerDir, directory: at("keys/ens"),
      bootstrap: at("bootstrap.json"), release: release.body.root }, input => hostEnsName(input, async () => ({ kind: "ipns", ipns })));
    assert(page.state === "ready" && page.rootCid === destination);
    const { admissionFile } = page;
    const { provision: config, ensMirror } = await composeHost({ services, identities, issuer, bootstrap: release.body, now: Date.now(),
      facts: { schema: "pirate.web2-host-facts/1", installationId, hostname, serviceUser: "pirate", features: [], returning: true,
        serverIpv4: "203.0.113.10", ports: { front: 8789, inner: 8790, upstream: 31443 }, units: { web: "web.service", agent: "agent.service" },
        containerName: "pirate-a", network: "n".repeat(64), daemonId: "ENGINE", containerConfig: { User: "1000:1000" },
        paths: { state, plans, keys, runtime: at("runtime"), issuer: issuerDir, signed: at("keys/signed"), systemd: "/etc/systemd/system",
          canonicalCa: at("ca"), caddy: at("caddy"), docker: at("docker"), dockerSocket: at("socket"), tools: release.body.root },
        ensMirrorAdmissionFile: admissionFile, ensMirrorRootCid: destination, ensMirrorAdmissionSha256: hash(await readFile(admissionFile)) } });
    const { issuedAt, expiresAt } = config.bindingPolicyBody;
    assert(issuedAt !== undefined && expiresAt !== undefined);
    const policy = sign({ ...config.bindingPolicyBody, issuedAt, expiresAt });
    await put(at("keys/signed/binding-policy.json"), policy);
    await put(at("keys/signed/bootstrap.json"), release);
    await put(provision, config);
    await permitHostReturn({ state, plans, issuerDir, provision });
    assert.deepEqual(await readFile(saved), before);
    const reopen = (active?: string[]) => open(wizard, policy, admissionFile, active);
    return { policy, admissionFile, before, reopen, ensMirror };
  }
  for (let round = 1; round <= 2; ++round) {
    const { policy, admissionFile, before, reopen, ensMirror } = await bringBack(round, a, b);
    now += 3 * 86400;
    connected = false;
    const site = await reopen();
    assert.equal((await site.read()).storageReady, false);
    connected = true;
    assert.deepEqual(await site.refresh(), { action: "ens-refresh", state: "refreshed", storageReady: true });
    await site.close();
    assert.equal(calls.length, 0);
    assert.deepEqual(extractConfiguredMirrors(policy.body.graph).sort(), [a, b].sort());

    assert.equal(ensMirror?.returnedRootCid, a);

    if (round === 1) {
      // Leave the original signed absolute path readable. It cannot substitute for the copy.
      const old = at("state/returned/keys/ens/1234567890abcdef"), prior = at("state/returned/" + backend);
      const changed = (body: Web2RuntimeBindingPolicy) => Buffer.from(JSON.stringify({
        bindingPolicy: sign(body), ensMirrorAdmissionFile: f.ensMirrorAdmissionFile }));
      const priorBody = f.successorPolicy.body;
      const mismatched = JSON.parse(before.toString());
      mismatched.published.sourceCommit = GEN2_SOURCE_HEAD;
      const failures: [string, Buffer | null][] = [
        [saved, Buffer.from(JSON.stringify(mismatched))],
        [join(old, "page/car/site.car"), null], [join(old, "admission.json"), null], [prior, null],
        [prior, changed({ ...priorBody, publisherCustody: { ...priorBody.publisherCustody!, generation: 3 } })],
        [prior, changed({ ...priorBody, graph: { ...priorBody.graph, durableScope: "0".repeat(64) } })],
        [join(dirname(admissionFile), "page/car/site.car"), Buffer.from("changed")],
        [saved, Buffer.from(JSON.stringify({ schema: "pirate.web2-ens-mirror-original/1", revision: 0,
          communityId: null, canonicalOrigin: null, ens: null, published: null, check: null }))],
        [saved, Buffer.from(JSON.stringify({ ...JSON.parse(before.toString()), publicationPin: "0".repeat(64) }))],
        [saved, Buffer.from(JSON.stringify({ ...JSON.parse(before.toString()), pendingWrite: { ipns, rootCid: a, startedAt: now } }))],
      ];
      for (const [file, replacement] of failures) {
        const bytes = await readFile(file);
        if (replacement) await writeFile(file, replacement);
        else await rm(file);
        const held = await readFile(saved), refused = await reopen();
        assert.equal((await refused.setup.renewIfDue()).outcome, "skipped", file);
        await assert.rejects(refused.publish(b), /verify_published_admission|write_unconfirmed/);
        await refused.close();
        assert.deepEqual(await readFile(saved), held);
        assert.equal(calls.length, 0);
        await writeFile(file, bytes, { mode: 0o600 });
      }
      // A stale readback cannot override the signed list on restart.
      const graph = structuredClone(policy.body.graph);
      graph.applicationBindings.find(entry => entry.name === "COMMUNITY_MIRRORS_JSON")!.text = JSON.stringify([b]);
      const omitted = await open(wizard, sign({ ...policy.body, graph }), admissionFile, [a, b]);
      assert.equal((await omitted.setup.renewIfDue()).outcome, "skipped");
      await assert.rejects(omitted.publish(b), /verify_published_admission/);
      await omitted.close();
      const unlisted = await reopen([b]);
      assert.equal((await unlisted.setup.renewIfDue()).outcome, "skipped");
      await assert.rejects(unlisted.publish(b), /list_both_pages/);
      await unlisted.close();
      assert.deepEqual(await readFile(saved), before);
      fault.missingKey = true;
      const missing = await reopen();
      assert.deepEqual(await missing.publish(b), { action: "ens-publish", state: "unavailable", errorCode: "ens_mirror_ipns_key_missing" });
      await missing.close();
      assert.deepEqual([...calls], ["key/list"]);
      assert.deepEqual(await readFile(saved), before);
      fault.missingKey = false;
      // The lost machine is no longer available for the successful switch.
      await rm(dirname(f.ensMirrorAdmissionFile!), { recursive: true });
    }
    const restarted = await reopen();
    await assert.rejects(restarted.publish(b, false), /confirmation_required/);
    restarted.start();
    assert.equal((await restarted.tick).outcome, "renewed");
    await restarted.close();
    assert.equal(provider.target(), "/ipfs/" + a);
    assert.equal(JSON.parse((await readFile(saved)).toString()).publicationPin, JSON.parse(before.toString()).publicationPin);
    if (round === 2) break;
    await copyAgain(policy, admissionFile);
  }
  assert.deepEqual(writes, [a, a, a].map(root => "/ipfs/" + root));
  const { ensMirrorAdmissionFile } = JSON.parse(await readFile(provision, "utf8"));
  const current = JSON.parse(await readFile(at("keys/signed/binding-policy.json"), "utf8"));
  const reopen = () => open(wizard, current, ensMirrorAdmissionFile);
  const waiting = await readFile(saved);
  const owner = await reopen();
  assert.equal((await owner.publish(b)).state, "published");
  await owner.close();
  now += 3 * 86400;
  const after = await open(wizard, current, ensMirrorAdmissionFile);
  after.start();
  assert.equal((await after.tick).outcome, "renewed");
  await after.close();
  assert.deepEqual(writes, [a, a, a, b, b].map(root => "/ipfs/" + root));
  assert(!calls.includes("key/gen"));
  const settled = await readFile(saved);
  provider.changeTarget();
  const conflict = await reopen();
  now += 3 * 86400;
  assert.equal((await conflict.setup.renewIfDue()).outcome, "skipped");
  await assert.rejects(conflict.publish(b), /write_unconfirmed/);
  await conflict.close();
  assert.equal(provider.target(), "/ipfs/" + third);
  assert.equal(writes.length, 5);

  await t.test("a third target goes away after a confirmed switch", async () => {
    provider.restore();
    const retry = await reopen();
    await retry.refresh();
    assert.equal((await retry.read()).targetIssue, "destination");
    assert.equal((await retry.publish(b)).state, "published");
    await retry.close();
    assert.equal(writes.length, 6);
  });
  await t.test("the owner can retry a lost confirmation reply after a settled switch", async () => {
    const count = writes.length;
    provider.changeTarget();
    const held = await reopen();
    assert.equal((await held.read()).targetIssue, "other");
    await held.close();
    provider.restore();
    const attempt = await reopen();
    await attempt.refresh();
    assert.equal((await attempt.read()).targetIssue, "destination");
    provider.dropReply();
    await assert.rejects(attempt.publish(b), /write_unconfirmed/);
    await attempt.close();
    assert.deepEqual(writes.slice(count), ["/ipfs/" + b]);
    const pending = await readFile(saved);
    lostConfirmation = pending;
    const file = at("state/returned/state/returned/keys/ens/1234567890abcdef/page/car/site.car");
    const car = await readFile(file);
    await rm(file);
    const missing = await reopen();
    await assert.rejects(missing.publish(b), /verify_published_admission/);
    await missing.close();
    assert.deepEqual(await readFile(saved), pending);
    await put(file, car);
    const retry = await reopen();
    await retry.refresh();
    assert.equal((await retry.read()).targetIssue, "destination");
    assert.equal((await retry.setup.renewIfDue()).outcome, "skipped");
    assert.equal((await retry.publish(b)).state, "published");
    await retry.close();
    assert.deepEqual(writes.slice(count), [b, b].map(root => "/ipfs/" + root));
    const confirmed = JSON.parse(await readFile(saved, "utf8"));
    assert.deepEqual(confirmed.transition, JSON.parse(settled.toString()).transition);
    assert.equal(confirmed.published.ipns, ipns);
    assert(!calls.includes("key/gen"));
  });
  await t.test("confirm the restored source before renewal and the first switch", async () => {
    await writeFile(saved, waiting);
    const count = writes.length, source = JSON.parse(waiting.toString());
    provider.changeTarget();
    const held = await reopen();
    assert.equal((await held.setup.renewIfDue()).outcome, "failed");
    await assert.rejects(held.publish(b), /write_unconfirmed/);
    await held.close();
    provider.importPage(a);
    provider.restore();
    provider.importPage(b);
    const retry = await reopen();
    await retry.refresh();
    const view = await retry.read();
    assert.equal(view.targetIssue, "prior-update");
    const input = ensPageState(view)?.publishInput;
    assert(input && input.expectedRootCid === a && input.expectedWaitingRootCid === b);
    const confirm = () => retry.setup.act("ens-publish", { ...input }, { communityId, origin });
    assert.equal((await retry.setup.renewIfDue()).outcome, "skipped");
    provider.changeTarget();
    await assert.rejects(confirm(), /write_unconfirmed/);
    provider.importPage(a);
    provider.restore();
    provider.importPage(b);
    assert.equal((await confirm()).state, "confirmed");
    const confirmed = JSON.parse(await readFile(saved, "utf8"));
    assert.deepEqual(confirmed.published, source.published);
    assert.equal(confirmed.publicationPin, source.publicationPin);
    assert.equal(writes.length, count);
    await retry.close();
    now += 86400;
    const due = await reopen();
    assert.equal((await due.setup.renewIfDue()).outcome, "renewed");
    assert.equal((await due.publish(b)).state, "published");
    await due.close();
    assert.deepEqual(writes.slice(count), [a, b].map(root => "/ipfs/" + root));
    assert(!calls.includes("key/gen"));
  });
  for (const mode of ["renewal", "dispatch", "unapplied", "applied", "save"] as const) {
    await t.test("installed retry after " + mode, async () => {
      await writeFile(saved, waiting);
      provider.importPage(a);
      provider.restore();
      provider.importPage(b);
      writes.length = 0;
      const attempt = await reopen();
      if (mode === "renewal") {
        provider.dropReply();
        assert.equal((await attempt.setup.renewIfDue()).outcome, "failed");
        await assert.rejects(attempt.publish(b), /write_unconfirmed/);
        await attempt.close();
        now += 86400;
        const due = await reopen();
        assert.equal((await due.setup.renewIfDue()).outcome, "renewed");
        await due.close();
        assert.deepEqual(writes, ["/ipfs/" + a, "/ipfs/" + a]);
      } else {
        if (mode === "dispatch" || mode === "save") cut = mode;
        else provider.dropReply(mode === "applied");
        await assert.rejects(attempt.publish(b), /write_unconfirmed/);
        await attempt.close();
        if (cut) {
          assert(reservation);
          await writeFile(saved, reservation);
          cut = undefined;
        }
        const check = await reopen();
        await check.refresh();
        assert.equal((await check.read()).targetIssue, mode === "applied" || mode === "save" ? "destination" : "previous");
        assert.equal((await check.setup.renewIfDue()).outcome, "skipped");
        assert.equal(writes.length, mode === "dispatch" ? 0 : 1);
        provider.changeTarget();
        await check.refresh();
        assert.equal((await check.read()).targetIssue, "other");
        await assert.rejects(check.publish(b), /write_unconfirmed/);
        await check.close();
        provider.restore();
      }
      const retry = await reopen(), count = writes.length;
      await retry.refresh();
      assert.equal((await retry.publish(b)).state, "published");
      await retry.close();
      assert.equal(writes.length, count + 1);
      assert.equal(writes.at(-1), "/ipfs/" + b);
      assert(!calls.includes("key/gen"));
    });
  }
  await t.test("a settled switch survives a later release and return", async () => {
    await writeFile(saved, settled);
    provider.restore();
    const c = await cid("later archive"), packer = "listener/pack-listener.mjs";
    const path = join(release.body.root, packer);
    const packed = (await readFile(path, "utf8")).replace(b, c).replace(archive, "later archive")
      .replace(hash(archive), hash("later archive"));
    await writeFile(path, packed);
    const files = { ...release.body.files, [packer]: hash(packed) };
    const artifactDigest = "0x" + canonicalDigest(files);
    Object.assign(release, signRecord({ ...release.body, files, artifactDigest, sourceHead: "c".repeat(40) }, trust, signingKey));
    await put(at("bootstrap.json"), release.body);
    await copyAgain(sign({ ...current.body, bootstrapArtifactDigest: artifactDigest }), ensMirrorAdmissionFile);
    const later = await bringBack(3, b, c);
    assert.equal(later.ensMirror?.returnedRootCid, b);
    provider.importPage(c);
    const count = writes.length, source = JSON.parse(settled.toString());
    assert.deepEqual(extractConfiguredMirrors(later.policy.body.graph).sort(), [b, c].sort());
    const publishC = (site: Awaited<ReturnType<typeof open>>) => site.setup.act("ens-publish", {
      expectedRootCid: c, expectedCarSha256: hash("later archive"), expectedEns: ens, confirmPublish: true,
    }, { communityId, origin });
    now += 3 * 86400;
    provider.changeTarget();
    const outside = await later.reopen();
    assert.equal((await outside.read()).targetIssue, "other");
    await outside.close();
    const held = await later.reopen();
    assert.equal((await held.setup.renewIfDue()).outcome, "skipped");
    await assert.rejects(publishC(held), /write_unconfirmed/);
    await held.close();
    const observed = await readFile(saved);
    provider.importPage(b);
    provider.restore();
    provider.importPage(c);
    const restored = await later.reopen();
    const view = await restored.read();
    assert.equal(view.targetIssue, "prior-update");
    const input = ensPageState(view)?.publishInput;
    assert(input && input.expectedRootCid === b && input.expectedWaitingRootCid === c);
    const confirm = (site: typeof restored) => site.setup.act("ens-publish", { ...input }, { communityId, origin });
    assert.equal((await restored.setup.renewIfDue()).outcome, "skipped");
    await assert.rejects(publishC(restored), /write_unconfirmed/);
    await restored.close();

    // A matching target cannot settle a possible write or prove a different pin.
    const ambiguous = JSON.parse(observed.toString()), wrong = JSON.parse(observed.toString());
    delete ambiguous.transition.observedOnly;
    wrong.publicationPin = wrong.transition.toPin = "0".repeat(64);
    assert(lostConfirmation);
    for (const bytes of [lostConfirmation, Buffer.from(JSON.stringify(ambiguous)), Buffer.from(JSON.stringify(wrong))]) {
      await writeFile(saved, bytes);
      const refused = await later.reopen();
      assert.equal((await refused.setup.renewIfDue()).outcome, "skipped");
      await assert.rejects(confirm(refused), /write_unconfirmed/);
      await assert.rejects(publishC(refused), /write_unconfirmed/);
      await refused.close();
      assert.deepEqual(await readFile(saved), bytes);
    }
    await writeFile(saved, observed);
    for (const listing of [[b], [c]]) {
      const unlisted = await later.reopen(listing);
      await assert.rejects(confirm(unlisted), /list_both_pages/);
      await unlisted.close();
    }
    const owner = await later.reopen();
    const prior = at("state/returned/" + relative(at(""), dirname(ensMirrorAdmissionFile)));
    for (const file of [join(prior, "page/car/site.car"), join(dirname(later.admissionFile), "page/car/site.car"),
      at("state/returned/" + backend)]) {
      const bytes = await readFile(file);
      await writeFile(file, "changed");
      await assert.rejects(confirm(owner), /write_unconfirmed/);
      await writeFile(file, bytes);
    }
    missingPin = b;
    await assert.rejects(confirm(owner), /write_unconfirmed/);
    missingPin = "";
    fault.missingKey = true;
    await assert.rejects(confirm(owner), /write_unconfirmed/);
    fault.missingKey = false;
    provider.changeTarget();
    await assert.rejects(confirm(owner), /write_unconfirmed/);
    provider.importPage(b);
    provider.restore();
    provider.importPage(c);
    assert.deepEqual(await readFile(saved), observed);
    assert.equal((await confirm(owner)).state, "confirmed");
    await owner.close();
    const confirmed = JSON.parse(await readFile(saved, "utf8"));
    assert.deepEqual(confirmed.published, source.published);
    assert.deepEqual(confirmed.renewal, source.renewal);
    assert.deepEqual(confirmed.transition, source.transition);
    assert.equal(confirmed.publicationPin, source.publicationPin);
    assert.equal(writes.length, count);

    const active = await later.reopen();
    assert.equal((await active.setup.renewIfDue()).outcome, "renewed");
    assert.equal(provider.target(), "/ipfs/" + b);
    assert.equal((await publishC(active)).state, "published");
    await active.close();
    assert.equal(provider.target(), "/ipfs/" + c);
    assert.deepEqual(writes.slice(count), [b, c].map(root => "/ipfs/" + root));
    assert(!calls.includes("key/gen"));
  });
});
