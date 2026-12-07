import { readFile } from "node:fs/promises";
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  type Address,
  type Hex,
} from "viem";
import { hashJson } from "../../packages/community/common.ts";
import {
  mossGuardAbi,
  MOSS_GUARD_IMPLEMENTATION,
  MOSS_GUARD_ORCHESTRATOR,
  MOSS_GUARD_PROXY,
} from "../../packages/rewards/moss-guard.ts";
import {
  CONTEXT_ID,
  FROM,
  TO,
  scopeSignal,
} from "../../packages/rewards/very-proof.ts";
import { decrypt, encrypt, type Envelope } from "../../packages/rewards/very-transport.ts";

interface SimLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  logIndex: Hex;
  removed: boolean;
}

interface SimReceipt {
  status: Hex;
  transactionHash: Hex;
  blockHash: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
  logs: SimLog[];
}

export interface SimulatedRewardExternals {
  balances: Map<string, bigint>;
  headBlock(): bigint;
  recordTransfer(input: {
    txHash: Hex;
    blockNumber: bigint;
    logIndex: number;
    from: Address;
    to: Address;
    amountAtomic: bigint;
  }): void;
  recordGuardedPayout(input: {
    txHash: Hex;
    blockNumber: bigint;
    nonce: bigint;
    recipient: Address;
    amountAtomic: bigint;
  }): void;
  completeVerySession(launchUrl: string, subjectDecimal: string): void;
  veryHits(): { open: number; poll: number; verify: number };
  handleRewardChainRpc(body: Buffer): Promise<{ status: number; body: string }>;
  handleVeryBridge(
    method: string,
    subPath: string,
    body: Buffer,
  ): Promise<{ status: number; body: string }>;
  handleVeryVerify(
    method: string,
    subPath: string,
    body: Buffer,
  ): Promise<{ status: number; body: string }>;
}

/**
 * Local loopback simulator for external reward dependencies (MegaETH 6343 RPC
 * + MOSS payment guard + Very encrypted bridge/verifier). No live network,
 * keys, or real funds ever leave the local process.
 */
