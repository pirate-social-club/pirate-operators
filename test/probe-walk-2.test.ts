// @ts-nocheck
// Reviewer's probe, never for merge: random walks over the page of a returned site.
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

const says = (run: Promise<unknown>) => run.then(() => "ok", error => "refused " + String(error.code ?? error.message).split("\n")[0]);

const seed = 2, wanted = 65;
test("PROBE walk", async t => {
  let x = seed * 7919;
  const pick = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor(x / 65536) % n; };
  const s = await phoneSites(t), twice = seed % 2 === 0;
  let { site } = await s.comeBack(s.first, "192.0.2.11"), old = s.first.rootCid;
  const other = (await s.comeBack(s.first, "192.0.2.12")).site.rootCid;
  if (twice) { await s.publish(site); old = site.rootCid; ({ site } = await s.comeBack(site, "192.0.2.13")); }
  const keepReply = async () => {
    const query = "?arg=" + encodeURIComponent(s.provider.target()) + "&key=" + encodeURIComponent("pirate-" + s.f.policy.installationId);
    await s.provider.fetcher("https://rpc.filebase.io/api/v0/name/publish" + query).catch(() => {});
    s.provider.writes.pop();
  };
  // A name can only show the new page after a server has published it, and that server pinned it first.
  s.provider.importPage(site.rootCid);
  await s.provider.fetcher("https://rpc.filebase.io/api/v0/dag/import");
  const file = join(site.root, journal), start = await s.saved(site), names = new Map([[old, "old"], [site.rootCid, "new"], [other, "other"]]);
  const older = twice ? s.first.rootCid : other;
  if (twice) names.set(older, "older");
  const word = (cid?: string) => cid === undefined ? "-" : names.get(cid) ?? "?" + cid;
  const shows = () => word(s.provider.target().slice(6));
  const describe = async () => { const { published, transition: v, pendingWrite: w, targetConflict } = await s.saved(site);
    return [word(published?.rootCid), v ? word(v.to) + (v.pending ? v.observedOnly ? " observed" : " pending" : " settled") + (v.unresolved ? " unresolved" : "") : "no switch",
      w ? "write " + word(w.rootCid) + (w.refreshed ? " refreshed" : " raw") : "no write", targetConflict ? "conflict" : "", "| shows " + shows()].join(" ").replace(/  +/g, " "); };
  const tableRow = async () => {
    const { published, transition: v, pendingWrite: w } = await s.saved(site), page = shows(), last = word(published?.rootCid);
    if (page !== "old" && page !== "new") return "3, 7, 11, 14 or 18 (another page)";
    if (last === "new") return page === "old" ? "9" : "8, 10, 12 or 13";
    if (v?.to === site.rootCid) return page === "old" ? "5" : "6";
    return page === "new" ? "17" : w && !w.refreshed ? "2" : "1, 4 or 15";
  };
  const states = new Map<string, Set<string>>(), bad: string[] = [];
  let walks = 0;
  while (walks < wanted) {
    ++walks;
    await s.f.put(file, start); s.show(old); await keepReply(); s.provider.fault.unresolved = false;
    const path: string[] = [];
    const act = async (name: string) => {
      const before = await describe(), was = shows(), row = await s.saved(site), count = s.provider.writes.length;
      let result: string;
      if (name.startsWith("show ")) { s.show([...names].find(([, value]) => value === name.slice(5))![0]); result = ""; }
      else {
        const [what, reply] = name.split(" ");
        if (reply === "unread") s.provider.fault.unresolved = true;
        if (reply === "lost" || reply === "late") s.provider.dropReply(reply === "lost");
        result = what === "publish" ? await says(s.publish(site)) : (await s.renewal(site))[0]!;
        await keepReply(); s.provider.fault.unresolved = false;
        const wrote = s.provider.writes.slice(count).map(value => word(value.slice(6)));
        path.push(name + " -> " + result + (wrote.length ? " wrote " + wrote : ""));
        const wrong = (text: string) => bad.push(text + " from [" + before + "] by " + path.join("; "));
        if (what === "renew" && wrote.some(value => value !== was)) wrong("renewal changed the page");
        if (what === "renew" && wrote.includes("old") && word(row.published.rootCid) === "new") wrong("renewal prolonged the old page");
        if (what === "publish" && wrote.some(value => value !== "new")) wrong("publish wrote another page");
        if (what === "publish" && wrote.length && was !== "old" && was !== "new") wrong("publish over a foreign page");
        if (what === "publish" && result === "ok" && shows() !== "new") wrong("publish claims success");
        const settled = await s.prove(site, true).then(() => true, () => false), now = await s.saved(site);
        if (settled && (now.transition?.pending || now.targetConflict || (now.pendingWrite && !now.pendingWrite.refreshed))) wrong("setup proves an unsettled page");
        if (!states.has(before)) states.set(before, new Set());
        states.get(before)!.add(what + (reply ? " " + reply : "") + "=" + result.replace("refused ", "no:") + (wrote.length ? ">" + wrote : ""));
        return result;
      }
      path.push(name);
      return result;
    };
    const events = ["publish", "publish lost", "publish late", "publish unread", "renew", "renew lost", "renew late", "renew unread",
      "show old", "show new", "show other", ...(twice ? ["show older"] : [])];
    for (let step = 0; step < 6; ++step) await act(events[pick(events.length)]!);
    // From anywhere: once the name shows one of its two pages, a renewal and at most two presses must publish.
    await act(pick(2) ? "show old" : "show new");
    let done = await act("publish");
    if (done !== "ok") { await act("renew"); done = await act("publish"); }
    if (done !== "ok") bad.push("stuck, row " + await tableRow() + ": " + path.join("; ") + " at [" + await describe() + "]");
    else if (!(await s.renewal(site)).includes("/ipfs/" + site.rootCid)) bad.push("not renewed after success: " + path.join("; "));
  }
  console.log("PROBE seed", seed, "second return", twice, "walks", walks, "states", states.size, "violations", bad.length);
  for (const line of bad) console.log("PROBE BAD", line);
  assert.equal(walks, wanted);
  for (const [state, seen] of [...states].sort()) console.log("PROBE STATE", state, "::", [...seen].sort().join(", "));
  assert.equal(bad.length, 0, bad.length + " of " + walks + " walks\n" + bad.join("\n"));
});
