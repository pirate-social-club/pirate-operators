import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sha256, type Address, type PublicClient } from "viem";
import {
  TEN_YEAR_OWNER_WINDOW_MS,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
} from "../deploy/linux/web2-lifetime-preflight.ts";
import {
  WEB2_STALE_SAFE_MAX_WAIT_MS as AUTHORITY_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS as AUTHORITY_STALE_SAFE_POLL_INTERVAL_MS,
} from "../deploy/linux/web2-profile-authority.ts";
import {
  evaluateProvisioningInputsPreflight,
  formatProvisioningInputsPreflightReport,
  runWeb2ProvisioningPreflightCli,
  WEB2_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS,
  type ProvisioningInputsBundle,
} from "../deploy/linux/web2-provisioning-preflight.ts";
import {
  OPERATOR_SIGNING_CLOSURE_SCHEMA,
  OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  SUPPORTED_SIGNING_PURPOSES,
  type SigningPurpose,
} from "../packages/community-setup/operator-signing-preflight.ts";
import { hashText } from "../packages/community/common.ts";
import {
  policyDocument,
  type HostedPolicy,
} from "../packages/community/hosted-enrollment.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { createHostedEnrollmentService } from "../services/hosted-community-enrollment.ts";
import managedPublishingWorker, {
  operatorSigningClosureSha256,
  type OperatorSigningClosure,
  type OperatorSigningOnlyEnv,
} from "../services/managed-publishing-worker.ts";

const SIGNING_ORIGIN = "https://signing.example.test";
const ENROLL_ORIGIN = "https://enroll.example.test";
const OPENER_ORIGIN = "http://127.0.0.1:4173";
const COOKIE_SENTINEL = "session=opaque-cookie-sentinel-918273";
const SECRET_NOTE_SENTINEL = "opaque-provider-note-445566";
const SIGNING_HTML = "<!doctype html><html><body>operator-signing</body></html>";
const SIGNING_HTML_SHA256 = sha256(new TextEncoder().encode(SIGNING_HTML));

function mintEphemeralCert(dir: string, label: string, days: number): string {
  const keyFile = join(dir, `${label}-key.pem`);
  const certFile = join(dir, `${label}-cert.pem`);
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-nodes", "-days", String(days), "-subj", `/CN=${label}.127.0.0.1`,
      "-keyout", keyFile, "-out", certFile,
    ],
    { stdio: "ignore" },
  );
  return certFile;
}

function makeHostedPolicy(): HostedPolicy {
  const addr1 = `0x${"1".repeat(40)}` as Address;
  const addr2 = `0x${"2".repeat(40)}` as Address;
  const addr3 = `0x${"3".repeat(40)}` as Address;
  return {
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "pilot-preflight",
    serviceOrigin: ENROLL_ORIGIN,
    deployment: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: addr1,
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "a".repeat(40),
      deploymentBlock: 1n,
    },
    registrar: addr2,
    funder: addr3,
    registrarRevision: "1",
    noticeSha256: hashText("pirate-preflight-notice"),
    inviteMaxSeconds: 86_400,
    challengeSeconds: 3_600,
    maxSafeBlockAgeSeconds: 300,
    broadcastRetrySeconds: 60,
    maxBroadcastAttempts: 5,
    registrationGas: "500000",
    topupGas: "21000",
    maxFeePerGas: "1000000000",
    maxPriorityFeePerGas: "100000000",
    extraFeeCeiling: "0",
    extraFeeField: "none",
    globalCeiling: "1000000000000000000",
    communityCeiling: "100000000000000000",
    recipientCeiling: "50000000000000000",
    controllerInitialWei: "10000000000000000",
    publisherInitialWei: "10000000000000000",
  };
}

function makeSigningClosure(purposes: readonly SigningPurpose[] = SUPPORTED_SIGNING_PURPOSES): OperatorSigningClosure {
  return {
    schema: OPERATOR_SIGNING_CLOSURE_SCHEMA,
    origin: SIGNING_ORIGIN,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...purposes].sort() as SigningPurpose[],
    files: [{ path: "/operator-signing", sha256: SIGNING_HTML_SHA256, contentType: "text/html" }],
  };
}

async function startServer(
  t: test.TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const srv = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });
  const addr = srv.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

interface TestHarness {
  dir: string;
  nowMs: number;
  nowSec: number;
  signingLoopback: string;
  signingClosure: OperatorSigningClosure;
  enrollMethods: string[];
  enrollOverride: { status: number; body: Record<string, unknown> } | null;
  wizardView: Record<string, unknown>;
  wizardRequests: number;
  wizardReceivedCookies: string[];
  rpcChainIdHex: string;
  rpcSafeTimestampsSec: number[];
  rpcSafeCallCount: number;
  rpcCalls: number;
  dnsRecords: string[];
  bundle: ProvisioningInputsBundle;
  fetch: typeof fetch;
  resolveDns: (hostname: string) => Promise<string[]>;
}

