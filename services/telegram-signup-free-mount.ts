import { httpsOrigin } from "../packages/telegram/security.ts";
import {
  telegramAlarmScheduler,
  type TelegramAlarmStorage,
} from "./telegram-alarm.ts";
import { telegramSignupFreeCommunity } from "./telegram-signup-free.ts";

export type TelegramSignupFreeStorage = Parameters<
  typeof telegramSignupFreeCommunity
>[0]["storage"] &
  TelegramAlarmStorage;

/** SQLite-backed object mount. The owning worker forwards only the webhook and
 * its real alarm here; account linking and managed publication stay absent. */
export function telegramSignupFreeMount(
  options: Omit<
    Parameters<typeof telegramSignupFreeCommunity>[0],
    "storage" | "scheduleWork"
  > & { storage: TelegramSignupFreeStorage; webhookOrigin?: string },
) {
  const expectedOrigin = options.webhookOrigin
    ? httpsOrigin(options.webhookOrigin)
    : undefined;
  const runtime = telegramSignupFreeCommunity({
    ...options,
    scheduleWork: telegramAlarmScheduler(options.storage),
  });
  return {
    async fetch(request: Request) {
      const url = new URL(request.url);
      if (expectedOrigin && url.origin !== expectedOrigin)
        return new Response("not_found", { status: 404 });
      if (url.pathname === "/api/telegram/webhook" && !url.search && !url.hash)
        return runtime.webhook(request);
      return new Response("not_found", { status: 404 });
    },
    alarm: runtime.tick,
    runtime,
  };
}
