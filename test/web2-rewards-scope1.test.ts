// Deliverable C (D11 Scope 1): Base mainnet (8453) Megapot + production Very +
// MegaETH testnet (6343) test USDm manual-pilot Web2 rewards, egress pinning,
// golden-digest preservation for simulated and reward-free installs, and
// read-only external probe.
import test from "node:test";
import { walletJourney } from "./quicknet-wallet-journey.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  canonical,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { parseWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { digest, sign } from "../packages/protocol/index.ts";
import {
  packStudyOutcomes,
  studyExercisesHash,
  type StudyOutcome,
} from "../packages/protocol/learning-results-v3.ts";
import {
  rewardScore,
  type KaraokeResultBody,
  type LineOutcome,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type {
  RewardChain,
  RewardCredit,
  RewardPayment,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import {
  MEGAPOT_CHAIN_ID,
  MEGAPOT_DEFAULT_RPC_URL,
  MEGAPOT_JACKPOT,
  MEGAPOT_JACKPOT_CODE_HASH,
  MEGAPOT_TICKET_NFT,
  MEGAPOT_USDC,
  checkMegapotDeployment,
  megapotPurchase,
  megapotWinnings,
} from "../packages/rewards/megapot.ts";
import { PAY_ONCE } from "../packages/rewards/pay-once.ts";
import { decrypt, encrypt } from "../packages/rewards/very-transport.ts";
import {
  STUDY_V5_RESULT_SCHEMA,
  STUDY_V5_RESULT_SIGNING_KIND,
  studyV5RewardResultKey,
} from "../packages/study/private-v5.ts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { blockKey } from "../packages/community/blocks.ts";
import { probeWeb2RewardsScope1 } from "../harness/probe-web2-rewards-scope1.ts";
import {
  initializeWeb2Schema,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import {
  PRODUCTION_VERY_BRIDGE_ORIGIN,
  PRODUCTION_VERY_VERIFIER_ORIGIN,
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeReleaseBindings,
  web2PrivatePracticeMigrations,
  type Web2PrivatePracticeDanceSelection,
  type Web2PrivatePracticeLearningSelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  communityFetch,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { quicknetKaraokeClosure, web2StudyRewardSourceHash } from "../services/web2-song-rewards.ts";
import { installedEvidence } from "./quicknet-installed-evidence.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { quicknetOffchainSource } from "../packages/rewards/quicknet-authority.ts";
import { mountedOperator, checkMountedGates } from "./quicknet-mounted-gates.ts";
import { offchainFixture } from "./quicknet-offchain-fixture.ts";
import { proofFixture } from "./very-fixture.ts";

const execFileAsync = promisify(execFile);
const sha256Hex = (value: string) =>
  "0x" + createHash("sha256").update(value).digest("hex");

// Pre-edit golden digests captured on clean origin/main 2b22065f (post-#164
// and #167, using the real host Unix-socket community-dance-renderer) before
// any Deliverable C (Scope 1) edits. Simulated and reward-free installs must
// stay byte-for-byte identical.
const GOLDEN_PRE_SCOPE1 = {
  noRewards: {
    produced:
      "0x75d865633a3de2b01c0a1f43b8db258a0e2b04c85209b40319bd2fc4b3097626",
    graph:
      "0x5227a904941b1572185a474048801d90166c8dea6b9e105cc3c7aef6ae5bd954",
    renderedConfig:
      "0xe95a430391bccb6d5b7283a0751da34d93dbf60d5bd4b23cc8e53797f2a16b3b",
  },
  simulatedRewards: {
    produced:
      "0xa0dc6117bc9ae68a3b57425de0141f67427f573080bb578ca13b4e48d4f27502",
    graph:
      "0x7fc75dde12bae46067a8fc67600c75a4525e484ff3d380ca8f5250926bbf92a5",
    renderedConfig:
      "0x916c504d80f583a0f1154fd32277e714a6708e36fd46e77b7e3f84a6c7e601e6",
  },
} as const;

const MEGAPOT_ABI = parseAbi([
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

const NFT_ABI = parseAbi([
  "function ownerOf(uint256) view returns (address)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
]);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

const PINNED_JACKPOT_RUNTIME = (
  JSON.parse(
    await readFile(
      new URL("./fixtures/megapot-8453-jackpot-runtime.json", import.meta.url),
      "utf8",
    ),
  ) as { runtimeBytecode: Hex }
).runtimeBytecode;

function goldenInputs() {
  const origin = "https://golden-scope1.web2.example";
  const communityKey = ("0x" + "11".repeat(32)) as Hex;
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = ("0x" + "12".repeat(32)) as Hex;
  const directory = ("0x" + "21".repeat(20)) as Address;
  const postsContract = ("0x" + "22".repeat(20)) as Address;
  const controller = ("0x" + "23".repeat(20)) as Address;
  const studyContract = ("0x" + "24".repeat(20)) as Address;
  const danceContract = ("0x" + "25".repeat(20)) as Address;
  const capturePolicy = ("0x" + "26".repeat(20)) as Address;
  const tokenAddress = ("0x" + "27".repeat(20)) as Address;
  const operatorWallet = ("0x" + "28".repeat(20)) as Address;
  const payoutWallet = ("0x" + "29".repeat(20)) as Address;
  const ticketWallet = ("0x" + "2a".repeat(20)) as Address;
  const karaokeOpAddress = ("0x" + "2b".repeat(20)) as Address;
  const karaokeIssuerAddress = ("0x" + "2c".repeat(20)) as Address;

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityId,
    communityKey,
    installationId,
  });
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Golden Scope1",
    planId: "golden-scope1",
    postingPeriod: "2026-12",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    ipfsGateways: ["https://ipfs.example/ipfs/"],
    managedOrigin: "https://managed.example",
    directoryProfile,
    posts: {
      address: postsContract,
      deploymentBlock: "1",
      runtimeCodeHash: ("0x" + "31".repeat(32)) as Hex,
    },
    freshness: { maxSafeBlockAgeSeconds: "3600" },
  };
  const speechAdmission = {
    communityId,
    keyGeneration: "gen-1",
    dailyUnits: 100,
    websiteStudyReservedUnits: 50,
    telegramTrialUnits: 0,
  };
  const studyProfile = {
    schema: "pirate.study-private-runtime/5" as const,
    version: 5 as const,
    chainId: 6343 as const,
    communityId,
    sourceChainId: 6343 as const,
    contract: studyContract,
    releaseHash: ("0x" + "32".repeat(32)) as Hex,
    speechPolicyHash: digest(speechAdmission) as Hex,
  };
  const learning: Web2PrivatePracticeLearningSelection = {
    study: true,
    karaoke: true,
    profile: studyProfile,
    speechAdmission,
    speechBudget: { service: "operator", className: "SpeechBudget" },
    karaokeOperator: {
      service: "operator",
      address: karaokeOpAddress,
      issuerAddress: karaokeIssuerAddress,
      origin,
      communityAddress: controller,
      paymentChainId: 6343,
      signatureChainId: 6343,
      paymentToken: tokenAddress,
      rpcUrl: "https://carrot.megaeth.com/rpc",
      signerKeyFile: "/run/pirate/karaoke-signer.key",
      operatorKeyFile: "/run/pirate/operator.key",
      quoteValidFrom: 1794070000,
      quoteValidUntil: 1794073600,
      stateRoot: "/var/lib/pirate/operator",
    },
  };
  const dancePin = {
    directory,
    directoryRuntimeHash: directoryV3Build.runtimeCodeHash,
    learningRecords: studyContract,
    learningRecordsRuntimeHash: ("0x" + "33".repeat(32)) as Hex,
    posts: postsContract,
    postsRuntimeHash: ("0x" + "31".repeat(32)) as Hex,
    executionRule: hashText("rule") as Hex,
    deploymentBlock: 1n,
    runtimeCodeHash: ("0x" + "34".repeat(32)) as Hex,
  };
  const danceDomain = { chainId: 6343n, verifier: danceContract, communityId };
  const danceSource = {
    schema: "pirate.dance-canonical-source/2" as const,
    domain: { chainId: "6343", verifier: danceContract, communityId },
    pin: { ...dancePin, deploymentBlock: "1" },
    sourceHash: danceSourceHash(danceDomain, dancePin),
    capturePolicy,
    capturePolicyRuntimeHash: ("0x" + "36".repeat(32)) as Hex,
  };
  const dance: Web2PrivatePracticeDanceSelection = {
    policy: {
      version: "pirate.dance-private-policy/2",
      configurationRevision: 2,
      rulesEpoch: 1,
      mediaEpoch: 1,
      captureTtlMs: 300000,
      consent: {
        version: "dance-consent-v2",
        termsHash: hashText("terms-v2"),
        publicityPolicyHash: hashText("publicity-v2"),
      },
      reviewerConsent: {
        version: "reviewer-consent-v2",
        publicityPolicyHash: hashText("publicity-v2"),
      },
      rulesDocument: "Dance rules",
      rubricText: "Dance rubric",
      mediaPolicyDocument: "Media policy",
    } as never,
    source: danceSource,
    rendererService: "dance-renderer",
    rendererStateRoot: "/var/lib/pirate/dance-renderer",
    publisherKeyFile: "/run/pirate/publisher.key",
  };
  const scope = "a".repeat(64);
  const baseGraph: NativeGraph = {
    installationId: "inst-golden-1",
    durableScope: scope,
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      database: "/var/lib/pirate/db",
      objects: "/var/lib/pirate/objects",
      jobs: "/var/lib/pirate/jobs",
      scheduler: "/var/lib/pirate/scheduler",
      readiness: "/var/lib/pirate/readiness",
    },
    socket: "/run/pirate/runtime.sock",
    applicationBindings: [
      { name: "COMMUNITY_NAME", text: "Golden Scope1" },
      { name: "PLAN_ID", text: "golden-scope1" },
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope },
    maintenanceConfiguration: { scope },
    directoryRuntimeBinding: JSON.stringify(deployment),
    allowedOrigins: ["https://carrot.megaeth.com", "https://ipfs.example"],
    secretBindings: [],
    listenAddress: "127.0.0.1:8443",
    tls: {
      keyFile: "/run/pirate/tls.key",
      certificateFile: "/run/pirate/tls.crt",
    },
    migrationPlanFile: "/opt/pirate/release/migrations.json",
    probePlanFile: "/opt/pirate/release/probe.json",
    readbackKeyFile: "/run/pirate/readback.key",
  };
  const baseProfile: RewardsProfile = {
    schema: "pirate.manual-rewards/1",
    programId: ("0x" + "ef".repeat(32)) as Hex,
    mode: "simulated",
    chainId: 6343,
    token: tokenAddress,
    decimals: 6,
    operatorWallet,
    payoutWallet,
    ticketWallet,
    veryAppId: "offline-golden-very",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    resultSourceHash: ("0x" + "88".repeat(32)) as Hex,
  };
  return {
    deployment,
    learning,
    dance,
    scope,
    baseGraph,
    baseProfile,
    studyProfile,
  };
}

/**
 * In-memory Base mainnet (8453) Megapot JSON-RPC double backed by the real
 * captured Base 8453 Jackpot runtime bytecode fixture. Zero network access.
 */
function createMegapot8453Rpc(options: {
  ticketWallet: Address;
  safeBlockNumber?: bigint;
  safeBlockTimestampSec?: bigint;
  currentDrawingId?: bigint;
}) {
  let chainId = MEGAPOT_CHAIN_ID as number;
  let jackpotCode: Hex = PINNED_JACKPOT_RUNTIME;
  let safeBlockNumber = options.safeBlockNumber ?? 67_829_727n;
  let safeBlockTimestampSec =
    options.safeBlockTimestampSec ?? BigInt(Math.floor(Date.now() / 1000) - 60);
  let currentDrawingId = options.currentDrawingId ?? 260n;

  const blockHashes = new Map<string, Hex>();
  const blockHashFor = (n: bigint): Hex => {
    const key = n.toString();
    const existing = blockHashes.get(key);
    if (existing) return existing;
    const h = hashText(`base-8453-block:${key}`) as Hex;
    blockHashes.set(key, h);
    return h;
  };

  type DrawingState = {
    drawingTime: bigint;
    winningTicket: bigint;
    jackpotLock: boolean;
    tierPayouts: bigint[];
  };
  const drawings = new Map<string, DrawingState>();
  const owners = new Map<string, Address>();
  const ticketTiers = new Map<string, bigint>();
  const receipts = new Map<string, Record<string, unknown>>();
  const transactions = new Map<string, Record<string, unknown>>();
  const urls: string[] = [];

  const setDrawing = (
    drawingId: bigint,
    state: Partial<DrawingState> & { drawingTime: bigint },
  ) => {
    drawings.set(drawingId.toString(), {
      drawingTime: state.drawingTime,
      winningTicket: state.winningTicket ?? 0n,
      jackpotLock: state.jackpotLock ?? false,
      tierPayouts:
        state.tierPayouts ??
        Array.from({ length: 12 }, () => 0n),
    });
  };

  const recordPurchase = (input: {
    txHash: Hex;
    blockNumber: bigint;
    drawingId: bigint;
    ticketIds: bigint[];
    recipient?: Address;
  }) => {
    const recipient = (input.recipient ?? options.ticketWallet).toLowerCase() as Address;
    const bHash = blockHashFor(input.blockNumber);
    const logs = input.ticketIds.map((ticketId, idx) => {
      owners.set(ticketId.toString(), recipient);
      return {
        address: MEGAPOT_JACKPOT,
        topics: encodeEventTopics({
          abi: MEGAPOT_ABI,
          eventName: "TicketPurchased",
          args: {
            recipient,
            currentDrawingId: input.drawingId,
            source: ("0x" + "00".repeat(32)) as Hex,
          },
        }),
        data: encodeAbiParameters(
          [
            { type: "uint256" },
            { type: "uint8[]" },
            { type: "uint8" },
            { type: "bytes32" },
          ],
          [ticketId, [1, 2, 3, 4, 5], 1, ("0x" + "00".repeat(32)) as Hex],
        ),
        blockHash: bHash,
        blockNumber: `0x${input.blockNumber.toString(16)}`,
        transactionHash: input.txHash,
        transactionIndex: "0x0",
        logIndex: `0x${idx.toString(16)}`,
        removed: false,
      };
    });
    receipts.set(input.txHash.toLowerCase(), {
      transactionHash: input.txHash,
      transactionIndex: "0x0",
      blockNumber: `0x${input.blockNumber.toString(16)}`,
      blockHash: bHash,
      from: recipient,
      to: MEGAPOT_JACKPOT,
      cumulativeGasUsed: "0x5208",
      gasUsed: "0x5208",
      effectiveGasPrice: "0x1",
      contractAddress: null,
      logs,
      logsBloom: `0x${"00".repeat(256)}`,
      status: "0x1",
      type: "0x2",
    });
  };

  const recordWinningClaim = (input: {
    txHash: Hex;
    blockNumber: bigint;
    drawingId: bigint;
    ticketIds: bigint[];
    winningsPerTicket: bigint[];
    claimer?: Address;
  }) => {
    const claimer = (input.claimer ?? options.ticketWallet).toLowerCase() as Address;
    const bHash = blockHashFor(input.blockNumber);
    const logs: Record<string, unknown>[] = [];
    let total = 0n;
    let logIndex = 0;
    // Other events of the same contracts do not count toward the collection.
    for (const other of [
      {
        address: MEGAPOT_JACKPOT,
        topics: encodeEventTopics({
          abi: MEGAPOT_ABI,
          eventName: "TicketPurchased",
          args: {
            recipient: claimer,
            currentDrawingId: input.drawingId + 1n,
            source: ("0x" + "00".repeat(32)) as Hex,
          },
        }),
        data: encodeAbiParameters(
          [
            { type: "uint256" },
            { type: "uint8[]" },
            { type: "uint8" },
            { type: "bytes32" },
          ],
          [999_999n, [1, 2, 3, 4, 5], 1, ("0x" + "00".repeat(32)) as Hex],
        ),
      },
      {
        address: MEGAPOT_USDC,
        topics: encodeEventTopics({
          abi: erc20Abi,
          eventName: "Approval",
          args: { owner: claimer, spender: MEGAPOT_JACKPOT },
        }),
        data: encodeAbiParameters([{ type: "uint256" }], [1_000_000n]),
      },
    ])
      logs.push({
        ...other,
        blockHash: bHash,
        blockNumber: `0x${input.blockNumber.toString(16)}`,
        transactionHash: input.txHash,
        transactionIndex: "0x0",
        logIndex: `0x${(logIndex++).toString(16)}`,
        removed: false,
      });
    input.ticketIds.forEach((ticketId, i) => {
      const amt = input.winningsPerTicket[i]!;
      total += amt;
      owners.set(ticketId.toString(), ZERO_ADDRESS);
      logs.push({
        address: MEGAPOT_JACKPOT,
        topics: encodeEventTopics({
          abi: MEGAPOT_ABI,
          eventName: "TicketWinningsClaimed",
          args: {
            userAddress: claimer,
            drawingId: input.drawingId,
          },
        }),
        data: encodeAbiParameters(
          [
            { type: "uint256" },
            { type: "uint256" },
            { type: "bool" },
            { type: "uint256" },
          ],
          [ticketId, 3n, true, amt],
        ),
        blockHash: bHash,
        blockNumber: `0x${input.blockNumber.toString(16)}`,
        transactionHash: input.txHash,
        transactionIndex: "0x0",
        logIndex: `0x${(logIndex++).toString(16)}`,
        removed: false,
      });
      logs.push({
        address: MEGAPOT_TICKET_NFT,
        topics: encodeEventTopics({
          abi: NFT_ABI,
          eventName: "Transfer",
          args: {
            from: claimer,
            to: ZERO_ADDRESS,
            tokenId: ticketId,
          },
        }),
        data: "0x",
        blockHash: bHash,
        blockNumber: `0x${input.blockNumber.toString(16)}`,
        transactionHash: input.txHash,
        transactionIndex: "0x0",
        logIndex: `0x${(logIndex++).toString(16)}`,
        removed: false,
      });
    });
    logs.push({
      address: MEGAPOT_USDC,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: "Transfer",
        args: {
          from: MEGAPOT_JACKPOT,
          to: claimer,
        },
      }),
      data: encodeAbiParameters([{ type: "uint256" }], [total]),
      blockHash: bHash,
      blockNumber: `0x${input.blockNumber.toString(16)}`,
      transactionHash: input.txHash,
      transactionIndex: "0x0",
      logIndex: `0x${(logIndex++).toString(16)}`,
      removed: false,
    });
    const callData = encodeFunctionData({
      abi: MEGAPOT_ABI,
      functionName: "claimWinnings",
      args: [input.ticketIds],
    });
    transactions.set(input.txHash.toLowerCase(), {
      hash: input.txHash,
      nonce: "0x1",
      blockHash: bHash,
      blockNumber: `0x${input.blockNumber.toString(16)}`,
      transactionIndex: "0x0",
      from: claimer,
      to: MEGAPOT_JACKPOT,
      value: "0x0",
      gas: "0x30000",
      gasPrice: "0x1",
      input: callData,
      type: "0x2",
    });
    receipts.set(input.txHash.toLowerCase(), {
      transactionHash: input.txHash,
      transactionIndex: "0x0",
      blockNumber: `0x${input.blockNumber.toString(16)}`,
      blockHash: bHash,
      from: claimer,
      to: MEGAPOT_JACKPOT,
      cumulativeGasUsed: "0x15000",
      gasUsed: "0x15000",
      effectiveGasPrice: "0x1",
      contractAddress: null,
      logs,
      logsBloom: `0x${"00".repeat(256)}`,
      status: "0x1",
      type: "0x2",
    });
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(url);
    assert.equal(init?.redirect, "manual", "megapot RPC must never follow redirects");
    assert.equal(init?.credentials, "omit", "megapot RPC must omit credentials");
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id: number;
      method: string;
      params?: unknown[];
    };
    let result: unknown;
    switch (req.method) {
      case "eth_chainId":
        result = `0x${chainId.toString(16)}`;
        break;
      case "eth_getBlockByNumber": {
        const tag = String(req.params?.[0] ?? "safe");
        const num = tag === "safe" ? safeBlockNumber : BigInt(tag);
        result = {
          number: `0x${num.toString(16)}`,
          hash: blockHashFor(num),
          timestamp: `0x${safeBlockTimestampSec.toString(16)}`,
          transactions: [],
          gasLimit: "0x1000000",
          gasUsed: "0x1",
          size: "0x1",
          difficulty: "0x0",
          totalDifficulty: "0x0",
          extraData: "0x",
          logsBloom: `0x${"00".repeat(256)}`,
          miner: ZERO_ADDRESS,
          mixHash: `0x${"00".repeat(32)}`,
          nonce: "0x0000000000000000",
          parentHash: `0x${"00".repeat(32)}`,
          receiptsRoot: `0x${"00".repeat(32)}`,
          sha3Uncles: `0x${"00".repeat(32)}`,
          stateRoot: `0x${"00".repeat(32)}`,
          transactionsRoot: `0x${"00".repeat(32)}`,
          uncles: [],
        };
        break;
      }
      case "eth_getCode": {
        const addr = String(req.params?.[0] ?? "").toLowerCase();
        result = addr === MEGAPOT_JACKPOT ? jackpotCode : "0x";
        break;
      }
      case "eth_getTransactionReceipt": {
        const h = String(req.params?.[0] ?? "").toLowerCase();
        result = receipts.get(h) ?? null;
        break;
      }
      case "eth_getTransactionByHash": {
        const h = String(req.params?.[0] ?? "").toLowerCase();
        result = transactions.get(h) ?? null;
        break;
      }
      case "eth_call": {
        const call = req.params?.[0] as { to: string; data: Hex };
        const to = call.to.toLowerCase();
        if (to === MEGAPOT_JACKPOT) {
          const decoded = decodeFunctionData({
            abi: MEGAPOT_ABI,
            data: call.data,
          });
          if (decoded.functionName === "usdc") {
            result = encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "usdc",
              result: MEGAPOT_USDC,
            });
          } else if (decoded.functionName === "jackpotNFT") {
            result = encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "jackpotNFT",
              result: MEGAPOT_TICKET_NFT,
            });
          } else if (decoded.functionName === "currentDrawingId") {
            result = encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "currentDrawingId",
              result: currentDrawingId,
            });
          } else if (decoded.functionName === "getDrawingState") {
            const id = decoded.args[0];
            const d = drawings.get(id.toString()) ?? {
              drawingTime: safeBlockTimestampSec + 3600n,
              winningTicket: 0n,
              jackpotLock: false,
              tierPayouts: Array.from({ length: 12 }, () => 0n),
            };
            result = encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "getDrawingState",
              result: {
                prizePool: 50_000_000_000n,
                ticketPrice: 1_000_000n,
                edgePerTicket: 300_000n,
                referralWinShare: 0n,
                referralFee: 0n,
                globalTicketsBought: 100n,
                lpEarnings: 0n,
                drawingTime: d.drawingTime,
                winningTicket: d.winningTicket,
                ballMax: 30,
                bonusballMax: 10,
                payoutCalculator: ZERO_ADDRESS,
                jackpotLock: d.jackpotLock,
              },
            });
          } else if (decoded.functionName === "getDrawingTierPayouts") {
            const id = decoded.args[0];
            const d = drawings.get(id.toString());
            const payouts = (
              d?.tierPayouts ?? Array.from({ length: 12 }, () => 0n)
            ) as [
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
              bigint,
            ];
            result = encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "getDrawingTierPayouts",
              result: payouts,
            });
          } else if (decoded.functionName === "getTicketTierIds") {
            const ids = decoded.args[0];
            result = encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "getTicketTierIds",
              result: ids.map((id) => ticketTiers.get(id.toString()) ?? 0n),
            });
          } else {
            throw new Error(`unexpected jackpot call: ${decoded.functionName}`);
          }
        } else if (to === MEGAPOT_TICKET_NFT) {
          const decoded = decodeFunctionData({
            abi: NFT_ABI,
            data: call.data,
          });
          assert.equal(decoded.functionName, "ownerOf");
          const owner = owners.get(decoded.args[0].toString()) ?? ZERO_ADDRESS;
          result = encodeFunctionResult({
            abi: NFT_ABI,
            functionName: "ownerOf",
            result: owner,
          });
        } else {
          throw new Error(`unexpected eth_call target: ${to}`);
        }
        break;
      }
      default:
        throw new Error(`unexpected RPC method: ${req.method}`);
    }
    return Response.json({ jsonrpc: "2.0", id: req.id, result });
  };

  return {
    fetchFn,
    urls,
    setChainId: (next: number) => {
      chainId = next;
    },
    setJackpotCode: (next: Hex) => {
      jackpotCode = next;
    },
    setSafeHead: (num: bigint, timestampSec: bigint) => {
      safeBlockNumber = num;
      safeBlockTimestampSec = timestampSec;
    },
    setCurrentDrawingId: (next: bigint) => {
      currentDrawingId = next;
    },
    setDrawing,
    setTicketTier: (ticketId: bigint, tier: bigint) => {
      ticketTiers.set(ticketId.toString(), tier);
    },
    recordPurchase,
    recordWinningClaim,
  };
}