async function createHarness(t: test.TestContext): Promise<TestHarness> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pirate-provisioning-preflight-")));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const cert10y = mintEphemeralCert(dir, "upstream-10y", 3650);
  const ca10y = mintEphemeralCert(dir, "upstream-ca-10y", 3650);
  const ingressCa10y = mintEphemeralCert(dir, "ingress-ca-10y", 3650);
  const nowMs = Date.now() + 2_000;
  const nowSec = Math.floor(nowMs / 1_000);
  const policy = makeHostedPolicy();
  const defaultClosure = makeSigningClosure();

  const state: Omit<TestHarness, "signingLoopback" | "bundle" | "fetch" | "resolveDns"> = {
    dir,
    nowMs,
    nowSec,
    signingClosure: defaultClosure,
    enrollMethods: [],
    enrollOverride: null,
    wizardView: {
      mediaStorage: {
        state: "saved",
        generation: 2,
        pinCount: 14,
        observation: { outcome: "ok", checkedAt: nowMs - 5_000, pinCount: 14 },
      },
      speechCredential: {
        state: "saved",
        generation: 3,
        observation: { outcome: "ok", checkedAt: nowMs - 5_000 },
      },
    },
    wizardRequests: 0,
    wizardReceivedCookies: [],
    rpcChainIdHex: "0x18c7",
    rpcSafeTimestampsSec: [nowSec - 30],
    rpcSafeCallCount: 0,
    rpcCalls: 0,
    dnsRecords: ["203.0.113.42"],
  };

  type WorkerFetchReq = Parameters<NonNullable<typeof managedPublishingWorker.fetch>>[0];
  const signingLoopback = await startServer(t, async (req, res) => {
    const workerReq = new Request(SIGNING_ORIGIN + (req.url ?? "/"), {
      method: req.method ?? "GET",
      headers: { host: new URL(SIGNING_ORIGIN).host },
    });
    const env: OperatorSigningOnlyEnv = {
      MANAGED_PUBLISHING_PROFILE: "operator-signing-only",
      OPERATOR_SIGNING_PROFILE_JSON: JSON.stringify(state.signingClosure),
      ASSETS: {
        fetch: async (input: string | URL | Request) => {
          const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (new URL(raw).pathname === "/operator-signing") {
            return new Response(SIGNING_HTML, { status: 200, headers: { "content-type": "text/html" } });
          }
          return new Response("not found", { status: 404 });
        },
      } as unknown as Fetcher,
    };
    const workerRes = await managedPublishingWorker.fetch(workerReq as unknown as WorkerFetchReq, env);
    const body = Buffer.from(await workerRes.arrayBuffer());
    res.writeHead(workerRes.status, { "content-type": workerRes.headers.get("content-type") ?? "application/octet-stream" });
    res.end(body);
  });

  const enrollService = createHostedEnrollmentService({
    db: {} as unknown as D1Database,
    policy,
    client: {} as unknown as PublicClient,
    now: () => Math.floor(state.nowMs / 1_000),
    registrar: { address: policy.registrar, signTransaction: async () => { throw new Error("unexpected_sign"); } },
    funder: { address: policy.funder, signTransaction: async () => { throw new Error("unexpected_sign"); } },
    readConfiguration: async () => { throw new Error("unexpected_read"); },
  });

  const enrollLoopback = await startServer(t, async (req, res) => {
    state.enrollMethods.push(req.method ?? "UNKNOWN");
    if (state.enrollOverride) {
      res.writeHead(state.enrollOverride.status, { "content-type": "application/json" });
      res.end(JSON.stringify(state.enrollOverride.body));
      return;
    }
    const workerReq = new Request(ENROLL_ORIGIN + (req.url ?? "/"), { method: req.method ?? "GET" });
    const workerRes = await enrollService(workerReq);
    const body = Buffer.from(await workerRes.arrayBuffer());
    res.writeHead(workerRes.status, { "content-type": workerRes.headers.get("content-type") ?? "application/json" });
    res.end(body);
  });

  const wizardOrigin = await startServer(t, (req, res) => {
    state.wizardRequests++;
    if (req.headers.cookie) state.wizardReceivedCookies.push(req.headers.cookie);
    if (req.url === "/api/web2/state" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json", "x-pirate-service-home": "matched" });
      res.end(JSON.stringify({ view: state.wizardView }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const rpcUrl = await startServer(t, (req, res) => {
    state.rpcCalls += 1;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
      if (parsed.method === "eth_chainId") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: state.rpcChainIdHex }));
        return;
      }
      if (parsed.method === "eth_getBlockByNumber") {
        const idx = Math.min(state.rpcSafeCallCount, state.rpcSafeTimestampsSec.length - 1);
        state.rpcSafeCallCount += 1;
        const ts = parsed.params[0] === "latest" ? nowSec - 1 : state.rpcSafeTimestampsSec[idx]!;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { timestamp: `0x${ts.toString(16)}` } }));
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });

  const routedFetch: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl.startsWith(SIGNING_ORIGIN)) return globalThis.fetch(signingLoopback + rawUrl.slice(SIGNING_ORIGIN.length), init);
    if (rawUrl.startsWith(ENROLL_ORIGIN)) return globalThis.fetch(enrollLoopback + rawUrl.slice(ENROLL_ORIGIN.length), init);
    return globalThis.fetch(input, init);
  };

  const bundle: ProvisioningInputsBundle = {
    lifetimes: {
      hostProvisionConfig: {
        signingOrigin: SIGNING_ORIGIN,
        rpcTransportUrl: rpcUrl,
        dns: { serverIpv4: "203.0.113.42" },
        tls: { upstreamCaFile: ca10y, canonicalIngressCaFile: ingressCa10y },
        wizard: {
          policy: policyDocument(policy),
          deployment: { chainId: 6343, freshness: { maxSafeBlockAgeSeconds: 300 } },
        },
        bindingPolicyBody: {
          origin: "https://community.example.test",
          issuedAt: nowMs,
          expiresAt: nowMs + TEN_YEAR_OWNER_WINDOW_MS,
          graph: { tls: { certificateFile: cert10y } },
        },
      },
      hostAdmission: { issuedAt: nowMs, expiresAt: nowMs + TEN_YEAR_OWNER_WINDOW_MS },
      ownerPublishingGrant: { validFrom: nowSec - 60, expiresAt: nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS },
    },
    signingHelper: {
      signingOrigin: SIGNING_ORIGIN,
      expectedClosureSha256: operatorSigningClosureSha256(defaultClosure),
      openerOrigin: OPENER_ORIGIN,
    },
    wizard: { origin: wizardOrigin },
  };

  return Object.assign(state, {
    signingLoopback,
    bundle,
    fetch: routedFetch,
    resolveDns: async () => [...state.dnsRecords],
  });
}

