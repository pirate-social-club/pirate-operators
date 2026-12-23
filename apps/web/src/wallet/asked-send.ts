/** When this browser last asked the wallet to send, while its answer is not
 * known. The member chooses recipient and amount in the wallet, which does not
 * tell the page, so the time is all there is to remember. */
const key = (identity: string) => "wallet-send-asked:" + identity;

export function askedSend(identity: string): number | null {
  try {
    const at = Number(localStorage.getItem(key(identity)));
    return Number.isSafeInteger(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}
export function rememberAskedSend(identity: string, at: number | null) {
  try {
    if (at === null) localStorage.removeItem(key(identity));
    else localStorage.setItem(key(identity), String(at));
  } catch {
    /* Without storage Send only loses this reminder. */
  }
}
