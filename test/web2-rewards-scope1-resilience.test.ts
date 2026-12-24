// Deliverable C (D11 Scope 1) offline resilience, qualification, retry,
// crash/replay, and duplicate-delivery proof using 100% injected providers.
// Never hits live networks, never purchases tickets, never opens real Very
// sessions, and never moves funds.
import test from "node:test";
import assert from "node:assert/strict";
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
import { hashJson, hashText } from "../packages/community/common.ts";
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
import { digest, sign, type Signed } from "../packages/protocol/index.ts";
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
  ConfirmedTransfer,
  RewardChain,
  RewardCredit,
  RewardPayment,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import {
  MEGAPOT_CHAIN_ID,
  MEGAPOT_DEFAULT_RPC_URL,
  MEGAPOT_JACKPOT,
  MEGAPOT_TICKET_NFT,
  MEGAPOT_USDC,
} from "../packages/rewards/megapot.ts";
import { PAY_ONCE } from "../packages/rewards/pay-once.ts";
import { decrypt, encrypt } from "../packages/rewards/very-transport.ts";
import {
  STUDY_V5_RESULT_SCHEMA,
  STUDY_V5_RESULT_SIGNING_KIND,
  studyV5RewardResultKey,
  type StudyPrivateV5ResultBody,
} from "../packages/study/private-v5.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import {
  initializeWeb2Schema,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import {
  buildWeb2PrivatePracticeReleaseBindings,
  web2PrivatePracticeMigrations,
} from "../deploy/linux/web2-private-practice-release.ts";
import {
  communityFetch,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { web2StudyRewardSourceHash } from "../services/web2-song-rewards.ts";
import { deferred, proofFixture } from "./very-fixture.ts";

const execFileAsync = promisify(execFile);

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

async function withScope1Pilot(
  run: (h: Awaited<ReturnType<typeof createScope1PilotHarness>>) => Promise<void>,
) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "web2-scope1-resilience" },
  });
  // Setup can fail during migrations or operator sign-in, before the test runs.
  try {
    const db = await createFreshWeb2Db(mf);
    await run(await createScope1PilotHarness(db));
  } finally {
    await mf.dispose();
  }
}

async function createFreshWeb2Db(mf: Miniflare): Promise<D1Database> {
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  const migrationDir = "apps/community-wizard/infra/migrations";
  const all = await readdir(migrationDir);
  const selected = web2PrivatePracticeMigrations({
    study: true,
    karaoke: true,
    rewards: true,
  });
  const names = communityMigrations(all, selected);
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

interface MegapotDrawingFixture {
  prizePool: bigint;
  ticketPrice: bigint;
  drawingTime: bigint;
  winningTicket: bigint;
  jackpotLock: boolean;
  tierPayouts: bigint[];
}

function createFaultableMegapot8453Rpc(options: {
  ticketWallet: Address;
  safeBlockNumber: bigint;
  safeBlockTimestampSec: bigint;
  currentDrawingId: bigint;
}) {
  let safeBlockNumber = options.safeBlockNumber;
  let safeBlockTimestampSec = options.safeBlockTimestampSec;
  let currentDrawingId = options.currentDrawingId;
  let failNextCount = 0;
  let totalCalls = 0;
  let claimCallBarrier: {
    needed: number;
    arrived: number;
    gate: ReturnType<typeof deferred<void>>;
  } | null = null;

  const drawings = new Map<bigint, MegapotDrawingFixture>();
  const owners = new Map<string, Address>();
  const ticketTiers = new Map<string, bigint>();
  const receipts = new Map<string, Record<string, unknown>>();
  const transactions = new Map<string, Record<string, unknown>>();

  const blockHashFor = (num: bigint): Hex =>
    hashText(`base-8453-resilience-block:${num.toString()}`) as Hex;

  const setDrawing = (
    id: bigint,
    state: Partial<MegapotDrawingFixture> & { drawingTime: bigint },
  ) => {
    drawings.set(id, {
      prizePool: state.prizePool ?? 100_000_000n,
      ticketPrice: state.ticketPrice ?? 1_000_000n,
      drawingTime: state.drawingTime,
      winningTicket: state.winningTicket ?? 0n,
      jackpotLock: state.jackpotLock ?? false,
      tierPayouts: state.tierPayouts ?? Array.from({ length: 12 }, () => 0n),
    });
  };

  const recordPurchase = (input: {
    txHash: Hex;
    blockNumber: bigint;
    drawingId: bigint;
    ticketIds: bigint[];
    recipient?: Address;
  }) => {
    const recipient = (
      input.recipient ?? options.ticketWallet
    ).toLowerCase() as Address;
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
    duplicateUsdcTransfer?: boolean;
  }) => {
    const claimer = (
      input.claimer ?? options.ticketWallet
    ).toLowerCase() as Address;
    const bHash = blockHashFor(input.blockNumber);
    const logs: Record<string, unknown>[] = [];
    let total = 0n;
    let logIndex = 0;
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
    const pushUsdcTransfer = (value: bigint) => {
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
        data: encodeAbiParameters([{ type: "uint256" }], [value]),
        blockHash: bHash,
        blockNumber: `0x${input.blockNumber.toString(16)}`,
        transactionHash: input.txHash,
        transactionIndex: "0x0",
        logIndex: `0x${(logIndex++).toString(16)}`,
        removed: false,
      });
    };
    pushUsdcTransfer(total);
    if (input.duplicateUsdcTransfer) {
      pushUsdcTransfer(total);
    }
    const callData = encodeFunctionData({
      abi: MEGAPOT_ABI,
      functionName: "claimWinnings",
      args: [input.ticketIds],
    });
    transactions.set(input.txHash.toLowerCase(), {
      hash: input.txHash,
      blockHash: bHash,
      blockNumber: `0x${input.blockNumber.toString(16)}`,
      transactionIndex: "0x0",
      from: claimer,
      to: MEGAPOT_JACKPOT,
      value: "0x0",
      gas: "0x30d40",
      gasPrice: "0x1",
      input: callData,
      nonce: "0x1",
      type: "0x2",
    });
    receipts.set(input.txHash.toLowerCase(), {
      transactionHash: input.txHash,
      transactionIndex: "0x0",
      blockNumber: `0x${input.blockNumber.toString(16)}`,
      blockHash: bHash,
      from: claimer,
      to: MEGAPOT_JACKPOT,
      cumulativeGasUsed: "0x10000",
      gasUsed: "0x10000",
      effectiveGasPrice: "0x1",
      contractAddress: null,
      logs,
      logsBloom: `0x${"00".repeat(256)}`,
      status: "0x1",
      type: "0x2",
    });
  };

  const fetchFn: typeof fetch = async (_input, init) => {
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.credentials, "omit");
    totalCalls += 1;
    if (failNextCount > 0) {
      failNextCount -= 1;
      return new Response("upstream unavailable", { status: 503 });
    }
    const req = JSON.parse(String(init?.body ?? "{}")) as {
      id: number | string;
      method: string;
      params?: unknown[];
    };
    const reply = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (req.method === "eth_chainId") {
      return reply(`0x${MEGAPOT_CHAIN_ID.toString(16)}`);
    }
    if (req.method === "eth_getBlockByNumber") {
      const tag = String(req.params?.[0] ?? "safe");
      const num = tag === "safe" ? safeBlockNumber : BigInt(tag);
      return reply({
        number: `0x${num.toString(16)}`,
        hash: blockHashFor(num),
        timestamp: `0x${safeBlockTimestampSec.toString(16)}`,
        transactions: [],
      });
    }
    if (req.method === "eth_getCode") {
      const addr = String(req.params?.[0] ?? "").toLowerCase();
      return reply(addr === MEGAPOT_JACKPOT ? PINNED_JACKPOT_RUNTIME : "0x");
    }
    if (req.method === "eth_getTransactionReceipt") {
      const hash = String(req.params?.[0] ?? "").toLowerCase();
      return reply(receipts.get(hash) ?? null);
    }
    if (req.method === "eth_getTransactionByHash") {
      if (claimCallBarrier) {
        const barrier = claimCallBarrier;
        barrier.arrived += 1;
        if (barrier.arrived >= barrier.needed) {
          claimCallBarrier = null;
          barrier.gate.resolve();
        }
        await barrier.gate.promise;
      }
      const hash = String(req.params?.[0] ?? "").toLowerCase();
      return reply(transactions.get(hash) ?? null);
    }
    if (req.method === "eth_call") {
      const call = (req.params?.[0] ?? {}) as { to?: string; data?: Hex };
      const to = (call.to ?? "").toLowerCase();
      const data = call.data ?? "0x";
      if (to === MEGAPOT_JACKPOT) {
        const decoded = decodeFunctionData({ abi: MEGAPOT_ABI, data });
        if (decoded.functionName === "usdc") {
          return reply(
            encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "usdc",
              result: MEGAPOT_USDC,
            }),
          );
        }
        if (decoded.functionName === "jackpotNFT") {
          return reply(
            encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "jackpotNFT",
              result: MEGAPOT_TICKET_NFT,
            }),
          );
        }
        if (decoded.functionName === "currentDrawingId") {
          return reply(
            encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "currentDrawingId",
              result: currentDrawingId,
            }),
          );
        }
        if (decoded.functionName === "getDrawingState") {
          const drawingId = decoded.args[0];
          const state = drawings.get(drawingId);
          assert.ok(state, `missing drawing state ${drawingId.toString()}`);
          return reply(
            encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "getDrawingState",
              result: {
                prizePool: state.prizePool,
                ticketPrice: state.ticketPrice,
                edgePerTicket: 0n,
                referralWinShare: 0n,
                referralFee: 0n,
                globalTicketsBought: 100n,
                lpEarnings: 0n,
                drawingTime: state.drawingTime,
                winningTicket: state.winningTicket,
                ballMax: 30,
                bonusballMax: 5,
                payoutCalculator: ZERO_ADDRESS,
                jackpotLock: state.jackpotLock,
              },
            }),
          );
        }
        if (decoded.functionName === "getDrawingTierPayouts") {
          const drawingId = decoded.args[0];
          const state = drawings.get(drawingId);
          assert.ok(state, `missing tier payouts ${drawingId.toString()}`);
          return reply(
            encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "getDrawingTierPayouts",
              result: state.tierPayouts as [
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
              ],
            }),
          );
        }
        if (decoded.functionName === "getTicketTierIds") {
          const ids = decoded.args[0];
          return reply(
            encodeFunctionResult({
              abi: MEGAPOT_ABI,
              functionName: "getTicketTierIds",
              result: ids.map((id) => ticketTiers.get(id.toString()) ?? 0n),
            }),
          );
        }
      }
      if (to === MEGAPOT_TICKET_NFT) {
        const decoded = decodeFunctionData({ abi: NFT_ABI, data });
        if (decoded.functionName === "ownerOf") {
          const id = decoded.args[0].toString();
          const owner = owners.get(id) ?? ZERO_ADDRESS;
          return reply(
            encodeFunctionResult({
              abi: NFT_ABI,
              functionName: "ownerOf",
              result: owner,
            }),
          );
        }
      }
      throw new Error(`unexpected eth_call: ${to} ${data}`);
    }
    throw new Error(`unexpected RPC method: ${req.method}`);
  };

  return {
    fetchFn,
    setDrawing,
    recordPurchase,
    recordWinningClaim,
    setSafeBlockNumber: (n: bigint) => {
      safeBlockNumber = n;
    },
    setCurrentDrawingId: (id: bigint) => {
      currentDrawingId = id;
    },
    setTicketTier: (ticketId: bigint, tier: bigint) => {
      ticketTiers.set(ticketId.toString(), tier);
    },
    failNext: (n: number) => {
      failNextCount = n;
    },
    armClaimBarrier: (needed: number) => {
      claimCallBarrier = { needed, arrived: 0, gate: deferred<void>() };
    },
    getCallCount: () => totalCalls,
  };
}