test("full green pass against real managedPublishingWorker and createHostedEnrollmentService emits unified table and leaks zero cookies", async (t) => {
  const fx = await createHarness(t);
  assert.equal(WEB2_STALE_SAFE_POLL_INTERVAL_MS, AUTHORITY_STALE_SAFE_POLL_INTERVAL_MS);
  assert.equal(WEB2_STALE_SAFE_MAX_WAIT_MS, AUTHORITY_STALE_SAFE_MAX_WAIT_MS);
  assert.equal(WEB2_STALE_SAFE_POLL_INTERVAL_MS, 5_000);
  assert.equal(WEB2_STALE_SAFE_MAX_WAIT_MS, 600_000);

  // Prove bare GET /operator-signing without openerOrigin returns HTTP 404 on the real Worker.
  const bareRes = await fx.fetch(`${SIGNING_ORIGIN}/operator-signing`, { method: "GET", redirect: "manual" });
  assert.equal(bareRes.status, 404);
  await bareRes.body?.cancel();

  // Prove GET /operator-signing?openerOrigin=... returns HTTP 200 on the real Worker.
  const popupRes = await fx.fetch(`${SIGNING_ORIGIN}/operator-signing?openerOrigin=${encodeURIComponent(OPENER_ORIGIN)}`, { method: "GET", redirect: "manual" });
  assert.equal(popupRes.status, 200);
  await popupRes.body?.cancel();

  const freshWaitLines: string[] = [];
  const report = await evaluateProvisioningInputsPreflight(fx.bundle, {
    nowMs: fx.nowMs,
    fetch: fx.fetch,
    resolveDns: fx.resolveDns,
    cookieHeader: COOKIE_SENTINEL,
    onWaitStart: (line) => freshWaitLines.push(line),
  });
  assert.equal(freshWaitLines.length, 0);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.refusals.length, 0);
  assert.equal(report.waiting.length, 0);
  assert.deepEqual(fx.wizardReceivedCookies, [COOKIE_SENTINEL]);
  assert.deepEqual(fx.enrollMethods, ["GET"]);

  for (const section of ["lifetimes", "signing_helper", "enrollment", "wizard_providers", "paired_service", "rpc", "dns"]) {
    assert(report.rows.some((r) => r.section === section && r.status === "PASS"), `expected PASS row in ${section}`);
  }
  const enrollRow = report.rows.find((r) => r.section === "enrollment");
  assert.equal(enrollRow?.detail, "reachable (HTTP 404 not_found on unknown path); policy/chain cannot be verified remotely");
  assert(report.rows.find((r) => r.check === "storage_provider")?.detail.includes("providers accepted when saved per Wizard (not a fresh provider check): gen=2 pins=14"));
  assert(report.rows.find((r) => r.check === "speech_provider")?.detail.includes("providers accepted when saved per Wizard (not a fresh provider check): gen=3"));

  const text = formatProvisioningInputsPreflightReport(report);
  assert(text.includes("section | check | status | detail"));
  assert(text.includes("exitCode=0"));
  assert(!text.includes(COOKIE_SENTINEL));
  assert(!JSON.stringify(report).includes(COOKIE_SENTINEL));
});

