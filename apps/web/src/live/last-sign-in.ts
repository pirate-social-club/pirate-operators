import { expectedCommunityId } from "./member-service.ts";

/** The wallet address that last signed in here with this browser, or that
 * someone signed out. It proves nothing and signs nobody in: it only tells
 * whether the wallet may remember somebody else's account. */
const KEY = expectedCommunityId ? "last-sign-in:" + expectedCommunityId : "last-sign-in";
const SIGNED_OUT = "signed-out";

/** The wallet remembers `address`. Ask before using it when another account
 * signed in here last, as after paying a prize, and after a sign-out, when the
 * next person may be another. Someone new here is asked nothing. */
export function asksWhichAccount(address: string): boolean {
  try {
    const last = localStorage.getItem(KEY);
    return last !== null && last !== address.toLowerCase();
  } catch {
    return false;
  }
}
export function rememberSignIn(address: string) {
  keep(address.toLowerCase());
}
/** For a session signed in before the address was kept. It never replaces what
 * is kept, a sign-out included: another tab's read can be answered after it. */
export function rememberSession(address: string) {
  try {
    if (localStorage.getItem(KEY) === null) rememberSignIn(address);
  } catch {
    /* Without storage sign-in never asks. */
  }
}
/** Not for a session that merely ended. */
export function forgetSignIn() {
  keep(SIGNED_OUT);
}
function keep(value: string) {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    /* Without storage sign-in never asks. */
  }
}
