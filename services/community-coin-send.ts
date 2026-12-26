// Worker-side API routes for community coin palm scan (apart from Rewards),
// delivery to the checked wallet, OneAtATime coin sending, and scheduled
// weekly/daily delivery sweep trigger.
// Kept separate from services/community-coin.ts (part 3) so both parts merge
// cleanly. Stays switched off on installed sites until explicitly enabled.
import type { D1Database, Fetcher } from "@cloudflare/workers-types";
import {
  accountSession,
  authenticatedWrite,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { exact, insist, object } from "../packages/community/common.ts";

/** Stays false on installed sites until the coin launch is approved. */
export const COMMUNITY_COIN_SEND_ACTIVE = false;

const COIN_SERVICE_ORIGIN = "https://coin.internal";
const COIN_MUTATE_TIMEOUT_MS = 35_000;
const COIN_READ_TIMEOUT_MS = 10_000;
const COIN_SWEEP_TIMEOUT_MS = 5_000;
const PALM_INTENT_RE =
  /^\/api\/coin\/palm\/intents\/([A-Za-z0-9_-]{8,128})(\/complete)?$/;

export interface CoinSendWorkerEnv {
  DB: D1Database;
  COMMUNITY_COIN_SERVICE?: Pick<Fetcher, "fetch">;
}

export interface CoinSendWorkerOptions {
  readonly coinActive?: boolean;
}

export function isCoinSendActive(
  env: Pick<CoinSendWorkerEnv, "COMMUNITY_COIN_SERVICE">,
  options?: CoinSendWorkerOptions,
): boolean {
  return Boolean(
    (options?.coinActive ?? COMMUNITY_COIN_SEND_ACTIVE) &&
      env.COMMUNITY_COIN_SERVICE,
  );
}

export function isCoinSendRoute(pathname: string): boolean {
  return (
    pathname === "/api/coin/palm/intents" ||
    PALM_INTENT_RE.test(pathname) ||
    pathname === "/api/coin/deliver" ||
    pathname === "/api/coin/send/press" ||
    pathname === "/api/coin/send/status"
  );
}

async function readOptionalJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    insist(false, "invalid_json", 400);
  }
  return object(parsed);
}

