/** Lost-reply recovery for the required community ElevenLabs speech key save.
 * The browser keeps only the non-secret request id in session storage before
 * the save is submitted, so a refresh can reconcile the original request
 * without the key ever being retained or asked for again. */
const PENDING_KEY = "pirate.web2-speech-save-request";

export function retainPendingSpeechRequest(id: string) {
  sessionStorage.setItem(PENDING_KEY, id);
}
export function pendingSpeechRequest(): string | null {
  return sessionStorage.getItem(PENDING_KEY);
}
export function clearPendingSpeechRequest() {
  sessionStorage.removeItem(PENDING_KEY);
}
