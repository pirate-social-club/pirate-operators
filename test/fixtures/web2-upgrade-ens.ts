import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { create as digest } from "multiformats/hashes/digest";
import type { Hex } from "viem";
import { canonical } from "../../packages/community/common.ts";
import { hostEnsFolder } from "../../deploy/linux/web2-host-ens-setup.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import { hash } from "../../deploy/linux/backend-state.ts";
import { canonicalDigest, readPrivateJSON, signRecord, type SignedRecord, type TrustAnchor } from "../../deploy/linux/installed-records.ts";
import { openInstalledCommunityEnsMirror } from "../../deploy/linux/web2-ens-mirror.ts";
import type { Web2RuntimeBindingPolicy } from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { extractConfiguredMirrors } from "../../deploy/linux/web2-state-preserving-upgrade.ts";
import { ipns, keyLabel, syntheticProvider } from "./web2-ens-provider.ts";

const ens = "community-test.eth", archive = "invented archive", carSha256 = hash(archive);
const older = CID.createV1(0x70, digest(0x12, Buffer.from(hash("older"), "hex"))).toString();

/** Both releases serve the same page on the same retained key. */
export async function installEnsPage(root: string, policy: Web2RuntimeBindingPolicy, trust: TrustAnchor,
  signingKey: Uint8Array, communityId: Hex, sourceCommit: string, rootCid: string) {
  const { installationId, origin: canonicalOrigin } = policy;
  const carFile = join(root, "site.car"), file = join(root, "ens-admission.json");
  await writeFile(carFile, archive, { mode: 0o600 });
  const admission = JSON.stringify(signRecord({
    schema: "pirate.web2-ens-mirror-admission/1", installationId, canonicalOrigin, carFile,
    receipt: { schema: "pirate.listener-offline-check/1", canonicalOrigin, expectedCommunityId: communityId,
      sourceCommit, rootCid, carSha256, releaseManifestSha256: "cd".repeat(32) },
    ensConfig: { rpcUrl: "https://ens-rpc.example", keyLabel, expectedIpns: ipns, allowCreate: false, ens },
  }, trust, signingKey));
  await writeFile(file, admission, { mode: 0o600 });
  policy.ensMirrorAdmissionSha256 = hash(admission);
  policy.graph.applicationBindings.push({ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([rootCid]) });
  return file;
}

