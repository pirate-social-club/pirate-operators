import { sha256 } from "viem";
import {
  preparePin,
  readBounded,
  publicGateways,
} from "../packages/community/ipfs.ts";
import { CommunityError } from "../packages/community/common.ts";

// Fixed public configuration only. No arbitrary URL, credential, user content,
// raw upstream body or caller headers can enter this diagnostic.
const reference = {
  uri: "ipfs://bafkreiabsnyic5vcde6vn37d3ljdpwqyxbyaqgjrkwqmbw4o545i6hpqfy",
  sha256: "0x0193708176a2193d56efe3dad237da18b87008193155a0c0db8eef3a8f1df02e",
};

/** One gateway check is kept for a minute so repeated probes reuse the result. */
export const CONFIGURATION_HEALTH_TTL_MS = 60_000;
const POLL_MS = 25;
/** Slightly longer than the 15 s fetch timeout so a lost probe cannot hold up callers. */
const WAIT_LIMIT_MS = 16_000;

async function probeGateways(send: typeof fetch) {
  return Promise.all(
    publicGateways.map(async (gateway) => {
      let stage = "request";
      try {
        const response = await send(
          gateway + "/ipfs/" + reference.uri.slice(7),
          {
            redirect: "manual",
            signal: AbortSignal.timeout(15000),
            headers: { "cache-control": "no-cache" },
          },
        );
        const status = response.status,
          contentType =
            response.headers.get("content-type")?.slice(0, 256) ?? null;
        if (!response.ok) return { gateway, status, contentType };
        stage = "body";
        const bytes = await readBounded(response, 65536);
        const digest = sha256(bytes);
        stage = "cid";
        const pin = await preparePin(bytes, "application/json");
        return {
          gateway,
          status,
          contentType,
          byteLength: bytes.length,
          sha256: digest,
          uri: pin.uri,
          matches: pin.uri === reference.uri && digest === reference.sha256,
        };
      } catch (error) {
        return {
          gateway,
          stage,
          error:
            error instanceof CommunityError
              ? error.code
              : "gateway_unavailable",
        };
      }
    }),
  );
}

export type GatewayDiagnostic = Awaited<ReturnType<typeof probeGateways>>[number];

/** One answer kept for a minute, one gateway check at a time. Waiting callers
 * watch memory instead of sharing another request's promise. */
export function createConfigurationHealth(
  options: {
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
    transport?: typeof fetch;
  } = {},
) {
  const now = options.now ?? Date.now,
    wait = options.wait ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    send =
      options.transport ??
      ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  let kept: { value: GatewayDiagnostic[]; at: number } | undefined;
  let running: { startedAt: number } | undefined;

  const fresh = () => {
    if (!kept) return undefined;
    const age = now() - kept.at;
    return age >= 0 && age < CONFIGURATION_HEALTH_TTL_MS ? kept.value : undefined;
  };

  return async (
    background?: (work: Promise<unknown>) => void,
  ): Promise<GatewayDiagnostic[]> => {
    const held = fresh();
    if (held) return structuredClone(held);
    const since = now();
    for (;;) {
      const waited = now() - since;
      if (waited < 0 || waited > WAIT_LIMIT_MS)
        throw new CommunityError("configuration_diagnostics_busy", 503);
      if (running) {
        const runAge = now() - running.startedAt;
        if (runAge < 0 || runAge > WAIT_LIMIT_MS) running = undefined;
      }
      if (!running) break;
      await wait(POLL_MS);
      const found = fresh();
      if (found) return structuredClone(found);
    }
    const run = { startedAt: now() };
    running = run;
    const probe = probeGateways(send)
      .then((value) => {
        if (running === run) kept = { value, at: run.startedAt };
        return value;
      })
      .finally(() => {
        if (running === run) running = undefined;
      });
    // Finish the check for waiting callers even if this request disconnects.
    background?.(probe.catch(() => {}));
    return structuredClone(await probe);
  };
}

export const configurationHealth = createConfigurationHealth();
