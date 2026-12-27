import { request } from "node:https";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { insist } from "../../packages/community/common.ts";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import {
  createWeb2TelegramSetup,
  type Web2TelegramSetup,
} from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { hash, privateDirectory } from "./backend-state.ts";
import { openRegularNoSymlinkFile } from "./hns-redirect-entrance.ts";
import type { PublicIngress } from "./public-ingress.ts";
import { policyPrimary, requireCanonicalTrust } from "./shared-ingress.ts";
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
  primary?: { hostnameMode: "hns-primary"; origin: string };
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
    ...(input.primary ? { primary: input.primary } : {}),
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
  const primary = policyPrimary(policy);
  if (primary) requireCanonicalTrust(policy.ingress);
  const setup = await openCommunityTelegramSetup({
    stateRoot,
    ...(primary ? { primary: { hostnameMode: "hns-primary" as const, origin: policy.origin } } : {}),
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
  let stop: (() => Promise<void>) | undefined;
  return {
    setup,
    socketPath: listener.socketPath,
    // Upgrade commands open the socket too, but only the resumed service starts delivery.
    async start() {
      if (!setup.startPolling) return;
      stop = await setup.startPolling({
        assertHeld: () => binding.lease.assertHeld(),
        deliver: await localTelegramDelivery(policy.ingress),
      });
    },
    async stop() { await stop?.(); },
    async close() {
      await stop?.();
      await listener.close();
    },
  };
}

// Send only to the installed HTTPS upstream. Never resolve the public host,
// follow redirects, or send a bot token to the Worker.
async function localTelegramDelivery(ingress: PublicIngress) {
  const upstream = new URL(ingress.upstream);
  insist(upstream.protocol === "https:" && upstream.hostname === "127.0.0.1" &&
    upstream.port, "private_loopback_https_upstream_required");
  const file = await openRegularNoSymlinkFile(ingress.upstreamCaFile, 2 ** 20, "ingress_upstream_trust_changed");
  const ca = await file.readFile().finally(() => file.close());
  insist(hash(ca) === ingress.upstreamCaSha256, "ingress_upstream_trust_changed");
  return async (update: Request) => {
    const body = await update.text();
    return new Promise<Response>((resolve, reject) => {
      const req = request({
        hostname: upstream.hostname,
        port: Number(upstream.port),
        servername: ingress.upstreamServerName,
        ca, method: "POST", path: "/api/telegram/webhook",
        signal: update.signal,
        headers: {
          host: new URL(ingress.origin).host,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-telegram-bot-api-secret-token": update.headers.get("x-telegram-bot-api-secret-token")!,
        },
      }, response => {
        let size = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 65536) response.destroy(new Error("telegram_reply_too_large"));
          else chunks.push(chunk);
        });
        response.once("error", reject);
        response.once("end", () => {
          if (!response.complete || !response.statusCode || !size)
            return reject(new Error("telegram_reply_missing"));
          resolve(new Response(new Uint8Array(Buffer.concat(chunks)), { status: response.statusCode }));
        });
      });
      req.once("error", reject);
      req.end(body);
    });
  };
}
