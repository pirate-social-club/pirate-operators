import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { canonicalDigest, canonicalPublicKeyIdentity, signRecord, verifyRecord } from "../../deploy/linux/installed-records.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { a, h, hostServicesFixture, recognitionBinding, recognitionKey } from "../../test/fixtures/web2-host-setup.ts";
import { CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256, CENTRAL_TEN_YEAR_SECONDS, networks } from "../network.ts";
import { hostSettings, type Intent, type SettingsSource } from "./index.ts";

function issuer(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId, spki: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
  const key = privateKey.export({ type: "pkcs8", format: "der" });
  return { trust, key, sign: (body: object) => signRecord(body, trust, key) };
}

const serviceIssuer = issuer("central-service");
const now = () => Math.floor(Date.now() / 1000);

async function fixture(
  features: Intent["features"] = [],
  second = false,
  discussion = false,
  windowDuration = CENTRAL_TEN_YEAR_SECONDS,
  registrarRevision = String(networks.testnet.registrar.revision),
) {
  const communityKey = h(second ? "b" : "a");
  const communityId = directoryInstanceId(6343, communityKey);
  const { learning: _learning, dance: _dance, live, ...base } = await hostServicesFixture(communityId, features);
  base.enrollment.policy.registrarRevision = registrarRevision;
  const origin = base.enrollment.policy.serviceOrigin;
  const hostname = second ? "two.example" : "one.example";
  const validFrom = now() - 60;
  const scope: Intent = {
    schema: "pirate.web2-host-settings-request/1",
    network: "testnet",
    chainId: 6343,
    audience: origin,
    origin: "https://" + hostname,
    hostnameMode: "web2",
    installationId: hostname.replace(".", "-"),
    communityKey,
    communityId,
    features,
    controller: second ? a("9") : a("8"),
    discussion,
    issuerDigest: (second ? "7" : "6").repeat(64),
    shipmentSha256: "2".repeat(64),
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    rewardsProgramId: h(second ? "1" : "2"),
    addresses: { publisher: a(second ? "4" : "1"), operator: a(second ? "5" : "2"), "live-feed": a(second ? "6" : "3") },
  };
  const services = {
    ...base,
    enrollment: {
      ...base.enrollment,
      policy: {
        ...base.enrollment.policy,
        registrarRevision,
        controllerInitialWei: "0",
        publisherInitialWei: second ? "0" : "50000000000000",
      },
    },
    funding: {
      ...base.funding,
      publisherMinimumWei: "200000000000000",
    },
    managedInputsTrust: serviceIssuer.trust,
    controller: scope.controller,
    publishingWindow: { validFrom, expiresAt: validFrom + windowDuration },
    ...(live && { live }),
    ...(discussion && { songEngagement: { requested: true, veryAppId: "offline-discussion" } }),
  };
  const issuedAt = now() - 1;
  const expiresAt = issuedAt + 120;
  const approval = {
    schema: "pirate.host-settings-site/1",
    state: "approved",
    installationId: h(second ? "8" : "9"),
    intentSha256: canonicalDigest(scope),
    issuedAt,
    expiresAt,
    services,
  };
  const binding = recognitionBinding();
  const source: SettingsSource = {
    network: "testnet",
    origin,
    shipmentSha256: scope.shipmentSha256,
    policySha256: canonicalDigest(services.enrollment.policy),
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    trust: serviceIssuer.trust,
    key: serviceIssuer.key,
    available: async () => true,
    recognition: { binding, host: binding.identifyHost, accessKey: recognitionKey },
    site: { trust: serviceIssuer.trust, read: async () => serviceIssuer.sign(approval) },
  };
  const request = (change = {}, url = origin + "/v1/host-settings") =>
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...scope, nonce: "3".repeat(64), ...change }),
    });
  return { source, scope, request, approval, services, expiresAt };
}

