// Use the installed transport throughout. Only the application response and
// the external name and storage services are simulated in this namespace.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { bytes32 } from "../../packages/community/common.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { signRecord } from "../../deploy/linux/installed-records.ts";
import type { PrimaryIdentity } from "../../deploy/linux/primary-admission.ts";
import { openInstalledCommunityEnsMirror } from "../../deploy/linux/web2-ens-mirror.ts";
import { hostEnsName, siteKeyLabel } from "../../deploy/linux/web2-host-ens-name.ts";
import { checkHostEnsInputs, prepareHostEns } from "../../deploy/linux/web2-host-ens-setup.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import { readUpgradeEnsPage, reviewEnsPageChange } from "../../deploy/linux/web2-upgrade-names.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import type { ingressFixture } from "./linux-web2-installation.ts";
import type { memberInstall } from "./member-install.ts";
import { ipns, syntheticProvider } from "./web2-ens-provider.ts";
import { sourceHead } from "./web2-host-ens.ts";

export async function checkPublication(f: Awaited<ReturnType<typeof ingressFixture>>,
  installer: Awaited<ReturnType<typeof memberInstall>>, binding: Web2RuntimeBindingPolicy,
  admissionFile: string, ids: PrimaryIdentity) {
  const { trust, selected } = installer;
  const { origin, installationId, ingress } = binding;
  assert(ingress.tls.kind === "hns-primary");
  const { tlsCertFile } = ingress.tls.entrance;
  assert(ingress.tls.placement);
  const wizard = join(f.root, "config/wizard"), caFile = join(f.root, "ingress-ca.pem");
  const issuer = await readFile(join(selected.issuerDir, "issuer-ed25519.pkcs8.der"));
  const sign = <T>(body: T) => signRecord(body, trust, issuer);
  const { communityId, enrollmentId } = ids;
  const plan = (host: string) => writeFile(join(f.root, "web2-original.json"), JSON.stringify(sign({
    schema: "pirate.linux-web2-install-plan/1", installationId: host, draft: {
      origin, configuration: { communityId, installationId: ids.installationId }, enrollment: { enrollmentId, communityId },
    },
  })), { mode: 0o600 });
  await plan(installationId);
  await writeFile(caFile, rootCertificates.join("\n"), { mode: 0o600 });
  const ordinary = await prepareHostEns({ ...installer.request, installationId, communityId,
    hostname: selected.hostname }, request => hostEnsName(request, async () => ({ kind: "none" })));
  assert.equal(ordinary.state, "ready");
  const { receipt, ensConfig } = JSON.parse(await readFile(admissionFile, "utf8")).body;
  const rootCid = receipt.rootCid;
  const results: string[] = [], reads: string[] = [];
  const approval = join(wizard, "primary-approval.json");
  f.setApplicationHandler((req, res) => {
    if (req.headers["x-pirate-ens-mirror"] === "1")
      reads.push([req.method, req.headers.host, req.url, req.headers.accept].join(" "));
    res.end(JSON.stringify({ schema: "pirate.community-client-config/1", communityId,
      canonicalOrigin: origin, mirrors: [ordinary.rootCid, rootCid] }));
  });
  const provider = syntheticProvider(rootCid, ordinary.rootCid, siteKeyLabel(installationId), true);
  const selection = { origin, communityId: bytes32(communityId) };
  const policy = { ...binding, schema: "pirate.web2-runtime-binding-policy/1" as const, bindingDirectory: f.root,
    hostFingerprint: ingress.tls.placement.hostFingerprint,
    publisherCustody: { keyReference: "fixture", publisher: "fixture", generation: 1 } };
  await mkdir(join(wizard, "ens-mirror"), { mode: 0o700 });
  await writeFile(join(wizard, "ens-mirror/filebase-ipns.token"), "invented-token", { mode: 0o600 });
  let now = 1_800_000_000;
  const control = await acquireWeb2ServiceControl(installer.at("state"), installationId);
  const open = async (listener = false) => {
    const file = listener ? ordinary.admissionFile : admissionFile;
    const port = listener ? Number(new URL(f.ingress.upstream).port) : ingress.httpsPort;
    const body = listener ? { ...policy, ingress: { ...f.ingress, origin, httpsPort: port },
      ensMirrorAdmissionSha256: hash(await readFile(file)), graph: { ...binding.graph,
        applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([ordinary.rootCid]) }] } } : policy;
    const mirror = await openInstalledCommunityEnsMirror(listener ? installer.at("state") : wizard,
      { policy: sign(body), trust, lease: control.lease }, { admissionFile: file, clock: () => now,
        canonicalIngress: { port, caFile }, fetcher: provider.fetcher });
    assert(mirror);
    return mirror;
  };
  try {
    const listener = await open(true);
    try {
      assert.equal((await listener.setup.read(selection)).mirrorAdmission, "unavailable");
      await writeFile(caFile, await readFile(f.ingress.upstreamCaFile));
      assert.equal((await listener.setup.read(selection)).mirrorAdmission, "admitted");
      await writeFile(caFile, rootCertificates.join("\n"));
      results.push("ordinary CA");
    } finally { await listener.close(); }
    const member = await open();
    try {
      reads.length = 0;
      const publish = () => member.setup.act("ens-publish", { confirmPublish: true,
        expectedEns: ensConfig.ens, expectedRootCid: rootCid, expectedCarSha256: receipt.carSha256 }, selection);
      await rename(approval, approval + ".held");
      await assert.rejects(publish(), /ens_mirror_admission_required/);
      assert.deepEqual(provider.calls, []);
      assert.deepEqual(reads, []);
      await rename(approval + ".held", approval);
      assert.equal((await publish()).state, "published");
      assert(reads.length >= 2);
      assert.deepEqual(provider.writes, ["/ipfs/" + rootCid]);
      results.push("published");
    } finally { await member.close(); }
    now += 86_400;
    const renewal = await open();
    try {
      const calls = provider.calls.length;
      async function refused(reason: string) {
        assert.deepEqual(await renewal.setup.renewIfDue(), { outcome: "skipped", reason: "origin_unavailable" });
        assert.equal(provider.calls.length, calls);
        results.push(reason);
      }
      const leaf = await readFile(tlsCertFile);
      await writeFile(tlsCertFile, await readFile(f.ingress.upstreamCaFile));
      await refused("changed leaf refused");
      await writeFile(tlsCertFile, leaf);
      await plan("other-host");
      await refused("wrong installation refused");
      await plan(installationId);
      await rename(approval, approval + ".held");
      await refused("missing approval refused");
      await rename(approval + ".held", approval);
      const before = reads.length;
      assert.equal((await renewal.setup.renewIfDue()).outcome, "renewed");
      assert(reads.length > before);
      for (const read of reads)
        assert.equal(read, "GET " + selected.hostname + " /.well-known/pirate-client.json application/json");
      assert.deepEqual(provider.writes, Array(2).fill("/ipfs/" + rootCid));
      results.push("renewed");
    } finally { await renewal.close(); }

    // A valid listener on the same name and key would strand the signed
    // phone ingress on restart. Neither the command nor a direct proposal
    // may substitute it for the member page after a successful renewal.
    assert.notEqual(sourceHead, receipt.sourceCommit);
    const bootstrap = installer.at("listener-upgrade.json");
    await writeFile(bootstrap, JSON.stringify({ root: selected.release, files: installer.files, sourceHead }), { mode: 0o600 });
    const release: Web2BootstrapRelease = JSON.parse(await readFile(bootstrap, "utf8"));
    await assert.rejects(checkHostEnsInputs({ ...selected, bootstrap }), /host_setup_ens_member_changed/);
    const candidate = await prepareHostEns({ ...installer.request, bootstrap, installationId, communityId,
      hostname: selected.hostname, ensName: selected.ensName, ensKey: { label: ensConfig.keyLabel, ipns } },
      request => hostEnsName(request, async () => ({ kind: "ipns", ipns })));
    assert.equal(candidate.state, "ready");
    assert.equal(candidate.content, "ipns");
    assert.notEqual(candidate.rootCid, rootCid);
    const prior = { ...policy, generation: 2, target: { ...policy.target },
      graph: { ...policy.graph, releaseRoot: selected.release } };
    const file = candidate.admissionFile, sha256 = hash(await readFile(file));
    const installed = { prior, trust, wizardDirectory: wizard, admissionFile };
    const journal = join(wizard, "ens-mirror/web2-ens-mirror-original.json");
    const saved = await readFile(journal);
    const calls = [...provider.calls];
    const { ipv4 } = ingress.tls.placement;
    // Feed the installed facts reader two signed installations. The primary
    // without ENS has neither a phone entrance nor a mirror binding.
    for (const option of ["--update-ens-page", "--names"]) {
      const adding = option === "--names";
      const state = installer.at(adding ? "state/primary" : "state/member");
      const current = join(state, "boot.json"), backend = join(state, "service-secrets/backend.json");
      const runtimeProfileFile = join(state, "profile.json"), currentAdmissionFile = join(state, "admission.json");
      const wizardDirectory = adding ? join(state, "wizard") : wizard;
      const expiresAt = Date.now() + 86_400_000, root = join(state, "installed");
      const write = (file: string, body: object) => writeFile(file, JSON.stringify(body), { mode: 0o600 });
      await mkdir(join(state, "service-secrets"), { recursive: true, mode: 0o700 });
      if (adding) await mkdir(wizardDirectory, { mode: 0o700 });
      await write(current, { trust, release: sign({ root }), runtimeProfileFile });
      await write(runtimeProfileFile, { frontPort: 4100, innerPort: 4101, wizardDirectory });
      await write(currentAdmissionFile, sign({ expiresAt }));
      const { phone, ...withoutPhone } = ingress;
      assert(phone);
      const { ensMirrorAdmissionSha256, ...base } = prior;
      const bindingPolicy = sign({ ...base, currentAdmissionFile, expiresAt,
        ingress: adding ? withoutPhone : ingress,
        ...(!adding && { ensMirrorAdmissionSha256 }),
        graph: { ...prior.graph, releaseRoot: root, readbackKeyFile: join(state, "sockets/readback"),
          stateRoots: { database: join(state, "db") }, applicationBindings: adding ? [] : prior.graph.applicationBindings },
        target: { stateRoot: state, resourceDirectory: join(state, "resources"), maintenanceDirectory: join(state, "maintenance"),
          containers: [{ key: "app", name: "app", user: "1000:1000", argv: ["/bin/app"], network: "net", ports: [] }] },
      });
      await write(backend, { bindingPolicy, wizardDirectory, controlDirectory: join(state, "control"), dns: { serverIpv4: ipv4 },
        ...(!adding && { ensMirrorAdmissionFile: admissionFile }) });
      const bytes = await readFile(backend);
      const site = { current, installationId, origin, release: selected.release, bindingDirectory: f.root,
        handoff: true, plainPlan: "ordinary", ensName: selected.ensName };
      const { stdout } = await promisify(execFile)("/usr/bin/python3", ["-I", "-B", "test/fixtures/ens-page-command.py",
        process.execPath, JSON.stringify(site), option]);
      assert.deepEqual(JSON.parse(stdout), { checked: option, names: {} });
      assert.deepEqual(await readFile(backend), bytes);
      assert.deepEqual(await readFile(journal), saved);
    }
    await assert.rejects(reviewEnsPageChange(installed, { action: "replace", file, sha256 }, release, communityId),
      /web2_upgrade_ens_member_approval_required/);
    const addition = { admission: { file, sha256 }, trust, installationId, canonicalOrigin: origin, communityId,
      sourceHead, listed: [], ingress: { ...ingress, phone: undefined } };
    await assert.rejects(readUpgradeEnsPage(addition), /web2_upgrade_ens_member_approval_required/);
    assert.deepEqual(await readUpgradeEnsPage({ ...addition, ingress: { ...f.ingress, origin } }),
      { ens: selected.ensName, mirrors: [candidate.rootCid] });
    assert.deepEqual(await readFile(journal), saved);
    assert.deepEqual(provider.calls, calls);
    assert.deepEqual(provider.writes, Array(2).fill("/ipfs/" + rootCid));
  } finally { await control.closeControl(); }
  return results;
}
