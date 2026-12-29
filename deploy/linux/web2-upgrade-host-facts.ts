#!/usr/bin/env node
/** The questions of `community-upgrade` that need this release's own functions. It
 * runs as the service account, reads JSON on stdin and prints JSON. It prints no
 * private key and writes nothing. Root checks every answer, and gets only digests
 * of the units, because it never installs text from here. */
import assert from "node:assert/strict";
import { constants, readFileSync } from "node:fs";
import { get } from "node:http";
import { hashJson } from "../../packages/community/common.ts";
import { access, lstat, open, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { parseInstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { checkSavedWeb2Selection } from "../../apps/community-wizard/server/web2-journal.ts";
import { redirectRecords } from "./web2-host-keys.ts";
import { primaryAdmission } from "./primary-admission.ts";
import { policyPrimary, primaryLocalEndpoint } from "./shared-ingress.ts";
import { hash } from "./backend-state.ts";
import { probePrivatePlayback } from "./private-live-launcher.ts";
import { canonicalDigest, readPrivateJSON, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { verifyWeb2BootstrapRelease, type Web2BootstrapRelease } from "./installed-release.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { inspectFreeLiveState, inspectPaidLiveState } from "./web2-live-paid-state.ts";
import { requirePrivateWriter, selectsPaidLive, validateWeb2LivePolicy } from "./web2-live-release.ts";
import { requireNoOldRewardPayment } from "./web2-reward-payment-state.ts";
import { renderSystemdSystemUnit, resolveSystemdBootExecStart } from "./web2-host-provision.ts";
import { UPGRADE_DATABASE_COPIES } from "../../packages/community-media/room.ts";
import { postRoomAfterUpgrade } from "./community-post-room.ts";
import { ensPageChoice } from "./web2-upgrade-names.ts";
import { installedTelegram } from "./web2-upgrade-telegram.ts";
import { web2TelegramPolicyIsWizardManaged } from "./web2-telegram-release.ts";

const MAX = 16 * 1024 ** 2;

async function installed(service: string) {
  const boot = await readPrivateJSON<{
    trust: TrustAnchor; release: SignedRecord<Web2BootstrapRelease>; runtimeProfileFile: string;
  }>(service, MAX);
  const backend = await readPrivateJSON<{
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; wizardDirectory: string; controlDirectory: string;
    dns: { serverIpv4: string }; ensMirrorAdmissionFile?: string;
  }>(join(dirname(service), "service-secrets/backend.json"), MAX);
  const bootstrap = verifyRecord(boot.release, boot.trust);
  const policy = verifyRecord(backend.bindingPolicy, boot.trust);
  assert.equal(policy.graph.releaseRoot, bootstrap.root);
  return { boot, backend, bootstrap, policy };
}

/** Why a state could not be read: `unreadableReason` gave it to the refusal. */
const why = (error: unknown) => {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === "full" || cause === "busy" ? { why: cause } : {};
};

// The current reader can still answer after its control path disappears.
// Inspect the listener without taking the socket's only connection.
async function requirePlaybackRestart(runtime: string, original: Web2RuntimeBindingPolicy,
  bootstrapFile: string, trust: TrustAnchor) {
  const control = join(runtime, "private-live.sock");
  assert.equal(await realpath(control), control);
  const socket = await lstat(control);
  assert(socket.isSocket() && socket.uid === process.getuid!() && (socket.mode & 0o777) === 0o600);
  await access(control, constants.W_OK);
  const sockets = await readFile("/proc/self/net/unix", "utf8");
  // A connected stream can have the same name. Require a listening stream.
  assert(sockets.split("\n").some(row =>
    /^\S+\s+\S+\s+\S+\s+00010000\s+0001\s+01\s+\d+ (.+)$/.exec(row)?.[1] === control));

  // A running reader may have loaded modules that have since disappeared.
  // Check setup's signed tree afresh, even when both upgrade releases are newer.
  const release = original.graph.releaseRoot;
  // Refuse extra links before the private record reader can recover a temporary name.
  assert.equal((await lstat(bootstrapFile)).nlink, 1);
  const record = await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(bootstrapFile, MAX);
  assert(record.body.root === release && record.body.artifactDigest === original.bootstrapArtifactDigest &&
    record.body.sourceDigest === original.bootstrapSourceDigest);
  await verifyWeb2BootstrapRelease(record, trust);

  const node = join(release, "toolchain/node");
  for (const path of [node, join(release, "source/deploy/bee-writer/private-live-service.ts"),
    join(release, "source/deploy/bee-writer/private-live-author.ts")]) {
    assert.equal(await realpath(path), path);
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      assert((await file.stat()).isFile() && (await file.read(Buffer.alloc(1))).bytesRead === 1);
    } finally { await file.close(); }
  }
  await access(node, constants.X_OK);
}

// Never take the activation socket away from the running launcher.
async function authorBoot(runtime: string, reader: Parameters<typeof probePrivatePlayback>[1], artifact: string) {
  let boot: string | undefined;
  for (const entry of await readdir(runtime)) {
    if (!/^boot-[a-zA-Z0-9]{6}$/.test(entry)) continue;
    const folder = join(runtime, entry), socketPath = join(folder, "author.sock");
    const socket = await lstat(socketPath).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (!socket) continue;
    const dir = await lstat(folder);
    assert(dir.isDirectory() && dir.uid === process.getuid!() && (dir.mode & 0o7777) === 0o700 &&
      socket.isSocket() && socket.uid === dir.uid && (socket.mode & 0o7777) === 0o600 &&
      socket.nlink === 1 && await realpath(socketPath) === socketPath);
    const proof = await new Promise<string | undefined>((resolve, reject) => {
      get({ socketPath, method: "HEAD", path: "/pirate-writer/identity", agent: false,
        headers: { host: new URL(reader.nodeUrl).host }, signal: AbortSignal.timeout(2000) }, reply => {
        reply.once("error", reject).once("end", () => {
          const value = reply.headers["x-pirate-writer-lifetime"];
          if (reply.complete && reply.statusCode === 204 && typeof value === "string") resolve(value);
          else reject(Error("private_author_unavailable"));
        }).resume();
      }).once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED") resolve(undefined);
        else reject(error);
      });
    });
    if (proof === undefined) continue;
    const saved = await readPrivateJSON<{ installationId: string; generation: number; originalDigest: string;
      artifactDigest: string; reply: { initialized: boolean; bootId: string } }>(join(folder, "serve-readback.json"), MAX);
    const { bootId } = saved.reply;
    assert(!boot && saved.installationId === reader.hostInstallationId && saved.generation === reader.generation &&
      saved.originalDigest === reader.originalDigest && saved.artifactDigest === artifact && saved.reply.initialized === true &&
      /^[a-f0-9]{64}$/.test(bootId) && bootId !== reader.bootId &&
      proof === hashJson({ ...reader, bootId, role: "author" }) && (await lstat(socketPath)).ino === socket.ino);
    boot = bootId;
  }
  assert(boot);
  return boot;
}

