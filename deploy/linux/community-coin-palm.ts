// Host-side controller and site-socket handlers for coin palm verification
// (separate from Rewards). Talks to Very on the host side so installed sites
// without Rewards need no changes to workerd egress or signed graphs.
import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  CommunityError,
  exact,
  insist,
} from "../../packages/community/common.ts";
import {
  CoinPalmBook,
  DEFAULT_COIN_VERY_APP_ID,
} from "../../packages/community-coin/palm.ts";
import type { RewardVerificationProvider } from "../../packages/rewards/contracts.ts";
import type { VeryEndpoints } from "../../packages/rewards/very-transport.ts";
import type { CoinProgramPort } from "./community-coin-port.ts";
import type { CoinStorageHandle } from "./community-coin-storage.ts";

const LOWER_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
const INTENT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function requireMember(value: unknown): Address {
  if (
    typeof value !== "string" ||
    !LOWER_ADDRESS_RE.test(value) ||
    value === zeroAddress
  ) {
    throw new CommunityError("member_invalid", 400);
  }
  return value as Address;
}

function normalizeAddress(value: unknown, code = "address_invalid"): Address {
  if (typeof value !== "string" || !isAddress(value)) {
    throw new CommunityError(code, 400);
  }
  const lower = value.toLowerCase() as Address;
  if (lower === zeroAddress) throw new CommunityError(code, 400);
  return lower;
}

export interface CoinPalmSession {
  storage: CoinStorageHandle;
  program: CoinProgramPort;
}

export interface CoinPalmControllerInputs {
  readonly chainId: number;
  readonly communityId: Hex;
  readonly clock: () => number;
  readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly existingSession: () => Promise<CoinPalmSession | null>;
  readonly veryAppId?: string;
  readonly veryProvider?: RewardVerificationProvider;
  readonly veryEndpoints?: VeryEndpoints;
  readonly veryFetch?: typeof fetch;
  readonly pollPauseMs?: number;
}

export interface CoinPalmController {
  handleSitePost(
    pathname: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  stop(): void;
}

export function createCoinPalmController(
  input: CoinPalmControllerInputs,
): CoinPalmController {
  const communityId = input.communityId.toLowerCase() as Hex;
  let cached: { db: CoinStorageHandle["db"]; book: CoinPalmBook } | null = null;

  function openBook(storage: CoinStorageHandle): CoinPalmBook {
    if (cached && cached.db === storage.db) return cached.book;
    const book = new CoinPalmBook(storage.db, {
      chainId: input.chainId,
      communityId,
      veryAppId: input.veryAppId ?? DEFAULT_COIN_VERY_APP_ID,
      ...(input.veryProvider ? { provider: input.veryProvider } : {}),
      ...(input.veryEndpoints ? { veryEndpoints: input.veryEndpoints } : {}),
      ...(input.veryFetch ? { veryFetch: input.veryFetch } : {}),
      nowMs: () => input.clock() * 1000,
      ...(input.pollPauseMs !== undefined
        ? { pollPauseMs: input.pollPauseMs }
        : {}),
    });
    cached = { db: storage.db, book };
    return book;
  }

  async function requireLiveSession(): Promise<CoinPalmSession> {
    const session = await input.existingSession();
    if (!session || session.program.coin()?.state !== "live") {
      throw new CommunityError("coin_not_live", 409);
    }
    return session;
  }

  return {
    async handleSitePost(pathname, body) {
      if (pathname === "/v1/coin-palm/intents") {
        exact(body, ["communityId", "member", "wallet"]);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);

        // Verify live coin and open book inside queue before any Very call.
        const { book, program } = await input.enqueue(async () => {
          const session = await requireLiveSession();
          return {
            book: openBook(session.storage),
            program: session.program,
          };
        });

        const result = await book.openIntent(
          { member, wallet },
          {
            checkedWallet: (m) => program.checkedWallet(m),
            serialize: (fn) => input.enqueue(async () => await fn()),
          },
        );
        return result as unknown as Record<string, unknown>;
      }

      if (pathname === "/v1/coin-palm/intents/read") {
        exact(body, ["communityId", "member", "wallet", "intentId", "poll"]);
        const member = requireMember(body.member);
        const wallet = normalizeAddress(body.wallet);
        insist(
          typeof body.intentId === "string" && INTENT_ID_RE.test(body.intentId),
          "coin_palm_intent_not_found",
          404,
        );
        insist(typeof body.poll === "boolean", "invalid_json", 400);

        const { book, program } = await input.enqueue(async () => {
          const session = await requireLiveSession();
          return {
            book: openBook(session.storage),
            program: session.program,
          };
        });

        const result = await book.readIntent(
          {
            member,
            wallet,
            intentId: body.intentId as string,
            poll: body.poll as boolean,
          },
          {
            checkedWallet: (m) => program.checkedWallet(m),
            recordScanned: (m, w, subjectHash, atSeconds) =>
              program.scanned(m, w, subjectHash, atSeconds),
            serialize: (fn) => input.enqueue(async () => await fn()),
          },
        );
        return result as unknown as Record<string, unknown>;
      }

      return null;
    },

    stop() {
      cached = null;
    },
  };
}
