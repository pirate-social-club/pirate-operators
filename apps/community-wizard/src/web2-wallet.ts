import { hashJson, insist } from "../../../packages/community/common.ts";
import { isAddress, type Address, type Hex } from "viem";
import type { Web2Wallet } from "../../../deploy/linux/web2-operator-inputs.ts";
import { checkedCommunityActivationBatch } from "./web2-moss-window.ts";

interface MossReceipt {
  hash?: string;
  transactionHash?: string;
}
interface Moss {
  initialise(config: {
    network: "testnet";
    logging: "error";
    debug: false;
    handshakeTimeoutMs: 45000;
  }): Promise<unknown>;
  connect(request?: { address: Address }): Promise<{ status?: string; address?: string; network?: string }>;
  disconnect?(): Promise<{ status: string }>;
  signData(request: {
    data: unknown;
  }): Promise<{
    status: "success" | "cancelled" | "error";
    signature?: string;
    error?: string;
  }>;
  callContract?(
    request: Array<{ address: Address; data: Hex; value?: string }>,
  ): Promise<{
    status: "approved" | "cancelled" | "error";
    receipt?: MossReceipt;
    receipts?: MossReceipt[];
    error?: string;
  }>;
}
/** Same pinned application initialization and normal SDK transport. Tests may
 * supply the SDK boundary; product code has no global fixture wallet switch. */
export function createWeb2Wallet(
  load: () => Promise<Moss> = async () =>
    (await import("@megaeth-labs/wallet-sdk")).mega as unknown as Moss,
): Web2Wallet {
  async function open() {
    const mega = await load();
    await mega.initialise({
      network: "testnet",
      logging: "error",
      debug: false,
      handshakeTimeoutMs: 45000,
    });
    return mega;
  }
  /** MOSS remembers one account for each site and returns it without asking.
   * With `expected` it asks the owner instead when that is another account. */
  async function connect(ready?: Moss, expected?: Address) {
    const mega = ready ?? (await open());
    const account = await (expected ? mega.connect({ address: expected }) : mega.connect());
    insist(account.status !== "cancelled", "web2_wallet_connection_cancelled", 409);
    insist(account.address && isAddress(account.address), "web2_wallet_address_missing", 409);
    insist(account.network === "testnet", "web2_wallet_network_changed", 409);
    const address = account.address.toLowerCase() as Address;
    insist(!expected || address === expected, "web2_wallet_account_changed", 409);
    return {
      mega,
      address,
      network: "testnet" as const,
    };
  }
  return {
    async connect() {
      const { address, network } = await connect();
      return { address, network };
    },
    async connectAnother() {
      const mega = await open();
      insist(mega.disconnect, "web2_wallet_disconnect_failed", 409);
      const ended = await mega.disconnect();
      insist(ended.status === "disconnected", "web2_wallet_disconnect_failed", 409);
      const { address, network } = await connect(mega);
      return { address, network };
    },
    async signTypedData(request) {
      try {
        const frozen = structuredClone(request),
          wire = (v: unknown) =>
            JSON.parse(
              JSON.stringify(v, (_k, x) =>
                typeof x === "bigint" ? String(x) : x,
              ),
            );
        insist(
          hashJson(wire(frozen.data)) === frozen.requestDigest,
          "web2_wallet_request_changed",
          409,
        );
        const before = await connect(undefined, frozen.expectedController.toLowerCase() as Address);
        const result = await before.mega.signData({ data: frozen.data });
        // First what MOSS said. A failure can also sign the account out.
        if (result.status === "cancelled") return { status: "cancelled" };
        if (result.status !== "success")
          return { status: "error", code: "web2_wallet_signing_unavailable" };
        const after = await before.mega.connect();
        insist(
          after.address?.toLowerCase() === before.address &&
            after.network === "testnet",
          "web2_wallet_account_changed",
          409,
        );
        insist(
          typeof result.signature === "string" &&
            /^0x(?:[a-fA-F0-9]{2}){1,16384}(?![\s\S])/.test(result.signature),
          "web2_wallet_signature_invalid",
        );
        return {
          status: "success",
          signature: result.signature as `0x${string}`,
        };
      } catch (error) {
        return {
          status: "error",
          code:
            error instanceof Error && error.message.startsWith("web2_wallet_")
              ? error.message
              : "web2_wallet_unavailable",
        };
      }
    },
    async sendActivationBatch(request) {
      try {
        const frozen = structuredClone(request);
        const expectedController =
          frozen.expectedController.toLowerCase() as Address;
        insist(
          hashJson(frozen.data) === frozen.requestDigest,
          "web2_wallet_request_changed",
          409,
        );
        const batch = checkedCommunityActivationBatch(
          frozen.data,
          expectedController,
        );
        const before = await connect(undefined, expectedController);
        insist(
          typeof before.mega.callContract === "function",
          "web2_wallet_call_contract_unavailable",
          503,
        );
        const result = await before.mega.callContract(
          batch.calls.map((c) => ({
            address: c.address,
            data: c.data,
            value: "0",
          })),
        );
        if (result.status === "cancelled") return { status: "cancelled" };
        if (result.status !== "approved")
          return { status: "error", code: "web2_wallet_signing_unavailable" };
        const after = await before.mega.connect();
        insist(
          after.address?.toLowerCase() === before.address &&
            after.network === "testnet",
          "web2_wallet_account_changed",
          409,
        );
        const rawHash =
          result.receipt?.transactionHash ??
          result.receipt?.hash ??
          result.receipts?.[0]?.transactionHash ??
          result.receipts?.[0]?.hash;
        insist(
          typeof rawHash === "string" &&
            /^0x[0-9a-fA-F]{64}$/.test(rawHash) &&
            !/^0x0+$/.test(rawHash),
          "web2_wallet_transaction_hash_invalid",
        );
        return {
          status: "success",
          transactionHash: rawHash.toLowerCase() as Hex,
        };
      } catch (error) {
        return {
          status: "error",
          code:
            error instanceof Error && error.message.startsWith("web2_wallet_")
              ? error.message
              : "web2_wallet_unavailable",
        };
      }
    },
  };
}
