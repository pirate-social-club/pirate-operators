import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { CommunityError } from "../packages/community/common.ts";
import { MANAGED_GATE_EXECUTION_SECONDS } from "../harness/managed-package.ts";
import {
  MANAGED_GATE_LIFETIME_BUFFER_MS,
  assertManagedInfisicalLifetime,
  extractInfisicalTokenExpiryMs,
  preflightManagedInfisicalGate,
  requiresManagedGateInfisical,
} from "../harness/managed-gate-lifetime.ts";

const execFileAsync = promisify(execFile);

const makeJwt = (payload: unknown) =>
  `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fixture-signature`;

const verifiedSession = {
  principalType: "user",
  status: "authenticated",
  domain: "https://infisical.invalid",
  profile: "fixture-profile",
  verification: { state: "verified" },
};

function assertCommunityError(
  error: unknown,
  code: string,
  redactedFragments: string[] = [],
) {
  assert.ok(
    error instanceof CommunityError,
    `expected CommunityError, got ${String(error)}`,
  );
  assert.equal(error.code, code);
  assert.equal(error.status, 409);
  for (const fragment of redactedFragments) {
    assert.ok(
      !error.message.includes(fragment),
      `error message leaked redacted fragment`,
    );
  }
  return true;
}

test("only preflight and execute gates require Infisical and offline plan and inventory stay untouched", () => {
  assert.equal(requiresManagedGateInfisical({}), false);
  assert.equal(requiresManagedGateInfisical({ inventory: true }), false);
  assert.equal(requiresManagedGateInfisical({ preflight: true }), true);
  assert.equal(requiresManagedGateInfisical({ execute: true }), true);
  assert.equal(
    requiresManagedGateInfisical({ preflight: true, inventory: true }),
    true,
  );
  assert.equal(
    requiresManagedGateInfisical({ execute: true, inventory: true }),
    true,
  );
});

test("extractInfisicalTokenExpiryMs refuses missing and malformed tokens without leaking input", () => {
  for (const missing of [null, undefined, ""]) {
    assert.throws(
      () => extractInfisicalTokenExpiryMs(missing),
      (error: unknown) =>
        assertCommunityError(error, "managed_infisical_token_missing"),
    );
  }

  const malformedTokens = [
    "secret-raw-token-value",
    "a.b",
    "a.b.c.d",
    `${makeJwt({ exp: 2_000_000_000 })}\nextra-line`,
    `eyJ0eXAiOiJKV1QifQ.${"a".repeat(17_000)}.sig`,
    "eyJ0eXAiOiJKV1QifQ.not-valid-json-base64.sig",
    makeJwt(["not-an-object"]),
    makeJwt("not-an-object"),
    makeJwt({ sub: "missing-exp" }),
    makeJwt({ exp: "2000000000" }),
    makeJwt({ exp: 0 }),
    makeJwt({ exp: -60 }),
    makeJwt({ exp: Number.MAX_VALUE }),
    makeJwt({ exp: null }),
  ];

  for (const malformed of malformedTokens) {
    assert.throws(
      () => extractInfisicalTokenExpiryMs(malformed),
      (error: unknown) =>
        assertCommunityError(error, "managed_infisical_token_malformed", [
          malformed.slice(0, 32),
          "secret-raw-token-value",
          "not-valid-json-base64",
        ]),
    );
  }
});