test("missing hostAdmission is refused with REFUSE_MISSING", async (t) => {
  const fx = await createHarness(t);
  delete fx.bundle.lifetimes!.hostAdmission;
  const report = await evaluateProvisioningInputsPreflight(fx.bundle, { nowMs: fx.nowMs, fetch: fx.fetch, resolveDns: fx.resolveDns });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.equal(report.rows.find((r) => r.section === "lifetimes" && r.check === "host_admission")?.status, "REFUSE_MISSING");
});

test("signing helper missing openerOrigin, closure mismatch, and missing purpose are refused", async (t) => {
  const fxNoOpener = await createHarness(t);
  delete fxNoOpener.bundle.signingHelper!.openerOrigin;
  const r0 = await evaluateProvisioningInputsPreflight(fxNoOpener.bundle, { nowMs: fxNoOpener.nowMs, fetch: fxNoOpener.fetch, resolveDns: fxNoOpener.resolveDns });
  assert.equal(r0.ok, false);
  assert.equal(r0.rows.find((r) => r.section === "signing_helper" && r.check === "opener_origin")?.status, "REFUSE_MISSING_EVIDENCE");

  const fxMismatch = await createHarness(t);
  fxMismatch.bundle.signingHelper!.expectedClosureSha256 = hashText("wrong-closure-digest");
  const r1 = await evaluateProvisioningInputsPreflight(fxMismatch.bundle, { nowMs: fxMismatch.nowMs, fetch: fxMismatch.fetch, resolveDns: fxMismatch.resolveDns });
  assert.equal(r1.ok, false);
  assert.equal(r1.rows.find((r) => r.section === "signing_helper" && r.check === "manifest_closure")?.status, "REFUSE_MISMATCH");

  const fxPurpose = await createHarness(t);
  const reducedPurposes = SUPPORTED_SIGNING_PURPOSES.filter((p) => p !== "enrollment");
  fxPurpose.signingClosure = makeSigningClosure(reducedPurposes);
  fxPurpose.bundle.signingHelper!.expectedClosureSha256 = operatorSigningClosureSha256(fxPurpose.signingClosure);
  const r2 = await evaluateProvisioningInputsPreflight(fxPurpose.bundle, { nowMs: fxPurpose.nowMs, fetch: fxPurpose.fetch, resolveDns: fxPurpose.resolveDns });
  assert.equal(r2.ok, false);
  const r2Row = r2.rows.find((r) => r.section === "signing_helper" && r.check === "manifest_closure");
  assert.equal(r2Row?.status, "REFUSE_MISMATCH");
  assert.equal(r2Row?.detail, "operator_signing_purpose_unsupported");
});

test("enrollment unexpected status or non-not_found 404 body is refused with zero POST requests", async (t) => {
  const fx200 = await createHarness(t);
  fx200.enrollOverride = { status: 200, body: { ok: true } };
  const r1 = await evaluateProvisioningInputsPreflight(fx200.bundle, { nowMs: fx200.nowMs, fetch: fx200.fetch, resolveDns: fx200.resolveDns });
  assert.equal(r1.ok, false);
  assert.equal(r1.rows.find((r) => r.section === "enrollment")?.status, "REFUSE_MISMATCH");
  assert(fx200.enrollMethods.every((m) => m === "GET"));

  const fxBad404 = await createHarness(t);
  fxBad404.enrollOverride = { status: 404, body: { error: "different_error" } };
  const r2 = await evaluateProvisioningInputsPreflight(fxBad404.bundle, { nowMs: fxBad404.nowMs, fetch: fxBad404.fetch, resolveDns: fxBad404.resolveDns });
  assert.equal(r2.ok, false);
  assert.equal(r2.rows.find((r) => r.section === "enrollment")?.status, "REFUSE_MISMATCH");
  assert(fxBad404.enrollMethods.every((m) => m === "GET"));
});

