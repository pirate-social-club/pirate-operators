// Only the installed launcher, after its release, original, current
// admission and custody checks, can supply these inputs. No HTTP or graph
// setting selects the service. Preparing it has no filesystem effects.
import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import type { Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { hash, installationReference } from "./backend-state.ts";
import type { NativeGraph } from "./full-native-config.ts";
import type { HostIdentities } from "./web2-host-keys.ts";
import { systemdRuntimeDirectoryName } from "./web2-host-provision.ts";
import { requireLiveGraph, selectsPaidLive } from "./web2-live-release.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { writerIngressFrom } from "./writer-ingress.ts";

export interface PrivateLiveServiceConfig {
  directory: string;
  uid: number;
  identity: {
    hostInstallationId: string; durableScope: string; generation: number; originalDigest: string;
    feedOwner: string; nodeUrl: string; gatewayUrl: string; paidOwner: string; hostWallet: string;
  };
  serviceIP: string;
  playbackHash: string;
  playbackTokenFile: string;
  writerInputs: string;
}

interface VerifiedInstallation {
  policy: Web2RuntimeBindingPolicy;
  graph: NativeGraph;
  original: Web2NativeOriginal;
  originalDigest: string;
  activePlan: Web2InstallPlan;
  identities: HostIdentities;
  /** Present site admission, including the separate playback right. */
  admission: { site: string; origin: string; serviceIP: string; serviceHash: string; feedOwner: string; playbackHash: string };
  playbackTokenFile: string;
}

export function preparePrivateLiveService(input: VerifiedInstallation, generation = input.policy.generation) {
  const { policy, graph, original, originalDigest, activePlan, identities, admission } = input;
  const { installationId, live, ingress, nativeRuntimeDirectory: runtime } = policy;
  const { durableScope } = graph;
  assert(installationReference(installationId) && graph.installationId === installationId && policy.graph.installationId === installationId &&
    originalDigest === nativeDigest(original) && original.durableScope === durableScope &&
    policy.graph.durableScope === durableScope && identities.durableScope === durableScope &&
    /^[a-f0-9]{64}$/.test(durableScope) && Number.isSafeInteger(generation) && generation > 0 &&
    activePlan.generation === generation && original.record.body.generation === 1);
  if (generation === 1) assert(nativeDigest(activePlan) === nativeDigest(original.record.body));
  assert(identities.hostname && /^0x[0-9a-f]{64}$/.test(identities.communityId));
  const origin = "https://" + identities.hostname;
  assert(policy.origin === origin && ingress.origin === origin && admission.origin === origin &&
    admission.site === identities.hostname && new URL(origin).origin === origin);
  for (const plan of [original.record.body, activePlan]) {
    const { deployment, enrollment } = plan.draft;
    assert(plan.installationId === installationId && plan.durableScope === durableScope &&
      plan.draft.origin === origin && deployment.origin === origin &&
      enrollment.communityId === identities.communityId && deployment.directoryProfile.communityId === identities.communityId &&
      enrollment.installationId && enrollment.installationId === deployment.directoryProfile.installationId &&
      enrollment.installationId === original.record.body.draft.enrollment.installationId);
  }
  assert(nativeDigest(JSON.parse(graph.directoryRuntimeBinding)) === nativeDigest(activePlan.draft.deployment));

  requireLiveGraph(policy, graph);
  assert(selectsPaidLive(live) && live.nodeAuthTokenFile);
  const writer = live.privateWriter ? {
    siteIpv4: live.privateWriter.serviceIP, writerHost: new URL(live.swarmNodeUrl).host,
    gatewayHost: new URL(live.swarmGatewayUrl).host,
  } : writerIngressFrom(ingress.writer, ingress);
  if (live.privateWriter) {
    assert(ingress.tls.kind === "hns-primary" && !ingress.writer && ingress.tls.placement?.ipv4 === writer.siteIpv4);
    for (const key of ["serviceHash", "playbackHash", "feedOwner"] as const)
      assert(live.privateWriter[key] === admission[key]);
  }
  const { serviceIP, serviceHash, playbackHash } = admission;
  const { playbackTokenFile } = input;
  const writerInputs = dirname(live.nodeAuthTokenFile);
  assert(typeof playbackHash === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(playbackHash) && playbackHash !== serviceHash);
  for (const path of [live.nodeAuthTokenFile, live.feedKeyFile, playbackTokenFile])
    assert(typeof path === "string" && /^\/[a-zA-Z0-9_./-]+$/.test(path) && resolve(path) === path);
  assert(writerInputs !== "/" && dirname(live.feedKeyFile) === writerInputs &&
    playbackTokenFile !== writerInputs && !playbackTokenFile.startsWith(writerInputs + "/") &&
    !graph.secretBindings.some(b => b.path === playbackTokenFile));
  assert(live.swarmNodeUrl === "https://" + writer.writerHost && live.swarmGatewayUrl === "https://" + writer.gatewayHost &&
    serviceIP === writer.siteIpv4 && /^[a-f0-9]{64}$/.test(serviceHash) && serviceHash === identities.swarmTokenSha256 &&
    /^0x(?!0{40}$)[a-f0-9]{40}$/.test(admission.feedOwner) && admission.feedOwner === identities.addresses["live-feed"]);
  const feedOwner = admission.feedOwner.slice(2);
  const privateLive = { generation, originalDigest, feedOwner };
  const identity = { ...privateLive, hostInstallationId: installationId, durableScope,
    nodeUrl: live.swarmNodeUrl, gatewayUrl: live.swarmGatewayUrl,
    paidOwner: live.paidOwner.toLowerCase(), hostWallet: live.hostWallet.toLowerCase() };

  const applications = policy.target.containers.filter(c => c.key === "application");
  assert(applications.length === 1 && /^(0|[1-9][0-9]*):[0-9]+$/.test(applications[0]!.user));
  const uid = Number(applications[0]!.user.split(":")[0]);
  const directory = join(runtime, "private-live");
  for (const root of [runtime, ...policy.target.containers.flatMap(c => (c.mounts ?? []).map(m => m.source))])
    assert(playbackTokenFile !== root && !playbackTokenFile.startsWith(root + "/"), "private_live_credential_mounted");
  assert(dirname(graph.socket) === runtime && graph.socket === policy.graph.socket && resolve(runtime) === runtime &&
    Buffer.byteLength(join(directory, "community-live-writer.sock")) <= 107);
  const config = JSON.stringify({
    directory, uid, identity, serviceIP, playbackHash, playbackTokenFile, writerInputs,
  } satisfies PrivateLiveServiceConfig);
  const digest = hash(config);
  // Only this private rendering loses the ordinary writer credential. The
  // verified graph and all ordinary installations keep their existing bytes.
  const readerGraph = structuredClone(graph);
  readerGraph.secretBindings = readerGraph.secretBindings.filter(b => b.name !== "LIVE_SWARM_NODE_AUTH_TOKEN");

  function reader(raw: string) {
    const { bootId } = JSON.parse(raw);
    assert(typeof bootId === "string" && /^[a-f0-9]{64}$/.test(bootId) &&
      raw === JSON.stringify({ ...identity, bootId }));
    return { graph: structuredClone(readerGraph), bootId, privateLive: { ...privateLive } };
  }

  const unit = (paths: Program) => playbackUnit(paths, runtime, writerInputs, uid, digest, false);
  return { config, digest, unit, reader };
}

interface Program { node: string; program: string; configPath: string }

/** Stage only. No enablement, credential creation or fallback to a public listener.
 * The first setup release stays on disk when the upgrade command retires copies. */
export function playbackUnits(policy: Web2RuntimeBindingPolicy, digest: string) {
  const { nativeRuntimeDirectory: runtime, target, live, graph } = policy;
  assert(selectsPaidLive(live) && live.privateWriter && live.nodeAuthTokenFile && /^[a-f0-9]{64}$/.test(digest));
  const paths = { node: join(graph.releaseRoot, "toolchain/node"),
    program: join(graph.releaseRoot, "source/deploy/bee-writer/private-live-service.ts"),
    configPath: join(target.stateRoot, "private-playback/private-live.json") };
  const inputs = dirname(live.nodeAuthTokenFile);
  assert(inputs === join(target.stateRoot, "inputs"));
  const socket = ["[Unit]", "Description=Private Live playback connection", "",
    "[Socket]", "ListenStream=" + join(runtime, "private-live.sock"), "SocketUser=1000", "SocketMode=0600",
    "Accept=yes", "MaxConnections=1", "RemoveOnStop=yes", ""].join("\n");
  return { socket, service: playbackUnit(paths, runtime, inputs, 1000, digest, true) };
}

function playbackUnit(paths: Program, runtime: string, writerInputs: string, uid: number, digest: string, paired: boolean) {
  const { node, program, configPath } = paths;
  for (const path of [node, program, configPath])
    assert(/^\/[a-zA-Z0-9_./-]+$/.test(path) && resolve(path) === path);
  assert(uid === 1000 && program.endsWith("/deploy/bee-writer/private-live-service.ts"));
  return [
    "[Unit]",
    "Description=Private Live playback",
    "After=pirate-writer-proxy.service",
    ...(paired ? ["BindsTo=pirate-writer-proxy.service"] : []),
    "ConditionPathIsDirectory=" + runtime,
    "",
    "[Service]",
    "User=" + uid,
    ...(paired ? ["StandardInput=socket",
      "LoadCredential=started:/var/lib/pirate-writer-setup/started-pirate-writer-proxy.json"] : []),
    "RuntimeDirectory=" + systemdRuntimeDirectoryName(runtime) + "/private-live",
    "RuntimeDirectoryMode=0700",
    "RuntimeDirectoryPreserve=no",
    "UMask=0077",
    // The socket belongs to the application UID. Hide its inputs and
    // other processes' filesystem views from the peer using that UID.
    "InaccessiblePaths=" + writerInputs,
    "InaccessiblePaths=-/var/lib/pirate-web2-keys -/var/lib/pirate-web2-setup -/run/docker.sock",
    "PrivatePIDs=yes",
    "ProtectSystem=strict",
    "RestrictNamespaces=yes",
    "CapabilityBoundingSet=",
    "NoNewPrivileges=yes",
    "RestrictAddressFamilies=AF_UNIX AF_INET",
    "IPAddressDeny=any",
    "IPAddressAllow=127.0.0.1/32",
    "UnsetEnvironment=NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS",
    "ExecStart=" + [node, program, configPath, digest, ...(paired ? ["--installed"] : [])].join(" "),
    "StandardOutput=null",
    "StandardError=journal",
    // Only the launcher can replace both processes with a fresh shared boot.
    "Restart=no",
    "",
  ].join("\n");
}