const actions = {
  async facts(input: { current: string }) {
    const { boot, backend, bootstrap, policy } = await installed(input.current);
    // A staged client comes with another kind of shipment. It cannot go live, and
    // no site with paid Live has it.
    assert((policy as { liveClient?: { shipmentSha256?: string } }).liveClient?.shipmentSha256 === undefined,
      "web2_upgrade_staged_client_unsupported");
    const admission = verifyRecord(await readPrivateJSON<SignedRecord<{ expiresAt: number }>>(policy.currentAdmissionFile), boot.trust);
    const original = verifyRecord(await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(policy.bindingDirectory, "web2-original.json"), MAX), boot.trust);
    const primary = policyPrimary(policy);
    const endpoint = primary && await primaryLocalEndpoint(primary);
    const live = policy.live;
    let localPlayback;
    if (primary && live?.enabled) {
      assert(selectsPaidLive(live) && policy.ingress.tls.kind === "hns-primary" &&
        policy.ingress.tls.placement?.ipv4 === backend.dns.serverIpv4, "hns_primary_live_refused");
      const writer = requirePrivateWriter(live.privateWriter, backend.dns.serverIpv4);
      validateWeb2LivePolicy(live);
      const { serviceIP, serviceHash, playbackHash, feedOwner } = writer;
      const site = { id: primary.hnsHostname.replaceAll(".", "-").slice(0, 54).replace(/-+$/, ""),
        serviceIP, serviceHash, playbackHash, feedOwner: feedOwner.slice(2), allowedOrigins: [policy.origin] };
      localPlayback = { liveSha256: canonicalDigest(live), writerSha256: canonicalDigest({
        sites: [site], writerHost: new URL(live.swarmNodeUrl).hostname, gatewayHost: new URL(live.swarmGatewayUrl).hostname,
      }) };
    } else if (selectsPaidLive(live)) assert(!live.privateWriter, "private_live_requires_primary");
    const { frontPort, innerPort, wizardDirectory } = await readPrivateJSON<{
      frontPort: number; innerPort: number; wizardDirectory: string;
    }>(boot.runtimeProfileFile, MAX);
    assert(typeof wizardDirectory === "string" && wizardDirectory === backend.wizardDirectory, "web2_upgrade_wizard_directory_changed");
    await checkSavedWeb2Selection(wizardDirectory, primary && {
      hostnameMode: "hns-primary", hostname: primary.hnsHostname,
    }, policy.installationId);
    return {
      service: input.current, installationId: policy.installationId, origin: policy.origin, generation: policy.generation,
      nextGeneration: policy.generation + 1, priorRoot: bootstrap.root, priorExpiresAt: policy.expiresAt,
      priorAdmissionExpiresAt: admission.expiresAt, bindingDirectory: policy.bindingDirectory,
      resourceDirectory: policy.target.resourceDirectory, stateRoot: policy.target.stateRoot,
      databaseDirectory: policy.graph.stateRoots.database, maintenanceDirectory: policy.target.maintenanceDirectory,
      databaseCopies: UPGRADE_DATABASE_COPIES,
      socketDirectory: dirname(policy.graph.readbackKeyFile), docker: policy.target.docker, dockerSha256: policy.target.dockerSha256,
      ports: [frontPort, innerPort], controlDirectory: backend.controlDirectory, telegram: web2TelegramPolicyIsWizardManaged(policy.telegram) ? await installedTelegram(wizardDirectory) : null,
      communityId: original.draft.enrollment.communityId, serverIpv4: backend.dns.serverIpv4,
      // A missing identity must not turn a primary into an optional redirect.
      ...(primary && endpoint && {
        primaryCertificate: endpoint.certificate,
        primaryAddress: endpoint.address,
        hostnameMode: "hns-primary",
        primaryPlacement: {
          ...localPlayback,
          ingressSha256: canonicalDigest(policy.ingress),
          records: redirectRecords(primary, backend.dns.serverIpv4),
        },
      }),
      names: {
        hns: primary !== undefined || policy.ingress.hnsRedirect !== undefined,
        ...(endpoint && { primary: { name: endpoint.name, ...endpoint.identity } }),
        ens: policy.ensMirrorAdmissionSha256 !== undefined || backend.ensMirrorAdmissionFile !== undefined,
      },
      writer: selectsPaidLive(policy.live) ? (localPlayback || policy.ingress.writer !== undefined ? "here" : "elsewhere") : null,
      containers: policy.target.containers.map(({ key, name, user, argv, network, ports }) => ({ key, name, user, argv, network, ports })),
    };
  },

  // A running peer has already read its token. Check the next boot's
  // files as the service account, then ask the current peer for the piece.
  // A site that is down has no peer, and only its files are checked.
  async "private-playback"(input: { current: string; stage: string; generation: number; liveSha256: string; running: boolean;
    originalBootstrap: string; pins: Record<string, string>; writerFiles: Record<string, string> }) {
    try {
      const { boot, backend, bootstrap, policy } = await installed(input.current);
      const { live, nativeRuntimeDirectory, installationId, generation, graph } = policy;
      assert(policyPrimary(policy) && generation === input.generation &&
        selectsPaidLive(live) && canonicalDigest(live) === input.liveSha256);
      const writer = requirePrivateWriter(live.privateWriter, backend.dns.serverIpv4);
      const folder = join(policy.target.stateRoot, "private-playback");
      const receipt = await readPrivateJSON<{ files: Record<string, string> }>(join(input.stage, "receipt.json"), MAX);
      const raw = await readPrivateText(join(folder, "private-live.json"), MAX);
      for (const [name, pin] of Object.entries(input.pins)) assert(receipt.files[name] === pin);
      assert(hash(raw) === input.pins["private-live.json"]);
      const peer = JSON.parse(raw);
      assert.deepEqual(peer.trust, boot.trust);
      assert.deepEqual(peer.policy.live, live);
      assert(peer.policy.installationId === installationId && peer.policy.origin === policy.origin &&
        peer.policy.target.stateRoot === policy.target.stateRoot && peer.policy.bindingDirectory === policy.bindingDirectory &&
        peer.policy.nativeRuntimeDirectory === nativeRuntimeDirectory && peer.policy.graph.durableScope === graph.durableScope);
      // The retained peer pins its first writer. Neither the signed running
      // release nor the proposed release can substitute a different set.
      if (canonicalDigest(peer.writerFiles) !== canonicalDigest(input.writerFiles) ||
        Object.entries(input.writerFiles).some(([name, pin]) => bootstrap.files["source/deploy/bee-writer/" + name] !== pin))
        return { code: "private_live_writer_incompatible" };

      // Match the launcher's exact bytes even before the first publication.
      assert(!live.nodeAuthTokenFile && peer.identities.swarmTokenSha256 === writer.serviceHash);
      const feed = await readPrivateText(live.feedKeyFile, 4096);
      assert(privateKeyToAccount(feed as `0x${string}`).address.toLowerCase() === writer.feedOwner);

      // Root checks the full digests and startup stamp. The peer must also
      // be able to reopen each dependency under the service account.
      const library = "/opt/pirate-writer/";
      // Match the installed reader even when a parent directory is a link.
      const canonicalPaths = [...Object.keys(input.writerFiles).map(name => library + name), library + "node",
        "/etc/systemd/system/pirate-writer-proxy.service"];
      for (const path of canonicalPaths) assert.equal(await realpath(path), path);
      for (const path of [...canonicalPaths, "/etc/pirate-writer/public.json", "/etc/pirate-writer/sites.json"]) {
        const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try { await file.read(Buffer.alloc(1)); } finally { await file.close(); }
      }

      const token = (await readPrivateText(join(folder, "token"), 1026)).replace(/\r?\n$/, "");
      assert(/^[\x21-\x7e]{32,1024}$/.test(token) && hash(token) === writer.playbackHash);
      if (input.running === false) {
        await requirePlaybackRestart(nativeRuntimeDirectory, peer.policy, input.originalBootstrap, boot.trust);
        return { code: null, application: null, reader: null };
      }
      const directory = join(nativeRuntimeDirectory, "private-live");
      const { bootId, originalDigest } = await readPrivateJSON<{ bootId: string; originalDigest: string }>(
        join(directory, "reader.json"), 16_384);
      assert([bootId, originalDigest].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)));
      const reader = {
        bootId, originalDigest, generation, hostInstallationId: installationId, durableScope: graph.durableScope,
        feedOwner: writer.feedOwner.slice(2), nodeUrl: live.swarmNodeUrl, gatewayUrl: live.swarmGatewayUrl,
        paidOwner: live.paidOwner.toLowerCase(), hostWallet: live.hostWallet.toLowerCase(),
      };
      const check = await probePrivatePlayback(directory, reader, writer);
      await requirePlaybackRestart(nativeRuntimeDirectory, peer.policy, input.originalBootstrap, boot.trust);
      const bootIdApp = await authorBoot(nativeRuntimeDirectory, reader, bootstrap.artifactDigest);
      await check();
      return { code: null, application: bootIdApp, reader: bootId };
    } catch {
      return { code: "private_live_playback_unavailable" };
    }
  },

  async "ens-page"(input: { current: string }) {
    const { boot, backend, policy } = await installed(input.current);
    return ensPageChoice({ trust: boot.trust, prior: policy, wizardDirectory: backend.wizardDirectory,
      admissionFile: backend.ensMirrorAdmissionFile });
  },

  async "primary-approval"(input: { current: string }) {
    const { boot, backend, policy } = await installed(input.current);
    const ingress = policy.ingress;
    assert(policyPrimary(policy) && ingress.tls.kind === "hns-primary" &&
      ingress.tls.placement?.ipv4 === backend.dns.serverIpv4 && ingress.tls.placement.hostFingerprint === policy.hostFingerprint,
      "hns_primary_binding_changed");
    await primaryLocalEndpoint(ingress.tls.entrance);
    const { draft } = verifyRecord(await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(policy.bindingDirectory, "web2-original.json"), MAX), boot.trust);
    return { reason: await primaryAdmission(ingress, { communityId: draft.enrollment.communityId,
      installationId: draft.configuration.installationId, enrollmentId: draft.enrollment.enrollmentId }, true) };
  },

  // The upgrade tool asks this too, but only once the site has stopped. By then
  // nobody finishes the work, and the refusal has cost an outage. A free live is
  // asked about only here, and again right after the stop.
  async "live-work"(input: { service: string; siteDown?: boolean; giveUpLive?: string }) {
    const { policy } = await installed(input.service);
    const down = input.siteDown === true;
    const options = down
      ? { allowWaitingOrders: true, ...(typeof input.giveUpLive === "string" ? { abandonLiveId: input.giveUpLive } : {}) }
      : undefined;
    try {
      const now = Date.now();
      const paid = await inspectPaidLiveState(policy, now, options);
      if (paid.code) {
        const found = /^(web2_live_[a-z_]+)(?:: replay pending until ([0-9TZ:.+-]+) .*)?$/.exec(paid.code);
        return {
          code: found?.[1] ?? "web2_live_paid_state_unavailable",
          ...(paid.until ? { until: paid.until } : found?.[2] ? { until: found[2] } : {}),
          ...(down && paid.blocking ? { blocking: paid.blocking } : {}),
        };
      }
      const free = await inspectFreeLiveState(policy, now, options);
      if (free.code) {
        return { code: free.code, ...(down && free.blocking ? { blocking: free.blocking } : {}) };
      }
      const abandoned = paid.abandoned ?? free.abandoned;
      return {
        code: null,
        ...(down && abandoned ? { abandoned } : {}),
        ...(down && paid.waitingOrders ? { waitingOrders: paid.waitingOrders } : {}),
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      const found = /^(web2_live_[a-z_]+)(?:: replay pending until ([0-9TZ:.+-]+) .*)?$/.exec(text);
      return { code: found?.[1] ?? "web2_live_paid_state_unavailable", ...(found?.[2] ? { until: found[2] } : {}), ...why(error) };
    }
  },

  /** Room for new posts once the upgrade is done. It refuses nothing. */
  async "post-room"(input: { service: string }) {
    const { graph, target } = (await installed(input.service)).policy;
    return postRoomAfterUpgrade({ media: graph.stateRoots.objects!, state: target.stateRoot, maintenance: target.maintenanceDirectory });
  },

  // Asked before the stop for the same reason.
  async "reward-payments"(input: { service: string; checkDrawings?: boolean }) {
    const { policy } = await installed(input.service);
    const warnings: string[] = [];
    try {
      await requireNoOldRewardPayment(policy, { checkDrawings: input.checkDrawings !== false, warnings });
      return { code: null, ...(warnings.length ? { warnings } : {}) };
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      const found = /^(web2_upgrade_[a-z_]+)(?:: look again at ([0-9TZ:.+-]+))?$/.exec(text);
      return {
        code: found?.[1] ?? "web2_upgrade_reward_payment_state_unavailable",
        ...(found?.[2] ? { until: found[2] } : {}),
        ...(warnings.length ? { warnings } : {}),
        ...why(error),
      };
    }
  },

  async "container-digests"(input: { containers: { key: string; name: string; config: unknown }[] }) {
    return input.containers.map(({ key, name, config }) => ({ key, name, configurationDigest: canonicalDigest(config) }));
  },

  async "agent-config"(input: {
    service: string; current: string; ownerApproval: string; paths: { bootstrapFile: string; bindingPolicyFile: string };
  }) {
    const { boot, backend, policy: prior } = await installed(input.service);
    const original = verifyRecord(await readPrivateJSON<SignedRecord<unknown>>(join(prior.bindingDirectory, "web2-original.json"), MAX), boot.trust);
    const current = await readPrivateJSON<{ capturedRoots?: string[]; controlDirectory: string }>(input.current, 2 * 1024 ** 2);
    const bootstrap = await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(input.paths.bootstrapFile, MAX);
    const policy = await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(input.paths.bindingPolicyFile, MAX);
    verifyRecord(policy, boot.trust);
    return {
      ...current, bootstrapFile: input.paths.bootstrapFile, bindingPolicyFile: input.paths.bindingPolicyFile,
      capturedRoots: [...new Set([...(current.capturedRoots ?? []), verifyRecord(bootstrap, boot.trust).root])],
      upgrade: {
        originalPlanDigest: canonicalDigest(original), priorPolicyDigest: canonicalDigest(backend.bindingPolicy),
        successorPolicyDigest: canonicalDigest(policy), successorBootstrapDigest: canonicalDigest(bootstrap),
        controllerApprovalDigest: canonicalDigest(parseInstallationPlanCommitment(await readPrivateJSON(input.ownerApproval, MAX))),
      },
    };
  },

  // The installed unit can name a release older than the active one, if an
  // earlier upgrade did not replace it. The caller then refuses.
  async "web-unit"(input: {
    service: string; bootstrap: string; previous?: boolean;
    unit: Omit<Parameters<typeof renderSystemdSystemUnit>[0], "execStart" | "previousUnit">;
  }) {
    const { boot, bootstrap } = await installed(input.service);
    const next = verifyRecord(await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(input.bootstrap, MAX), boot.trust);
    const digest = (release: Web2BootstrapRelease, previousUnit = false) => hash(renderSystemdSystemUnit({
      ...input.unit, previousUnit, execStart: resolveSystemdBootExecStart(release, input.service).execStart }));
    return { old: digest(bootstrap, input.previous), new: digest(next) };
  },
};

try {
  const action = process.argv[2] ?? "";
  assert(Object.hasOwn(actions, action), "web2_upgrade_question_unknown");
  const answer = await actions[action as keyof typeof actions](JSON.parse(readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify(answer) + "\n");
} catch (error) {
  const text = error instanceof Error ? error.message : "";
  process.stderr.write(JSON.stringify({ error: /^[a-z][a-z0-9_]{2,96}$/.test(text) ? text : "web2_upgrade_question_failed" }) + "\n");
  process.exitCode = 1;
}
