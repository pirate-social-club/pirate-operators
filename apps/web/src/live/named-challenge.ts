import { getAddress, zeroAddress } from "viem";
import { parseSiweMessage } from "viem/siwe";
import { ordinarySignInMessage } from "../../../../packages/community/ordinary-sign-in.ts";
import { communityOrigin, expectedCommunityId, memberGeneration } from "./member-service.ts";

/** Reconstruct the entire ordinary text. An additional permission, changed
 * destination or account must never reach the signature prompt. */
export function checkNamedChallenge(
  challenge: { id: string; message: string; kind?: string },
  account: string,
) {
  const { nonce, issuedAt, expirationTime } = parseSiweMessage(challenge.message);
  const now = Date.now(), address = getAddress(account);
  if (!expectedCommunityId || !memberGeneration || !communityOrigin || address === zeroAddress ||
      challenge.kind !== undefined || !/^[a-f0-9]{64}$/.test(challenge.id) ||
      !nonce || !/^[a-f0-9]{64}$/.test(nonce) || !issuedAt || !expirationTime ||
      // The service enforces expiry and single use. A phone clock can drift.
      Math.abs(issuedAt.getTime() - now) > 86_400_000 ||
      expirationTime.getTime() - issuedAt.getTime() !== 300_000 ||
      challenge.message !== ordinarySignInMessage(location.origin, address, nonce, issuedAt.getTime(), {
        service: communityOrigin, communityId: expectedCommunityId, generation: memberGeneration,
      }))
    throw new Error("The sign-in request does not match this page.");
}