type SplitRow = {
  name: string;
  sha256: string;
  sql: string;
  statements: string[];
};

async function splitSql(
  root: string,
  names: string[],
  mode?: "web2-first-song/1",
): Promise<SplitRow[]> {
  const args = [
    "-B",
    "deploy/linux/split-migrations.py",
    root,
    JSON.stringify(names),
  ];
  if (mode) args.push(mode);
  const { stdout } = await execFileAsync("/usr/bin/python3", args, {
    maxBuffer: 2 * 1024 ** 2,
  });
  return JSON.parse(stdout) as SplitRow[];
}

async function createFreshWeb2Db(mf: Miniflare, binding = "DB", quicknet = false) {
  const db = (await mf.getD1Database(binding)) as unknown as D1Database;
  const migrationDir = "apps/community-wizard/infra/migrations";
  const all = await readdir(migrationDir);
  const selected = web2PrivatePracticeMigrations({
    study: true,
    karaoke: true,
    rewards: true,
  });
  const names = communityMigrations(all, { ...selected, quicknet });
  const numbered = await splitSql(migrationDir, names);
  for (const row of numbered) {
    await db.batch(row.statements.map((sql) => db.prepare(sql)));
  }
  const overlays = await splitSql(
    ".",
    [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ],
    "web2-first-song/1",
  );
  const plan: Web2SchemaPlan = {
    schema: "pirate.linux-web2-schema/1",
    overlays,
  };
  await initializeWeb2Schema(db, plan, "b".repeat(64));
  return db;
}