export async function firstPublish(backendFile: string, communityId: Hex, rootCid: string, applied: boolean | "conflict" | "legacy") {
  const backend = () => readPrivateJSON<{
    installationId: string; controlDirectory: string; wizardDirectory: string; trust: TrustAnchor;
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; ensMirrorAdmissionFile: string;
    canonicalIngress: { port: number; caFile: string };
  }>(backendFile, 16 * 1024 ** 2);
  const prior = await backend(), folder = join(prior.wizardDirectory, "ens-mirror");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, "filebase-ipns.token"), "invented-token", { mode: 0o600 });
  const path = join(folder, "web2-ens-mirror-original.json"), journal = () => readFile(path, "utf8");
  const provider = syntheticProvider(rootCid, older);
  const writes = () => provider.calls.filter(call => call === "name/publish").length;
  let now = 1_797_900_000;
  async function act(renew = false, candidate?: SignedRecord<Web2RuntimeBindingPolicy>, confirmPublish = true) {
    const service = await backend(), policy = candidate ?? service.bindingPolicy, origin = policy.body.origin;
    const control = await acquireWeb2ServiceControl(service.controlDirectory, service.installationId);
    try {
      const mirror = await openInstalledCommunityEnsMirror(service.wizardDirectory,
        { policy, trust: service.trust, lease: control.lease }, {
          admissionFile: service.ensMirrorAdmissionFile, canonicalIngress: service.canonicalIngress,
          fetcher: provider.fetcher, clock: () => now,
          clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
            canonicalOrigin: origin, communityId, mirrors: extractConfiguredMirrors(policy.body.graph) }),
        });
      assert(mirror);
      try {
        if (renew) return (await mirror.setup.renewIfDue()).outcome;
        return (await mirror.setup.act("ens-publish", { confirmPublish, expectedEns: ens,
          expectedRootCid: rootCid, expectedCarSha256: carSha256 }, { communityId, origin })).state;
      } finally { await mirror.close(); }
    } finally { await control.closeControl(); }
  }
  const conflict = applied === "conflict";
  if (conflict) provider.fault.targetOnImport = CID.createV1(0x70, digest(0x12, Buffer.from(hash("third"), "hex"))).toString();
  else provider.dropReply(applied === true);
  assert.equal(await act(), "unavailable");
  assert.equal(writes(), conflict ? 0 : 1);
  if (conflict) {
    assert.equal(provider.target(), "/ipfs/" + provider.fault.targetOnImport);
    assert.equal(JSON.parse(await journal()).pendingWrite.first.conflict, true);
    provider.changeTarget();
  }
  assert.equal(provider.target(), "/ipfs/" + (applied === true ? rootCid : older));
  if (applied === "legacy") {
    // Reproduce the previous journal format, bound to the complete signed policy body.
    const policy = prior.bindingPolicy.body;
    const { installationId, origin, publisherCustody, ensMirrorAdmissionSha256 } = policy;
    const identity = canonicalDigest({ trust: prior.trust, installationId, origin, publisherCustody });
    const pagePin = canonicalDigest({ identity, ensMirrorAdmissionSha256, ipns });
    const old = JSON.parse(await journal());
    old.pendingWrite.first = { target: older, pin: canonicalDigest({ pagePin, target: older, policy, installedKey: ipns }) };
    await writeFile(path, JSON.stringify(old));
  }
  const saved = await journal();
  assert.equal(JSON.parse(saved).pendingWrite.first.target, older);
  assert.equal(await act(true), "skipped");
  return {
    path, journal, saved, writes,
    async checkHeld() {
      assert.equal(await act(true), "skipped");
      await assert.rejects(act(false, undefined, false), /confirmation_required/);
      assert.equal(await journal(), saved);
      assert.equal(writes(), conflict ? 0 : 1);
    },
    publish: (policy?: SignedRecord<Web2RuntimeBindingPolicy>) => act(false, policy),
    async resolve() {
      assert.equal(await journal(), saved);
      assert.equal(writes(), 1);
      assert.equal(await act(), "published");
      assert.equal(writes(), 2);
      // A confirmed refresh keeps the original timeout, without first-write authority.
      const confirmed = JSON.parse(await journal());
      assert.equal(confirmed.published.rootCid, rootCid);
      assert.equal(confirmed.published.ipns, ipns);
      assert.ok(confirmed.publicationPin);
      assert.deepEqual(confirmed.pendingWrite, { ipns, rootCid, startedAt: 1_797_900_000, refreshed: true });
    },
    async loseRenewal() {
      now += 86_400;
      provider.dropReply();
      assert.equal(await act(true), "failed");
      assert.equal(writes(), 3);
      const state = JSON.parse(await journal());
      assert.ok(state.published && state.pendingWrite && !state.pendingWrite.first);
    },
  };
}

