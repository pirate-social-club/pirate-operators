// Strictly read-only Scope 1 (D11) external dependency probe.
// Never holds keys, never signs or sends transactions, never buys tickets,
// and never creates Very verification sessions.
import { pathToFileURL } from "node:url";
import { createPublicClient, http } from "viem";
import { insist } from "../packages/community/common.ts";
import {
  MEGAPOT_DEFAULT_RPC_URL,
  checkMegapotDeployment,
  type MegapotDeploymentSnapshot,
} from "../packages/rewards/megapot.ts";
import {
  PRODUCTION_VERY_BRIDGE_ORIGIN,
  PRODUCTION_VERY_VERIFIER_ORIGIN,
} from "../deploy/linux/web2-private-practice-release.ts";
import { assertPublicHttpsRewardsUrl } from "../services/web2-song-rewards.ts";

export interface ReadOnlyEndpointProbe {
  url: string;
  origin: string;
  method: "HEAD";
  status: number;
  reachable: boolean;
  redirectLocation: string | null;
}

export interface RewardChainProbe {
  chainId: 6343;
  rpcOrigin: string;
  safeBlockNumber: string;
  safeBlockHash: string;
  safeBlockTimestamp: string;
}

export interface Web2RewardsScope1ProbeResult {
  schema: "pirate.web2-rewards-scope1-probe/1";
  readOnly: true;
  checkedAt: string;
  megapot: MegapotDeploymentSnapshot;
  very: {
    bridge: ReadOnlyEndpointProbe;
    verifier: ReadOnlyEndpointProbe;
  };
  rewardChain?: RewardChainProbe;
}

async function probeHttpsReachability(
  url: string,
  fetcher: typeof fetch,
): Promise<ReadOnlyEndpointProbe> {
  const parsed = assertPublicHttpsRewardsUrl(
    url,
    "probe_endpoint_invalid",
    400,
  );
  const response = await fetcher(url, {
    method: "HEAD",
    headers: { Accept: "application/json" },
    credentials: "omit",
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const location = response.headers.get("location");
  // Any non-5xx HTTP response over HTTPS proves TLS + server reachability
  // without mutating state or creating any verification session.
  const reachable = response.status >= 200 && response.status < 500;
  return {
    url,
    origin: parsed.origin,
    method: "HEAD",
    status: response.status,
    reachable,
    redirectLocation: location,
  };
}

async function probeRewardChain(
  rpcUrl: string,
  fetchFn?: typeof fetch,
): Promise<RewardChainProbe> {
  const parsed = assertPublicHttpsRewardsUrl(
    rpcUrl,
    "probe_reward_rpc_invalid",
    400,
  );
  const client = createPublicClient({
    transport: http(rpcUrl, {
      retryCount: 0,
      timeout: 15_000,
      ...(fetchFn ? { fetchFn } : {}),
      fetchOptions: { credentials: "omit", redirect: "manual" },
    }),
  });
  insist((await client.getChainId()) === 6343, "wrong_reward_chain", 503);
  const safe = await client.getBlock({ blockTag: "safe" });
  return {
    chainId: 6343,
    rpcOrigin: parsed.origin,
    safeBlockNumber: safe.number.toString(),
    safeBlockHash: safe.hash,
    safeBlockTimestamp: safe.timestamp.toString(),
  };
}

export async function probeWeb2RewardsScope1(options?: {
  megapotRpcUrl?: string;
  rewardRpcUrl?: string;
  fetchFn?: typeof fetch;
}): Promise<Web2RewardsScope1ProbeResult> {
  const fetcher = options?.fetchFn ?? fetch;
  const megapotRpcUrl = options?.megapotRpcUrl ?? MEGAPOT_DEFAULT_RPC_URL;
  assertPublicHttpsRewardsUrl(
    megapotRpcUrl,
    "web2_live_rewards_megapot_rpc_invalid",
    400,
  );
  const [megapot, bridge, verifier, rewardChain] = await Promise.all([
    checkMegapotDeployment({
      rpcUrl: megapotRpcUrl,
      ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
    }),
    probeHttpsReachability(`${PRODUCTION_VERY_BRIDGE_ORIGIN}/api/v1`, fetcher),
    probeHttpsReachability(
      `${PRODUCTION_VERY_VERIFIER_ORIGIN}/api/v1/verify`,
      fetcher,
    ),
    options?.rewardRpcUrl
      ? probeRewardChain(options.rewardRpcUrl, options.fetchFn)
      : Promise.resolve(undefined),
  ]);
  insist(bridge.reachable, "very_bridge_unreachable", 503);
  insist(verifier.reachable, "very_verifier_unreachable", 503);
  return {
    schema: "pirate.web2-rewards-scope1-probe/1",
    readOnly: true,
    checkedAt: new Date().toISOString(),
    megapot,
    very: { bridge, verifier },
    ...(rewardChain ? { rewardChain } : {}),
  };
}

function parseCliArgs(argv: readonly string[]): {
  megapotRpcUrl?: string;
  rewardRpcUrl?: string;
} {
  let megapotRpcUrl: string | undefined;
  let rewardRpcUrl: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--megapot-rpc") {
      megapotRpcUrl = argv[++i];
      insist(Boolean(megapotRpcUrl), "missing_megapot_rpc_arg", 400);
    } else if (arg === "--reward-rpc") {
      rewardRpcUrl = argv[++i];
      insist(Boolean(rewardRpcUrl), "missing_reward_rpc_arg", 400);
    } else {
      insist(false, `unknown_probe_arg:${arg}`, 400);
    }
  }
  return { megapotRpcUrl, rewardRpcUrl };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = parseCliArgs(process.argv.slice(2));
  const result = await probeWeb2RewardsScope1(args);
  console.log(JSON.stringify(result, null, 2));
}
