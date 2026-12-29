// The .eth page for phones names one server address, so every return needs a new page and
// the proof of the old one. Without that proof nobody can publish, and the old page expires.
// Ways to fail: an earlier switch that is long finished; an upgrade before the owner's Publish;
// a page approved in an upgrade and not published when the server is lost; or, the other way
// round, a switch that nobody confirmed passes for a finished one. The answer to Publish can be
// lost, or the name can show the old page once more: then no press works and the page expires, or
// the old page is written over the new one.
// The registrar, the name lookup, Filebase and the packer are stand-ins. An upgrade is what it signs.
import assert from "node:assert/strict";
import { cp, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import "./fixtures/primary-service-key.ts";
import type { SignedRecord } from "../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { standInMember } from "./fixtures/stand-in-member.ts";
import { ipns, syntheticProvider } from "./fixtures/web2-ens-provider.ts";

const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { savedEnsMirror } = await import("../apps/community-wizard/server/web2-ens-mirror.ts");
const { ensRenewalAlert } = await import("../apps/community-wizard/src/setup/ens-mirror-model.ts");
const { receiptMember } = await import("../apps/community-wizard/server/web2-ens-mirror-admission.ts");
const { acquireOperation, hash, processIdentity } = await import("../deploy/linux/backend-state.ts");
const { DATABASES, FILES } = await import("../deploy/linux/community-copy-files.ts");
const { placeCommunityReturn } = await import("../deploy/linux/community-return-files.ts");
const { copiedNames, returnedEnsSource } = await import("../deploy/linux/community-return-names.ts");
const { canonicalDigest } = await import("../deploy/linux/installed-records.ts");
const { openInstalledCommunityEnsMirror } = await import("../deploy/linux/web2-ens-mirror.ts");
const { hostEnsName } = await import("../deploy/linux/web2-host-ens-name.ts");
const { prepareNextMember } = await import("../deploy/linux/web2-host-member.ts");
const { extractConfiguredMirrors } = await import("../deploy/linux/web2-state-preserving-upgrade.ts");
const { reviewEnsPageChange } = await import("../deploy/linux/web2-upgrade-names.ts");

const directory = (path: string) => mkdir(path, { recursive: true, mode: 0o700 });
const journal = "state/wizard/ens-mirror/web2-ens-mirror-original.json";

async function phoneSites(t: TestContext, begin = true) {
  const f = await closedCopy(t, false, true), { trust } = f.fresh.issuer, { communityId } = f.original;
  const { installationId, origin } = f.policy, { opened, hostname } = f.request, base = dirname(opened);
  const facts = f.fresh.facts, own = await processIdentity(process.pid);
  assert(own && facts.ensMirrorRootCid && facts.ensMirrorAdmissionFile);
  const provider = syntheticProvider(facts.ensMirrorRootCid, facts.ensMirrorRootCid, "pirate-" + installationId, true);
  let count = 0, now = 1_800_000_000;
  const first = { root: opened, policy: f.policy as Web2RuntimeBindingPolicy, admissionFile: facts.ensMirrorAdmissionFile,
    rootCid: facts.ensMirrorRootCid, release: f.bootstrap, releaseFile: f.bootstrapFile };
  type Site = typeof first;
  const listing = (policy: Web2RuntimeBindingPolicy, mirrors: string[]) => ({ ...policy.graph, applicationBindings: [
    ...policy.graph.applicationBindings.filter(row => row.name !== "COMMUNITY_MIRRORS_JSON"),
    { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(mirrors) }] });
  const member = async (file: string) => receiptMember(JSON.parse(await readFile(file, "utf8")).body.receipt)!;

  async function page(site: Pick<Site, "root" | "release" | "releaseFile">, from: string, returned?: { state: string; serverIpv4: string }) {
    const names = (await copiedNames(from)).ens!;
    const made = await prepareNextMember({ installationId, hostname, communityId, ensName: names.ensName!, ensKey: names.ensKey,
      ensRpcUrl: names.ensRpcUrl, release: site.release.root, bootstrap: site.releaseFile, issuerDir: join(site.root, "keys/issuer"),
      directory: join(site.root, "keys/ens") }, { previous: names.member, ...(returned && { returned }) },
      request => hostEnsName(request, async () => ({ kind: "ipns", ipns })));
    assert(made.state === "ready");
    return { admissionFile: made.admissionFile, rootCid: made.rootCid, sha256: hash(await readFile(made.admissionFile)) };
  }
  async function installed(site: Site) {
    await f.put(join(site.root, "state/service/service-secrets/backend.json"),
      { bindingPolicy: f.sign(site.policy), ensMirrorAdmissionFile: site.admissionFile });
    await f.put(join(site.root, "state/service/web2-local-installation.json"), { release: f.sign(site.release) });
    return site;
  }
  /** What an upgrade signs. The files that the return signed in `keys/signed` stay as they are. */
  async function upgrade(site: Site, letter: string, newPage: boolean): Promise<Site> {
    const root = join(base, "release-" + letter), sourceHead = letter.repeat(40), pack = await standInMember(root, sourceHead);
    const files = { ...site.release.files, "member/inventory.json": pack.inventorySha256, "member/pack-member.mjs": pack.packerSha256 };
    const release = { ...site.release, root, sourceHead, files, sourceDigest: "0x" + letter.repeat(64),
      artifactDigest: "0x" + canonicalDigest(files) } as Site["release"];
    const releaseFile = join(base, "bootstrap-" + letter + ".json");
    await f.put(releaseFile, release);
    const policy = { ...site.policy, generation: site.policy.generation + 1,
      bootstrapArtifactDigest: release.artifactDigest, bootstrapSourceDigest: release.sourceDigest };
    if (!newPage) return installed({ ...site, policy, release, releaseFile });
    const next = await page({ root: site.root, release, releaseFile }, site.root);
    const { change, mirrors } = await reviewEnsPageChange({ trust, prior: site.policy, wizardDirectory: join(site.root, "state/wizard"),
      admissionFile: site.admissionFile }, { action: "replace", file: next.admissionFile, sha256: next.sha256 }, release, communityId);
    return installed({ ...next, root: site.root, release, releaseFile, policy: { ...policy, ensMirrorAdmissionSha256: next.sha256,
      target: { ...policy.target, ensPageChange: change }, graph: listing(policy, mirrors) } });
  }
  /** The server is lost. Its copy is placed on another one, and setup composes and signs there. */
  async function comeBack(site: Site, serverIpv4: string) {
    const id = ++count, copy = join(base, "copy-" + id), root = join(base, "site-" + id), at = (path: string) => join(root, path);
    for (const name of ["keys", "state", "setup"] as const) {
      const from = join(site.root, name), inventory = name === "state" ? [...DATABASES, ...FILES.state] : FILES[name];
      await directory(copy);
      await cp(from, join(copy, name), { recursive: true, filter: async path =>
        (await lstat(path)).isDirectory() || inventory.some(pattern => pattern.test(relative(from, path))) });
    }
    for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys", "setup/public"])
      await directory(at(path));
    const copySha256 = hash("copy " + id);
    await placeCommunityReturn({ opened: copy, state: at("state"), keys: at("keys"), setup: at("setup"), copySha256 });
    await directory(at("keys/ens"));
    const next = await page({ ...site, root }, copy, { state: at("state"), serverIpv4 });
    const { ensPageChange: _, ...target } = site.policy.target;
    const unproven = { ...site.policy, generation: 1, bindingDirectory: at("state/plans"), target: { ...target, stateRoot: at("state") },
      ingress: { ...site.policy.ingress, phone: (await member(next.admissionFile)).phone },
      ensMirrorAdmissionSha256: next.sha256, graph: listing(site.policy, [next.rootCid]) };
    // As compose does: without the proof the old page is not listed.
    const shown = await returnedEnsSource(at("state"), trust, unproven, next.admissionFile, site.release).then(row => row.rootCid, () => undefined);
    const policy = { ...unproven, graph: listing(unproven, [next.rootCid, ...(shown ? [shown] : [])]) };
    await f.put(at("keys/signed/bootstrap.json"), f.sign(site.release));
    await f.put(at("keys/signed/binding-policy.json"), f.sign(policy));
    await f.put(at("state/plans/web2-return.json"), f.sign({ schema: "pirate.web2-community-return/1", installationId, communityId,
      durableScope: policy.graph.durableScope, hostFingerprint: policy.hostFingerprint, copySha256 }));
    return { shown, site: await installed({ ...site, ...next, root, policy }) };
  }
  /** The proof as the running site asks for it, or as setup does. */
  const prove = (site: Site, setup = false) => returnedEnsSource(join(site.root, "state"), trust, site.policy, site.admissionFile,
    setup ? site.release : undefined);
  async function running<T>(site: Site, act: (setup: NonNullable<Awaited<ReturnType<typeof openInstalledCommunityEnsMirror>>>["setup"]) => Promise<T>) {
    const phase = "mirror-" + ++count, control = join(base, phase);
    await directory(control);
    const lease = await acquireOperation(control, phase, installationId, {}, own!.pidNamespace);
    const mirror = await openInstalledCommunityEnsMirror(join(site.root, "state/wizard"),
      { policy: f.sign(site.policy) as SignedRecord<Web2RuntimeBindingPolicy>, trust, lease }, {
        admissionFile: site.admissionFile, canonicalIngress: { port: 443, caFile: join(control, "ca") }, fetcher: provider.fetcher, clock: () => now,
        clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
          canonicalOrigin: origin, communityId, mirrors: extractConfiguredMirrors(site.policy.graph) }),
      }, {
        status: async () => ({ generation: 1, savedAt: now, check: { checkedAt: now }, observation: { outcome: "ok", checkedAt: now } }),
        useToken: async use => use("synthetic-token"),
      });
    assert(mirror);
    try { return await act(mirror.setup); } finally { await mirror.close(); }
  }
  async function publish(site: Site, first?: (setup: Parameters<Parameters<typeof running>[1]>[0]) => Promise<void>) {
    provider.importPage(site.rootCid);
    const { receipt } = JSON.parse(await readFile(site.admissionFile, "utf8")).body;
    const done = await running(site, async setup => {
      await first?.(setup);
      return setup.act("ens-publish", { confirmPublish: true, expectedEns: "community-test.eth",
        expectedRootCid: receipt.rootCid, expectedCarSha256: receipt.carSha256 }, { communityId, origin });
    });
    assert.equal(done.state, "published");
    assert.equal(provider.target(), "/ipfs/" + site.rootCid);
  }
  /** Days later. What the renewal did, and what it wrote. */
  async function renewal(site: Site) {
    now += 3 * 86_400;
    const before = provider.writes.length, { outcome } = await running(site, setup => setup.renewIfDue());
    return [outcome, ...provider.writes.slice(before)];
  }
  /** The page is renewed by itself, and stays the one that the name shows. */
  async function renews(site: Site, rootCid: string) {
    assert.deepEqual(await renewal(site), ["renewed", "/ipfs/" + rootCid]);
    assert.equal(provider.target(), "/ipfs/" + rootCid);
  }
  const saved = async (site: Site) => JSON.parse(await readFile(join(site.root, journal), "utf8"));
  /** Something else wrote the name, or a late write arrived. */
  const show = (rootCid: string) => { provider.importPage(rootCid); provider.restore(); };
  async function refused(site: Site, reason = /write_unconfirmed/) {
    const target = provider.target(), before = provider.writes.length;
    await assert.rejects(publish(site), reason);
    assert.deepEqual([provider.target(), provider.writes.length], [target, before]);
  }
  /** The owner publishes, and Filebase's answer never arrives. */
  async function publishUnanswered(site: Site, live: boolean) {
    provider.dropReply(live);
    await assert.rejects(publish(site), /write_unconfirmed/);
  }
  async function publishFirstUnanswered() {
    provider.dropReply(true);
    await assert.rejects(publish(first));
  }
  /** What the owner reads under the name, after "Check again". */
  const alert = (site: Site) => running(site, async setup => {
    await setup.act("ens-refresh", {}, { communityId, origin });
    return ensRenewalAlert(await setup.read({ communityId, origin })) ?? "";
  });
  if (begin) await publish(first);
  return { f, first, alert, provider, upgrade, comeBack, prove, publish, publishUnanswered, publishFirstUnanswered, refused, renewal, renews, running, saved, show,
    now: () => now, later: (seconds: number) => { now += seconds; } };
}

