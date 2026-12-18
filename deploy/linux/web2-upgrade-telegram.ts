import { dirname, join } from "node:path";
import { insist } from "../../packages/community/common.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { openInstalledCommunityTelegram } from "./community-telegram-bootstrap.ts";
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
}) {
  const { serviceConfigurationFile, controlDirectory, trust, lease } = input;
  const policies = input.policies.map(record => verifyRecord(record, trust));
  if (!policies.some(p => web2TelegramPolicyIsWizardManaged(p.telegram))) return;
  const refusal = "web2_upgrade_telegram_binding_changed";
  const first = policies[0]!;
  const socket = communityTelegramSocket(first.graph.readbackKeyFile);
  for (const policy of policies) {
    insist(
      policy.installationId === lease.installationId &&
      web2TelegramPolicyIsWizardManaged(policy.telegram) &&
      canonicalDigest(policy.telegram) === canonicalDigest(first.telegram) &&
      communityTelegramSocket(policy.graph.readbackKeyFile) === socket,
      refusal, 409,
    );
  }
  if (!serviceConfigurationFile) {
    await waitForCommunityTelegramSocket(first.graph.readbackKeyFile);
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
  const opened = await openInstalledCommunityTelegram(runtime.wizardDirectory, {
    trust, lease, policy: backend.bindingPolicy,
  });
  try {
    await waitForCommunityTelegramSocket(first.graph.readbackKeyFile);
    return opened;
  } catch (error) {
    await opened.close();
    throw error;
  }
}
