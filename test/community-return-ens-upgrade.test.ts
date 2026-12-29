// A site-only update keeps the published page. Return must neither switch it
// silently nor strand it. A lost key, changed authority, missing copy, wrong
// target or uncertain write must never turn into permission to publish B.
import assert from "node:assert/strict";
import { cp, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { EnsMirrorRenewalTickResult } from "../apps/community-wizard/server/web2-ens-mirror.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { DATABASES, FILES } from "../deploy/linux/community-copy-files.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { copiedNames } from "../deploy/linux/community-return-names.ts";
import { canonicalPublicKeyIdentity, signRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { openInstalledCommunityEnsMirror } from "../deploy/linux/web2-ens-mirror.ts";
import { composeHost } from "../deploy/linux/web2-host-compose.ts";
import { hostEnsName } from "../deploy/linux/web2-host-ens-name.ts";
import { prepareHostEns } from "../deploy/linux/web2-host-ens-setup.ts";
import type { HostIdentities } from "../deploy/linux/web2-host-keys.ts";
import { permitHostReturn } from "../deploy/linux/web2-host-return.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { extractConfiguredMirrors } from "../deploy/linux/web2-state-preserving-upgrade.ts";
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
      admissionFile, canonicalIngress: { port: 443, caFile: at("ca") }, fetcher: provider.fetcher, clock: () => now,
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
  for (let round = 1; round <= 2; ++round) {
    const names = await copiedNames(opened);
    assert.deepEqual(names.ens?.ensKey, { label, ipns });
    assert.equal(names.ens?.publishedRootCid, a);
    const before = await readFile(copy("state/wizard/" + journal));
    for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys/ens", "setup/public"])
      await directory(at(path));
    await placeCommunityReturn({ opened, state, keys, setup, copySha256: String(round).repeat(64) });
    await rm(opened, { recursive: true });
    const page = await prepareHostEns({ installationId, hostname, communityId, ensName: names.ens!.ensName!,
      ensKey: names.ens!.ensKey, ensRpcUrl: names.ens!.ensRpcUrl, issuerDir, directory: at("keys/ens"),
      bootstrap: at("bootstrap.json"), release: release.body.root }, input => hostEnsName(input, async () => ({ kind: "ipns", ipns })));
    assert(page.state === "ready" && page.rootCid === b);
    const { admissionFile } = page;
    const { provision: config, ensMirror } = await composeHost({ services, identities, issuer, bootstrap: release.body, now: Date.now(),
      facts: { schema: "pirate.web2-host-facts/1", installationId, hostname, serviceUser: "pirate", features: [], returning: true,
        serverIpv4: "203.0.113.10", ports: { front: 8789, inner: 8790, upstream: 31443 }, units: { web: "web.service", agent: "agent.service" },
        containerName: "pirate-a", network: "n".repeat(64), daemonId: "ENGINE", containerConfig: { User: "1000:1000" },
        paths: { state, plans, keys, runtime: at("runtime"), issuer: issuerDir, signed: at("keys/signed"), systemd: "/etc/systemd/system",
          canonicalCa: at("ca"), caddy: at("caddy"), docker: at("docker"), dockerSocket: at("socket"), tools: release.body.root },
        ensMirrorAdmissionFile: admissionFile, ensMirrorRootCid: b, ensMirrorAdmissionSha256: hash(await readFile(admissionFile)) } });
    const { issuedAt, expiresAt } = config.bindingPolicyBody;
    assert(issuedAt !== undefined && expiresAt !== undefined);
    const policy = sign({ ...config.bindingPolicyBody, issuedAt, expiresAt });
    await put(at("keys/signed/binding-policy.json"), policy);
    await put(at("keys/signed/bootstrap.json"), release);
    await put(provision, config);
    await permitHostReturn({ state, plans, issuerDir, provision });
    assert.deepEqual(await readFile(saved), before);
    const reopen = (active?: string[]) => open(wizard, policy, admissionFile, active);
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
      const failures: [string, Buffer | null][] = [
        [join(old, "page/car/site.car"), null], [join(old, "admission.json"), null], [prior, null],
        [prior, changed({ ...priorBody, publisherCustody: { ...priorBody.publisherCustody!, generation: 3 } })],
        [prior, changed({ ...priorBody, graph: { ...priorBody.graph, durableScope: "0".repeat(64) } })],
        [join(dirname(admissionFile), "page/car/site.car"), Buffer.from("changed")],
        [saved, Buffer.from(JSON.stringify({ schema: "pirate.web2-ens-mirror-original/1", revision: 0,
          communityId: null, canonicalOrigin: null, ens: null, published: null, check: null }))],
        [saved, Buffer.from(JSON.stringify({ ...JSON.parse(before.toString()), publicationPin: "0".repeat(64) }))],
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
      // Reversed on 29 December 2026: this used to be refused above. Refusing it for good let the page expire
      // after one lost answer of a renewal. Now the next renewal makes it good, as on every other site.
      const startedAt = now - 60, unanswered = JSON.stringify({ ...JSON.parse(before.toString()), pendingWrite: { ipns, rootCid: a, startedAt } });
      await writeFile(saved, unanswered);
      provider.changeTarget();
      const moved = await reopen();
      assert.equal((await moved.setup.renewIfDue()).outcome, "failed", "the name shows something else");
      await assert.rejects(moved.publish(b), /write_unconfirmed/);
      await moved.close();
      assert.deepEqual([writes.length, provider.target()], [round, "/ipfs/" + third]);
      provider.importPage(a);
      provider.restore();
      provider.importPage(b);
      await writeFile(saved, unanswered);
      const repaired = await reopen();
      calls.length = 0;
      await assert.rejects(repaired.publish(b), /write_unconfirmed/);
      assert.equal(calls.length, 0, "Publish waits until that write is made good");
      assert.equal((await repaired.setup.renewIfDue()).outcome, "renewed");
      await repaired.close();
      assert.deepEqual(JSON.parse(await readFile(saved, "utf8")).pendingWrite, { ipns, rootCid: a, startedAt, refreshed: true });
      assert.deepEqual([writes.length, provider.target()], [round + 1, "/ipfs/" + a]);
      writes.pop();
      await writeFile(saved, before);
      calls.length = 0;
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
    await put(at(backend), { bindingPolicy: policy, ensMirrorAdmissionFile: admissionFile });
    await put(at(installation), { release });
    // A second copy takes only the files admitted by the copy inventory.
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
  assert.deepEqual(writes, [a, a, a].map(root => "/ipfs/" + root));
  const { ensMirrorAdmissionFile } = JSON.parse(await readFile(provision, "utf8"));
  const current = JSON.parse(await readFile(at("keys/signed/binding-policy.json"), "utf8"));
  const copied = await readFile(saved);
  const owner = await open(wizard, current, ensMirrorAdmissionFile);
  assert.equal((await owner.publish(b)).state, "published");
  await owner.close();
  now += 3 * 86400;
  const after = await open(wizard, current, ensMirrorAdmissionFile);
  after.start();
  assert.equal((await after.tick).outcome, "renewed");
  await after.close();
  assert.deepEqual(writes, [a, a, a, b, b].map(root => "/ipfs/" + root));
  assert(!calls.includes("key/gen"));
  provider.changeTarget();
  const conflict = await open(wizard, current, ensMirrorAdmissionFile);
  now += 3 * 86400;
  assert.equal((await conflict.setup.renewIfDue()).outcome, "skipped");
  await assert.rejects(conflict.publish(b), /write_unconfirmed/);
  await conflict.close();
  assert.equal(provider.target(), "/ipfs/" + third);
  assert.equal(writes.length, 5);

  // The same copy is placed again. This page names no server, so it is the same one on any server,
  // and the name already shows it. The journal is from before anybody ordered it.
  provider.restore();
  assert.equal(provider.target(), "/ipfs/" + b);
  const returned = at("state/returned"), aside = at("aside");
  const again = async () => { await writeFile(saved, copied); return open(wizard, current, ensMirrorAdmissionFile); };
  // A site that did not come back has no proof of the old page, whatever the name shows.
  await rename(returned, aside);
  const other = await again();
  assert.equal((await other.setup.renewIfDue()).outcome, "skipped");
  await assert.rejects(other.publish(b), /verify_published_admission/);
  const conflict2 = { ...JSON.parse(copied.toString()), targetConflict: true };
  await other.close();
  await writeFile(saved, JSON.stringify(conflict2));
  const held = await open(wizard, current, ensMirrorAdmissionFile);
  await held.refresh();
  await assert.rejects(held.publish(b), /write_unconfirmed/);
  await held.close();
  await rename(aside, returned);
  const placed = await again();
  assert.notEqual((await placed.setup.renewIfDue()).outcome, "renewed");
  assert.equal(writes.length, 5);
  await placed.refresh();
  assert.equal((await placed.publish(b)).state, "published");
  await placed.close();
  assert.deepEqual([writes.length, writes.at(-1), provider.target()], [6, "/ipfs/" + b, "/ipfs/" + b]);
});
