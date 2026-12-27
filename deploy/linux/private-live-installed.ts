/** A socket activation has no caller-selected parameters. Read the signed
 * installation again inside the isolated peer, before touching its right. */
import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal, web2NativeUpgrade, web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";
import { hash } from "./backend-state.ts";
import { canonicalDigest, readPrivateJSON, readPrivateText, verifyRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { HostIdentities } from "./web2-host-keys.ts";
import { requireLiveGraph, selectsPaidLive } from "./web2-live-release.ts";
import { readWeb2HostAdmission } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { preparePrivateLiveService } from "./private-live-service.ts";

interface Installation {
  policy: Web2RuntimeBindingPolicy;
  trust: TrustAnchor;
  identities: HostIdentities;
  writerFiles: Record<string, string>;
}

async function checkWriter(files: Installation["writerFiles"]) {
  const lib = "/opt/pirate-writer/", etc = "/etc/pirate-writer/";
  const digest = async (path: string) => {
    assert.equal(await realpath(path), path);
    return hash(await readFile(path));
  };
  for (const name of ["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py"])
    assert.equal(await digest(lib + name), files[name], "live_writer_outdated");
  const stamp = process.env.CREDENTIALS_DIRECTORY;
  assert(stamp);
  const publicBytes = await readFile(etc + "public.json");
  const parts = [await digest("/etc/systemd/system/pirate-writer-proxy.service"), files["bee-proxy.mjs"],
    files["viewer-pieces.mjs"], hash(publicBytes), await digest(lib + "node")];
  assert.equal(await readFile(join(stamp, "started"), "utf8"), JSON.stringify(hash(parts.join(""))), "live_writer_outdated");
  const proxy = JSON.parse(publicBytes.toString("utf8"));
  assert.deepEqual(proxy.sites, JSON.parse(await readFile(etc + "sites.json", "utf8")));
  return proxy;
}

export async function installedPlayback(raw: string) {
  const { policy, trust, identities, writerFiles } = JSON.parse(raw) as Installation;
  const { live, bindingDirectory, nativeRuntimeDirectory: runtime, ingress } = policy;
  assert(selectsPaidLive(live) && live.privateWriter && ingress.tls.kind === "hns-primary" && !ingress.writer);
  const launch = await readPrivateJSON<Web2LaunchConfiguration>(join(bindingDirectory, "web2-launch.json"), 16 * 1024 ** 2);
  assert.deepEqual(launch.trust, trust);
  const release = verifyRecord(launch.release, trust);
  assert.equal(release.schema, "pirate.complete-linux-web2-release/1");
  assert.deepEqual(web2ApplicationReleaseBody(release), verifyRecord(launch.applicationRelease, trust));
  assert(launch.privateRuntimeDirectory === runtime && launch.currentAdmissionFile === policy.currentAdmissionFile);
  const { graph } = release;
  requireLiveGraph(policy, graph);
  const record = await readPrivateJSON(join(bindingDirectory, "web2-original.json"));
  const upgrade = launch.upgradeDigest === undefined ? undefined : await web2NativeUpgrade(
    await readPrivateText(join(bindingDirectory, "web2-upgrade.json")),
    await readPrivateText(join(bindingDirectory, "web2-original-native.json")));
  const original = upgrade?.original ?? await web2NativeOriginal(JSON.stringify({
    schema: "pirate.web2-native-application-original/1", trust, record, release: launch.applicationRelease,
    durableScope: graph.durableScope,
  }));
  assert.deepEqual(original.trust, trust);
  assert.deepEqual(original.record, record);
  if (upgrade) {
    assert.equal(upgrade.upgradeDigest, launch.upgradeDigest);
    assert.deepEqual(upgrade.upgrade.release, launch.applicationRelease);
  }
  const activePlan = upgrade?.upgrade.record.body ?? original.record.body;
  const { generation, installationId, draft, targetDigest, hostFingerprint, planId } = activePlan;
  assert(activePlan.releaseArtifactDigest === release.artifactDigest && activePlan.releaseSourceDigest === release.sourceDigest &&
    hostFingerprint === policy.hostFingerprint && generation === launch.minimumGeneration);
  assert.equal(original.record.body.targetDigest, canonicalDigest({ target: policy.target, ingress, nativeRuntimeDirectory: runtime }));
  const admission = await readWeb2HostAdmission({ path: policy.currentAdmissionFile, trust, now: Date.now, installationId,
    draft, releaseArtifactDigest: release.artifactDigest, targetDigest, hostFingerprint, minimumGeneration: generation, planId });
  assert.equal(admission.generation, generation);
  const proxy = await checkWriter(writerFiles);
  const { feedOwner, serviceIP, serviceHash, playbackHash } = live.privateWriter;
  const site = identities.hostname, origin = policy.origin;
  assert.deepEqual(proxy.sites, [{ id: site.replaceAll(".", "-").slice(0, 54).replace(/-+$/, ""),
    serviceIP, serviceHash, playbackHash, feedOwner: feedOwner.slice(2), allowedOrigins: [origin] }]);
  assert(live.swarmNodeUrl === "https://" + proxy.writerHost && live.swarmGatewayUrl === "https://" + proxy.gatewayHost);
  // The initial policy commits the immutable Live projection. Both the
  // successor and the original have to carry those same roles and paths.
  return preparePrivateLiveService({ policy, graph, original, originalDigest: nativeDigest(original), activePlan,
    identities, admission: { site, origin, feedOwner, serviceIP, serviceHash, playbackHash },
    playbackTokenFile: join(policy.target.stateRoot, "private-playback/token") }, generation).config;
}
