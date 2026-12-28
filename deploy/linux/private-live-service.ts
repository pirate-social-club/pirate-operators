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
import { authorPaths, authorStore, requirePrivateMounts, requireLiveGraph, selectsPaidLive } from "./web2-live-release.ts";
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
  assert(selectsPaidLive(live) && (live.privateWriter || live.nodeAuthTokenFile));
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
  const writerInputs = dirname(live.feedKeyFile);
  assert(typeof playbackHash === "string" && /^(?!0{64}$)[a-f0-9]{64}$/.test(playbackHash) && playbackHash !== serviceHash);
  for (const path of [live.nodeAuthTokenFile ?? live.feedKeyFile, live.feedKeyFile, playbackTokenFile])
    assert(typeof path === "string" && /^\/[a-zA-Z0-9_./-]+$/.test(path) && resolve(path) === path);
  assert(writerInputs !== "/" && (!live.nodeAuthTokenFile || dirname(live.nodeAuthTokenFile) === writerInputs) &&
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
 * The first setup release stays on disk when the upgrade command retires copies.
 * An upgrade that replaces the programs names root's own copy instead. */
export function playbackUnits(policy: Web2RuntimeBindingPolicy, digest: string, root = policy.graph.releaseRoot) {
  const { nativeRuntimeDirectory: runtime, target, live } = policy;
  assert(selectsPaidLive(live) && live.privateWriter && !live.nodeAuthTokenFile && /^[a-f0-9]{64}$/.test(digest));
  const paths = { node: join(root, "toolchain/node"),
    program: join(root, "source/deploy/bee-writer/private-live-service.ts"),
    configPath: join(target.stateRoot, "private-playback/private-live.json") };
  const inputs = dirname(live.feedKeyFile);
  assert(inputs === join(target.stateRoot, "inputs"));
  const socket = ["[Unit]", "Description=Private Live playback connection", "",
    "[Socket]", "ListenStream=" + join(runtime, "private-live.sock"), "SocketUser=1000", "SocketMode=0600",
    "Accept=yes", "MaxConnections=1", "RemoveOnStop=yes", ""].join("\n");
  return { socket, service: playbackUnit(paths, runtime, inputs, 1000, digest, true) };
}

// Ubuntu 24.04 has systemd 255, which ignores PrivatePIDs. So "!" starts unshare as
// root inside the unit's other limits. It makes the namespace with a /proc of its own,
// and setpriv gives up root and every capability before Node runs.
const isolation = ["CapabilityBoundingSet=CAP_SETGID CAP_SETPCAP CAP_SETUID CAP_SYS_ADMIN", "RestrictNamespaces=mnt pid",
  "NoNewPrivileges=yes"];
const isolate = (uid: number) => "ExecStart=!/usr/bin/unshare --pid --fork --mount-proc " +
  `/usr/bin/setpriv --reuid=${uid} --regid=${uid} --clear-groups --bounding-set=-all `;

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
    "CollectMode=inactive-or-failed",
    "",
    "[Service]",
    "User=" + uid,
    ...(paired ? ["StandardInput=socket", "TemporaryFileSystem=" + runtime + ":ro",
      "BindPaths=" + join(runtime, "private-live"),
      "InaccessiblePaths=/run/pirate-live-author /var/lib/pirate-live-author",
      "LoadCredential=started:/var/lib/pirate-writer-setup/started-pirate-writer-proxy.json"] : []),
    "RuntimeDirectory=" + systemdRuntimeDirectoryName(runtime) + "/private-live",
    "RuntimeDirectoryMode=0700",
    "RuntimeDirectoryPreserve=no",
    "UMask=0077",
    // The socket belongs to the application UID. Hide its inputs and
    // other processes' filesystem views from the peer using that UID.
    "InaccessiblePaths=" + writerInputs,
    "InaccessiblePaths=-/var/lib/pirate-web2-keys -/var/lib/pirate-web2-setup -/run/docker.sock",
    "ProtectSystem=strict",
    ...isolation,
    "RestrictAddressFamilies=AF_UNIX AF_INET",
    "IPAddressDeny=any",
    "IPAddressAllow=127.0.0.1/32",
    "UnsetEnvironment=NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS",
    isolate(uid) + [node, program, configPath, digest, ...(paired ? ["--installed"] : [])].join(" "),
    "StandardOutput=null",
    "StandardError=journal",
    // Only the launcher can replace both processes with a fresh shared boot.
    "Restart=no",
    // The first process of a namespace ignores SIGTERM until its handler is there, and the proxy waits for this stop.
    "TimeoutStopSec=5",
    "",
  ].join("\n");
}

