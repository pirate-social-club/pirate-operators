import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { test } from "node:test";
import { getAddress, verifyTypedData, type Address, type Hex, type TypedDataDefinition } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonicalDigest, signRecord, verifyRecord } from "../../../deploy/linux/installed-records.ts";
import { verifyLoginOffline } from "../../../harness/login-verifier.ts";
import { hashJson } from "../../../packages/community/common.ts";
import { ordinarySignInMessage } from "../../../packages/community/ordinary-sign-in.ts";
import {
  createSiteIssuer,
  siteEvidenceLoginRoute,
  siteEvidenceLogoutRoute,
  type SiteLogin,
  type SiteLoginRouteSource,
  type SiteRequest,
} from "../../../central/site-evidence/issuer.ts";
import {
  MOSS_WINDOW_PROTOCOL,
  checkedMossWindowRequest,
  mossSigningPurpose,
} from "../src/web2-moss-window.ts";
import { checkedSigningRequest } from "../src/web2-primary-signing.ts";
import {
  SITE_LOGIN_REQUEST_SCHEMA,
  SITE_LOGIN_SCOPE,
  checkedSiteLoginData,
  siteLoginRequestDigest,
  type SiteLoginRequestData,
} from "../src/web2-site-login.ts";
import { createWeb2Wallet } from "../src/web2-wallet.ts";

const OPENER_ORIGIN = "http://localhost:8789";
const SIGNING_ORIGIN = "https://signing.fixture.example";
const SITE_ORIGIN = "https://community.example";
const AUDIENCE = "https://service.example";
const SOURCE_HEAD = "a".repeat(40);
const SHIPMENT_SHA = "b".repeat(64);

const pair = generateKeyPairSync("ed25519");
const key = pair.privateKey.export({ type: "pkcs8", format: "der" });
const trust = {
  keyId: "central-service",
  spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
};
const release = {
  network: "testnet",
  audience: AUDIENCE,
  sourceHead: SOURCE_HEAD,
  shipmentSha256: SHIPMENT_SHA,
  trust,
};

const accountA = privateKeyToAccount(generatePrivateKey());
const accountB = privateKeyToAccount(generatePrivateKey());
const controllerA = accountA.address.toLowerCase() as Address;
const controllerB = accountB.address.toLowerCase() as Address;

function randomHex64() {
  return randomBytes(32).toString("hex");
}

function randomChannel(): Hex {
  return ("0x" + randomBytes(32).toString("hex")) as Hex;
}

function makeSiteRequest(nonce = randomHex64()): SiteRequest {
  return {
    schema: "pirate.web2-site-request/1",
    chainId: 6343,
    audience: AUDIENCE,
    nonce,
    origin: SITE_ORIGIN,
    hostnameMode: "web2",
    installationId: randomBytes(16).toString("hex"),
    shipmentSha256: SHIPMENT_SHA,
    uid: 1000,
    service: `${AUDIENCE}/install/v1/${SOURCE_HEAD}`,
    draft: {
      hostname: "community.example",
      serverIpv4: "93.184.216.34",
      features: ["telegram"],
      comments: false,
    },
  };
}

function makeWindowRequest(
  data: SiteLoginRequestData,
  expectedController: Address | null,
  overrides: Partial<{
    channel: Hex;
    openerOrigin: string;
    signingOrigin: string;
    requestDigest: Hex;
  }> = {},
) {
  const channel = overrides.channel ?? randomChannel();
  const openerOrigin = overrides.openerOrigin ?? OPENER_ORIGIN;
  const signingOrigin = overrides.signingOrigin ?? SIGNING_ORIGIN;
  const requestDigest =
    overrides.requestDigest ??
    siteLoginRequestDigest({
      channel,
      openerOrigin,
      signingOrigin,
      expectedController,
      data,
    });
  return {
    protocol: MOSS_WINDOW_PROTOCOL,
    kind: "request" as const,
    channel,
    requestDigest,
    purpose: "site-login" as const,
    expectedController,
    network: "testnet" as const,
    data,
  };
}

