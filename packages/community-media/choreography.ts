import type { Hex } from "viem";
import { bytes32, hashJson, insist } from "../community/common.ts";

export const MEDIA_UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function danceReferenceIdForMedia(input: {
  communityId: string;
  songKey: string;
  resourceId: string;
}): Hex {
  bytes32(input.communityId);
  bytes32(input.songKey);
  insist(
    MEDIA_UUID_RE.test(input.resourceId),
    "dance_reference_unavailable",
    404,
  );
  return hashJson({
    version: "pirate.dance-reference-id/1",
    communityId: input.communityId,
    songKey: input.songKey,
    resourceId: input.resourceId,
  });
}
