/** A socket activation has no caller-selected parameters. Read the signed
 * installation again inside the isolated peer, before touching its right. */
import assert from "node:assert/strict";
import { lstat, readdir, readlink, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal, web2NativeUpgrade, web2ApplicationReleaseBody } from "../../packages/community/web2-native-business-binding.ts";
import { hash } from "./backend-state.ts";
import { canonicalDigest, readPrivateJSON, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import type { HostIdentities } from "./web2-host-keys.ts";
import { requireLiveGraph, selectsPaidLive } from "./web2-live-release.ts";
import { verifyWeb2HostAdmission, type Web2HostAdmission } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { exact, object } from "../../packages/community/common.ts";
import { authorPaths, authorUid, preparePrivateLiveService, type PrivateLiveServiceConfig } from "./private-live-service.ts";

export interface Installation {
  policy: Web2RuntimeBindingPolicy;
  trust: TrustAnchor;
  identities: HostIdentities;
  writerFiles: Record<string, string>;
}

async function checkWriter(files: Installation["writerFiles"]) {
  const lib = "/opt/pirate-writer/", etc = "/etc/pirate-writer/";
  // Rehash once at admission. Check the same inodes, including change
  // times, around that read and on every subsequent custody check.
  const pinned = new Map<string, string>();
  async function identity(path: string) {
    const s = await lstat(path, { bigint: true });
    assert(s.isFile() && await realpath(path) === path);
    return [s.dev, s.ino, s.ctimeNs, s.size].join("/");
  }
  const bytes = async (path: string) => {
    pinned.set(path, await identity(path));
    return readFile(path);
  };
  const digest = async (path: string) => hash(await bytes(path));
  for (const name of ["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py"])
    assert.equal(await digest(lib + name), files[name], "live_writer_outdated");
  const stamp = process.env.CREDENTIALS_DIRECTORY;
  assert(stamp);
  const publicBytes = await bytes(etc + "public.json");
  const parts = [await digest("/etc/systemd/system/pirate-writer-proxy.service"), files["bee-proxy.mjs"],
    files["viewer-pieces.mjs"], hash(publicBytes), await digest(lib + "node")];
  assert.equal((await bytes(join(stamp, "started"))).toString("utf8"), JSON.stringify(hash(parts.join(""))), "live_writer_outdated");
  const proxy = JSON.parse(publicBytes.toString("utf8"));
  assert.deepEqual(proxy.sites, JSON.parse((await bytes(etc + "sites.json")).toString("utf8")));
  async function current() {
    await Promise.all(Array.from(pinned, async ([path, pin]) => assert.equal(await identity(path), pin)));
  }
  await current();
  return { proxy, current };
}

export async function liveRecords(configPath: string, bindingDirectory: string, admission: string) {
  const launch = await readPrivateJSON<Web2LaunchConfiguration>(configPath, 16 * 1024 ** 2);
  const record = await readPrivateJSON(join(bindingDirectory, "web2-original.json"));
  return { launch, record, admission: await readPrivateJSON<SignedRecord<Web2HostAdmission>>(admission),
    ...(launch.upgradeDigest === undefined ? {} : {
      upgrade: await readPrivateText(join(bindingDirectory, "web2-upgrade.json")),
      original: await readPrivateText(join(bindingDirectory, "web2-original-native.json")),
    }) };
}
export type LiveRecords = Awaited<ReturnType<typeof liveRecords>>;

export async function installedPlayback(raw: string) {
  const selected = JSON.parse(raw) as Installation;
  exact(object(selected), ["policy", "trust", "identities", "writerFiles"]);
  const { bindingDirectory, currentAdmissionFile } = selected.policy;
  const records = await liveRecords(join(bindingDirectory, "web2-launch.json"), bindingDirectory, currentAdmissionFile);
  const verified = await verifyLiveRecords(selected, records);
  await isolated(selected.policy, "reader");
  return verified.config;
}

// The launcher cannot select an alternate file on the author host.
export async function verifyLiveRecords(selected: Installation, records: LiveRecords) {
  const { policy, trust, identities, writerFiles } = selected;
  const { live, nativeRuntimeDirectory: runtime, ingress } = policy;
  assert(selectsPaidLive(live) && live.privateWriter && ingress.tls.kind === "hns-primary" && !ingress.writer);
  const { launch, record } = records;
  exact(object(records), ["launch", "record", "admission", ...(launch.upgradeDigest === undefined ? [] : ["upgrade", "original"])]);
  assert(launch.schema === "pirate.linux-web2-launch/1" && launch.maintenanceDirectory === policy.target.maintenanceDirectory);
  assert.deepEqual(launch.trust, trust);
  const release = verifyRecord(launch.release, trust);
  assert.equal(release.schema, "pirate.complete-linux-web2-release/1");
  assert.deepEqual(web2ApplicationReleaseBody(release), verifyRecord(launch.applicationRelease, trust));
  assert(launch.privateRuntimeDirectory === runtime && launch.currentAdmissionFile === policy.currentAdmissionFile);
  const { graph } = release;
  requireLiveGraph(policy, graph);
  const upgrade = launch.upgradeDigest === undefined ? undefined :
    await web2NativeUpgrade(records.upgrade!, records.original!);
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
  const admission = () => {
    const value = verifyWeb2HostAdmission({ trust, now: Date.now, installationId, draft,
      releaseArtifactDigest: release.artifactDigest, targetDigest, hostFingerprint, minimumGeneration: generation, planId },
      records.admission);
    assert.equal(value.generation, generation);
  };
  admission();
  const { proxy, current } = await checkWriter(writerFiles);
  const { feedOwner, serviceIP, serviceHash, playbackHash } = live.privateWriter;
  const site = identities.hostname, origin = policy.origin;
  assert.deepEqual(proxy.sites, [{ id: site.replaceAll(".", "-").slice(0, 54).replace(/-+$/, ""),
    serviceIP, serviceHash, playbackHash, feedOwner: feedOwner.slice(2), allowedOrigins: [origin] }]);
  assert(live.swarmNodeUrl === "https://" + proxy.writerHost && live.swarmGatewayUrl === "https://" + proxy.gatewayHost);
  // The initial policy commits the immutable Live projection. Both the
  // successor and the original have to carry those same roles and paths.
  const config = preparePrivateLiveService({ policy, graph, original, originalDigest: nativeDigest(original), activePlan,
    identities, admission: { site, origin, feedOwner, serviceIP, serviceHash, playbackHash },
    playbackTokenFile: join(policy.target.stateRoot, "private-playback/token") }, generation).config;
  return { config, identity: (JSON.parse(config) as PrivateLiveServiceConfig).identity,
    async current() {
      admission();
      await current();
    } };
}

export async function isolated(policy: Web2RuntimeBindingPolicy, role: "reader" | "author") {
  const { nativeRuntimeDirectory: runtime, target, installationId } = policy;
  const { root } = authorPaths(installationId);
  const reader = role === "reader";
  assert(process.geteuid!() === (reader ? 1000 : authorUid));
  assert(process.pid === 1 || (process.pid === 2 && process.ppid === 1));
  const pid = await readlink("/proc/self/ns/pid");
  assert(pid !== "pid:[4026531836]" && pid === await readlink("/proc/1/ns/pid"));
  const status = await readFile("/proc/self/status", "utf8");
  for (const field of ["CapEff", "CapPrm", "CapBnd", "CapAmb"]) assert(new RegExp("^" + field + ":\\s+0+$", "m").test(status));
  assert(/^NoNewPrivs:\s+1$/m.test(status));
  const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").map(s => s.split(" "));
  const mounted = (path: string, mode?: string) => mounts.some(m => m[4] === path && (!mode || m[5]!.split(",").includes(mode)));
  const stamp = process.env.CREDENTIALS_DIRECTORY;
  assert(stamp && mounted(stamp, "ro"));
  const masked = reader ? [join(target.stateRoot, "inputs"), "/run/pirate-live-author", "/var/lib/pirate-live-author"]
    : [target.stateRoot, runtime, policy.graph.releaseRoot];
  for (const path of masked) {
    assert(mounted(path) && ((await lstat(path)).mode & 0o777) === 0);
    await readdir(path).then(() => assert.fail("private_live_accessible"),
      (e: NodeJS.ErrnoException) => assert(e.code === "EACCES"));
  }
  for (const path of ["/var/lib/pirate-web2-keys", "/var/lib/pirate-web2-setup", "/run/docker.sock"]) {
    const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => { assert(e.code === "ENOENT"); });
    if (stat) assert(mounted(path) && (stat.mode & 0o777) === 0);
  }
  if (reader) {
    assert(mounted(runtime, "ro") && mounted(join(runtime, "private-live"), "rw"));
    assert.deepEqual(await readdir(runtime), ["private-live"]);
  } else {
    assert(mounted(root, "ro") && mounted("/var/lib/pirate-live-author", "ro"));
    assert(process.execPath === join(root, "toolchain/node") &&
      process.argv[1] === join(root, "source/deploy/bee-writer/private-live-author.ts"));
  }
}
