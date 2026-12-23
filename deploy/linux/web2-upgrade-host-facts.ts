#!/usr/bin/env node
/** The questions of `community-upgrade` that need this release's own functions. It
 * runs as the service account, reads JSON on stdin and prints JSON. It prints no
 * private key and writes nothing. Root checks every answer, and gets only digests
 * of the units, because it never installs text from here. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseInstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { hash } from "./backend-state.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { requireNoFreeLive, requireSettledPaidLive } from "./web2-live-paid-state.ts";
import { requireNoOldRewardPayment } from "./web2-reward-payment-state.ts";
import { renderSystemdSystemUnit, resolveSystemdBootExecStart } from "./web2-host-provision.ts";
import { UPGRADE_DATABASE_COPIES } from "./web2-upgrade-space.ts";
import type { TelegramExpectation } from "./web2-upgrade-telegram.ts";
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

/** The bot as it is now. The owner approves an upgrade that keeps exactly this one. */
async function telegram(policy: Web2RuntimeBindingPolicy, wizardDirectory: string): Promise<TelegramExpectation | null> {
  if (!web2TelegramPolicyIsWizardManaged(policy.telegram)) return null;
  let state: { schema: string; state: string; generation: number; botId?: string };
  try {
    state = await readPrivateJSON(join(wizardDirectory, "telegram-bot/state.json"), 65536);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { disconnected: true, generation: 0 };
    throw error;
  }
  assert(state.schema === "pirate.web2-telegram-setup/1" && ["connected", "disconnected"].includes(state.state),
    "web2_upgrade_telegram_setup_unfinished");
  return state.state === "connected"
    ? { botId: state.botId!, generation: state.generation }
    : { disconnected: true, generation: state.generation };
}

/** Why a state could not be read: `unreadableReason` gave it to the refusal. */
const why = (error: unknown) => {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === "full" || cause === "busy" ? { why: cause } : {};
};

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
    const { frontPort, innerPort } = await readPrivateJSON<{ frontPort: number; innerPort: number }>(boot.runtimeProfileFile, MAX);
    return {
      service: input.current, installationId: policy.installationId, origin: policy.origin, generation: policy.generation,
      nextGeneration: policy.generation + 1, priorRoot: bootstrap.root, priorExpiresAt: policy.expiresAt,
      priorAdmissionExpiresAt: admission.expiresAt, bindingDirectory: policy.bindingDirectory,
      resourceDirectory: policy.target.resourceDirectory, stateRoot: policy.target.stateRoot,
      databaseDirectory: policy.graph.stateRoots.database, maintenanceDirectory: policy.target.maintenanceDirectory,
      databaseCopies: UPGRADE_DATABASE_COPIES,
      socketDirectory: dirname(policy.graph.readbackKeyFile), docker: policy.target.docker, dockerSha256: policy.target.dockerSha256,
      ports: [frontPort, innerPort], controlDirectory: backend.controlDirectory, telegram: await telegram(policy, backend.wizardDirectory),
      communityId: original.draft.enrollment.communityId, serverIpv4: backend.dns.serverIpv4,
      names: {
        hns: policy.ingress.hnsRedirect !== undefined,
        ens: policy.ensMirrorAdmissionSha256 !== undefined || backend.ensMirrorAdmissionFile !== undefined,
      },
      containers: policy.target.containers.map(({ key, name, user, argv, network, ports }) => ({ key, name, user, argv, network, ports })),
    };
  },

  // The upgrade tool asks this too, but only once the site has stopped. By then
  // nobody finishes the work, and the refusal has cost an outage. A free live is
  // asked about only here.
  async "live-work"(input: { service: string }) {
    const { policy } = await installed(input.service);
    try {
      await requireSettledPaidLive(policy, Date.now());
      await requireNoFreeLive(policy);
      return { code: null };
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      const found = /^(web2_live_[a-z_]+)(?:: replay pending until ([0-9TZ:.+-]+) .*)?$/.exec(text);
      return { code: found?.[1] ?? "web2_live_paid_state_unavailable", ...(found?.[2] ? { until: found[2] } : {}), ...why(error) };
    }
  },

  // Asked before the stop for the same reason.
  async "reward-payments"(input: { service: string }) {
    const { policy } = await installed(input.service);
    try {
      await requireNoOldRewardPayment(policy);
      return { code: null };
    } catch (error) {
      const text = error instanceof Error ? error.message : "";
      return { code: /^web2_upgrade_[a-z_]+$/.test(text) ? text : "web2_upgrade_reward_payment_state_unavailable", ...why(error) };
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
    service: string; bootstrap: string; unit: Omit<Parameters<typeof renderSystemdSystemUnit>[0], "execStart">;
  }) {
    const { boot, bootstrap } = await installed(input.service);
    const next = verifyRecord(await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(input.bootstrap, MAX), boot.trust);
    const digest = (release: Web2BootstrapRelease) => hash(renderSystemdSystemUnit({
      ...input.unit, execStart: resolveSystemdBootExecStart(release, input.service).execStart }));
    return { old: digest(bootstrap), new: digest(next) };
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