export async function createSimulatedRewardExternals(input: {
  token: Address;
  decimals: number;
  payoutWallet: Address;
  ticketWallet: Address;
  initialHeadBlock?: bigint;
}): Promise<SimulatedRewardExternals> {
  const guardRuntime = JSON.parse(
    await readFile(
      new URL("./moss-6343-guard/runtime.json", import.meta.url),
      "utf8",
    ),
  ) as { proxyCode: Hex; implementationCode: Hex };

  const token = input.token.toLowerCase() as Address;
  const payoutWallet = input.payoutWallet.toLowerCase() as Address;
  const balances = new Map<string, bigint>([
    [input.ticketWallet.toLowerCase(), 0n],
    [payoutWallet, 0n],
  ]);
  let headBlock = input.initialHeadBlock ?? 100n;
  const receipts = new Map<string, SimReceipt>();
  const allLogs: SimLog[] = [];
  const consumedNonces = new Map<bigint, { blockNumber: bigint; nonce: bigint }>();

  const blockHashOf = (n: bigint): Hex =>
    hashJson({ simRewardBlock: n.toString() }) as Hex;
  const hexQty = (n: bigint): Hex => `0x${n.toString(16)}`;
  const parseBlockTag = (tag: unknown): bigint => {
    if (tag === undefined || tag === "latest" || tag === "safe" || tag === "finalized")
      return headBlock;
    return BigInt(String(tag));
  };

  function makeTransferLog(args: {
    txHash: Hex;
    blockNumber: bigint;
    logIndex: number;
    from: Address;
    to: Address;
    amountAtomic: bigint;
  }): SimLog {
    return {
      address: token,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: "Transfer",
        args: {
          from: args.from.toLowerCase() as Address,
          to: args.to.toLowerCase() as Address,
        },
      }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [args.amountAtomic]),
      blockNumber: hexQty(args.blockNumber),
      blockHash: blockHashOf(args.blockNumber),
      transactionHash: args.txHash.toLowerCase() as Hex,
      transactionIndex: "0x0",
      logIndex: hexQty(BigInt(args.logIndex)),
      removed: false,
    };
  }

  function recordTransfer(args: {
    txHash: Hex;
    blockNumber: bigint;
    logIndex: number;
    from: Address;
    to: Address;
    amountAtomic: bigint;
  }) {
    if (args.blockNumber > headBlock) headBlock = args.blockNumber;
    const log = makeTransferLog(args);
    allLogs.push(log);
    const key = args.txHash.toLowerCase();
    const existing = receipts.get(key);
    if (existing) {
      existing.logs.push(log);
    } else {
      receipts.set(key, {
        status: "0x1",
        transactionHash: key as Hex,
        blockHash: blockHashOf(args.blockNumber),
        blockNumber: hexQty(args.blockNumber),
        transactionIndex: "0x0",
        logs: [log],
      });
    }
  }

  function recordGuardedPayout(args: {
    txHash: Hex;
    blockNumber: bigint;
    nonce: bigint;
    recipient: Address;
    amountAtomic: bigint;
  }) {
    if (args.blockNumber > headBlock) headBlock = args.blockNumber;
    const seq = args.nonce >> 64n;
    consumedNonces.set(seq, { blockNumber: args.blockNumber, nonce: args.nonce });
    const guardLog: SimLog = {
      address: payoutWallet,
      topics: encodeEventTopics({
        abi: mossGuardAbi,
        eventName: "NonceInvalidated",
      }) as Hex[],
      data: encodeAbiParameters([{ type: "uint256" }], [args.nonce]),
      blockNumber: hexQty(args.blockNumber),
      blockHash: blockHashOf(args.blockNumber),
      transactionHash: args.txHash.toLowerCase() as Hex,
      transactionIndex: "0x0",
      logIndex: "0x1",
      removed: false,
    };
    const transferLog = makeTransferLog({
      txHash: args.txHash,
      blockNumber: args.blockNumber,
      logIndex: 2,
      from: payoutWallet,
      to: args.recipient,
      amountAtomic: args.amountAtomic,
    });
    allLogs.push(guardLog, transferLog);
    const key = args.txHash.toLowerCase();
    receipts.set(key, {
      status: "0x1",
      transactionHash: key as Hex,
      blockHash: blockHashOf(args.blockNumber),
      blockNumber: hexQty(args.blockNumber),
      transactionIndex: "0x0",
      logs: [guardLog, transferLog],
    });
    balances.set(
      payoutWallet,
      (balances.get(payoutWallet) ?? 0n) - args.amountAtomic,
    );
    const rec = args.recipient.toLowerCase();
    balances.set(rec, (balances.get(rec) ?? 0n) + args.amountAtomic);
  }

  async function dispatchRpc(req: {
    id?: unknown;
    method: string;
    params?: unknown[];
  }) {
    const params = req.params ?? [];
    try {
      let result: unknown;
      switch (req.method) {
        case "eth_chainId":
          result = "0x18c7";
          break;
        case "eth_blockNumber":
          result = hexQty(headBlock);
          break;
        case "eth_getBlockByNumber": {
          const n = parseBlockTag(params[0]);
          result = {
            number: hexQty(n),
            hash: blockHashOf(n),
            parentHash: blockHashOf(n > 0n ? n - 1n : 0n),
            nonce: "0x0000000000000000",
            sha3Uncles: hashJson({ uncles: 0 }),
            logsBloom: `0x${"00".repeat(256)}`,
            transactionsRoot: hashJson({ tx: 0 }),
            stateRoot: hashJson({ state: n.toString() }),
            receiptsRoot: hashJson({ rcpt: 0 }),
            miner: `0x${"00".repeat(20)}`,
            difficulty: "0x0",
            totalDifficulty: "0x0",
            extraData: "0x",
            size: "0x100",
            gasLimit: "0x1c9c380",
            gasUsed: "0x0",
            timestamp: hexQty(BigInt(Math.floor(Date.now() / 1000))),
            transactions: [],
            uncles: [],
          };
          break;
        }
        case "eth_getCode": {
          const addr = String(params[0]).toLowerCase();
          if (addr === payoutWallet)
            result = `0xef0100${MOSS_GUARD_PROXY.slice(2)}`;
          else if (addr === MOSS_GUARD_PROXY.toLowerCase())
            result = guardRuntime.proxyCode;
          else if (addr === MOSS_GUARD_IMPLEMENTATION.toLowerCase())
            result = guardRuntime.implementationCode;
          else if (addr === token) result = "0x6000";
          else result = "0x";
          break;
        }
        case "eth_call": {
          const callObj = params[0] as { to: string; data: Hex };
          const to = callObj.to.toLowerCase();
          const data = callObj.data.toLowerCase() as Hex;
          const blockNum = parseBlockTag(params[1]);
          if (to === token && data.startsWith("0x313ce567")) {
            result = encodeAbiParameters([{ type: "uint8" }], [input.decimals]);
          } else if (to === token && data.startsWith("0x70a08231")) {
            const owner = `0x${data.slice(-40)}`.toLowerCase();
            result = encodeAbiParameters(
              [{ type: "uint256" }],
              [balances.get(owner) ?? 0n],
            );
          } else if (to === MOSS_GUARD_ORCHESTRATOR.toLowerCase()) {
            result = encodeAbiParameters(
              [{ type: "address" }],
              [MOSS_GUARD_IMPLEMENTATION as Address],
            );
          } else if (to === payoutWallet) {
            const [seq] = decodeAbiParameters(
              [{ type: "uint192" }],
              `0x${data.slice(10)}` as Hex,
            );
            const entry = consumedNonces.get(seq);
            const val =
              entry && blockNum >= entry.blockNumber
                ? entry.nonce + 1n
                : seq << 64n;
            result = encodeAbiParameters([{ type: "uint256" }], [val]);
          } else {
            throw new Error(`unsupported eth_call to ${to}`);
          }
          break;
        }
        case "eth_getTransactionReceipt": {
          const hash = String(params[0]).toLowerCase();
          result = receipts.get(hash) ?? null;
          break;
        }
        case "eth_getLogs": {
          const filter = (params[0] ?? {}) as {
            address?: string | string[];
            fromBlock?: string;
            toBlock?: string;
            topics?: (string | string[] | null)[];
          };
          const fromBlock = parseBlockTag(filter.fromBlock ?? "0x0");
          const toBlock = parseBlockTag(filter.toBlock ?? "latest");
          const addrs = filter.address
            ? (Array.isArray(filter.address)
                ? filter.address
                : [filter.address]
              ).map((a) => a.toLowerCase())
            : null;
          result = allLogs.filter((log) => {
            const bn = BigInt(log.blockNumber);
            if (bn < fromBlock || bn > toBlock) return false;
            if (addrs && !addrs.includes(log.address.toLowerCase())) return false;
            if (filter.topics) {
              for (let i = 0; i < filter.topics.length; i++) {
                const want = filter.topics[i];
                if (want === null || want === undefined) continue;
                const got = log.topics[i]?.toLowerCase();
                if (Array.isArray(want)) {
                  if (!want.some((w) => w.toLowerCase() === got)) return false;
                } else if (want.toLowerCase() !== got) {
                  return false;
                }
              }
            }
            return true;
          });
          break;
        }
        default:
          throw new Error(`unsupported rpc method ${req.method}`);
      }
      return { jsonrpc: "2.0", id: req.id ?? null, result };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: req.id ?? null,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  // Simulated Very encrypted session bridge + verifier.
  let verySeq = 0;
  const verySessions = new Map<
    string,
    { launchEnvelope: Envelope; response: Envelope | null }
  >();
  const hits = { open: 0, poll: 0, verify: 0 };

  function completeVerySession(launchUrl: string, subjectDecimal: string) {
    const parsed = new URL(launchUrl);
    const sessionId = parsed.searchParams.get("sessionId");
    const keyB64 = parsed.searchParams.get("key");
    if (!sessionId || !keyB64) throw new Error("invalid_launch_url");
    const entry = verySessions.get(sessionId);
    if (!entry) throw new Error(`unknown_very_session:${sessionId}`);
    const key = Buffer.from(keyB64, "base64");
    const launch = JSON.parse(decrypt(entry.launchEnvelope, key)) as {
      idpQuery: string;
    };
    const query = JSON.parse(launch.idpQuery) as {
      options: {
        externalNullifier: string;
        pseudonym: string;
        expiredAtLowerBound: string;
      };
    };
    const proofPayload = JSON.stringify({
      proof: {
        protocol: "groth16",
        curve: "bn128",
        pi_a: ["1", "2", "1"],
        pi_b: [
          ["1", "2"],
          ["3", "4"],
          ["1", "0"],
        ],
        pi_c: ["5", "6", "1"],
      },
      publicSignals: [
        "3",
        CONTEXT_ID,
        subjectDecimal,
        scopeSignal(query.options.externalNullifier),
        query.options.pseudonym,
        query.options.expiredAtLowerBound,
        "0",
        "1",
        FROM,
        TO,
      ],
    });
    entry.response = encrypt(proofPayload, key);
  }

  return {
    balances,
    headBlock: () => headBlock,
    recordTransfer,
    recordGuardedPayout,
    completeVerySession,
    veryHits: () => ({ ...hits }),
    async handleRewardChainRpc(body: Buffer) {
      const parsed = JSON.parse(body.toString("utf8"));
      const reply = Array.isArray(parsed)
        ? await Promise.all(parsed.map(dispatchRpc))
        : await dispatchRpc(parsed);
      return { status: 200, body: JSON.stringify(reply) };
    },
    async handleVeryBridge(method: string, subPath: string, body: Buffer) {
      if (method === "POST" && subPath === "/api/v1/sessions") {
        hits.open += 1;
        const envelope = JSON.parse(body.toString("utf8")) as Envelope;
        const sessionId = `sim_very_sess_${++verySeq}`;
        verySessions.set(sessionId, { launchEnvelope: envelope, response: null });
        return { status: 200, body: JSON.stringify({ sessionId }) };
      }
      const pollMatch = /^\/api\/v1\/session\/([^/]+)$/.exec(subPath);
      if (method === "GET" && pollMatch) {
        hits.poll += 1;
        const id = decodeURIComponent(pollMatch[1]!);
        const entry = verySessions.get(id);
        if (!entry) return { status: 404, body: JSON.stringify({ status: "missing" }) };
        if (!entry.response)
          return { status: 200, body: JSON.stringify({ status: "pending" }) };
        return {
          status: 200,
          body: JSON.stringify({ status: "completed", response: entry.response }),
        };
      }
      return { status: 404, body: JSON.stringify({ error: "not_found" }) };
    },
    async handleVeryVerify(method: string, subPath: string, _body: Buffer) {
      if (method === "POST" && subPath === "/api/v1/verify") {
        hits.verify += 1;
        return { status: 200, body: JSON.stringify({ status: "valid" }) };
      }
      return { status: 404, body: JSON.stringify({ error: "not_found" }) };
    },
  };
}