test("assertManagedInfisicalLifetime enforces deadline plus buffer and rejects invalid bounds", () => {
  const nowSec = 1_800_000_000;
  const deadlineMs = (nowSec + MANAGED_GATE_EXECUTION_SECONDS) * 1000;
  const bufferSec = MANAGED_GATE_LIFETIME_BUFFER_MS / 1000;

  const clientWith = (token: string | null) => ({
    auth: () => ({ getAccessToken: () => token }),
  });

  // Missing token from SDK
  assert.throws(
    () => assertManagedInfisicalLifetime(clientWith(null), deadlineMs),
    (error: unknown) =>
      assertCommunityError(error, "managed_infisical_token_missing"),
  );

  // Insufficient TTL: before deadline, exact deadline, and exact deadline + buffer boundary
  for (const exp of [
    nowSec + 60,
    nowSec + MANAGED_GATE_EXECUTION_SECONDS - 1,
    nowSec + MANAGED_GATE_EXECUTION_SECONDS,
    nowSec + MANAGED_GATE_EXECUTION_SECONDS + bufferSec,
  ]) {
    const token = makeJwt({ exp });
    assert.throws(
      () => assertManagedInfisicalLifetime(clientWith(token), deadlineMs),
      (error: unknown) =>
        assertCommunityError(
          error,
          "managed_infisical_token_lifetime_insufficient",
          [token],
        ),
    );
  }

  // Sufficient TTL passes and returns the same client instance
  const validClient = clientWith(
    makeJwt({ exp: nowSec + MANAGED_GATE_EXECUTION_SECONDS + bufferSec + 1 }),
  );
  assert.equal(
    assertManagedInfisicalLifetime(validClient, deadlineMs),
    validClient,
  );

  // Invalid deadline or buffer
  for (const badDeadline of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => assertManagedInfisicalLifetime(validClient, badDeadline),
      (error: unknown) =>
        assertCommunityError(error, "managed_gate_deadline_invalid"),
    );
  }
  assert.throws(
    () =>
      assertManagedInfisicalLifetime(validClient, deadlineMs, { bufferMs: -1 }),
    (error: unknown) =>
      assertCommunityError(error, "managed_gate_deadline_invalid"),
  );
});

test("CLI profile preflight pins profile, rejects short TTL before packaging, and rechecks after packaging", async () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const shortToken = makeJwt({ exp: nowSec + 300 }); // passes 30s check in infisical-auth, fails 900s gate
  const calls: string[][] = [];

  await assert.rejects(
    () =>
      preflightManagedInfisicalGate({
        env: {
          INFISICAL_SITE_URL: verifiedSession.domain,
          INFISICAL_PROFILE: verifiedSession.profile,
        },
        runCli: async (args) => {
          calls.push(args);
          return args[0] === "login"
            ? JSON.stringify({ sessions: [verifiedSession] })
            : shortToken;
        },
      }),
    (error: unknown) =>
      assertCommunityError(
        error,
        "managed_infisical_token_lifetime_insufficient",
        [shortToken, verifiedSession.profile, verifiedSession.domain],
      ),
  );

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [
    "login",
    "status",
    "--json",
    "--silent",
    "--domain",
    `${verifiedSession.domain}/api`,
    "--profile",
    verifiedSession.profile,
  ]);
  assert.deepEqual(calls[1], [
    "user",
    "get",
    "token",
    "--plain",
    "--silent",
    "--domain",
    `${verifiedSession.domain}/api`,
    "--profile",
    verifiedSession.profile,
  ]);

  // Token barely covers pre-packaging deadline, then fails post-packaging recheck after elapsed time
  const tightToken = makeJwt({
    exp:
      nowSec +
      MANAGED_GATE_EXECUTION_SECONDS +
      MANAGED_GATE_LIFETIME_BUFFER_MS / 1000 +
      10,
  });
  const sdk = await preflightManagedInfisicalGate({
    env: {
      INFISICAL_SITE_URL: verifiedSession.domain,
      INFISICAL_PROFILE: verifiedSession.profile,
    },
    runCli: async (args) =>
      args[0] === "login"
        ? JSON.stringify({ sessions: [verifiedSession] })
        : tightToken,
  });

  // Packaging took 20 seconds, shifting the post-packaging execution deadline beyond token exp
  const postPackagingDeadlineMs =
    nowMs + 20_000 + MANAGED_GATE_EXECUTION_SECONDS * 1000;
  assert.throws(
    () => assertManagedInfisicalLifetime(sdk, postPackagingDeadlineMs),
    (error: unknown) =>
      assertCommunityError(
        error,
        "managed_infisical_token_lifetime_insufficient",
        [tightToken],
      ),
  );
});