async function callCoinService(
  service: Pick<Fetcher, "fetch">,
  path: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const response = await service.fetch(
      new Request(`${COIN_SERVICE_ORIGIN}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return { status: 503, body: { error: "coin_unavailable" } };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: 503, body: { error: "coin_unavailable" } };
    }
    return {
      status: response.status,
      body: parsed as Record<string, unknown>,
    };
  } catch {
    return { status: 503, body: { error: "coin_unavailable" } };
  }
}

function assertExpectedAccount(request: Request, wallet: string): void {
  const expected = request.headers.get("x-study-account");
  if (
    expected !== null &&
    expected.toLowerCase() !== wallet.toLowerCase()
  ) {
    insist(false, "study_account_changed", 409);
  }
}

/** Handles authenticated Worker routes for coin palm verification, delivery to
 * the checked wallet, and OneAtATime coin sending. Derives member, wallet, and
 * communityId strictly on the server. Never exposes ETH, USDm, or Swap. */
export async function handleCoinSendRoute(
  request: Request,
  env: CoinSendWorkerEnv,
  context: AuthContext,
  options?: CoinSendWorkerOptions,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!isCoinSendActive(env, options) || !env.COMMUNITY_COIN_SERVICE) {
    insist(false, "not_found", 404);
  }
  const url = new URL(request.url);
  insist(url.search === "", "not_found", 404);
  const service = env.COMMUNITY_COIN_SERVICE;
  const communityId = context.communityId.toLowerCase();

  if (url.pathname === "/api/coin/palm/intents") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    assertExpectedAccount(request, session.wallet);
    const body = await readOptionalJsonObject(request);
    exact(body, []);
    const member = session.wallet.toLowerCase();
    return await callCoinService(
      service,
      "/v1/coin-palm/intents",
      { communityId, member, wallet: member },
      COIN_MUTATE_TIMEOUT_MS,
    );
  }

  const palmMatch = PALM_INTENT_RE.exec(url.pathname);
  if (palmMatch) {
    const isComplete = Boolean(palmMatch[2]);
    if (isComplete) {
      insist(request.method === "POST", "method_not_allowed", 405);
      const session = await authenticatedWrite(request, env.DB, context);
      assertExpectedAccount(request, session.wallet);
      const body = await readOptionalJsonObject(request);
      exact(body, []);
      const member = session.wallet.toLowerCase();
      return await callCoinService(
        service,
        "/v1/coin-palm/intents/read",
        {
          communityId,
          member,
          wallet: member,
          intentId: palmMatch[1]!,
          poll: true,
        },
        COIN_MUTATE_TIMEOUT_MS,
      );
    }
    insist(request.method === "GET", "method_not_allowed", 405);
    const session = await accountSession(request, env.DB, context);
    assertExpectedAccount(request, session.wallet);
    const member = session.wallet.toLowerCase();
    return await callCoinService(
      service,
      "/v1/coin-palm/intents/read",
      {
        communityId,
        member,
        wallet: member,
        intentId: palmMatch[1]!,
        poll: false,
      },
      COIN_READ_TIMEOUT_MS,
    );
  }

  if (url.pathname === "/api/coin/deliver") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    assertExpectedAccount(request, session.wallet);
    const body = await readOptionalJsonObject(request);
    const allowed = Object.hasOwn(body, "minCoins") ? ["minCoins"] : [];
    exact(body, allowed);
    const member = session.wallet.toLowerCase();
    return await callCoinService(
      service,
      "/v1/member/deliver",
      {
        communityId,
        member,
        wallet: member,
        ...(body.minCoins !== undefined ? { minCoins: body.minCoins } : {}),
      },
      COIN_MUTATE_TIMEOUT_MS,
    );
  }

  if (url.pathname === "/api/coin/send/press") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    assertExpectedAccount(request, session.wallet);
    const body = await readOptionalJsonObject(request);
    const allowed = ["press", "to", "amount", "seen"];
    if (Object.hasOwn(body, "recovery")) allowed.push("recovery");
    exact(body, allowed);
    const member = session.wallet.toLowerCase();
    return await callCoinService(
      service,
      "/v1/coin-send/press",
      {
        communityId,
        member,
        wallet: member,
        press: body.press,
        to: body.to,
        amount: body.amount,
        seen: body.seen,
        ...(body.recovery !== undefined ? { recovery: body.recovery } : {}),
      },
      COIN_MUTATE_TIMEOUT_MS,
    );
  }

  if (url.pathname === "/api/coin/send/status") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    assertExpectedAccount(request, session.wallet);
    const body = await readOptionalJsonObject(request);
    const allowed: string[] = [];
    if (Object.hasOwn(body, "press")) allowed.push("press");
    if (Object.hasOwn(body, "recovery")) allowed.push("recovery");
    exact(body, allowed);
    const member = session.wallet.toLowerCase();
    return await callCoinService(
      service,
      "/v1/coin-send/status",
      {
        communityId,
        member,
        wallet: member,
        ...(body.press !== undefined ? { press: body.press } : {}),
        ...(body.recovery !== undefined ? { recovery: body.recovery } : {}),
      },
      COIN_READ_TIMEOUT_MS,
    );
  }

  insist(false, "not_found", 404);
}

/** Non-blocking scheduled trigger for weekly/daily coin deliveries. Failure
 * isolated so a missing or unresponsive coin service never slows or fails
 * communityScheduled maintenance. */
export async function triggerCoinScheduledDelivery(
  env: Pick<CoinSendWorkerEnv, "COMMUNITY_COIN_SERVICE">,
  communityId: string,
  options?: CoinSendWorkerOptions,
): Promise<void> {
  if (!isCoinSendActive(env, options) || !env.COMMUNITY_COIN_SERVICE) return;
  try {
    await env.COMMUNITY_COIN_SERVICE.fetch(
      new Request(`${COIN_SERVICE_ORIGIN}/v1/delivery/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ communityId: communityId.toLowerCase() }),
        signal: AbortSignal.timeout(COIN_SWEEP_TIMEOUT_MS),
      }),
    );
  } catch {
    // Coin delivery trigger failures stay isolated from site maintenance.
  }
}
