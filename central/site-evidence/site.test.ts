// Offline only. Verifies closed request validation, independent login/DNS/reachability
// checks, mid-issuance session swap refusal, and the HTTP POST /v1/site-evidence route.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomInt } from "node:crypto";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonicalDigest, signRecord, verifyRecord, type SignedRecord } from "../../deploy/linux/installed-records.ts";
import { verifyLoginOffline } from "../../harness/login-verifier.ts";
import { ordinarySignInMessage } from "../../packages/community/ordinary-sign-in.ts";
import {
  createSiteIssuer,
  siteChallenges,
  siteEvidenceRoute,
  type Authority,
  type SiteEvidence,
  type SiteRequest,
} from "./issuer.ts";

const pair = generateKeyPairSync("ed25519");
const key = pair.privateKey.export({ type: "pkcs8", format: "der" });
const trust = { keyId: "central-service", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const audience = "https://service.example";
const sourceHead = "a".repeat(40);
const shipmentSha256 = "b".repeat(64);
const release = { network: "testnet", audience, sourceHead, shipmentSha256, trust };
const wallet = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const draft = {
  hostname: "community.example",
  serverIpv4: [randomInt(20, 90), ...randomBytes(3)].join("."),
  features: [],
  comments: false,
};
const state = {
  uid: 1000,
  installationId: randomBytes(16).toString("hex"),
  shipmentSha256,
  service: audience + "/install/v1/" + sourceHead,
  draft,
};
const request: SiteRequest = {
  schema: "pirate.web2-site-request/1",
  chainId: 6343,
  hostnameMode: "web2",
  origin: "https://" + draft.hostname,
  audience,
  nonce: randomBytes(32).toString("hex"),
  ...state,
};

async function fixture(input: SiteRequest, account = wallet) {
  const requestSha256 = canonicalDigest(input);
  const controller = account.address.toLowerCase();
  const issuedAt = Math.floor(Date.now() / 1000) - 5;
  const message = ordinarySignInMessage(input.origin, account.address, input.nonce, issuedAt * 1000);
  const signature = await account.signMessage({ message });
  const login = { requestSha256, controller, issuedAt, expiresAt: issuedAt + 240, signature };
  const observed = { requestSha256, observedAt: issuedAt + 1, expiresAt: issuedAt + 180 };
  const expected = siteChallenges(input, controller);
  const dns = {
    ...observed,
    hostname: input.draft.hostname,
    addresses: [input.draft.serverIpv4],
    txt: expected.dns.value,
  };
  const reach = {
    ...observed,
    hostname: input.draft.hostname,
    peerIpv4: input.draft.serverIpv4,
    http: expected.http.value,
    https: expected.https.value,
  };
  const authority: Authority = {
    currentLogin: async (id) => (id === requestSha256 ? login : null),
    dns: async (id) => (id === requestSha256 ? dns : null),
    reachability: async (id) => (id === requestSha256 ? reach : null),
    verifyLogin: verifyLoginOffline,
    sign: (body) => signRecord(body, trust, key),
  };
  return { authority, login, dns, reach, issue: createSiteIssuer(release, authority) };
}

test("only the pinned release and a closed host draft can reach the authority", async () => {
  const { authority } = await fixture(request);
  const issue = createSiteIssuer(release, {
    ...authority,
    currentLogin: async () => {
      throw Error("unexpected lookup");
    },
  });
  for (const change of [
    { schema: "other" }, { chainId: 1 }, { hostnameMode: "hns" }, { audience: "https://other.example" },
    { service: state.service + "/" }, { shipmentSha256: "c".repeat(64) }, { installationId: "x" },
    { uid: 0 }, { nonce: "a".repeat(63) }, { origin: "https://other.example" },
    { controller: wallet.address }, { reachable: true }, { nameControlled: true }, { probeUrl: request.origin },
    ...["bad.eth", "bad.localhost", "bad.example/path", "bad.000"].map((hostname) => ({
      origin: "https://" + hostname,
      draft: { ...draft, hostname },
    })),
    ...[
      { comments: 1 }, { features: ["study"] }, { features: ["live", "live"] }, { features: ["unknown"] },
      { serverIpv4: "127.0.0.1" }, { serverIpv4: "10.0.0.1" }, { controller: wallet.address },
    ].map((change) => ({ draft: { ...draft, ...change } })),
  ]) {
    await assert.rejects(issue({ ...request, ...change }), /site_request_invalid/);
  }
});

test("current sign-in, DNS control and both public port observations are independent requirements", async () => {
  const { authority, login, dns, reach } = await fixture(request);
  const wrong = await fixture(request, other);
  let reads = 0;
  for (const change of [
    { currentLogin: async () => null }, { currentLogin: async () => (++reads === 1 ? login : null) },
    { currentLogin: async () => ({ ...login, requestSha256: "0".repeat(64) }) },
    { currentLogin: async () => ({ ...login, controller: wrong.login.controller }) },
    { currentLogin: async () => wrong.login },
    { dns: async () => null }, { dns: async () => ({ ...dns, txt: wrong.dns.txt }) },
    { dns: async () => ({ ...dns, addresses: [...dns.addresses, "::1"] }) },
    { dns: async () => ({ ...dns, observedAt: login.expiresAt }) },
    { reachability: async () => null }, { reachability: async () => ({ ...reach, http: "" }) },
    { reachability: async () => ({ ...reach, https: wrong.reach.https }) },
    { reachability: async () => ({ ...reach, peerIpv4: "127.0.0.1" }) },
    { reachability: async () => ({ ...reach, expiresAt: login.issuedAt }) },
  ]) {
    let signed = false;
    await assert.rejects(
      createSiteIssuer(release, {
        ...authority,
        ...change,
        sign(body) {
          signed = true;
          return authority.sign(body);
        },
      })(request),
    );
    assert.equal(signed, false);
  }
});

test("POST /v1/site-evidence issues signed evidence for two independent sites and fails closed otherwise", async () => {
  const secondReq: SiteRequest = {
    ...request,
    installationId: randomBytes(16).toString("hex"),
    nonce: randomBytes(32).toString("hex"),
    origin: "https://second.example",
    draft: { ...draft, hostname: "second.example" },
  };
  const one = await fixture(request, wallet);
  const two = await fixture(secondReq, other);
  const route = (req: Request, which = one.issue) =>
    siteEvidenceRoute(req, { origin: audience, issue: which });

  // Disarmed when source omitted
  const unconfigured = await siteEvidenceRoute(
    new Request(audience + "/v1/site-evidence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    }),
  );
  assert.equal(unconfigured.status, 503);

  // Wrong method / cookie / wrong path rejected
  assert.equal((await route(new Request(audience + "/v1/site-evidence", { method: "GET" }))).status, 405);
  assert.equal(
    (await route(
      new Request(audience + "/v1/site-evidence", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: "a=1" },
        body: JSON.stringify(request),
      }),
    )).status,
    404,
  );

  // Valid site 1 and site 2
  const res1 = await route(
    new Request(audience + "/v1/site-evidence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    }),
    one.issue,
  );
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get("cache-control"), "no-store");
  const signed1 = (await res1.json()) as SignedRecord<SiteEvidence>;
  const verified1 = verifyRecord(signed1, trust);
  assert.equal(verified1.controller, wallet.address.toLowerCase());
  assert.equal(verified1.nameControlled, true);
  assert.equal(verified1.reachable, true);

  const res2 = await route(
    new Request(audience + "/v1/site-evidence", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(secondReq),
    }),
    two.issue,
  );
  assert.equal(res2.status, 200);
  const verified2 = verifyRecord((await res2.json()) as SignedRecord<SiteEvidence>, trust);
  assert.equal(verified2.controller, other.address.toLowerCase());
  assert.equal(verified2.request.origin, "https://second.example");

  // Mainnet stage disabled
  assert.throws(() => createSiteIssuer({ ...release, network: "mainnet" }, one.authority), /central_network_disabled/);
});

