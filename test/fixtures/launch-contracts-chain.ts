// Simulated ports for the launch contract command. Nothing here opens a socket.
// Every address and creation prefix is synthetic, and the sender key is made in
// memory for each test. The runtime templates are the real generated ones.
// Safe state and newer state are kept apart, and a read that names any other
// block is refused.
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  concatHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  keccak256,
  padHex,
  parseAbi,
  parseTransaction,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createJSON } from "../../deploy/linux/backend-state.ts";
import { launchSigner, type LaunchSigner, type OpenLaunchSigner } from "../../harness/launch-contracts-signer.ts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  create2Address,
} from "../../harness/megaeth/deploy-community-activation.ts";
import {
  danceCapturePolicyRuntime,
  danceVerdictsAbi,
  danceVerdictsBuild,
  danceVerdictsRuntimeTemplate,
} from "../../packages/dance-chain/v2/abi.ts";
import {
  learningResultsV5Abi,
  learningResultsV5Build,
  learningResultsV5RuntimeTemplate,
} from "../../packages/protocol/generated/learning-results-v5.ts";

export type Step = "learning" | "dance";
const account = (byte: string) => `0x${byte.repeat(20)}` as Address;
const word = (label: string) => keccak256(stringToHex(`launch fixture ${label}`));
const quantity = (n: bigint | number) => `0x${BigInt(n).toString(16)}` as Hex;
const oracle = "0x420000000000000000000000000000000000000f" as Address;
const oracleAbi = parseAbi([
  "function getL1Fee(bytes data) view returns (uint256)",
  "function getL1FeeUpperBound(uint256 size) view returns (uint256)",
  "function getOperatorFee(uint256 gas) view returns (uint256)",
]);
const sharedAbi = parseAbi([
  "function directory() view returns (address)",
  "function VERSION() view returns (uint16)",
]);

/** A deployed runtime is the template with one word in the ranges of each immutable. */
function deployed(
  template: string,
  references: Record<string, readonly { start: number; length: number }[]>,
  words: readonly Hex[],
) {
  const bytes = Buffer.from(template.slice(2), "hex");
  for (const [index, ranges] of Object.values(references).entries())
    for (const range of ranges) bytes.set(Buffer.from(words[index]!.slice(2), "hex"), range.start);
  return `0x${bytes.toString("hex")}` as Hex;
}

