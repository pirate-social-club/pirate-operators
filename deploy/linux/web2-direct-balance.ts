/** Direct verified balance checks before a paid step.
 * Uses only server-verified RPC, network profile, payer identity, and on-chain
 * registration state at a fresh non-reorged safe block. Never trusts browser
 * claims or caches an earlier balance across paid steps. */
import { createPublicClient, http, type Address, type Hex, type PublicClient } from "viem";
import { CommunityError, insist } from "../../packages/community/common.ts";
import { directoryV3Abi } from "../../packages/community/web2-directory.ts";
import { web2NetworkByChainId } from "./web2-network-profile.ts";

const SAFE_BLOCK_FUTURE_SKEW_SECONDS = 30;

export interface DirectPaidStepBalanceInput {
  client: PublicClient;
  expectedChainId: number;
  directory: Address;
  communityId: Hex;
  controller: Address;
  publisher: Address;
  payer: Address;
  role: "publisher" | "controller";
  minimumWei: bigint;
  maxSafeBlockAgeSeconds: number;
  nowSeconds?: () => number;
}

export interface DirectPaidStepBalanceResult {
  chainId: number;
  role: "publisher" | "controller";
  payer: Hex;
  safeBlockNumber: bigint;
  safeBlockHash: Hex;
  safeWei: bigint;
  latestWei: bigint;
  effectiveWei: bigint;
  minimumWei: bigint;
}

export interface BalanceShortfallDetails {
  payer: Hex;
  chainId: number;
  minimumWei: string;
  balanceWei: string;
}

export class DirectBalanceShortfallError extends CommunityError {
  readonly shortfall: BalanceShortfallDetails;
  constructor(code: string, shortfall: BalanceShortfallDetails) {
    super(code, 409);
    this.shortfall = shortfall;
  }
}

function isAddress(value: string): value is Address {
  return /^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value);
}

function isBytes32(value: string): value is Hex {
  return /^0x[0-9a-fA-F]{64}$/.test(value) && !/^0x0+$/.test(value);
}

async function readFreshSafeBlock(
  client: PublicClient,
  expectedChainId: number,
  maxSafeBlockAgeSeconds: number,
  nowSeconds: () => number,
): Promise<{ number: bigint; hash: Hex; timestamp: bigint }> {
  const network = web2NetworkByChainId(expectedChainId);
  insist(
    Number.isSafeInteger(maxSafeBlockAgeSeconds) && maxSafeBlockAgeSeconds > 0,
    "web2_balance_safe_block_stale",
    503,
  );
  let observedChainId: number;
  try {
    observedChainId = await client.getChainId();
  } catch {
    throw new CommunityError("web2_balance_unreadable", 503);
  }
  insist(observedChainId === network.chainId, "web2_balance_chain_mismatch", 503);

  let safeBlock: Awaited<ReturnType<PublicClient["getBlock"]>>;
  try {
    safeBlock = await client.getBlock({ blockTag: "safe" });
  } catch {
    throw new CommunityError("web2_balance_unreadable", 503);
  }
  insist(
    safeBlock.number !== null && typeof safeBlock.hash === "string" && isBytes32(safeBlock.hash),
    "web2_balance_unreadable",
    503,
  );
  const now = nowSeconds();
  const blockTime = Number(safeBlock.timestamp);
  insist(
    Number.isSafeInteger(now) &&
      Number.isSafeInteger(blockTime) &&
      now - blockTime <= maxSafeBlockAgeSeconds &&
      blockTime - now <= SAFE_BLOCK_FUTURE_SKEW_SECONDS,
    "web2_balance_safe_block_stale",
    503,
  );
  return { number: safeBlock.number, hash: safeBlock.hash, timestamp: safeBlock.timestamp };
}

/** Verify chain, fresh safe block, reconciled on-chain community registration,
 * and non-reorged min(safe, latest) balance for the exact bound payer before a
 * paid step proceeds. */