test("a page that the owner published after a return is proven after the next loss, and by setup only while its switch is settled", async t => {
  const s = await phoneSites(t);
  const second = await s.comeBack(s.first, "192.0.2.11");
  assert.equal(second.shown, s.first.rootCid);
  await s.publish(second.site);
  const third = await s.comeBack(second.site, "192.0.2.12");
  assert.equal(third.shown, second.site.rootCid);
  await s.renews(third.site, second.site.rootCid);

  const file = join(third.site.root, journal), kept = JSON.parse(await readFile(file, "utf8")), { transition, ...single } = kept;
  assert.deepEqual([transition.to, transition.pending], [second.site.rootCid, false]);
  const write = { ipns, rootCid: transition.to, startedAt: s.now() };
  const unresolved = { rootCid: transition.from, pin: transition.fromPin, startedAt: s.now() };
  for (const [settled, row] of [
    [false, { ...kept, transition: { ...transition, pending: true } }],
    [false, { ...kept, transition: { ...transition, pending: true, observedOnly: true } }],
    [false, { ...kept, pendingWrite: write }],
    [false, { ...single, targetConflict: true }],
    // One lost answer of an earlier renewal, which a later renewal made good, stays on record.
    [true, { ...kept, transition: { ...transition, unresolved } }],
    [true, { ...kept, pendingWrite: { ...write, refreshed: true } }],
  ] as const) {
    savedEnsMirror(row); // A real journal, and not one that is refused for its form.
    await s.f.put(file, row);
    if (settled) assert.equal((await s.prove(third.site, true)).rootCid, second.site.rootCid);
    else await assert.rejects(s.prove(third.site, true));
  }
  await s.f.put(file, kept);
  await s.publish(third.site);
});