export async function launchFixture() {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "launch-contracts-")));
  const stateDirectory = join(root, "state");
  await mkdir(stateDirectory, { mode: 0o700 });
  const privateKey = generatePrivateKey();
  const key = privateKeyToAccount(privateKey);
  const sender = key.address.toLowerCase() as Address;

  const directory = account("d1"), posts = account("d2"), capture = account("d3"), implementation = account("d4");
  const directoryCode = "0x6001" as Hex, postsCode = "0x6002" as Hex;
  const proxyCode = "0x6003" as Hex, implementationCode = "0x6004" as Hex;
  const directoryHash = keccak256(directoryCode), postsHash = keccak256(postsCode);
  const captureHash = keccak256(danceCapturePolicyRuntime as Hex);
  const communityId = word("community");
  const learningRuntime = deployed(learningResultsV5RuntimeTemplate, learningResultsV5Build.immutableReferences, [
    padHex(directory, { size: 32 }), directoryHash, communityId,
  ]);
  const learningHash = keccak256(learningRuntime);

  const learningInit = concatHex([
    "0x60a1",
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
      [directory, directoryHash, communityId],
    ),
  ]);
  const learningSalt = word("learning salt");
  const learning = create2Address(learningSalt, learningInit);
  const danceInit = concatHex([
    "0x60a2",
    encodeAbiParameters(
      [
        { type: "bytes32" }, { type: "address" }, { type: "bytes32" },
        { type: "address" }, { type: "bytes32" }, { type: "address" },
        { type: "bytes32" }, { type: "address" }, { type: "bytes32" },
      ],
      [communityId, directory, directoryHash, learning, learningHash, posts, postsHash, capture, captureHash],
    ),
  ]);
  const danceSalt = word("dance salt");
  const dance = create2Address(danceSalt, danceInit);
  const danceRuntime = (block: bigint, learningRecords: Address = learning) =>
    deployed(danceVerdictsRuntimeTemplate, danceVerdictsBuild.immutableReferences, [
      communityId, padHex(directory, { size: 32 }), directoryHash, padHex(learningRecords, { size: 32 }), learningHash,
      padHex(posts, { size: 32 }), postsHash, padHex(quantityBytes(block), { size: 32 }), padHex(capture, { size: 32 }), captureHash,
    ]);

  const genesisHash = word("genesis");
  const inputs = {
    schema: "pirate.launch-contract-inputs/2",
    chainId: 6343,
    sourceCommit: "a".repeat(40),
    runtimeTemplates: {
      learning: learningResultsV5Build.runtimeTemplateHash as string, dance: danceVerdictsBuild.runtimeTemplateHash as string,
    },
    genesisHash,
    communityId,
    saltVersion: 1,
    sender,
    signerKey: {
      projectId: "11111111-1111-4111-8111-111111111111", environment: "synthetic",
      secretPath: "/synthetic/contracts", secretName: "SYNTHETIC_DEPLOYER",
    },
    stateDirectory,
    directory: { address: directory, runtimeHash: directoryHash },
    posts: { address: posts, runtimeHash: postsHash },
    capturePolicy: { address: capture, runtimeHash: captureHash },
    feeOracle: {
      address: oracle, proxyRuntimeHash: keccak256(proxyCode), implementation,
      implementationRuntimeHash: keccak256(implementationCode),
    },
  };
  const shared = {
    schema: "pirate.launch-contract-terms/1",
    rpcUrl: "https://rpc.example/rpc",
    maxSafeAgeSeconds: 400,
    approvalWindowSeconds: 600,
    walletBalanceCapWei: "40000000000000",
    gas: "5000000",
    maxFeePerGasWei: "2000000",
    maxPriorityFeePerGasWei: "0",
    dataFeeReserveWei: "1000000000",
    reviewedTopUpWei: "0",
  };
  const terms = {
    learning: { ...shared, step: "learning", danceReserveWei: "10001000000000" },
    dance: { ...shared, step: "dance", danceReserveWei: "0" },
  };
  const outcome = (contract: string, address: Address, salt: Hex, status: string, runtimeCodeHash: Hex | null) => ({
    contract, address, salt, status, transactionHash: null, blockNumber: null, runtimeCodeHash, admitted: null,
  });
  const planned = (contract: string, address: Address, salt: Hex, init: Hex) => ({
    contract, address, salt, initCodeHash: keccak256(init), to: CANONICAL_CREATE2_FACTORY, data: concatHex([salt, init]), value: "0",
  });
  const captureSalt = word("capture salt");
  const plan = {
    schema: "pirate.community-activation-deployment/1",
    dryRun: true,
    chainId: 6343,
    create2Factory: CANONICAL_CREATE2_FACTORY,
    saltVersion: 1,
    communityKey: null as Hex | null,
    communityId,
    directory,
    directoryRuntimeHash: directoryHash,
    posts,
    postsRuntimeHash: postsHash,
    capturePolicy: outcome("DanceCapturePolicyV2", capture, captureSalt, "already-deployed", captureHash),
    learningRecords: outcome("LearningResultsV5", learning, learningSalt, "dry-run", learningHash),
    danceVerdicts: {
      ...outcome("DanceVerdictsV2", dance, danceSalt, "dry-run", null),
      deploymentBlock: null,
      sourceHash: null,
    },
    source: null,
    transactions: [
      planned("DanceCapturePolicyV2", capture, captureSalt, "0x60a0"),
      planned("LearningResultsV5", learning, learningSalt, learningInit),
      planned("DanceVerdictsV2", dance, danceSalt, danceInit),
    ],
  };

  const chain = {
    now: 1_800_000_000_000,
    chainId: 6343,
    genesisHash,
    safeAge: 30,
    head: 100n,
    safe: 100n,
    reorg: false,
    baseFee: 1_000_000n,
    nonce: { latest: 4, pending: 4, safe: 4 },
    /** The balance at the safe block. */
    balance: 30_000_000_000_000n,
    estimate: 4_000_000n,
    quote: 1_000_000n,
    postsDirectory: directory,
    oracleImplementation: implementation,
    /** Without a Dance value here, its constructor sees the safe block, as on a real chain. */
    simulated: { learning: learningRuntime } as { learning: Hex; dance?: Hex },
    loseReply: false,
    /** Set to make every read fail, like an RPC outage. */
    down: false,
    /** Code at the safe block. */
    code: new Map<string, Hex>([
      [CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME],
      [directory, directoryCode],
      [posts, postsCode],
      [capture, danceCapturePolicyRuntime as Hex],
      [oracle, proxyCode],
      [implementation, implementationCode],
    ]),
    /** Code in blocks that are not safe yet. */
    newer: new Map<string, Hex>(),
    /** Every method that reached this port, in order. */
    methods: [] as string[],
    sent: [] as Hex[],
    /** The price is fixed when a transaction is mined. A later base fee does not change it. */
    mined: new Map<string, { raw: Hex; status: 0 | 1; block: bigint; price: bigint }>(),
    getters: {
      learning: { VERSION: 5, directory, directoryRuntimeHash: directoryHash, communityId, isAdmitted: false } as Record<string, unknown>,
      dance: {
        VERSION: 2, communityId, directory, directoryRuntimeHash: directoryHash,
        learningRecords: learning, learningRecordsRuntimeHash: learningHash,
        posts, postsRuntimeHash: postsHash, capturePolicy: capture, capturePolicyRuntimeHash: captureHash,
        EXECUTION_RULE: keccak256(stringToHex("directory-current-publisher/1")),
        deploymentBlock: 0n, isAdmitted: false,
      } as Record<string, unknown>,
    },
  };
  const blockHash = (n: bigint) => (n === 0n ? chain.genesisHash : word(`block ${n}`));
  const minedIn = (n: bigint) => [...chain.mined].filter(([, row]) => row.block === n).map(([hash]) => hash);
  const block = (n: bigint) => ({
    number: quantity(n),
    hash: blockHash(n),
    timestamp: quantity(Math.floor(chain.now / 1000) - chain.safeAge),
    baseFeePerGas: quantity(chain.baseFee),
    transactions: minedIn(n),
  });
  /** Only the safe block, named by its hash, is a valid place for a state read. */
  const atSafe = (where: any) => {
    if (where?.requireCanonical !== true || where.blockHash !== blockHash(chain.safe))
      throw new Error("state read outside the safe block");
  };
  const answer = (abi: Abi, data: Hex, values: Record<string, unknown>) => {
    const { functionName } = decodeFunctionData({ abi, data });
    return encodeFunctionResult({ abi, functionName, result: values[functionName] } as never);
  };
  const rpc = {
    async request(method: string, params: unknown[]): Promise<unknown> {
      chain.methods.push(method);
      if (chain.down) throw new Error("connect ECONNREFUSED https://rpc.example/private");
      const first = params[0] as any;
      switch (method) {
        case "eth_chainId": return quantity(chain.chainId);
        case "eth_getBlockByNumber": {
          const n = first === "safe" ? chain.safe : first === "latest" ? chain.head : BigInt(first);
          const found = block(n);
          return chain.reorg && first !== "safe" && n === chain.safe ? { ...found, hash: word("replaced") } : found;
        }
        case "eth_getCode":
          if (params[1] === "latest") return chain.newer.get(first) ?? chain.code.get(first) ?? "0x";
          atSafe(params[1]);
          return chain.code.get(first) ?? "0x";
        case "eth_getStorageAt":
          atSafe(params[2]);
          return first === oracle ? padHex(chain.oracleImplementation, { size: 32 }) : padHex("0x", { size: 32 });
        case "eth_getBalance":
          atSafe(params[1]);
          return quantity(chain.balance);
        case "eth_getTransactionCount":
          if (params[1] === "latest" || params[1] === "pending") return quantity(chain.nonce[params[1]]);
          atSafe(params[1]);
          return quantity(chain.nonce.safe);
        case "eth_estimateGas":
          atSafe(params[1]);
          return quantity(chain.estimate);
        case "eth_call": {
          atSafe(params[1]);
          const { to, data } = first as { to?: Address; data: Hex };
          if (!to) {
            if (data === learningInit) return chain.simulated.learning;
            return data === danceInit ? chain.simulated.dance ?? danceRuntime(chain.safe) : "0x";
          }
          if (to === posts) return answer(sharedAbi, data, { directory: chain.postsDirectory });
          if (to === capture) return answer(sharedAbi, data, { VERSION: 2 });
          if (to === oracle)
            return answer(oracleAbi, data, { getL1Fee: chain.quote, getL1FeeUpperBound: chain.quote, getOperatorFee: 0n });
          if (to === learning && chain.code.has(learning))
            return answer(learningResultsV5Abi as unknown as Abi, data, chain.getters.learning);
          if (to === dance && chain.code.has(dance))
            return answer(danceVerdictsAbi as unknown as Abi, data, chain.getters.dance);
          throw new Error("unexpected simulated call");
        }
        case "eth_sendRawTransaction": {
          chain.sent.push(first);
          chain.nonce.pending++;
          if (chain.loseReply) throw new Error("socket closed by https://rpc.example/private");
          return keccak256(first);
        }
        case "eth_getTransactionReceipt": {
          const row = chain.mined.get(first);
          return row
            ? {
                transactionHash: first, from: sender, to: CANONICAL_CREATE2_FACTORY, status: quantity(row.status),
                blockNumber: quantity(row.block), blockHash: blockHash(row.block),
                transactionIndex: quantity(minedIn(row.block).indexOf(first)), gasUsed: quantity(4_000_000), effectiveGasPrice: quantity(row.price),
              }
            : null;
        }
        case "eth_getTransactionByHash": {
          const row = chain.mined.get(first), raw = row?.raw ?? chain.sent.find((sent) => keccak256(sent) === first);
          if (!raw) return null;
          const tx = parseTransaction(raw);
          return {
            hash: first, from: sender, to: tx.to, input: tx.data, nonce: quantity(tx.nonce ?? 0), value: "0x0",
            chainId: quantity(tx.chainId!), type: "0x2", gas: quantity(tx.gas!), maxFeePerGas: quantity(tx.maxFeePerGas!),
            maxPriorityFeePerGas: quantity(tx.maxPriorityFeePerGas ?? 0n),
            blockHash: row ? blockHash(row.block) : null, blockNumber: row ? quantity(row.block) : null,
            transactionIndex: row ? quantity(minedIn(row.block).indexOf(first)) : null,
          };
        }
        default: throw new Error("unexpected simulated method");
      }
    },
  };

  /** The real signer code over a fake secret store that holds one generated key. */
  const signer = {
    opens: 0,
    calls: 0,
    requests: [] as unknown[],
    secret: async (): Promise<string> => privateKey,
    before: undefined as (() => void) | undefined,
    replace: undefined as LaunchSigner["signTransaction"] | undefined,
  };
  const openStore = launchSigner(async (site) => {
    signer.opens++;
    return async (locator) => {
      signer.requests.push({ site, ...locator });
      return signer.secret();
    };
  });
  const openSigner: OpenLaunchSigner = async (request) => {
    const real = await openStore(request);
    return {
      address: real.address,
      async signTransaction(tx) {
        signer.calls++;
        signer.before?.();
        return (signer.replace ?? real.signTransaction)(tx);
      },
    };
  };

  const hashes = {
    learning: learningHash, dance: keccak256(danceRuntime(100n)), directory: directoryHash, posts: postsHash, capture: captureHash,
  };
  const save = async (name: string, value: unknown) => {
    const file = await createJSON(root, name, value);
    return [join(root, file.relativePath), file.sha256] as const;
  };
  return {
    root, stateDirectory, privateKey, sender, key, inputs, terms, plan, chain, rpc, signer, openStore, hashes, danceRuntime,
    addresses: { learning, dance, capture, directory, posts, implementation },
    ports: { rpc: () => rpc, openSigner, clock: () => chain.now },
    /** Writes the reviewed files and returns the arguments of each step. */
    async files(name = "reviewed") {
      const a = await save(`${name}-inputs`, inputs), p = await save(`${name}-plan`, plan);
      const step = async (step: Step) => {
        const t = await save(`${name}-terms-${step}`, terms[step]);
        return [
          "--step", step, "--inputs", a[0], "--inputs-sha256", a[1], "--terms", t[0], "--terms-sha256", t[1],
          "--plan", p[0], "--plan-sha256", p[1],
        ];
      };
      return { learning: await step("learning"), dance: await step("dance") };
    },
    /** Includes the last broadcast in a block that is not safe yet. */
    mine(step: Step, status: 0 | 1 = 1) {
      const raw = chain.sent.at(-1)!;
      chain.head++;
      chain.mined.set(keccak256(raw), { raw, status, block: chain.head, price: chain.baseFee });
      chain.nonce.latest++;
      if (!status) return;
      if (step === "learning") chain.newer.set(learning, learningRuntime);
      else {
        chain.newer.set(dance, danceRuntime(chain.head));
        hashes.dance = keccak256(danceRuntime(chain.head));
        chain.getters.dance.deploymentBlock = chain.head;
      }
    },
    settle() {
      chain.head++;
      chain.safe = chain.head;
      chain.nonce.safe = chain.nonce.latest;
      for (const [address, code] of chain.newer) chain.code.set(address, code);
      chain.newer.clear();
      chain.balance -= 4_000_000_000_000n;
    },
  };
}
/** Even-length hex, because a quantity such as 0x64 may otherwise have odd digits. */
const quantityBytes = (n: bigint) => {
  const digits = n.toString(16);
  return `0x${digits.length % 2 ? "0" : ""}${digits}` as Hex;
};
export type LaunchFixture = Awaited<ReturnType<typeof launchFixture>>;
export type StepFiles = Awaited<ReturnType<LaunchFixture["files"]>>;
