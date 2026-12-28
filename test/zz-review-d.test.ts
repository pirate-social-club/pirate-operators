// @ts-nocheck
// A reviewer's extra cases for #850. They print REVIEW lines and assert little. Not for merging.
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
  const refusal = (error: any) => "refused " + String(error?.code ?? error?.message ?? error).split("\n")[0].slice(0, 90);
  const pressIn = async (setup: any, site: Site) => {
    const { receipt } = JSON.parse(await readFile(site.admissionFile, "utf8")).body;
    return setup.act("ens-publish", { confirmPublish: true, expectedEns: "community-test.eth", expectedRootCid: receipt.rootCid,
      expectedCarSha256: receipt.carSha256 }, { communityId, origin }).then((x: any) => x.state + (x.errorCode ? " " + x.errorCode : ""), refusal);
  };
  const press = async (site: Site) => { provider.importPage(site.rootCid); return running(site, setup => pressIn(setup, site)); };
  const tick = (setup: any) => setup.renewIfDue().then((x: any) => x.outcome + (x.reason ? " " + x.reason : ""), refusal);
  const renew = async (site: Site, days = 3) => {
    now += days * 86_400;
    const before = provider.writes.length, said = await running(site, tick);
    return [said, ...provider.writes.slice(before).map((x: string) => name(x.slice(6)))].join(" wrote ");
  };
  const names: Record<string, string> = {};
  const name = (cid: string) => names[cid] ?? cid.slice(-6);
  const brief = async (site: Site) => { const { transition: x, pendingWrite: w, targetConflict: c, published: p } = await saved(site);
    return [name(p.rootCid) + " published", x && "switch " + name(x.from) + ">" + name(x.to) + (x.pending ? " pending" : " settled") + (x.observedOnly ? " observed" : "") + (x.unresolved ? " unresolved" : ""),
      w && "write " + name(w.rootCid) + (w.refreshed ? " refreshed" : " open"), c && "conflict"].filter(Boolean).join(", "); };
  const shows = () => name(provider.target().slice(6));
  return { names, name, pressIn, press, tick, renew, brief, shows, communityId, origin, f, first, alert, provider, upgrade, comeBack, prove, publish, publishUnanswered, publishFirstUnanswered, refused, renewal, renews, running, saved, show,
    now: () => now, later: (seconds: number) => { now += seconds; } };
}


const say = (name: string, row: object) => console.log("REVIEW " + name + " " + JSON.stringify(row));
const both = async (s: any, site: any) => { const row: any = { press: await s.press(site) };
  row.renewal = await s.renew(site); row.pressAgain = await s.press(site); row.journal = await s.brief(site); row.shows = s.shows(); return row; };

