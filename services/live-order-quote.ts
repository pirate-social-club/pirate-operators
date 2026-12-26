import { toFunctionSelector, toHex } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import { quotedBlocks } from "./community-live-receipt.ts";
import type { LiveOrderQuote } from "./community-live-evidence.ts";

export type QuoteRpc = (
  method: "eth_chainId" | "eth_getBlockByNumber" | "eth_call" | "eth_getCode",
  params: readonly unknown[],
) => Promise<unknown>;

// Both providers agree on a valid contract that is between two steps of its own
// upkeep. Nothing was quoted or saved, so the same request can be made again.
// Every other refusal stays "invalid_live_quote" and is never worth a wait.
export class LiveQuoteSettling extends CommunityError {
  constructor() {
    super("live_quote_settling", 503, { waitingFor: "price_update" });
  }
}

// Both providers agree that the payer address holds bytecode on Gnosis (such as
// EIP-7702 smart-account delegation). Nothing was quoted or saved, so the payer
// can switch smart-account mode off or choose another wallet without holding
// the host for ten minutes.
export class LivePayerSmartAccount extends CommunityError {
  constructor() {
    super("live_payer_smart_account", 409);
  }
}

const stamp = "0x45a1502382541cd610cc9068e88727426b696293";
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const oracle = "0x47eef336e7fe5bed98499a4696bce8f28c1b0a8b";
const blocks = quotedBlocks;
// Leave at least seven and a half days at the current rate on a repeat
// checkout. New orders still buy eight days. Both readers must confirm that
// this lower bound also meets the contract's minimum to create a batch.
export const minimumCheckoutBlocks = 129600n;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("invalid_live_quote");
}

function quantity(value: unknown) {
  check(typeof value === "string" && /^0x[1-9a-f][0-9a-f]{0,13}$/.test(value));
  const n = Number(value);
  check(Number.isSafeInteger(n));
  return n;
}

async function header(rpc: QuoteRpc, tag: string) {
  const value = await rpc("eth_getBlockByNumber", [tag, false]);
  check(value && typeof value === "object" && !Array.isArray(value));
  const { number, hash, timestamp } = value as Record<string, unknown>;
  check(!("chainId" in value) || value.chainId === "0x64");
  check(typeof hash === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(hash));
  const height = quantity(number);
  const at = quantity(timestamp) * 1000;
  check(Number.isSafeInteger(at) && (tag === "latest" || number === tag));
  return { height, hash, at };
}

function same(a: Awaited<ReturnType<typeof header>>, b: typeof a) {
  check(a.height === b.height && a.hash === b.hash && a.at === b.at);
}

function fresh(at: number, observed: number) {
  check(Number.isSafeInteger(at) && observed <= at && at - observed <= 60_000);
}

async function terms(rpc: QuoteRpc, tag: string, payer: string) {
  async function call(to: string, signature: string) {
    const data = toFunctionSelector(signature);
    const result = await rpc("eth_call", [{ to, data }, tag]);
    check(typeof result === "string" && /^0x[0-9a-f]{64}$/.test(result));
    return BigInt(result);
  }
  const [asset, decimals, target, paused, stopped, expired, price, current, minimum, floor, bucket, rawCode] =
    await Promise.all([
      call(stamp, "bzzToken()"),
      call(token, "decimals()"),
      call(oracle, "postageStamp()"),
      call(stamp, "paused()"),
      call(oracle, "isPaused()"),
      call(stamp, "expiredBatchesExist()"),
      call(stamp, "lastPrice()"),
      call(oracle, "currentPrice()"),
      call(stamp, "minimumValidityBlocks()"),
      call(stamp, "minimumInitialBalancePerChunk()"),
      call(stamp, "minimumBucketDepth()"),
      rpc("eth_getCode", [payer, tag]),
    ]);
  check(asset === BigInt(token) && decimals === 16n && target === BigInt(stamp));
  check(paused === 0n && stopped === 0n && expired <= 1n);
  check(price > 0n && current > 0n && minimum > 0n && minimum <= minimumCheckoutBlocks);
  check(floor === minimum * price && bucket <= 16n);
  check(typeof rawCode === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(rawCode));
  return { expired, price, current, minimum, bucket, code: rawCode.toLowerCase() };
}

export function liveOrderQuote(rpcs: readonly [QuoteRpc, QuoteRpc], now = Date.now): LiveOrderQuote {
  const [left, right] = rpcs;
  return async (scope) => {
    try {
      check(left !== right);
      check(typeof scope?.payer === "string" && /^0x[0-9a-f]{40}$/i.test(scope.payer));
      const payer = scope.payer.toLowerCase();
      check(payer !== "0x" + "0".repeat(40));
      const both = <T>(read: (rpc: QuoteRpc) => Promise<T>) => Promise.all([read(left), read(right)] as const);
      const chain = async (rpc: QuoteRpc) => check((await rpc("eth_chainId", [])) === "0x64");
      await both(chain);

      // Only price discovery uses recent heads. Receipt verification still
      // requires finalized inclusion. Bind the numbered reads to the lower head.
      const [leftHead, rightHead] = await both((rpc) => header(rpc, "latest"));
      const [pin, peer] =
        leftHead.height <= rightHead.height
          ? ([leftHead, rightHead] as const)
          : ([rightHead, leftHead] as const);
      if (pin.height === peer.height) same(pin, peer);
      else check(pin.at < peer.at && pin.hash !== peer.hash);
      const started = now();
      fresh(started, pin.at);
      fresh(started, peer.at);
      const tag = "0x" + pin.height.toString(16);
      const confirm = async (rpc: QuoteRpc) => same(pin, await header(rpc, tag));
      await both(confirm);
      const [a, b] = await both((rpc) => terms(rpc, tag, payer));
      check(a.price === b.price && a.minimum === b.minimum && a.bucket === b.bucket);
      check(a.expired === b.expired && a.current === b.current && a.code === b.code);
      await both(confirm);
      await both(chain);

      const at = now();
      check(at >= started);
      fresh(at, pin.at);
      fresh(at, peer.at);
      if (a.code !== "0x") throw new LivePayerSmartAccount();
      // createBatch clears expired batches. Keep agreement on the pinned state
      // and let the payer estimate the full cost of that call before signing.
      if (a.price !== a.current) throw new LiveQuoteSettling();
      const expiresAtMs = pin.at + 600_000;
      const first = pin.height + 1,
        last = pin.height + 2048;
      check(Number.isSafeInteger(last) && Number.isSafeInteger(expiresAtMs) && expiresAtMs > at);
      const perChunk = a.price * blocks;
      check(perChunk * 2n ** 21n < 2n ** 256n);
      const order = toHex(crypto.getRandomValues(new Uint8Array(32)));
      check(order !== "0x" + "0".repeat(64));
      return {
        chainId: 100,
        order,
        first,
        last,
        observedAtMs: pin.at,
        expiresAtMs,
        pricePerBlock: String(a.price),
        perChunk: String(perChunk),
      };
    } catch (error) {
      if (error instanceof LiveQuoteSettling || error instanceof LivePayerSmartAccount) throw error;
      throw new Error("invalid_live_quote");
    }
  };
}
