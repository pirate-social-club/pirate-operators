import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { sha256, type Hex } from "viem";
import { seal } from "../apps/managed-moderation/protected-data.ts";
import { CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import {
  OPERATOR_SIGNING_CLOSURE_SCHEMA,
  OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  OPERATOR_SIGNING_MANIFEST_PATH,
  OPERATOR_SIGNING_MANIFEST_SCHEMA,
  SUPPORTED_SIGNING_PURPOSES,
} from "../packages/community-setup/operator-signing-preflight.ts";
import {
  operatorSigningClosure,
  operatorSigningClosureSha256,
} from "../services/managed-publishing-worker.ts";
import {
  RUNNER_CLOUDFLARE_TOKEN_NAME,
  RUNNER_SECRET_ENVIRONMENT,
  RUNNER_SECRET_PATH,
  type RunnerInfisicalSdk,
} from "../harness/cloudflare-runner-token.ts";
import {
  runOperatorSigningHelperCli,
  type SigningHelperCliPorts,
  type SigningHelperRequestConfig,
} from "../harness/operator-signing-helper-cli.ts";
import type { managedSigningHelperPackage } from "../harness/managed-package.ts";

const ACCOUNT_ID = "a".repeat(32);
const PROJECT_ID = "43d2261a-f739-428f-92f2-5f907db24c07";
const PLAN_ID = ("0x" + "12".repeat(32)) as Hex;
const PREFIX = "pirate-signing-helper-test";
const ORIGIN = `https://${PREFIX}.piratesocialclub.workers.dev`;
const OPENER_ORIGIN = "http://127.0.0.1:8789";
const MOCK_CF_CRED = "cf-sign-".repeat(5);
const MOCK_STATE_PW = "state-pw-".repeat(5);
const AMBIENT_LEAK = "ambient-must-never-forward-value";
const FIXED_NOW_MS = Date.parse("2026-12-16T06:30:00.000Z");

async function captureOutput<T>(
  run: () => Promise<T>,
): Promise<{ ok: boolean; value?: T; error?: unknown; out: string; err: string }> {
  let out = "", err = "";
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
    return { ok: true, value: await run(), out, err };
  } catch (error) {
    return { ok: false, error, out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function assertNoLeak(captured: { out: string; err: string; error?: unknown }, sensitive: string): void {
  assert.ok(!captured.out.includes(sensitive), "sensitive value leaked to stdout");
  assert.ok(!captured.err.includes(sensitive), "sensitive value leaked to stderr");
  if (captured.error instanceof Error) {
    assert.ok(!captured.error.message.includes(sensitive), "sensitive value leaked to error message");
    assert.ok(!(captured.error.stack ?? "").includes(sensitive), "sensitive value leaked to error stack");
  }
}

async function createFixture(t: TestContext) {
  const rawRoot = await mkdtemp(join(tmpdir(), "signing-helper-cli-"));
  const root = await realpath(rawRoot);
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkgDir = join(root, "pkg");
  const journalDir = join(root, "journal");
  const modulesDir = join(root, "fake-modules");
  await mkdir(pkgDir, { mode: 0o700 });
  await mkdir(journalDir, { mode: 0o700 });
  await mkdir(modulesDir, { mode: 0o700 });

  const htmlBytes = new TextEncoder().encode("<!doctype html><html><body>moss-signing-fixture</body></html>\n");
  const jsBytes = new TextEncoder().encode("export const ready = true;\n");
  const workerBytes = new TextEncoder().encode("export default { fetch() { return new Response('ok'); } };\n");
  const signingAssets = [
    { path: "/operator-signing", bytes: htmlBytes },
    { path: "/assets/moss-signing-fixture.js", bytes: jsBytes },
  ];
  const closure = operatorSigningClosure({
    schema: OPERATOR_SIGNING_CLOSURE_SCHEMA,
    origin: ORIGIN,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: [
      { path: "/operator-signing", sha256: sha256(htmlBytes), contentType: "text/html" },
      { path: "/assets/moss-signing-fixture.js", sha256: sha256(jsBytes), contentType: "text/javascript" },
    ],
  });
  const closureSha256 = operatorSigningClosureSha256(closure);
  const manifestSha256 = sha256(new TextEncoder().encode('{"moss-signing.html":{"file":"assets/moss-signing-fixture.js"}}'));

  const requestConfig: SigningHelperRequestConfig = {
    identity: {
      prefix: PREFIX,
      packageProfile: "operator-signing-only",
      planId: PLAN_ID,
      state: { store: "pirate-encrypted-local", stack: PREFIX },
    },
    assets: {
      directory: "apps/community-wizard/dist",
      manifestPath: ".vite/manifest.json",
      manifestSha256,
      entryKey: "moss-signing.html",
      htmlFile: "moss-signing.html",
      origin: ORIGIN,
      contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    },
    directory: pkgDir,
    journal: journalDir,
    target: { accountId: ACCOUNT_ID, projectId: PROJECT_ID },
    openerOrigin: OPENER_ORIGIN,
  };
  const configPath = join(root, "request.json");
  await writeFile(configPath, JSON.stringify(requestConfig, null, 2) + "\n", { mode: 0o600 });

  const depInput = {
    modules: modulesDir,
    verify: async () => {},
    provenance: {
      kind: "owned-committed-lock",
      modules: modulesDir,
      manifestSha256: "a".repeat(64),
      lockSha256: "b".repeat(64),
    },
  };

  const mockPackageHelper: typeof managedSigningHelperPackage = async (input) => {
    const profile = {
      schema: "pirate.managed-signing-helper-package/1" as const,
      packageProfile: input.identity.packageProfile,
      prefix: input.identity.prefix,
      identity: input.identity,
      operatorSigning: closure,
      sourceHashes: { "apps/managed-moderation/alchemy.run.ts": sha256(workerBytes) },
      bundleSha256: sha256(workerBytes),
      dependencies: depInput.provenance,
      compatibilityDate: "2026-11-15",
    };
    return {
      dependencyInput: depInput,
      profile,
      profileHash: hashJson(profile),
      bytes: workerBytes,
      signingAssets,
    } as unknown as Awaited<ReturnType<typeof managedSigningHelperPackage>>;
  };

  const sealAlchemyState = async (
    deploymentDir: string,
    statePassword: string,
    overrides: {
      output?: Record<string, unknown>;
      worker?: Record<string, unknown>;
      workerStatus?: string;
      operatorSigningProfileJson?: string;
    } = {},
  ) => {
    const stateDir = join(deploymentDir, ".alchemy/state", PREFIX, "managed");
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    const parsedPackage = JSON.parse(await readFile(join(deploymentDir, "managed-web2-package.json"), "utf8")) as {
      operatorSigning: unknown;
    };
    const outputObj = overrides.output ?? {
      origin: ORIGIN,
      profile: "operator-signing-only",
      planId: PLAN_ID,
    };
    const workerObj = overrides.worker ?? {
      providerMode: "live",
      status: overrides.workerStatus ?? "created",
      old: false,
      drift: false,
      logicalId: "SigningHelper",
      resourceType: "Cloudflare.Worker",
      attr: { accountId: ACCOUNT_ID, workerName: PREFIX, url: ORIGIN },
      props: {
        env: {
          MANAGED_PUBLISHING_PROFILE: "operator-signing-only",
          OPERATOR_SIGNING_PROFILE_JSON: overrides.operatorSigningProfileJson ?? JSON.stringify(parsedPackage.operatorSigning),
        },
      },
    };
    await writeFile(
      join(stateDir, "__stack_output__.json"),
      seal(JSON.stringify(outputObj), statePassword, `alchemy-state:${PREFIX}/managed/__stack_output__.json`),
      { mode: 0o600 },
    );
    await writeFile(
      join(stateDir, "SigningHelper.json"),
      seal(JSON.stringify(workerObj), statePassword, `alchemy-state:${PREFIX}/managed/SigningHelper.json`),
      { mode: 0o600 },
    );
  };

  const makeLiveHelperFetch = (opts: {
    workerExistsBeforeDeploy?: boolean;
    workerCheckStatus?: number;
    originRespondsBeforeDeploy?: boolean;
    originProbeError?: Error;
    originProbeRedirected404?: boolean;
    deployed?: () => boolean;
    manifestOverride?: Record<string, unknown>;
    htmlOverride?: Uint8Array;
    requestedUrls: string[];
  }): typeof fetch => {
    return (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      opts.requestedUrls.push(url);
      assert.ok(!url.includes("/health"), `unexpected /health probe: ${url}`);
      if (url === `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${PREFIX}`) {
        const auth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        assert.equal(auth, `Bearer ${MOCK_CF_CRED}`);
        const status = opts.workerCheckStatus ?? (opts.workerExistsBeforeDeploy ? 200 : 404);
        return new Response(JSON.stringify({ success: status === 200 }), { status });
      }
      if (url === ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH) {
        if (!(opts.deployed?.() ?? false)) {
          if (opts.originProbeError) throw opts.originProbeError;
          if (opts.originRespondsBeforeDeploy) {
            return new Response(JSON.stringify({ existing: true }), { status: 200 });
          }
          if (opts.originProbeRedirected404) {
            return { status: 404, redirected: true, body: null } as unknown as Response;
          }
          return new Response("Not Found", { status: 404 });
        }
        const manifestBody = {
          schema: OPERATOR_SIGNING_MANIFEST_SCHEMA,
          origin: ORIGIN,
          closureSha256,
          supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
          files: closure.files,
          ...opts.manifestOverride,
        };
        return new Response(JSON.stringify(manifestBody), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === `${ORIGIN}/operator-signing?openerOrigin=${encodeURIComponent(OPENER_ORIGIN)}`) {
        return new Response(new TextDecoder().decode(opts.htmlOverride ?? htmlBytes), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      throw new Error(`unexpected fetch url: ${url}`);
    }) as typeof fetch;
  };

  const makeMockSdk = (values: { cfCred?: string; statePw?: string }): { sdk: RunnerInfisicalSdk; reads: string[] } => {
    const reads: string[] = [];
    const sdk: RunnerInfisicalSdk = {
      secrets() {
        return {
          async getSecret(req) {
            reads.push(`${req.environment}:${req.secretPath}:${req.secretName}`);
            assert.equal(req.projectId, PROJECT_ID);
            assert.equal(req.environment, RUNNER_SECRET_ENVIRONMENT);
            assert.equal(req.secretPath, RUNNER_SECRET_PATH);
            assert.equal(req.includeImports, false);
            assert.equal(req.expandSecretReferences, false);
            assert.equal(req.viewSecretValue, true);
            const secretValue =
              req.secretName === RUNNER_CLOUDFLARE_TOKEN_NAME
                ? values.cfCred
                : req.secretName === "PIRATE_WIZARD_STATE_PASSWORD"
                  ? values.statePw
                  : undefined;
            if (!secretValue) throw new Error(`missing secret ${MOCK_CF_CRED} ${MOCK_STATE_PW}`);
            return {
              secretKey: req.secretName,
              type: "shared",
              environment: RUNNER_SECRET_ENVIRONMENT,
              workspaceId: PROJECT_ID,
              secretPath: RUNNER_SECRET_PATH,
              secretValueHidden: false,
              secretValue,
            };
          },
        };
      },
    };
    return { sdk, reads };
  };

  const makeVerifyTokenFetch = (status = 200) => async (url: string) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/tokens/verify`);
    return {
      status,
      redirected: false,
      async json() {
        return status === 200
          ? { success: true, errors: [], result: { id: "tok-helper-01", status: "active", expires_on: "2027-01-15T00:00:00.000Z" } }
          : { success: false, errors: [{ code: 1000 }], result: null };
      },
    };
  };

  return {
    root, pkgDir, journalDir, configPath, requestConfig, closure, closureSha256,
    htmlBytes, workerBytes, mockPackageHelper, sealAlchemyState, makeLiveHelperFetch,
    makeMockSdk, makeVerifyTokenFetch,
  };
}

test("package binds release assets via real writeManagedSigningHelperPackage, emits exact digests, and refuses invalid profile or existing deployment/", async (t) => {
  const f = await createFixture(t);
  let providerTouched = false;
  const packaged = await runOperatorSigningHelperCli(["--action", "package", "--config", f.configPath], {
    packageHelper: f.mockPackageHelper,
    openSdk: async () => { providerTouched = true; throw new Error("offline package must not touch Infisical"); },
    fetch: (async () => { providerTouched = true; throw new Error("offline package must not fetch"); }) as typeof fetch,
  });
  assert.equal(providerTouched, false);
  assert.ok(packaged.action === "package");
  assert.equal(packaged.closureSha256, f.closureSha256);
  assert.equal(packaged.packageDigest, packaged.profileHash);
  assert.equal(packaged.bundleSha256, sha256(f.workerBytes));
  assert.equal(packaged.prefix, PREFIX);
  assert.equal(packaged.planId, PLAN_ID);
  assert.equal(packaged.origin, ORIGIN);
  assert.equal(packaged.assetCount, 2);
  assert.equal(packaged.directory, join(f.pkgDir, "deployment"));

  // Pre-existing deployment/ is refused
  await assert.rejects(
    runOperatorSigningHelperCli(["--action", "package", "--config", f.configPath], {
      packageHelper: f.mockPackageHelper,
    }),
    /fresh_managed_package_directory_required/,
  );

  // Non-operator-signing-only profile is refused
  const badProfilePath = join(f.root, "bad-profile.json");
  await writeFile(
    badProfilePath,
    JSON.stringify({ ...f.requestConfig, identity: { ...f.requestConfig.identity, packageProfile: "managed-web2" } }),
    { mode: 0o600 },
  );
  await assert.rejects(
    runOperatorSigningHelperCli(["--action", "package", "--config", badProfilePath], {
      packageHelper: f.mockPackageHelper,
    }),
    (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_profile_required",
  );
});

test("deploy fails closed before Alchemy on profile mismatch, missing/wrong credentials, existing Worker, existing origin, or prior intent with zero leaks", async (t) => {
  const f = await createFixture(t);
  const pkgOut = await runOperatorSigningHelperCli(["--action", "package", "--config", f.configPath], {
    packageHelper: f.mockPackageHelper,
  });
  const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), AMBIENT_SECRET: AMBIENT_LEAK };

  // 1. Mismatched --expected-profile fails BEFORE reading credentials or invoking Alchemy
  {
    let sdkCalls = 0, alchemyCalls = 0;
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", "0x" + "99".repeat(32)], {
        env: baseEnv,
        openSdk: async () => { sdkCalls++; throw new Error("must not open sdk"); },
        runAlchemy: async () => { alchemyCalls++; },
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError && res.error.code === "operator_signing_profile_mismatch");
    assert.equal(sdkCalls, 0);
    assert.equal(alchemyCalls, 0);
  }

  // 2. Missing staging /runner CLOUDFLARE_API_TOKEN fails closed with zero leak
  {
    let alchemyCalls = 0;
    const mockSdk = f.makeMockSdk({ cfCred: undefined, statePw: MOCK_STATE_PW });
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        openSdk: async () => mockSdk.sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
        fetch: f.makeLiveHelperFetch({ requestedUrls: [] }),
        runAlchemy: async () => { alchemyCalls++; },
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError && res.error.code === "runner_cloudflare_token_unavailable");
    assert.equal(alchemyCalls, 0);
    assertNoLeak(res, MOCK_CF_CRED);
    assertNoLeak(res, MOCK_STATE_PW);
  }

  // 3. Wrong account (HTTP 403 verify) fails closed with zero leak
  {
    let alchemyCalls = 0;
    const mockSdk = f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW });
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        openSdk: async () => mockSdk.sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(403), now: () => FIXED_NOW_MS },
        fetch: f.makeLiveHelperFetch({ requestedUrls: [] }),
        runAlchemy: async () => { alchemyCalls++; },
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError && res.error.code === "runner_cloudflare_token_unverified");
    assert.equal(alchemyCalls, 0);
    assertNoLeak(res, MOCK_CF_CRED);
    assertNoLeak(res, MOCK_STATE_PW);
  }

  // 4. Existing Worker (HTTP 200 on prior-Worker check -> NO update in place!) fails closed before Alchemy
  {
    let alchemyCalls = 0;
    const mockSdk = f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW });
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        openSdk: async () => mockSdk.sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
        fetch: f.makeLiveHelperFetch({ workerExistsBeforeDeploy: true, requestedUrls: [] }),
        runAlchemy: async () => { alchemyCalls++; },
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError && res.error.code === "operator_signing_worker_already_exists");
    assert.equal(alchemyCalls, 0);
    assertNoLeak(res, MOCK_CF_CRED);
    assertNoLeak(res, MOCK_STATE_PW);
  }

  // 5. Existing prior origin (HTTP 200 or redirected 404) fails closed before Alchemy
  for (const originOpts of [
    { originRespondsBeforeDeploy: true },
    { originProbeRedirected404: true },
  ]) {
    let alchemyCalls = 0;
    const mockSdk = f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW });
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        openSdk: async () => mockSdk.sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
        fetch: f.makeLiveHelperFetch({ ...originOpts, requestedUrls: [] }),
        runAlchemy: async () => { alchemyCalls++; },
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError && res.error.code === "operator_signing_origin_already_responds");
    assert.equal(alchemyCalls, 0);
    assertNoLeak(res, MOCK_CF_CRED);
  }

  // 5b. Non-ENOTFOUND fetch errors on prior-origin probe (e.g. ECONNRESET, timeout, TLS) fail closed before Alchemy
  for (const networkErr of [
    Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    new TypeError("fetch failed", { cause: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }),
    new Error("TLS handshake failed"),
  ]) {
    let alchemyCalls = 0;
    const mockSdk = f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW });
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        openSdk: async () => mockSdk.sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
        fetch: f.makeLiveHelperFetch({ originProbeError: networkErr, requestedUrls: [] }),
        runAlchemy: async () => { alchemyCalls++; },
      }),
    );
    assert.equal(res.ok, false);
    assert.ok(res.error instanceof CommunityError && res.error.code === "operator_signing_prior_origin_check_failed");
    assert.equal(alchemyCalls, 0);
    assertNoLeak(res, MOCK_CF_CRED);
    assertNoLeak(res, MOCK_STATE_PW);
  }

  // 6. Uncertain Alchemy exit preserves durable intent without retry and refuses second deploy
  {
    let alchemyCalls = 0;
    const mockSdk = f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW });
    const ports: SigningHelperCliPorts = {
      env: baseEnv,
      openSdk: async () => mockSdk.sdk,
      tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
      fetch: f.makeLiveHelperFetch({ requestedUrls: [] }),
      runAlchemy: async () => {
        alchemyCalls++;
        throw new Error(`alchemy crashed with ${MOCK_CF_CRED} ${MOCK_STATE_PW}`);
      },
      now: () => FIXED_NOW_MS,
    };
    const first = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], ports),
    );
    assert.equal(first.ok, false);
    assert.ok(first.error instanceof CommunityError && first.error.code === "operator_signing_deploy_uncertain_preserve_intent");
    assert.equal(alchemyCalls, 1);
    assertNoLeak(first, MOCK_CF_CRED);
    assertNoLeak(first, MOCK_STATE_PW);

    const intentPath = join(f.journalDir, `signing-helper-intent-${pkgOut.profileHash.slice(2)}.json`);
    assert.equal((await lstat(intentPath)).mode & 0o777, 0o600);
    const intentText = await readFile(intentPath, "utf8");
    assert.ok(!intentText.includes(MOCK_CF_CRED) && !intentText.includes(MOCK_STATE_PW));

    // Automatic retry is refused because durable prior intent exists
    const retry = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], ports),
    );
    assert.equal(retry.ok, false);
    assert.ok(retry.error instanceof CommunityError && retry.error.code === "operator_signing_prior_intent_exists");
    assert.equal(alchemyCalls, 1);

    // Failed verify after uncertain deploy writes NO completion file and leaves intent untouched
    const completePath = join(f.journalDir, `signing-helper-complete-${pkgOut.profileHash.slice(2)}.json`);
    await assert.rejects(
      runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        readStatePassword: async () => MOCK_STATE_PW,
        fetch: f.makeLiveHelperFetch({ deployed: () => false, requestedUrls: [] }),
      }),
    );
    await assert.rejects(lstat(completePath), { code: "ENOENT" });
    assert.equal(await readFile(intentPath, "utf8"), intentText);

    // If Alchemy wrote status === "updated" (not "created"), verify refuses and writes NO completion
    const deployDir = join(f.pkgDir, "deployment");
    await f.sealAlchemyState(deployDir, MOCK_STATE_PW, { workerStatus: "updated" });
    await assert.rejects(
      runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        readStatePassword: async () => MOCK_STATE_PW,
        fetch: f.makeLiveHelperFetch({ deployed: () => true, requestedUrls: [] }),
      }),
      (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_state_worker_mismatch" && e.status === 409,
    );
    await assert.rejects(lstat(completePath), { code: "ENOENT" });

    // Negative control: out-of-order semantically equivalent OPERATOR_SIGNING_PROFILE_JSON must STILL be refused
    const parsedPkg = JSON.parse(await readFile(join(deployDir, "managed-web2-package.json"), "utf8")) as {
      operatorSigning: unknown;
    };
    const outOfOrderProfileJson = JSON.stringify(f.closure);
    assert.notEqual(outOfOrderProfileJson, JSON.stringify(parsedPkg.operatorSigning));
    assert.deepEqual(JSON.parse(outOfOrderProfileJson), parsedPkg.operatorSigning);
    await f.sealAlchemyState(deployDir, MOCK_STATE_PW, { operatorSigningProfileJson: outOfOrderProfileJson });
    await assert.rejects(
      runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: baseEnv,
        readStatePassword: async () => MOCK_STATE_PW,
        fetch: f.makeLiveHelperFetch({ deployed: () => true, requestedUrls: [] }),
      }),
      (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_state_worker_mismatch" && e.status === 409,
    );
    await assert.rejects(lstat(completePath), { code: "ENOENT" });

    // Once created-only state + live preflight pass, recovery verify must STILL refuse any
    // incomplete, extra-field, conflicting, invalid-recordedAt, malformed, or non-canonical intent
    await f.sealAlchemyState(deployDir, MOCK_STATE_PW);
    const validIntent = JSON.parse(intentText) as Record<string, unknown>;
    const partialIntent = Object.fromEntries(Object.entries(validIntent).filter(([k]) => k !== "accountId"));
    const reorderedIntent = {
      recordedAt: validIntent.recordedAt,
      schema: validIntent.schema,
      prefix: validIntent.prefix,
      planId: validIntent.planId,
      profileHash: validIntent.profileHash,
      packageDigest: validIntent.packageDigest,
      closureSha256: validIntent.closureSha256,
      origin: validIntent.origin,
      accountId: validIntent.accountId,
    };
    const badIntents: ReadonlyArray<readonly [string, string]> = [
      ["missing_field", JSON.stringify(partialIntent) + "\n"],
      ["extra_key", JSON.stringify({ ...validIntent, extra: true }) + "\n"],
      ["conflicting_packageDigest", JSON.stringify({ ...validIntent, packageDigest: hashText("other-package") }) + "\n"],
      ["conflicting_closureSha256", JSON.stringify({ ...validIntent, closureSha256: hashText("other-closure") }) + "\n"],
      ["conflicting_origin", JSON.stringify({ ...validIntent, origin: "https://other.workers.dev" }) + "\n"],
      ["conflicting_accountId", JSON.stringify({ ...validIntent, accountId: "b".repeat(32) }) + "\n"],
      ["zero_recordedAt", JSON.stringify({ ...validIntent, recordedAt: 0 }) + "\n"],
      ["string_recordedAt", JSON.stringify({ ...validIntent, recordedAt: String(FIXED_NOW_MS) }) + "\n"],
      ["pretty_whitespace", JSON.stringify(validIntent, null, 2) + "\n"],
      ["trailing_whitespace", `${intentText} `],
      ["reordered_keys", JSON.stringify(reorderedIntent) + "\n"],
      ["malformed_json", "{not-json\n"],
    ];
    for (const [label, badRaw] of badIntents) {
      await writeFile(intentPath, badRaw, { mode: 0o600 });
      await assert.rejects(
        runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
          env: baseEnv,
          readStatePassword: async () => MOCK_STATE_PW,
          fetch: f.makeLiveHelperFetch({ deployed: () => true, requestedUrls: [] }),
          now: () => FIXED_NOW_MS + 10_000,
        }),
        (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_intent_mismatch" && e.status === 409,
        `expected verify to refuse tampered intent: ${label}`,
      );
      assert.equal(await readFile(intentPath, "utf8"), badRaw, `intent must remain byte-identical for ${label}`);
      await assert.rejects(lstat(completePath), { code: "ENOENT" }, `no completion file may be written for ${label}`);
    }
    await writeFile(intentPath, intentText, { mode: 0o600 });

    // With intact canonical intent + created-only state + live preflight, recovery verify writes 0600 completion with exact intentSha256
    const recovered = await runOperatorSigningHelperCli(
      ["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash],
      {
        env: baseEnv,
        readStatePassword: async () => MOCK_STATE_PW,
        fetch: f.makeLiveHelperFetch({ deployed: () => true, requestedUrls: [] }),
        now: () => FIXED_NOW_MS + 10_000,
      },
    );
    assert.ok(recovered.action === "verify");
    assert.equal(recovered.completeFile, completePath);
    assert.equal((await lstat(completePath)).mode & 0o777, 0o600);
    const completeRaw = await readFile(completePath, "utf8");
    const completeRecord = JSON.parse(completeRaw) as { schema: string; intentSha256: string; profileHash: string };
    assert.equal(completeRecord.schema, "pirate.operator-signing-helper-complete/1");
    assert.equal(completeRecord.intentSha256, hashText(intentText));
    assert.equal(completeRecord.profileHash, pkgOut.profileHash);

    // Second verify remains strictly read-only (does not rewrite completion file)
    const secondVerify = await runOperatorSigningHelperCli(
      ["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash],
      {
        env: baseEnv,
        readStatePassword: async () => MOCK_STATE_PW,
        fetch: f.makeLiveHelperFetch({ deployed: () => true, requestedUrls: [] }),
        now: () => FIXED_NOW_MS + 20_000,
      },
    );
    assert.ok(secondVerify.action === "verify");
    assert.equal("completeFile" in secondVerify, false);
    assert.equal(await readFile(completePath, "utf8"), completeRaw);
  }
});

test("deploy retries only an unavailable live manifest, within a fixed bound, and never repeats the deploy", async (t) => {
  for (const scenario of [
    { label: "recovers", unavailable: 2, manifestReads: 3, code: undefined },
    { label: "exhausted", unavailable: Infinity, manifestReads: 6, code: "operator_signing_manifest_unavailable" },
    { label: "refused at once", unavailable: 0, manifestReads: 1, code: "operator_signing_closure_mismatch" },
    { label: "refused after retry", unavailable: 1, manifestReads: 2, code: "operator_signing_closure_mismatch" },
  ]) {
    const f = await createFixture(t);
    const pkgOut = await runOperatorSigningHelperCli(["--action", "package", "--config", f.configPath], {
      packageHelper: f.mockPackageHelper,
    });
    let alchemyCalls = 0, manifestReads = 0;
    const waits: number[] = [];
    const live = f.makeLiveHelperFetch({
      deployed: () => alchemyCalls > 0,
      requestedUrls: [],
      ...(scenario.code === "operator_signing_closure_mismatch"
        ? { manifestOverride: { closureSha256: "0x" + "ee".repeat(32) } }
        : {}),
    });
    const res = await captureOutput(() =>
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() },
        openSdk: async () => f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW }).sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
        fetch: (async (input, init) => {
          if (alchemyCalls > 0 && String(input) === ORIGIN + OPERATOR_SIGNING_MANIFEST_PATH) {
            manifestReads++;
            if (manifestReads <= scenario.unavailable) return new Response("Not Found", { status: 404 });
          }
          return live(input, init);
        }) as typeof fetch,
        runAlchemy: async ({ cwd, env }) => {
          alchemyCalls++;
          await f.sealAlchemyState(cwd, env.PIRATE_WIZARD_STATE_PASSWORD!);
        },
        now: () => FIXED_NOW_MS,
        wait: async (ms) => { waits.push(ms); },
      }),
    );
    assert.equal(alchemyCalls, 1, scenario.label);
    assert.equal(manifestReads, scenario.manifestReads, scenario.label);
    assert.deepEqual(waits, Array(scenario.manifestReads - 1).fill(5_000), scenario.label);
    await lstat(join(f.journalDir, `signing-helper-intent-${pkgOut.profileHash.slice(2)}.json`));
    const completePath = join(f.journalDir, `signing-helper-complete-${pkgOut.profileHash.slice(2)}.json`);
    if (scenario.code === undefined) {
      assert.equal(res.ok, true, String(res.error));
      await lstat(completePath);
    } else {
      assert.ok(res.error instanceof CommunityError && res.error.code === scenario.code, scenario.label);
      await assert.rejects(lstat(completePath), { code: "ENOENT" }, scenario.label);
    }
  }
});

test("deploy and read-only verify succeed with real encrypted state readback and verifyOperatorSigningHelperPreflight (zero /health probes) and fail closed on drift", async (t) => {
  const f = await createFixture(t);
  const pkgOut = await runOperatorSigningHelperCli(["--action", "package", "--config", f.configPath], {
    packageHelper: f.mockPackageHelper,
  });
  const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), AMBIENT_SECRET: AMBIENT_LEAK };
  const requestedUrls: string[] = [];
  let isDeployed = false;
  let observedEnv: Record<string, string> | undefined;
  let observedArgs: string[] | undefined;
  const mockSdk = f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW });

  const nxdomainErr = new TypeError("fetch failed", {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
  });
  const deployRes = await captureOutput(() =>
    runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
      env: baseEnv,
      openSdk: async () => mockSdk.sdk,
      tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
      fetch: f.makeLiveHelperFetch({ originProbeError: nxdomainErr, deployed: () => isDeployed, requestedUrls }),
      runAlchemy: async ({ cwd, env, args }) => {
        observedEnv = env;
        observedArgs = args;
        assert.equal(cwd, join(f.pkgDir, "deployment"));
        await f.sealAlchemyState(cwd, env.PIRATE_WIZARD_STATE_PASSWORD!);
        isDeployed = true;
      },
      now: () => FIXED_NOW_MS,
    }),
  );
  assert.equal(deployRes.ok, true, String(deployRes.error));
  assertNoLeak(deployRes, MOCK_CF_CRED);
  assertNoLeak(deployRes, MOCK_STATE_PW);
  assert.deepEqual(observedArgs, ["deploy", "--stage", "managed", "--no-input", "--yes"]);
  assert.equal(observedEnv?.MANAGED_SERVICE_PACKAGE_PROFILE, "operator-signing-only");
  assert.equal(observedEnv?.MANAGED_WEB2_PREFIX, PREFIX);
  assert.equal(observedEnv?.MANAGED_WEB2_PLAN_ID, PLAN_ID);
  assert.equal(observedEnv?.MANAGED_WEB2_PACKAGE_DIGEST, pkgOut.packageDigest);
  assert.equal(observedEnv?.CLOUDFLARE_ACCOUNT_ID, ACCOUNT_ID);
  assert.equal(observedEnv?.CLOUDFLARE_API_TOKEN, MOCK_CF_CRED);
  assert.equal(observedEnv?.PIRATE_WIZARD_STATE_PASSWORD, MOCK_STATE_PW);
  assert.equal(observedEnv?.AMBIENT_SECRET, undefined);
  assert.equal(requestedUrls.some((u) => u.includes("/health")), false);
  assert.ok(requestedUrls.includes(`${ORIGIN}/operator-signing?openerOrigin=${encodeURIComponent(OPENER_ORIGIN)}`));
  const deployedSummary = deployRes.value as {
    closureSha256: string; htmlSha256: string; origin: string; intentFile: string; completeFile: string;
  };
  assert.equal(deployedSummary.closureSha256, f.closureSha256);
  assert.equal(deployedSummary.htmlSha256, sha256(f.htmlBytes));
  assert.equal(deployedSummary.origin, ORIGIN);
  const deployedIntentText = await readFile(deployedSummary.intentFile, "utf8");
  const deployedCompleteText = await readFile(deployedSummary.completeFile, "utf8");
  assert.equal((JSON.parse(deployedCompleteText) as { intentSha256: string }).intentSha256, hashText(deployedIntentText));

  // Read-only verify succeeds without calling Alchemy or /health
  const verifyUrls: string[] = [];
  let alchemyOnVerify = 0;
  const verifyRes = await captureOutput(() =>
    runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
      env: baseEnv,
      readStatePassword: async () => MOCK_STATE_PW,
      fetch: f.makeLiveHelperFetch({ deployed: () => true, requestedUrls: verifyUrls }),
      runAlchemy: async () => { alchemyOnVerify++; },
    }),
  );
  assert.equal(verifyRes.ok, true, String(verifyRes.error));
  assert.equal(alchemyOnVerify, 0);
  assert.equal(verifyUrls.some((u) => u.includes("/health")), false);
  assertNoLeak(verifyRes, MOCK_CF_CRED);
  assertNoLeak(verifyRes, MOCK_STATE_PW);

  // verify fails closed on closure digest drift, HTML digest drift, and missing signing purpose
  await assert.rejects(
    runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
      env: baseEnv,
      readStatePassword: async () => MOCK_STATE_PW,
      fetch: f.makeLiveHelperFetch({
        deployed: () => true,
        manifestOverride: { closureSha256: "0x" + "ee".repeat(32) },
        requestedUrls: [],
      }),
    }),
    (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_closure_mismatch",
  );

  await assert.rejects(
    runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
      env: baseEnv,
      readStatePassword: async () => MOCK_STATE_PW,
      fetch: f.makeLiveHelperFetch({
        deployed: () => true,
        htmlOverride: new TextEncoder().encode("<html>tampered</html>"),
        requestedUrls: [],
      }),
    }),
    (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_html_digest_mismatch",
  );

  await assert.rejects(
    runOperatorSigningHelperCli(["--action", "verify", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
      env: baseEnv,
      readStatePassword: async () => MOCK_STATE_PW,
      fetch: f.makeLiveHelperFetch({
        deployed: () => true,
        manifestOverride: { supportedPurposes: ["connect"] },
        requestedUrls: [],
      }),
    }),
    (e: unknown) => e instanceof CommunityError && e.code === "operator_signing_purpose_unsupported",
  );
});

test("deploy without TMPDIR gives Alchemy a private folder and removes it, and uses a chosen TMPDIR unchanged", async (t) => {
  const outer = process.env.TMPDIR;
  t.after(() => { if (outer === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = outer; });
  for (const { label, chosen, fails } of [
    { label: "unset", chosen: undefined, fails: false },
    { label: "unset, failed deploy", chosen: undefined, fails: true },
    { label: "blank", chosen: "", fails: false },
    { label: "set", chosen: "chosen", fails: false },
  ]) {
    const f = await createFixture(t);
    const pkgOut = await runOperatorSigningHelperCli(["--action", "package", "--config", f.configPath], {
      packageHelper: f.mockPackageHelper,
    });
    const folder = chosen && join(f.root, chosen);
    if (folder) await mkdir(folder, { mode: 0o700 });
    if (folder === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = folder;
    let used: string | undefined;
    const res = await captureOutput(() =>
      // No env port: like the real command, this reads the environment of the process.
      runOperatorSigningHelperCli(["--action", "deploy", "--config", f.configPath, "--expected-profile", pkgOut.profileHash], {
        openSdk: async () => f.makeMockSdk({ cfCred: MOCK_CF_CRED, statePw: MOCK_STATE_PW }).sdk,
        tokenPorts: { verify: f.makeVerifyTokenFetch(200), now: () => FIXED_NOW_MS },
        fetch: f.makeLiveHelperFetch({ deployed: () => used !== undefined, requestedUrls: [] }),
        runAlchemy: async ({ cwd, env }) => {
          used = env.TMPDIR!;
          const info = await lstat(used);
          assert.ok(info.isDirectory(), label);
          assert.deepEqual([info.mode & 0o777, info.uid], [0o700, process.getuid!()], label);
          await writeFile(join(used, "left-behind"), "");
          if (fails) throw new Error("synthetic Alchemy failure");
          await f.sealAlchemyState(cwd, env.PIRATE_WIZARD_STATE_PASSWORD!);
        },
        now: () => FIXED_NOW_MS,
      }),
    );
    if (fails) {
      assert.ok(res.error instanceof CommunityError && res.error.code === "operator_signing_deploy_uncertain_preserve_intent", String(res.error));
    } else assert.equal(res.ok, true, `${label}: ${String(res.error)}`);
    assert.ok(used, label);
    if (folder) {
      assert.equal(used, folder);
      await lstat(join(folder, "left-behind"));
      assert.equal(process.env.TMPDIR, folder);
    } else {
      assert.match(used, /^\/tmp\/[^/]+$/, label);
      await assert.rejects(lstat(used), { code: "ENOENT" }, label);
      assert.equal(process.env.TMPDIR, undefined, label);
    }
  }
});