test("wizard cookie forbidden in bundle JSON, refused over non-HTTPS non-loopback origin, and provider refusals leak zero secrets", async (t) => {
  const fxBundleCookie = await createHarness(t);
  (fxBundleCookie.bundle.wizard as Record<string, unknown>).cookieHeader = COOKIE_SENTINEL;
  const r0 = await evaluateProvisioningInputsPreflight(fxBundleCookie.bundle, { nowMs: fxBundleCookie.nowMs, fetch: fxBundleCookie.fetch, resolveDns: fxBundleCookie.resolveDns });
  assert.equal(r0.ok, false);
  assert.equal(r0.rows.find((r) => r.check === "storage_provider")?.status, "REFUSE_MISMATCH");
  assert.equal(r0.rows.find((r) => r.check === "storage_provider")?.detail, "cookie fields forbidden in evidence JSON");
  assert(!JSON.stringify(r0).includes(COOKIE_SENTINEL));

  const fxHttp = await createHarness(t);
  fxHttp.bundle.wizard = { origin: "http://example.com" };
  let externalFetchCalled = false;
  const guardedFetch: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl.startsWith("http://example.com")) externalFetchCalled = true;
    return fxHttp.fetch(input, init);
  };
  const rHttp = await evaluateProvisioningInputsPreflight(fxHttp.bundle, {
    nowMs: fxHttp.nowMs, fetch: guardedFetch, resolveDns: fxHttp.resolveDns, wizardCookie: COOKIE_SENTINEL,
  });
  assert.equal(externalFetchCalled, false);
  assert.equal(rHttp.ok, false);
  assert.equal(rHttp.rows.find((r) => r.check === "storage_provider")?.status, "REFUSE_MISMATCH");
  assert.equal(rHttp.rows.find((r) => r.check === "storage_provider")?.detail, "refusing to send wizard cookie over non-HTTPS non-loopback origin");

  const fxDeclined = await createHarness(t);
  fxDeclined.wizardView = {
    mediaStorage: { state: "saved", generation: 1, observation: { outcome: "declined", checkedAt: fxDeclined.nowMs } },
    speechCredential: {
      state: "saved", generation: 1,
      observation: { outcome: "declined", checkedAt: fxDeclined.nowMs, refusal: { reason: "invalid_key", extra: SECRET_NOTE_SENTINEL } },
    },
  };
  const r1 = await evaluateProvisioningInputsPreflight(fxDeclined.bundle, {
    nowMs: fxDeclined.nowMs, fetch: fxDeclined.fetch, resolveDns: fxDeclined.resolveDns, wizardCookie: COOKIE_SENTINEL,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.rows.find((r) => r.check === "storage_provider")?.status, "REFUSE_PROVIDER_REJECTED");
  const speechRow = r1.rows.find((r) => r.check === "speech_provider");
  assert.equal(speechRow?.status, "REFUSE_PROVIDER_REJECTED");
  assert.equal(speechRow?.detail, "speechCredential declined (invalid_key)");
  const serialized = JSON.stringify(r1) + formatProvisioningInputsPreflightReport(r1);
  assert(!serialized.includes(COOKIE_SENTINEL));
  assert(!serialized.includes(SECRET_NOTE_SENTINEL));

  const fxEmpty = await createHarness(t);
  fxEmpty.wizardView = {
    mediaStorage: { state: "empty" },
    speechCredential: { state: "saved", generation: 1, observation: { outcome: "unavailable", checkedAt: fxEmpty.nowMs } },
  };
  const r2 = await evaluateProvisioningInputsPreflight(fxEmpty.bundle, { nowMs: fxEmpty.nowMs, fetch: fxEmpty.fetch, resolveDns: fxEmpty.resolveDns });
  assert.equal(r2.ok, false);
  assert.equal(r2.rows.find((r) => r.check === "storage_provider")?.status, "REFUSE_MISSING_EVIDENCE");
  assert.equal(r2.rows.find((r) => r.check === "speech_provider")?.status, "REFUSE_UNREACHABLE");
});

test("setup preflight checks a fresh latest head when safe stops advancing", async (t) => {
  const fx = await createHarness(t);
  fx.rpcSafeTimestampsSec = [fx.nowSec - 900];
  const bundle = { ...fx.bundle, rpc: { ...fx.bundle.rpc, confirmation: "included" as const } };
  const result = await evaluateProvisioningInputsPreflight(bundle, {
    now: () => fx.nowMs,
    sleep: async () => assert.fail("setup must not wait on safe"),
    fetch: fx.fetch,
    resolveDns: fx.resolveDns,
  });
  assert.equal(result.ok, true);
  assert.equal(result.rows.find((r) => r.section === "rpc" && r.check === "latest_block_age")?.status, "PASS");
  assert.equal(result.rows.some((r) => r.check === "safe_block_age"), false);
});