test("golden digest proof: reward-free and simulated-rewards Web2 installs stay byte-for-byte unchanged", () => {
  // Since those digests, every Web2 release also selects Study's v5 grader
  // migration. That is the only difference allowed.
  const withoutGrader = (
    produced: ReturnType<typeof buildWeb2PrivatePracticeReleaseBindings>,
  ) => {
    const { studyGraderV5, ...migrations } = produced.migrations;
    assert.equal(studyGraderV5, true);
    return { ...produced, migrations };
  };
  const g = goldenInputs();
  const noRewardsProduced = buildWeb2PrivatePracticeReleaseBindings({
    deployment: g.deployment,
    durableScope: g.scope,
    learning: g.learning,
    dance: g.dance,
  });
  const noRewardsApplied = applyWeb2PrivatePracticeToGraph(
    g.baseGraph,
    noRewardsProduced,
  );
  assert.equal(
    sha256Hex(canonical(withoutGrader(noRewardsProduced))),
    GOLDEN_PRE_SCOPE1.noRewards.produced,
  );
  assert.equal(
    sha256Hex(canonical(noRewardsApplied.graph)),
    GOLDEN_PRE_SCOPE1.noRewards.graph,
  );
  assert.equal(
    sha256Hex(noRewardsApplied.renderedConfig),
    GOLDEN_PRE_SCOPE1.noRewards.renderedConfig,
  );

  const simGraph: NativeGraph = {
    ...structuredClone(g.baseGraph),
    allowedOrigins: [
      "https://carrot.megaeth.com",
      "https://ipfs.example",
      "https://very-bridge.test",
      "https://very-verify.test",
    ],
    fixtureTransport: {
      schema: "pirate.linux-local-fixture-transport/1",
      peer: "10.200.0.2",
      routes: [
        {
          origin: "https://very-bridge.test",
          upstream: "http://10.200.0.2:9001/fixture/very-bridge",
        },
        {
          origin: "https://very-verify.test",
          upstream: "http://10.200.0.2:9001/fixture/very-verify",
        },
      ],
    },
  };
  const simRewardsProduced = buildWeb2PrivatePracticeReleaseBindings({
    deployment: g.deployment,
    durableScope: g.scope,
    learning: g.learning,
    dance: g.dance,
    rewards: {
      profile: g.baseProfile,
      simulatedPrizeUsdcAtomic: "10000000",
      simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
      simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
    },
  });
  const simRewardsApplied = applyWeb2PrivatePracticeToGraph(
    simGraph,
    simRewardsProduced,
  );
  assert.equal(
    sha256Hex(canonical(withoutGrader(simRewardsProduced))),
    GOLDEN_PRE_SCOPE1.simulatedRewards.produced,
  );
  assert.equal(
    sha256Hex(canonical(simRewardsApplied.graph)),
    GOLDEN_PRE_SCOPE1.simulatedRewards.graph,
  );
  assert.equal(
    sha256Hex(simRewardsApplied.renderedConfig),
    GOLDEN_PRE_SCOPE1.simulatedRewards.renderedConfig,
  );
});

test("Scope 1 release builder and egress policy refuse fixtureTransport, simulated/rehearsal inputs, local URLs, and missing allowedOrigins, and allowlist the exact four origins in egress-policy.worker.mjs", async () => {
  const g = goldenInputs();
  const liveProfile: RewardsProfile = {
    ...g.baseProfile,
    mode: "live-testnet",
    veryAppId: "pirate-scope1-prod-app",
    rpcUrl: "https://carrot.megaeth.com/rpc",
  };

  // Refuses rehearsal and rehearsalHistory in Web2 live-testnet mode (D5/D11).
  assert.throws(
    () =>
      buildWeb2PrivatePracticeReleaseBindings({
        deployment: g.deployment,
        durableScope: g.scope,
        learning: g.learning,
        rewards: {
          profile: {
            ...liveProfile,
            rehearsal: {
              schema: "pirate.reward-rehearsal/1",
              offerId: "rehearsal_not_allowed",
              prizeUsdcAtomic: "1000000",
            },
          },
        },
      }),
    /web2_live_rewards_rehearsal_refused/,
  );

  // Refuses simulated prize or simulated Very URLs in live-testnet mode.
  assert.throws(
    () =>
      buildWeb2PrivatePracticeReleaseBindings({
        deployment: g.deployment,
        durableScope: g.scope,
        learning: g.learning,
        rewards: {
          profile: liveProfile,
          simulatedPrizeUsdcAtomic: "1000000",
        },
      }),
    /web2_live_rewards_simulated_input_refused/,
  );
  assert.throws(
    () =>
      buildWeb2PrivatePracticeReleaseBindings({
        deployment: g.deployment,
        durableScope: g.scope,
        learning: g.learning,
        rewards: {
          profile: liveProfile,
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
        },
      }),
    /web2_live_rewards_simulated_input_refused/,
  );

  // Refuses megapotRpcUrl on simulated mode.
  assert.throws(
    () =>
      buildWeb2PrivatePracticeReleaseBindings({
        deployment: g.deployment,
        durableScope: g.scope,
        learning: g.learning,
        rewards: {
          profile: g.baseProfile,
          simulatedPrizeUsdcAtomic: "1000000",
          simulatedVeryBridgeUrl: "https://very-bridge.test/api/v1",
          simulatedVeryVerifierUrl: "https://very-verify.test/api/v1/verify",
          megapotRpcUrl: "https://mainnet.base.org",
        },
      }),
    /web2_simulated_rewards_megapot_rpc_refused/,
  );

  // Refuses local/test/example/credentialed RPC URLs in live-testnet mode.
  for (const badUrl of [
    "https://127.0.0.1:8545",
    "https://169.254.169.254/rpc",
    "https://10.0.0.1/rpc",
    "https://localhost/rpc",
    "https://rpc.example/base",
    "https://rpc.test/base",
    "https://offline.invalid",
    "https://user:pass@mainnet.base.org",
    "http://mainnet.base.org",
  ]) {
    assert.throws(
      () =>
        buildWeb2PrivatePracticeReleaseBindings({
          deployment: g.deployment,
          durableScope: g.scope,
          learning: g.learning,
          rewards: {
            profile: { ...liveProfile, rpcUrl: badUrl },
          },
        }),
      /web2_live_rewards_rpc_invalid|invalid_reward_rpc/,
    );
    assert.throws(
      () =>
        buildWeb2PrivatePracticeReleaseBindings({
          deployment: g.deployment,
          durableScope: g.scope,
          learning: g.learning,
          rewards: {
            profile: liveProfile,
            megapotRpcUrl: badUrl,
          },
        }),
      /web2_live_rewards_megapot_rpc_invalid/,
    );
  }

  const liveProduced = buildWeb2PrivatePracticeReleaseBindings({
    deployment: g.deployment,
    durableScope: g.scope,
    learning: g.learning,
    dance: g.dance,
    rewards: { profile: liveProfile },
  });
  const liveTexts = Object.fromEntries(
    liveProduced.applicationBindings
      .filter((b): b is { name: string; text: string } => "text" in b)
      .map((b) => [b.name, b.text]),
  );
  assert.equal(liveTexts.WEB2_REWARDS_MEGAPOT_RPC_URL, MEGAPOT_DEFAULT_RPC_URL);
  assert.equal(liveTexts.WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC, undefined);
  assert.equal(liveTexts.WEB2_REWARDS_SIMULATED_VERY_BRIDGE_URL, undefined);
  assert.equal(liveTexts.WEB2_REWARDS_SIMULATED_VERY_VERIFIER_URL, undefined);
  assert.ok(liveTexts.WEB2_REWARDS_STUDY_SOURCE_HASH);

  const requiredLiveOrigins = [
    PRODUCTION_VERY_BRIDGE_ORIGIN,
    PRODUCTION_VERY_VERIFIER_ORIGIN,
    "https://carrot.megaeth.com",
    "https://mainnet.base.org",
  ];
  const validLiveGraph: NativeGraph = {
    ...structuredClone(g.baseGraph),
    allowedOrigins: ["https://ipfs.example", ...requiredLiveOrigins],
  };

  // Refuses fixtureTransport when live-testnet rewards are selected.
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          allowedOrigins: [...validLiveGraph.allowedOrigins, "https://rpc.test"],
          fixtureTransport: {
            schema: "pirate.linux-local-fixture-transport/1",
            peer: "10.200.0.2",
            routes: [
              {
                origin: "https://rpc.test",
                upstream: "http://10.200.0.2:9001/fixture/rpc",
              },
            ],
          },
        },
        liveProduced,
      ),
    /web2_live_rewards_fixture_transport_refused/,
  );

  // Refuses stray simulated or Web3 result-source bindings already on the graph.
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          applicationBindings: [
            ...structuredClone(validLiveGraph.applicationBindings),
            { name: "WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC", text: "1000000" },
          ],
        },
        liveProduced,
      ),
    /web2_live_rewards_simulated_input_refused/,
  );
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          applicationBindings: [
            ...structuredClone(validLiveGraph.applicationBindings),
            { name: "REWARDS_RESULT_SOURCE_JSON", text: "{}" },
          ],
        },
        liveProduced,
      ),
    /web2_live_rewards_result_source_refused/,
  );

  // Refuses missing Very, MegaETH RPC, or Base Megapot RPC origins.
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          allowedOrigins: validLiveGraph.allowedOrigins.filter(
            (o) => o !== PRODUCTION_VERY_BRIDGE_ORIGIN,
          ),
        },
        liveProduced,
      ),
    /web2_live_rewards_very_origin_not_allowed/,
  );
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          allowedOrigins: validLiveGraph.allowedOrigins.filter(
            (o) => o !== PRODUCTION_VERY_VERIFIER_ORIGIN,
          ),
        },
        liveProduced,
      ),
    /web2_live_rewards_very_origin_not_allowed/,
  );
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          allowedOrigins: validLiveGraph.allowedOrigins.filter(
            (o) => o !== "https://carrot.megaeth.com",
          ),
        },
        liveProduced,
      ),
    /web2_live_rewards_rpc_origin_not_allowed/,
  );
  assert.throws(
    () =>
      applyWeb2PrivatePracticeToGraph(
        {
          ...structuredClone(validLiveGraph),
          allowedOrigins: validLiveGraph.allowedOrigins.filter(
            (o) => o !== "https://mainnet.base.org",
          ),
        },
        liveProduced,
      ),
    /web2_live_rewards_megapot_origin_not_allowed/,
  );

  // Valid Scope 1 graph renders egress-policy.worker.mjs over public internet.
  const applied = applyWeb2PrivatePracticeToGraph(validLiveGraph, liveProduced);
  assert.match(applied.renderedConfig, /egress-policy\.worker\.mjs/);
  assert.doesNotMatch(applied.renderedConfig, /web2-fixture-egress\.worker\.mjs/);
  assert.match(applied.renderedConfig, /globalOutbound="internet"/);

  // Verify the real egress-policy.worker.mjs permits all four pinned Scope 1
  // origins and refuses unapproved origins (including retired Base Sepolia).
  const egressScript = await readFile(
    new URL("../deploy/linux/egress-policy.worker.mjs", import.meta.url),
    "utf8",
  );
  const forwarded: string[] = [];
  const mf = new Miniflare({
    modules: true,
    script: egressScript,
    bindings: { ALLOWED_ORIGINS: JSON.stringify(applied.graph.allowedOrigins) },
    outboundService: async (req: { url: string }) => {
      forwarded.push(req.url);
      return Response.json({ ok: true });
    },
  });
  try {
    for (const allowedUrl of [
      "https://bridge.very.org/api/v1/sessions",
      "https://verify.very.org/api/v1/verify",
      "https://mainnet.base.org/",
      "https://carrot.megaeth.com/rpc",
    ]) {
      const res = await mf.dispatchFetch(allowedUrl);
      assert.equal(res.status, 200, allowedUrl);
    }
    const denied = await mf.dispatchFetch("https://sepolia.base.org/");
    assert.equal(denied.status, 503);
    assert.match(await denied.text(), /unconfigured_external_dependency/);
    assert.equal(forwarded.length, 4);
  } finally {
    await mf.dispose();
  }
});

