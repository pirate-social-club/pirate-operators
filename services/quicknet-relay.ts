import type { Hex } from "viem";
import { CommunityError, insist, jsonBody } from "../packages/community/common.ts";
import { quicknetHash, type SignatureSource } from "../packages/rewards/quicknet.ts";
import { quicknetRelayOrigins } from "../packages/rewards/validation.ts";

// All sources together stay near the time that one was allowed before.
const SOURCE_TIMEOUT_MS = 4000;

// The relays supply an untrusted signature. Only verifyNormalized on the
// pinned 6343 runtime produces draw output. Replays use the stored signature.
export function relaySignature(request: typeof fetch = fetch): SignatureSource {
  return async (network, round, verifies) => {
    insist(network === quicknetHash && /^[1-9][0-9]{0,15}$/.test(round) &&
      Number.isSafeInteger(Number(round)), "reward_relay_round", 503);
    const failed: Record<string, string> = {};
    for (const origin of quicknetRelayOrigins) {
      let signature: Hex;
      try {
        signature = await ask(request, `${origin}/${network}/public/${round}`, round);
      } catch (error) {
        failed[origin] = error instanceof CommunityError ? error.code
          : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unreachable";
        continue;
      }
      // An error here is about the chain, not this source, and ends the attempt.
      if (await verifies(signature)) return signature;
      failed[origin] = "wrong_value";
    }
    console.warn(JSON.stringify({ event: "reward_round_no_source", round, failed }));
    throw new CommunityError("reward_relay_unavailable", 503);
  };
}

async function ask(request: typeof fetch, url: string, round: string): Promise<Hex> {
  const signal = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
  const read = async (): Promise<Hex> => {
    const response = await request(url, { credentials: "omit", redirect: "manual", signal });
    insist(response.status === 200, "reward_relay_status", 503);
    const record = await jsonBody(response, 4096);
    insist(record.round === Number(round) && typeof record.signature === "string" &&
      /^[a-f0-9]{96}$/.test(record.signature), "reward_relay_record", 503);
    return `0x${record.signature}`;
  };
  // The deadline holds even if the transport or a stalled body ignores it.
  return Promise.race([read(), new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
}
