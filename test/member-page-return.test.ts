// Phones open the community from its .eth page, which names one server address and
// one key. Ways to fail: the returned site has no entrance for phones; the page keeps
// the lost address, or gets another key that no phone accepts; it switches by itself;
// a second loss before the owner's Publish strands the page on the first server.
// Only the registrar, the chain, the name lookup, Filebase and the packer are stand-ins.
import assert from "node:assert/strict";
import { cp, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import "./fixtures/primary-service-key.ts";
import type { SignedRecord } from "../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { ipns, syntheticProvider } from "./fixtures/web2-ens-provider.ts";

const { closedCopy } = await import("./fixtures/closed-name-return.ts");
const { acquireOperation, hash, processIdentity } = await import("../deploy/linux/backend-state.ts");
const { DATABASES, FILES } = await import("../deploy/linux/community-copy-files.ts");
const { placeCommunityReturn } = await import("../deploy/linux/community-return-files.ts");
const { copiedNames, returnedEnsSource } = await import("../deploy/linux/community-return-names.ts");
const { openInstalledCommunityEnsMirror } = await import("../deploy/linux/web2-ens-mirror.ts");
const { composeHost } = await import("../deploy/linux/web2-host-compose.ts");
const { hostEnsName } = await import("../deploy/linux/web2-host-ens-name.ts");
const { prepareNextMember } = await import("../deploy/linux/web2-host-member.ts");
const { permitHostReturn, placeHostReturn } = await import("../deploy/linux/web2-host-return.ts");
const { extractConfiguredMirrors } = await import("../deploy/linux/web2-state-preserving-upgrade.ts");

const directory = (path: string) => mkdir(path, { recursive: true, mode: 0o700 });
const installed = "state/service/service-secrets/backend.json", release = "state/service/web2-local-installation.json";

test("a page for phones comes back at the new address with its key, and only the owner publishes it", async t => {
  const f = await closedCopy(t, false, true);
  const { opened, state, keys, hostname, serverIpv4 } = f.request;
  const { trust } = f.fresh.issuer, { communityId } = f.original, { installationId, origin } = f.policy;
  const first = f.fresh.facts, phone = f.policy.ingress.phone!;
  assert.equal(phone.ipv4, f.request.oldServer);
  const provider = syntheticProvider(first.ensMirrorRootCid!, first.ensMirrorRootCid!, "pirate-" + installationId, true);
  const own = await processIdentity(process.pid);
  assert(own);
  let count = 0, now = 1_800_000_000;
  async function open(wizard: string, policy: SignedRecord<Web2RuntimeBindingPolicy>, admissionFile: string) {
    const phase = "mirror-" + ++count, control = join(dirname(opened), phase);
    await directory(control);
    const lease = await acquireOperation(control, phase, installationId, {}, own!.pidNamespace);
    const site = await openInstalledCommunityEnsMirror(wizard, { policy, trust, lease }, {
      admissionFile, canonicalIngress: { port: 443, caFile: join(control, "ca") }, fetcher: provider.fetcher, clock: () => now,
      clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
        canonicalOrigin: origin, communityId, mirrors: extractConfiguredMirrors(policy.body.graph) }),
    }, {
      status: async () => ({ generation: 1, savedAt: now, check: { checkedAt: now }, observation: { outcome: "ok", checkedAt: now } }),
      useToken: async use => use("synthetic-token"),
    });
    assert(site);
    const { receipt } = JSON.parse(await readFile(admissionFile, "utf8")).body;
    return { ...site, publish: (confirmPublish = true) => site.setup.act("ens-publish", { confirmPublish,
      expectedEns: "community-test.eth", expectedRootCid: receipt.rootCid, expectedCarSha256: receipt.carSha256 }, { communityId, origin }) };
  }
  const before = await open(join(opened, "state/wizard"), f.sign(f.policy) as SignedRecord<Web2RuntimeBindingPolicy>, first.ensMirrorAdmissionFile!);
  assert.equal((await before.publish()).state, "published");
  await before.close();

  await new Promise<void>(resolve => f.prior.close(() => resolve()));
  const placed = await placeHostReturn({ ...f.request, hostnameMode: "hns-primary" }, f.look);
  assert("names" in placed && placed.names?.hns && "primary" in placed.names.hns && placed.names.ens?.member);
  assert.deepEqual(placed.names.ens.member.phone, phone);
  async function nextPage(names: NonNullable<Awaited<ReturnType<typeof copiedNames>>["ens"]>, at: { state: string; keys: string; ipv4: string }) {
    await directory(join(at.keys, "ens"));
    const make = (previous: unknown) => prepareNextMember({ installationId, hostname, communityId, ensName: names.ensName!,
      ensKey: names.ensKey, ensRpcUrl: names.ensRpcUrl, release: f.bootstrap.root, bootstrap: f.bootstrapFile,
      issuerDir: join(at.keys, "issuer"), directory: join(at.keys, "ens") },
      { previous, returned: { state: at.state, serverIpv4: at.ipv4 } },
      request => hostEnsName(request, async () => ({ kind: "ipns", ipns })));
    // The key in the copy is the one that phones know. No page may name another.
    await assert.rejects(make({ ...names.member, phone: { ...names.member!.phone, publicKey: "A".repeat(43) } }),
      /host_setup_ens_phone_changed/);
    const made = await make(names.member);
    assert(made.state === "ready" && "memberSha256" in made);
    assert.deepEqual(await make(names.member), made, "a repeated setup keeps the page");
    return { ensMirrorAdmissionFile: made.admissionFile, ensMirrorAdmissionSha256: hash(await readFile(made.admissionFile)),
      ensMirrorRootCid: made.rootCid, memberSha256: made.memberSha256 };
  }
  const page = await nextPage(placed.names.ens, { state, keys, ipv4: serverIpv4 });
  assert.notEqual(page.ensMirrorRootCid, first.ensMirrorRootCid);

  // The returned site signs an entrance for exactly this page.
  const moved = await f.moved(placed.names.hns.primary.tls), facts = { ...moved.facts, ...page };
  const { memberSha256: _digest, ...unreviewed } = facts;
  await assert.rejects(composeHost({ ...moved, facts: unreviewed }), /host_setup_ens_member_changed/);
  const { provision, ensMirror } = await composeHost({ ...moved, facts });
  const { issuedAt, expiresAt } = provision.bindingPolicyBody;
  assert(issuedAt !== undefined && expiresAt !== undefined);
  const body = { ...provision.bindingPolicyBody, issuedAt, expiresAt };
  assert.deepEqual(body.ingress.phone, { ...phone, ipv4: serverIpv4, revision: phone.revision + 1 });
  assert.equal(ensMirror?.returnedRootCid, first.ensMirrorRootCid);
  assert.deepEqual(extractConfiguredMirrors(body.graph).sort(), [first.ensMirrorRootCid, page.ensMirrorRootCid].sort());
  const policy = f.sign(body) as SignedRecord<Web2RuntimeBindingPolicy>, signedRelease = f.sign(f.bootstrap);
  const { plans } = moved.facts.paths, provisionFile = join(dirname(state), "provision.json");
  await f.put(join(keys, "signed/binding-policy.json"), policy);
  await f.put(join(keys, "signed/bootstrap.json"), signedRelease);
  await f.put(provisionFile, provision);
  await permitHostReturn({ state, plans, issuerDir: join(keys, "issuer"), provision: provisionFile });

  // This server is lost too, before the owner published. The third one still
  // proves what is published, through the page that nobody ever saw.
  await f.put(join(dirname(state), installed), { bindingPolicy: policy, ensMirrorAdmissionFile: page.ensMirrorAdmissionFile });
  await f.put(join(dirname(state), release), { release: signedRelease });
  const again = join(dirname(opened), "opened-again"), third = join(dirname(opened), "third");
  for (const root of ["keys", "state", "setup"] as const) {
    const from = join(dirname(state), root), inventory = root === "state" ? [...DATABASES, ...FILES.state] : FILES[root];
    await directory(again);
    await cp(from, join(again, root), { recursive: true, filter: async path =>
      (await lstat(path)).isDirectory() || inventory.some(pattern => pattern.test(relative(from, path))) });
  }
  const copied = await copiedNames(again);
  assert.deepEqual(copied.ens?.member?.phone, body.ingress.phone);
  assert.equal(copied.ens?.publishedRootCid, first.ensMirrorRootCid);
  const at = (path: string) => join(third, path);
  for (const path of ["state/maintenance", "state/data", "state/plans", "state/service", "state/wizard", "keys", "setup/public"])
    await directory(at(path));
  await placeCommunityReturn({ opened: again, state: at("state"), keys: at("keys"), setup: at("setup"), copySha256: "2".repeat(64) });
  const last = await nextPage(copied.ens!, { state: at("state"), keys: at("keys"), ipv4: "192.0.2.12" });
  const lastPolicy = { ...body, target: { ...body.target, stateRoot: at("state") }, ensMirrorAdmissionSha256: last.ensMirrorAdmissionSha256,
    graph: { ...body.graph, applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([last.ensMirrorRootCid]) }] } };
  const source = () => returnedEnsSource(at("state"), trust, lastPolicy, last.ensMirrorAdmissionFile, f.bootstrap);
  assert.equal((await source()).rootCid, first.ensMirrorRootCid);
  // Without the page in between, nothing connects the new one to the published one.
  await rm(at("state/returned/keys/ens/" + dirname(page.ensMirrorAdmissionFile).split("/").at(-1)), { recursive: true });
  await assert.rejects(source());

  // On the second server the old page keeps renewing until the owner publishes.
  now += 3 * 86_400;
  provider.importPage(page.ensMirrorRootCid);
  const site = await open(join(state, "wizard"), policy, page.ensMirrorAdmissionFile);
  assert.equal((await site.setup.renewIfDue()).outcome, "renewed");
  await assert.rejects(site.publish(false), /confirmation_required/);
  assert.equal(provider.target(), "/ipfs/" + first.ensMirrorRootCid);
  assert.equal((await site.publish()).state, "published");
  await site.close();
  now += 86_400;
  const later = await open(join(state, "wizard"), policy, page.ensMirrorAdmissionFile);
  assert.equal((await later.setup.renewIfDue()).outcome, "renewed");
  await later.close();
  assert.deepEqual(provider.writes, [first, first, page, page].map(row => "/ipfs/" + row.ensMirrorRootCid));
  assert.equal(provider.calls.filter(call => call === "key/gen").length, 1);
});