interface SignedInUser {
  wallet: Address;
  accountId: string;
  cookie: string;
  csrf: string;
}

async function createScope1PilotHarness(db: D1Database) {
  const origin = "https://scope1-resilience.web2.example";
  const communityKey = ("0x" + "91".repeat(32)) as Hex;
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = ("0x" + "92".repeat(32)) as Hex;
  const directory = ("0x" + "21".repeat(20)) as Address;
  const postsContract = ("0x" + "22".repeat(20)) as Address;
  const controller = ("0x" + "23".repeat(20)) as Address;
  const publisher = ("0x" + "24".repeat(20)) as Address;
  const moderationSigner = ("0x" + "25".repeat(20)) as Address;
  const studyContract = ("0x" + "26".repeat(20)) as Address;
  const tokenAddress = ("0x" + "27".repeat(20)) as Address;
  const payoutWallet = ("0x" + "33".repeat(20)) as Address;
  const ticketWallet = ("0x" + "44".repeat(20)) as Address;

  const operatorAccount = privateKeyToAccount(generatePrivateKey());
  const karaokeOpKey = generatePrivateKey();
  const karaokeOpAccount = privateKeyToAccount(karaokeOpKey);
  const rogueKey = generatePrivateKey();

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "f".repeat(40),
    deploymentBlock: 1n,
    communityId,
    communityKey,
    installationId,
  });
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Scope 1 Resilience Pilot",
    planId: "web2-scope1-resilience",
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
    app: { origin, label: "Scope 1 Resilience Pilot" },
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
    programId: ("0x" + "f9".repeat(32)) as Hex,
    mode: "live-testnet",
    chainId: 6343,
    token: tokenAddress,
    decimals: 6,
    operatorWallet: operatorAccount.address.toLowerCase(),
    payoutWallet: payoutWallet.toLowerCase(),
    ticketWallet: ticketWallet.toLowerCase(),
    veryAppId: "pirate-scope1-resilience-very",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    resultSourceHash: karaokeSourceHash,
  };

  const release = buildWeb2PrivatePracticeReleaseBindings({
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
  });
  const bindingTexts = Object.fromEntries(
    release.applicationBindings
      .filter((b): b is { name: string; text: string } => "text" in b)
      .map((b) => [b.name, b.text]),
  );

  let now = Math.floor(Date.now() / 1000) * 1000;
  const postId = ("0x" + "61".repeat(32)) as Hex;
  const otherPostId = ("0x" + "62".repeat(32)) as Hex;
  const songKey = songKeyOf({
    chainId: config.chainId,
    posts: config.postsContract,
    communityId: config.communityId,
    postId,
  });
  const otherSongKey = songKeyOf({
    chainId: config.chainId,
    posts: config.postsContract,
    communityId: config.communityId,
    postId: otherPostId,
  });

  const megapotRpc = createFaultableMegapot8453Rpc({
    ticketWallet,
    safeBlockNumber: 67_830_100n,
    safeBlockTimestampSec: BigInt(Math.floor(now / 1000)),
    currentDrawingId: 260n,
  });

  // Programmable injected Study operator for close-time repair.
  const studyOperatorResults = new Map<
    string,
    { status: number; body: unknown }
  >();
  let studyOperatorFailNext = 0;
  let studyOperatorCalls = 0;
  const studyOperatorBinding = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      assert.equal(url.pathname, "/study/v5/private/result");
      studyOperatorCalls += 1;
      if (studyOperatorFailNext > 0) {
        studyOperatorFailNext -= 1;
        return Response.json(
          { error: "study_operator_temporarily_unavailable" },
          { status: 503 },
        );
      }
      const parsed = (await req.json()) as { lessonId: string };
      const entry = studyOperatorResults.get(parsed.lessonId);
      if (!entry) {
        return Response.json(
          { error: "study_lesson_not_bound" },
          { status: 404 },
        );
      }
      return Response.json(entry.body, { status: entry.status });
    },
  } as unknown as Fetcher;

  // Programmable injected production Very HTTP double.
  let verySessionCounter = 0;
  let veryNextSubject = "12345";
  let veryFailOpenNext = 0;
  let veryFailPollNext = 0;
  let veryFailVerifyNext = 0;
  const veryPollQueue: Array<"processing" | "completed" | "error_503"> = [];
  const verySessions = new Map<string, string>();
  const veryCalls = { open: 0, poll: 0, verify: 0 };
  let veryVerifyBarrier: {
    needed: number;
    arrived: number;
    gate: ReturnType<typeof deferred<void>>;
  } | null = null;

  const veryFetch: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    assert.equal(init?.redirect, "manual");
    if (url === "https://bridge.very.org/api/v1/sessions") {
      veryCalls.open += 1;
      if (veryFailOpenNext > 0) {
        veryFailOpenNext -= 1;
        return new Response("bridge unavailable", { status: 503 });
      }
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
      verySessionCounter += 1;
      const sessionId = `very_prod_session_${verySessionCounter}`;
      const proof = JSON.parse(proofFixture(scope, challenge, veryNextSubject));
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
      veryCalls.poll += 1;
      if (veryFailPollNext > 0) {
        veryFailPollNext -= 1;
        return new Response("bridge poll outage", { status: 503 });
      }
      const nextMode = veryPollQueue.shift();
      if (nextMode === "error_503") {
        return new Response("bridge poll outage", { status: 503 });
      }
      if (nextMode === "processing") {
        return Response.json({ status: "processing" });
      }
      const id = url.slice("https://bridge.very.org/api/v1/session/".length);
      const payload = verySessions.get(id);
      assert.ok(payload, `unknown Very session: ${id}`);
      return new Response(payload, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://verify.very.org/api/v1/verify") {
      veryCalls.verify += 1;
      if (veryVerifyBarrier) {
        const barrier = veryVerifyBarrier;
        barrier.arrived += 1;
        if (barrier.arrived >= barrier.needed) {
          veryVerifyBarrier = null;
          barrier.gate.resolve();
        }
        await barrier.gate.promise;
      }
      if (veryFailVerifyNext > 0) {
        veryFailVerifyNext -= 1;
        return new Response("verifier unavailable", { status: 503 });
      }
      return Response.json({ status: "valid" });
    }
    throw new Error(`unexpected Very URL: ${url}`);
  };

  // Programmable injected MegaETH 6343 RewardChain double.
  let chainBalance = "15000000";
  let chainHead = "200";
  let chainFailIncomingNext = 0;
  let chainFailBalanceNext = 0;
  let chainFailGuardNext = 0;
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
  const guardProofs = new Map<
    string,
    {
      transactionHash: string;
      blockNumber: string;
      blockHash: string;
      transfers: ConfirmedTransfer[];
    }
  >();
  const outgoingEvents: ConfirmedTransfer[] = [];
  const transfersByHash = new Map<string, ConfirmedTransfer>();

  const rewardChainDouble: RewardChain = {
    guard: async (_p, nonce, _minimumBlock) => {
      if (chainFailGuardNext > 0) {
        chainFailGuardNext -= 1;
        throw new Error("megaeth_guard_rpc_unavailable");
      }
      const rec = guardProofs.get(nonce);
      if (!rec) return null;
      return {
        chainId: 6343,
        account: payoutWallet.toLowerCase(),
        nonce,
        transactionHash: rec.transactionHash,
        blockHash: rec.blockHash,
        blockNumber: rec.blockNumber,
        logIndex: 0,
        contract: PAY_ONCE.address,
        paid: rec.transfers[0]
          ? {
              token: rec.transfers[0].token,
              recipient: rec.transfers[0].recipient,
              amountAtomic: rec.transfers[0].amountAtomic,
            }
          : null,
        transfers: rec.transfers,
      };
    },
    outgoing: async (_p, fromBlock, toBlock) => {
      const from = BigInt(fromBlock);
      const to = BigInt(toBlock);
      return outgoingEvents.filter((e) => {
        const n = BigInt(e.blockNumber);
        return n >= from && n <= to;
      });
    },
    confirmedPosition: async () => chainHead,
    balance: async () => {
      if (chainFailBalanceNext > 0) {
        chainFailBalanceNext -= 1;
        throw new Error("megaeth_balance_rpc_unavailable");
      }
      return chainBalance;
    },
    position: async () => chainHead,
    transfer: async (_p, hash, expected) => {
      const rec = transfersByHash.get(hash.toLowerCase());
      if (
        !rec ||
        rec.sender.toLowerCase() !== expected.sender.toLowerCase() ||
        rec.recipient.toLowerCase() !== expected.recipient.toLowerCase() ||
        rec.amountAtomic !== expected.amountAtomic
      ) {
        return null;
      }
      return rec;
    },
    incoming: async (_p, hash, logIndex) => {
      if (chainFailIncomingNext > 0) {
        chainFailIncomingNext -= 1;
        throw new Error("megaeth_incoming_rpc_unavailable");
      }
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

  const buildEnv = (): CommunityEnv => ({
    DB: db,
    MEDIA: {} as R2Bucket,
    JOBS: { send: async () => {} } as unknown as Queue<never>,
    ASSETS: {
      fetch: async () => new Response("not found", { status: 404 }),
    } as unknown as Fetcher,
    COMMUNITY_NAME: "Scope 1 Resilience Pilot",
    PLAN_ID: "web2-scope1-resilience",
    APPLICATION_PROFILE_HASH: ("0x" + "aa".repeat(32)) as Hex,
    MANAGED_PROFILE_HASH: ("0x" + "bb".repeat(32)) as Hex,
    COMMUNITY_PUBLISHER_PRIVATE_KEY: generatePrivateKey(),
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    ...bindingTexts,
    KARAOKE_OPERATOR: studyOperatorBinding,
    KARAOKE_SIGNER_PRIVATE_KEY: generatePrivateKey(),
    SPEECH_BUDGET: {} as CommunityEnv["SPEECH_BUDGET"],
  });

  const buildPorts = () => ({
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
      songs: async () => [
        { title: "Scope 1 Primary Song", postId, songKey },
        { title: "Scope 1 Other Song", postId: otherPostId, songKey: otherSongKey },
      ],
    },
  });

  // Simulates a fresh Worker isolate / restart against the same durable D1 DB.
  const call = (urlPath: string, init: RequestInit = {}) =>
    communityFetch(
      new Request(`${origin}${urlPath}`, init),
      buildEnv(),
      buildPorts(),
    );

  async function signIn(
    acct = privateKeyToAccount(generatePrivateKey()),
  ): Promise<SignedInUser> {
    const ch = (await (
      await call("/api/auth/challenge", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ address: acct.address }),
      })
    ).json()) as { id: string; message: string };
    const signature = await acct.signMessage({ message: ch.message });
    const verRes = await call("/api/auth/verify", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ id: ch.id, signature }),
    });
    assert.equal(verRes.status, 200);
    const cookie = verRes.headers.get("set-cookie")!.split(";")[0]!;
    const { csrf } = (await verRes.json()) as { csrf: string };
    const binding = await db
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
    user: SignedInUser,
    urlPath: string,
    method = "GET",
    body?: unknown,
  ) =>
    call(urlPath, {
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
    });

  async function signStudyResult(params: {
    learner: SignedInUser;
    lessonId: string;
    completedAtSec: number;
    outcomes: StudyOutcome[];
    songPostId?: Hex;
    songKeyOverride?: Hex;
    signingKey?: Hex;
    signingKind?: string;
    status?: "completed";
  }): Promise<Signed<StudyPrivateV5ResultBody>> {
    const targetPostId = params.songPostId ?? postId;
    const targetSongKey =
      params.songKeyOverride ??
      songKeyOf({
        chainId: config.chainId,
        posts: config.postsContract,
        communityId: config.communityId,
        postId: targetPostId,
      });
    return (await sign(
      (params.signingKind ?? STUDY_V5_RESULT_SIGNING_KIND) as never,
      {
        schema: STUDY_V5_RESULT_SCHEMA,
        version: 5 as const,
        communityId: communityId.toLowerCase() as Hex,
        postId: targetPostId.toLowerCase() as Hex,
        songKey: targetSongKey.toLowerCase() as Hex,
        lessonId: params.lessonId,
        accountId: params.learner.accountId,
        learner: params.learner.wallet,
        profileHash: studyProfileHash.toLowerCase() as Hex,
        graderRevision: "script_aware_token_phonetic_v4" as const,
        exercisesHash: studyExercisesHash(
          params.outcomes.map((o) => o.sourceOrdinal),
        ).toLowerCase() as Hex,
        outcomes: packStudyOutcomes(params.outcomes).toLowerCase() as Hex,
        status: params.status ?? ("completed" as const),
        completedAt: params.completedAtSec,
      },
      params.signingKey ?? karaokeOpKey,
      6343,
    )) as Signed<StudyPrivateV5ResultBody>;
  }

  async function insertStudyRewardRow(params: {
    learner: SignedInUser;
    lessonId: string;
    completedAtSec: number;
    outcomes: StudyOutcome[];
    songPostId?: Hex;
    songKeyOverride?: Hex;
    signingKey?: Hex;
    signingKind?: string;
  }) {
    const targetPostId = params.songPostId ?? postId;
    const signed = await signStudyResult(params);
    await db
      .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(
        studyV5RewardResultKey(
          params.learner.wallet,
          targetPostId,
          params.lessonId,
        ),
        JSON.stringify({
          postId: targetPostId,
          lessonId: params.lessonId,
          result: signed,
        }),
      )
      .run();
    return signed;
  }

  async function insertStudyLessonForRepair(params: {
    learner: SignedInUser;
    lessonId: string;
    completedAtMs: number;
    songPostId?: Hex;
  }) {
    const targetPostId = params.songPostId ?? postId;
    await db
      .prepare(
        `INSERT INTO study_lessons(lesson_id, account_id, community_id, request_id, song_json, state_json, started_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        params.lessonId,
        params.learner.accountId,
        config.communityId,
        `req_${params.lessonId}`,
        JSON.stringify({
          chainId: config.chainId,
          postsContract: config.postsContract,
          communityId: config.communityId,
          postId: targetPostId,
        }),
        JSON.stringify({
          status: "completed",
          completedAt: params.completedAtMs,
          privateV5: {
            schema: "pirate.study-private-entry/5",
            version: 5,
            publication: { kind: "private" },
            profileHash: studyProfileHash,
            learner: params.learner.wallet,
          },
        }),
        params.completedAtMs - 10_000,
      )
      .run();
  }

  async function insertKaraokeRewardRow(params: {
    learner: SignedInUser;
    tag: string;
    endedAtSec: number;
    scoreBps?: number;
    songPostId?: Hex;
    signingKey?: Hex;
  }) {
    const targetPostId = params.songPostId ?? postId;
    const targetSongKey = songKeyOf({
      chainId: config.chainId,
      posts: config.postsContract,
      communityId: config.communityId,
      postId: targetPostId,
    });
    const kTicketId = digest({ ticket: params.tag }) as Hex;
    const kLines: LineOutcome[] = [
      {
        lineId: "l1",
        lineVersion: 1,
        status: "assessed",
        scoreBps: params.scoreBps ?? 6200,
      },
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
      participant: params.learner.wallet,
      songHash: targetSongKey,
      manifestSha256: digest({ manifest: targetSongKey }) as Hex,
      quoteId: digest({ quote: communityId }) as Hex,
      community: controller,
      mode: "performance",
      status: "completed",
      finality: "final",
      revision: 1,
      startedAt: params.endedAtSec - 30,
      lastAudioAt: params.endedAtSec - 2,
      performanceEndedAt: params.endedAtSec - 1,
      endedAt: params.endedAtSec,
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
    const signed = await sign(
      "result",
      kBody,
      params.signingKey ?? karaokeOpKey,
      6343,
    );
    await db
      .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(
        `publicKaraokeResult:${params.learner.wallet}:${targetPostId}:${kTicketId}`,
        JSON.stringify({ postId: targetPostId, result: signed }),
      )
      .run();
    return signed;
  }

  /** Asserts exact double-entry bookkeeping and conservation invariants across
   * offers, credits, funding, payments, payment items, costs, and inventory. */
  async function assertBookkeepingInvariants(operatorUser: SignedInUser) {
    const programId = rewardProfileConfig.programId;
    const inv = await db
      .prepare(
        "SELECT received_atomic, reserved_atomic, paid_atomic, cost_atomic FROM reward_inventory WHERE program_id=?",
      )
      .bind(programId)
      .first<{
        received_atomic: string;
        reserved_atomic: string;
        paid_atomic: string;
        cost_atomic: string;
      }>();
    if (!inv) return;

    const fundingRows = (
      await db
        .prepare("SELECT amount_atomic FROM reward_funding WHERE program_id=?")
        .bind(programId)
        .all<{ amount_atomic: string }>()
    ).results;
    const sumFunding = fundingRows.reduce(
      (acc, r) => acc + BigInt(r.amount_atomic),
      0n,
    );
    assert.equal(
      BigInt(inv.received_atomic),
      sumFunding,
      "inventory.received_atomic must equal SUM(reward_funding.amount_atomic)",
    );

    const paymentRows = (
      await db
        .prepare(
          "SELECT payment_id, state, amount_atomic FROM reward_payments WHERE program_id=?",
        )
        .bind(programId)
        .all<{ payment_id: string; state: string; amount_atomic: string }>()
    ).results;
    const sumReserved = paymentRows
      .filter((p) =>
        ["prepared", "awaiting_signature", "submitted", "review_required"].includes(
          p.state,
        ),
      )
      .reduce((acc, p) => acc + BigInt(p.amount_atomic), 0n);
    const sumConfirmedPayments = paymentRows
      .filter((p) => p.state === "confirmed")
      .reduce((acc, p) => acc + BigInt(p.amount_atomic), 0n);
    assert.equal(
      BigInt(inv.reserved_atomic),
      sumReserved,
      "inventory.reserved_atomic must equal SUM(active reward_payments)",
    );
    assert.equal(
      BigInt(inv.paid_atomic),
      sumConfirmedPayments,
      "inventory.paid_atomic must equal SUM(confirmed reward_payments)",
    );

    const costRows = (
      await db
        .prepare("SELECT amount_atomic FROM reward_costs WHERE program_id=?")
        .bind(programId)
        .all<{ amount_atomic: string }>()
    ).results;
    const sumCosts = costRows.reduce(
      (acc, c) => acc + BigInt(c.amount_atomic),
      0n,
    );
    assert.equal(
      BigInt(inv.cost_atomic),
      sumCosts,
      "inventory.cost_atomic must equal SUM(reward_costs.amount_atomic)",
    );
    assert.ok(
      BigInt(inv.received_atomic) >=
        BigInt(inv.reserved_atomic) +
          BigInt(inv.paid_atomic) +
          BigInt(inv.cost_atomic),
      "inventory received must cover reserved + paid + cost",
    );

    const creditRows = (
      await db
        .prepare(
          "SELECT credit_id, offer_id, account_id, amount_atomic, paid_atomic, claim_state, payment_id FROM reward_credits WHERE program_id=?",
        )
        .bind(programId)
        .all<{
          credit_id: string;
          offer_id: string;
          account_id: string;
          amount_atomic: string;
          paid_atomic: string;
          claim_state: string;
          payment_id: string | null;
        }>()
    ).results;

    const sumCreditsPaid = creditRows.reduce(
      (acc, c) => acc + BigInt(c.paid_atomic),
      0n,
    );
    assert.equal(
      sumCreditsPaid,
      BigInt(inv.paid_atomic),
      "SUM(reward_credits.paid_atomic) must equal inventory.paid_atomic",
    );
    for (const c of creditRows) {
      assert.ok(
        c.paid_atomic === "0" || c.paid_atomic === c.amount_atomic,
        `credit ${c.credit_id} paid_atomic must be 0 or exact amount_atomic`,
      );
      if (c.paid_atomic !== "0") {
        assert.ok(c.payment_id, "paid credit must reference payment_id");
        const pay = paymentRows.find((p) => p.payment_id === c.payment_id);
        assert.equal(
          pay?.state,
          "confirmed",
          "paid credit must reference confirmed payment",
        );
        const item = await db
          .prepare(
            "SELECT amount_atomic FROM reward_payment_items WHERE payment_id=? AND credit_id=?",
          )
          .bind(c.payment_id, c.credit_id)
          .first<{ amount_atomic: string }>();
        assert.equal(item?.amount_atomic, c.amount_atomic);
      }
    }

    const offerRows = (
      await db
        .prepare(
          "SELECT offer_id, state, entries_json, payout_atomic, remainder_atomic FROM reward_offers WHERE program_id=?",
        )
        .bind(programId)
        .all<{
          offer_id: string;
          state: string;
          entries_json: string | null;
          payout_atomic: string | null;
          remainder_atomic: string | null;
        }>()
    ).results;
    for (const o of offerRows) {
      const offerCredits = creditRows.filter((c) => c.offer_id === o.offer_id);
      if (o.state === "open" || o.state === "closed" || o.state === "no_prize") {
        assert.equal(
          offerCredits.length,
          0,
          `unsettled/no_prize offer ${o.offer_id} must have 0 credits`,
        );
      } else if (o.state === "settled") {
        const entries = JSON.parse(o.entries_json ?? "[]") as Array<{
          accountId: string;
        }>;
        const sumAllocated = offerCredits.reduce(
          (acc, c) => acc + BigInt(c.amount_atomic),
          0n,
        );
        assert.equal(
          sumAllocated + BigInt(o.remainder_atomic ?? "0"),
          BigInt(o.payout_atomic ?? "0"),
          `offer ${o.offer_id} allocated + remainder must equal payout_atomic`,
        );
        const uniqueAccounts = new Set(offerCredits.map((c) => c.account_id));
        assert.equal(
          uniqueAccounts.size,
          offerCredits.length,
          `offer ${o.offer_id} must have at most one credit per account`,
        );
        if (entries.length > 0 && BigInt(o.payout_atomic ?? "0") >= BigInt(entries.length)) {
          assert.equal(offerCredits.length, entries.length);
        }
      }
    }

    const dashRes = await authed(operatorUser, "/api/operator/rewards");
    assert.equal(dashRes.status, 200);
    const dash = (await dashRes.json()) as {
      inventory: {
        received_atomic: string;
        reserved_atomic: string;
        paid_atomic: string;
        cost_atomic: string;
      };
      liabilities: {
        total: string;
        unclaimed: string;
        held: string;
        accepted: string;
      };
    };
    assert.deepEqual(dash.inventory, inv);
    const expectedUnpaid = creditRows
      .filter((c) => c.paid_atomic === "0")
      .reduce((acc, c) => acc + BigInt(c.amount_atomic), 0n);
    assert.equal(BigInt(dash.liabilities.total), expectedUnpaid);
  }

  const operator = await signIn(operatorAccount);

  return {
    db,
    operator,
    signIn,
    authed,
    postId,
    otherPostId,
    songKey,
    otherSongKey,
    karaokeSourceHash,
    studySourceHash,
    rewardProfileConfig,
    payoutWallet,
    ticketWallet,
    tokenAddress,
    rogueKey,
    megapotRpc,
    studyOperatorResults,
    setStudyOperatorFailNext: (n: number) => {
      studyOperatorFailNext = n;
    },
    getStudyOperatorCalls: () => studyOperatorCalls,
    veryCalls,
    setVeryNextSubject: (s: string) => {
      veryNextSubject = s;
    },
    setVeryFailOpenNext: (n: number) => {
      veryFailOpenNext = n;
    },
    setVeryFailPollNext: (n: number) => {
      veryFailPollNext = n;
    },
    setVeryFailVerifyNext: (n: number) => {
      veryFailVerifyNext = n;
    },
    pushVeryPollMode: (...modes: Array<"processing" | "completed" | "error_503">) => {
      veryPollQueue.push(...modes);
    },
    armVeryVerifyBarrier: (needed: number) => {
      veryVerifyBarrier = { needed, arrived: 0, gate: deferred<void>() };
    },
    incomingTransfers,
    guardProofs,
    outgoingEvents,
    transfersByHash,
    setChainBalance: (b: string) => {
      chainBalance = b;
    },
    setChainHead: (head: string) => {
      chainHead = head;
    },
    setChainFailIncomingNext: (n: number) => {
      chainFailIncomingNext = n;
    },
    setChainFailBalanceNext: (n: number) => {
      chainFailBalanceNext = n;
    },
    setChainFailGuardNext: (n: number) => {
      chainFailGuardNext = n;
    },
    getNow: () => now,
    setNow: (ms: number) => {
      now = ms;
    },
    signStudyResult,
    insertStudyRewardRow,
    insertStudyLessonForRepair,
    insertKaraokeRewardRow,
    assertBookkeepingInvariants,
  };
}

test(
  "Scope 1 qualification matrix, Study close-time repair retry, and exactly-once close under crash, replay, and concurrency",
  { timeout: 60_000 },
  () =>
    withScope1Pilot(async (h) => {
      const opensAt = h.getNow() + 60_000;
      const cutoffAt = opensAt + 300_000;
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 0n,
        jackpotLock: false,
      });

      const purchaseHash = hashText("resilience-qual-purchase-1") as Hex;
      h.megapotRpc.recordPurchase({
        txHash: purchaseHash,
        blockNumber: 67_830_090n,
        drawingId: 260n,
        ticketIds: [2001n],
      });
      const attachRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_scope1_qual_01",
          drawingId: "260",
          songKey: h.songKey,
          opensAt,
          cutoffAt,
          purchaseHash,
          ticketIds: ["2001"],
        },
      );
      assert.equal(attachRes.status, 200, await attachRes.clone().text());

      const repairedLearner = await h.signIn();
      const dedupLearner = await h.signIn();
      const karaokeLearner = await h.signIn();
      const incompleteLearner = await h.signIn();
      const outOfWindowLearner = await h.signIn();
      const forgedLearner = await h.signIn();
      const lateLearner = await h.signIn();

      const inWindowSec = Math.floor((opensAt + 60_000) / 1000);
      const validOutcomes: StudyOutcome[] = [
        { sourceOrdinal: 1, status: "correct" },
        { sourceOrdinal: 2, status: "incorrect" },
        { sourceOrdinal: 3, status: "unpaid" },
        { sourceOrdinal: 4, status: "correct" },
      ];

      // Learner A: completed v5 Study lesson missing cached studyV5RewardResult -> repaired at close.
      await h.insertStudyLessonForRepair({
        learner: repairedLearner,
        lessonId: "lesson_repair_scope1_a",
        completedAtMs: inWindowSec * 1000,
      });
      const repairedSigned = await h.signStudyResult({
        learner: repairedLearner,
        lessonId: "lesson_repair_scope1_a",
        completedAtSec: inWindowSec,
        outcomes: validOutcomes,
      });
      h.studyOperatorResults.set("lesson_repair_scope1_a", {
        status: 200,
        body: repairedSigned,
      });

      // Permanent-refusal Study lesson row must be skipped without blocking close.
      await h.insertStudyLessonForRepair({
        learner: incompleteLearner,
        lessonId: "lesson_perm_refusal_d",
        completedAtMs: (inWindowSec + 5) * 1000,
      });
      h.studyOperatorResults.set("lesson_perm_refusal_d", {
        status: 409,
        body: { error: "study_lesson_incomplete" },
      });

      // Learner B: earlier Study + later Karaoke + second later Study -> deduplicated to 1 share (earliest).
      await h.insertStudyRewardRow({
        learner: dedupLearner,
        lessonId: "lesson_dedup_early_b",
        completedAtSec: inWindowSec - 10,
        outcomes: validOutcomes,
      });
      await h.insertKaraokeRewardRow({
        learner: dedupLearner,
        tag: "karaoke-dedup-late-b",
        endedAtSec: inWindowSec + 30,
      });
      await h.insertStudyRewardRow({
        learner: dedupLearner,
        lessonId: "lesson_dedup_later_b",
        completedAtSec: inWindowSec + 60,
        outcomes: validOutcomes,
      });

      // Learner C: valid low-score Karaoke take -> 1 share.
      await h.insertKaraokeRewardRow({
        learner: karaokeLearner,
        tag: "karaoke-valid-c",
        endedAtSec: inWindowSec + 20,
        scoreBps: 1200,
      });

      // Learner D: unattempted exercise + all-unpaid/unmeasured Study -> 0 shares.
      await h.insertStudyRewardRow({
        learner: incompleteLearner,
        lessonId: "lesson_unattempted_d",
        completedAtSec: inWindowSec + 10,
        outcomes: [
          { sourceOrdinal: 1, status: "correct" },
          { sourceOrdinal: 2, status: "unattempted" },
          { sourceOrdinal: 3, status: "correct" },
          { sourceOrdinal: 4, status: "incorrect" },
        ],
      });
      await h.insertStudyRewardRow({
        learner: incompleteLearner,
        lessonId: "lesson_all_unpaid_d",
        completedAtSec: inWindowSec + 15,
        outcomes: [
          { sourceOrdinal: 1, status: "unpaid" },
          { sourceOrdinal: 2, status: "unmeasured" },
          { sourceOrdinal: 3, status: "unpaid" },
          { sourceOrdinal: 4, status: "unmeasured" },
        ],
      });

      // Learner E: before opensAt, exactly at cutoffAt (excluded), and wrong song -> 0 shares.
      await h.insertStudyRewardRow({
        learner: outOfWindowLearner,
        lessonId: "lesson_before_open_e",
        completedAtSec: Math.floor(opensAt / 1000) - 1,
        outcomes: validOutcomes,
      });
      await h.insertKaraokeRewardRow({
        learner: outOfWindowLearner,
        tag: "karaoke-at-cutoff-e",
        endedAtSec: Math.floor(cutoffAt / 1000),
      });
      await h.insertStudyRewardRow({
        learner: outOfWindowLearner,
        lessonId: "lesson_wrong_song_e",
        completedAtSec: inWindowSec + 12,
        outcomes: validOutcomes,
        songPostId: h.otherPostId,
      });

      // Learner F: rogue signer + cross-domain Study signature + rogue Karaoke -> 0 shares.
      await h.insertStudyRewardRow({
        learner: forgedLearner,
        lessonId: "lesson_rogue_signer_f",
        completedAtSec: inWindowSec + 5,
        outcomes: validOutcomes,
        signingKey: h.rogueKey,
      });
      await h.insertStudyRewardRow({
        learner: forgedLearner,
        lessonId: "lesson_wrong_domain_f",
        completedAtSec: inWindowSec + 6,
        outcomes: validOutcomes,
        signingKind: "result",
      });
      await h.insertKaraokeRewardRow({
        learner: forgedLearner,
        tag: "karaoke-rogue-f",
        endedAtSec: inWindowSec + 7,
        signingKey: h.rogueKey,
      });

      // Closing before cutoff fails closed.
      h.setNow(cutoffAt - 1_000);
      const earlyClose = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_qual_01/close",
        "POST",
        {},
      );
      assert.equal(earlyClose.status, 409);
      assert.match(await earlyClose.text(), /reward_cutoff_not_reached/);

      // Past cutoff: first close fails closed on transient Study operator 503 outage.
      h.setNow(cutoffAt + 5_000);
      h.setStudyOperatorFailNext(1);
      const failedClose = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_qual_01/close",
        "POST",
        {},
      );
      assert.equal(failedClose.status, 503);
      assert.match(await failedClose.text(), /study_reward_repair_unavailable/);
      const stillOpen = await h.db
        .prepare("SELECT state, entries_json FROM reward_offers WHERE offer_id=?")
        .bind("offer_scope1_qual_01")
        .first<{ state: string; entries_json: string | null }>();
      assert.equal(stillOpen?.state, "open");
      assert.equal(stillOpen?.entries_json, null);
      await h.assertBookkeepingInvariants(h.operator);

      // Retry close with concurrent duplicate delivery -> repairs Learner A and freezes exact 3 qualifiers once.
      const [close1, close2] = await Promise.all([
        h.authed(
          h.operator,
          "/api/operator/rewards/offers/offer_scope1_qual_01/close",
          "POST",
          {},
        ),
        h.authed(
          h.operator,
          "/api/operator/rewards/offers/offer_scope1_qual_01/close",
          "POST",
          {},
        ),
      ]);
      assert.equal(close1.status, 200, await close1.clone().text());
      assert.equal(close2.status, 200, await close2.clone().text());
      const closedBody1 = (await close1.json()) as {
        state: string;
        entries: Array<{ accountId: string; completedAt: number }>;
      };
      const closedBody2 = (await close2.json()) as {
        state: string;
        entries: Array<{ accountId: string; completedAt: number }>;
      };
      assert.equal(closedBody1.state, "closed");
      assert.deepEqual(closedBody2, closedBody1);
      assert.deepEqual(
        closedBody1.entries.map((e) => e.accountId).sort(),
        [
          repairedLearner.accountId,
          dedupLearner.accountId,
          karaokeLearner.accountId,
        ].sort(),
      );
      const dedupEntry = closedBody1.entries.find(
        (e) => e.accountId === dedupLearner.accountId,
      );
      assert.equal(dedupEntry?.completedAt, (inWindowSec - 10) * 1000);

      // Late Study result inserted after close + replayed close after simulated crash/restart never alters frozen entries.
      await h.insertStudyRewardRow({
        learner: lateLearner,
        lessonId: "lesson_late_after_close",
        completedAtSec: inWindowSec + 2,
        outcomes: validOutcomes,
      });
      const opCallsBeforeReplay = h.getStudyOperatorCalls();
      const replayClose = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_qual_01/close",
        "POST",
        {},
      );
      assert.equal(replayClose.status, 200);
      assert.deepEqual(await replayClose.json(), closedBody1);
      assert.equal(h.getStudyOperatorCalls(), opCallsBeforeReplay);
      await h.assertBookkeepingInvariants(h.operator);
    }),
);

test(
  "Scope 1 attach and settle retries, crash/replay, single-ticket cap, indivisible remainder, and duplicate Megapot winnings deliveries",
  { timeout: 60_000 },
  () =>
    withScope1Pilot(async (h) => {
      const opensAt = h.getNow() + 60_000;
      const cutoffAt = opensAt + 300_000;
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 0n,
        jackpotLock: false,
      });

      // Single-ticket cap refused before any DB mutation.
      const multiHash = hashText("resilience-multi-purchase") as Hex;
      h.megapotRpc.recordPurchase({
        txHash: multiHash,
        blockNumber: 67_830_090n,
        drawingId: 260n,
        ticketIds: [3001n, 3002n],
      });
      const multiRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          offerId: "offer_scope1_multi_cap",
          drawingId: "260",
          songKey: h.songKey,
          opensAt,
          cutoffAt,
          purchaseHash: multiHash,
          ticketIds: ["3001", "3002"],
        },
      );
      assert.equal(multiRes.status, 409);
      assert.match(await multiRes.text(), /web2_reward_single_ticket_required/);

      // Unconfirmed Base 8453 purchase receipt fails closed (0 offers, 0 tickets).
      const purchaseHash1 = hashText("resilience-attach-purchase-1") as Hex;
      h.megapotRpc.recordPurchase({
        txHash: purchaseHash1,
        blockNumber: 67_830_150n, // above safe block 67_830_100
        drawingId: 260n,
        ticketIds: [3001n],
      });
      const attachPayload1 = {
        offerId: "offer_scope1_attach_01",
        drawingId: "260",
        songKey: h.songKey,
        opensAt,
        cutoffAt,
        purchaseHash: purchaseHash1,
        ticketIds: ["3001"],
      };
      const unconfirmedRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        attachPayload1,
      );
      assert.equal(unconfirmedRes.status, 409);
      assert.match(await unconfirmedRes.text(), /megapot_receipt_not_confirmed/);

      // Advance safe block to confirm receipt, then inject transient Base 8453 RPC 503 failure.
      h.megapotRpc.setSafeBlockNumber(67_830_160n);
      h.megapotRpc.failNext(1);
      const transientAttachRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        attachPayload1,
      );
      assert.ok(transientAttachRes.status >= 500);
      const countAfterFailedAttach = await h.db
        .prepare("SELECT COUNT(*) AS n FROM reward_offers")
        .first<{ n: number }>();
      assert.equal(countAfterFailedAttach?.n, 0);

      // Concurrent duplicate attach delivery succeeds once with exact single offer and 8453:3001 ticket key.
      const [att1, att2] = await Promise.all([
        h.authed(h.operator, "/api/operator/rewards/offers", "POST", attachPayload1),
        h.authed(h.operator, "/api/operator/rewards/offers", "POST", attachPayload1),
      ]);
      assert.equal(att1.status, 200, await att1.clone().text());
      assert.equal(att2.status, 200, await att2.clone().text());
      const attached = (await att1.json()) as {
        offerId: string;
        resultSources: string[];
      };
      assert.deepEqual(await att2.json(), attached);
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_offers").first<{ n: number }>())?.n,
        1,
      );
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_tickets").first<{ n: number }>())?.n,
        1,
      );

      // Serial replay of identical attach AFTER opensAt (both without and with explicit resultSources) is idempotent.
      h.setNow(opensAt + 5_000);
      const replayAttachDefault = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        attachPayload1,
      );
      assert.equal(replayAttachDefault.status, 200);
      assert.deepEqual(await replayAttachDefault.json(), attached);

      const replayAttachPinned = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        { ...attachPayload1, resultSources: attached.resultSources },
      );
      assert.equal(replayAttachPinned.status, 200);
      assert.deepEqual(await replayAttachPinned.json(), attached);

      // Conflicting attach replay with same offerId and altered purchaseHash is refused 409.
      const conflictAttach = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          ...attachPayload1,
          purchaseHash: hashText("resilience-conflicting-hash") as Hex,
        },
      );
      assert.equal(conflictAttach.status, 409);
      assert.match(await conflictAttach.text(), /reward_offer_conflict/);

      // Reusing Base 8453 ticket 3001 on a DIFFERENT offerId is refused (reward_tickets PK).
      h.setNow(opensAt - 10_000);
      const dupTicketRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers",
        "POST",
        {
          ...attachPayload1,
          offerId: "offer_scope1_dup_ticket",
          songKey: h.otherSongKey,
        },
      );
      assert.notEqual(dupTicketRes.status, 200);
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_offers").first<{ n: number }>())?.n,
        1,
      );

      // Qualify 3 learners so 10_000_000 USDC splits into 3_333_333 each + remainder 1.
      const learners = [await h.signIn(), await h.signIn(), await h.signIn()];
      const inWindowSec = Math.floor((opensAt + 60_000) / 1000);
      for (let i = 0; i < learners.length; i += 1) {
        await h.insertKaraokeRewardRow({
          learner: learners[i]!,
          tag: `settle-learner-${i}`,
          endedAtSec: inWindowSec + i,
        });
      }

      // Close offer past cutoff.
      h.setNow(cutoffAt + 5_000);
      const closeRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_attach_01/close",
        "POST",
        {},
      );
      assert.equal(closeRes.status, 200);

      // Settle before drawing finalizes fails closed with megapot_drawing_pending.
      const pendingSettle = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
        "POST",
        {},
      );
      assert.equal(pendingSettle.status, 409);
      assert.match(await pendingSettle.text(), /megapot_drawing_pending/);

      // Finalize drawing 260 as winner (tier 1 pays 10_000_000).
      h.megapotRpc.setCurrentDrawingId(261n);
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 777777n,
        jackpotLock: false,
        tierPayouts: [0n, 10_000_000n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n],
      });
      h.megapotRpc.setTicketTier(3001n, 1n);

      // Settle winning ticket without claimHash fails closed.
      const missingClaimRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
        "POST",
        {},
      );
      assert.equal(missingClaimRes.status, 409);
      assert.match(
        await missingClaimRes.text(),
        /megapot_collection_receipt_required/,
      );

      // Malformed claim receipt with duplicate USDC Transfer log is refused.
      const badClaimHash = hashText("resilience-dup-usdc-claim") as Hex;
      h.megapotRpc.recordWinningClaim({
        txHash: badClaimHash,
        blockNumber: 67_830_160n,
        drawingId: 260n,
        ticketIds: [3001n],
        winningsPerTicket: [10_000_000n],
        duplicateUsdcTransfer: true,
      });
      const dupTransferRes = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
        "POST",
        { claimHash: badClaimHash },
      );
      assert.equal(dupTransferRes.status, 409);
      assert.match(await dupTransferRes.text(), /megapot_collection_not_backed/);

      // Valid Base 8453 winning claim receipt: transient RPC 503 fails closed with 0 credits.
      const winClaimHash = hashText("resilience-valid-win-claim") as Hex;
      h.megapotRpc.recordWinningClaim({
        txHash: winClaimHash,
        blockNumber: 67_830_160n,
        drawingId: 260n,
        ticketIds: [3001n],
        winningsPerTicket: [10_000_000n],
      });
      h.megapotRpc.failNext(1);
      const transientSettle = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
        "POST",
        { claimHash: winClaimHash },
      );
      assert.ok(transientSettle.status >= 500);
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_credits").first<{ n: number }>())?.n,
        0,
      );
      await h.assertBookkeepingInvariants(h.operator);

      // Concurrent duplicate Megapot winnings delivery (barrier forces both through megapotWinnings before commit).
      h.megapotRpc.armClaimBarrier(2);
      const [settle1, settle2] = await Promise.all([
        h.authed(
          h.operator,
          "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
          "POST",
          { claimHash: winClaimHash },
        ),
        h.authed(
          h.operator,
          "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
          "POST",
          { claimHash: winClaimHash },
        ),
      ]);
      assert.equal(settle1.status, 200, await settle1.clone().text());
      assert.equal(settle2.status, 200, await settle2.clone().text());
      const settledOffer = (await settle1.json()) as {
        state: string;
        winningsUsdcAtomic: string;
        payoutAtomic: string;
        remainderAtomic: string;
        settledAt: number;
      };
      assert.deepEqual(await settle2.json(), settledOffer);
      assert.equal(settledOffer.state, "settled");
      assert.equal(settledOffer.winningsUsdcAtomic, "10000000");
      assert.equal(settledOffer.payoutAtomic, "10000000");
      assert.equal(settledOffer.remainderAtomic, "1");
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_credits").first<{ n: number }>())?.n,
        3,
      );

      // Serial duplicate Megapot winnings replay after simulated crash/restart makes 0 extra RPC calls and writes 0 new credits.
      const rpcCallsBeforeReplay = h.megapotRpc.getCallCount();
      const replaySettle = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_attach_01/settle",
        "POST",
        { claimHash: winClaimHash },
      );
      assert.equal(replaySettle.status, 200);
      assert.deepEqual(await replaySettle.json(), settledOffer);
      assert.equal(h.megapotRpc.getCallCount(), rpcCallsBeforeReplay);
      await h.assertBookkeepingInvariants(h.operator);

      // Cross-offer duplicate Megapot winnings replay: replaying offer 1's claimHash against offer 2 is refused.
      const opensAt2 = h.getNow() + 60_000;
      const cutoffAt2 = opensAt2 + 300_000;
      h.megapotRpc.setDrawing(261n, {
        drawingTime: BigInt(Math.floor(cutoffAt2 / 1000) + 600),
        winningTicket: 0n,
        jackpotLock: false,
      });
      const purchaseHash2 = hashText("resilience-attach-purchase-2") as Hex;
      h.megapotRpc.recordPurchase({
        txHash: purchaseHash2,
        blockNumber: 67_830_160n,
        drawingId: 261n,
        ticketIds: [3002n],
      });
      assert.equal(
        (
          await h.authed(h.operator, "/api/operator/rewards/offers", "POST", {
            offerId: "offer_scope1_lose_02",
            drawingId: "261",
            songKey: h.songKey,
            opensAt: opensAt2,
            cutoffAt: cutoffAt2,
            purchaseHash: purchaseHash2,
            ticketIds: ["3002"],
          })
        ).status,
        200,
      );
      h.setNow(cutoffAt2 + 5_000);
      assert.equal(
        (
          await h.authed(
            h.operator,
            "/api/operator/rewards/offers/offer_scope1_lose_02/close",
            "POST",
            {},
          )
        ).status,
        200,
      );
      h.megapotRpc.setCurrentDrawingId(262n);
      h.megapotRpc.setDrawing(261n, {
        drawingTime: BigInt(Math.floor(cutoffAt2 / 1000) + 600),
        winningTicket: 888888n,
        jackpotLock: false,
        tierPayouts: Array.from({ length: 12 }, () => 0n),
      });
      h.megapotRpc.setTicketTier(3002n, 0n);

      const crossOfferReplay = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_lose_02/settle",
        "POST",
        { claimHash: winClaimHash },
      );
      assert.equal(crossOfferReplay.status, 409);
      assert.match(
        await crossOfferReplay.text(),
        /megapot_collection_ticket_mismatch/,
      );

      // Losing ticket settles to no_prize (0 credits) and duplicate settle replay stays no_prize.
      const loseSettle = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_lose_02/settle",
        "POST",
        {},
      );
      assert.equal(loseSettle.status, 200);
      assert.equal(((await loseSettle.json()) as { state: string }).state, "no_prize");
      const loseReplay = await h.authed(
        h.operator,
        "/api/operator/rewards/offers/offer_scope1_lose_02/settle",
        "POST",
        {},
      );
      assert.equal(loseReplay.status, 200);
      assert.equal(((await loseReplay.json()) as { state: string }).state, "no_prize");
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_credits").first<{ n: number }>())?.n,
        3,
      );
      await h.assertBookkeepingInvariants(h.operator);
    }),
);

test(
  "Scope 1 conversion funding retries/duplicates, Very retries, duplicate Very callbacks (concurrent, serial, and Sybil), and claim replay",
  { timeout: 60_000 },
  () =>
    withScope1Pilot(async (h) => {
      const opensAt = h.getNow() + 60_000;
      const cutoffAt = opensAt + 300_000;
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 0n,
        jackpotLock: false,
      });
      const purchaseHash = hashText("resilience-funding-purchase") as Hex;
      h.megapotRpc.recordPurchase({
        txHash: purchaseHash,
        blockNumber: 67_830_090n,
        drawingId: 260n,
        ticketIds: [4001n],
      });
      assert.equal(
        (
          await h.authed(h.operator, "/api/operator/rewards/offers", "POST", {
            offerId: "offer_scope1_claim_01",
            drawingId: "260",
            songKey: h.songKey,
            opensAt,
            cutoffAt,
            purchaseHash,
            ticketIds: ["4001"],
          })
        ).status,
        200,
      );

      const learner1 = await h.signIn();
      const learner2 = await h.signIn();
      const inWindowSec = Math.floor((opensAt + 60_000) / 1000);
      await h.insertKaraokeRewardRow({
        learner: learner1,
        tag: "claim-l1",
        endedAtSec: inWindowSec,
      });
      await h.insertKaraokeRewardRow({
        learner: learner2,
        tag: "claim-l2",
        endedAtSec: inWindowSec + 5,
      });

      h.setNow(cutoffAt + 5_000);
      assert.equal(
        (
          await h.authed(
            h.operator,
            "/api/operator/rewards/offers/offer_scope1_claim_01/close",
            "POST",
            {},
          )
        ).status,
        200,
      );
      h.megapotRpc.setCurrentDrawingId(261n);
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 444444n,
        jackpotLock: false,
      });
      const winClaimHash = hashText("resilience-claim-win-tx") as Hex;
      h.megapotRpc.recordWinningClaim({
        txHash: winClaimHash,
        blockNumber: 67_830_100n,
        drawingId: 260n,
        ticketIds: [4001n],
        winningsPerTicket: [10_000_000n],
      });
      assert.equal(
        (
          await h.authed(
            h.operator,
            "/api/operator/rewards/offers/offer_scope1_claim_01/settle",
            "POST",
            { claimHash: winClaimHash },
          )
        ).status,
        200,
      );

      // Conversion funding: transient 6343 RPC outage fails closed with 0 received_atomic.
      const fundingHash = hashText("resilience-6343-funding-tx") as Hex;
      h.incomingTransfers.set(`${fundingHash.toLowerCase()}:0`, {
        amountAtomic: "10000000",
        blockNumber: "150",
        blockHash: hashText("megaeth-block-150"),
        from: h.ticketWallet,
        to: h.payoutWallet,
      });
      const fundingBody = {
        id: "conv_resilience_01",
        kind: "conversion",
        hash: fundingHash,
        logIndex: 0,
        sourceUsdcAtomic: "10050000",
        sourceTransactionHash: hashText("base-usdc-bridge-resilience"),
        feeUsdcAtomic: "50000",
      };
      h.setChainFailIncomingNext(1);
      const failedFund = await h.authed(
        h.operator,
        "/api/operator/rewards/funding",
        "POST",
        fundingBody,
      );
      assert.ok(failedFund.status >= 500);
      await h.assertBookkeepingInvariants(h.operator);

      // Retry with concurrent duplicate delivery -> received_atomic credited ONCE (10_000_000).
      const [fund1, fund2] = await Promise.all([
        h.authed(h.operator, "/api/operator/rewards/funding", "POST", fundingBody),
        h.authed(h.operator, "/api/operator/rewards/funding", "POST", fundingBody),
      ]);
      assert.equal(fund1.status, 200, await fund1.clone().text());
      assert.equal(fund2.status, 200, await fund2.clone().text());

      // Serial replay after simulated crash/restart -> idempotent, still 10_000_000.
      const replayFund = await h.authed(
        h.operator,
        "/api/operator/rewards/funding",
        "POST",
        fundingBody,
      );
      assert.equal(replayFund.status, 200);

      // Conflicting payload for same funding_id -> 409 reward_funding_conflict.
      const conflictFund = await h.authed(
        h.operator,
        "/api/operator/rewards/funding",
        "POST",
        { ...fundingBody, sourceUsdcAtomic: "10060000" },
      );
      assert.equal(conflictFund.status, 409);
      assert.match(await conflictFund.text(), /reward_funding_conflict/);

      // Same on-chain (txHash, logIndex) submitted under a NEW funding_id -> refused atomically (no double credit).
      const dupTxNewIdFund = await h.authed(
        h.operator,
        "/api/operator/rewards/funding",
        "POST",
        { ...fundingBody, id: "conv_resilience_dup_tx" },
      );
      assert.notEqual(dupTxNewIdFund.status, 200);
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_funding").first<{ n: number }>())?.n,
        1,
      );
      await h.assertBookkeepingInvariants(h.operator);

      // Learner 1: claim before Very verification -> verification_missing.
      const l1Credits = (
        (await (await h.authed(learner1, "/api/rewards/credits")).json()) as {
          items: RewardCredit[];
        }
      ).items;
      assert.equal(l1Credits.length, 1);
      const l1CreditId = l1Credits[0]!.credit_id;
      const preVerifyClaim = await h.authed(
        learner1,
        `/api/rewards/credits/${l1CreditId}/claim`,
        "POST",
        {},
      );
      assert.equal(preVerifyClaim.status, 200);
      assert.equal(
        ((await preVerifyClaim.json()) as { outcome: string }).outcome,
        "verification_missing",
      );

      // Very open transient 503 leaves durable 'opening' row; immediate retry does NOT open a duplicate Very session.
      h.setVeryNextSubject("555551");
      h.setVeryFailOpenNext(1);
      const failedOpen = await h.authed(
        learner1,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.ok(failedOpen.status >= 500);
      assert.equal(h.veryCalls.open, 1);

      const immediateRetryOpen = await h.authed(
        learner1,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(immediateRetryOpen.status, 200);
      const openingIntent = (await immediateRetryOpen.json()) as {
        state: string;
        launch_url: string | null;
      };
      assert.equal(openingIntent.state, "opening");
      assert.equal(openingIntent.launch_url, null);
      assert.equal(
        h.veryCalls.open,
        1,
        "immediate retry must not replay unknown Very session open",
      );

      // Advance past 5-minute TTL -> stale opening intent expires and retry opens a clean pending Very session.
      h.setNow(h.getNow() + 301_000);
      const openRes1 = await h.authed(
        learner1,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(openRes1.status, 200, await openRes1.clone().text());
      const intent1 = (await openRes1.json()) as {
        intent_id: string;
        state: string;
        launch_url: string | null;
      };
      assert.equal(intent1.state, "pending");
      assert.ok(intent1.launch_url?.startsWith("veros://verify?"));
      assert.equal(h.veryCalls.open, 2);

      // Duplicate open while pending returns existing intent without opening a new Very session.
      const dupOpenRes = await h.authed(
        learner1,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(dupOpenRes.status, 200);
      assert.deepEqual(await dupOpenRes.json(), intent1);
      assert.equal(h.veryCalls.open, 2);

      // Very callback retries: 'processing' -> pending, bridge 503 -> error, verifier 503 -> error.
      h.pushVeryPollMode("processing", "error_503", "completed");
      const processingRes = await h.authed(
        learner1,
        `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
        "POST",
        {},
      );
      assert.equal(processingRes.status, 200);
      assert.equal(
        ((await processingRes.json()) as { state: string }).state,
        "pending",
      );

      const bridge503Res = await h.authed(
        learner1,
        `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
        "POST",
        {},
      );
      assert.ok(bridge503Res.status >= 500);

      h.setVeryFailVerifyNext(1);
      const verifier503Res = await h.authed(
        learner1,
        `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
        "POST",
        {},
      );
      assert.ok(verifier503Res.status >= 500);
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_subjects").first<{ n: number }>())?.n,
        0,
      );

      // Concurrent duplicate Very callback delivery (both pass verifier barrier before commit) -> verified once!
      h.armVeryVerifyBarrier(2);
      const [cb1, cb2] = await Promise.all([
        h.authed(
          learner1,
          `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
          "POST",
          {},
        ),
        h.authed(
          learner1,
          `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
          "POST",
          {},
        ),
      ]);
      assert.equal(cb1.status, 200, await cb1.clone().text());
      assert.equal(cb2.status, 200, await cb2.clone().text());
      assert.equal(((await cb1.json()) as { state: string }).state, "verified");
      assert.equal(((await cb2.json()) as { state: string }).state, "verified");
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_subjects").first<{ n: number }>())?.n,
        1,
      );

      // Serial duplicate Very callback replay after crash/restart makes 0 extra Very calls.
      const pollBeforeReplay = h.veryCalls.poll;
      const verifyBeforeReplay = h.veryCalls.verify;
      const cbReplay = await h.authed(
        learner1,
        `/api/rewards/verification-intents/${intent1.intent_id}/complete`,
        "POST",
        {},
      );
      assert.equal(cbReplay.status, 200);
      assert.equal(((await cbReplay.json()) as { state: string }).state, "verified");
      assert.equal(h.veryCalls.poll, pollBeforeReplay);
      assert.equal(h.veryCalls.verify, verifyBeforeReplay);

      // Concurrent + serial duplicate claim deliveries for Learner 1 -> accepted once.
      const [cl1, cl2] = await Promise.all([
        h.authed(learner1, `/api/rewards/credits/${l1CreditId}/claim`, "POST", {}),
        h.authed(learner1, `/api/rewards/credits/${l1CreditId}/claim`, "POST", {}),
      ]);
      assert.equal(cl1.status, 200);
      assert.equal(cl2.status, 200);
      assert.equal(((await cl1.json()) as { outcome: string }).outcome, "accepted");
      assert.equal(((await cl2.json()) as { outcome: string }).outcome, "accepted");
      const clReplay = await h.authed(
        learner1,
        `/api/rewards/credits/${l1CreditId}/claim`,
        "POST",
        {},
      );
      assert.equal(clReplay.status, 200);
      assert.equal(
        ((await clReplay.json()) as { outcome: string }).outcome,
        "accepted",
      );

      // Sybil / duplicate Very palm subject on Learner 2 -> scan refused, credit unclaimed, never payable.
      h.setVeryNextSubject("555551"); // identical subject nullifier as learner1
      const open2 = await h.authed(
        learner2,
        "/api/rewards/claim-verification-intents",
        "POST",
        {},
      );
      assert.equal(open2.status, 200);
      const intent2 = (await open2.json()) as { intent_id: string };
      const sybilComplete = await h.authed(
        learner2,
        `/api/rewards/verification-intents/${intent2.intent_id}/complete`,
        "POST",
        {},
      );
      assert.equal(sybilComplete.status, 200);
      assert.equal(
        ((await sybilComplete.json()) as { state: string }).state,
        "subject_conflict",
      );
      // Replaying duplicate Very callback for Sybil account keeps subject_conflict with 0 extra Very calls.
      const sybilPollBefore = h.veryCalls.poll;
      const sybilReplay = await h.authed(
        learner2,
        `/api/rewards/verification-intents/${intent2.intent_id}/complete`,
        "POST",
        {},
      );
      assert.equal(sybilReplay.status, 200);
      assert.equal(
        ((await sybilReplay.json()) as { state: string }).state,
        "subject_conflict",
      );
      assert.equal(h.veryCalls.poll, sybilPollBefore);
      assert.equal(
        (await h.db.prepare("SELECT COUNT(*) AS n FROM reward_subjects").first<{ n: number }>())?.n,
        1,
      );

      const l2Credits = (
        (await (await h.authed(learner2, "/api/rewards/credits")).json()) as {
          items: RewardCredit[];
        }
      ).items;
      const sybilClaim = await h.authed(
        learner2,
        `/api/rewards/credits/${l2Credits[0]!.credit_id}/claim`,
        "POST",
        {},
      );
      assert.equal(sybilClaim.status, 200);
      assert.equal(
        ((await sybilClaim.json()) as { outcome: string }).outcome,
        "verification_missing",
      );
      const sybilPay = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_sybil_refused", accountId: learner2.accountId },
      );
      assert.equal(sybilPay.status, 409);
      assert.match(await sybilPay.text(), /reward_payment_credit_limit/);

      const dash = (await (
        await h.authed(h.operator, "/api/operator/rewards")
      ).json()) as {
        liabilities: { accepted: string; unclaimed: string; held: string; total: string };
      };
      assert.equal(dash.liabilities.accepted, "5000000");
      assert.equal(dash.liabilities.unclaimed, "5000000");
      assert.equal(dash.liabilities.held, "0");
      assert.equal(dash.liabilities.total, "10000000");
      await h.assertBookkeepingInvariants(h.operator);
    }),
);

