import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommunityError } from "../packages/community/common.ts";
import {
  operatorOptions,
  OperatorError,
} from "../apps/community-wizard/server/operator.ts";
import {
  RUNNER_CLOUDFLARE_TOKEN_NAME,
  RUNNER_SECRET_ENVIRONMENT,
  RUNNER_SECRET_PATH,
  runnerCloudflareToken,
  type RunnerCloudflareTokenPorts,
  type RunnerCloudflareVerifyFetch,
  type RunnerCloudflareVerifyInit,
  type RunnerInfisicalSdk,
} from "../harness/cloudflare-runner-token.ts";
import { communityDiagnoseCloudflareToken } from "../harness/community-diagnose.ts";
import { communityReleaseCloudflareToken } from "../harness/community-release.ts";
import { communityAccount } from "../harness/community-package.ts";
import { creatorServiceCloudflareToken } from "../harness/creator-service.ts";
import { creatorAccount } from "../harness/creator-state.ts";
import { curatedCloudContext } from "../harness/curated-release-plan.ts";
import { nativeTransport } from "../harness/enrollment-bootstrap-alchemy.ts";
import { originProviderCustodyAndToken } from "../harness/enrollment-origin-provider.ts";
import { managedServiceCloudflareToken } from "../harness/managed-service.ts";
import {
  makeLiveOperatorPorts,
  managedOperatorReferences,
} from "../harness/study-operator-live.ts";
import type { Scope } from "../harness/enrollment-bootstrap.ts";
import type { OperatorProfile } from "../harness/study-operator-profile.ts";

const PROJECT_ID = "43d2261a-f739-428f-92f2-5f907db24c07";
const CURATED_ACCOUNT_ID = "08a4c22cf52e2ecae883e36f80a33f4a";
const ENROLLMENT_ACCOUNT_ID = "a".repeat(32);
const MOCK_CRED = "cf-mock-".repeat(5);
const MOCK_STATE_MATERIAL = "state-pw-".repeat(5);
const FIXED_NOW_MS = Date.parse("2026-12-16T06:00:00.000Z");

