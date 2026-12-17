// Disposable staging controller for Wizard rehearsals. It deploys
// contracts/testnet/StagingControllerAccount.sol with an ordinary transaction
// and presents the deployed contract as a viem account: the account's address
// is the contract, and every signature it produces is the owner key's
// signature over the contract's EIP-712 wrapper, which the shipped ERC-6492 and
// ERC-1271 verifiers check against the contract code. The key alone is never
// the controller. A batch is signed by the owner key and relayed by a sponsor
// in one transaction. Keys stay in the caller's memory; this module stores and
// prints none of them.
//
// Chain policy: every domain, signature and transaction helper refuses chains
// other than MegaETH testnet 6343 and Anvil 31337. Transactions are submitted
// only through loopback RPC endpoints, so this module has no public send path;
// public 6343 is read-only through eth_call in staging-controller-rehearsal.ts.
// A read against a public endpoint refuses well-known local fixture owners.
import {
  hashMessage,
  hashTypedData,
  numberToHex,
  parseAbi,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { mnemonicToAccount, privateKeyToAccount, toAccount } from "viem/accounts";

export const stagingControllerAbi = parseAbi([
  "constructor(address key)",
  "function owner() view returns (address)",
  "function nonce() view returns (uint256)",
  "function domainSeparator() view returns (bytes32)",
  "function signatureDigest(bytes32 digest) view returns (bytes32)",
  "function batchDigest((address target, bytes data)[] calls, uint256 expectedNonce, uint256 deadline) view returns (bytes32)",
  "function executeBatch((address target, bytes data)[] calls, uint256 deadline, bytes signature)",
  "function isValidSignature(bytes32 digest, bytes signature) view returns (bytes4)",
  "event BatchExecuted(uint256 indexed batchNonce, bytes32 indexed digest)",
  "error ZeroOwner()",
  "error ChainRefused()",
  "error BatchExpired()",
  "error InvalidSignature()",
  "error TargetWithoutCode(uint256 index)",
]);

export interface StagingCall {
  target: Address;
  data: Hex;
}
/** The owner key: any viem local account, kept by the caller. */
export type StagingControllerKey = Pick<LocalAccount, "address" | "signTypedData">;

const lower = (value: Address) => value.toLowerCase() as Address;

export const STAGING_CHAIN_IDS: readonly number[] = [6343, 31337];
export function assertStagingChain(chainId: number) {
  if (!STAGING_CHAIN_IDS.includes(chainId)) throw new Error("staging_controller_chain_refused");
}

/** True only for an HTTP(S) or WebSocket URL whose host is the loopback interface. */
export function isLoopbackRpc(url: unknown) {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return ["http:", "https:", "ws:", "wss:"].includes(parsed.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}
export const rpcUrlOf = (client: { transport: unknown }) => (client.transport as { url?: unknown }).url;

/** A read endpoint is an HTTPS URL, or plain HTTP only on loopback, with no
 * credentials, query, fragment or surrounding whitespace. Returns the URL unchanged. */
export function checkedReadRpc(url: unknown): string {
  let parsed: URL | undefined;
  try {
    parsed = typeof url === "string" && url.trim() === url && url.length <= 2048 ? new URL(url) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash ||
    !(parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopbackRpc(url))))
    throw new Error("staging_controller_rpc_invalid");
  return url as string;
}

/** Refuses a transaction path unless every client talks to a loopback RPC. */
export function assertLoopbackSubmission(...clients: { transport: unknown }[]) {
  if (!clients.length || !clients.every((c) => isLoopbackRpc(rpcUrlOf(c))))
    throw new Error("staging_controller_submission_not_loopback");
}

let fixtureOwners: Set<string> | undefined;
/** Public Anvil and Hardhat development accounts and small-integer test keys. */
function publicFixtureOwners() {
  if (fixtureOwners) return fixtureOwners;
  const phrase = ["test", "test", "test", "test", "test", "test", "test", "test", "test", "test", "test", "junk"].join(" ");
  fixtureOwners = new Set([
    ...Array.from({ length: 10 }, (_, i) => mnemonicToAccount(phrase, { addressIndex: i }).address),
    ...Array.from({ length: 16 }, (_, i) => privateKeyToAccount(numberToHex(i + 1, { size: 32 })).address),
  ].map((a) => a.toLowerCase()));
  return fixtureOwners;
}
/** A public endpoint never sees a well-known fixture owner. */
export function assertPublicReadOwner(rpcUrl: unknown, owner: Address) {
  if (!isLoopbackRpc(rpcUrl) && publicFixtureOwners().has(owner.toLowerCase()))
    throw new Error("staging_controller_fixture_owner_refused");
}

const domain = (chainId: number, controller: Address) => {
  assertStagingChain(chainId);
  return { name: "Pirate Staging Controller", version: "1", chainId, verifyingContract: controller } as const;
};

/** The typed data the owner key signs so the contract accepts `digest` under ERC-1271. */
export function wrappedSignatureData(chainId: number, controller: Address, digest: Hex) {
  return {
    domain: domain(chainId, controller),
    types: { StagingControllerSignature: [{ name: "digest", type: "bytes32" }] },
    primaryType: "StagingControllerSignature",
    message: { digest },
  } as const;
}

/** The typed data the owner key signs to authorize one batch. */
export function stagingBatchData(input: {
  chainId: number;
  controller: Address;
  calls: readonly StagingCall[];
  nonce: bigint;
  deadline: bigint;
}) {
  return {
    domain: domain(input.chainId, input.controller),
    types: {
      StagingControllerBatch: [
        { name: "calls", type: "Call[]" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
      Call: [
        { name: "target", type: "address" },
        { name: "data", type: "bytes" },
      ],
    },
    primaryType: "StagingControllerBatch",
    message: {
      calls: input.calls.map((c) => ({ target: c.target, data: c.data })),
      nonce: input.nonce,
      deadline: input.deadline,
    },
  } as const;
}

/** The deployed contract as a signing account. It cannot sign transactions. */
export function stagingControllerAccount(key: StagingControllerKey, controller: Address, chainId: number): LocalAccount {
  assertStagingChain(chainId);
  const wrap = (digest: Hex) => key.signTypedData(wrappedSignatureData(chainId, controller, digest));
  return toAccount({
    address: lower(controller),
    sign: ({ hash }) => wrap(hash),
    signMessage: ({ message }) => wrap(hashMessage(message)),
    signTypedData: (data) => wrap(hashTypedData(data)),
    signTransaction: async () => {
      throw new Error("staging_controller_cannot_sign_transactions");
    },
  });
}

/** Loopback endpoints first, before any request; then one allowed chain on both clients. */
async function loopbackChain(client: PublicClient, wallet: WalletClient) {
  assertLoopbackSubmission(wallet, client);
  if (!wallet.account || !wallet.chain) throw new Error("staging_controller_sponsor_unconfigured");
  assertStagingChain(wallet.chain.id);
  const chainId = await client.getChainId();
  if (chainId !== wallet.chain.id) throw new Error("staging_controller_chain_mismatch");
  // Preserve the testnet zero tip even when the local RPC suggests a higher tip than its fee cap.
  return { sponsor: { account: wallet.account, chain: wallet.chain, maxPriorityFeePerGas: 0n }, chainId };
}

/** Local integration only: deploys through a loopback sponsor. */
export async function deployStagingController(input: {
  wallet: WalletClient;
  client: PublicClient;
  bytecode: Hex;
  key: StagingControllerKey;
}) {
  const { sponsor, chainId } = await loopbackChain(input.client, input.wallet);
  const transactionHash = await input.wallet.deployContract({
    ...sponsor,
    abi: stagingControllerAbi,
    bytecode: input.bytecode,
    args: [input.key.address],
  });
  const receipt = await input.client.waitForTransactionReceipt({ hash: transactionHash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("staging_controller_deployment_failed");
  const address = lower(receipt.contractAddress);
  const owner = await input.client.readContract({
    address,
    abi: stagingControllerAbi,
    functionName: "owner",
    blockNumber: receipt.blockNumber,
  });
  if (lower(owner) !== lower(input.key.address)) throw new Error("staging_controller_owner_mismatch");
  return {
    address,
    owner: lower(owner),
    transactionHash,
    blockNumber: receipt.blockNumber,
    account: stagingControllerAccount(input.key, address, chainId),
  };
}

export async function signStagingBatch(input: {
  key: StagingControllerKey;
  chainId: number;
  controller: Address;
  calls: readonly StagingCall[];
  nonce: bigint;
  deadline: bigint;
}): Promise<Hex> {
  return input.key.signTypedData(stagingBatchData(input));
}

/** Local integration only: signs `calls` for the controller's current nonce
 * and relays them as one transaction from a loopback sponsor. A fixed `gas`
 * skips estimation so a refused batch is still included and its receipt shows
 * the revert. */
export async function sendStagingBatch(input: {
  client: PublicClient;
  sponsor: WalletClient;
  key: StagingControllerKey;
  controller: Address;
  calls: readonly StagingCall[];
  deadline: bigint;
  gas?: bigint;
}): Promise<{ nonce: bigint; signature: Hex; receipt: TransactionReceipt }> {
  const { sponsor, chainId } = await loopbackChain(input.client, input.sponsor);
  const nonce = await input.client.readContract({
    address: input.controller,
    abi: stagingControllerAbi,
    functionName: "nonce",
  });
  const signature = await signStagingBatch({ ...input, chainId, nonce });
  const hash = await input.sponsor.writeContract({
    ...sponsor,
    address: input.controller,
    abi: stagingControllerAbi,
    functionName: "executeBatch",
    args: [input.calls.map((c) => ({ target: c.target, data: c.data })), input.deadline, signature],
    ...(input.gas === undefined ? {} : { gas: input.gas }),
  });
  return { nonce, signature, receipt: await input.client.waitForTransactionReceipt({ hash }) };
}