test("Base mainnet (8453) Megapot verifier validates pinned codeHash/contracts, winning and losing settlements, and refuses Base Sepolia (84532) or wrong chains", async () => {
  const ticketWallet = ("0x" + "44".repeat(20)) as Address;
  const rpc = createMegapot8453Rpc({
    ticketWallet,
    safeBlockNumber: 67_830_000n,
    safeBlockTimestampSec: 1_796_760_000n,
    currentDrawingId: 260n,
  });
  rpc.setDrawing(260n, {
    drawingTime: 1_796_770_000n,
    winningTicket: 0n,
    jackpotLock: false,
  });

  // Read-only deployment verification succeeds on pinned Base mainnet 8453.
  const snap = await checkMegapotDeployment({
    rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
    fetchFn: rpc.fetchFn,
  });
  assert.equal(snap.chainId, 8453);
  assert.equal(snap.jackpot, MEGAPOT_JACKPOT);
  assert.equal(snap.ticketNft, MEGAPOT_TICKET_NFT);
  assert.equal(snap.usdc, MEGAPOT_USDC);
  assert.equal(snap.codeHash, MEGAPOT_JACKPOT_CODE_HASH);
  assert.equal(snap.currentDrawingId, "260");

  // Base Sepolia (84532) and any other chain fail closed with wrong_megapot_chain.
  rpc.setChainId(84532);
  await assert.rejects(
    checkMegapotDeployment({
      rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
      fetchFn: rpc.fetchFn,
    }),
    /wrong_megapot_chain/,
  );
  rpc.setChainId(1);
  await assert.rejects(
    checkMegapotDeployment({
      rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
      fetchFn: rpc.fetchFn,
    }),
    /wrong_megapot_chain/,
  );
  rpc.setChainId(MEGAPOT_CHAIN_ID);

  // Altered Jackpot runtime bytecode fails closed with megapot_deployment_changed.
  rpc.setJackpotCode("0x60006000fd");
  await assert.rejects(
    checkMegapotDeployment({
      rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
      fetchFn: rpc.fetchFn,
    }),
    /megapot_deployment_changed/,
  );
  rpc.setJackpotCode(PINNED_JACKPOT_RUNTIME);

  const profile: RewardsProfile = {
    schema: "pirate.manual-rewards/1",
    programId: ("0x" + "ef".repeat(32)) as Hex,
    mode: "live-testnet",
    chainId: 6343,
    token: ("0x" + "27".repeat(20)) as Address,
    decimals: 6,
    operatorWallet: ("0x" + "28".repeat(20)) as Address,
    payoutWallet: ("0x" + "33".repeat(20)) as Address,
    ticketWallet,
    veryAppId: "pirate-scope1-test",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    resultSourceHash: ("0x" + "88".repeat(32)) as Hex,
  };

  // Winning ticket: purchase on 8453, advance drawing, claimWinnings on 8453.
  const winPurchaseHash = hashText("base-8453-win-purchase-1") as Hex;
  rpc.recordPurchase({
    txHash: winPurchaseHash,
    blockNumber: 67_829_990n,
    drawingId: 260n,
    ticketIds: [9001n],
  });
  const winOffer = {
    offerId: "offer_base_8453_win",
    drawingId: "260",
    songKey: ("0x" + "61".repeat(32)) as Hex,
    opensAt: 1_796_760_100 * 1000,
    cutoffAt: 1_796_769_000 * 1000,
    purchaseHash: winPurchaseHash,
    ticketIds: ["9001"],
  };
  const bought = await megapotPurchase(winOffer, profile, {
    rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
    fetchFn: rpc.fetchFn,
  });
  assert.ok(bought.receiptHash.startsWith("0x"));

  rpc.setCurrentDrawingId(261n);
  rpc.setDrawing(260n, {
    drawingTime: 1_796_770_000n,
    winningTicket: 123456n,
    jackpotLock: false,
  });
  const claimTxHash = hashText("base-8453-win-claim-1") as Hex;
  rpc.recordWinningClaim({
    txHash: claimTxHash,
    blockNumber: 67_830_000n,
    drawingId: 260n,
    ticketIds: [9001n],
    winningsPerTicket: [10_000_000n],
  });
  const won = await megapotWinnings(winOffer, profile, claimTxHash, {
    rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
    fetchFn: rpc.fetchFn,
  });
  assert.equal(won.usdcAtomic, "10000000");
  assert.equal(won.transactionHash, claimTxHash);

  // Losing ticket: verified zero-payout tier with no claimHash.
  const losePurchaseHash = hashText("base-8453-lose-purchase-2") as Hex;
  rpc.setDrawing(261n, {
    drawingTime: 1_796_780_000n,
    winningTicket: 0n,
    jackpotLock: false,
  });
  rpc.recordPurchase({
    txHash: losePurchaseHash,
    blockNumber: 67_829_995n,
    drawingId: 261n,
    ticketIds: [9002n],
  });
  const loseOffer = {
    offerId: "offer_base_8453_lose",
    drawingId: "261",
    songKey: ("0x" + "61".repeat(32)) as Hex,
    opensAt: 1_796_760_100 * 1000,
    cutoffAt: 1_796_779_000 * 1000,
    purchaseHash: losePurchaseHash,
    ticketIds: ["9002"],
  };
  await megapotPurchase(loseOffer, profile, {
    rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
    fetchFn: rpc.fetchFn,
  });
  rpc.setCurrentDrawingId(262n);
  rpc.setDrawing(261n, {
    drawingTime: 1_796_780_000n,
    winningTicket: 654321n,
    jackpotLock: false,
    tierPayouts: Array.from({ length: 12 }, () => 0n),
  });
  rpc.setTicketTier(9002n, 0n);
  const lost = await megapotWinnings(loseOffer, profile, undefined, {
    rpcUrl: MEGAPOT_DEFAULT_RPC_URL,
    fetchFn: rpc.fetchFn,
  });
  assert.equal(lost.usdcAtomic, "0");
});

