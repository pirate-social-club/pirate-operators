// Shared staging /runner CLOUDFLARE_API_TOKEN reader and account verifier.
// Reads strictly the single staging /runner CLOUDFLARE_API_TOKEN entry via
// checked Infisical SDK (or caller's already-open custody / sdk), and verifies
// account-owned token status against Cloudflare's account verify endpoint.
// Zero shell fallback, zero cf CLI invocation, zero file reads, zero secret leaks.
import { CommunityError, insist, object } from "../packages/community/common.ts";
import { preflightManagedInfisicalGate } from "./managed-gate-lifetime.ts";

export const RUNNER_SECRET_ENVIRONMENT = "staging" as const;
export const RUNNER_SECRET_PATH = "/runner" as const;
export const RUNNER_CLOUDFLARE_TOKEN_NAME = "CLOUDFLARE_API_TOKEN" as const;

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/;
const PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREDENTIAL_RE = /^[^\s\x00-\x1f\x7f]{32,16384}$/;

export interface RunnerCloudflareCustody {
  read(secretPath: string, secretName: string): Promise<string>;
}
export interface RunnerInfisicalSdk {
  secrets(): {
    getSecret(input: {
      projectId: string; environment: string; secretPath: string; secretName: string;
      includeImports: boolean; expandSecretReferences: boolean; viewSecretValue: boolean;
    }): Promise<unknown>;
  };
}
export interface RunnerCloudflareVerifyInit {
  method: "GET";
  headers: Record<string, string>;
  redirect: "error";
  cache: "no-store";
  signal: AbortSignal;
}
export interface RunnerCloudflareVerifyResponse {
  status: number;
  redirected: boolean;
  json(): Promise<unknown>;
}
export type RunnerCloudflareVerifyFetch = (
  url: string,
  init: RunnerCloudflareVerifyInit,
) => Promise<RunnerCloudflareVerifyResponse>;

export interface RunnerCloudflareTokenPorts {
  readSecret?: (secretPath: string, secretName: string) => Promise<string>;
  custody?: RunnerCloudflareCustody;
  openSdk?: (env: Record<string, string>) => Promise<RunnerInfisicalSdk>;
  verify?: RunnerCloudflareVerifyFetch;
  now?: () => number;
}
export interface RunnerCloudflareTokenInput {
  projectId: string;
  accountId: string;
  env?: Record<string, string>;
  custody?: RunnerCloudflareCustody;
  sdk?: RunnerInfisicalSdk;
}

async function protectedStep<T>(code: string, status: number, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new CommunityError(code, status);
  }
}

async function readCheckedStagingSecret(
  sdk: RunnerInfisicalSdk,
  projectId: string,
  secretPath: string,
  secretName: string,
): Promise<string> {
  const result = object(
    await sdk.secrets().getSecret({
      projectId,
      environment: RUNNER_SECRET_ENVIRONMENT,
      secretPath,
      secretName,
      includeImports: false,
      expandSecretReferences: false,
      viewSecretValue: true,
    }),
  );
  insist(
    result.secretKey === secretName &&
      result.type === "shared" &&
      result.environment === RUNNER_SECRET_ENVIRONMENT &&
      (result.workspaceId ?? result.workspace) === projectId &&
      (result.secretPath === undefined || result.secretPath === secretPath) &&
      result.secretValueHidden === false &&
      typeof result.secretValue === "string" &&
      result.secretValue.length >= 32,
    "runner_cloudflare_token_unavailable",
    503,
  );
  return result.secretValue;
}

export async function runnerCloudflareToken(
  input: RunnerCloudflareTokenInput,
  ports: RunnerCloudflareTokenPorts = {},
): Promise<string> {
  insist(
    typeof input.accountId === "string" && ACCOUNT_ID_RE.test(input.accountId),
    "runner_cloudflare_account_invalid",
    400,
  );
  insist(
    typeof input.projectId === "string" && PROJECT_ID_RE.test(input.projectId),
    "runner_cloudflare_project_invalid",
    400,
  );

  const value = await protectedStep("runner_cloudflare_token_unavailable", 503, async () => {
    let raw: unknown;
    if (ports.readSecret) {
      raw = await ports.readSecret(RUNNER_SECRET_PATH, RUNNER_CLOUDFLARE_TOKEN_NAME);
    } else if (ports.custody ?? input.custody) {
      const custody = (ports.custody ?? input.custody)!;
      raw = await custody.read(RUNNER_SECRET_PATH, RUNNER_CLOUDFLARE_TOKEN_NAME);
    } else {
      const sdk =
        input.sdk ??
        (await (ports.openSdk ?? ((env) => preflightManagedInfisicalGate({ env })))(
          input.env ?? {},
        ));
      raw = await readCheckedStagingSecret(
        sdk,
        input.projectId,
        RUNNER_SECRET_PATH,
        RUNNER_CLOUDFLARE_TOKEN_NAME,
      );
    }
    insist(
      typeof raw === "string" && CREDENTIAL_RE.test(raw),
      "runner_cloudflare_token_unavailable",
      503,
    );
    return raw;
  });

  const verifyFetch: RunnerCloudflareVerifyFetch =
    ports.verify ?? ((url, init) => fetch(url, init));
  const nowFn = ports.now ?? Date.now;

  await protectedStep("runner_cloudflare_token_unverified", 401, async () => {
    const response = await verifyFetch(
      `https://api.cloudflare.com/client/v4/accounts/${input.accountId}/tokens/verify`,
      {
        method: "GET",
        headers: { authorization: `Bearer ${value}`, accept: "application/json" },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      },
    );
    insist(response.status === 200 && !response.redirected, "runner_cloudflare_token_unverified", 401);
    const body = object(await response.json());
    const item = object(body.result);
    const afterMs = nowFn();
    insist(Number.isFinite(afterMs) && afterMs > 0, "runner_cloudflare_token_unverified", 401);
    insist(
      body.success === true &&
        Array.isArray(body.errors) &&
        body.errors.length === 0 &&
        item.status === "active" &&
        typeof item.id === "string" &&
        item.id.trim().length > 0 &&
        item.id === item.id.trim() &&
        !/[\x00-\x1f\x7f]/.test(item.id),
      "runner_cloudflare_token_unverified",
      401,
    );
    if (item.not_before !== undefined && item.not_before !== null) {
      insist(
        typeof item.not_before === "string" &&
          Number.isFinite(Date.parse(item.not_before)) &&
          Date.parse(item.not_before) <= afterMs,
        "runner_cloudflare_token_unverified",
        401,
      );
    }
    if (item.expires_on !== undefined && item.expires_on !== null) {
      insist(
        typeof item.expires_on === "string" &&
          Number.isFinite(Date.parse(item.expires_on)) &&
          Date.parse(item.expires_on) > afterMs,
        "runner_cloudflare_token_unverified",
        401,
      );
    }
  });

  return value;
}
