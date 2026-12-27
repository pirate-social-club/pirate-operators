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
      issuedAt.getTime() > now || expirationTime.getTime() <= now ||
      challenge.message !== ordinarySignInMessage(location.origin, address, nonce, issuedAt.getTime(), {
        service: communityOrigin, communityId: expectedCommunityId, generation: memberGeneration,
      }))
    throw new Error("The sign-in request does not match this page.");
}
