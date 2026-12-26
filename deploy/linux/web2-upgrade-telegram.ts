import { dirname, join } from "node:path";
import { exact, insist } from "../../packages/community/common.ts";
import {
  hasValidTelegramGeneration,
  verifyTelegramGeneration,
  type Web2TelegramBotView,
} from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { privateDirectory, type OperationLease } from "./backend-state.ts";
import { openInstalledCommunityTelegram, type CommunityPackageTelegram } from "./community-telegram-bootstrap.ts";
import { waitForCommunityTelegramSocket } from "./community-telegram-socket.ts";
import { communityTelegramSocket } from "./community-release-path.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { readInstalledWeb2Runtime } from "./web2-installed-runtime.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { web2TelegramPolicyIsWizardManaged } from "./web2-telegram-release.ts";

export type TelegramExpectation =
  | { botId: string; generation: number }
  | { disconnected: true; generation: number };

const custody = "web2_upgrade_telegram_custody";
const refusal = "web2_upgrade_telegram_binding_changed";

export function checkTelegramSelection(
  prior: Web2RuntimeBindingPolicy, target: Web2RuntimeBindingPolicy, expected?: TelegramExpectation,
) {
  const managed = web2TelegramPolicyIsWizardManaged(target.telegram);
  if (web2TelegramPolicyIsWizardManaged(prior.telegram)) {
    const fallback = "https://api.telegram.org";
    insist(
      web2TelegramPolicyIsWizardManaged(target.telegram) && prior.telegram.stateRoot === target.telegram.stateRoot &&
      (prior.telegram.apiOrigin ?? fallback) === (target.telegram.apiOrigin ?? fallback) &&
      communityTelegramSocket(prior.graph.readbackKeyFile) === communityTelegramSocket(target.graph.readbackKeyFile),
      refusal, 409,
    );
  }
  if (!managed) {
    insist(expected === undefined, refusal, 409);
    return;
  }
  insist(expected && typeof expected === "object" && Number.isSafeInteger(expected.generation), custody, 409);
  if ("disconnected" in expected) {
    exact(expected, ["disconnected", "generation"]);
    insist(expected.disconnected === true && expected.generation >= 0, custody, 409);
  } else {
    exact(expected, ["botId", "generation"]);
    insist(typeof expected.botId === "string" && /^[0-9]{5,20}$/.test(expected.botId) && expected.generation > 0, custody, 409);
  }
}

/** The bot as it is now. The owner approves an upgrade that keeps exactly this
 * one. A connection begun or ended but not confirmed by Telegram, or one whose
 * secret file is missing, empty or wrong for the saved bot, has no live bot:
 * the upgrade treats it as not connected and leaves it for setup afterwards. */
export async function installedTelegram(wizardDirectory: string): Promise<TelegramExpectation> {
  const folder = join(wizardDirectory, "telegram-bot");
  let state: Web2TelegramBotView & { schema: string };
  try {
    state = await readPrivateJSON(join(folder, "state.json"), 65536);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { disconnected: true, generation: 0 };
    throw error;
  }
  insist(state.schema === "pirate.web2-telegram-setup/1" && ["connected", "disconnected", "disconnecting"].includes(state.state),
    "web2_upgrade_telegram_setup_unfinished", 409);
  if (state.state !== "connected" || !(await hasValidTelegramGeneration(folder, state))) {
    return { disconnected: true, generation: state.generation };
  }
  return { botId: state.botId!, generation: state.generation };
}

async function checkCustody(folder: string, expected: TelegramExpectation) {
  // Missing state is legitimate only for an explicitly fresh installation.
  let state: Web2TelegramBotView & { schema: string };
  try {
    await privateDirectory(folder);
    state = await readPrivateJSON(join(folder, "state.json"), 65536);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && "disconnected" in expected && expected.generation === 0) return;
    throw error;
  }
  insist(state.schema === "pirate.web2-telegram-setup/1" && state.generation === expected.generation, custody, 409);
  if ("botId" in expected) {
    insist(state.botId === expected.botId, custody, 409);
    await verifyTelegramGeneration(folder, state);
  } else {
    insist(state.state !== "connected" || !(await hasValidTelegramGeneration(folder, state)), custody, 409);
  }
}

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
  expected?: TelegramExpectation;
}, transport: Pick<CommunityPackageTelegram, "transport"> = {}) {
  const { serviceConfigurationFile, controlDirectory, trust, lease } = input;
  const policies = input.policies.map(record => verifyRecord(record, trust));
  const prior = policies[0]!;
  const index = input.usePrior ? 0 : policies.length - 1;
  const target = policies[index]!;
  insist(policies.every(p => p.installationId === lease.installationId), refusal, 409);
  // Recovery back to a pre-Telegram installation has no bot to open.
  if (input.usePrior && !web2TelegramPolicyIsWizardManaged(prior.telegram)) return;
  const { expected } = input;
  if (!serviceConfigurationFile) {
    insist(expected === undefined, custody, 409);
    if (web2TelegramPolicyIsWizardManaged(target.telegram)) {
      await waitForCommunityTelegramSocket(target.graph.readbackKeyFile);
    }
    return;
  }
  checkTelegramSelection(prior, target, expected);
  if (!expected) return;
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
  const folder = join(runtime.wizardDirectory, "telegram-bot");
  await checkCustody(folder, expected).catch(() => { insist(false, custody, 409); });
  const opened = await openInstalledCommunityTelegram(runtime.wizardDirectory, {
    trust, lease, policy: input.policies[index]!,
  }, transport);
  try {
    await waitForCommunityTelegramSocket(target.graph.readbackKeyFile);
    const view = await opened.setup.read();
    insist(view.generation === expected.generation && ("botId" in expected
      ? view.state === "connected" && view.botId === expected.botId
      : view.state !== "connected"), custody, 409);
    return opened;
  } catch (error) {
    await opened.close();
    throw error;
  }
}
