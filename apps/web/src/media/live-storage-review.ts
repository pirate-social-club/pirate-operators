import { remainingFrom } from "./live-site-time.ts";

interface Calls {
  payer: string; token: string; postage: string; owner: string; order: string;
  total: string; perChunk: string; approval: string; purchase: string;
}

export interface MountedFunding {
  method: string; network: string; amountDisplay: string; contractAddress: string;
  expiresAtMs: number; expiresInMs?: number; community: string;
  phase: string;
  review?: Omit<Calls, "postage"> & { community: string; depth: number; bucketDepth: number; immutable: boolean };
  transactions: {kind: string; href: string}[];
  approvalHash?: string;
}

const valid = (s: string | undefined, length: number) =>
  typeof s === "string" && new RegExp("^0x[0-9a-f]{" + length + "}$").test(s) && !/^0x0+$/.test(s);
const word = (v: string) => v.replace(/^0x/, "").padStart(64,"0");

// Recompute both calls from the displayed amount and the reserved terms.
// The public status has no calldata and never grants spending authority.
export function sponsorReview(f: MountedFunding) {
  if (f.method !== "contract" || f.network !== "Gnosis" || "paymentAddress" in f ||
      !valid(f.community,64) || !Number.isSafeInteger(f.expiresAtMs) || !Number.isFinite(new Date(f.expiresAtMs).getTime()) ||
      (f.expiresInMs !== undefined && (!Number.isSafeInteger(f.expiresInMs) || f.expiresInMs < 0)) ||
      f.contractAddress !== "0x45a1502382541cd610cc9068e88727426b696293" ||
      typeof f.amountDisplay !== "string" || !/^(0|[1-9][0-9]{0,61})\.[0-9]{16} xBZZ$/.test(f.amountDisplay) ||
      !/[1-9]/.test(f.amountDisplay) || !Array.isArray(f.transactions)) throw Error("invalid_order");

  const left = remainingFrom(f, f.expiresInMs, f.expiresAtMs);
  const phase = f.phase === "review" && left !== undefined && left <= 0 ? "expired" : f.phase;
  const view: { phase: string; deadline: string; requests?: Calls; purchaseHash?: string } = {
    phase, deadline: new Date(f.expiresAtMs).toLocaleString(),
  };
  const tx = /^https:\/\/gnosisscan\.io\/tx\/(0x[0-9a-f]{64})$/.exec(f.transactions[0]?.href ?? "")?.[1];
  if (f.transactions.length === 1 && f.transactions[0]?.kind === "purchase" && valid(tx,64)) view.purchaseHash = tx;
  const r = f.review;
  if (r && phase === "review") {
    if (r.token !== "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da" ||
        r.community !== f.community || ![r.owner,r.payer].every(s => valid(s,40)) ||
        r.owner === r.payer || !valid(r.order,64) || r.depth !== 21 || r.bucketDepth !== 16 ||
        r.immutable !== true || typeof r.perChunk !== "string" || !/^[1-9][0-9]{0,76}$/.test(r.perChunk) ||
        (BigInt(r.perChunk) << 21n).toString() !== r.total || BigInt(r.total) >= (1n << 256n) ||
        BigInt(f.amountDisplay.slice(0, -5).replace(".", "")).toString() !== r.total || f.transactions.length ||
        r.approval !== "0x095ea7b3" + word(f.contractAddress) + word(BigInt(r.total).toString(16)) ||
        r.purchase !== "0x5239af71" + word(r.owner) + word(BigInt(r.perChunk).toString(16)) +
          word("15") + word("10") + word(r.order) + word("1")) throw Error("changed_terms");
    const {payer,owner,order,token,total,perChunk,approval,purchase} = r;
    view.requests = {payer,owner,order,token,total,perChunk,approval,purchase,postage:f.contractAddress};
  }
  return {view};
}