for (const address of ["192.0.2.11", "192.0.2.12"]) test("REVIEW R1 the same older copy is placed again after Publish, " + address, async t => {
  const s = await phoneSites(t), { site: second } = await s.comeBack(s.first, "192.0.2.11");
  await s.publish(second);
  const back = await s.comeBack(s.first, address), site = back.site;
  s.names[s.first.rootCid] = "old"; s.names[second.rootCid] = "new"; if (site.rootCid !== second.rootCid) s.names[site.rootCid] = "newer";
  const row: any = { samePage: site.rootCid === second.rootCid, setupProves: s.name(back.shown ?? "none"), shows: s.shows(), renewalFirst: await s.renew(site), ...await both(s, site) };
  s.show(s.first.rootCid); // The operator points the name at the old page again.
  row.afterOldAgain = await both(s, site);
  say("R1 " + (row.samePage ? "same address" : "other address"), row);
});
test("REVIEW R2 the same on a site that did not return: the journal is older than the last Publish", async t => {
  const s = await phoneSites(t), before = await s.saved(s.first), site = await s.upgrade(s.first, "c", true);
  s.names[s.first.rootCid] = "old"; s.names[site.rootCid] = "new";
  await s.publish(site);
  await s.f.put(join(site.root, journal), before);
  say("R2 upgrade", { shows: s.shows(), renewalFirst: await s.renew(site), ...await both(s, site) });
});
for (const kind of ["upgrade", "return"] as const) test("REVIEW R3 doubt, and then a lost renewal, " + kind, async t => {
  const s = await phoneSites(t), site = kind === "return" ? (await s.comeBack(s.first, "192.0.2.11")).site : await s.upgrade(s.first, "c", true);
  s.names[s.first.rootCid] = "old"; s.names[site.rootCid] = "new";
  await s.publish(site);
  s.show(s.first.rootCid); const seen = await s.renew(site);
  s.show(site.rootCid); s.provider.dropReply(true);
  const lost = await s.renew(site), journalLost = await s.brief(site), next = await s.renew(site), journalNext = await s.brief(site);
  s.show(s.first.rootCid); const oldAgain = await s.renew(site), pressed = await s.press(site);
  say("R3 " + kind, { seen, lost, journalLost, next, journalNext, oldAgain, pressed, journal: await s.brief(site), shows: s.shows(), renewal: await s.renew(site) });
});
for (const kind of ["upgrade", "return"] as const) test("REVIEW R4 the old page's lost renewal lands after Publish, " + kind, async t => {
  const s = await phoneSites(t), site = kind === "return" ? (await s.comeBack(s.first, "192.0.2.11")).site : await s.upgrade(s.first, "c", true);
  s.names[s.first.rootCid] = "old"; s.names[site.rootCid] = "new";
  s.provider.dropReply(false); const ordered = await s.press(site), journal1 = await s.brief(site);
  s.provider.dropReply(false); const lostOld = await s.renew(site), journal2 = await s.brief(site);
  const pressed = await s.press(site);
  s.show(s.first.rootCid); // That write arrives now.
  const renewal = await s.renew(site), journal3 = await s.brief(site), pressAgain = await s.press(site);
  say("R4 " + kind, { ordered, journal1, lostOld, journal2, pressed, renewal, journal3, pressAgain, journal: await s.brief(site), shows: s.shows() });
});
for (const kind of ["upgrade", "return"] as const) test("REVIEW R5 the name cannot be read, " + kind, async t => {
  const s = await phoneSites(t), site = kind === "return" ? (await s.comeBack(s.first, "192.0.2.11")).site : await s.upgrade(s.first, "c", true);
  s.names[s.first.rootCid] = "old"; s.names[site.rootCid] = "new";
  const row: any = {};
  s.provider.fault.unresolved = true; row.waiting = [await s.renew(site), await s.press(site)]; s.provider.fault.unresolved = false;
  row.waitingBack = [await s.renew(site), await s.press(site)];
  s.provider.fault.unresolved = true; row.confirmed = [await s.renew(site), await s.press(site)]; s.provider.fault.unresolved = false;
  row.confirmedBack = [await s.renew(site), await s.press(site)];
  say("R5 " + kind, { ...row, journal: await s.brief(site), shows: s.shows() });
});
test("REVIEW R6 one running site, without a restart: another page, then the old one, then the owner", async t => {
  const s = await phoneSites(t), { site } = await s.comeBack(s.first, "192.0.2.11"), other = (await s.comeBack(s.first, "192.0.2.12")).site.rootCid;
  s.names[s.first.rootCid] = "old"; s.names[site.rootCid] = "new"; s.names[other] = "other";
  const row = await s.running(site, async (setup: any) => {
    const row: any = {}; s.show(other); row.press1 = await s.pressIn(setup, site); row.tick1 = await s.tick(setup);
    s.show(s.first.rootCid); s.provider.importPage(site.rootCid); row.pressBeforeLook = await s.pressIn(setup, site);
    await setup.act("ens-refresh", {}, { communityId: s.communityId, origin: s.origin }).then((x: any) => { row.look = x.state; }, (e: any) => { row.look = String(e?.code ?? e); });
    const view = await setup.read({ communityId: s.communityId, origin: s.origin }); row.issue = view.targetIssue ?? null;
    row.press2 = await s.pressIn(setup, site); return row;
  });
  say("R6", { ...row, journal: await s.brief(site), shows: s.shows() });
});
test("REVIEW R7 a site that did not return, whose journal names another page and no change was signed", async t => {
  const s = await phoneSites(t), site = await s.upgrade(s.first, "c", true), { ensPageChange: _, ...target } = site.policy.target;
  s.names[s.first.rootCid] = "old"; s.names[site.rootCid] = "new";
  const plain = { ...site, policy: { ...site.policy, target } };
  say("R7", { shows: s.shows(), renewalFirst: await s.renew(plain), ...await both(s, plain) });
});
test("REVIEW R8 a returned site publishes, takes a new page in an upgrade, and the older one shows", async t => {
  const s = await phoneSites(t), { site: second } = await s.comeBack(s.first, "192.0.2.11");
  s.names[s.first.rootCid] = "older"; s.names[second.rootCid] = "old";
  await s.publish(second);
  const site = await s.upgrade(second, "c", true); s.names[site.rootCid] = "new";
  const waiting = await s.renew(site), pressed = await s.press(site);
  s.show(second.rootCid); const seen = await s.renew(site), again = await s.press(site);
  const back = await s.comeBack(site, "192.0.2.13");
  say("R8", { waiting, pressed, seen, again, journal: await s.brief(site), shows: s.shows(), nextReturnProves: s.name(back.shown ?? "none") });
});
