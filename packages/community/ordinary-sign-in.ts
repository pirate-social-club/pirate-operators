import { namedHost } from "./named-host.ts";
import { zeroAddress, type Address } from "viem";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";

export function ordinarySignInMessage(origin: string, address: Address, nonce: string, time: number,
  member?: { service: string; communityId: string; generation: number },
) {
  const url = new URL(origin);
  // The formatter restricts the final label to letters. For an approved
  // named page use the validated RFC 3986 authority in the first line too.
  if (member && (url.protocol !== "https:" || url.origin !== origin || !namedHost(url.hostname)))
    throw new Error("Invalid member page");
  const message = createSiweMessage({
    address,
    chainId: 6343,
    domain: member ? "page.invalid" : url.host,
    uri: origin,
    version: "1",
    nonce,
    issuedAt: new Date(time),
    expirationTime: new Date(time + 300_000),
    statement:
      "Sign in to this community. This does not join, create a creator wallet or authorize spending." +
      (member ? ` Community ${member.communityId} at ${member.service}, generation ${member.generation}.` : ""),
  });
  return member ? url.host + message.slice("page.invalid".length) : message;
}

/** Exercise the installed formatter and parser without issuing a challenge.
 * DNS syntax alone cannot predict which final labels the formatter accepts. */
export function supportsOrdinarySignIn(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) return false;
    const message = ordinarySignInMessage(origin, zeroAddress, "1".repeat(64), 1_700_000_000_000);
    const parsed = parseSiweMessage(message);
    return parsed.domain === url.host && parsed.uri === origin;
  } catch {
    return false;
  }
}