test("RPC stale safe block recovers to PASS with waited seconds, and exhausted wait returns WAITING without fault", async (t) => {
  const fxRecover = await createHarness(t);
  let clockRecover = fxRecover.nowMs;
  const recoverWaitLines: string[] = [];
  fxRecover.rpcSafeTimestampsSec = [fxRecover.nowSec - 600, fxRecover.nowSec - 600, fxRecover.nowSec - 10];
  const rRecover = await evaluateProvisioningInputsPreflight(fxRecover.bundle, {
    now: () => clockRecover,
    sleep: async (ms) => { clockRecover += ms; },
    staleSafePollIntervalMs: 5_000,
    staleSafeMaxWaitMs: 30_000,
    onWaitStart: (line) => recoverWaitLines.push(line),
    fetch: fxRecover.fetch,
    resolveDns: fxRecover.resolveDns,
  });
  assert.equal(rRecover.ok, true);
  assert.equal(rRecover.exitCode, 0);
  assert.equal(recoverWaitLines.length, 1);
  assert.equal(recoverWaitLines[0], "Waiting for fresh safe block (age 600s > 300s; polling every 5s up to 30s)\n");
  const recRow = rRecover.rows.find((r) => r.section === "rpc" && r.check === "safe_block_age");
  assert.equal(recRow?.status, "PASS");
  assert(recRow?.detail.includes("(waited 10s)"), `expected waited 10s in ${recRow?.detail}`);

  const fxWait = await createHarness(t);
  let clockWait = fxWait.nowMs;
  const exhaustedWaitLines: string[] = [];
  fxWait.rpcSafeTimestampsSec = [fxWait.nowSec - 600];
  const rWait = await evaluateProvisioningInputsPreflight(fxWait.bundle, {
    now: () => clockWait,
    sleep: async (ms) => { clockWait += ms; },
    staleSafePollIntervalMs: 5_000,
    staleSafeMaxWaitMs: 15_000,
    onWaitStart: (line) => exhaustedWaitLines.push(line),
    fetch: fxWait.fetch,
    resolveDns: fxWait.resolveDns,
  });
  assert.equal(rWait.ok, false);
  assert.equal(rWait.exitCode, 1);
  assert.equal(rWait.refusals.length, 0);
  assert.equal(rWait.waiting.length, 1);
  assert.equal(exhaustedWaitLines.length, 1);
  assert.equal(exhaustedWaitLines[0], "Waiting for fresh safe block (age 600s > 300s; polling every 5s up to 15s)\n");
  const waitRow = rWait.rows.find((r) => r.section === "rpc" && r.check === "safe_block_age");
  assert.equal(waitRow?.status, "WAITING");
  assert(waitRow?.detail.includes("run again without fault"));
  assert(formatProvisioningInputsPreflightReport(rWait).startsWith("Web2 Provisioning Inputs Preflight (WAITING)"));

  const fxChain = await createHarness(t);
  fxChain.rpcChainIdHex = "0x7a69";
  const rChain = await evaluateProvisioningInputsPreflight(fxChain.bundle, { nowMs: fxChain.nowMs, fetch: fxChain.fetch, resolveDns: fxChain.resolveDns });
  assert.equal(rChain.ok, false);
  assert.equal(rChain.rows.find((r) => r.section === "rpc" && r.check === "chain_id")?.status, "REFUSE_MISMATCH");

  // Negative control: rpc.maxSafeBlockAgeSeconds=600 cannot override policy=300 and deployment.freshness="300".
  const fxAgeOverride = await createHarness(t);
  const hostCfg = fxAgeOverride.bundle.lifetimes!.hostProvisionConfig as { wizard: { deployment: { freshness: { maxSafeBlockAgeSeconds: string | number } } } };
  hostCfg.wizard.deployment.freshness.maxSafeBlockAgeSeconds = "300";
  fxAgeOverride.bundle.rpc = { maxSafeBlockAgeSeconds: 600 };
  fxAgeOverride.rpcSafeTimestampsSec = [fxAgeOverride.nowSec - 450];
  const rAgeOverride = await evaluateProvisioningInputsPreflight(fxAgeOverride.bundle, { nowMs: fxAgeOverride.nowMs, fetch: fxAgeOverride.fetch, resolveDns: fxAgeOverride.resolveDns });
  assert.equal(rAgeOverride.ok, false);
  assert.equal(rAgeOverride.exitCode, 1);
  assert.equal(fxAgeOverride.rpcCalls, 0);
  const ageRow = rAgeOverride.rows.find((r) => r.section === "rpc" && r.check === "safe_block_age");
  assert.equal(ageRow?.status, "REFUSE_MISMATCH");
  assert(ageRow?.detail.includes("rpc.maxSafeBlockAgeSeconds=600"));
  assert(ageRow?.detail.includes("policy.maxSafeBlockAgeSeconds=300"));

  // Negative control: rpc.expectedChainId disagreement with policy/deployment refuses with zero RPC calls.
  const fxChainOverride = await createHarness(t);
  fxChainOverride.bundle.rpc = { expectedChainId: 31337 };
  const rChainOverride = await evaluateProvisioningInputsPreflight(fxChainOverride.bundle, { nowMs: fxChainOverride.nowMs, fetch: fxChainOverride.fetch, resolveDns: fxChainOverride.resolveDns });
  assert.equal(rChainOverride.ok, false);
  assert.equal(fxChainOverride.rpcCalls, 0);
  const chainOverrideRow = rChainOverride.rows.find((r) => r.section === "rpc" && r.check === "chain_id");
  assert.equal(chainOverrideRow?.status, "REFUSE_MISMATCH");
  assert(chainOverrideRow?.detail.includes("rpc.expectedChainId=31337"));
});

