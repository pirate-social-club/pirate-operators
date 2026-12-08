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
