import { zeroAddress, type Address } from "viem";
import { createSiweMessage, parseSiweMessage } from "viem/siwe";

export function ordinarySignInMessage(origin: string, address: Address, nonce: string, time: number,
  member?: { service: string; communityId: string; generation: number },
) {
  return createSiweMessage({
    address,
    chainId: 6343,
    domain: new URL(origin).host,
    uri: origin,
    version: "1",
    nonce,
    issuedAt: new Date(time),
    expirationTime: new Date(time + 300_000),
    statement:
      "Sign in to this community. This does not join, create a creator wallet or authorize spending." +
      (member ? ` Community ${member.communityId} at ${member.service}, generation ${member.generation}.` : ""),
  });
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
