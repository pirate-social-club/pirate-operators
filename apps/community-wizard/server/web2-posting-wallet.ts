/** The wallet that pays the network fee of every post, for the live page. When
 * it is empty, songs and videos wait and only this row tells the owner. The
 * chain and the site's tables are read at most once a minute. */
import type { Address, Hex } from "viem";
import { MAXIMUM_POST_GAS_PRICE } from "../../../packages/community/post-limits.ts";

/** Two songs and a video used 377,648 to 378,053 gas each on the test network
 * (2026-12-23). The site set their gas limits at 463,174 to 463,668, and waits
 * while the wallet cannot pay the whole limit. */
const POST_USES = 378_000n;
const POST_NEEDS = 463_668n;
/** Videos and Dance results are paid from the same wallet. */
export const LOW_POSTS = 100;
const READ_EVERY_MS = 60_000;
/** The page never waits longer than this for a slow network. */
const READ_LIMIT_MS = 5_000;

export interface Web2PostingWalletView {
  address: Address;
  network: string;
  /** Absent when the last read failed. Unknown is never shown as empty. */
  balance?: {
    posts: number;
    low: boolean;
    /** Songs and videos. Absent when they could not be counted, or when posts can be paid. */
    waitingSongs?: number;
  };
  /** The network asks for more than the site pays, so no post goes out. */
  feesTooHigh?: true;
}

/** Songs and videos of one community that wait, by what they wait for. */
export interface WaitingSongs {
  funds: number;
  fees: number;
}

export interface PostingWalletChain {
  getBalance(input: { address: Address }): Promise<bigint>;
  getGasPrice(): Promise<bigint>;
}

export function createPostingWallet(input: {
  chain: PostingWalletChain;
  chainId: number;
  waitingSongs?(communityId: Hex): Promise<WaitingSongs>;
  now?: () => number;
  limitMs?: number;
}) {
  const now = input.now ?? Date.now;
  let view: Web2PostingWalletView | null = null;
  let readAt: number | null = null;
  let reading: Promise<void> | undefined;

  // The count copies the site's tables, so there is never more than one.
  let counting: Promise<WaitingSongs | undefined> | undefined;

  function count(communityId: Hex) {
    return (counting ??= Promise.resolve(input.waitingSongs?.(communityId))
      .catch(() => undefined)
      .finally(() => {
        counting = undefined;
      }));
  }

  async function read(address: Address, communityId: Hex) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), input.limitMs ?? READ_LIMIT_MS);
    });
    const funds = await Promise.race([
      Promise.all([input.chain.getBalance({ address }), input.chain.getGasPrice()]).catch(() => undefined),
      late,
    ]);
    const next: Web2PostingWalletView = {
      address,
      network: input.chainId === 6343 ? "MegaETH testnet" : `Chain ${input.chainId}`,
    };
    view = next;
    if (funds && funds[1] > 0n) {
      const [wei, gasPrice] = funds;
      const spare = wei - POST_NEEDS * gasPrice;
      const left = spare < 0n ? 0n : spare / (POST_USES * gasPrice) + 1n;
      const posts = left > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(left);
      const low = posts < LOW_POSTS;
      view = {
        ...next,
        balance: { posts, low },
        ...(gasPrice > MAXIMUM_POST_GAS_PRICE ? { feesTooHigh: true as const } : {}),
      };
      if (low || view.feesTooHigh) {
        const shown = view;
        // A slow count comes later. What is known shows now.
        const counted = count(communityId).then((songs) => {
          if (view !== shown || !songs) return;
          // Songs that found the wallet empty wait for the lower price as well.
          const waitingSongs = songs.funds + (shown.feesTooHigh ? songs.fees : 0);
          view = { ...shown, balance: { posts, low, waitingSongs } };
        });
        await Promise.race([counted, late]);
      }
    }
    clearTimeout(timer);
  }

  return {
    snapshot: () => view,
    async refresh(address: Address, communityId: Hex): Promise<void> {
      if (!reading && (readAt === null || now() - readAt >= READ_EVERY_MS || view?.address !== address)) {
        readAt = now();
        reading = read(address, communityId).finally(() => {
          reading = undefined;
        });
      }
      await reading;
    },
  };
}