test("an upgrade before the owner publishes leaves the returned page provable, also when that server is lost", async t => {
  const s = await phoneSites(t), { site } = await s.comeBack(s.first, "192.0.2.11");
  const upgraded = await s.upgrade(site, "c", false);
  const third = await s.comeBack(upgraded, "192.0.2.12");
  assert.equal(third.shown, s.first.rootCid);
  await s.renews(upgraded, s.first.rootCid);
  // The policy that the return signed must still be there, and be this site's.
  const signed = join(site.root, "keys/signed/binding-policy.json"), kept = await readFile(signed, "utf8");
  for (const change of [{ hostFingerprint: "7".repeat(64) }, { ensMirrorAdmissionSha256: "7".repeat(64) }]) {
    await s.f.put(signed, s.f.sign({ ...site.policy, ...change }));
    await assert.rejects(s.prove(upgraded));
  }
  await s.f.put(signed, kept);
  await s.publish(upgraded);
});

for (const switched of [false, true]) {
  test("a page approved in an upgrade and not published is not taken for the published one, " +
    (switched ? "after a finished switch" : "on a site that never switched"), async t => {
    const s = await phoneSites(t);
    let site = s.first;
    if (switched) await s.publish(site = await s.upgrade(site, "c", true));
    const shown = site.rootCid, waiting = await s.upgrade(site, "d", true);
    assert.notEqual(waiting.rootCid, shown);
    const second = await s.comeBack(waiting, "192.0.2.11");
    assert.equal(second.shown, shown);
    const third = await s.comeBack(second.site, "192.0.2.12");
    assert.equal(third.shown, shown, "through the page that nobody published on the second server");
    await rm(join(third.site.root, "state/returned/state/returned/keys/ens", basename(dirname(site.admissionFile))), { recursive: true });
    await assert.rejects(s.prove(third.site), "the published page itself must be in the copy");
    await s.renews(second.site, shown);
    await s.publish(second.site);
  });
}

