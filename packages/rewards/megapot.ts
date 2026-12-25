// Wire facts independently checked against the exact Base mainnet Sourcify ABI
// (8453/0x3bAe643002069dBCbcd62B1A4eb4C4A397d042a2).
// The addresses and the runtime hash below are the pins. No signer or financial execution is provided.
import {
  createPublicClient,
  decodeEventLog,
  decodeFunctionData,
  erc20Abi,
  http,
  keccak256,
  parseAbi,
  type Hex,
} from "viem";
import { hashJson, insist } from "../community/common.ts";
import type { RewardOfferInput, RewardsProfile } from "./contracts.ts";

export const MEGAPOT_CHAIN_ID = 8453 as const;
export const MEGAPOT_DEFAULT_RPC_URL = "https://mainnet.base.org";
export const MEGAPOT_JACKPOT =
  "0x3bae643002069dbcbcd62b1a4eb4c4a397d042a2" as const;
export const MEGAPOT_TICKET_NFT =
  "0x48ffe35abb9f4780a4f1775c2ce1c46185b366e4" as const;
export const MEGAPOT_USDC =
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as const;
export const MEGAPOT_JACKPOT_CODE_HASH =
  "0x597f3a8e9360fbfc2e623243507ee9e8a66609003078ffc33d9013cb0607002d" as const;

const jackpot = MEGAPOT_JACKPOT;
const nft = MEGAPOT_TICKET_NFT;
const token = MEGAPOT_USDC;
const codeHash = MEGAPOT_JACKPOT_CODE_HASH;

export interface MegapotClientOptions {
  rpcUrl?: string;
  fetchFn?: typeof fetch;
}

