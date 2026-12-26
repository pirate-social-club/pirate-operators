/** Server-only input. The caller must independently verify the canonical
 * purchase, reservation and local issuer on every read. No HTTP evidence. */
import type { Order } from "./community-live-receipt.ts";
import { paidWriterRecord } from "./community-live-writer.ts";
import { keccak256, toHex } from "viem";
import { CommunityError, hashJson } from "../packages/community/common.ts";

interface Binding {
  communityId: string;
  setupId: string;
  accountId: string;
  hostWallet: string;
}
interface Purchase {
  chainId: number;
  finalized: boolean;
  community: string;
  setup: string;
  accountId: string;
  hostWallet: string;
  owner: string;
  payer: string;
  order: string;
  total: string;
  tx: string;
  batch: string;
  verifiedAt: number;
  observedAt: number;
  fundedUntilMs: number;
}
/** A fresh reading that a finalized order can no longer carry a replay. */
export interface LiveOrderShortfall {
  batch: string;
  minimumSeconds: number;
  remainingSeconds: number;
  observedAtMs: number;
}
export type LiveConfirmation =
  | { phase: "waiting" | "expired" }
  | { phase: "confirming" | "preparing" | "ready"; tx: string; validUntilMs: number; fundedUntilMs?: number; short?: LiveOrderShortfall };

export interface LiveStartAdmission {
  canOffer?(binding: Readonly<Binding>, order: Readonly<Order>): Promise<boolean>;
  confirm?(binding: Readonly<Binding>, order: string, actor: string, accountId: string): Promise<LiveConfirmation | null>;
  /** Which of these orders both providers know to be unpaid, asked all at once.
   * An order that is missing from the answer is unknown and needs confirm. */
  unpaid?(orders: readonly Pick<Order, "order" | "payer">[]): Promise<ReadonlySet<string>>;
  /** True only when both providers agree at a finalized block that `payer`'s
   * transaction `nonce` has passed and the contract holds no batch for `order`. */
  noncePassed?(payment: Readonly<Pick<Order, "order" | "payer"> & { nonce: bigint }>): Promise<boolean>;
  readonly owner: string;
  read(binding: Readonly<Binding>): Promise<Purchase | null>;
}

const fixed = (s: string, digits: number) => typeof s === "string" &&
  new RegExp("^0x[0-9a-f]{" + digits + "}$").test(s) && !/^0x0+$/.test(s);

export async function checkedPurchase(port: LiveStartAdmission, binding: Binding, clock: () => number) {
  try {
    const p = await port.read({ ...binding });
    const now = clock();
    const fresh = (at: number) => Number.isSafeInteger(at) && at <= now && now - at <= 60_000;
    if (p && p.chainId === 100 && p.finalized === true && p.community === binding.communityId &&
        p.setup === keccak256(toHex(JSON.stringify([binding.communityId, binding.setupId]))) &&
        p.accountId === binding.accountId && p.hostWallet === binding.hostWallet &&
        fixed(p.owner,40) && p.owner === port.owner && p.owner !== p.hostWallet &&
        fixed(p.payer,40) && p.payer !== p.owner && fixed(p.order,64) && fixed(p.tx,64) &&
        fixed(p.batch,64) &&
        p.batch === keccak256(`0x${p.payer.slice(2).padStart(64,"0")}${p.order.slice(2)}`) &&
        typeof p.total === "string" && /^[1-9][0-9]{0,77}$/.test(p.total) &&
        Number.isSafeInteger(now) && fresh(p.verifiedAt) && fresh(p.observedAt) &&
        Number.isSafeInteger(p.fundedUntilMs) && p.fundedUntilMs > now) {
      const { order, tx, batch, owner, payer, total } = p;
      // Store only stable identifiers. Observation times change on every retry.
      const claim = { order: hashJson(order), tx: hashJson(tx), batch: hashJson(batch),
        binding: hashJson({ ...binding, order, tx, batch, owner, payer, total }) };
      // The existing conditional broadcast insert persists this private record
      // atomically. Keep the original digests for duplicate and retry checks.
      return { ...claim, writer: paidWriterRecord(binding, owner, batch, claim) };
    }
  } catch {
    // Do not expose a provider response or fall back to an unpaid start.
  }
  throw new CommunityError("live_purchase_required", 409);
}

export type PurchaseBinding = Awaited<ReturnType<typeof checkedPurchase>>;