test("DNS mismatch names whether DNS or expected host had extra addresses, and missing records refuse", async (t) => {
  const fxBoth = await createHarness(t);
  fxBoth.dnsRecords = ["198.51.100.99"];
  const r1 = await evaluateProvisioningInputsPreflight(fxBoth.bundle, { nowMs: fxBoth.nowMs, fetch: fxBoth.fetch, resolveDns: fxBoth.resolveDns });
  assert.equal(r1.ok, false);
  const row1 = r1.rows.find((r) => r.section === "dns");
  assert.equal(row1?.status, "REFUSE_MISMATCH");
  assert(row1?.detail.includes("DNS had extra address(es) [198.51.100.99]"));
  assert(row1?.detail.includes("expected host had extra address(es) [203.0.113.42]"));

  const fxDnsExtra = await createHarness(t);
  fxDnsExtra.dnsRecords = ["203.0.113.42", "198.51.100.88"];
  const r2 = await evaluateProvisioningInputsPreflight(fxDnsExtra.bundle, { nowMs: fxDnsExtra.nowMs, fetch: fxDnsExtra.fetch, resolveDns: fxDnsExtra.resolveDns });
  const row2 = r2.rows.find((r) => r.section === "dns");
  assert.equal(row2?.status, "REFUSE_MISMATCH");
  assert(row2?.detail.includes("DNS had extra address(es) [198.51.100.88]"));
  assert(!row2?.detail.includes("expected host had extra"));

  const fxEmpty = await createHarness(t);
  fxEmpty.dnsRecords = [];
  const r3 = await evaluateProvisioningInputsPreflight(fxEmpty.bundle, { nowMs: fxEmpty.nowMs, fetch: fxEmpty.fetch, resolveDns: fxEmpty.resolveDns });
  assert.equal(r3.ok, false);
  assert.equal(r3.rows.find((r) => r.section === "dns")?.status, "REFUSE_MISSING_EVIDENCE");

  // Definitive A + AAAA handling via dnsResolvers: ENODATA on AAAA passes, ESERVFAIL refuses.
  const makeDnsErr = (code: string) => Object.assign(new Error(code), { code });
  const fxEnodata = await createHarness(t);
  const rEnodata = await evaluateProvisioningInputsPreflight(fxEnodata.bundle, {
    nowMs: fxEnodata.nowMs,
    fetch: fxEnodata.fetch,
    dnsResolvers: {
      resolve4: async () => ["203.0.113.42"],
      resolve6: async () => { throw makeDnsErr("ENODATA"); },
    },
  });
  assert.equal(rEnodata.ok, true);
  assert.equal(rEnodata.rows.find((r) => r.section === "dns")?.status, "PASS");

  const fxServfail = await createHarness(t);
  const rServfail = await evaluateProvisioningInputsPreflight(fxServfail.bundle, {
    nowMs: fxServfail.nowMs,
    fetch: fxServfail.fetch,
    dnsResolvers: {
      resolve4: async () => ["203.0.113.42"],
      resolve6: async () => { throw makeDnsErr("ESERVFAIL"); },
    },
  });
  assert.equal(rServfail.ok, false);
  assert.equal(rServfail.rows.find((r) => r.section === "dns")?.status, "REFUSE_UNREACHABLE");
});