test("CLI login failures return sanitized errors without leaking CLI output or profile details", async () => {
  await assert.rejects(
    () =>
      preflightManagedInfisicalGate({
        env: {
          INFISICAL_SITE_URL: verifiedSession.domain,
          INFISICAL_PROFILE: "wrong-profile",
        },
        runCli: async () => JSON.stringify({ sessions: [verifiedSession] }),
      }),
    (error: unknown) =>
      assertCommunityError(error, "managed_infisical_login_failed", [
        "wrong-profile",
        verifiedSession.profile,
        verifiedSession.domain,
      ]),
  );

  await assert.rejects(
    () =>
      preflightManagedInfisicalGate({
        env: { INFISICAL_SITE_URL: verifiedSession.domain },
        runCli: async () => {
          throw new Error("raw-cli-secret-output-should-never-escape");
        },
      }),
    (error: unknown) =>
      assertCommunityError(error, "managed_infisical_login_failed", [
        "raw-cli-secret-output-should-never-escape",
      ]),
  );
});

test("machine login preflight validates SDK token expiry locally without live network or secret reads", async () => {
  const originalFetch = globalThis.fetch;
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const requests: string[] = [];

  // Partial machine credentials never fall back to CLI
  let cliCalls = 0;
  await assert.rejects(
    () =>
      preflightManagedInfisicalGate({
        env: {
          INFISICAL_SITE_URL: "https://infisical.invalid",
          INFISICAL_CLIENT_ID: "fixture-machine-id",
        },
        runCli: async () => {
          cliCalls++;
          return "";
        },
      }),
    (error: unknown) =>
      assertCommunityError(error, "managed_infisical_login_failed", [
        "fixture-machine-id",
      ]),
  );
  assert.equal(cliCalls, 0);

  let nextResponse: () => Response = () =>
    new Response("unauthorized: secret-provider-detail", { status: 401 });
  globalThis.fetch = (async (input: URL | RequestInfo) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    requests.push(url);
    return nextResponse();
  }) as typeof fetch;

  try {
    const machineEnv = {
      INFISICAL_AUTH_MODE: "machine",
      INFISICAL_SITE_URL: "https://infisical.invalid",
      INFISICAL_CLIENT_ID: "fixture-client-id",
      INFISICAL_CLIENT_SECRET: "fixture-client-secret",
    };

    // Failed machine login is sanitized
    await assert.rejects(
      () => preflightManagedInfisicalGate({ env: machineEnv }),
      (error: unknown) =>
        assertCommunityError(error, "managed_infisical_login_failed", [
          "secret-provider-detail",
          "fixture-client-id",
          "fixture-client-secret",
        ]),
    );

    // Missing token from machine login
    nextResponse = () => Response.json({ accessToken: "" });
    await assert.rejects(
      () => preflightManagedInfisicalGate({ env: machineEnv }),
      (error: unknown) =>
        assertCommunityError(error, "managed_infisical_token_missing"),
    );

    // Malformed token from machine login
    nextResponse = () =>
      Response.json({ accessToken: "opaque-non-jwt-machine-secret" });
    await assert.rejects(
      () => preflightManagedInfisicalGate({ env: machineEnv }),
      (error: unknown) =>
        assertCommunityError(error, "managed_infisical_token_malformed", [
          "opaque-non-jwt-machine-secret",
        ]),
    );

    // Short TTL token from machine login
    const shortMachineToken = makeJwt({ exp: nowSec + 120 });
    nextResponse = () => Response.json({ accessToken: shortMachineToken });
    await assert.rejects(
      () => preflightManagedInfisicalGate({ env: machineEnv }),
      (error: unknown) =>
        assertCommunityError(
          error,
          "managed_infisical_token_lifetime_insufficient",
          [shortMachineToken],
        ),
    );

    // Valid machine login token passes before packaging and fails post-packaging if window shifted past exp
    requests.length = 0;
    const validMachineToken = makeJwt({
      exp:
        nowSec +
        MANAGED_GATE_EXECUTION_SECONDS +
        MANAGED_GATE_LIFETIME_BUFFER_MS / 1000 +
        15,
    });
    nextResponse = () => Response.json({ accessToken: validMachineToken });
    const sdk = await preflightManagedInfisicalGate({ env: machineEnv });
    assert.deepEqual(requests, [
      "https://infisical.invalid/api/v1/auth/universal-auth/login",
    ]);
    assert.equal(sdk.auth().getAccessToken(), validMachineToken);

    // Still valid immediately after packaging
    assertManagedInfisicalLifetime(
      sdk,
      nowMs + 5_000 + MANAGED_GATE_EXECUTION_SECONDS * 1000,
    );
    // Refused if packaging took longer than remaining headroom
    assert.throws(
      () =>
        assertManagedInfisicalLifetime(
          sdk,
          nowMs + 30_000 + MANAGED_GATE_EXECUTION_SECONDS * 1000,
        ),
      (error: unknown) =>
        assertCommunityError(
          error,
          "managed_infisical_token_lifetime_insufficient",
          [validMachineToken],
        ),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("managed-service.ts preflight and execute gates stop before packaging with sanitized stderr", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "managed-gate-lifetime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const nowSec = Math.floor(Date.now() / 1000);
  const shortToken = makeJwt({ exp: nowSec + 300 });

  await writeFile(
    join(dir, "infisical"),
    `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(join(dir, "infisical-invoked"))}, process.argv.slice(2).join(" "));
if (process.argv.includes("fail-profile")) {
  console.error("sensitive-cli-stderr-leak-check");
  process.exit(1);
}
if (process.argv[2] === "login") {
  process.stdout.write(${JSON.stringify(JSON.stringify({ sessions: [verifiedSession] }))});
} else {
  process.stdout.write(${JSON.stringify(shortToken)});
}
`,
    { mode: 0o700 },
  );

  // Sentinel cf binary: must never be reached because Infisical preflight runs before packaging and Cloudflare.
  await writeFile(
    join(dir, "cf"),
    `#!${process.execPath}
console.error("cf-should-not-be-invoked");
process.exit(99);
`,
    { mode: 0o700 },
  );

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: `${dir}:${dirname(process.execPath)}`,
    HOME: dir,
    TMPDIR: tmpdir(),
    INFISICAL_SITE_URL: verifiedSession.domain,
    INFISICAL_PROFILE: verifiedSession.profile,
  };

  // Offline plan and inventory modes bypass Infisical preflight completely
  for (const args of [
    ["harness/managed-service.ts"],
    ["harness/managed-service.ts", "--inventory"],
  ]) {
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, args, {
          env: { ...baseEnv, INFISICAL_PROFILE: "fail-profile" },
          timeout: 15_000,
        }),
      (error: unknown) => {
        const err = error as { code?: number; stderr?: string };
        assert.equal(err.code, 1);
        assert.ok(!err.stderr?.includes("managed_infisical_"));
        return true;
      },
    );
    await assert.rejects(() => access(join(dir, "infisical-invoked")), {
      code: "ENOENT",
    });
  }

  // Preflight gate refuses insufficient TTL before packaging
  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        ["harness/managed-service.ts", "--preflight", "--update"],
        {
          env: baseEnv,
          timeout: 15_000,
        },
      ),
    (error: unknown) => {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      assert.equal(err.code, 1);
      assert.equal(err.stdout, "");
      assert.equal(
        err.stderr?.trim(),
        "managed_infisical_token_lifetime_insufficient",
      );
      assert.ok(!err.stderr?.includes(shortToken));
      assert.ok(!err.stderr?.includes("cf-should-not-be-invoked"));
      return true;
    },
  );

  // Execute gate refuses failed CLI login before packaging without leaking stderr
  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        [
          "harness/managed-service.ts",
          "--execute",
          "--update",
          "--expected-profile",
          "0x00",
        ],
        {
          env: { ...baseEnv, INFISICAL_PROFILE: "fail-profile" },
          timeout: 15_000,
        },
      ),
    (error: unknown) => {
      const err = error as { code?: number; stdout?: string; stderr?: string };
      assert.equal(err.code, 1);
      assert.equal(err.stdout, "");
      assert.equal(err.stderr?.trim(), "managed_infisical_login_failed");
      assert.ok(!err.stderr?.includes("sensitive-cli-stderr-leak-check"));
      assert.ok(!err.stderr?.includes("cf-should-not-be-invoked"));
      return true;
    },
  );
});
