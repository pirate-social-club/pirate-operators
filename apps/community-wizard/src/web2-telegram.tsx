/** Lost-reply recovery for connecting a community Telegram bot. Only the
 * non-secret request id is stored in session storage so a refresh can check
 * whether the token save and webhook connection finished without re-entering
 * the token. */
const PENDING_KEY = "pirate.web2-telegram-connect-request";
/** The pending request the runner has answered: it keeps that token. Until
 * then a token the runner keeps may be an earlier request's. */
const CONFIRMED_KEY = "pirate.web2-telegram-confirmed-request";
/** The pending request the operator left for the finish page. It is still
 * unfinished, but a reload no longer opens it first. */
const LEFT_KEY = "pirate.web2-telegram-left-request";

export function retainPendingTelegramRequest(id: string) {
  sessionStorage.setItem(PENDING_KEY, id);
}
export function pendingTelegramRequest(): string | null {
  return sessionStorage.getItem(PENDING_KEY);
}
export function clearPendingTelegramRequest() {
  sessionStorage.removeItem(PENDING_KEY);
  sessionStorage.removeItem(CONFIRMED_KEY);
  sessionStorage.removeItem(LEFT_KEY);
}
export function retainConfirmedTelegramRequest(id: string) {
  sessionStorage.setItem(CONFIRMED_KEY, id);
}
export function confirmedTelegramRequest(): string | null {
  return sessionStorage.getItem(CONFIRMED_KEY);
}
export function retainLeftTelegramRequest(id: string) {
  sessionStorage.setItem(LEFT_KEY, id);
}
export function leftTelegramRequest(): string | null {
  return sessionStorage.getItem(LEFT_KEY);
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