test(
  "Scope 1 payout retries, crash/unknown recovery (on-chain cancel and on-chain confirm), unmatched outflow audit, and zero double-payment under duplicate storm",
  { timeout: 60_000 },
  () =>
    withScope1Pilot(async (h) => {
      const opensAt = h.getNow() + 60_000;
      const cutoffAt = opensAt + 300_000;
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 0n,
        jackpotLock: false,
      });
      const purchaseHash = hashText("resilience-payout-purchase") as Hex;
      h.megapotRpc.recordPurchase({
        txHash: purchaseHash,
        blockNumber: 67_830_090n,
        drawingId: 260n,
        ticketIds: [5001n],
      });
      assert.equal(
        (
          await h.authed(h.operator, "/api/operator/rewards/offers", "POST", {
            offerId: "offer_scope1_payout_01",
            drawingId: "260",
            songKey: h.songKey,
            opensAt,
            cutoffAt,
            purchaseHash,
            ticketIds: ["5001"],
          })
        ).status,
        200,
      );

      const learner = await h.signIn();
      const otherLearner = await h.signIn();
      const inWindowSec = Math.floor((opensAt + 60_000) / 1000);
      await h.insertKaraokeRewardRow({
        learner,
        tag: "payout-learner-1",
        endedAtSec: inWindowSec,
      });
      await h.insertKaraokeRewardRow({
        learner: otherLearner,
        tag: "payout-learner-2",
        endedAtSec: inWindowSec + 5,
      });

      h.setNow(cutoffAt + 5_000);
      assert.equal(
        (
          await h.authed(
            h.operator,
            "/api/operator/rewards/offers/offer_scope1_payout_01/close",
            "POST",
            {},
          )
        ).status,
        200,
      );
      h.megapotRpc.setCurrentDrawingId(261n);
      h.megapotRpc.setDrawing(260n, {
        drawingTime: BigInt(Math.floor(cutoffAt / 1000) + 600),
        winningTicket: 555555n,
        jackpotLock: false,
      });
      const winClaimHash = hashText("resilience-payout-win-tx") as Hex;
      h.megapotRpc.recordWinningClaim({
        txHash: winClaimHash,
        blockNumber: 67_830_100n,
        drawingId: 260n,
        ticketIds: [5001n],
        winningsPerTicket: [10_000_000n],
      });
      assert.equal(
        (
          await h.authed(
            h.operator,
            "/api/operator/rewards/offers/offer_scope1_payout_01/settle",
            "POST",
            { claimHash: winClaimHash },
          )
        ).status,
        200,
      );

      // Fund treasury with 15_000_000 on MegaETH 6343.
      const fundHash = hashText("resilience-payout-fund-tx") as Hex;
      h.incomingTransfers.set(`${fundHash.toLowerCase()}:0`, {
        amountAtomic: "15000000",
        blockNumber: "150",
        blockHash: hashText("megaeth-block-150"),
        from: h.ticketWallet,
        to: h.payoutWallet,
      });
      assert.equal(
        (
          await h.authed(h.operator, "/api/operator/rewards/funding", "POST", {
            id: "conv_payout_01",
            kind: "conversion",
            hash: fundHash,
            logIndex: 0,
            sourceUsdcAtomic: "15050000",
            sourceTransactionHash: hashText("base-bridge-payout-01"),
            feeUsdcAtomic: "50000",
          })
        ).status,
        200,
      );

      // Verify and accept Learner's 5_000_000 credit.
      h.setVeryNextSubject("777771");
      const intent = (await (
        await h.authed(learner, "/api/rewards/claim-verification-intents", "POST", {})
      ).json()) as { intent_id: string };
      assert.equal(
        (
          await h.authed(
            learner,
            `/api/rewards/verification-intents/${intent.intent_id}/complete`,
            "POST",
            {},
          )
        ).status,
        200,
      );
      const credits = (
        (await (await h.authed(learner, "/api/rewards/credits")).json()) as {
          items: RewardCredit[];
        }
      ).items;
      const creditId = credits[0]!.credit_id;
      assert.equal(
        (
          await h.authed(
            learner,
            `/api/rewards/credits/${creditId}/claim`,
            "POST",
            {},
          )
        ).status,
        200,
      );

      // Prepare transient MegaETH 6343 RPC outage -> fails closed, 0 payments, 0 reserved.
      h.setChainFailBalanceNext(1);
      const failedPrep = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_01", accountId: learner.accountId },
      );
      assert.ok(failedPrep.status >= 500);
      await h.assertBookkeepingInvariants(h.operator);

      // Retry prepare with concurrent duplicate delivery + serial replay -> reserves 5_000_000 ONCE.
      const [prep1, prep2] = await Promise.all([
        h.authed(h.operator, "/api/operator/rewards/payments", "POST", {
          id: "pay_resilience_01",
          accountId: learner.accountId,
        }),
        h.authed(h.operator, "/api/operator/rewards/payments", "POST", {
          id: "pay_resilience_01",
          accountId: learner.accountId,
        }),
      ]);
      assert.equal(prep1.status, 200, await prep1.clone().text());
      assert.equal(prep2.status, 200, await prep2.clone().text());
      const payment1 = (await prep1.json()) as RewardPayment;
      assert.deepEqual(await prep2.json(), payment1);
      assert.equal(payment1.state, "prepared");
      assert.equal(payment1.amountAtomic, "5000000");

      const prepReplay = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_01", accountId: learner.accountId },
      );
      assert.equal(prepReplay.status, 200);
      assert.deepEqual(await prepReplay.json(), payment1);

      // Conflicting accountId on same paymentId -> 409 reward_payment_conflict.
      const prepConflict = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_01", accountId: otherLearner.accountId },
      );
      assert.equal(prepConflict.status, 409);
      assert.match(await prepConflict.text(), /reward_payment_conflict/);

      // Second concurrent paymentId while payout account is busy -> 409 reward_payout_account_busy.
      const prepBusy = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_busy", accountId: learner.accountId },
      );
      assert.equal(prepBusy.status, 409);
      assert.match(await prepBusy.text(), /reward_payout_account_busy/);
      await h.assertBookkeepingInvariants(h.operator);

      // Dispatch + duplicate dispatch -> idempotent; conflicting action -> 409 reward_attempt_conflict.
      const [d1, d2] = await Promise.all([
        h.authed(
          h.operator,
          `/api/operator/rewards/payments/${payment1.paymentId}/dispatch`,
          "POST",
          { action: "pay", attemptId: "att_res_01" },
        ),
        h.authed(
          h.operator,
          `/api/operator/rewards/payments/${payment1.paymentId}/dispatch`,
          "POST",
          { action: "pay", attemptId: "att_res_01" },
        ),
      ]);
      assert.equal(d1.status, 200);
      assert.equal(d2.status, 200);
      assert.equal(
        (
          await h.db
            .prepare(
              "SELECT COUNT(*) AS n FROM reward_payment_attempts WHERE payment_id=?",
            )
            .bind(payment1.paymentId)
            .first<{ n: number }>()
        )?.n,
        1,
      );
      const conflictDispatch = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment1.paymentId}/dispatch`,
        "POST",
        { action: "cancel", attemptId: "att_res_01" },
      );
      assert.equal(conflictDispatch.status, 409);
      assert.match(await conflictDispatch.text(), /reward_attempt_conflict/);

      // Simulated crash during signing: outcome='unknown' -> review_required, blind cancel refused.
      const unknown1 = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment1.paymentId}/outcome`,
        "POST",
        { attemptId: "att_res_01", outcome: "unknown" },
      );
      assert.equal(unknown1.status, 200);
      assert.equal(
        ((await unknown1.json()) as RewardPayment).state,
        "review_required",
      );
      const blindCancel = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment1.paymentId}/cancel`,
        "POST",
        {},
      );
      assert.equal(blindCancel.status, 409);
      assert.match(
        await blindCancel.text(),
        /reward_payment_cancellation_needs_reconciliation/,
      );
      await h.assertBookkeepingInvariants(h.operator);

      // Branch A: guard consumed on-chain with ZERO transfer (operator cancelled on-chain) -> releases reservation & credit!
      const cancelTxHash = hashText("megaeth-guard-cancel-tx-1") as Hex;
      h.guardProofs.set(payment1.guardNonce, {
        transactionHash: cancelTxHash.toLowerCase(),
        blockNumber: "201",
        blockHash: hashText("megaeth-block-201"),
        transfers: [],
      });
      const recCancel1 = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment1.paymentId}/reconcile`,
        "POST",
        {},
      );
      assert.equal(recCancel1.status, 200);
      assert.equal(
        ((await recCancel1.json()) as RewardPayment).state,
        "cancelled",
      );
      // Replay reconcile after cancelled stays cancelled and never underflows reserved_atomic.
      const recCancelReplay = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment1.paymentId}/reconcile`,
        "POST",
        {},
      );
      assert.equal(recCancelReplay.status, 200);
      assert.equal(
        ((await recCancelReplay.json()) as RewardPayment).state,
        "cancelled",
      );
      await h.assertBookkeepingInvariants(h.operator);

      // Unmatched outgoing transfer at a new confirmed block (202) blocks new prepare until classified as cost (idempotent debit).
      const feeTxHash = hashText("megaeth-unmatched-outflow-tx") as Hex;
      const unmatchedTransfer: ConfirmedTransfer = {
        chainId: 6343,
        transactionHash: feeTxHash.toLowerCase(),
        blockHash: hashText("megaeth-block-202"),
        blockNumber: "202",
        logIndex: 3,
        sender: h.payoutWallet.toLowerCase(),
        recipient: ("0x" + "99".repeat(20)).toLowerCase(),
        token: h.tokenAddress.toLowerCase(),
        amountAtomic: "1000000",
      };
      h.outgoingEvents.push(unmatchedTransfer);
      h.transfersByHash.set(feeTxHash.toLowerCase(), unmatchedTransfer);
      h.setChainHead("205");

      const blockedPrep = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_02", accountId: learner.accountId },
      );
      assert.equal(blockedPrep.status, 409);
      assert.match(await blockedPrep.text(), /reward_unmatched_outgoing/);

      const costPayload = { id: "cost_res_01", hash: feeTxHash, logIndex: 3 };
      const [cost1, cost2] = await Promise.all([
        h.authed(h.operator, "/api/operator/rewards/costs", "POST", costPayload),
        h.authed(h.operator, "/api/operator/rewards/costs", "POST", costPayload),
      ]);
      assert.equal(cost1.status, 200, await cost1.clone().text());
      assert.equal(cost2.status, 200, await cost2.clone().text());
      await h.assertBookkeepingInvariants(h.operator);

      // Branch B: fresh payment prepare -> dispatch -> crash (outcome='unknown') while on-chain payout CONFIRMED.
      const prepNewRes = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_02", accountId: learner.accountId },
      );
      assert.equal(prepNewRes.status, 200, await prepNewRes.clone().text());
      const payment2 = (await prepNewRes.json()) as RewardPayment;
      assert.equal(
        (
          await h.authed(
            h.operator,
            `/api/operator/rewards/payments/${payment2.paymentId}/dispatch`,
            "POST",
            { action: "pay", attemptId: "att_res_02" },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await h.authed(
            h.operator,
            `/api/operator/rewards/payments/${payment2.paymentId}/outcome`,
            "POST",
            { attemptId: "att_res_02", outcome: "unknown" },
          )
        ).status,
        200,
      );

      const payoutTxHash = hashText("megaeth-confirmed-payout-tx-2") as Hex;
      const payoutTransfer: ConfirmedTransfer = {
        chainId: 6343,
        transactionHash: payoutTxHash.toLowerCase(),
        blockHash: hashText("megaeth-block-210"),
        blockNumber: "210",
        logIndex: 1,
        sender: h.payoutWallet.toLowerCase(),
        recipient: learner.wallet.toLowerCase(),
        token: h.tokenAddress.toLowerCase(),
        amountAtomic: "5000000",
      };
      h.setChainHead("210");
      h.guardProofs.set(payment2.guardNonce, {
        transactionHash: payoutTxHash.toLowerCase(),
        blockNumber: "210",
        blockHash: hashText("megaeth-block-210"),
        transfers: [payoutTransfer],
      });
      h.transfersByHash.set(payoutTxHash.toLowerCase(), payoutTransfer);

      // Transient MegaETH 6343 guard RPC failure during reconcile leaves state intact (no partial debit).
      h.setChainFailGuardNext(1);
      const failedReconcile = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment2.paymentId}/reconcile`,
        "POST",
        {},
      );
      assert.ok(failedReconcile.status >= 500);
      await h.assertBookkeepingInvariants(h.operator);

      // Operator attempts a retry dispatch after crash without knowing tx confirmed:
      // dispatch reconciles on-chain proof FIRST, confirms payment2, and refuses att_res_03 with 409!
      const retryDispatchAfterConfirm = await h.authed(
        h.operator,
        `/api/operator/rewards/payments/${payment2.paymentId}/dispatch`,
        "POST",
        { action: "pay", attemptId: "att_res_03" },
      );
      assert.equal(retryDispatchAfterConfirm.status, 409);
      assert.match(
        await retryDispatchAfterConfirm.text(),
        /reward_payment_already_resolved/,
      );
      await h.assertBookkeepingInvariants(h.operator);

      // Duplicate delivery storm after confirmation & simulated crash/restart:
      // concurrent reconcile + recover + prepare + outcome replay must keep paid_atomic=5_000_000 and reserved_atomic=0.
      const [stormRec1, stormRec2, stormRecover, stormPrep, stormOutcome] =
        await Promise.all([
          h.authed(
            h.operator,
            `/api/operator/rewards/payments/${payment2.paymentId}/reconcile`,
            "POST",
            {},
          ),
          h.authed(
            h.operator,
            `/api/operator/rewards/payments/${payment2.paymentId}/reconcile`,
            "POST",
            {},
          ),
          h.authed(
            h.operator,
            `/api/operator/rewards/payments/${payment2.paymentId}/recover`,
            "POST",
            { hash: payoutTxHash },
          ),
          h.authed(h.operator, "/api/operator/rewards/payments", "POST", {
            id: "pay_resilience_02",
            accountId: learner.accountId,
          }),
          h.authed(
            h.operator,
            `/api/operator/rewards/payments/${payment2.paymentId}/outcome`,
            "POST",
            {
              attemptId: "att_res_02",
              outcome: "approved",
              hash: payoutTxHash,
            },
          ),
        ]);
      for (const res of [
        stormRec1,
        stormRec2,
        stormRecover,
        stormPrep,
        stormOutcome,
      ]) {
        assert.equal(res.status, 200, await res.clone().text());
        assert.equal(((await res.json()) as RewardPayment).state, "confirmed");
      }

      // Attempting a new payment for the already-paid learner is refused (zero double-payment).
      const doublePayRes = await h.authed(
        h.operator,
        "/api/operator/rewards/payments",
        "POST",
        { id: "pay_resilience_03", accountId: learner.accountId },
      );
      assert.equal(doublePayRes.status, 409);
      assert.match(await doublePayRes.text(), /reward_payment_credit_limit/);

      // Verify exact final ledger balances and learner credit view.
      const finalCredits = (
        (await (await h.authed(learner, "/api/rewards/credits")).json()) as {
          items: RewardCredit[];
        }
      ).items;
      assert.equal(finalCredits.length, 1);
      assert.equal(finalCredits[0]!.amount_atomic, "5000000");
      assert.equal(finalCredits[0]!.paid_atomic, "5000000");
      assert.equal(finalCredits[0]!.claim.payout_status, "confirmed");

      const finalDash = (await (
        await h.authed(h.operator, "/api/operator/rewards")
      ).json()) as {
        inventory: {
          received_atomic: string;
          reserved_atomic: string;
          paid_atomic: string;
          cost_atomic: string;
        };
        liabilities: { accepted: string; unclaimed: string; total: string };
      };
      assert.deepEqual(finalDash.inventory, {
        received_atomic: "15000000",
        reserved_atomic: "0",
        paid_atomic: "5000000",
        cost_atomic: "1000000",
      });
      assert.equal(finalDash.liabilities.accepted, "0");
      assert.equal(finalDash.liabilities.unclaimed, "5000000");
      assert.equal(finalDash.liabilities.total, "5000000");
      await h.assertBookkeepingInvariants(h.operator);
    }),
);