// A returned site has two pages of its own: the proven old one and the installed new one. If the name
// shows either, "Publish update" may put the new one there. A renewal never changes which page the
// name shows, and never prolongs the old one once the new one was confirmed. Setup trusts none of these.
for (const upgraded of [false, true]) {
  const also = upgraded ? ", after an ordinary upgrade" : "";
  async function returned(t: TestContext) {
    const s = await phoneSites(t), { site } = await s.comeBack(s.first, "192.0.2.11");
    const other = (await s.comeBack(s.first, "192.0.2.12")).site.rootCid;
    const next = () => upgraded ? s.upgrade(site, "c", false) : Promise.resolve(site);
    return { s, site, next, old: s.first.rootCid, other };
  }
  const setupRefuses = async (s: Awaited<ReturnType<typeof returned>>["s"], site: Awaited<ReturnType<typeof returned>>["site"]) =>
    assert.equal((await s.comeBack(site, "192.0.2.13")).shown, undefined);

  for (const live of [true, false]) test("the answer to Publish is lost and the name shows the " + (live ? "new" : "old") + " page" + also, async t => {
    const { s, site: before, next, old, other } = await returned(t);
    await s.publishUnanswered(before, live);
    const site = await next(), shown = live ? site.rootCid : old;
    const { transition, published } = await s.saved(site);
    assert.deepEqual([transition.pending, transition.to, published.rootCid, s.provider.target()], [true, site.rootCid, old, "/ipfs/" + shown]);
    await setupRefuses(s, site);
    s.show(other);
    assert.deepEqual(await s.renewal(site), ["skipped"]);
    await s.refused(site);
    s.show(shown);
    assert.match(await s.alert(site), live ? /^The new page is visible(?!.*paused)/ : /^The name points to the previous page(?!.*paused)/);
    await s.renews(site, shown);
    await s.renews(site, shown);
    // The owner has ordered the new page, so its renewal settles the order. Otherwise it still waits.
    const after = await s.saved(site);
    assert.deepEqual([after.transition.pending, after.published.rootCid], [!live, shown]);
    await s.publish(site);
    assert.equal((await s.comeBack(site, "192.0.2.13")).shown, site.rootCid);
  });

  test("the owner repeats a Publish at once, whatever became of the first" + also, async t => {
    const { s, site: before, next } = await returned(t);
    await s.publishUnanswered(before, false);
    const site = await next();
    await s.publishUnanswered(site, true);
    await s.publish(site);
    assert.equal((await s.saved(site)).transition.pending, false);
  });

  test("after the new page was published the name shows the old one once" + also, async t => {
    const { s, site: before, next, old, other } = await returned(t);
    await s.publish(before);
    const site = await next();
    s.show(old);
    assert.deepEqual(await s.renewal(site), ["skipped"], "the old page is not prolonged");
    const { transition, published } = await s.saved(site);
    assert.deepEqual([transition.pending, transition.observedOnly, published.rootCid], [true, true, site.rootCid]);
    assert.match(await s.alert(site), /^The name points to the previous page.*Renewal is paused/);
    await setupRefuses(s, site);
    await s.publish(site);
    // The same, but the name shows the new page again by itself.
    s.show(old);
    assert.deepEqual(await s.renewal(site), ["skipped"]);
    s.show(other);
    assert.deepEqual(await s.renewal(site), ["skipped"]);
    await s.refused(site);
    s.show(site.rootCid);
    await s.renews(site, site.rootCid);
    assert.equal((await s.saved(site)).transition.observedOnly, true, "the owner still has to look");
    await s.publish(site);
    assert.equal((await s.comeBack(site, "192.0.2.13")).shown, site.rootCid);
  });

  test("one lost answer after the new page was published stops neither renewal nor Publish" + also, async t => {
    const { s, site: before, next } = await returned(t);
    await s.publish(before);
    const site = await next();
    await s.publishUnanswered(site, true);
    await setupRefuses(s, site);
    await s.renews(site, site.rootCid);
    assert.equal((await s.saved(site)).transition.pending, false);
    for (const cure of [() => s.renews(site, site.rootCid), () => s.publish(site)]) {
      s.provider.dropReply(true);
      assert.equal((await s.renewal(site))[0], "failed");
      await cure();
    }
    assert.equal((await s.comeBack(site, "192.0.2.13")).shown, site.rootCid);
  });

  test("before the owner publishes, another page or a lost answer of a renewal is over once the old page shows" + also, async t => {
    const { s, site: before, next, old, other } = await returned(t), site = await next();
    s.provider.dropReply(true);
    assert.equal((await s.renewal(site))[0], "failed");
    await s.refused(site); // This write of the old page could still arrive.
    await s.renews(site, old);
    s.show(other);
    await assert.rejects(s.publish(site)); // The first press only finds it and keeps it on record.
    assert.deepEqual([(await s.saved(site)).targetConflict, s.provider.target()], [true, "/ipfs/" + other]);
    assert.deepEqual(await s.renewal(site), ["skipped"]);
    await s.refused(site);
    s.show(old);
    await setupRefuses(s, site);
    await s.renews(site, old);
    await s.publish(site);
    const { transition, targetConflict } = await s.saved(site);
    assert.deepEqual([transition.pending, targetConflict], [false, undefined]);
    assert.equal(before.rootCid, site.rootCid);
  });
}

