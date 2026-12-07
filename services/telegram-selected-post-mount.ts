import { telegramCheck } from "../packages/telegram/contracts.ts";
import { httpsOrigin } from "../packages/telegram/security.ts";
import {
  selectedTelegramStudyPost,
  telegramSelectedPostCatalog,
} from "./telegram-selected-post-catalog.ts";
import { telegramSignupFreeMount } from "./telegram-signup-free-mount.ts";

/** Mount for a pinned selected-post Telegram catalog. Enforces both webhook
 * origin and exact bot scope across catalog reads, webhooks, and alarms. */
export function telegramSelectedPostMount(
  options: Omit<
    Parameters<typeof telegramSignupFreeMount>[0],
    "origin" | "catalog" | "webhookOrigin"
  > &
    Omit<Parameters<typeof telegramSelectedPostCatalog>[0], "scope"> & {
      webhookOrigin: string;
    },
) {
  const selection = selectedTelegramStudyPost(options.selection);
  const webhookOrigin = httpsOrigin(options.webhookOrigin);
  telegramCheck(
    options.registration.communityId === selection.communityId,
    "telegram_wrong_community",
    503,
  );
  const mount = telegramSignupFreeMount({
    ...options,
    origin: selection.origin,
    webhookOrigin,
    catalog: telegramSelectedPostCatalog({
      selection: options.selection,
      scope: options.registration,
      readSite: options.readSite,
      readIpfs: options.readIpfs,
      referenceAudio: options.referenceAudio,
    }),
  });
  return {
    fetch: mount.fetch,
    alarm: mount.alarm,
    runtime: mount.runtime,
  };
}