test(
  "full Scope 1 Web2 manual-pilot journey over communityFetch (Study + Karaoke qualifiers, Base 8453 single-ticket cap, production Very claim, MegaETH 6343 payout, and read-only probe)",
  { timeout: 60_000 },
  async () => {
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } }",
      d1Databases: { DB: "web2-scope1-rewards", GROUP: "web2-quicknet", CHANGED: "web2-quicknet-changed" },
      r2Buckets: ["MEDIA"],
    });
    try {
      const db = await createFreshWeb2Db(mf);
      const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      const origin = "https://scope1-pilot.web2.example";
      const communityKey = ("0x" + "71".repeat(32)) as Hex;
      const communityId = directoryInstanceId(6343, communityKey);
      const installationId = ("0x" + "72".repeat(32)) as Hex;
      const directory = ("0x" + "21".repeat(20)) as Address;
      const postsContract = ("0x" + "22".repeat(20)) as Address;
      const controller = ("0x" + "23".repeat(20)) as Address;
      const issuerSeed = generatePrivateKey();
      const publisher = privateKeyToAccount(issuerSeed).address.toLowerCase() as Address;
      const moderationSigner = ("0x" + "25".repeat(20)) as Address;
      const studyContract = ("0x" + "26".repeat(20)) as Address;
      const tokenAddress = ("0x" + "27".repeat(20)) as Address;
      const payoutWallet = ("0x" + "33".repeat(20)) as Address;
      const ticketWallet = ("0x" + "44".repeat(20)) as Address;

      const operatorAccount = privateKeyToAccount(generatePrivateKey());
      const karaokeOpKey = generatePrivateKey();
      const karaokeOpAccount = privateKeyToAccount(karaokeOpKey);

      const directoryProfile = web2ProfileDocument({
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "e".repeat(40),
        deploymentBlock: 1n,
        communityId,
        communityKey,
        installationId,
      });
      const deployment: Web2CommunityDeploymentProfile = {
        schema: "pirate.community-deployment/2",
        origin,
        name: "Scope 1 Manual Pilot",
        planId: "web2-scope1-pilot",
        postingPeriod: "2026-12",
        rpcUrl: "https://carrot.megaeth.com/rpc",
        ipfsGateways: ["https://ipfs.example/ipfs/"],
        managedOrigin: "https://managed.example",
        directoryProfile,
        posts: {
          address: postsContract,
          deploymentBlock: "1",
          runtimeCodeHash: ("0x" + "31".repeat(32)) as Hex,
        },
        freshness: { maxSafeBlockAgeSeconds: "3600" },
      };
      const recognitionBody = {
        schema: "pirate.recognition-profile/1" as const,
        namespace: ("0x" + "32".repeat(32)) as Hex,
        origin: "https://recognition.example",
        signer: ("0x" + "28".repeat(20)) as Address,
        providerBindingSha256: ("0x" + "33".repeat(32)) as Hex,
      };
      const config = parseWeb2Configuration({
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory,
        communityKey,
        communityId,
        installationId,
        configurationRevision: 2,
        postsContract,
        controller,
        publisher,
        operatorPayments: ZERO_ADDRESS,
        learningRecords: studyContract,
        app: { origin, label: "Scope 1 Manual Pilot" },
        feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
        policies: {
          admission: {
            version: CATALOG_OWNER_POLICY_VERSION,
            sha256: CATALOG_OWNER_POLICY_HASH,
          },
          moderationSigner,
          recognition: { ...recognitionBody, sha256: hashJson(recognitionBody) },
        },
        publisherRevocations: [],
      });

      const speechAdmission = {
        communityId,
        keyGeneration: "gen-1",
        dailyUnits: 100,
        websiteStudyReservedUnits: 50,
        telegramTrialUnits: 0,
      };
      const studyProfile = {
        schema: "pirate.study-private-runtime/5" as const,
        version: 5 as const,
        chainId: 6343 as const,
        communityId,
        sourceChainId: 6343 as const,
        contract: studyContract,
        releaseHash: ("0x" + "cd".repeat(32)) as Hex,
        speechPolicyHash: digest(speechAdmission) as Hex,
      };
      const studyProfileHash = digest(studyProfile) as Hex;
      const karaokeSourceHash = ("0x" + "88".repeat(32)) as Hex;
      const studySourceHash = web2StudyRewardSourceHash({
        communityId,
        profileHash: studyProfileHash,
        operatorAddress: karaokeOpAccount.address,
        signatureChainId: 6343,
      });

      const rewardProfileConfig: RewardsProfile = {
        schema: "pirate.manual-rewards/1",
        programId: ("0x" + "f1".repeat(32)) as Hex,
        mode: "live-testnet",
        chainId: 6343,
        token: tokenAddress,
        decimals: 6,
        operatorWallet: operatorAccount.address.toLowerCase(),
        payoutWallet: payoutWallet.toLowerCase(),
        ticketWallet: ticketWallet.toLowerCase(),
        veryAppId: "pirate-scope1-live-very",
        rpcUrl: "https://carrot.megaeth.com/rpc",
        resultSourceHash: karaokeSourceHash,
      };

      const releaseInput = {
        deployment,
        learning: {
          study: true,
          karaoke: true,
          profile: studyProfile,
          speechAdmission,
          speechBudget: { service: "operator", className: "SpeechBudget" },
          karaokeOperator: {
            service: "operator",
            address: karaokeOpAccount.address,
            origin,
            communityAddress: controller,
            paymentChainId: 6343,
            signatureChainId: 6343,
            paymentToken: tokenAddress,
            rpcUrl: "https://carrot.megaeth.com/rpc",
            signerKeyFile: "/tmp/offline-signer.key",
            quoteValidFrom: 1_794_070_000,
            quoteValidUntil: 1_794_073_600,
          },
        },
        rewards: {
          profile: rewardProfileConfig,
          megapotRpcUrl: MEGAPOT_DEFAULT_RPC_URL,
        },
      } as const;
      const release = buildWeb2PrivatePracticeReleaseBindings(releaseInput);
      const bindingTexts = Object.fromEntries(
        release.applicationBindings
          .filter((b): b is { name: string; text: string } => "text" in b)
          .map((b) => [b.name, b.text]),
      );

      let now = Math.floor(Date.now() / 1000) * 1000;
      const opensAt = now + 60_000;
      const cutoffAt = opensAt + 300_000;
      const postId = ("0x" + "61".repeat(32)) as Hex;
      const songKey = songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId,
      });

      // Injected Base mainnet 8453 Megapot RPC double.
      const megapotRpc = createMegapot8453Rpc({
        ticketWallet,
        safeBlockNumber: 67_830_100n,
        safeBlockTimestampSec: BigInt(Math.floor(now / 1000)),
        currentDrawingId: 260n,
      });
      megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 0n,
        jackpotLock: false,
      });

      // Injected production Very HTTP double (proving exact bridge.very.org &
      // verify.very.org URLs without hitting live Very).
      const veryUrls: string[] = [];
      const palmFixture = (db: D1Database, veryUrls: string[],
        verySessions = new Map<string, string>()): typeof fetch => async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        veryUrls.push(url);
        assert.equal(init?.redirect, "manual");
        if (url === "https://bridge.very.org/api/v1/sessions") {
          const envelope = JSON.parse(String(init?.body ?? "{}"));
          const intentRow = await db
            .prepare(
              "SELECT key_hex FROM reward_verification_intents WHERE state='opening' ORDER BY expires_at DESC LIMIT 1",
            )
            .first<{ key_hex: string }>();
          assert.ok(intentRow?.key_hex, "expected opening intent key_hex in D1");
          const key = Buffer.from(intentRow.key_hex, "hex");
          const plain = JSON.parse(decrypt(envelope, key));
          const query = JSON.parse(plain.idpQuery);
          const scope = String(query.options.externalNullifier);
          const challenge = String(query.options.pseudonym);
          const expiresAtSec = String(query.options.expiredAtLowerBound);
          const sessionId = "very_prod_session_1";
          const proof = JSON.parse(proofFixture(scope, challenge));
          proof.publicSignals[5] = expiresAtSec;
          verySessions.set(
            sessionId,
            JSON.stringify({
              status: "completed",
              response: encrypt(JSON.stringify(proof), key),
            }),
          );
          return Response.json({ sessionId });
        }
        if (url.startsWith("https://bridge.very.org/api/v1/session/")) {
          const id = url.slice(
            "https://bridge.very.org/api/v1/session/".length,
          );
          const payload = verySessions.get(id);
          assert.ok(payload, `unknown Very session: ${id}`);
          return new Response(payload, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://verify.very.org/api/v1/verify") {
          return Response.json({ status: "valid" });
        }
        throw new Error(`unexpected Very URL: ${url}`);
      };
      const veryFetch = palmFixture(db, veryUrls);

      // Injected MegaETH 6343 RewardChain double for funding + guarded payout.
      const incomingTransfers = new Map<
        string,
        {
          amountAtomic: string;
          blockNumber: string;
          blockHash: string;
          from: string;
          to: string;
        }
      >();
      const outgoingByNonce = new Map<
        string,
        {
          transactionHash: string;
          recipient: string;
          amountAtomic: string;
          guardNonce: string;
          blockNumber: string;
          blockHash: string;
        }
      >();
      const outgoingByHash = new Map<
        string,
        {
          transactionHash: string;
          recipient: string;
          amountAtomic: string;
          guardNonce: string;
          blockNumber: string;
          blockHash: string;
        }
      >();
      const rewardChainDouble: RewardChain = {
        guard: async (_p, nonce, _minimumBlock) => {
          const rec = outgoingByNonce.get(nonce);
          if (!rec) return null;
          return {
            chainId: 6343,
            account: payoutWallet.toLowerCase(),
            nonce: rec.guardNonce,
            transactionHash: rec.transactionHash,
            blockHash: rec.blockHash,
            blockNumber: rec.blockNumber,
            logIndex: 0,
            contract: PAY_ONCE.address,
            paid: {
              token: tokenAddress.toLowerCase(),
              recipient: rec.recipient.toLowerCase(),
              amountAtomic: rec.amountAtomic,
            },
            transfers: [
              {
                chainId: 6343,
                transactionHash: rec.transactionHash,
                blockHash: rec.blockHash,
                blockNumber: rec.blockNumber,
                logIndex: 1,
                sender: payoutWallet.toLowerCase(),
                recipient: rec.recipient.toLowerCase(),
                token: tokenAddress.toLowerCase(),
                amountAtomic: rec.amountAtomic,
              },
            ],
          };
        },
        outgoing: async () => [],
        confirmedPosition: async () => "120",
        balance: async () => "10000000",
        position: async () => "120",
        transfer: async (_p, hash, expected) => {
          const rec = outgoingByHash.get(hash.toLowerCase());
          if (
            !rec ||
            rec.recipient.toLowerCase() !== expected.recipient.toLowerCase() ||
            rec.amountAtomic !== expected.amountAtomic
          ) {
            return null;
          }
          return {
            chainId: 6343,
            transactionHash: rec.transactionHash,
            blockHash: rec.blockHash,
            blockNumber: rec.blockNumber,
            logIndex: 1,
            sender: expected.sender.toLowerCase(),
            recipient: rec.recipient.toLowerCase(),
            token: tokenAddress.toLowerCase(),
            amountAtomic: rec.amountAtomic,
          };
        },
        incoming: async (_p, hash, logIndex) => {
          const rec = incomingTransfers.get(`${hash.toLowerCase()}:${logIndex}`);
          assert.ok(rec, `unknown incoming transfer: ${hash}:${logIndex}`);
          return {
            chainId: 6343,
            transactionHash: hash.toLowerCase(),
            blockHash: rec.blockHash,
            blockNumber: rec.blockNumber,
            logIndex,
            sender: rec.from.toLowerCase(),
            recipient: rec.to.toLowerCase(),
            token: tokenAddress.toLowerCase(),
            amountAtomic: rec.amountAtomic,
          };
        },
      };

      const env: CommunityEnv = {
        DB: db,
        MEDIA: media,
        JOBS: { send: async () => {} } as unknown as Queue<never>,
        ASSETS: {
          fetch: async () => new Response("not found", { status: 404 }),
        } as unknown as Fetcher,
        COMMUNITY_NAME: "Scope 1 Manual Pilot",
        PLAN_ID: "web2-scope1-pilot",
        APPLICATION_PROFILE_HASH: ("0x" + "aa".repeat(32)) as Hex,
        MANAGED_PROFILE_HASH: ("0x" + "bb".repeat(32)) as Hex,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: generatePrivateKey(),
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        ...bindingTexts,
        KARAOKE_OPERATOR: {
          fetch: async () => new Response("ok"),
        } as unknown as Fetcher,
        KARAOKE_SIGNER_PRIVATE_KEY: issuerSeed,
        SPEECH_BUDGET: {} as CommunityEnv["SPEECH_BUDGET"],
      };
      const ports = {
        deployment,
        configuration: async () => config,
        freshConfiguration: async () => config,
        verifyLogin: async () => true,
        creatorHealth: async () => false,
        now: () => now,
        rewards: {
          chain: rewardChainDouble,
          megapotFetch: megapotRpc.fetchFn,
          veryFetch,
          confirmedCutoffTimestamp: async () => now,
          songs: async () => [{ title: "Scope 1 Song", postId, songKey }],
        },
      };
      const call = (
        urlPath: string,
        init: RequestInit = {},
        customEnv: CommunityEnv = env,
      ) =>
        communityFetch(new Request(`${origin}${urlPath}`, init), customEnv, ports);

      async function signIn(acct: ReturnType<typeof privateKeyToAccount>, target: CommunityEnv = env) {
        const ch = (await (
          await call("/api/auth/challenge", {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: JSON.stringify({ address: acct.address }),
          }, target)
        ).json()) as { id: string; message: string };
        const signature = await acct.signMessage({ message: ch.message });
        const verRes = await call("/api/auth/verify", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ id: ch.id, signature }),
        }, target);
        assert.equal(verRes.status, 200);
        const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
        const { csrf } = (await verRes.json()) as { csrf: string };
        const binding = await target.DB
          .prepare(
            "SELECT account_id FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject=?",
          )
          .bind(acct.address.toLowerCase())
          .first<{ account_id: string }>();
        return {
          wallet: acct.address.toLowerCase() as Address,
          accountId: binding!.account_id,
          cookie,
          csrf,
        };
      }
      const authed = (
        user: { cookie: string; csrf: string },
        urlPath: string,
        method = "GET",
        body?: unknown,
        customEnv: CommunityEnv = env,
      ) =>
        call(
          urlPath,
          {
            method,
            headers: {
              cookie: user.cookie,
              ...(method !== "GET"
                ? {
                    origin,
                    "content-type": "application/json",
                    "x-csrf-token": user.csrf,
                  }
                : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          },
          customEnv,
        );

      const operator = await signIn(operatorAccount);
      const studyAccount = privateKeyToAccount(generatePrivateKey());
      const studyLearner = await signIn(studyAccount);
      const karaokeAccount = privateKeyToAccount(generatePrivateKey());
      const karaokeLearner = await signIn(karaokeAccount);

      // Exercise the installed reader with public chain reads and no injected closure.
      async function mountedGroup(store = "GROUP") {
        const group = quicknetProfile(rewardProfileConfig);
        group.resultSourceHash = quicknetOffchainSource({
          operator: karaokeOpAccount.address, issuer: publisher, contract: studyContract, token: tokenAddress,
        });
        const learning = { ...releaseInput.learning, karaokeOperator: {
          ...releaseInput.learning.karaokeOperator, issuerAddress: publisher, operatorKeyFile: "/unused/offline-operator",
        } };
        const bindings = (profile: RewardsProfile, issuerAddress = publisher) => {
          const selected = buildWeb2PrivatePracticeReleaseBindings({ ...releaseInput, learning: { ...learning,
            karaokeOperator: { ...learning.karaokeOperator, issuerAddress } }, rewards: { profile } });
          const actor = selected.actors.find(a => a.service === learning.karaokeOperator.service);
          assert.ok(actor);
          const texts = (rows: typeof selected.applicationBindings) => Object.fromEntries(rows
            .filter((b): b is { name: string; text: string } => "text" in b).map(b => [b.name, b.text]));
          return { app: texts(selected.applicationBindings), actor: texts(actor.bindings) };
        };
        const selected = bindings(group);
        assert.equal(selected.app.QUICKNET_KARAOKE_SOURCE, group.resultSourceHash);
        assert.equal(selected.actor.QUICKNET_KARAOKE_SOURCE, group.resultSourceHash);
        const clean = { ...env };
        delete clean.WEB2_REWARDS_MEGAPOT_RPC_URL;
        delete clean.WEB2_REWARDS_STUDY_SOURCE_HASH;
        const mounted = { ...clean, ...selected.app, DB: await createFreshWeb2Db(mf, store, true) };
        const signer = await signIn(operatorAccount, mounted);
        const palmCalls: string[] = [];
        const groupPalm = palmFixture(mounted.DB, palmCalls);
        const evidence = await installedEvidence(group, rewardChainDouble);
        const { state, opensAt, cutoffAt } = evidence;
        const journal = await offchainFixture({
          db: mounted.DB, song: { chainId: 6343, posts: postsContract, communityId, postId },
          operator: karaokeOpAccount.address, community: controller, token: tokenAddress,
          issuerSeed, operatorSeed: karaokeOpKey, opensAt, cutoffAt,
        });
        const actor = mountedOperator(selected.actor, journal.binding);
        const installed: CommunityEnv = { ...mounted, KARAOKE_OPERATOR: actor.binding() };
        assert.equal(installed.STUDY_RESULTS_V4_CONTRACT, undefined);
        const reserve = { offerId: "group_mounted_01", songKey, opensAt, cutoffAt, round: "34933571" };
        const publicReads = { profile: publicPostsProfile(deployment), client: evidence.client };
        const groupPorts = {
          ...ports, now: () => state.now, publicReads,
          rewards: { quicknetFetch: evidence.request, songs: ports.rewards.songs, chain: evidence.pool, veryFetch: groupPalm },
        };
        const post = (change: Partial<CommunityEnv>, path = "/reserve", body: object = reserve,
          deps: Parameters<typeof communityFetch>[2] = groupPorts) =>
          communityFetch(new Request(origin + "/api/operator/rewards" +
            (path === "/funding" ? path : "/offers" + path), {
            method: "POST", headers: { cookie: signer.cookie, origin, "x-csrf-token": signer.csrf,
              "content-type": "application/json" }, body: JSON.stringify(body),
          }), { ...installed, ...change }, deps);
        assert.equal((await post({}, "/reserve", reserve, { ...groupPorts, publicReads: undefined })).status, 503);
        const { checkSchedule, checkPending, stale } = await checkMountedGates({
          installed, ports: groupPorts, pool: evidence.pool, operator: actor, origin,
          reserve: (change, deps) => post(change, "/reserve", reserve, deps),
        });
        assert.equal(await mounted.DB.prepare("SELECT COUNT(*) AS n FROM reward_programs").first("n"), 0);
        for (const change of [
          { REWARDS_PROFILE_JSON: JSON.stringify({ ...group, quicknet: { ...group.quicknet, prizeAtomic: "501" } }) },
          { REWARDS_PROFILE_JSON: JSON.stringify({ ...group, resultSourceHash: hashText("wrong-source") }) },
          { WEB2_REWARDS_MEGAPOT_RPC_URL: MEGAPOT_DEFAULT_RPC_URL },
          { WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC: "9" },
          { REWARDS_RESULT_SUCCESSORS_JSON: "[]" },
          { KARAOKE_SIGNATURE_CHAIN_ID: "1" },
        ]) assert.equal((await post(change)).status, 503);
        // A different release has no paired selection. Copying the valid runtime pin
        // or supplying caller assertions cannot turn that release into this one.
        const unselected = bindings({ ...group, resultSourceHash: hashText("unselected") });
        assert.equal(unselected.app.QUICKNET_KARAOKE_SOURCE, undefined);
        assert.equal(unselected.actor.QUICKNET_KARAOKE_SOURCE, undefined);
        const bypass = await post({ ...unselected.app, QUICKNET_KARAOKE_SOURCE: group.resultSourceHash },
          "/reserve", { ...reserve, authority: group.resultSourceHash });
        assert.equal(bypass.status, 503);
        assert.match(await bypass.text(), /web2_quicknet_publication_authority_conflict/);
        assert.equal(await mounted.DB.prepare("SELECT COUNT(*) AS n FROM reward_programs").first("n"), 0);
        assert.equal(state.counts, 0);
        const first = await post({});
        const plan = await first.json() as { openingNonce: string; sealNonce: string; commitment: string };
        assert.equal(first.status, 200, JSON.stringify(plan));
        for (const contract of [studyContract, postsContract]) {
          const refused = await post({ STUDY_RESULTS_V4_CONTRACT: contract });
          assert.equal(refused.status, 503);
          assert.match(await refused.text(), /web2_quicknet_publication_authority_conflict/);
        }
        assert.equal(plan.openingNonce, "7");
        assert.equal(plan.sealNonce, "8");
        assert.deepEqual(await (await post({})).json(), plan);
        const switched = await post(bindings({ ...group, programId: hashText("replaced-program") }).app);
        assert.equal(switched.status, 503);
        assert.match(await switched.text(), /reward_program_configuration_changed/);
        assert.equal(state.counts, 6);
        for (const path of ["seal-plan", "confirm-seal", "settle"])
          assert.equal((await post({}, "/" + reserve.offerId + "/" + path, { hit: true })).status, 400);

        async function ok(path: string, body: object = {}) {
          const response = await post({}, path, body);
          assert.equal(response.status, 200, path + " " + await response.clone().text());
          return await response.json() as Record<string, unknown>;
        }
        await ok("/funding", { id: "prefund_group", kind: "prefunding", sourceUsdcAtomic: "0",
          sourceTransactionHash: null, feeUsdcAtomic: "0", hash: evidence.deposit, logIndex: 2 });
        await checkSchedule();
        assert.equal(journal.state.reads, 0);
        state.opening = plan.commitment;
        state.next = 8;
        const attachment = { ...reserve, anchorHash: evidence.opening };
        await ok("", attachment);
        await ok("", attachment);
        const db = mounted.DB;
        assert.equal(await db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic"), "500");
        const learner = await signIn(karaokeAccount, mounted);
        const peer = await signIn(studyAccount, mounted);
        const songOffers = async (at: number) => {
          const response = await communityFetch(new Request(origin + "/api/rewards/offers", {
            headers: { cookie: learner.cookie },
          }), installed, { ...groupPorts, now: () => at });
          assert.equal(response.status, 200);
          return await response.json();
        };
        const empty = { practiceOnly: true, offers: [] };
        assert.deepEqual(await songOffers(opensAt - 1), empty);
        assert.deepEqual(await songOffers(opensAt), { practiceOnly: true, offers: [{
          mode: "quicknet-6343", offerId: reserve.offerId, postId, drawingId: reserve.round,
          opensAt, cutoffAt, ticketCount: 0, chance: { numerator: "1", denominator: "2" },
        }] });
        assert.deepEqual(await songOffers(cutoffAt), empty);
        // The fixed historical draw needs fixture bindings predating its tickets.
        await db.prepare("UPDATE credential_bindings SET created_at=? WHERE namespace='moss' AND network=6343")
          .bind(opensAt - 3600000).run();
        const start = opensAt / 1000;
        const firstTake = await journal.retain(learner.wallet, 0, start);
        await journal.retain(learner.wallet, 1, start + 90);
        await journal.retain(peer.wallet, 0, start + 30, false);
        const secondTake = await journal.retain(peer.wallet, 1, start + 120);
        await journal.retain(signer.wallet, 0, start - 1);
        // This ticket can finish early. Its nominal song end is after cutoff.
        const boundary = await journal.retain(signer.wallet, 1, cutoffAt / 1000, true, 10);
        journal.state.pendingId = boundary.body.ticketId;
        const publicTakes = async () => {
          const res = await communityFetch(new Request(origin + "/api/public/karaoke/results?postId=" + postId),
            installed, { ...ports, publicReads, now: () => state.now });
          assert.equal(res.status, 200);
          const page = await res.json() as { items: { ticketId: string; signature: string }[] };
          assert.doesNotMatch(JSON.stringify(page), /accountId|audioRelay|recognizedWords|lyrics|billing|sessionKey/);
          return page.items;
        };
        assert.deepEqual(await publicTakes(), []);
        state.now = cutoffAt + 2000;
        const id = "/" + reserve.offerId;
        const close = () => post({}, id + "/close", {});
        state.wrongChain = true;
        assert.equal((await close()).status, 503);
        state.wrongChain = false;
        assert.equal((await post({ KARAOKE_OPERATOR: undefined }, id + "/close", {})).status, 503);
        assert.equal(journal.state.reads, 0);
        for (const fault of ["pending", "tampered"]) {
          journal.state.fault = fault;
          const refused = await close();
          assert.equal(refused.status, fault === "pending" ? 409 : 503);
          assert.match(await refused.text(), fault === "pending" ? /reward_karaoke_pending/ : /reward_karaoke_repair_unavailable/);
          assert.equal(await db.prepare("SELECT state FROM reward_offers").first("state"), "open");
          assert.equal(await db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic"), "500");
          assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots").first("n"), 0);
        }
        journal.state.fault = "";
        const closed = await ok(id + "/close");
        const readsAtClose = journal.state.reads;
        const entries = closed.entries as { accountId: string; completedAt: number }[];
        assert.deepEqual(entries.map(e => [e.accountId, e.completedAt]).sort(),
          [[learner.accountId, opensAt], [peer.accountId, opensAt + 120000]].sort());
        const published = await publicTakes();
        for (const take of [firstTake, secondTake])
          assert.equal(published.find(e => e.ticketId === take.body.ticketId)?.signature, take.signature);
        // Seal and settlement must use the frozen roster, even if repair later fails.
        journal.state.fault = "pending";
        state.adjacent = true;
        assert.equal((await post({}, id + "/seal-plan", {})).status, 503);
        state.adjacent = false;
        const seal = await ok(id + "/seal-plan");
        assert.equal(seal.beforeMs, cutoffAt + 540000);
        state.seal = String(seal.commitment);
        state.next = 9;
        await ok(id + "/confirm-seal", { sealHash: evidence.seal });
        state.now = 1797604081000;
        state.fork = true;
        assert.equal((await post({}, id + "/settle", {})).status, 503);
        assert.equal(state.reveals, 0);
        state.fork = false;
        const settled = await ok(id + "/settle");
        assert.deepEqual(await ok(id + "/settle"), settled);
        assert.equal(state.reveals, 1);
        assert.equal(journal.state.reads, readsAtClose);
        const output = "0x3d3b540b3ea4799232c582f7ae8d2d54b76c577c876d6c976f26279dc7a4ccb7";
        const draw = sha256Hex(JSON.stringify(["pirate.quicknet-group/1", 6343,
          group.programId, songKey, reserve.round, output, 0]));
        const saved = JSON.parse((await db.prepare("SELECT settlement_evidence FROM reward_offers")
          .first<string>("settlement_evidence"))!);
        assert.equal(saved.digest, draw);
        assert.equal(saved.proof.chainOutput, output);
        assert.equal(BigInt(draw) % 2n, 0n, "wallet fixture requires the recorded winning draw");
        assert.equal(settled.state, "settled");
        assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM reward_credits").first("n"), 2);
        const newPublisher = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
        const changed = { ...config, publisher: newPublisher, configurationRevision: config.configurationRevision + 1 };
        // The operator keeps the signed Rewards profile when it upgrades.
        const upgrade = bindings(group, newPublisher);
        assert.equal(upgrade.app.REWARDS_PROFILE_JSON, selected.app.REWARDS_PROFILE_JSON);
        assert.equal(upgrade.actor.ISSUER, newPublisher);
        const after = (target: CommunityEnv, history = [config, changed]) =>
          (request: Request, chain: RewardChain) => communityFetch(request, target, {
            ...ports, now: () => state.now, configuration: async () => changed, freshConfiguration: async () => changed,
            publicReads: { ...publicReads, configurationHistory: async () => history },
            rewards: { quicknetFetch: evidence.request, songs: ports.rewards.songs, chain, veryFetch: groupPalm },
          });
        const { QUICKNET_KARAOKE_SOURCE: _pin, ...unpinned } = installed;
        const publisherChange = {
          unknown: after(installed, [changed]),
          changed: after(installed),
          upgraded: after({ ...unpinned, ...upgrade.app,
            KARAOKE_OPERATOR: mountedOperator(upgrade.actor, journal.binding).binding() }),
          fork: (on: boolean) => { state.fork = on; },
          reserve: { ...reserve, offerId: "group_changed_01" },
        };
        await walletJourney({
          ...(store === "CHANGED" ? { publisherChange } : {}),
          origin, signer, learner, peer, db, profile: group, offerId: reserve.offerId, cutoffAt, state,
          pool: evidence.pool, veryUrls: palmCalls, checkPending,
          probes: () => actor.probes(),
          send: (request, chain, away) => communityFetch(request, away ? { ...installed, ...stale } : installed, {
            ...ports, now: () => state.now, publicReads,
            rewards: { quicknetFetch: evidence.request, songs: ports.rewards.songs, chain, veryFetch: groupPalm },
          }),
        });
      }

      // Runtime fail-closed checks: simulated env vars or local Megapot RPC refused.
      const simVarLeak = await authed(
        operator,
        "/api/operator/rewards",
        "GET",
        undefined,
        { ...env, WEB2_REWARDS_SIMULATED_PRIZE_USDC_ATOMIC: "1000000" },
      );
      assert.equal(simVarLeak.status, 503);
      assert.match(
        await simVarLeak.text(),
        /web2_live_rewards_simulated_input_refused/,
      );

      const badMegapotEnv = await authed(
        operator,
        "/api/operator/rewards",
        "GET",
        undefined,
        { ...env, WEB2_REWARDS_MEGAPOT_RPC_URL: "https://megapot.test/rpc" },
      );
      assert.equal(badMegapotEnv.status, 503);
      assert.match(
        await badMegapotEnv.text(),
        /web2_live_rewards_megapot_rpc_invalid/,
      );

      // Single-ticket cap enforced in Web2 live-testnet mode (2 tickets refused).
      const multiPurchaseHash = hashText("scope1-multi-ticket-purchase") as Hex;
      megapotRpc.recordPurchase({
        txHash: multiPurchaseHash,
        blockNumber: 67_830_090n,
        drawingId: 260n,
        ticketIds: [1001n, 1002n],
      });
      const multiRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_scope1_multi_refused",
          drawingId: "260",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: multiPurchaseHash,
          ticketIds: ["1001", "1002"],
        },
      );
      assert.equal(multiRes.status, 409);
      assert.match(
        await multiRes.text(),
        /web2_reward_single_ticket_required/,
      );

      // Attach valid 1-ticket Base mainnet 8453 offer.
      const winPurchaseHash = hashText("scope1-single-ticket-purchase") as Hex;
      megapotRpc.recordPurchase({
        txHash: winPurchaseHash,
        blockNumber: 67_830_095n,
        drawingId: 260n,
        ticketIds: [1001n],
      });
      const attachRes = await authed(
        operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_scope1_win_01",
          drawingId: "260",
          songKey,
          opensAt,
          cutoffAt,
          purchaseHash: winPurchaseHash,
          ticketIds: ["1001"],
        },
      );
      assert.equal(attachRes.status, 200, await attachRes.clone().text());
      const attachedOffer = (await attachRes.json()) as {
        evidenceMode: string;
        resultSources: string[];
      };
      assert.equal(attachedOffer.evidenceMode, "live-testnet");
      assert.deepEqual(attachedOffer.resultSources, [
        karaokeSourceHash,
        studySourceHash,
      ]);

      // Ticket uniqueness key is pinned to Base mainnet 8453 (never 84532).
      const ticketRow = await db
        .prepare("SELECT source_ticket_id FROM reward_tickets WHERE offer_id=?")
        .bind("offer_scope1_win_01")
        .first<{ source_ticket_id: string }>();
      assert.equal(ticketRow?.source_ticket_id, "8453:1001");

      // Insert one operator-signed Study result and one operator-signed Karaoke result in window.
      const inWindowSec = Math.floor((opensAt + 60_000) / 1000);
      const studyOutcomes: StudyOutcome[] = [
        { sourceOrdinal: 1, status: "correct" },
        { sourceOrdinal: 2, status: "incorrect" },
        { sourceOrdinal: 3, status: "unpaid" },
        { sourceOrdinal: 4, status: "correct" },
      ];
      const studySigned = await sign(
        STUDY_V5_RESULT_SIGNING_KIND,
        {
          schema: STUDY_V5_RESULT_SCHEMA,
          version: 5 as const,
          communityId: communityId.toLowerCase() as Hex,
          postId: postId.toLowerCase() as Hex,
          songKey: songKey.toLowerCase() as Hex,
          lessonId: "lesson_scope1_study_01",
          accountId: studyLearner.accountId,
          learner: studyLearner.wallet,
          profileHash: studyProfileHash.toLowerCase() as Hex,
          graderRevision: "script_aware_token_phonetic_v4" as const,
          exercisesHash: studyExercisesHash(
            studyOutcomes.map((o) => o.sourceOrdinal),
          ).toLowerCase() as Hex,
          outcomes: packStudyOutcomes(studyOutcomes).toLowerCase() as Hex,
          status: "completed" as const,
          completedAt: inWindowSec,
        },
        karaokeOpKey,
        6343,
      );
      await db
        .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
        .bind(
          studyV5RewardResultKey(
            studyLearner.wallet,
            postId,
            "lesson_scope1_study_01",
          ),
          JSON.stringify({
            postId,
            lessonId: "lesson_scope1_study_01",
            result: studySigned,
          }),
        )
        .run();

      const kTicketId = digest({ ticket: "scope1-karaoke-1" }) as Hex;
      const kLines: LineOutcome[] = [
        { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 7500 },
      ];
      const kScore = rewardScore(kLines);
      const kSummary = {
        scoreBps: kScore.rewardScoreBps ?? 0,
        coverageBps: 10000,
        scoringVersion: 5,
      };
      const kBody: KaraokeResultBody = {
        serviceMode: "internal",
        attemptId: digest(kTicketId) as Hex,
        ticketId: kTicketId,
        communityId,
        participant: karaokeLearner.wallet,
        songHash: songKey,
        manifestSha256: digest({ manifest: songKey }) as Hex,
        quoteId: digest({ quote: communityId }) as Hex,
        community: controller,
        mode: "performance",
        status: "completed",
        finality: "final",
        revision: 1,
        startedAt: inWindowSec - 30,
        lastAudioAt: inWindowSec - 2,
        performanceEndedAt: inWindowSec - 1,
        endedAt: inWindowSec,
        closedAtBlock: 1,
        summary: kSummary,
        summaryHash: digest(kSummary),
        lines: kLines,
        billing: [],
        linesHash: digest(kLines),
        billingHash: digest([]),
        linesTotal: kScore.linesTotal,
        unmeasuredCount: kScore.unmeasuredCount,
        rewardScoreBps: kScore.rewardScoreBps,
        paidCount: 0,
        paidAmount: "0",
      };
      await mountedGroup();
      await mountedGroup("CHANGED");
      const karaokeSigned = await sign("result", kBody, karaokeOpKey, 6343);
      await db
        .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
        .bind(
          `publicKaraokeResult:${karaokeLearner.wallet}:${postId}:${kTicketId}`,
          JSON.stringify({ postId, result: karaokeSigned }),
        )
        .run();

      // Reuse the signed Karaoke take with no Dance or Study source.
      // The cutoff is exactly block 401. Block 400 is the last eligible one.
      {
        const start = BigInt(cutoffAt / 1000) - 401n;
        let safe = 400n, fork = false;
        let publishedAt: number | null = null;
        const block = (number: bigint) => ({
          number, timestamp: start + number,
          hash: hashJson([String(number), number === 400n && fork]),
        });
        const read = quicknetKaraokeClosure({
          config, db, operatorAddress: karaokeOpAccount.address,
          profile: {
            ...rewardProfileConfig, ticketWallet: "", mode: "quicknet-6343",
            quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500",
              delayMs: 600000, sealMarginMs: 60000, verifierCodeHash: hashText("verifier") },
          },
        }, {
          safe: async () => ({ ...block(safe), chainId: 6343 }),
          numbered: async (n) => block(n),
          publishedAt: async (result, cutoff) => {
            assert.equal(result.ticketId, kTicketId);
            assert.equal(cutoff.number, 400n);
            return publishedAt;
          },
        });
        const offer = {
          offerId: "karaoke_only", songKey, opensAt, cutoffAt,
          drawingId: String(1 + Math.ceil((cutoffAt + 600000 - 1692803367000) / 3000)),
          resultSources: [karaokeSourceHash], purchaseHash: hashText("opening"), ticketIds: [],
        };
        const scan = () => read.scan(offer, hashJson(offer));
        await assert.rejects(scan(), /reward_cutoff_not_confirmed/);
        safe = 402n;
        assert.deepEqual((await scan()).entries, []);
        publishedAt = cutoffAt;
        assert.deepEqual((await scan()).entries, []);
        publishedAt = cutoffAt - 1000;
        const closed = await scan();
        assert.deepEqual(closed.entries.map((e) => e.wallet), [karaokeLearner.wallet.toLowerCase()]);
        assert.equal(closed.evidence.cutoffNumber, "400");
        assert.deepEqual(await scan(), closed);
        await read.verify(offer, closed.evidence);
        fork = true;
        await assert.rejects(read.verify(offer, closed.evidence), /reward_cutoff_changed/);
      }

      // Close offer past cutoff, settle against real Base 8453 winning claim (10 USDC -> 5 each).
      now = cutoffAt + 5_000;
      const closeRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_scope1_win_01/close",
        "POST",
        {},
      );
      assert.equal(closeRes.status, 200, await closeRes.clone().text());
      const closed = (await closeRes.json()) as {
        state: string;
        entries: Array<{ accountId: string }>;
      };
      assert.equal(closed.state, "closed");
      assert.deepEqual(
        closed.entries.map((e) => e.accountId).sort(),
        [studyLearner.accountId, karaokeLearner.accountId].sort(),
      );

      megapotRpc.setCurrentDrawingId(261n);
      megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 999999n,
        jackpotLock: false,
      });
      const claimTxHash = hashText("scope1-base-8453-claim-tx") as Hex;
      megapotRpc.recordWinningClaim({
        txHash: claimTxHash,
        blockNumber: 67_830_100n,
        drawingId: 260n,
        ticketIds: [1001n],
        winningsPerTicket: [10_000_000n],
      });
      const settleRes = await authed(
        operator,
        "/api/operator/rewards/offers/offer_scope1_win_01/settle",
        "POST",
        { claimHash: claimTxHash },
      );
      assert.equal(settleRes.status, 200, await settleRes.clone().text());
      assert.equal(((await settleRes.json()) as { state: string }).state, "settled");

      // Record MegaETH 6343 conversion funding and claim via production Very endpoints.
      const fundingHash = hashText("scope1-6343-conversion-tx") as Hex;
      incomingTransfers.set(`${fundingHash.toLowerCase()}:0`, {
        amountAtomic: "10000000",
        blockNumber: "110",
        blockHash: hashText("megaeth-block-110"),
        from: ticketWallet,
        to: payoutWallet,
      });
      const fundRes = await authed(
        operator,
        "/api/operator/rewards/funding",
        "POST",
        {
          id: "conv_scope1_01",
          kind: "conversion",
          hash: fundingHash,
          logIndex: 0,
          sourceUsdcAtomic: "10050000",
          sourceTransactionHash: hashText("base-usdc-bridge-1"),
          feeUsdcAtomic: "50000",
        },
      );
      assert.equal(fundRes.status, 200, await fundRes.clone().text());

      // Notifications: a member's own prize, from the credit itself, until claimed.
      const notices = async (user: typeof studyLearner, customEnv = env) => {
        const response = await authed(user, "/api/notifications", "GET", undefined, customEnv);
        assert.equal(response.status, 200, await response.clone().text());
        assert.equal(response.headers.get("cache-control"), "no-store");
        return ((await response.json()) as CommunityNotifications).items;
      };
      assert.equal((await call("/api/notifications", {})).status, 401);
      const [prize, ...others] = await notices(studyLearner);
      assert.equal(others.length, 0);
      assert.ok(prize?.kind === "claim_ready");
      assert.equal(prize.amountAtomic, "5000000");
      assert.equal(prize.tokenDecimals, 6);
      const [otherPrize] = await notices(karaokeLearner);
      assert.notEqual(otherPrize!.id, prize.id);
      assert.deepEqual(await notices(operator), []);
      // A blocked winner is still told, because the days for the claim go on.
      const blocked = blockKey(studyLearner.accountId);
      await env.DB.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,'1')").bind(blocked).run();
      assert.deepEqual(await notices(studyLearner), [prize]);
      await env.DB.prepare("DELETE FROM karaoke_state WHERE key=?").bind(blocked).run();

      // Only the wallet that pays is told so, and only while Rewards is chosen.
      const paysPrizes = async (user: typeof studyLearner, customEnv = env) => {
        const response = await authed(user, "/api/session", "GET", undefined, customEnv);
        assert.equal(response.status, 200, await response.clone().text());
        return ((await response.json()) as { rewardsOperator?: true }).rewardsOperator;
      };
      assert.equal(await paysPrizes(operator), true);
      assert.equal(await paysPrizes(studyLearner), undefined);
      assert.equal(await paysPrizes(operator, { ...env, REWARDS_PROFILE_JSON: undefined }), undefined);
      // Without Rewards there is no claim page to open, so nothing is listed.
      assert.deepEqual(
        await notices(studyLearner, { ...env, REWARDS_PROFILE_JSON: undefined }),
        [],
      );

      const intentRes = await authed(
        studyLearner,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(intentRes.status, 200, await intentRes.clone().text());
      const intent = (await intentRes.json()) as {
        intent_id: string;
        launch_url: string;
      };
      const completeRes = await authed(
        studyLearner,
        `/api/rewards/verification-intents/${intent.intent_id}/complete`,
        "POST",
        {},
      );
      assert.equal(completeRes.status, 200, await completeRes.clone().text());
      assert.equal(
        ((await completeRes.json()) as { state: string }).state,
        "verified",
      );
      // Confirm Very transport hit ONLY production bridge.very.org and verify.very.org!
      assert.deepEqual(veryUrls, [
        "https://bridge.very.org/api/v1/sessions",
        "https://bridge.very.org/api/v1/session/very_prod_session_1",
        "https://verify.very.org/api/v1/verify",
      ]);

      const credits = (
        (await (await authed(studyLearner, "/api/rewards/credits")).json()) as {
          items: RewardCredit[];
        }
      ).items;
      assert.equal(credits.length, 1);
      assert.equal(credits[0]!.amount_atomic, "5000000");

      const claimRes = await authed(
        studyLearner,
        `/api/rewards/credits/${credits[0]!.credit_id}/claim`,
        "POST",
        {},
      );
      assert.equal(claimRes.status, 200, await claimRes.clone().text());
      assert.equal(
        ((await claimRes.json()) as { outcome: string }).outcome,
        "accepted",
      );
      assert.equal(prize.id, credits[0]!.credit_id);
      assert.deepEqual(await notices(studyLearner), []);
      assert.deepEqual(await notices(karaokeLearner), [otherPrize]);

      // Prepare, dispatch, record, and reconcile MegaETH 6343 guarded payout.
      const payRes = await authed(
        operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_scope1_study_01", accountId: studyLearner.accountId },
      );
      assert.equal(payRes.status, 200, await payRes.clone().text());
      const payment = (await payRes.json()) as RewardPayment;
      assert.equal(payment.amountAtomic, "5000000");

      assert.equal(
        (
          await authed(
            operator,
            `/api/operator/rewards/payments/${payment.paymentId}/dispatch`,
            "POST",
            { action: "pay", attemptId: "att_scope1_1" },
          )
        ).status,
        200,
      );
      const payoutTxHash = hashText("scope1-6343-payout-tx") as Hex;
      const payoutRecord = {
        transactionHash: payoutTxHash.toLowerCase(),
        recipient: studyLearner.wallet,
        amountAtomic: "5000000",
        guardNonce: payment.guardNonce,
        blockNumber: "121",
        blockHash: hashText("megaeth-block-121"),
      };
      outgoingByNonce.set(payment.guardNonce, payoutRecord);
      outgoingByHash.set(payoutTxHash.toLowerCase(), payoutRecord);
      assert.equal(
        (
          await authed(
            operator,
            `/api/operator/rewards/payments/${payment.paymentId}/transaction`,
            "POST",
            { attemptId: "att_scope1_1", hash: payoutTxHash },
          )
        ).status,
        200,
      );
      const recRes = await authed(
        operator,
        `/api/operator/rewards/payments/${payment.paymentId}/reconcile`,
        "POST",
        {},
      );
      assert.equal(recRes.status, 200, await recRes.clone().text());
      assert.equal(
        ((await recRes.json()) as RewardPayment).state,
        "confirmed",
      );

      // Verify read-only probe with injected fetchFn never uses POST or creates Very sessions.
      const probeCalls: Array<{ url: string; method: string }> = [];
      const probeFetch: typeof fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? "GET";
        probeCalls.push({ url, method });
        if (
          url === MEGAPOT_DEFAULT_RPC_URL ||
          url === `${MEGAPOT_DEFAULT_RPC_URL}/`
        ) {
          return megapotRpc.fetchFn(input, init);
        }
        if (url === "https://carrot.megaeth.com/rpc") {
          const req = JSON.parse(String(init?.body ?? "{}")) as {
            id: number;
            method: string;
          };
          if (req.method === "eth_chainId") {
            return Response.json({ jsonrpc: "2.0", id: req.id, result: "0x18c7" });
          }
          if (req.method === "eth_getBlockByNumber") {
            return Response.json({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                number: "0x2354c00",
                hash: hashText("megaeth-safe-probe"),
                timestamp: "0x6b180000",
                transactions: [],
              },
            });
          }
          throw new Error(`unexpected reward RPC probe call: ${req.method}`);
        }
        if (
          url === `${PRODUCTION_VERY_BRIDGE_ORIGIN}/api/v1` ||
          url === `${PRODUCTION_VERY_VERIFIER_ORIGIN}/api/v1/verify`
        ) {
          assert.equal(method, "HEAD", "Very probe must be strictly read-only HEAD");
          assert.equal(init?.redirect, "manual");
          return new Response(null, { status: 404 });
        }
        throw new Error(`unexpected probe URL: ${url}`);
      };
      const probeOut = await probeWeb2RewardsScope1({
        megapotRpcUrl: MEGAPOT_DEFAULT_RPC_URL,
        rewardRpcUrl: "https://carrot.megaeth.com/rpc",
        fetchFn: probeFetch,
      });
      assert.equal(probeOut.readOnly, true);
      assert.equal(probeOut.megapot.chainId, 8453);
      assert.equal(probeOut.megapot.codeHash, MEGAPOT_JACKPOT_CODE_HASH);
      assert.equal(probeOut.very.bridge.reachable, true);
      assert.equal(probeOut.very.verifier.reachable, true);
      assert.equal(probeOut.rewardChain?.chainId, 6343);
      assert.equal(
        probeCalls.some((c) => c.url.includes("very.org") && c.method !== "HEAD"),
        false,
      );
    } finally {
      await mf.dispose();
    }
  },
);