test("a second return with an older switch on record: another page is over once the old page shows", async t => {
  const s = await phoneSites(t), { site: second } = await s.comeBack(s.first, "192.0.2.11");
  await s.publish(second);
  const { site } = await s.comeBack(second, "192.0.2.12");
  s.show(s.first.rootCid); // Published before the last page, so not one of the two.
  assert.deepEqual(await s.renewal(site), ["skipped"]);
  assert.equal((await s.saved(site)).transition.observedOnly, true);
  await s.refused(site);
  s.show(second.rootCid);
  await s.renews(site, second.rootCid);
  await s.publish(site);
  const { transition, published } = await s.saved(site);
  assert.deepEqual([transition.from, transition.pending, published.rootCid], [second.rootCid, false, site.rootCid]);
});

test("an older copy is placed again, and the name already shows the new page or one of a server in between", async t => {
  const s = await phoneSites(t), { site: before } = await s.comeBack(s.first, "192.0.2.11");
  await s.publish(before);
  // The same copy at the same address makes the same page, and its journal knows of no switch to it.
  const { site } = await s.comeBack(s.first, "192.0.2.11");
  assert.equal(site.rootCid, before.rootCid);
  assert.equal("transition" in await s.saved(site), false);
  assert.equal((await s.renewal(site)).length, 1, "the old page is not written over the new one");
  assert.match(await s.alert(site), /^The new page is visible.*Renewal is paused/);
  assert.deepEqual(await s.renewal(site), ["skipped"], "only the owner confirms a page that this site did not order");
  await s.publish(site);
  const { transition, published, targetConflict } = await s.saved(site);
  assert.deepEqual([transition.from, transition.pending, published.rootCid, targetConflict], [s.first.rootCid, false, site.rootCid, undefined]);
  await s.renews(site, site.rootCid);

  // At another address the page of the server in between is not one of the two. Nothing proves it here.
  const { site: elsewhere } = await s.comeBack(s.first, "192.0.2.12");
  await s.refused(elsewhere, /ens_mirror_|unavailable/);
  assert.deepEqual(await s.renewal(elsewhere), ["skipped"]);
  assert.match(await s.alert(elsewhere), /^The name points to an unexpected page/);
  await s.refused(elsewhere);
  s.show(s.first.rootCid); // The owner points the name back at the old page.
  await s.alert(elsewhere);
  await s.publish(elsewhere);
});

