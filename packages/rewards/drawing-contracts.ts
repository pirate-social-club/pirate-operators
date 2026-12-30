import type { RewardOfferInput } from "./contracts.ts";

export interface DrawingIntent {
  programId: string;
  offerId: string;
  kind: "open" | "seal" | "miss";
  nonce: string;
  /** The calldata contains only the opening, the seal, or the missed marker. */
  commitment: string;
  /** Always required. They must hash to the opening commitment, so the time
   * bounds come from the drawing itself and never from the caller's word. */
  terms: Omit<RewardOfferInput, "purchaseHash">;
  /** The stored transaction, by hash, that this same call outbids. Set only
   * when outpriced says the network cannot include it at its own fee. */
  replaces?: string;
}
/**
 * Two steps, so the caller can store the exact bytes between them. `raw` is a
 * spendable signature and it belongs in the durable intent and in no response or
 * log. After any failed or lost submit, send the stored bytes again.
 */
export type DrawingSender = {
  /** Operator estimate only. Never reserves a nonce or opens the key file. */
  remainingDrawings?(): Promise<number>;
  /** Current balance and 3-step cost per drawing in wei. Never reserves a nonce or opens the key file. */
  drawingBudget?(): Promise<{ balance: bigint; unitCost: bigint }>;
  /** True while the base fee is above what these signed bytes can pay. Refuses
   * when it is above the highest fee this policy may pay as well. */
  outpriced?(input: { hash: string; raw: string }): Promise<boolean>;
  prepare(input: DrawingIntent): Promise<{ hash: string; raw: string }>;
  submit(input: { hash: string; raw: string }): Promise<void>;
};