export interface MegapotDeploymentSnapshot {
  chainId: typeof MEGAPOT_CHAIN_ID;
  rpcOrigin: string;
  safeBlockNumber: string;
  safeBlockHash: Hex;
  safeBlockTimestamp: string;
  jackpot: typeof MEGAPOT_JACKPOT;
  ticketNft: typeof MEGAPOT_TICKET_NFT;
  usdc: typeof MEGAPOT_USDC;
  codeHash: typeof MEGAPOT_JACKPOT_CODE_HASH;
  currentDrawingId: string;
  drawingTime: string;
  ticketPrice: string;
  jackpotLock: boolean;
}
const abi = parseAbi([
  "function currentDrawingId() view returns (uint256)",
  "function usdc() view returns (address)",
  "function jackpotNFT() view returns (address)",
  "function getDrawingState(uint256) view returns ((uint256 prizePool,uint256 ticketPrice,uint256 edgePerTicket,uint256 referralWinShare,uint256 referralFee,uint256 globalTicketsBought,uint256 lpEarnings,uint256 drawingTime,uint256 winningTicket,uint8 ballMax,uint8 bonusballMax,address payoutCalculator,bool jackpotLock))",
  "function getDrawingTierPayouts(uint256) view returns (uint256[12])",
  "function getTicketTierIds(uint256[]) view returns (uint256[])",
  "function claimWinnings(uint256[])",
  "event TicketPurchased(address indexed recipient,uint256 indexed currentDrawingId,bytes32 indexed source,uint256 userTicketId,uint8[] normals,uint8 bonusball,bytes32 referralScheme)",
  "event TicketWinningsClaimed(address indexed userAddress,uint256 indexed drawingId,uint256 userTicketId,uint256 matchedNormals,bool bonusballMatch,uint256 winningsAmount)",
]);
const nftAbi = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
]);
function rpcUrlFor(options?: MegapotClientOptions): {
  url: string;
  origin: string;
} {
  const raw = options?.rpcUrl ?? MEGAPOT_DEFAULT_RPC_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    insist(false, "invalid_megapot_rpc", 503);
  }
  insist(
    parsed!.protocol === "https:" && !parsed!.username && !parsed!.password,
    "invalid_megapot_rpc",
    503,
  );
  return { url: raw, origin: parsed!.origin };
}
const clientFor = (options?: MegapotClientOptions) => {
  const { url, origin } = rpcUrlFor(options);
  return {
    origin,
    client: createPublicClient({
      transport: http(url, {
        retryCount: 0,
        timeout: 15000,
        ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
        // workerd rejects "error". viem refuses the unfollowed 3xx as not ok.
        fetchOptions: { credentials: "omit", redirect: "manual" },
      }),
    }),
  };
};
async function checked(options?: MegapotClientOptions) {
  const { client, origin } = clientFor(options);
  insist(
    (await client.getChainId()) === MEGAPOT_CHAIN_ID,
    "wrong_megapot_chain",
    503,
  );
  const head = await client.getBlock({ blockTag: "safe" });
  const [code, wiredToken, wiredNft] = await Promise.all([
    client.getCode({ address: jackpot, blockNumber: head.number }),
    client.readContract({
      address: jackpot,
      abi,
      functionName: "usdc",
      blockNumber: head.number,
    }),
    client.readContract({
      address: jackpot,
      abi,
      functionName: "jackpotNFT",
      blockNumber: head.number,
    }),
  ]);
  insist(
    code &&
      keccak256(code) === codeHash &&
      wiredToken.toLowerCase() === token &&
      wiredNft.toLowerCase() === nft,
    "megapot_deployment_changed",
    503,
  );
  return { client, head, rpcOrigin: origin };
}
/** Read-only verification of the pinned Base mainnet (8453) Megapot Jackpot deployment. */
export async function checkMegapotDeployment(
  options?: MegapotClientOptions,
): Promise<MegapotDeploymentSnapshot> {
  const { client, head, rpcOrigin } = await checked(options);
  const currentDrawingId = await client.readContract({
    address: jackpot,
    abi,
    functionName: "currentDrawingId",
    blockNumber: head.number,
  });
  const state = await client.readContract({
    address: jackpot,
    abi,
    functionName: "getDrawingState",
    args: [currentDrawingId],
    blockNumber: head.number,
  });
  return {
    chainId: MEGAPOT_CHAIN_ID,
    rpcOrigin,
    safeBlockNumber: head.number.toString(),
    safeBlockHash: head.hash,
    safeBlockTimestamp: head.timestamp.toString(),
    jackpot,
    ticketNft: nft,
    usdc: token,
    codeHash,
    currentDrawingId: currentDrawingId.toString(),
    drawingTime: state.drawingTime.toString(),
    ticketPrice: state.ticketPrice.toString(),
    jackpotLock: state.jackpotLock,
  };
}
async function receiptAt(hash: string, options?: MegapotClientOptions) {
  const { client, head } = await checked(options),
    receipt = await client.getTransactionReceipt({ hash: hash as Hex });
  insist(
    receipt.status === "success" && receipt.blockNumber <= head.number,
    "megapot_receipt_not_confirmed",
    409,
  );
  insist(
    (await client.getBlock({ blockNumber: receipt.blockNumber })).hash ===
      receipt.blockHash,
    "megapot_receipt_reorged",
    409,
  );
  return { client, head, receipt };
}
export async function megapotPurchase(
  offer: RewardOfferInput,
  profile: RewardsProfile,
  options?: MegapotClientOptions,
) {
  const { client, head, receipt } = await receiptAt(
    offer.purchaseHash,
    options,
  );
  const [current, state] = await Promise.all([
    client.readContract({
      address: jackpot,
      abi,
      functionName: "currentDrawingId",
      blockNumber: head.number,
    }),
    client.readContract({
      address: jackpot,
      abi,
      functionName: "getDrawingState",
      args: [BigInt(offer.drawingId)],
      blockNumber: head.number,
    }),
  ]);
  insist(
    current === BigInt(offer.drawingId) &&
      state.winningTicket === 0n &&
      !state.jackpotLock &&
      offer.cutoffAt <= Number(state.drawingTime) * 1000 &&
      Number(head.timestamp) * 1000 < offer.opensAt,
    "megapot_offer_window_invalid",
    409,
  );
  const expected = new Set(offer.ticketIds),
    found = new Set<string>();
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== jackpot) continue;
    let event;
    try {
      event = decodeEventLog({
        abi,
        eventName: "TicketPurchased",
        data: log.data,
        topics: log.topics,
      });
    } catch {
      continue;
    }
    // viem picks the event by its topic and ignores eventName here, so any
    // other event in the ABI decodes too.
    if (event.eventName !== "TicketPurchased") continue;
    const a = event.args;
    if (!expected.has(a.userTicketId.toString())) continue;
    insist(
      a.currentDrawingId.toString() === offer.drawingId &&
        a.recipient.toLowerCase() === profile.ticketWallet &&
        !found.has(a.userTicketId.toString()),
      "megapot_purchase_mismatch",
      409,
    );
    found.add(a.userTicketId.toString());
  }
  insist(found.size === expected.size, "megapot_purchase_ticket_missing", 409);
  for (const id of offer.ticketIds) {
    const owner = await client.readContract({
      address: nft,
      abi: nftAbi,
      functionName: "ownerOf",
      args: [BigInt(id)],
      blockNumber: head.number,
    });
    insist(
      owner.toLowerCase() === profile.ticketWallet,
      "megapot_ticket_not_owned",
      409,
    );
  }
  insist(
    (await client.getBlock({ blockNumber: head.number })).hash === head.hash,
    "megapot_head_changed",
    409,
  );
  return {
    receiptHash: hashJson({
      chainId: MEGAPOT_CHAIN_ID,
      transactionHash: offer.purchaseHash,
      blockHash: receipt.blockHash,
      tickets: [...found].sort(),
    }),
  };
}
/** A positive award requires an actual, canonical USDC collection receipt for these exact tickets. */
export async function megapotWinnings(
  offer: RewardOfferInput,
  profile: RewardsProfile,
  claimHash?: string,
  options?: MegapotClientOptions,
) {
  const { client, head } = await checked(options);
  const [current, state] = await Promise.all([
    client.readContract({
      address: jackpot,
      abi,
      functionName: "currentDrawingId",
      blockNumber: head.number,
    }),
    client.readContract({
      address: jackpot,
      abi,
      functionName: "getDrawingState",
      args: [BigInt(offer.drawingId)],
      blockNumber: head.number,
    }),
  ]);
  insist(
    current > BigInt(offer.drawingId) && state.winningTicket !== 0n,
    "megapot_drawing_pending",
    409,
  );
  if (!claimHash) {
    for (const id of offer.ticketIds) {
      const owner = await client.readContract({
        address: nft,
        abi: nftAbi,
        functionName: "ownerOf",
        args: [BigInt(id)],
        blockNumber: head.number,
      });
      insist(
        owner.toLowerCase() === profile.ticketWallet,
        "megapot_collection_receipt_required",
        409,
      );
    }
    const [tiers, payouts] = await Promise.all([
      client.readContract({
        address: jackpot,
        abi,
        functionName: "getTicketTierIds",
        args: [offer.ticketIds.map(BigInt)],
        blockNumber: head.number,
      }),
      client.readContract({
        address: jackpot,
        abi,
        functionName: "getDrawingTierPayouts",
        args: [BigInt(offer.drawingId)],
        blockNumber: head.number,
      }),
    ]);
    insist(
      tiers.length === offer.ticketIds.length &&
        tiers.every((t) => t >= 0n && t < 12n),
      "megapot_ticket_tiers_invalid",
      503,
    );
    insist(
      tiers.every((t) => payouts[Number(t)] === 0n),
      "megapot_collection_receipt_required",
      409,
    );
    return {
      usdcAtomic: "0",
      receiptHash: hashJson({
        drawingId: offer.drawingId,
        head: head.hash,
        ticketIds: offer.ticketIds,
        tiers: tiers.map(String),
        payouts: payouts.map(String),
      }),
    };
  }
  const { receipt } = await receiptAt(claimHash, options),
    tx = await client.getTransaction({ hash: claimHash as Hex });
  insist(
    tx.from.toLowerCase() === profile.ticketWallet &&
      tx.to?.toLowerCase() === jackpot,
    "megapot_collection_wallet_mismatch",
    409,
  );
  const call = decodeFunctionData({ abi, data: tx.input });
  insist(
    call.functionName === "claimWinnings",
    "megapot_collection_call_mismatch",
    409,
  );
  const selected = call.args[0].map(String).sort(),
    expected = [...offer.ticketIds].sort();
  insist(
    JSON.stringify(selected) === JSON.stringify(expected),
    "megapot_collection_ticket_mismatch",
    409,
  );
  const claimed = new Set<string>(),
    burned = new Set<string>();
  let sum = 0n,
    received = 0n,
    transferCount = 0;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() === jackpot) {
      let event;
      try {
        event = decodeEventLog({
          abi,
          eventName: "TicketWinningsClaimed",
          data: log.data,
          topics: log.topics,
        });
      } catch {
        continue;
      }
      if (event.eventName !== "TicketWinningsClaimed") continue;
      const a = event.args,
        id = a.userTicketId.toString();
      insist(
        expected.includes(id) &&
          !claimed.has(id) &&
          a.drawingId.toString() === offer.drawingId &&
          a.userAddress.toLowerCase() === profile.ticketWallet,
        "megapot_collection_event_mismatch",
        409,
      );
      claimed.add(id);
      sum += a.winningsAmount;
    }
    if (log.address.toLowerCase() === nft) {
      let e;
      try {
        e = decodeEventLog({
          abi: nftAbi,
          eventName: "Transfer",
          data: log.data,
          topics: log.topics,
        });
      } catch {
        continue;
      }
      const id = e.args.tokenId.toString();
      if (expected.includes(id)) {
        insist(
          e.args.from.toLowerCase() === profile.ticketWallet &&
            BigInt(e.args.to) === 0n &&
            !burned.has(id),
          "megapot_collection_burn_mismatch",
          409,
        );
        burned.add(id);
      }
    }
    if (log.address.toLowerCase() === token) {
      let e;
      try {
        e = decodeEventLog({
          abi: erc20Abi,
          eventName: "Transfer",
          data: log.data,
          topics: log.topics,
        });
      } catch {
        continue;
      }
      if (e.eventName !== "Transfer") continue;
      if (
        e.args.from.toLowerCase() === jackpot &&
        e.args.to.toLowerCase() === profile.ticketWallet
      ) {
        received += e.args.value;
        transferCount++;
      }
    }
  }
  insist(
    claimed.size === expected.length &&
      burned.size === expected.length &&
      transferCount === 1 &&
      received === sum,
    "megapot_collection_not_backed",
    409,
  );
  return {
    usdcAtomic: sum.toString(),
    transactionHash: claimHash,
    blockHash: receipt.blockHash,
    blockNumber: receipt.blockNumber.toString(),
    receiptHash: hashJson({
      chainId: MEGAPOT_CHAIN_ID,
      hash: claimHash,
      blockHash: receipt.blockHash,
      ticketIds: expected,
      usdcAtomic: sum.toString(),
    }),
  };
}