for (const older of [false, true]) test("the name already shows the new page, whatever the older copy's journal says" + (older ? ", with an older switch" : ""), async t => {
  const s = await phoneSites(t);
  let source = s.first;
  if (older) {
    source = (await s.comeBack(s.first, "192.0.2.11")).site;
    await s.publish(source);
  }
  await s.publish((await s.comeBack(source, "192.0.2.12")).site);
  const { site } = await s.comeBack(source, "192.0.2.12"), file = join(site.root, journal), kept = await s.saved(site);
  const write = { ipns, rootCid: source.rootCid, startedAt: s.now() };
  const doubts = older ? [{}, { transition: { ...kept.transition, pending: true, observedOnly: true } }] : [{}, { targetConflict: true }];
  for (const doubt of doubts) for (const open of [{}, { pendingWrite: { ...write, refreshed: true } }, { pendingWrite: write }]) {
    const row = { ...kept, ...doubt, ...open }, form = JSON.stringify([doubt, open]);
    savedEnsMirror(row);
    await s.f.put(file, row);
    assert.equal(s.provider.target(), "/ipfs/" + site.rootCid);
    const before = s.provider.writes.length;
    s.later(3 * 86_400);
    // The hourly renewal comes first and writes nothing. The owner's next press works in the same process.
    await s.publish(site, async setup => { assert.notEqual((await setup.renewIfDue()).outcome, "renewed", form); });
    assert.equal(s.provider.writes.length, before + 1, form);
    const { transition, published } = await s.saved(site);
    assert.deepEqual([transition.from, transition.pending, published.rootCid], [source.rootCid, false, site.rootCid], form);
  }
});