// Installed setup layout. A missing pin, swapped key, different archive,
// unconfirmed write or third target must never amount to approval of page B.
export async function setupPage(root: string, policy: Web2RuntimeBindingPolicy, trust: TrustAnchor,
  signingKey: Uint8Array, communityId: Hex, release: Web2BootstrapRelease, next = false) {
  const { installationId, origin } = policy;
  const bytes = next ? "next archive" : archive;
  const rootCid = CID.createV1(0x70, digest(0x12, Buffer.from(hash(bytes), "hex"))).toString();
  const ensConfig = { ens, rpcUrl: "https://ens-rpc.example", keyLabel: "pirate-" + installationId,
    allowCreate: !next, ...(next ? { expectedIpns: ipns } : {}) };
  const dir = join(root, "keys/ens", hostEnsFolder(ensConfig, origin, communityId, release));
  const carFile = join(dir, "page/car/site.car"), file = join(dir, "admission.json");
  await mkdir(join(dir, "page/car"), { recursive: true, mode: 0o700 });
  await writeFile(carFile, bytes, { mode: 0o600 });
  const receipt = { schema: "pirate.listener-offline-check/1", canonicalOrigin: origin, expectedCommunityId: communityId,
    sourceCommit: release.sourceHead, rootCid, carSha256: hash(bytes), releaseManifestSha256: hash("manifest " + bytes) };
  const signed = signRecord({ schema: "pirate.web2-ens-mirror-admission/1", installationId, canonicalOrigin: origin,
    carFile, receipt, ensConfig }, trust, signingKey);
  const text = canonical(signed) + "\n";
  await writeFile(file, text, { mode: 0o600 });
  if (!next) {
    policy.ensMirrorAdmissionSha256 = hash(text);
    policy.graph.applicationBindings.push({ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([rootCid]) });
  }
  return { file, sha256: hash(text), rootCid, carFile };
}

export async function installedPages(backendFile: string, communityId: Hex) {
  const backend = () => readPrivateJSON<{
    installationId: string; controlDirectory: string; wizardDirectory: string; trust: TrustAnchor;
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; ensMirrorAdmissionFile: string;
    bootstrap: SignedRecord<Web2BootstrapRelease>; canonicalIngress: { port: number; caFile: string };
  }>(backendFile, 16 * 1024 ** 2);
  const prior = await backend(), dir = join(prior.wizardDirectory, "ens-mirror");
  const signed = join(prior.ensMirrorAdmissionFile, "../../../signed");
  await mkdir(signed, { recursive: true, mode: 0o700 });
  await writeFile(join(signed, "binding-policy.json"), JSON.stringify(prior.bindingPolicy), { mode: 0o600 });
  await writeFile(join(signed, "bootstrap.json"), JSON.stringify(prior.bootstrap), { mode: 0o600 });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "filebase-ipns.token"), "synthetic-token", { mode: 0o600 });
  const path = join(dir, "web2-ens-mirror-original.json"), journal = () => readFile(path, "utf8");
  const [a] = extractConfiguredMirrors(prior.bindingPolicy.body.graph);
  const provider = syntheticProvider(a!, older, "pirate-" + prior.installationId, true);
  let now = 1_800_000_000;
  async function act(action: "publish" | "renew" | "decline", b?: string) {
    const service = await backend(), policy = service.bindingPolicy, origin = policy.body.origin;
    const control = await acquireWeb2ServiceControl(service.controlDirectory, service.installationId);
    try {
      const mirror = await openInstalledCommunityEnsMirror(service.wizardDirectory, { policy, trust: service.trust, lease: control.lease }, {
        admissionFile: service.ensMirrorAdmissionFile, canonicalIngress: service.canonicalIngress,
        fetcher: provider.fetcher, clock: () => now,
        clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
          canonicalOrigin: origin, communityId, mirrors: extractConfiguredMirrors(policy.body.graph) }),
      });
      assert(mirror);
      try {
        if (action === "renew") {
          now += 86_400;
          return (await mirror.setup.renewIfDue()).outcome;
        }
        return (await mirror.setup.act("ens-publish", { confirmPublish: action === "publish", expectedEns: ens,
          expectedRootCid: b ?? a, expectedCarSha256: b ? hash("next archive") : carSha256 }, { communityId, origin })).state;
      } finally { await mirror.close(); }
    } finally { await control.closeControl(); }
  }
  assert.equal(await act("publish"), "published");
  assert.equal(provider.target(), "/ipfs/" + a);
  const before = await journal();
  assert.equal(JSON.parse(before).createdIpns, ipns);
  assert.ok(JSON.parse(before).publicationPin);
  provider.calls.length = 0;
  return { a, provider, act, before, journal, prior, path };
}
