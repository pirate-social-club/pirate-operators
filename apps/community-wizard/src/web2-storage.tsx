/** Lost-reply recovery for the media storage save. The browser keeps only the
 * non-secret request id, in session storage, before the save is submitted, so
 * a full refresh can reconcile the original request without the token ever
 * being retained or asked for again. */
const PENDING_KEY = "pirate.web2-media-save-request";

export function retainPendingRequest(id: string) {
  sessionStorage.setItem(PENDING_KEY, id);
}
export function pendingRequest(): string | null {
  return sessionStorage.getItem(PENDING_KEY);
}
export function clearPendingRequest() {
  sessionStorage.removeItem(PENDING_KEY);
}