test("site-login request validation enforces installer scope, stage, controller rules, origin allowlist, and digest binding", () => {
  const requestSha256 = randomHex64();
  const nonce = randomHex64();

  const firstLoginData: SiteLoginRequestData = {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "login",
    stage: "draft",
    origin: SITE_ORIGIN,
    requestSha256,
    nonce,
  };
  const firstReq = makeWindowRequest(firstLoginData, null);
  assert.equal(checkedMossWindowRequest(firstReq, OPENER_ORIGIN, SIGNING_ORIGIN).purpose, "site-login");
  assert.equal(checkedSigningRequest(firstReq, OPENER_ORIGIN, SIGNING_ORIGIN).purpose, "site-login");

  // First-time login with explicit disconnect: true in draft is permitted when expectedController is null.
  const switchData: SiteLoginRequestData = { ...firstLoginData, disconnect: true };
  assert.equal(
    checkedMossWindowRequest(makeWindowRequest(switchData, null), OPENER_ORIGIN, SIGNING_ORIGIN).purpose,
    "site-login",
  );

  // Re-login in draft and pending with validated expectedController succeeds.
  assert.equal(
    checkedMossWindowRequest(makeWindowRequest(firstLoginData, controllerA), OPENER_ORIGIN, SIGNING_ORIGIN).purpose,
    "site-login",
  );
  assert.equal(
    checkedMossWindowRequest(
      makeWindowRequest({ ...firstLoginData, stage: "pending" }, controllerA),
      OPENER_ORIGIN,
      SIGNING_ORIGIN,
    ).purpose,
    "site-login",
  );

  // Logout in draft with validated expectedController and no nonce succeeds.
  const logoutData: SiteLoginRequestData = {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "logout",
    stage: "draft",
    origin: SITE_ORIGIN,
    requestSha256,
  };
  assert.equal(
    checkedMossWindowRequest(makeWindowRequest(logoutData, controllerA), OPENER_ORIGIN, SIGNING_ORIGIN).purpose,
    "site-login",
  );

  // mossSigningPurpose refuses site-login data (never treated as EIP-712).
  assert.throws(() => mossSigningPurpose(firstLoginData, controllerA));

  // Negative cases: raw caller strings, extra fields, wrong scope/stage/origin/controller/digest.
  const invalidPayloads: Array<() => unknown> = [
    // Raw message / caller-supplied timestamp / extra fields refused.
    () => checkedSiteLoginData({ ...firstLoginData, message: "sign anything" }, null, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, issuedAt: 1700000000 }, null, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, statement: "custom" }, null, SIGNING_ORIGIN),
    // Wrong schema or scope.
    () => checkedSiteLoginData({ ...firstLoginData, schema: "other/1" }, null, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, scope: "member-page" }, null, SIGNING_ORIGIN),
    // Pending login requires validated non-null expectedController.
    () => checkedSiteLoginData({ ...firstLoginData, stage: "pending" }, null, SIGNING_ORIGIN),
    // disconnect: true refused when expectedController is set or in pending or logout.
    () => checkedSiteLoginData({ ...firstLoginData, disconnect: true }, controllerA, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, stage: "pending", disconnect: true }, controllerA, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...logoutData, disconnect: true }, controllerA, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, disconnect: false }, null, SIGNING_ORIGIN),
    // Logout requires non-null expectedController, draft stage, and no nonce.
    () => checkedSiteLoginData(logoutData, null, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...logoutData, stage: "pending" }, controllerA, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...logoutData, nonce }, controllerA, SIGNING_ORIGIN),
    // Stage cannot be wizard.
    () => checkedSiteLoginData({ ...firstLoginData, stage: "wizard" }, controllerA, SIGNING_ORIGIN),
    // Nonce cannot equal requestSha256 or be malformed.
    () => checkedSiteLoginData({ ...firstLoginData, nonce: requestSha256 }, null, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, nonce: "0x" + nonce }, null, SIGNING_ORIGIN),
    () => checkedSiteLoginData({ ...firstLoginData, requestSha256: "short" }, null, SIGNING_ORIGIN),
    // Zero or checksummed/uppercase expectedController refused.
    () => checkedSiteLoginData(firstLoginData, ("0x" + "0".repeat(40)) as Address, SIGNING_ORIGIN),
    () => checkedSiteLoginData(firstLoginData, getAddress(controllerA), SIGNING_ORIGIN),
    // Disallowed origins refused.
    ...([
      "http://community.example",
      "https://localhost",
      "https://sub.localhost",
      "https://community.eth",
      "https://community.example:8443",
      "https://community.example/path",
      "https://user:pass@community.example",
      SIGNING_ORIGIN,
      "https://intranet",
      "https://1.2.3.4",
      "https://" + "a".repeat(60) + "." + "b".repeat(60) + "." + "c".repeat(60) + "." + "d".repeat(30) + ".example",
    ] as const).map((badOrigin) => () => checkedSiteLoginData({ ...firstLoginData, origin: badOrigin }, null, SIGNING_ORIGIN)),
    // Opener / signing origin / channel / digest mismatches refused.
    () => checkedMossWindowRequest(firstReq, "https://evil.example", SIGNING_ORIGIN),
    () => checkedMossWindowRequest(firstReq, "http://127.0.0.1:8789", SIGNING_ORIGIN),
    () => checkedMossWindowRequest(firstReq, OPENER_ORIGIN, "https://other-signing.example"),
    () =>
      checkedMossWindowRequest(
        makeWindowRequest(firstLoginData, null, { channel: ("0x" + "00".repeat(32)) as Hex }),
        OPENER_ORIGIN,
        SIGNING_ORIGIN,
      ),
    () =>
      checkedMossWindowRequest(
        { ...firstReq, network: "mainnet" },
        OPENER_ORIGIN,
        SIGNING_ORIGIN,
      ),
    () =>
      checkedMossWindowRequest(
        { ...firstReq, requestDigest: ("0x" + "ab".repeat(32)) as Hex },
        OPENER_ORIGIN,
        SIGNING_ORIGIN,
      ),
  ];
  for (const run of invalidPayloads) {
    assert.throws(run, /web2_wallet_/);
  }
});