// Reserved for a dedicated system account. No account or unit is installed here.
export const authorUid = 986;
/** The release files that the author loads. The release build makes this list. */
export const authorFileList = "toolchain/private-live-author.json";
// The receiver's ordinary tree belongs to the launcher. Verify a different,
// root-owned copy with the system interpreter BEFORE executing even Node.
// Only the reviewed unit supplies the config digest. No application imports.
const preflight = String.raw`import hashlib,json,os,pathlib,pwd,stat,sys
root,config=map(pathlib.Path,sys.argv[1:3])
def require(ok):
    if not ok: sys.exit(1)
def trusted(p,directory):
    s=p.lstat()
    require(s.st_uid==0 and not s.st_mode&0o022 and p.resolve(strict=True)==p)
    require(stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink==1)
def digest(p):
    trusted(p,False)
    with p.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()
require(os.geteuid()==986 and pwd.getpwuid(986).pw_shell in ('/usr/sbin/nologin','/bin/false'))
for p in (*root.parents,*config.parents,root):
    trusted(p,True)
    require(not os.path.lexists(p/'node_modules'))
require(digest(config)==sys.argv[3])
record=json.loads(config.read_bytes())
files=record['files']
require(all(record['bootstrap']['files'][k]==v for k,v in files.items()))
seen=set()
def fail(error): sys.exit(1)
for folder,dirs,names in os.walk(root,onerror=fail):
    for name in dirs: trusted(pathlib.Path(folder,name),True)
    for name in names:
        p=pathlib.Path(folder,name)
        key=str(p.relative_to(root))
        require(digest(p)==files[key])
        seen.add(key)
require(seen==files.keys() and 'toolchain/node' in seen and 'source/deploy/bee-writer/private-live-author.ts' in seen)`;

export function authorUnits(policy: Web2RuntimeBindingPolicy, digest: string) {
  const { installationId, live, nativeRuntimeDirectory, target } = policy;
  const { root, config, control, socket } = authorPaths(installationId);
  requirePrivateMounts(policy);
  const apps = target.containers.filter(c => c.key === "application");
  assert(apps.length === 1 && apps[0]!.user === "1000:1000" &&
    apps[0]!.mounts?.some(m => m.source === control && m.target === control && m.readOnly));
  assert(selectsPaidLive(live) && live.privateWriter && !live.nodeAuthTokenFile && /^[a-f0-9]{64}$/.test(digest));
  for (const path of [nativeRuntimeDirectory, target.stateRoot, policy.graph.releaseRoot])
    assert(/^\/[a-zA-Z0-9_./-]+$/.test(path) && resolve(path) === path && !root.startsWith(path + "/") && root !== path);
  const args = [config, digest].join(" ");
  return {
    socket: ["[Unit]", "Description=Private Live author connection", "", "[Socket]",
      "ListenStream=" + socket, "SocketUser=1000", "SocketMode=0600", "DirectoryMode=0755",
      "Accept=yes", "MaxConnections=1", "RemoveOnStop=yes", ""].join("\n"),
    service: ["[Unit]", "Description=Private Live author", "After=pirate-writer-proxy.service",
      "BindsTo=pirate-writer-proxy.service", "CollectMode=inactive-or-failed", "", "[Service]", "User=" + authorUid, "Group=" + authorUid,
      "StandardInput=socket", "Restart=no", "UMask=0077", "LimitCORE=0", "PrivateTmp=yes",
      // The first process of a namespace ignores SIGTERM. The author keeps nothing that a stop could lose.
      "KillSignal=SIGKILL",
      "ProtectSystem=strict", "ProtectHome=yes", ...isolation,
      "InaccessiblePaths=" + target.stateRoot + " " + nativeRuntimeDirectory + " " + policy.graph.releaseRoot,
      "InaccessiblePaths=-/var/lib/pirate-web2-keys -/var/lib/pirate-web2-setup -/run/docker.sock",
      // systemd drops ReadOnlyPaths below a system that is read-only already. The program checks for these mounts.
      "BindReadOnlyPaths=" + authorStore + " " + root,
      "LoadCredential=started:/var/lib/pirate-writer-setup/started-pirate-writer-proxy.json",
      "RestrictAddressFamilies=AF_UNIX AF_INET", "IPAddressDeny=any", "IPAddressAllow=127.0.0.1/32",
      "UnsetEnvironment=NODE_DEBUG NODE_DEBUG_NATIVE NODE_OPTIONS NODE_PATH NODE_V8_COVERAGE NODE_COMPILE_CACHE LD_PRELOAD LD_LIBRARY_PATH",
      "ExecStartPre=/usr/bin/python3 -I -B -c " + JSON.stringify(preflight) + " " + root + " " + args,
      isolate(authorUid) + root + "/toolchain/node " + root + "/source/deploy/bee-writer/private-live-author.ts " + args + " --installed",
      "StandardOutput=null", "StandardError=journal", ""].join("\n"),
  };
}
