/** The wallet address that last signed in here with this browser. It proves
 * nothing and signs nobody in: it only tells whether the account the wallet
 * remembers is another one, as after paying a prize. */
const KEY = "last-sign-in";

export function signedInLast(address: string): boolean {
  try {
    return localStorage.getItem(KEY) === address.toLowerCase();
  } catch {
    return false;
  }
}
export function rememberSignIn(address: string) {
  try {
    localStorage.setItem(KEY, address.toLowerCase());
  } catch {
    /* Without storage sign-in names the account each time. */
  }
}