async function captureOutput<T>(
  run: () => Promise<T>,
): Promise<{ ok: boolean; value?: T; error?: unknown; out: string; err: string }> {
  let out = "";
  let err = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    const value = await run();
    return { ok: true, value, out, err };
  } catch (error) {
    return { ok: false, error, out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function assertNoLeak(
  captured: { out: string; err: string; error?: unknown },
  sensitive: string,
): void {
  assert.ok(!captured.out.includes(sensitive), "credential leaked to stdout");
  assert.ok(!captured.err.includes(sensitive), "credential leaked to stderr");
  if (captured.error instanceof Error) {
    assert.ok(!captured.error.message.includes(sensitive), "credential leaked to error message");
    assert.ok(!(captured.error.stack ?? "").includes(sensitive), "credential leaked to error stack");
  } else if (captured.error !== undefined) {
    assert.ok(!String(captured.error).includes(sensitive), "credential leaked to thrown value");
  }
}

function makeActiveVerify(
  expectedAccountId: string,
  expectedCred: string,
  calls: Array<{ url: string; init: RunnerCloudflareVerifyInit }>,
  overrides: {
    status?: number;
    redirected?: boolean;
    body?: unknown;
    throwMessage?: string;
    onResponse?: () => void;
  } = {},
): RunnerCloudflareVerifyFetch {
  return async (url, init) => {
    calls.push({ url, init });
    if (overrides.throwMessage) throw new Error(overrides.throwMessage);
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${expectedAccountId}/tokens/verify`,
    );
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.authorization, `Bearer ${expectedCred}`);
    assert.equal(init.headers.accept, "application/json");
    overrides.onResponse?.();
    return {
      status: overrides.status ?? 200,
      redirected: overrides.redirected ?? false,
      async json() {
        return (
          overrides.body ?? {
            success: true,
            errors: [],
            result: {
              id: "cf-tok-id-active-01",
              status: "active",
              not_before: "2026-12-01T00:00:00.000Z",
              expires_on: "2027-01-15T00:00:00.000Z",
            },
          }
        );
      },
    };
  };
}

function makeCheckedSdk(
  expectedProjectId: string,
  value: string | undefined,
  overrides: Record<string, unknown> = {},
): {
  sdk: RunnerInfisicalSdk;
  requests: Array<{
    projectId: string;
    environment: string;
    secretPath: string;
    secretName: string;
  }>;
} {
  const requests: Array<{
    projectId: string;
    environment: string;
    secretPath: string;
    secretName: string;
  }> = [];
  const sdk: RunnerInfisicalSdk = {
    secrets() {
      return {
        async getSecret(req) {
          requests.push({
            projectId: req.projectId,
            environment: req.environment,
            secretPath: req.secretPath,
            secretName: req.secretName,
          });
          assert.equal(req.projectId, expectedProjectId);
          assert.equal(req.environment, RUNNER_SECRET_ENVIRONMENT);
          assert.equal(req.secretPath, RUNNER_SECRET_PATH);
          assert.equal(req.secretName, RUNNER_CLOUDFLARE_TOKEN_NAME);
          assert.equal(req.includeImports, false);
          assert.equal(req.expandSecretReferences, false);
          assert.equal(req.viewSecretValue, true);
          if (value === undefined) {
            throw new Error(`secret missing: ${MOCK_CRED}`);
          }
          return {
            secretKey: RUNNER_CLOUDFLARE_TOKEN_NAME,
            type: "shared",
            environment: RUNNER_SECRET_ENVIRONMENT,
            workspaceId: expectedProjectId,
            secretPath: RUNNER_SECRET_PATH,
            secretValueHidden: false,
            secretValue: value,
            ...overrides,
          };
        },
      };
    },
  };
  return { sdk, requests };
}

test("runnerCloudflareToken performs least-read on default path and fails closed without leaking credentials", async () => {
  // Default openSdk path requests ONLY ONE secret: CLOUDFLARE_API_TOKEN at /runner in staging (zero PIRATE_WIZARD_STATE_PASSWORD reads)
  const leastReadSdk = makeCheckedSdk(PROJECT_ID, MOCK_CRED);
  const verifyCalls: Array<{ url: string; init: RunnerCloudflareVerifyInit }> = [];
  let openSdkCalls = 0;
  const valid = await captureOutput(() =>
    runnerCloudflareToken(
      { projectId: PROJECT_ID, accountId: CURATED_ACCOUNT_ID, env: { PATH: "/usr/bin:/bin" } },
      {
        openSdk: async () => {
          openSdkCalls++;
          return leastReadSdk.sdk;
        },
        verify: makeActiveVerify(CURATED_ACCOUNT_ID, MOCK_CRED, verifyCalls),
        now: () => FIXED_NOW_MS,
      },
    ),
  );
  assert.equal(valid.ok, true);
  assert.equal(valid.value, MOCK_CRED);
  assert.equal(openSdkCalls, 1);
  assert.deepEqual(leastReadSdk.requests, [
    {
      projectId: PROJECT_ID,
      environment: RUNNER_SECRET_ENVIRONMENT,
      secretPath: RUNNER_SECRET_PATH,
      secretName: RUNNER_CLOUDFLARE_TOKEN_NAME,
    },
  ]);
  assert.equal(verifyCalls.length, 1);
  assert.equal(valid.out, "");
  assert.equal(valid.err, "");

  // Valid active token with omitted not_before / expires_on succeeds
  const noDates = await runnerCloudflareToken(
    { projectId: PROJECT_ID, accountId: CURATED_ACCOUNT_ID },
    {
      readSecret: async () => MOCK_CRED,
      verify: makeActiveVerify(CURATED_ACCOUNT_ID, MOCK_CRED, [], {
        body: { success: true, errors: [], result: { id: "cf-tok-id-no-dates", status: "active" } },
      }),
      now: () => FIXED_NOW_MS,
    },
  );
  assert.equal(noDates, MOCK_CRED);

  // Checked SDK metadata mismatches fail closed without leaking value
  for (const badMeta of [
    { secretValueHidden: true },
    { environment: "prod" },
    { workspaceId: "00000000-0000-0000-0000-000000000000" },
    { secretPath: "/other" },
    { type: "personal" },
    { secretKey: "OTHER_KEY" },
  ]) {
    const sdkBad = makeCheckedSdk(PROJECT_ID, MOCK_CRED, badMeta);
    const res = await captureOutput(() =>
      runnerCloudflareToken(
        { projectId: PROJECT_ID, accountId: CURATED_ACCOUNT_ID, sdk: sdkBad.sdk },
        { verify: makeActiveVerify(CURATED_ACCOUNT_ID, MOCK_CRED, []), now: () => FIXED_NOW_MS },
      ),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError);
    assert.equal(res.error.code, "runner_cloudflare_token_unavailable");
    assertNoLeak(res, MOCK_CRED);
  }

  // Invalid accountId / projectId fail closed before touching custody or verify
  for (const badInput of [
    { projectId: PROJECT_ID, accountId: "not-hex-32" },
    { projectId: PROJECT_ID, accountId: "A".repeat(32) },
    { projectId: "not-a-uuid", accountId: CURATED_ACCOUNT_ID },
  ]) {
    let touched = false;
    await assert.rejects(
      () =>
        runnerCloudflareToken(badInput, {
          readSecret: async () => {
            touched = true;
            return MOCK_CRED;
          },
          verify: async () => {
            touched = true;
            throw new Error("should not run");
          },
        }),
      (e: unknown) =>
        e instanceof CommunityError &&
        (e.code === "runner_cloudflare_account_invalid" ||
          e.code === "runner_cloudflare_project_invalid"),
    );
    assert.equal(touched, false);
  }

  // Missing / malformed staging /runner CLOUDFLARE_API_TOKEN fails closed without leaking value
  for (const reader of [
    async () => { throw new Error(`missing entry containing ${MOCK_CRED}`); },
    async () => "",
    async () => "too-short",
    async () => ` ${MOCK_CRED}`,
    async () => `${MOCK_CRED}\n`,
  ]) {
    const res = await captureOutput(() =>
      runnerCloudflareToken(
        { projectId: PROJECT_ID, accountId: CURATED_ACCOUNT_ID },
        {
          readSecret: reader,
          verify: async () => { throw new Error("verify must not run"); },
          now: () => FIXED_NOW_MS,
        },
      ),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError);
    assert.equal(res.error.code, "runner_cloudflare_token_unavailable");
    assertNoLeak(res, MOCK_CRED);
  }

  // Wrong account / inactive / expired / redirected / throwing verify fails closed without leaking value
  for (const overrides of [
    { status: 401 },
    { status: 403 },
    { status: 200, redirected: true },
    { body: { success: false, errors: [{ code: 1000 }], result: null } },
    { body: { success: true, errors: [{ code: 1 }], result: { id: "tok-1", status: "active" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "disabled" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "expired" } } },
    { body: { success: true, errors: [], result: { id: "", status: "active" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "active", not_before: "2026-12-17T00:00:00.000Z" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "active", not_before: "invalid-date" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "active", expires_on: "2026-12-16T06:00:00.000Z" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "active", expires_on: "2026-12-15T00:00:00.000Z" } } },
    { body: { success: true, errors: [], result: { id: "tok-1", status: "active", expires_on: "invalid-date" } } },
    { throwMessage: `upstream failure with ${MOCK_CRED}` },
  ]) {
    const res = await captureOutput(() =>
      runnerCloudflareToken(
        { projectId: PROJECT_ID, accountId: CURATED_ACCOUNT_ID },
        {
          readSecret: async () => MOCK_CRED,
          verify: makeActiveVerify(CURATED_ACCOUNT_ID, MOCK_CRED, [], overrides),
          now: () => FIXED_NOW_MS,
        },
      ),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError);
    assert.equal(res.error.code, "runner_cloudflare_token_unverified");
    assertNoLeak(res, MOCK_CRED);
  }

  // Delayed-response expiry: now() advances past expires_on during verify() -> fails closed with zero leak
  {
    let clockMs = FIXED_NOW_MS;
    const midflightRes = await captureOutput(() =>
      runnerCloudflareToken(
        { projectId: PROJECT_ID, accountId: CURATED_ACCOUNT_ID },
        {
          readSecret: async () => MOCK_CRED,
          verify: makeActiveVerify(CURATED_ACCOUNT_ID, MOCK_CRED, [], {
            body: {
              success: true,
              errors: [],
              result: {
                id: "cf-tok-midflight-expiry",
                status: "active",
                not_before: "2026-12-01T00:00:00.000Z",
                expires_on: new Date(FIXED_NOW_MS + 5_000).toISOString(),
              },
            },
            onResponse: () => {
              clockMs = FIXED_NOW_MS + 6_000;
            },
          }),
          now: () => clockMs,
        },
      ),
    );
    assert.equal(midflightRes.ok, false);
    assert.ok(midflightRes.error instanceof CommunityError);
    assert.equal(midflightRes.error.code, "runner_cloudflare_token_unverified");
    assertNoLeak(midflightRes, MOCK_CRED);
  }
});

test("all eight harness callers enforce verified staging /runner CLOUDFLARE_API_TOKEN without leaking credentials", async (t) => {
  const prevTmpdir = process.env.TMPDIR;
  if (!prevTmpdir) process.env.TMPDIR = tmpdir();
  t.after(() => {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  });

  const safeEnv: Record<string, string> = { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() };
  const bootstrapScope: Scope = {
    directory: "/tmp/enrollment-fixture",
    prefix: "pirate-enrollment-fixture",
    accountId: ENROLLMENT_ACCOUNT_ID,
    projectId: PROJECT_ID,
    registrarReference: "HOSTED_REGISTRAR_PRIVATE_KEY",
    rpcUrl: "https://carrot.megaeth.com/rpc",
  };
  const studyProfile = {
    worker: { accountId: CURATED_ACCOUNT_ID },
  } as unknown as OperatorProfile;

  type CallerCase = {
    name: string;
    accountId: string;
    usesManagedCustody?: boolean;
    invoke: (ports: RunnerCloudflareTokenPorts & {
      openCustody?: (
        projectId: string,
        env: Record<string, string>,
      ) => Promise<{ read(secretPath: string, secretName: string): Promise<string>; state: string }>;
    }) => Promise<string>;
  };

  const callers: CallerCase[] = [
    {
      name: "harness/community-diagnose.ts",
      accountId: communityAccount,
      invoke: (ports) => communityDiagnoseCloudflareToken(safeEnv, ports),
    },
    {
      name: "harness/community-release.ts",
      accountId: communityAccount,
      invoke: (ports) => communityReleaseCloudflareToken(PROJECT_ID, safeEnv, ports),
    },
    {
      name: "harness/creator-service.ts",
      accountId: creatorAccount,
      invoke: (ports) => creatorServiceCloudflareToken(PROJECT_ID, safeEnv, ports),
    },
    {
      name: "harness/curated-release-plan.ts",
      accountId: CURATED_ACCOUNT_ID,
      invoke: async (ports) => (await curatedCloudContext(ports)).token,
    },
    {
      name: "harness/enrollment-bootstrap-alchemy.ts",
      accountId: ENROLLMENT_ACCOUNT_ID,
      usesManagedCustody: true,
      invoke: async (ports) => {
        const transport = await nativeTransport(bootstrapScope, ports);
        assert.equal(transport.state, MOCK_STATE_MATERIAL);
        return MOCK_CRED;
      },
    },
    {
      name: "harness/enrollment-origin-provider.ts",
      accountId: ENROLLMENT_ACCOUNT_ID,
      usesManagedCustody: true,
      invoke: async (ports) => {
        const { custody, access } = await originProviderCustodyAndToken(
          PROJECT_ID,
          ENROLLMENT_ACCOUNT_ID,
          safeEnv,
          ports,
        );
        assert.equal(custody.state, MOCK_STATE_MATERIAL);
        return access;
      },
    },
    {
      name: "harness/managed-service.ts",
      accountId: CURATED_ACCOUNT_ID,
      invoke: (ports) =>
        managedServiceCloudflareToken(PROJECT_ID, CURATED_ACCOUNT_ID, safeEnv, undefined, ports),
    },
    {
      name: "harness/study-operator-live.ts",
      accountId: CURATED_ACCOUNT_ID,
      invoke: async (ports) => {
        assert.equal(managedOperatorReferences.state.projectId, PROJECT_ID);
        const livePorts = makeLiveOperatorPorts(process.cwd(), ports);
        const cloud = (await livePorts.loadCloudCredential(studyProfile)) as {
          token: string;
          accountId: string;
        };
        assert.equal(cloud.accountId, CURATED_ACCOUNT_ID);
        return cloud.token;
      },
    },
  ];

  assert.equal(callers.length, 8);

  for (const caller of callers) {
    // (a) Missing staging /runner CLOUDFLARE_API_TOKEN fails closed with zero leak
    const missingSdk = makeCheckedSdk(PROJECT_ID, undefined);
    const missingRes = await captureOutput(() =>
      caller.invoke({
        openSdk: async () => missingSdk.sdk,
        openCustody: async (projectId) => {
          assert.equal(projectId, PROJECT_ID);
          return {
            state: MOCK_STATE_MATERIAL,
            read: async () => { throw new Error(`missing entry ${MOCK_CRED}`); },
          };
        },
        verify: async () => { throw new Error("verify must not run when secret is missing"); },
        now: () => FIXED_NOW_MS,
      }),
    );
    assert.equal(missingRes.ok, false, `${caller.name} missing token must reject`);
    assert.ok(missingRes.error instanceof CommunityError, caller.name);
    assert.equal(missingRes.error.code, "runner_cloudflare_token_unavailable", caller.name);
    assertNoLeak(missingRes, MOCK_CRED);

    // (b) Wrong account (HTTP 403 / 401 / success:false) fails closed with zero leak
    for (const badVerify of [
      { status: 403 },
      { status: 401 },
      { body: { success: false, errors: [{ code: 1000 }], result: null } },
    ]) {
      const sdkOk = makeCheckedSdk(PROJECT_ID, MOCK_CRED);
      const badRes = await captureOutput(() =>
        caller.invoke({
          openSdk: async () => sdkOk.sdk,
          openCustody: async (projectId) => {
            assert.equal(projectId, PROJECT_ID);
            return { state: MOCK_STATE_MATERIAL, read: async () => MOCK_CRED };
          },
          verify: makeActiveVerify(caller.accountId, MOCK_CRED, [], badVerify),
          now: () => FIXED_NOW_MS,
        }),
      );
      assert.equal(badRes.ok, false, `${caller.name} wrong account must reject`);
      assert.ok(badRes.error instanceof CommunityError, caller.name);
      assert.equal(badRes.error.code, "runner_cloudflare_token_unverified", caller.name);
      assertNoLeak(badRes, MOCK_CRED);
    }

    // (c) Delayed-response expiry during verify() fails closed with zero leak
    {
      let clockMs = FIXED_NOW_MS;
      const sdkOk = makeCheckedSdk(PROJECT_ID, MOCK_CRED);
      const delayedRes = await captureOutput(() =>
        caller.invoke({
          openSdk: async () => sdkOk.sdk,
          openCustody: async (projectId) => {
            assert.equal(projectId, PROJECT_ID);
            return { state: MOCK_STATE_MATERIAL, read: async () => MOCK_CRED };
          },
          verify: makeActiveVerify(caller.accountId, MOCK_CRED, [], {
            body: {
              success: true,
              errors: [],
              result: {
                id: "tok-delayed",
                status: "active",
                not_before: "2026-12-01T00:00:00.000Z",
                expires_on: new Date(FIXED_NOW_MS + 2_000).toISOString(),
              },
            },
            onResponse: () => {
              clockMs = FIXED_NOW_MS + 3_000;
            },
          }),
          now: () => clockMs,
        }),
      );
      assert.equal(delayedRes.ok, false, `${caller.name} delayed expiry must reject`);
      assert.ok(delayedRes.error instanceof CommunityError, caller.name);
      assert.equal(delayedRes.error.code, "runner_cloudflare_token_unverified", caller.name);
      assertNoLeak(delayedRes, MOCK_CRED);
    }

    // (d) Valid active token succeeds with least-read or single custody reuse and zero leak
    let openCustodyCount = 0;
    const sdkOk = makeCheckedSdk(PROJECT_ID, MOCK_CRED);
    const verifyCalls: Array<{ url: string; init: RunnerCloudflareVerifyInit }> = [];
    const okRes = await captureOutput(() =>
      caller.invoke({
        openSdk: async () => sdkOk.sdk,
        openCustody: async (projectId) => {
          openCustodyCount++;
          assert.equal(projectId, PROJECT_ID);
          return {
            state: MOCK_STATE_MATERIAL,
            read: async (secretPath, secretName) => {
              assert.equal(secretPath, RUNNER_SECRET_PATH);
              assert.equal(secretName, RUNNER_CLOUDFLARE_TOKEN_NAME);
              return MOCK_CRED;
            },
          };
        },
        verify: makeActiveVerify(caller.accountId, MOCK_CRED, verifyCalls),
        now: () => FIXED_NOW_MS,
      }),
    );
    assert.equal(okRes.ok, true, `${caller.name} valid token must succeed`);
    assert.equal(okRes.value, MOCK_CRED, caller.name);
    assert.equal(verifyCalls.length, 1, caller.name);
    assert.equal(okRes.out, "", `${caller.name} must not log token`);
    assert.equal(okRes.err, "", `${caller.name} must not log token to stderr`);
    if (caller.usesManagedCustody) {
      assert.equal(openCustodyCount, 1, `${caller.name} must open managedCustody exactly once`);
      assert.equal(sdkOk.requests.length, 0, `${caller.name} must reuse custody instead of opening second SDK`);
    } else {
      assert.deepEqual(
        sdkOk.requests,
        [
          {
            projectId: PROJECT_ID,
            environment: RUNNER_SECRET_ENVIRONMENT,
            secretPath: RUNNER_SECRET_PATH,
            secretName: RUNNER_CLOUDFLARE_TOKEN_NAME,
          },
        ],
        `${caller.name} must read ONLY staging /runner CLOUDFLARE_API_TOKEN`,
      );
    }
  }

  // Also prove managedServiceCloudflareToken reuses pre-opened gateInfisical SDK directly (zero second Infisical login)
  const preopened = makeCheckedSdk(PROJECT_ID, MOCK_CRED);
  let openSdkShouldNotRun = 0;
  const sdkVerifyCalls: Array<{ url: string; init: RunnerCloudflareVerifyInit }> = [];
  const managedViaSdk = await managedServiceCloudflareToken(
    PROJECT_ID,
    CURATED_ACCOUNT_ID,
    safeEnv,
    preopened.sdk,
    {
      openSdk: async () => {
        openSdkShouldNotRun++;
        throw new Error("must reuse gateInfisical SDK");
      },
      verify: makeActiveVerify(CURATED_ACCOUNT_ID, MOCK_CRED, sdkVerifyCalls),
      now: () => FIXED_NOW_MS,
    },
  );
  assert.equal(managedViaSdk, MOCK_CRED);
  assert.equal(openSdkShouldNotRun, 0);
  assert.equal(preopened.requests.length, 1);
  assert.equal(sdkVerifyCalls.length, 1);
});

test("packaged operator launcher accepts api-token, refuses cf-login in plain words, and rejects --cf-profile", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "operator-cf-login-refusal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, "state");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(
    join(stateDir, "setup.json"),
    JSON.stringify({
      version: 1,
      revision: 1,
      settings: {
        name: "Operator Isolation Fixture",
        slug: "operator-isolation-fixture",
        tld: "c22",
        accountId: ENROLLMENT_ACCOUNT_ID,
        subdomain: "fixture",
        projectId: PROJECT_ID,
        environment: "staging",
        secretPath: "/communities/provider-fixture",
        acrHost: "identify-us-west-2.acrcloud.com",
        cloudconvert: false,
        moderationMode: "independent",
      },
      secretStoreSite: "https://app.infisical.com",
      secrets: [],
      deployment: "failed",
      attempted: true,
    }),
    { mode: 0o600 },
  );

  const baseArgs = ["--state-dir", stateDir, "--runner-secrets-path", "/runner"];
  const okOptions = await operatorOptions(baseArgs, {});
  assert.equal(okOptions.mode, "api-token");
  const explicitOk = await operatorOptions([...baseArgs, "--cloudflare-auth", "api-token"], {});
  assert.equal(explicitOk.mode, "api-token");

  await assert.rejects(
    () => operatorOptions([...baseArgs, "--cloudflare-auth", "cf-login"], {}),
    (error: unknown) =>
      error instanceof OperatorError &&
      /Cloudflare cf-login authentication is removed\. Use api-token with CLOUDFLARE_API_TOKEN in the folder given to --runner-secrets-path\./.test(
        error.message,
      ),
  );

  await assert.rejects(
    () => operatorOptions([...baseArgs, "--cf-profile", "default"], {}),
    { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" },
  );
});
