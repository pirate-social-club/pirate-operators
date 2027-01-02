/** Actual local workerd + private Node verifier runtime proof.
 * Proves:
 * 1. All four Cloudflare Worker entrypoints (Registration, SigningPage, Publishing,
 *    Recognition) bundle cleanly with zero host-only startup/filesystem imports
 *    (no v4-registry-artifact.json, no deploy/linux/web2-host-compose), boot inside
 *    real local workerd (Miniflare) with the declared bindings, and answer real
 *    default routes + scheduled() ticks cleanly.
 * 2. The private Node verifier server (central/installation-verifier/server.ts) runs
 *    over real Node HTTP + real Node TLS 1.3 with verified peer X.509 leaf certificate
 *    (getPeerX509Certificate()), SPKI pinning, remoteAddress check, and HMAC tags,
 *    and rejects untrusted self-signed certificates. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import test from "node:test";
import { build as esbuild } from "esbuild";
import { Miniflare } from "miniflare";
import { sha256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { authenticate, lifetimeMs, verifierKeys, verifyTag } from "../packages/community/hns-verifier-exchange.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import {
  OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  SUPPORTED_SIGNING_PURPOSES,
} from "../packages/community-setup/operator-signing-preflight.ts";
import {
  operatorSigningClosureSha256,
  type OperatorSigningClosure,
} from "../services/managed-publishing-worker.ts";
import type { SharedRecognitionServicePolicy } from "../services/shared-recognition-configuration.ts";
import { createNodeVerifierServer } from "./installation-verifier/server.ts";
import { createDirectSiteChallengeTransport, SITE_CHALLENGE_PATH, SITE_OBSERVATION_REQUEST_SCHEMA } from "./installation-verifier/site.ts";
import { createPinnedTlsTransport } from "./installation-verifier/transport.ts";
import {
  CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
  networks,
} from "./network.ts";
import { signRecord } from "./record-signing.ts";
import { initialBootstrapSql, prepareStackMigrations, verifyStackMigrations } from "./stack/prepare-deploy.ts";
import { migrateSharedStack } from "./stack/offline.ts";

function makeEd25519(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    trust,
    pkcs8,
    secretJson: JSON.stringify({ keyId, pkcs8: pkcs8.toString("base64") }),
    sign: <T>(body: T) => signRecord(body, trust, pkcs8),
  };
}

async function bundleWorker(entryPoint: string): Promise<string> {
  const result = await esbuild({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2024",
    preserveSymlinks: true,
    nodePaths: [join(process.cwd(), "node_modules")],
    conditions: ["workerd", "worker", "browser", "node"],
    external: ["node:*", "cloudflare:*"],
  });
  assert.equal(result.errors.length, 0);
  const code = result.outputFiles[0]!.text;
  assert.ok(!code.includes("v4-registry-artifact.json"), `${entryPoint} must not bundle v4-registry-artifact.json`);
  assert.ok(!code.includes("web2-host-compose"), `${entryPoint} must not bundle deploy/linux/web2-host-compose`);
  return code;
}

function makeTestCaAndLeaf(hostname: string) {
  const dir = mkdtempSync(join(tmpdir(), "pirate-tls-proof-"));
  const caKey = join(dir, "ca.key");
  const caCert = join(dir, "ca.crt");
  const leafKey = join(dir, "leaf.key");
  const leafCsr = join(dir, "leaf.csr");
  const leafCert = join(dir, "leaf.crt");
  const leafExt = join(dir, "leaf.ext");
  const selfKey = join(dir, "self.key");
  const selfCert = join(dir, "self.crt");

  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", caKey, "-out", caCert, "-days", "2", "-subj", "/CN=Pirate Offline Test CA",
  ], { stdio: "ignore" });
  execFileSync("openssl", [
    "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", leafKey, "-out", leafCsr, "-subj", `/CN=${hostname}`,
  ], { stdio: "ignore" });
  writeFileSync(
    leafExt,
    `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:${hostname}\n`,
    "utf8",
  );
  execFileSync("openssl", [
    "x509", "-req", "-in", leafCsr, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial",
    "-out", leafCert, "-days", "2", "-extfile", leafExt,
  ], { stdio: "ignore" });
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", selfKey, "-out", selfCert, "-days", "2", "-subj", `/CN=${hostname}`,
    "-addext", `subjectAltName=DNS:${hostname}`,
  ], { stdio: "ignore" });

  const out = {
    caPem: readFileSync(caCert, "utf8"),
    leafKeyPem: readFileSync(leafKey, "utf8"),
    leafCertPem: readFileSync(leafCert, "utf8"),
    selfKeyPem: readFileSync(selfKey, "utf8"),
    selfCertPem: readFileSync(selfCert, "utf8"),
  };
  rmSync(dir, { recursive: true, force: true });
  return out;
}

test("all four Cloudflare Workers bundle cleanly and start in real local workerd with declared bindings", { timeout: 60_000 }, async (t) => {
  await prepareStackMigrations();
  await verifyStackMigrations();

  const [registrationCode, signingCode, publishingCode, recognitionCode] = await Promise.all([
    bundleWorker("central/worker.ts"),
    bundleWorker("central/publishing/signing-worker.ts"),
    bundleWorker("central/publishing/worker.ts"),
    bundleWorker("central/recognition/worker.ts"),
  ]);

  const serviceIssuer = makeEd25519("workerd-service");
  const primaryIssuer = makeEd25519("workerd-primary");
  const registrarKey = generatePrivateKey();
  const registrarAddr = privateKeyToAccount(registrarKey).address.toLowerCase();
  const funderAddr = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
  const moderationKey = generatePrivateKey();
  const moderationAddr = privateKeyToAccount(moderationKey).address.toLowerCase();
  const recognitionKey = generatePrivateKey();
  const recognitionAddr = privateKeyToAccount(recognitionKey).address.toLowerCase();
  const verifierId = "workerd-verifier";
  const verifierEndpoint = "https://verifier.workerd.example/v1/observe";
  const verifierKeys = JSON.stringify({
    verifierId,
    requestKey: randomBytes(32).toString("hex"),
    answerKey: randomBytes(32).toString("hex"),
  });

  const serviceOrigin = "https://service.workerd.example";
  const signingOrigin = "https://signing.workerd.example";
  const publishingOrigin = "https://publishing.workerd.example";
  const recognitionOrigin = "https://recognition.workerd.example";
  const sourceHead = "a".repeat(40);
  const shipmentSha256 = "b".repeat(64);
  const pubJournal = { epoch: hashText("workerd-pub-epoch"), restoreAnchorSha256: hashText("workerd-pub-anchor") };
  const recJournal = { epoch: hashText("workerd-rec-epoch"), restoreAnchorSha256: hashText("workerd-rec-anchor") };
  const managedProfileHash = hashText("workerd-managed-profile");

  const signingHtml = new TextEncoder().encode("<!doctype html><html><body>workerd-signing</body></html>");
  const signingJs = new TextEncoder().encode("console.log('workerd');");
  const signingClosure: OperatorSigningClosure = {
    schema: "pirate.operator-signing-closure/1",
    origin: signingOrigin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: [
      { path: "/operator-signing", sha256: sha256(signingHtml), contentType: "text/html" },
      { path: "/assets/app.js", sha256: sha256(signingJs), contentType: "text/javascript" },
    ],
  };
  const signingClosureSha256 = operatorSigningClosureSha256(signingClosure);

  const recBinding = {
    schema: "pirate.managed-recognition-binding/1" as const,
    namespace: hashText("workerd-catalog"),
    catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "1",
    projectId: "workerd-project",
    identifyHost: "identify-eu-west-1.acrcloud.com",
    accessKeySha256: hashJson({ accessKey: "workerd-access-key" }),
    associationEvidenceSha256: hashText("workerd-assoc"),
  };
  const recProfileBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: recBinding.namespace,
    origin: recognitionOrigin,
    signer: recognitionAddr as `0x${string}`,
    providerBindingSha256: hashJson(recBinding),
  };
  const recProfile = { ...recProfileBase, sha256: hashJson(recProfileBase) };
  const recPolicy: SharedRecognitionServicePolicy = {
    schema: "pirate.shared-recognition-service-policy/1",
    profile: recProfile,
    binding: recBinding,
    journal: recJournal,
    quotas: { service: 10, community: 2 },
    dailySongs: 2,
    publishingOrigin,
    publishingJournal: pubJournal,
    maxCommunities: 10,
  };
  const signedRecPolicy = serviceIssuer.sign(recPolicy);

  const examplePrepare = JSON.parse(readFileSync("central/prepare-v1.json", "utf8"));
  const stagingMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(null); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: {
      REGISTRAR: "workerd-registrar-db",
      COMMUNITIES: "workerd-communities-db",
      AVAILABILITY: "workerd-availability-db",
      PUBLISHING: "workerd-publishing-db",
      RECOGNITION: "workerd-recognition-db",
    },
  });
  const d1s = {
    journal: (await stagingMf.getD1Database("REGISTRAR")) as unknown as D1Database,
    communities: (await stagingMf.getD1Database("COMMUNITIES")) as unknown as D1Database,
    availability: (await stagingMf.getD1Database("AVAILABILITY")) as unknown as D1Database,
    publishing: (await stagingMf.getD1Database("PUBLISHING")) as unknown as D1Database,
    recognition: (await stagingMf.getD1Database("RECOGNITION")) as unknown as D1Database,
  };
  const schemaContext = await migrateSharedStack(d1s);
  const bootstrap = initialBootstrapSql({
    publishingOrigin,
    publishingJournal: pubJournal,
    recognitionServicePolicy: signedRecPolicy,
    serviceTrust: serviceIssuer.trust,
  });
  await d1s.publishing.exec(bootstrap.publishingSql);
  await d1s.recognition.exec(bootstrap.recognitionSql);
  await stagingMf.dispose();

  const regConfig = {
    schema: "pirate.hosted-community-runtime/1",
    policy: {
      ...policyDocument({
        ...examplePrepare.policy,
        serviceOrigin,
        registrar: registrarAddr,
        funder: funderAddr,
        registrarRevision: String(networks.testnet.registrar.revision),
        controllerInitialWei: "0",
        publisherInitialWei: "50000000000000",
      }),
    },
    rpcUrl: "https://rpc.workerd.example/",
    configurationGateway: "https://ipfs.workerd.example/ipfs/",
    schemaContext,
    primary: { ...primaryIssuer.trust, routes: [], shared: true },
  };
  const regConfigJson = canonical(regConfig);
  const grantConfigJson = canonical({
    publishingOrigin,
    journal: pubJournal,
    managedProfileHash,
    deployment: {
      rpcUrl: "https://rpc.workerd.example/",
      managedOrigin: publishingOrigin,
      ipfsGateways: ["https://ipfs.workerd.example"],
      postingPeriod: "local",
      freshness: { maxSafeBlockAgeSeconds: "600" },
      posts: {
        address: "0x" + "1".repeat(40),
        runtimeCodeHash: hashText("posts"),
        deploymentBlock: "1",
      },
    },
    moderation: { budgetPeriod: "local", requestCap: 5 },
    maxCommunities: 5,
  });
  const hostSettingsConfigJson = canonical({
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    signingOrigin,
    signingClosureSha256,
    publisherMinimumWei: "200000000000000",
    notice: "Pirate testnet workerd proof",
    signingKeyId: "feed",
    moderationSigner: moderationAddr,
    recognition: { profile: recProfile, binding: recBinding },
  });

  // Boot all 4 real bundled Workers in local workerd with Service Bindings and declared storage!
  const persistDir = mkdtempSync(join(tmpdir(), "pirate-workerd-state-"));
  t.after(() => rmSync(persistDir, { recursive: true, force: true }));

  const mf = new Miniflare({
    d1Persist: join(persistDir, "d1"),
    workers: [
      {
        name: "driver",
        modules: true,
        compatibilityDate: "2026-08-06",
        serviceBindings: {
          SIGNING: "signing",
          PUBLISHING: "publishing",
          RECOGNITION: "recognition",
          REGISTRATION: "registration",
        },
        script: `export default {
          async fetch(req, env) {
            const target = req.headers.get("x-target-worker");
            const targetUrl = req.headers.get("x-target-url");
            const headers = new Headers();
            const ct = req.headers.get("content-type");
            if (ct) headers.set("content-type", ct);
            const init = { method: req.method, headers, ...(req.method !== "GET" && req.method !== "HEAD" ? { body: await req.arrayBuffer() } : {}) };
            return env[target].fetch(new Request(targetUrl, init));
          }
        };`,
      },
      {
        name: "signing-assets",
        modules: true,
        compatibilityDate: "2026-08-06",
        script: `export default {
          fetch(req) {
            const p = new URL(req.url).pathname;
            if (p === "/operator-signing") return new Response(${JSON.stringify(new TextDecoder().decode(signingHtml))}, { headers: { "content-type": "text/html; charset=utf-8" } });
            if (p === "/assets/app.js") return new Response(${JSON.stringify(new TextDecoder().decode(signingJs))}, { headers: { "content-type": "text/javascript; charset=utf-8" } });
            return new Response(null, { status: 404 });
          }
        };`,
      },
      {
        name: "verifier-stub",
        modules: true,
        compatibilityDate: "2026-08-06",
        script: "export default { fetch() { return new Response(null, { status: 503 }); } };",
      },
      {
        name: "signing",
        modules: [{ type: "ESModule", path: "signing-worker.mjs", contents: signingCode }],
        compatibilityDate: "2026-08-06",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        serviceBindings: { ASSETS: "signing-assets" },
        bindings: {
          NETWORK: "testnet",
          PUBLISHING_ORIGIN: publishingOrigin,
          OPERATOR_SIGNING_PROFILE_JSON: canonical(signingClosure),
          OPERATOR_SIGNING_CLOSURE_SHA256: signingClosureSha256,
        },
      },
      {
        name: "publishing",
        modules: [{ type: "ESModule", path: "publishing-worker.mjs", contents: publishingCode }],
        compatibilityDate: "2026-08-06",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        d1Databases: { DB: "PUBLISHING", REGISTRAR_DB: "REGISTRAR", COMMUNITIES: "COMMUNITIES" },
        r2Buckets: { MEDIA: "MEDIA" },
        queueProducers: { JOBS: "publishing-jobs" },
        bindings: {
          NETWORK: "testnet",
          SERVICE_ORIGIN: publishingOrigin,
          SERVICE_PROFILE_HASH: managedProfileHash,
          SERVICE_BUDGET_PERIOD: "local",
          SERVICE_REQUEST_CAP: "5",
          ACRCLOUD_HOST: recBinding.identifyHost,
          SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
          PRIMARY_TRUST_JSON: canonical(primaryIssuer.trust),
          PUBLISHING_JOURNAL_JSON: canonical(pubJournal),
          MODERATION_SIGNER_PRIVATE_KEY: moderationKey,
          FILEBASE_IPFS_TOKEN: "workerd-filebase-token",
        },
      },
      {
        name: "recognition",
        modules: [{ type: "ESModule", path: "recognition-worker.mjs", contents: recognitionCode }],
        compatibilityDate: "2026-08-06",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        d1Databases: { DB: "RECOGNITION", ADMISSION_DB: "PUBLISHING" },
        queueProducers: { JOBS: "recognition-jobs" },
        durableObjects: { RECOGNITION_MAILBOX: { className: "Mailbox", useSQLite: true } },
        bindings: {
          NETWORK: "testnet",
          RECOGNITION_SERVICE_POLICY_JSON: canonical(signedRecPolicy),
          SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
          RECOGNITION_SIGNER_PRIVATE_KEY: recognitionKey,
          ACRCLOUD_HOST: recBinding.identifyHost,
          ACRCLOUD_ACCESS_KEY: "workerd-access-key",
          ACRCLOUD_ACCESS_SECRET: "workerd-access-secret",
          ACRCLOUD_CATALOG_TOKEN: "workerd-catalog-token",
        },
      },
      {
        name: "registration",
        modules: [{ type: "ESModule", path: "registration-worker.mjs", contents: registrationCode }],
        compatibilityDate: "2026-08-06",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        d1Databases: {
          DB: "REGISTRAR",
          COMMUNITIES: "COMMUNITIES",
          INSTALL_AVAILABILITY: "AVAILABILITY",
          PUBLISHING_DB: "PUBLISHING",
        },
        serviceBindings: {
          INSTALLATION_VERIFIER: "verifier-stub",
          SIGNING_SERVICE: "signing",
          PUBLISHING_SERVICE: "publishing",
          RECOGNITION_SERVICE: "recognition",
        },
        bindings: {
          NETWORK: "testnet",
          INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint: verifierEndpoint }),
          INSTALLATION_VERIFIER_KEYS: verifierKeys,
          CONTRACT_REGISTRAR_VALID_UNTIL: String(networks.testnet.registrar.validUntil),
          DAILY_SETTINGS_READS: "5",
          REQUIRE_CREDENTIAL_BINDING: "true",
          HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
          HOSTED_COMMUNITY_CONFIGURATION_JSON: regConfigJson,
          HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(regConfigJson),
          HOSTED_REGISTRAR_PRIVATE_KEY: registrarKey,
          HOSTED_REGISTRAR_UNTIL: String(networks.testnet.registrar.validUntil),
          HOSTED_PRIMARY_KEYS: JSON.stringify({ privateKey: primaryIssuer.pkcs8.toString("base64") }),
          SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
          CENTRAL_SERVICE_SIGNING_KEY: serviceIssuer.secretJson,
          GRANT_SERVICE_CONFIG_JSON: grantConfigJson,
          HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
          ACRCLOUD_HOST: recBinding.identifyHost,
          ACRCLOUD_ACCESS_KEY: "workerd-access-key",
          INSTALL_APPROVED_RELEASES: JSON.stringify([
            { sourceHead, files: { "service-interface.json": CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256 } },
          ]),
        },
      },
    ],
  });
  t.after(() => mf.dispose());

  // Apply migrations + bootstrap rows to the live Miniflare workerd D1 databases!
  const liveD1s = {
    journal: (await mf.getD1Database("DB", "registration")) as unknown as D1Database,
    communities: (await mf.getD1Database("COMMUNITIES", "registration")) as unknown as D1Database,
    availability: (await mf.getD1Database("INSTALL_AVAILABILITY", "registration")) as unknown as D1Database,
    publishing: (await mf.getD1Database("DB", "publishing")) as unknown as D1Database,
    recognition: (await mf.getD1Database("DB", "recognition")) as unknown as D1Database,
  };
  await migrateSharedStack(liveD1s);
  await liveD1s.publishing.exec(bootstrap.publishingSql);
  await liveD1s.recognition.exec(bootstrap.recognitionSql);

  const driverWorker = await mf.getWorker("driver");
  const publishingWorker = await mf.getWorker("publishing");
  const recognitionWorker = await mf.getWorker("recognition");

  const callWorkerd = (target: string, targetUrl: string, init?: { method?: string; body?: string }) =>
    driverWorker.fetch("http://driver.internal/", {
      method: init?.method ?? "GET",
      headers: {
        "x-target-worker": target,
        "x-target-url": targetUrl,
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      ...(init?.body ? { body: init.body } : {}),
    });

  // 1) SigningPage in workerd (manifest + page)
  const mRes = await callWorkerd("SIGNING", `${signingOrigin}/operator-signing/manifest.json`);
  assert.equal(mRes.status, 200, await mRes.clone().text());
  assert.equal(((await mRes.json()) as { closureSha256: string }).closureSha256, signingClosureSha256);
  const sPage = await callWorkerd(
    "SIGNING",
    `${signingOrigin}/operator-signing?openerOrigin=${encodeURIComponent("http://127.0.0.1:4321")}`,
  );
  assert.equal(sPage.status, 200);

  // 2) Publishing in workerd (availability + scheduled without managed_service_configuration_unavailable!)
  const pAvail = await callWorkerd("PUBLISHING", `${publishingOrigin}/v1/internal/availability`);
  assert.equal(pAvail.status, 200, await pAvail.clone().text());
  const pCron = await publishingWorker.scheduled();
  assert.equal(pCron.outcome, "ok");

  // 3) Recognition in workerd (availability + zero-community scheduled!)
  const rAvail = await callWorkerd("RECOGNITION", `${recognitionOrigin}/v1/internal/availability`);
  assert.equal(rAvail.status, 200, await rAvail.clone().text());
  const rCron = await recognitionWorker.scheduled();
  assert.equal(rCron.outcome, "ok");

  // 4) Registration in workerd (boots cleanly, serves default routes with named bindings!)
  const iRes = await callWorkerd("REGISTRATION", `${serviceOrigin}/install/v1/${sourceHead}`);
  assert.equal(iRes.status, 503);
  const seRes = await callWorkerd("REGISTRATION", `${serviceOrigin}/v1/site-evidence`, {
    method: "POST",
    body: JSON.stringify({ bad: true }),
  });
  assert.equal(seRes.status, 400);
  const hsRes = await callWorkerd("REGISTRATION", `${serviceOrigin}/v1/host-settings`, {
    method: "POST",
    body: JSON.stringify({ bad: true }),
  });
  assert.equal(hsRes.status, 400);
});

test("private Node verifier server enforces real TLS 1.3 leaf X.509 certificate verification and refuses self-signed certs", { timeout: 30_000 }, async (t) => {
  const hostname = "node-verifier-tls.example";
  const publicIpv4 = "93.184.216.34";
  const certs = makeTestCaAndLeaf(hostname);
  const httpChallenge = hashText("http-challenge-value").slice(2);
  const httpsChallenge = hashText("https-challenge-value").slice(2);
  const dnsTxt = hashText("dns-challenge-value").slice(2);

  // Start real local HTTP + TLS 1.3 servers (with CA-signed cert) + untrusted self-signed TLS 1.3 server
  const httpServer = createHttpServer((req, res) => {
    if (req.url === SITE_CHALLENGE_PATH) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end(httpChallenge);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    httpServer.closeAllConnections();
    httpServer.close(() => resolve());
  }));
  const httpPort = (httpServer.address() as AddressInfo).port;

  const tlsServer = createTlsServer(
    {
      key: certs.leafKeyPem,
      cert: certs.leafCertPem,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
    },
    (socket) => {
      socket.once("data", (buf) => {
        const reqLine = buf.toString("utf8").split("\r\n")[0] ?? "";
        if (reqLine.includes(SITE_CHALLENGE_PATH)) {
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nContent-Length: ${httpsChallenge.length}\r\nConnection: close\r\n\r\n${httpsChallenge}`,
          );
          return;
        }
        const payload = JSON.stringify({ ok: true, tls: "1.3" });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nAge: 0\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n${payload}`,
        );
      });
    },
  );
  await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => tlsServer.close(() => resolve())));
  const tlsPort = (tlsServer.address() as AddressInfo).port;

  const selfSignedServer = createTlsServer(
    { key: certs.selfKeyPem, cert: certs.selfCertPem, minVersion: "TLSv1.3" },
    (socket) => socket.end("HTTP/1.1 200 OK\r\n\r\n"),
  );
  await new Promise<void>((resolve) => selfSignedServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => selfSignedServer.close(() => resolve())));
  const selfSignedPort = (selfSignedServer.address() as AddressInfo).port;

  const verifierId = "node-verifier-1";
  const endpoint = "https://verifier.private.example/v1/observe";
  const requestKey = randomBytes(32).toString("hex");
  const answerKey = randomBytes(32).toString("hex");
  const serviceOrigin = "https://service.central.example";
  const now = () => Math.floor(Date.now() / 1000);

  let targetTlsPort = tlsPort;
  const connectToLocalTls: Parameters<typeof createPinnedTlsTransport>[0]["connectTls"] = (opts) => {
    const sock = tlsConnect({
      host: "127.0.0.1",
      port: targetTlsPort,
      servername: opts.servername,
      minVersion: opts.minVersion,
      rejectUnauthorized: opts.rejectUnauthorized,
      ca: certs.caPem,
    });
    // Report the pinned public IPv4 as remoteAddress since loopback simulates the public peer
    Object.defineProperty(sock, "remoteAddress", { value: opts.host, configurable: true });
    return sock;
  };
  const { connect: tcpConnect } = await import("node:net");
  const connectToLocalTcp = (opts: { host: string; port: 80; signal: AbortSignal }) => {
    const sock = tcpConnect({ host: "127.0.0.1", port: httpPort });
    Object.defineProperty(sock, "remoteAddress", { value: opts.host, configurable: true });
    return sock;
  };

  const nodeServer = createNodeVerifierServer({
    env: {
      NETWORK: "testnet",
      SERVICE_ORIGIN: serviceOrigin,
      INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint }),
      INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId, requestKey, answerKey }),
    },
    overrides: {
      clock: now,
      web2: {
        resolverId: "local-test-dns",
        async resolve() {
          const tNow = now();
          return { resolverId: "local-test-dns", hostname, ipv4Addresses: [publicIpv4], observedAt: tNow - 1, expiresAt: tNow + 60 };
        },
      },
      siteDns: {
        async resolveSiteDns() {
          const tNow = now();
          return { addresses: [publicIpv4], txt: dnsTxt, observedAt: tNow - 1, expiresAt: tNow + 60 };
        },
      },
      transport: createPinnedTlsTransport({ connectTls: connectToLocalTls, clock: now }),
      siteChallenge: createDirectSiteChallengeTransport({
        connectTcp: connectToLocalTcp,
        connectTls: connectToLocalTls,
        clock: now,
      }),
    },
  });
  const listening = await nodeServer.listen();
  t.after(async () => {
    nodeServer.server.closeAllConnections();
    await nodeServer.close();
  });

  const keys = verifierKeys({ requestKey, answerKey });
  const lifetimeSeconds = lifetimeMs / 1000;

  // 1) Real HTTP request to private Node verifier for site observation (exercises real Node TLS 1.3 + getPeerX509Certificate!)
  const tSite = now();
  const siteReqBody = canonical({
    schema: SITE_OBSERVATION_REQUEST_SCHEMA,
    network: "testnet",
    chainId: 6343,
    serviceOrigin,
    verifierId,
    observationNonce: "a".repeat(64),
    requestSha256: "c".repeat(64),
    hostname,
    expectedIpv4: publicIpv4,
    issuedAt: tSite,
    validUntil: tSite + lifetimeSeconds,
  });
  const siteBytes = new TextEncoder().encode(siteReqBody);
  const siteTag = await authenticate(keys.request, siteBytes);
  const siteRes = await fetch(listening.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: siteBytes,
  });
  assert.equal(siteRes.status, 200, siteRes.headers.get("x-pirate-verifier") ?? "");
  const siteAnswerBytes = new Uint8Array(await siteRes.arrayBuffer());
  await verifyTag(keys.answer, siteRes.headers.get("x-pirate-answer"), siteAnswerBytes, siteTag);
  const siteAnswer = JSON.parse(new TextDecoder().decode(siteAnswerBytes)) as {
    peerIpv4: string;
    http: string;
    https: string;
    txt: string;
  };
  assert.equal(siteAnswer.peerIpv4, publicIpv4);
  assert.equal(siteAnswer.http, httpChallenge);
  assert.equal(siteAnswer.https, httpsChallenge);
  assert.equal(siteAnswer.txt, dnsTxt);

  // 1b) Replaying the exact same site observation request to the same private Node server is REFUSED (403 request_replayed)!
  const siteReplayRes = await fetch(listening.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: siteBytes,
  });
  assert.equal(siteReplayRes.status, 403);
  assert.equal(siteReplayRes.headers.get("x-pirate-verifier"), "request_replayed");

  // 2) Real HTTP request to private Node verifier for installation observation (exercises real getPeerX509Certificate + SPKI!)
  const enrollmentId = hashText("node-enr");
  const communityId = hashText("node-com");
  const installationId = hashText("node-inst");
  const nonce = hashText("node-nonce");
  const tInst = now();
  const instReqBody = canonical({
    schema: "pirate.installation-observation-request/1",
    network: "testnet",
    chainId: 6343,
    serviceOrigin,
    verifierId,
    mode: "web2",
    enrollmentId,
    communityId,
    installationId,
    origin: `https://${hostname}`,
    planCommitment: hashText("node-plan"),
    challenge: `https://${hostname}/.well-known/pirate-community.json?enrollmentId=${enrollmentId}&communityId=${communityId}&installationId=${installationId}&nonce=${nonce}`,
    nonce,
    authorizationHash: hashText("node-auth"),
    previousSequence: 0,
    issuedAt: tInst,
    validUntil: tInst + lifetimeSeconds,
  });
  const instBytes = new TextEncoder().encode(instReqBody);
  const instTag = await authenticate(keys.request, instBytes);
  const instRes = await fetch(listening.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": instTag },
    body: instBytes,
  });
  assert.equal(instRes.status, 200, instRes.headers.get("x-pirate-verifier") ?? "");
  const instAnswerBytes = new Uint8Array(await instRes.arrayBuffer());
  await verifyTag(keys.answer, instRes.headers.get("x-pirate-answer"), instAnswerBytes, instTag);
  const firstLine = JSON.parse(new TextDecoder().decode(instAnswerBytes).split("\n")[0]!) as {
    tlsVerified: boolean;
    peer: { ipv4: string; spkiSha256: string };
  };
  assert.equal(firstLine.tlsVerified, true);
  assert.equal(firstLine.peer.ipv4, publicIpv4);
  assert.match(firstLine.peer.spkiSha256, /^[a-f0-9]{64}$/);

  // 2b) Replaying the exact same installation observation request to the same private Node server is REFUSED (403 request_replayed)!
  const instReplayRes = await fetch(listening.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": instTag },
    body: instBytes,
  });
  assert.equal(instReplayRes.status, 403);
  assert.equal(instReplayRes.headers.get("x-pirate-verifier"), "request_replayed");

  // 3) Stage/server isolation + persistent maxConcurrent throttling on a second server instance!
  let releaseWeb2Gate: (() => void) | undefined;
  let web2Entered: (() => void) | undefined;
  let holdWeb2 = false;
  let releaseSiteGate: (() => void) | undefined;
  let siteEntered: (() => void) | undefined;
  let holdSite = false;
  const nodeServerB = createNodeVerifierServer({
    env: {
      NETWORK: "testnet",
      SERVICE_ORIGIN: serviceOrigin,
      INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint }),
      INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId, requestKey, answerKey }),
    },
    overrides: {
      clock: now,
      maxConcurrent: 1,
      web2: {
        resolverId: "local-test-dns-b",
        async resolve() {
          if (holdWeb2) {
            web2Entered?.();
            await new Promise<void>((resolve) => {
              releaseWeb2Gate = resolve;
            });
          }
          const tNow = now();
          return { resolverId: "local-test-dns-b", hostname, ipv4Addresses: [publicIpv4], observedAt: tNow - 1, expiresAt: tNow + 60 };
        },
      },
      siteDns: {
        async resolveSiteDns() {
          if (holdSite) {
            siteEntered?.();
            await new Promise<void>((resolve) => {
              releaseSiteGate = resolve;
            });
          }
          const tNow = now();
          return { addresses: [publicIpv4], txt: dnsTxt, observedAt: tNow - 1, expiresAt: tNow + 60 };
        },
      },
      transport: createPinnedTlsTransport({ connectTls: connectToLocalTls, clock: now }),
      siteChallenge: createDirectSiteChallengeTransport({
        connectTcp: connectToLocalTcp,
        connectTls: connectToLocalTls,
        clock: now,
      }),
    },
  });
  const listeningB = await nodeServerB.listen();
  t.after(async () => {
    releaseWeb2Gate?.();
    releaseSiteGate?.();
    nodeServerB.server.closeAllConnections();
    await nodeServerB.close();
  });

  // 3a) Stage/server isolation: nodeServerB does NOT share nodeServer's seen map, so it accepts
  // the exact requests nodeServer already recorded, and then rejects replays against itself!
  const isoSiteRes = await fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: siteBytes,
  });
  assert.equal(isoSiteRes.status, 200, isoSiteRes.headers.get("x-pirate-verifier") ?? "");
  const isoSiteReplay = await fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: siteBytes,
  });
  assert.equal(isoSiteReplay.status, 403);
  assert.equal(isoSiteReplay.headers.get("x-pirate-verifier"), "request_replayed");

  // 3b) maxConcurrent=1 on installation verifier across concurrent HTTP requests to nodeServerB
  holdWeb2 = true;
  const web2InFlightReady = new Promise<void>((resolve) => {
    web2Entered = resolve;
  });
  const makeInstPayload = async (tagLabel: string) => {
    const n = hashText(tagLabel);
    const ts = now();
    const raw = canonical({
      schema: "pirate.installation-observation-request/1",
      network: "testnet",
      chainId: 6343,
      serviceOrigin,
      verifierId,
      mode: "web2",
      enrollmentId,
      communityId,
      installationId,
      origin: `https://${hostname}`,
      planCommitment: hashText("node-plan"),
      challenge: `https://${hostname}/.well-known/pirate-community.json?enrollmentId=${enrollmentId}&communityId=${communityId}&installationId=${installationId}&nonce=${n}`,
      nonce: n,
      authorizationHash: hashText("node-auth"),
      previousSequence: 0,
      issuedAt: ts,
      validUntil: ts + lifetimeSeconds,
    });
    const b = new TextEncoder().encode(raw);
    const tag = await authenticate(keys.request, b);
    return { b, tag };
  };
  const reqInst1 = await makeInstPayload("conc-inst-1");
  const reqInst2 = await makeInstPayload("conc-inst-2");
  const pInst1 = fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": reqInst1.tag },
    body: reqInst1.b,
  });
  await web2InFlightReady;
  const busyInstRes = await fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": reqInst2.tag },
    body: reqInst2.b,
  });
  assert.equal(busyInstRes.status, 503);
  assert.equal(busyInstRes.headers.get("x-pirate-verifier"), "hns_verifier_busy");
  holdWeb2 = false;
  releaseWeb2Gate?.();
  assert.equal((await pInst1).status, 200);
  // After reqInst1 finishes, slot is released cleanly!
  const reqInst3 = await makeInstPayload("conc-inst-3");
  const afterBusyInstRes = await fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": reqInst3.tag },
    body: reqInst3.b,
  });
  assert.equal(afterBusyInstRes.status, 200);

  // 3c) maxConcurrent=1 on site observer across concurrent HTTP requests to nodeServerB
  holdSite = true;
  const siteInFlightReady = new Promise<void>((resolve) => {
    siteEntered = resolve;
  });
  const makeSitePayload = async (reqHex: string) => {
    const ts = now();
    const raw = canonical({
      schema: SITE_OBSERVATION_REQUEST_SCHEMA,
      network: "testnet",
      chainId: 6343,
      serviceOrigin,
      verifierId,
      observationNonce: hashText(`obs-nonce-${reqHex}`).slice(2),
      requestSha256: reqHex,
      hostname,
      expectedIpv4: publicIpv4,
      issuedAt: ts,
      validUntil: ts + lifetimeSeconds,
    });
    const b = new TextEncoder().encode(raw);
    const tag = await authenticate(keys.request, b);
    return { b, tag };
  };
  const reqSite1 = await makeSitePayload("1".repeat(64));
  const reqSite2 = await makeSitePayload("2".repeat(64));
  const pSite1 = fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": reqSite1.tag },
    body: reqSite1.b,
  });
  await siteInFlightReady;
  const busySiteRes = await fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": reqSite2.tag },
    body: reqSite2.b,
  });
  assert.equal(busySiteRes.status, 503);
  assert.equal(busySiteRes.headers.get("x-pirate-verifier"), "hns_verifier_busy");
  holdSite = false;
  releaseSiteGate?.();
  assert.equal((await pSite1).status, 200);
  const reqSite3 = await makeSitePayload("3".repeat(64));
  const afterBusySiteRes = await fetch(listeningB.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": reqSite3.tag },
    body: reqSite3.b,
  });
  assert.equal(afterBusySiteRes.status, 200);

  // 4) Untrusted self-signed TLS 1.3 cert is REFUSED!
  targetTlsPort = selfSignedPort;
  const tSelf = now();
  const selfReqBody = canonical({
    schema: SITE_OBSERVATION_REQUEST_SCHEMA,
    network: "testnet",
    chainId: 6343,
    serviceOrigin,
    verifierId,
    observationNonce: "b".repeat(64),
    requestSha256: "d".repeat(64),
    hostname,
    expectedIpv4: publicIpv4,
    issuedAt: tSelf,
    validUntil: tSelf + lifetimeSeconds,
  });
  const selfBytes = new TextEncoder().encode(selfReqBody);
  const selfTag = await authenticate(keys.request, selfBytes);
  const selfRes = await fetch(listening.url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pirate-request": selfTag },
    body: selfBytes,
  });
  assert.equal(selfRes.status, 503);
});