test("DNS TXT survives login expiry with a fresh nonce on the same pending site, but invalidates on any changed site or controller", async () => {
  const firstAttempt = await fixture(request, wallet);
  const publishedTxt = firstAttempt.dns.txt;

  // Expired login must be rejected even when DNS and HTTP/HTTPS are present.
  const expiredNow = () => firstAttempt.login.expiresAt + 1;
  await assert.rejects(
    createSiteIssuer(release, { ...firstAttempt.authority, now: expiredNow })(request),
    /site_evidence_unavailable/,
  );

  // Fresh retry on the SAME pending site with a new nonce keeps the EXACT same DNS TXT value!
  const retryRequest: SiteRequest = { ...request, nonce: randomBytes(32).toString("hex") };
  const retryAttempt = await fixture(retryRequest, wallet);
  assert.equal(retryAttempt.dns.txt, publishedTxt, "DNS TXT must stay unchanged across login timeout retries");
  assert.notEqual(retryAttempt.reach.http, firstAttempt.reach.http, "HTTP challenge must rotate with fresh nonce");
  assert.notEqual(retryAttempt.reach.https, firstAttempt.reach.https, "HTTPS challenge must rotate with fresh nonce");
  const signedRetry = await retryAttempt.issue(retryRequest);
  assert.equal(verifyRecord(signedRetry, trust).controller, wallet.address.toLowerCase());

  // Any change to controller, hostname, serverIpv4, installationId, or draft invalidates the old DNS TXT!
  const changedRequests: Array<[SiteRequest, typeof wallet]> = [
    [retryRequest, other],
    [{ ...retryRequest, origin: "https://changed.example", draft: { ...draft, hostname: "changed.example" } }, wallet],
    [{ ...retryRequest, draft: { ...draft, serverIpv4: "93.184.216.99" } }, wallet],
    [{ ...retryRequest, installationId: randomBytes(16).toString("hex") }, wallet],
    [{ ...retryRequest, draft: { ...draft, comments: true } }, wallet],
  ];
  for (const [changed, acct] of changedRequests) {
    const attempt = await fixture(changed, acct);
    assert.notEqual(attempt.dns.txt, publishedTxt, "changed site or controller must invalidate old DNS TXT");
    await assert.rejects(
      createSiteIssuer(release, {
        ...attempt.authority,
        dns: async (id) => (id === canonicalDigest(changed) ? { ...attempt.dns, txt: publishedTxt } : null),
      })(changed),
      /site_evidence_unavailable/,
    );
  }
});
