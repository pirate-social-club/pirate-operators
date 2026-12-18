import { dirname, join } from "node:path";
import { insist } from "../../packages/community/common.ts";
import { privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";
import { openInstalledCommunityTelegram, type CommunityPackageTelegram } from "./community-telegram-bootstrap.ts";
import { waitForCommunityTelegramSocket } from "./community-telegram-socket.ts";
import { communityTelegramSocket } from "./community-release-path.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { readInstalledWeb2Runtime } from "./web2-installed-runtime.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { web2TelegramPolicyIsWizardManaged } from "./web2-telegram-release.ts";

/** The control service normally owns this socket. Mutating upgrade commands
 * take it over under the service lease before stopping or starting containers.
 * Never connect a bot or change a webhook during maintenance. */
export async function openUpgradeTelegram(input: {
  serviceConfigurationFile?: string;
  controlDirectory: string;
  lease: OperationLease;
  trust: TrustAnchor;
  policies: SignedRecord<Web2RuntimeBindingPolicy>[];
  usePrior?: boolean;
  expected?: { botId: string; generation: number };
}, transport: Pick<CommunityPackageTelegram, "transport"> = {}) {
  const { serviceConfigurationFile, controlDirectory, trust, lease } = input;
  const policies = input.policies.map(record => verifyRecord(record, trust));
  const refusal = "web2_upgrade_telegram_binding_changed";
  const custody = "web2_upgrade_telegram_custody";
  const prior = policies[0]!;
  const index = input.usePrior ? 0 : policies.length - 1;
  const target = policies[index]!;
  insist(policies.every(p => p.installationId === lease.installationId), refusal, 409);
  if (web2TelegramPolicyIsWizardManaged(prior.telegram)) {
    insist(
      web2TelegramPolicyIsWizardManaged(target.telegram) &&
      prior.telegram.stateRoot === target.telegram.stateRoot &&
      communityTelegramSocket(prior.graph.readbackKeyFile) === communityTelegramSocket(target.graph.readbackKeyFile),
      refusal, 409,
    );
  }
  if (!web2TelegramPolicyIsWizardManaged(target.telegram)) return;
  const { expected } = input;
  if (expected !== undefined) {
    insist(expected && typeof expected.botId === "string" && /^[0-9]{5,20}$/.test(expected.botId) &&
      Number.isSafeInteger(expected.generation) && expected.generation > 0 && serviceConfigurationFile, custody, 409);
  }
  if (!serviceConfigurationFile) {
    await waitForCommunityTelegramSocket(target.graph.readbackKeyFile);
    return;
  }
  const runtime = await readInstalledWeb2Runtime(serviceConfigurationFile, lease.installationId, trust);
  const directory = join(dirname(serviceConfigurationFile), "service-secrets");
  await privateDirectory(directory);
  const backend = await readPrivateJSON<{
    schema: string; trust: TrustAnchor; controlDirectory: string; installationId: string;
    wizardDirectory: string; bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  }>(join(directory, "backend.json"), 16 * 1024 ** 2);
  insist(
    backend.schema === "pirate.production-web2-bootstrap/1" &&
    backend.installationId === lease.installationId &&
    backend.controlDirectory === controlDirectory &&
    backend.wizardDirectory === runtime.wizardDirectory &&
    canonicalDigest(backend.trust) === canonicalDigest(trust) &&
    input.policies.some(p => canonicalDigest(p) === canonicalDigest(backend.bindingPolicy)) &&
    policies.some(p => runtime.backendConfigurationFile === join(p.graph.releaseRoot, "source/backend.ts")),
    refusal, 409,
  );
  if (expected) {
    // Check before startup reconciliation, which would otherwise treat lost
    // state as a new disconnected bot and remove the active delivery files.
    const folder = join(runtime.wizardDirectory, "telegram-bot");
    const state = await (async () => {
      await privateDirectory(folder);
      return readPrivateJSON<{ state: string; generation: number; botId: string }>(join(folder, "state.json"), 65536);
    })().catch(() => undefined);
    insist(state?.state === "connected" && state.botId === expected.botId &&
      state.generation === expected.generation, custody, 409);
  }
  const opened = await openInstalledCommunityTelegram(runtime.wizardDirectory, {
    trust, lease, policy: input.policies[index]!,
  }, transport);
  try {
    await waitForCommunityTelegramSocket(target.graph.readbackKeyFile);
    const view = await opened.setup.read();
    if (expected) insist(view.state === "connected" && view.botId === expected.botId &&
      view.generation === expected.generation, custody, 409);
    if (view.state === "connected") {
      for (const path of [opened.setup.generationTokenPath(view.generation), opened.setup.generationSecretPath(view.generation)]) {
        const file = await privateFile(path, 4096).catch(() => undefined);
        insist(file, custody, 409);
        try {
          const bytes = await file.readFile();
          try {
            insist(bytes.some(b => b > 32), custody, 409);
          } finally {
            bytes.fill(0);
          }
        } finally {
          await file.close();
        }
      }
    }
    return opened;
  } catch (error) {
    await opened.close();
    throw error;
  }
}
