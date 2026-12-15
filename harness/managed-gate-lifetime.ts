import {
  infisicalAuth,
  type CliRunner,
} from "../apps/community-wizard/server/infisical-auth.ts";
import { CommunityError, insist } from "../packages/community/common.ts";

import { MANAGED_GATE_EXECUTION_SECONDS } from "./managed-package.ts";

// Matches the 30s clock-skew margin used by apps/community-wizard/server/infisical-auth.ts.
export const MANAGED_GATE_LIFETIME_BUFFER_MS = 30_000;
const MAX_TOKEN_LENGTH = 16_384;

export interface ManagedServiceGateFlags {
  execute?: boolean;
  preflight?: boolean;
  inventory?: boolean;
}

export interface InfisicalTokenClient {
  auth(): {
    getAccessToken(): string | null;
  };
}

export function requiresManagedGateInfisical(
  flags: ManagedServiceGateFlags,
): boolean {
  return Boolean(flags.preflight || flags.execute);
}

/**
 * Local-only JWT expiry inspection for an already-authenticated Infisical SDK
 * access token. Never logs, caches, or verifies signatures. Infisical enforces
 * authorization on every scoped API call.
 */
export function extractInfisicalTokenExpiryMs(
  token: string | null | undefined,
): number {
  if (token === null || token === undefined || token === "")
    throw new CommunityError("managed_infisical_token_missing", 409);
  if (
    typeof token !== "string" ||
    token.length > MAX_TOKEN_LENGTH ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
  )
    throw new CommunityError("managed_infisical_token_malformed", 409);
  let payload: unknown;
  try {
    payload = JSON.parse(
      Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"),
    );
  } catch {
    throw new CommunityError("managed_infisical_token_malformed", 409);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload))
    throw new CommunityError("managed_infisical_token_malformed", 409);
  const exp = (payload as Record<string, unknown>).exp;
  if (typeof exp !== "number" || !Number.isSafeInteger(exp * 1000) || exp <= 0)
    throw new CommunityError("managed_infisical_token_malformed", 409);
  return exp * 1000;
}

/**
 * Verifies locally via sdk.auth().getAccessToken() that the active Infisical
 * session covers the reviewed gate deadline plus clock-skew buffer.
 */
export function assertManagedInfisicalLifetime<T extends InfisicalTokenClient>(
  sdk: T,
  deadlineMs: number,
  options: { bufferMs?: number } = {},
): T {
  const bufferMs = options.bufferMs ?? MANAGED_GATE_LIFETIME_BUFFER_MS;
  insist(
    Number.isFinite(deadlineMs) &&
      deadlineMs > 0 &&
      Number.isFinite(bufferMs) &&
      bufferMs >= 0,
    "managed_gate_deadline_invalid",
    409,
  );
  let token: string | null;
  try {
    token = sdk.auth().getAccessToken();
  } catch {
    throw new CommunityError("managed_infisical_token_missing", 409);
  }
  const expiresAtMs = extractInfisicalTokenExpiryMs(token);
  insist(
    expiresAtMs > deadlineMs + bufferMs,
    "managed_infisical_token_lifetime_insufficient",
    409,
  );
  return sdk;
}

/**
 * Authenticates through the existing Infisical CLI profile or machine login
 * (no secret reads) and verifies that the token lifetime covers the gate
 * execution window before packaging starts.
 */
export async function preflightManagedInfisicalGate(
  options: {
    env?: NodeJS.ProcessEnv;
    runCli?: CliRunner;
  } = {},
) {
  let sdk;
  try {
    sdk = await infisicalAuth(options.env, options.runCli).client();
  } catch {
    throw new CommunityError("managed_infisical_login_failed", 409);
  }
  // Measure after authentication so a slow login cannot consume the gate budget.
  return assertManagedInfisicalLifetime(
    sdk,
    Date.now() + MANAGED_GATE_EXECUTION_SECONDS * 1000,
  );
}