test("two installations receive signed ten-year settings under one scoped service issuer", async () => {
  const one = await fixture();
  const two = await fixture(["telegram", "live"], true, true);
  const records = new Map([one, two].map((f) => [f.approval.intentSha256, serviceIssuer.sign(f.approval)]));
  const source1: SettingsSource = {
    ...one.source,
    site: { trust: serviceIssuer.trust, read: async (id) => records.get(id) },
  };
  const source2: SettingsSource = {
    ...two.source,
    site: { trust: serviceIssuer.trust, read: async (id) => records.get(id) },
  };

  const r1 = await hostSettings(one.request(), source1);
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "no-store");
  const body1 = verifyRecord(await r1.json(), serviceIssuer.trust) as {
    schema: string;
    services: {
      publishingWindow: { validFrom: number; expiresAt: number };
      managedInputsTrust: unknown;
      funding: { publisherMinimumWei: string };
      enrollment: { policy: { publisherInitialWei: string; registrarRevision: string } };
    };
    recognition: { identifyHostChecked: boolean };
  };
  assert.equal(body1.schema, "pirate.web2-host-settings/1");
  assert.equal(body1.services.publishingWindow.expiresAt - body1.services.publishingWindow.validFrom, CENTRAL_TEN_YEAR_SECONDS);
  assert.deepEqual(body1.services.managedInputsTrust, serviceIssuer.trust);
  assert.equal(body1.recognition.identifyHostChecked, true);
  // Shared settings carry publisherMinimumWei separately from publisherInitialWei.
  assert.equal(body1.services.funding.publisherMinimumWei, "200000000000000");
  assert.equal(body1.services.enrollment.policy.publisherInitialWei, "50000000000000");
  assert.equal(body1.services.enrollment.policy.registrarRevision, String(networks.testnet.registrar.revision));

  const r2 = await hostSettings(two.request(), source2);
  assert.equal(r2.status, 200);
  const body2 = verifyRecord(await r2.json(), serviceIssuer.trust) as {
    services: {
      controller: string;
      publishingWindow: { validFrom: number; expiresAt: number };
      funding: { publisherMinimumWei: string };
      enrollment: { policy: { publisherInitialWei: string } };
    };
  };
  assert.equal(body2.services.controller, two.scope.controller);
  assert.equal(body2.services.publishingWindow.expiresAt - body2.services.publishingWindow.validFrom, CENTRAL_TEN_YEAR_SECONDS);
  assert.equal(body2.services.funding.publisherMinimumWei, "200000000000000");
  assert.equal(body2.services.enrollment.policy.publisherInitialWei, "0");
});

test("rejects short publishing windows, host issuer key collision, wrong stage, and missing site approval", async () => {
  // Shorter than ten-year term must be refused (even if > 5 years or 1 year)
  const shortOneYear = await fixture([], false, false, 365 * 86_400);
  assert.equal((await hostSettings(shortOneYear.request(), shortOneYear.source)).status, 503);

  const shortSixYear = await fixture([], false, false, 6 * 365 * 86_400);
  assert.equal((await hostSettings(shortSixYear.request(), shortSixYear.source)).status, 503);

  // Stale registrar revision 9 must be refused
  const staleRev9 = await fixture([], false, false, CENTRAL_TEN_YEAR_SECONDS, "9");
  assert.equal((await hostSettings(staleRev9.request(), staleRev9.source)).status, 503);

  // Host issuer digest matching service key must be refused
  const one = await fixture();
  const collided = one.request({ issuerDigest: canonicalPublicKeyIdentity(serviceIssuer.trust) });
  assert.equal((await hostSettings(collided, one.source)).status, 503);

  // Mainnet disabled
  assert.equal((await hostSettings(one.request(), { ...one.source, network: "mainnet" })).status, 503);

  // Unapproved site fails with 403
  assert.equal(
    (await hostSettings(one.request(), {
      ...one.source,
      site: { trust: serviceIssuer.trust, read: async () => undefined },
    })).status,
    403,
  );

  // Bad method and wrong path
  assert.equal((await hostSettings(new Request(one.source.origin + "/v1/host-settings", { method: "GET" }), one.source)).status, 405);
  assert.equal((await hostSettings(one.request({}, one.source.origin + "/v1/other"), one.source)).status, 404);
});
