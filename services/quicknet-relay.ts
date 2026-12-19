import type { Hex } from "viem";
import { CommunityError, insist, jsonBody } from "../packages/community/common.ts";
import { quicknetHash } from "../packages/rewards/quicknet.ts";
import { quicknetRelayOrigin } from "../packages/rewards/validation.ts";

// The relay supplies an untrusted signature. Only verifyNormalized on the
// pinned 6343 runtime produces draw output. Replays use the stored signature.
export function relaySignature(request: typeof fetch = fetch) {
  return async (network: string, round: string): Promise<Hex> => {
    insist(network === quicknetHash && /^[1-9][0-9]{0,15}$/.test(round) &&
      Number.isSafeInteger(Number(round)), "reward_relay_round", 503);
    try {
      const response = await request(quicknetRelayOrigin + "/" + network + "/public/" + round, {
        credentials: "omit", redirect: "manual", signal: AbortSignal.timeout(10000),
      });
      insist(response.status === 200, "reward_relay_status", 503);
      const record = await jsonBody(response, 4096);
      insist(record.round === Number(round) && typeof record.signature === "string" &&
        /^[a-f0-9]{96}$/.test(record.signature), "reward_relay_record", 503);
      return `0x${record.signature}`;
    } catch {
      throw new CommunityError("reward_relay_unavailable", 503);
    }
  };
}
