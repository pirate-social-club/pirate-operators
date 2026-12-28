import { namedHost } from "./named-host.ts";
import { zeroAddress, type Address } from "viem";
import { createSiweMessage, parseSiweMessage, type CreateSiweMessageParameters } from "viem/siwe";

/** The one writer of sign-in texts that name the community's own host. The
 * formatter accepts only letters in a last label, but a Handshake ending may
 * hold digits, such as club.77c. Such a host gets the same text around it.
 * Every other host still has to pass the formatter's own check. */
export function signInText(fields: CreateSiweMessageParameters & { scheme?: undefined }): string {
  const { domain } = fields;
  if (!domain.includes(".") || !namedHost(domain)) return createSiweMessage(fields);
  const message = createSiweMessage({ ...fields, domain: "page.invalid" });
  return domain + message.slice("page.invalid".length);
}

export function ordinarySignInMessage(origin: string, address: Address, nonce: string, time: number,
  member?: { service: string; communityId: string; generation: number },
) {
  const url = new URL(origin);
  if (member && (url.protocol !== "https:" || url.origin !== origin || !namedHost(url.hostname)))
    throw new Error("Invalid member page");
  return signInText({
    address,
    chainId: 6343,
    domain: url.host,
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
 * DNS syntax alone cannot predict which hosts can be named in the text. */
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