function quicknetProfile(base: RewardsProfile): RewardsProfile {
  return {
    ...base, mode: "quicknet-6343", ticketWallet: "",
    programId: hashText("quicknet-release-program"),
    quicknet: {
      numerator: "1", denominator: "2", prizeAtomic: "500",
      delayMs: 600000, sealMarginMs: 60000,
      verifierCodeHash: "0x3c6fe6443c7bf40a02dbfa9a57140534799d086df5869fdfd2cfce82beac2bca",
    },
  };
}

test("Web2 signs a single 6343 policy, refuses provider mixing and selects the anchor schema", async () => {
  const g = goldenInputs(), profile = quicknetProfile(g.baseProfile);
  const selected = { deployment: g.deployment, learning: g.learning, durableScope: g.scope };
  const build = (p: RewardsProfile) =>
    buildWeb2PrivatePracticeReleaseBindings({ ...selected, rewards: { profile: p } });
  const produced = build(profile);
  assert.equal(produced.profile.activities.rewards?.profileHash, hashJson(profile));
  const names = produced.applicationBindings.map(b => b.name);
  assert.equal(names.includes("WEB2_REWARDS_MEGAPOT_RPC_URL"), false);
  assert.equal(names.includes("WEB2_REWARDS_STUDY_SOURCE_HASH"), false);
  const { rewardProfile } = await import("../packages/rewards/validation.ts");
  assert.throws(() => rewardProfile(JSON.stringify(profile)));
  for (const bad of [
    { chainId: 1 }, { ticketWallet: g.baseProfile.ticketWallet }, { token: profile.operatorWallet },
    { payoutWallet: profile.operatorWallet }, { rpcUrl: "https://localhost/rpc" },
    { quicknet: undefined }, { mode: "simulated" },
    ...[{ numerator: "0" }, { denominator: "1" }, { prizeAtomic: "499" },
      { sealMarginMs: 600000 }, { sealMarginMs: undefined }, { verifierCodeHash: hashText("other") },
      { hit: true }].map(change => ({ quicknet: { ...profile.quicknet, ...change } })),
  ]) assert.throws(() => build({ ...profile, ...bad } as RewardsProfile));
  assert.throws(() => buildWeb2PrivatePracticeReleaseBindings({
    ...selected, learning: { ...g.learning, karaoke: false }, rewards: { profile },
  }));
  for (const mixed of [{ megapotRpcUrl: MEGAPOT_DEFAULT_RPC_URL }, { simulatedPrizeUsdcAtomic: "1" }])
    assert.throws(() => buildWeb2PrivatePracticeReleaseBindings({
      ...selected, rewards: { profile, ...mixed },
    }));
  const graph = { ...g.baseGraph, allowedOrigins: [
    ...g.baseGraph.allowedOrigins, PRODUCTION_VERY_BRIDGE_ORIGIN, PRODUCTION_VERY_VERIFIER_ORIGIN,
  ] };
  assert.throws(() => applyWeb2PrivatePracticeToGraph(graph, produced), /relay_origin/);
  applyWeb2PrivatePracticeToGraph({
    ...graph, allowedOrigins: [...graph.allowedOrigins, "https://api.drand.sh"],
  }, produced);
  const all = await readdir("apps/community-wizard/infra/migrations");
  assert.ok(communityMigrations(all, produced.migrations).includes("0030_quicknet.sql"));
  assert.ok(!communityMigrations(all, web2PrivatePracticeMigrations({ rewards: true }))
    .includes("0030_quicknet.sql"));
});