test("a first page that nobody confirmed cannot be published after a return, and the copy says so", async t => {
  const s = await phoneSites(t, false);
  assert.equal((await copiedNames(s.first.root)).ens?.neverConfirmed, true);
  await s.publishFirstUnanswered();
  const { createdIpns, published } = await s.saved(s.first);
  assert.deepEqual([createdIpns, published], [ipns, null]);
  const names = (await copiedNames(s.first.root)).ens!;
  assert.deepEqual([names.neverConfirmed, names.ensKey?.ipns, names.publishedRootCid], [true, ipns, undefined]);
  const { site } = await s.comeBack(s.first, "192.0.2.11");
  await s.refused(site, /ens_mirror_|unavailable/);
  assert.deepEqual(await s.renewal(site), ["skipped"]);
});

test("a renewal does not follow an unanswered Publish at once, and both pages must carry their signed pins", async t => {
  const s = await phoneSites(t), { site } = await s.comeBack(s.first, "192.0.2.11");
  await s.renews(site, s.first.rootCid);
  assert.deepEqual(await s.renewal(site), ["renewed", "/ipfs/" + s.first.rootCid]);
  await s.publishUnanswered(site, false);
  // Even with the old page long due: the new page can still arrive, and must not be written over.
  const file = join(site.root, journal), kept = await s.saved(site), { transition, published } = kept;
  await s.f.put(file, { ...kept, published: { ...published, publishedAt: s.now() - 5 * 86_400 } });
  const before = s.provider.writes.length;
  assert.equal((await s.running(site, setup => setup.renewIfDue())).outcome, "not_due");
  assert.equal(s.provider.writes.length, before);
  for (const change of [{ toPin: "7".repeat(64) }, { fromPin: "7".repeat(64) }]) {
    const row = { ...kept, transition: { ...transition, ...change }, ...("fromPin" in change && { publicationPin: change.fromPin }) };
    savedEnsMirror(row);
    await s.f.put(file, row);
    assert.deepEqual(await s.renewal(site), ["skipped"]);
    await s.refused(site, /ens_mirror_/);
  }
  await s.f.put(file, kept);
  await s.publish(site);
});