test("streamed otherwise-passing Wizard JSON exceeding 256 KiB cancels stream early and refuses cleanly", async (t) => {
  const fx = await createHarness(t);
  const encoder = new TextEncoder();
  const prefix = JSON.stringify({
    view: {
      mediaStorage: { state: "saved", generation: 1, observation: { outcome: "ok", pinCount: 1 } },
      speechCredential: { state: "saved", generation: 1, observation: { outcome: "ok" } },
      pad: "",
    },
  }).slice(0, -3);
  const padChunk = "a".repeat(32 * 1024);
  const totalChunks = 32;
  let chunksEmitted = 0;
  let cancelled = false;
  const wizardOrigin = fx.bundle.wizard!.origin!;

  const streamingFetch: typeof fetch = (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl === `${wizardOrigin}/api/web2/state`) {
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (chunksEmitted === 0) {
            chunksEmitted += 1;
            ctrl.enqueue(encoder.encode(prefix + padChunk));
            return;
          }
          if (chunksEmitted < totalChunks) {
            chunksEmitted += 1;
            ctrl.enqueue(encoder.encode(padChunk));
            return;
          }
          ctrl.enqueue(encoder.encode('"}}'));
          ctrl.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "application/json" } }));
    }
    return fx.fetch(input, init);
  };

  const report = await evaluateProvisioningInputsPreflight(fx.bundle, {
    nowMs: fx.nowMs,
    fetch: streamingFetch,
    resolveDns: fx.resolveDns,
  });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.equal(cancelled, true);
  assert(chunksEmitted < totalChunks, `expected early stream cancel before ${totalChunks} chunks, got ${chunksEmitted}`);
  assert.equal(report.rows.find((r) => r.check === "storage_provider")?.status, "REFUSE_MISSING_EVIDENCE");
  assert.equal(report.rows.find((r) => r.check === "speech_provider")?.status, "REFUSE_MISSING_EVIDENCE");
});

test("CLI rejects cookie handoff at any file mode and repeats every host check without a Wizard request", async (t) => {
  const fx = await createHarness(t);
  const passPath = join(fx.dir, "pass-inputs.json");
  await writeFile(passPath, JSON.stringify(fx.bundle), "utf8");

  const openCookiePath = join(fx.dir, "cookie-0644.txt");
  await writeFile(openCookiePath, `${COOKIE_SENTINEL}\n`, "utf8");
  await chmod(openCookiePath, 0o644);
  let openErr = "";
  const openRes = await runWeb2ProvisioningPreflightCli(
    ["--bundle", passPath, "--wizard-cookie-file", openCookiePath, "--now-ms", String(fx.nowMs)],
    { stdout: () => {}, stderr: (s) => (openErr += s) },
    { fetch: fx.fetch, resolveDns: fx.resolveDns },
  );
  assert.equal(openRes.ok, false);
  assert.equal(openRes.exitCode, 1);
  assert.equal(openRes.error, "web2_provisioning_preflight_cli_args_invalid");
  assert(!openErr.includes(COOKIE_SENTINEL));

  const privateCookiePath = join(fx.dir, "cookie-0600.txt");
  await writeFile(privateCookiePath, `${COOKIE_SENTINEL}\n`, "utf8");
  await chmod(privateCookiePath, 0o600);
  const refused = await runWeb2ProvisioningPreflightCli(
    ["--bundle", passPath, "--wizard-cookie-file", privateCookiePath],
    { stdout: () => {}, stderr: (s) => (openErr += s) },
  );
  assert.equal(refused.error, "web2_provisioning_preflight_cli_args_invalid");
  assert(!openErr.includes(COOKIE_SENTINEL));
  const conflict = await runWeb2ProvisioningPreflightCli(
    ["--bundle", passPath, "--server-only"], { stdout: () => {}, stderr: () => {} },
  );
  assert.equal(conflict.ok, false);
  delete fx.bundle.wizard;
  await writeFile(passPath, JSON.stringify(fx.bundle), "utf8");
  let jsonOut = "";
  const passRes = await runWeb2ProvisioningPreflightCli(
    ["--bundle", passPath, "--server-only", "--json", "--now-ms", String(fx.nowMs)],
    { stdout: (s) => (jsonOut += s), stderr: () => {} },
    { fetch: fx.fetch, resolveDns: fx.resolveDns },
  );
  assert.equal(passRes.ok, true);
  assert.equal(passRes.exitCode, 0);
  assert.equal(fx.wizardRequests, 0);
  assert.deepEqual(fx.wizardReceivedCookies, []);
  const sections = new Set(passRes.report?.rows.map((row) => row.section));
  assert.deepEqual(sections, new Set(["lifetimes", "signing_helper", "enrollment", "rpc", "dns"]));
  assert(!jsonOut.includes(COOKIE_SENTINEL));
  const parsed = JSON.parse(jsonOut) as { ok: boolean; exitCode: number };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.exitCode, 0);

  const failBundle = structuredClone(fx.bundle);
  delete failBundle.lifetimes!.hostAdmission;
  const failPath = join(fx.dir, "fail-inputs.json");
  await writeFile(failPath, JSON.stringify(failBundle), "utf8");

  let textOut = "";
  const failRes = await runWeb2ProvisioningPreflightCli(
    ["--bundle", failPath, "--server-only", "--now-ms", String(fx.nowMs)],
    { stdout: (s) => (textOut += s), stderr: () => {} },
    { fetch: fx.fetch, resolveDns: fx.resolveDns },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 1);
  assert(textOut.includes("REFUSE_MISSING"));
  assert(textOut.includes("exitCode=1"));
});