export async function verifyDirectPaidStepBalance(
  input: DirectPaidStepBalanceInput,
): Promise<DirectPaidStepBalanceResult> {
  const network = web2NetworkByChainId(input.expectedChainId);
  insist(
    isAddress(input.directory) &&
      isBytes32(input.communityId) &&
      isAddress(input.controller) &&
      isAddress(input.publisher) &&
      isAddress(input.payer) &&
      input.publisher.toLowerCase() !== input.controller.toLowerCase() &&
      input.minimumWei > 0n,
    "web2_balance_unreadable",
    409,
  );
  const expectedPayer =
    input.role === "publisher" ? input.publisher.toLowerCase() : input.controller.toLowerCase();
  const payer = input.payer.toLowerCase() as Hex;
  insist(payer === expectedPayer, "web2_balance_payer_mismatch", 409);

  const nowSeconds = input.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const safe = await readFreshSafeBlock(
    input.client,
    network.chainId,
    input.maxSafeBlockAgeSeconds,
    nowSeconds,
  );

  let community: {
    configurationRevision: bigint;
    configuration: { controller: Address; publisher: Address };
  };
  try {
    community = (await input.client.readContract({
      address: input.directory,
      abi: directoryV3Abi,
      functionName: "getCommunity",
      args: [input.communityId],
      blockNumber: safe.number,
    })) as {
      configurationRevision: bigint;
      configuration: { controller: Address; publisher: Address };
    };
  } catch {
    throw new CommunityError("web2_balance_unreadable", 503);
  }
  insist(
    community.configurationRevision >= 1n &&
      community.configuration.controller.toLowerCase() === input.controller.toLowerCase() &&
      community.configuration.publisher.toLowerCase() === input.publisher.toLowerCase(),
    "web2_balance_registration_unreconciled",
    409,
  );

  let safeWei: bigint;
  let latestWei: bigint;
  let rechecked: Awaited<ReturnType<PublicClient["getBlock"]>>;
  try {
    [safeWei, latestWei] = await Promise.all([
      input.client.getBalance({ address: payer, blockNumber: safe.number }),
      input.client.getBalance({ address: payer, blockTag: "latest" }),
    ]);
    rechecked = await input.client.getBlock({ blockNumber: safe.number });
  } catch {
    throw new CommunityError("web2_balance_unreadable", 503);
  }
  insist(rechecked.hash === safe.hash, "web2_balance_reorg_detected", 503);

  const effectiveWei = safeWei < latestWei ? safeWei : latestWei;
  if (effectiveWei < input.minimumWei) {
    const code =
      input.role === "publisher"
        ? "insufficient_publisher_balance"
        : "insufficient_controller_balance";
    throw new DirectBalanceShortfallError(code, {
      payer,
      chainId: network.chainId,
      minimumWei: String(input.minimumWei),
      balanceWei: String(effectiveWei),
    });
  }

  return {
    chainId: network.chainId,
    role: input.role,
    payer,
    safeBlockNumber: safe.number,
    safeBlockHash: safe.hash,
    safeWei,
    latestWei,
    effectiveWei,
    minimumWei: input.minimumWei,
  };
}

/** Direct non-reorged account balance read for host permanent-start funding checks. */
export async function readVerifiedFundingBalances(input: {
  rpcUrl: string;
  accounts: readonly { name: string; address: string; minimumWei: string }[];
  expectedChainId?: number;
  maxSafeBlockAgeSeconds?: number;
  nowSeconds?: () => number;
  client?: PublicClient;
}): Promise<
  Array<{
    name: string;
    address: string;
    minimumWei: string;
    chainId: number;
    balanceWei: string;
    funded: boolean;
  }>
> {
  const network = web2NetworkByChainId(input.expectedChainId ?? 6343);
  const maxSafeBlockAgeSeconds = input.maxSafeBlockAgeSeconds ?? 600;
  const nowSec = (input.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  const client =
    input.client ?? createPublicClient({ transport: http(input.rpcUrl, { timeout: 20_000, retryCount: 2 }) });
  try {
    insist((await client.getChainId()) === network.chainId, "web2_balance_chain_mismatch", 503);
    const safeBlock = await client.getBlock({ blockTag: "safe" });
    insist(
      safeBlock !== null &&
        safeBlock.number !== null &&
        typeof safeBlock.hash === "string" &&
        isBytes32(safeBlock.hash),
      "web2_balance_safe_block_unavailable",
      503,
    );
    const safeTimestamp = Number(safeBlock.timestamp);
    insist(
      Number.isSafeInteger(safeTimestamp) && nowSec - safeTimestamp <= maxSafeBlockAgeSeconds,
      "web2_balance_safe_block_stale",
      503,
    );
    const rows = await Promise.all(
      input.accounts.map(async (row) => {
        const addr = row.address as Address;
        const latestWei = await client.getBalance({ address: addr, blockTag: "latest" });
        const safeWei = await client.getBalance({ address: addr, blockNumber: safeBlock.number! });
        const effectiveWei = safeWei < latestWei ? safeWei : latestWei;
        return {
          ...row,
          chainId: network.chainId,
          balanceWei: String(effectiveWei),
          funded: effectiveWei >= BigInt(row.minimumWei),
        };
      }),
    );
    const rechecked = await client.getBlock({ blockNumber: safeBlock.number! });
    insist(rechecked.hash === safeBlock.hash, "web2_balance_reorg_detected", 503);
    return rows;
  } catch {
    throw new Error("host_setup_funding_unreadable");
  }
}
