/** Approval 4 as the wallet answered it, kept in this tab until the server has
 * recorded it. A lost request must not lose the transaction, or the owner would
 * be asked for a second one. Only its public hash is kept. */
import type { Hex } from "viem";

const KEY = "pirate.web2-activation-sent";

export interface SentActivation {
  transactionHash: Hex;
  requestDigest: Hex;
}

const hash = (value: unknown): value is Hex => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value);

export function sentActivation(): SentActivation | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as Partial<SentActivation> | null;
    return hash(value?.transactionHash) && hash(value.requestDigest)
      ? { transactionHash: value.transactionHash, requestDigest: value.requestDigest }
      : null;
  } catch {
    return null;
  }
}

export function keepSentActivation(sent: SentActivation | null) {
  if (sent) sessionStorage.setItem(KEY, JSON.stringify(sent));
  else sessionStorage.removeItem(KEY);
}

const ASKED_KEY = "pirate.web2-activation-asked";

/** Kept from before MOSS opens until its answer is known, so that a reload
 * looks on the chain for as long. `until` is when that look ends. */
export function keepAskedActivation(asked: { requestDigest: Hex; until?: number } | null) {
  try {
    if (asked) sessionStorage.setItem(ASKED_KEY, JSON.stringify(asked));
    else sessionStorage.removeItem(ASKED_KEY);
  } catch {
    // Without storage a reload looks once.
  }
}

/** When the look for this request ends, or null when none is due. */
export function askedActivationUntil(requestDigest: Hex, lookMs: number): number | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(ASKED_KEY) ?? "null") as { requestDigest?: unknown; until?: unknown } | null;
    if (value?.requestDigest !== requestDigest) return null;
    const longest = Date.now() + lookMs;
    return typeof value.until === "number" ? Math.min(value.until, longest) : longest;
  } catch {
    return null;
  }
}
