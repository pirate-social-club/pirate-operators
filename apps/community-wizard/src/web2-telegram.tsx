/** Lost-reply recovery for connecting a community Telegram bot. Only the
 * non-secret request id is stored in session storage so a refresh can check
 * whether the token save and webhook connection finished without re-entering
 * the token. */
const PENDING_KEY = "pirate.web2-telegram-connect-request";

export function retainPendingTelegramRequest(id: string) {
  sessionStorage.setItem(PENDING_KEY, id);
}
export function pendingTelegramRequest(): string | null {
  return sessionStorage.getItem(PENDING_KEY);
}
export function clearPendingTelegramRequest() {
  sessionStorage.removeItem(PENDING_KEY);
}

/** The community whose optional Telegram step this tab skipped, so a reload
 * goes to the finish page. A public identifier, never a token. */
const SKIPPED_KEY = "pirate.web2-telegram-step-skipped";

export function retainSkippedTelegramStep(communityId: string) {
  sessionStorage.setItem(SKIPPED_KEY, communityId);
}
export function skippedTelegramStep(): string | null {
  return sessionStorage.getItem(SKIPPED_KEY);
}
