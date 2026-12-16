import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { insist } from "../../packages/community/common.ts";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import {
  createWeb2TelegramSetup,
  type Web2TelegramSetup,
} from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { privateDirectory } from "./backend-state.ts";
import { verifyRecord } from "./installed-records.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import {
  validateWeb2TelegramPolicy,
  web2TelegramPolicyIsWizardManaged,
} from "./web2-telegram-release.ts";
import { communityTelegramService } from "./community-telegram-service.ts";
import { listenCommunityTelegram } from "./community-telegram-socket.ts";

/** Packaged construction of the Wizard-managed Telegram bot state directory
 * under the installation's private state root. Mirrors community-speech-bootstrap.ts. */
export async function openCommunityTelegramSetup(input: {
  stateRoot: string;
  apiOrigin?: string;
  transport?: typeof fetch;
}): Promise<Web2TelegramSetup> {
  const root = resolve(input.stateRoot);
  await privateDirectory(root);
  const directory = resolve(root, "telegram-bot");
  await mkdir(directory, { mode: 0o700, recursive: false }).catch(
    (error: { code?: string }) => {
      if (error?.code !== "EEXIST") throw error;
    },
  );
  await privateDirectory(directory);
  return createWeb2TelegramSetup({
    directory,
    ...(input.apiOrigin ? { apiOrigin: input.apiOrigin } : {}),
    ...(input.transport ? { transport: input.transport } : {}),
  });
}

export interface CommunityPackageTelegram {
  apiOrigin?: string;
  transport?: typeof fetch;
}

/** Opens the Wizard-managed Telegram state directory AND binds the private
 * Unix-domain Telegram proxy socket consumed by the installed Worker's
 * COMMUNITY_TELEGRAM_SERVICE binding. */
export async function openInstalledCommunityTelegram(
  stateRoot: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  telegram: CommunityPackageTelegram = {},
) {
  const policy = verifyRecord(binding.policy, binding.trust);
  const { installationId } = policy;
  insist(
    binding.lease.installationId === installationId,
    "community_telegram_installation_changed",
    403,
  );
  insist(
    web2TelegramPolicyIsWizardManaged(policy.telegram),
    "community_telegram_wizard_managed_required",
    409,
  );
  validateWeb2TelegramPolicy(policy.telegram);
  const policyApiOrigin = policy.telegram.apiOrigin
    ? httpsOrigin(policy.telegram.apiOrigin)
    : undefined;
  const callerApiOrigin = telegram.apiOrigin
    ? httpsOrigin(telegram.apiOrigin)
    : undefined;
  if (callerApiOrigin && policyApiOrigin) {
    insist(
      callerApiOrigin === policyApiOrigin,
      "community_telegram_api_origin_mismatch",
      409,
    );
  }
  const effectiveApiOrigin = callerApiOrigin ?? policyApiOrigin;
  const setup = await openCommunityTelegramSetup({
    stateRoot,
    ...(effectiveApiOrigin ? { apiOrigin: effectiveApiOrigin } : {}),
    ...(telegram.transport ? { transport: telegram.transport } : {}),
  });
  const listener = await listenCommunityTelegram(
    policy.graph.readbackKeyFile,
    communityTelegramService({
      setup,
      ...(effectiveApiOrigin ? { apiOrigin: effectiveApiOrigin } : {}),
      ...(telegram.transport ? { transport: telegram.transport } : {}),
    }),
  );
  return {
    setup,
    socketPath: listener.socketPath,
    async close() {
      await listener.close();
    },
  };
}