test("createWeb2Wallet.signSiteLogin constructs canonical SIWE for first-time login, renewal, logout, and continues to Wizard typed-data signing with the same controller", async () => {
  let nowSec = 1_767_300_200;
  let activeAccount = accountA;
  let disconnected = 0;
  let connectRequests: Array<{ address?: Address } | undefined> = [];
  let signedMessages: string[] = [];
  let contractCalls = 0;

  const wallet = createWeb2Wallet(
    async () => ({
      async initialise() {},
      async connect(req) {
        connectRequests.push(req);
        return { status: "connected", address: activeAccount.address, network: "testnet" };
      },
      async disconnect() {
        disconnected++;
        activeAccount = accountB;
        return { status: "disconnected" };
      },
      async signData({ data }) {
        const typed = data as TypedDataDefinition;
        return { status: "success", signature: await activeAccount.signTypedData(typed) };
      },
      async signMessage(message) {
        signedMessages.push(message);
        return { status: "success", signature: await activeAccount.signMessage({ message }) };
      },
      async callContract() {
        contractCalls++;
        return { status: "error", error: "unexpected_transaction" };
      },
    }),
    () => nowSec * 1000 + 437, // non-zero ms to verify page floors to exact integer seconds
  );

  const stored = new Map<string, SiteLogin & { origin: string; revoked: boolean }>();
  const source: SiteLoginRouteSource = {
    release,
    verifyLogin: verifyLoginOffline,
    now: () => nowSec,
    async saveLogin(record) {
      stored.set(record.requestSha256, { ...record, revoked: false });
    },
    async readLogin(requestSha256) {
      const row = stored.get(requestSha256);
      return row && !row.revoked ? row : null;
    },
    async readLoginState(requestSha256) {
      return stored.get(requestSha256) ?? null;
    },
    async revokeLogin(requestSha256) {
      const row = stored.get(requestSha256);
      if (row) stored.set(requestSha256, { ...row, revoked: true });
    },
  };

  // 1. First-time login (expectedController: null, stage: draft) through real siteEvidenceLoginRoute + createSiteIssuer.
  const siteReq = makeSiteRequest();
  const reqSha = canonicalDigest(siteReq);
  const loginData: SiteLoginRequestData = {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "login",
    stage: "draft",
    origin: SITE_ORIGIN,
    requestSha256: reqSha,
    nonce: siteReq.nonce,
  };
  const ch1 = randomChannel();
  const loginResult = await wallet.signSiteLogin({
    channel: ch1,
    openerOrigin: OPENER_ORIGIN,
    signingOrigin: SIGNING_ORIGIN,
    expectedController: null,
    requestDigest: siteLoginRequestDigest({
      channel: ch1,
      openerOrigin: OPENER_ORIGIN,
      signingOrigin: SIGNING_ORIGIN,
      expectedController: null,
      data: loginData,
    }),
    data: loginData,
  });
  assert.equal(loginResult.status, "success");
  assert.equal(loginResult.address, controllerA);
  assert.equal(loginResult.issuedAt, nowSec);
  assert.equal(loginResult.expiresAt, nowSec + 300);
  assert.equal(connectRequests[0], undefined);
  assert.equal(
    signedMessages[0],
    ordinarySignInMessage(SITE_ORIGIN, accountA.address, siteReq.nonce, nowSec * 1000),
  );
  assert.equal(contractCalls, 0);

  const centralLogin = await siteEvidenceLoginRoute(
    new Request(`${AUDIENCE}/v1/site-evidence/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schema: "pirate.web2-site-login/1",
        request: siteReq,
        controller: loginResult.address,
        issuedAt: loginResult.issuedAt,
        expiresAt: loginResult.expiresAt,
        signature: loginResult.signature,
      }),
    }),
    source,
  );
  assert.equal(centralLogin.status, 200);
  const challenges = (await centralLogin.json()) as {
    requestSha256: string;
    controller: string;
    dns: { value: string };
    http: { value: string };
    https: { value: string };
  };
  assert.equal(challenges.controller, controllerA);

  // 2. Re-login / renewal in pending stage with validated expectedController passes real central renewal.
  nowSec += 10;
  const renewData: SiteLoginRequestData = { ...loginData, stage: "pending" };
  const ch2 = randomChannel();
  const renewResult = await wallet.signSiteLogin({
    channel: ch2,
    openerOrigin: OPENER_ORIGIN,
    signingOrigin: SIGNING_ORIGIN,
    expectedController: controllerA,
    requestDigest: siteLoginRequestDigest({
      channel: ch2,
      openerOrigin: OPENER_ORIGIN,
      signingOrigin: SIGNING_ORIGIN,
      expectedController: controllerA,
      data: renewData,
    }),
    data: renewData,
  });
  assert.equal(renewResult.status, "success");
  assert.equal(renewResult.address, controllerA);
  assert.deepEqual(connectRequests[2], { address: controllerA });

  const centralRenew = await siteEvidenceLoginRoute(
    new Request(`${AUDIENCE}/v1/site-evidence/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schema: "pirate.web2-site-login/1",
        request: siteReq,
        controller: renewResult.address,
        issuedAt: renewResult.issuedAt,
        expiresAt: renewResult.expiresAt,
        signature: renewResult.signature,
      }),
    }),
    source,
  );
  assert.equal(centralRenew.status, 200);

  // Real SiteEvidence issuance succeeds with that exact renewed login.
  const issue = createSiteIssuer(release, {
    currentLogin: async (id) => source.readLogin(id),
    verifyLogin: verifyLoginOffline,
    dns: async (id) =>
      id === reqSha
        ? {
            requestSha256: reqSha,
            hostname: siteReq.draft.hostname,
            observedAt: nowSec,
            expiresAt: nowSec + 120,
            addresses: [siteReq.draft.serverIpv4],
            txt: challenges.dns.value,
          }
        : null,
    reachability: async (id) =>
      id === reqSha
        ? {
            requestSha256: reqSha,
            hostname: siteReq.draft.hostname,
            observedAt: nowSec,
            expiresAt: nowSec + 120,
            peerIpv4: siteReq.draft.serverIpv4,
            http: challenges.http.value,
            https: challenges.https.value,
          }
        : null,
    sign: (body) => signRecord(body, trust, key),
    now: () => nowSec,
  });
  const issuedEvidence = verifyRecord(await issue(siteReq), trust);
  assert.equal(issuedEvidence.controller, controllerA);

  // 3. Same controller proceeds cleanly to Wizard EIP-712 approval through the same wallet.
  const wizardTypedData: TypedDataDefinition = {
    domain: {
      name: "Pirate Owner Publishing Authorization",
      version: "2",
      chainId: 6343,
      verifyingContract: "0x1111111111111111111111111111111111111111",
    },
    primaryType: "OwnerPublishingAuthorization",
    types: {
      OwnerPublishingAuthorization: [
        { name: "schema", type: "string" },
        { name: "communityId", type: "bytes32" },
        { name: "ownerWallet", type: "address" },
        { name: "policyVersion", type: "string" },
        { name: "policySha256", type: "bytes32" },
        { name: "validFrom", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
      ],
    },
    message: {
      schema: "pirate.owner-publishing-authorization/2",
      communityId: ("0x" + "11".repeat(32)) as Hex,
      ownerWallet: issuedEvidence.controller as Address,
      policyVersion: "v1",
      policySha256: ("0x" + "22".repeat(32)) as Hex,
      validFrom: BigInt(nowSec),
      expiresAt: BigInt(nowSec + 86400),
    },
  };
  const wireTyped = JSON.parse(
    JSON.stringify(wizardTypedData, (_k, v) => (typeof v === "bigint" ? String(v) : v)),
  );
  const wizardSig = await wallet.signTypedData({
    expectedController: issuedEvidence.controller as Address,
    requestDigest: hashJson(wireTyped) as Hex,
    data: wizardTypedData,
  });
  assert.equal(wizardSig.status, "success");
  assert.equal(
    await verifyTypedData({
      ...wizardTypedData,
      address: accountA.address,
      signature: wizardSig.signature,
    }),
    true,
  );

  // 4. Signed logout constructs canonical SIWE over requestSha256 and revokes central login.
  nowSec += 5;
  const logoutData: SiteLoginRequestData = {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "logout",
    stage: "draft",
    origin: SITE_ORIGIN,
    requestSha256: reqSha,
  };
  const ch3 = randomChannel();
  const logoutResult = await wallet.signSiteLogin({
    channel: ch3,
    openerOrigin: OPENER_ORIGIN,
    signingOrigin: SIGNING_ORIGIN,
    expectedController: controllerA,
    requestDigest: siteLoginRequestDigest({
      channel: ch3,
      openerOrigin: OPENER_ORIGIN,
      signingOrigin: SIGNING_ORIGIN,
      expectedController: controllerA,
      data: logoutData,
    }),
    data: logoutData,
  });
  assert.equal(logoutResult.status, "success");
  assert.equal(logoutResult.address, controllerA);
  assert.equal(
    signedMessages[2],
    ordinarySignInMessage(SITE_ORIGIN, accountA.address, reqSha, nowSec * 1000),
  );
  const centralLogout = await siteEvidenceLogoutRoute(
    new Request(`${AUDIENCE}/v1/site-evidence/logout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schema: "pirate.web2-site-logout/1",
        requestSha256: reqSha,
        controller: logoutResult.address,
        issuedAt: logoutResult.issuedAt,
        signature: logoutResult.signature,
      }),
    }),
    source,
  );
  assert.equal(centralLogout.status, 200);
  assert.equal(await source.readLogin(reqSha), null);

  // 5. Switch account via disconnect: true in draft connects accountB and signs for accountB.
  const siteReq2 = makeSiteRequest();
  const reqSha2 = canonicalDigest(siteReq2);
  const switchData: SiteLoginRequestData = {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "login",
    stage: "draft",
    origin: SITE_ORIGIN,
    requestSha256: reqSha2,
    nonce: siteReq2.nonce,
    disconnect: true,
  };
  const ch4 = randomChannel();
  const switchResult = await wallet.signSiteLogin({
    channel: ch4,
    openerOrigin: OPENER_ORIGIN,
    signingOrigin: SIGNING_ORIGIN,
    expectedController: null,
    requestDigest: siteLoginRequestDigest({
      channel: ch4,
      openerOrigin: OPENER_ORIGIN,
      signingOrigin: SIGNING_ORIGIN,
      expectedController: null,
      data: switchData,
    }),
    data: switchData,
  });
  assert.equal(disconnected, 1);
  assert.equal(switchResult.status, "success");
  assert.equal(switchResult.address, controllerB);
  assert.equal(contractCalls, 0);
});

test("createWeb2Wallet.signSiteLogin refuses cancellation, account change, network change, stale clock, missing signMessage, and out-of-bounds signatures", async () => {
  const reqSha = randomHex64();
  const nonce = randomHex64();
  const data: SiteLoginRequestData = {
    schema: SITE_LOGIN_REQUEST_SCHEMA,
    scope: SITE_LOGIN_SCOPE,
    action: "login",
    stage: "draft",
    origin: SITE_ORIGIN,
    requestSha256: reqSha,
    nonce,
  };
  const channel = randomChannel();
  const makeReq = (expectedController: Address | null = controllerA) => ({
    channel,
    openerOrigin: OPENER_ORIGIN,
    signingOrigin: SIGNING_ORIGIN,
    expectedController,
    requestDigest: siteLoginRequestDigest({
      channel,
      openerOrigin: OPENER_ORIGIN,
      signingOrigin: SIGNING_ORIGIN,
      expectedController,
      data,
    }),
    data,
  });

  // 1. User cancels signMessage.
  const cancelledWallet = createWeb2Wallet(async () => ({
    async initialise() {},
    async connect() {
      return { status: "connected", address: accountA.address, network: "testnet" };
    },
    async signData() {
      return { status: "cancelled" };
    },
    async signMessage() {
      return { status: "cancelled" };
    },
  }));
  assert.deepEqual(await cancelledWallet.signSiteLogin(makeReq()), { status: "cancelled" });

  // 2. Account changes between connect and post-sign connect.
  let switched = false;
  const switchedWallet = createWeb2Wallet(async () => ({
    async initialise() {},
    async connect() {
      return {
        status: "connected",
        address: switched ? accountB.address : accountA.address,
        network: "testnet",
      };
    },
    async signData() {
      return { status: "cancelled" };
    },
    async signMessage(message) {
      const signature = await accountA.signMessage({ message });
      switched = true;
      return { status: "success", signature };
    },
  }));
  assert.deepEqual(await switchedWallet.signSiteLogin(makeReq()), {
    status: "error",
    code: "web2_wallet_account_changed",
  });

  // 3. Mainnet network refused before signing.
  const mainnetWallet = createWeb2Wallet(async () => ({
    async initialise() {},
    async connect() {
      return { status: "connected", address: accountA.address, network: "mainnet" };
    },
    async signData() {
      return { status: "cancelled" };
    },
    async signMessage() {
      throw new Error("must_not_sign");
    },
  }));
  assert.deepEqual(await mainnetWallet.signSiteLogin(makeReq(null)), {
    status: "error",
    code: "web2_wallet_network_changed",
  });

  // 4. Zero address refused.
  const zeroWallet = createWeb2Wallet(async () => ({
    async initialise() {},
    async connect() {
      return { status: "connected", address: "0x" + "0".repeat(40), network: "testnet" };
    },
    async signData() {
      return { status: "cancelled" };
    },
    async signMessage() {
      throw new Error("must_not_sign");
    },
  }));
  assert.deepEqual(await zeroWallet.signSiteLogin(makeReq(null)), {
    status: "error",
    code: "web2_wallet_address_missing",
  });

  // 5. Missing signMessage method refused explicitly.
  const noSignMessageWallet = createWeb2Wallet(async () => ({
    async initialise() {},
    async connect() {
      return { status: "connected", address: accountA.address, network: "testnet" };
    },
    async signData() {
      return { status: "cancelled" };
    },
  }));
  assert.deepEqual(await noSignMessageWallet.signSiteLogin(makeReq()), {
    status: "error",
    code: "web2_wallet_sign_message_unavailable",
  });

  // 6. Post-sign clock expiry (>= 300s) refused with web2_wallet_request_expired.
  let clockMs = 1_767_300_000_000;
  const expiredWallet = createWeb2Wallet(
    async () => ({
      async initialise() {},
      async connect() {
        return { status: "connected", address: accountA.address, network: "testnet" };
      },
      async signData() {
        return { status: "cancelled" };
      },
      async signMessage(message) {
        const signature = await accountA.signMessage({ message });
        clockMs += 300_000;
        return { status: "success", signature };
      },
    }),
    () => clockMs,
  );
  assert.deepEqual(await expiredWallet.signSiteLogin(makeReq()), {
    status: "error",
    code: "web2_wallet_request_expired",
  });

  // 7. Signature bounds: 64 bytes and 16385 bytes refused; 1921 bytes and 16384 bytes accepted.
  for (const [sig, expectedStatus] of [
    ["0x" + "aa".repeat(64), "error"],
    ["0x" + "aa".repeat(16385), "error"],
    ["0x" + "aa".repeat(1921), "success"],
    ["0x" + "aa".repeat(16384), "success"],
  ] as const) {
    const w = createWeb2Wallet(async () => ({
      async initialise() {},
      async connect() {
        return { status: "connected", address: accountA.address, network: "testnet" };
      },
      async signData() {
        return { status: "cancelled" };
      },
      async signMessage() {
        return { status: "success", signature: sig };
      },
    }));
    const res = await w.signSiteLogin(makeReq());
    assert.equal(res.status, expectedStatus);
    if (res.status === "error") {
      assert.equal(res.code, "web2_wallet_signature_invalid");
    }
  }
});
