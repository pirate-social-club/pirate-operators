import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { canonical, hashText } from "../../packages/community/common.ts";
import { authenticate, lifetimeMs, verifierKeys, verifyTag } from "../../packages/community/hns-verifier-exchange.ts";
import { MAX_REQUEST_BYTES, VerifierRefusal } from "./safety.ts";
import {
  assertLoopbackHost,
  createNodeVerifierServer,
  createProductionNodeVerifierServer,
  loadNodeVerifierTlsFromFiles,
  parseListenPort,
} from "./server.ts";
import {
  createDirectSiteChallengeTransport,
  SITE_CHALLENGE_PATH,
  SITE_OBSERVATION_REQUEST_SCHEMA,
} from "./site.ts";
import { createPinnedTlsTransport } from "./transport.ts";

interface SyntheticPki {
  dir: string;
  serverCaCertPath: string;
  serverCertPath: string;
  serverKeyPath: string;
  wrongHostCertPath: string;
  wrongHostKeyPath: string;
  mismatchKeyPath: string;
  clientCaCertPath: string;
  clientCertPath: string;
  clientKeyPath: string;
  untrustedClientCertPath: string;
  untrustedClientKeyPath: string;
  siteCaPem: string;
  siteLeafCertPem: string;
  siteLeafKeyPem: string;
  serverCaPem: string;
  clientCertPem: string;
  clientKeyPem: string;
  untrustedClientCertPem: string;
  untrustedClientKeyPem: string;
}

function makeSyntheticPki(verifierHostname: string, siteHostname: string): SyntheticPki {
  const dir = mkdtempSync(join(tmpdir(), "pirate-verifier-mtls-"));
  const runOpenssl = (args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });

  // 1. Server CA + leaf cert for verifierHostname + wrong-host leaf cert
  const serverCaKey = join(dir, "server-ca.key");
  const serverCaCert = join(dir, "server-ca.pem");
  runOpenssl([
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", serverCaKey, "-out", serverCaCert, "-days", "2",
    "-subj", "/CN=Pirate Synthetic Server CA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);

  const issueLeaf = (prefix: string, caCert: string, caKey: string, cn: string, eku: string, san?: string) => {
    const keyPath = join(dir, `${prefix}.key`);
    const csrPath = join(dir, `${prefix}.csr`);
    const certPath = join(dir, `${prefix}.pem`);
    const extPath = join(dir, `${prefix}.ext`);
    runOpenssl([
      "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-keyout", keyPath, "-out", csrPath, "-subj", `/CN=${cn}`,
    ]);
    const extLines = [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      `extendedKeyUsage=${eku}`,
      ...(san ? [`subjectAltName=${san}`] : []),
    ];
    writeFileSync(extPath, extLines.join("\n") + "\n", "utf8");
    runOpenssl([
      "x509", "-req", "-in", csrPath, "-CA", caCert, "-CAkey", caKey, "-CAcreateserial",
      "-out", certPath, "-days", "2", "-extfile", extPath,
    ]);
    chmodSync(keyPath, 0o600);
    return { keyPath, certPath };
  };

  const serverLeaf = issueLeaf("server", serverCaCert, serverCaKey, verifierHostname, "serverAuth", `DNS:${verifierHostname}`);
  const wrongHostLeaf = issueLeaf("wrong-host", serverCaCert, serverCaKey, "wrong.private.example", "serverAuth", "DNS:wrong.private.example");
  const mismatchKeyPath = join(dir, "mismatch.key");
  runOpenssl(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", mismatchKeyPath]);
  chmodSync(mismatchKeyPath, 0o600);

  // 2. Dedicated Client CA + authorized client cert
  const clientCaKey = join(dir, "client-ca.key");
  const clientCaCert = join(dir, "client-ca.pem");
  runOpenssl([
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", clientCaKey, "-out", clientCaCert, "-days", "2",
    "-subj", "/CN=Pirate Synthetic Client CA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  const clientLeaf = issueLeaf("client", clientCaCert, clientCaKey, "workers-vpc-client", "clientAuth");

  // 3. Untrusted Client CA + unauthorized client cert
  const untrustedCaKey = join(dir, "untrusted-ca.key");
  const untrustedCaCert = join(dir, "untrusted-ca.pem");
  runOpenssl([
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", untrustedCaKey, "-out", untrustedCaCert, "-days", "2",
    "-subj", "/CN=Pirate Synthetic Untrusted CA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  const untrustedClient = issueLeaf("untrusted-client", untrustedCaCert, untrustedCaKey, "other-client", "clientAuth");

  // 4. Target community site CA + leaf cert
  const siteCaKey = join(dir, "site-ca.key");
  const siteCaCert = join(dir, "site-ca.pem");
  runOpenssl([
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", siteCaKey, "-out", siteCaCert, "-days", "2",
    "-subj", "/CN=Pirate Synthetic Site CA",
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  const siteLeaf = issueLeaf("site", siteCaCert, siteCaKey, siteHostname, "serverAuth", `DNS:${siteHostname}`);

  return {
    dir,
    serverCaCertPath: serverCaCert,
    serverCertPath: serverLeaf.certPath,
    serverKeyPath: serverLeaf.keyPath,
    wrongHostCertPath: wrongHostLeaf.certPath,
    wrongHostKeyPath: wrongHostLeaf.keyPath,
    mismatchKeyPath,
    clientCaCertPath: clientCaCert,
    clientCertPath: clientLeaf.certPath,
    clientKeyPath: clientLeaf.keyPath,
    untrustedClientCertPath: untrustedClient.certPath,
    untrustedClientKeyPath: untrustedClient.keyPath,
    siteCaPem: readFileSync(siteCaCert, "utf8"),
    siteLeafCertPem: readFileSync(siteLeaf.certPath, "utf8"),
    siteLeafKeyPem: readFileSync(siteLeaf.keyPath, "utf8"),
    serverCaPem: readFileSync(serverCaCert, "utf8"),
    clientCertPem: readFileSync(clientLeaf.certPath, "utf8"),
    clientKeyPem: readFileSync(clientLeaf.keyPath, "utf8"),
    untrustedClientCertPem: readFileSync(untrustedClient.certPath, "utf8"),
    untrustedClientKeyPem: readFileSync(untrustedClient.keyPath, "utf8"),
  };
}

function sendHttpsRequest(options: {
  host: string;
  port: number;
  path: string;
  method?: string;
  servername?: string;
  hostHeader?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | Buffer | string;
  ca?: string;
  cert?: string;
  key?: string;
  rejectUnauthorized?: boolean;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: options.host,
        port: options.port,
        path: options.path,
        method: options.method ?? "POST",
        servername: options.servername,
        ca: options.ca,
        cert: options.cert,
        key: options.key,
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        minVersion: "TLSv1.3",
        agent: false,
        headers: {
          ...(options.hostHeader !== undefined ? { host: options.hostHeader } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

test("production HTTPS mTLS verifier serves authorized requests and retains HMAC, bounds, replay, concurrency, and site verification", { timeout: 30_000 }, async (t) => {
  const verifierHostname = "verifier.private.example";
  const siteHostname = "community-mtls.example";
  const publicIpv4 = "93.184.216.34";
  const pki = makeSyntheticPki(verifierHostname, siteHostname);
  t.after(() => rmSync(pki.dir, { recursive: true, force: true }));

  const httpChallenge = hashText("mtls-http-challenge").slice(2);
  const httpsChallenge = hashText("mtls-https-challenge").slice(2);
  const dnsTxt = hashText("mtls-dns-challenge").slice(2);

  // Target site HTTP + TLS 1.3 servers
  const siteHttp = createHttpServer((req, res) => {
    if (req.url === SITE_CHALLENGE_PATH) {
      res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end(httpChallenge);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => siteHttp.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    siteHttp.closeAllConnections();
    siteHttp.close(() => resolve());
  }));
  const siteHttpPort = (siteHttp.address() as AddressInfo).port;

  const siteTls = createTlsServer(
    { key: pki.siteLeafKeyPem, cert: pki.siteLeafCertPem, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" },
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
  await new Promise<void>((resolve) => siteTls.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => siteTls.close(() => resolve())));
  const siteTlsPort = (siteTls.address() as AddressInfo).port;

  const connectToSiteTls: Parameters<typeof createPinnedTlsTransport>[0]["connectTls"] = (opts) => {
    const sock = tlsConnect({
      host: "127.0.0.1",
      port: siteTlsPort,
      servername: opts.servername,
      minVersion: opts.minVersion,
      rejectUnauthorized: opts.rejectUnauthorized,
      ca: pki.siteCaPem,
    });
    Object.defineProperty(sock, "remoteAddress", { value: opts.host, configurable: true });
    return sock;
  };
  const { connect: tcpConnect } = await import("node:net");
  const connectToSiteTcp = (opts: { host: string; port: 80; signal: AbortSignal }) => {
    const sock = tcpConnect({ host: "127.0.0.1", port: siteHttpPort });
    Object.defineProperty(sock, "remoteAddress", { value: opts.host, configurable: true });
    return sock;
  };

  const verifierId = "node-verifier-tls-1";
  const endpointPath = "/v1/observe";
  const endpoint = `https://${verifierHostname}${endpointPath}`;
  const serviceOrigin = "https://service.central.example";
  const requestKey = randomBytes(32).toString("hex");
  const answerKey = randomBytes(32).toString("hex");
  const now = () => Math.floor(Date.now() / 1000);

  let holdSite = false;
  let siteEntered: (() => void) | undefined;
  let releaseSiteGate: (() => void) | undefined;

  const prodServer = createProductionNodeVerifierServer(
    {
      VERIFIER_LISTEN_HOST: "127.0.0.1",
      VERIFIER_LISTEN_PORT: "0",
      VERIFIER_TLS_CERT_FILE: pki.serverCertPath,
      VERIFIER_TLS_KEY_FILE: pki.serverKeyPath,
      VERIFIER_TLS_CLIENT_CA_FILE: pki.clientCaCertPath,
      NETWORK: "testnet",
      SERVICE_ORIGIN: serviceOrigin,
      INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint }),
      INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId, requestKey, answerKey }),
    },
    {
      clock: now,
      maxConcurrent: 1,
      web2: {
        resolverId: "local-test-dns",
        async resolve() {
          const tNow = now();
          return { resolverId: "local-test-dns", hostname: siteHostname, ipv4Addresses: [publicIpv4], observedAt: tNow - 1, expiresAt: tNow + 60 };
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
      transport: createPinnedTlsTransport({ connectTls: connectToSiteTls, clock: now }),
      siteChallenge: createDirectSiteChallengeTransport({
        connectTcp: connectToSiteTcp,
        connectTls: connectToSiteTls,
        clock: now,
      }),
    },
  );
  const listening = await prodServer.listen();
  t.after(async () => {
    prodServer.server.closeAllConnections();
    await prodServer.close();
  });

  assert.equal(listening.host, "127.0.0.1");
  assert.ok(listening.url.startsWith("https://127.0.0.1:"), `expected https URL, got ${listening.url}`);

  const keys = verifierKeys({ requestKey, answerKey });
  const lifetimeSeconds = lifetimeMs / 1000;

  // 1) Authorized mTLS site observation with normal SNI + full server CA verification
  const tSite = now();
  const siteBody = canonical({
    schema: SITE_OBSERVATION_REQUEST_SCHEMA,
    network: "testnet",
    chainId: 6343,
    serviceOrigin,
    verifierId,
    observationNonce: "1".repeat(64),
    requestSha256: "2".repeat(64),
    hostname: siteHostname,
    expectedIpv4: publicIpv4,
    issuedAt: tSite,
    validUntil: tSite + lifetimeSeconds,
  });
  const siteBytes = new TextEncoder().encode(siteBody);
  const siteTag = await authenticate(keys.request, siteBytes);

  const siteRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port: listening.port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: verifierHostname,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: siteBytes,
  });
  assert.equal(siteRes.status, 200);
  const siteAnswerTag = siteRes.headers["x-pirate-answer"];
  assert.equal(typeof siteAnswerTag, "string");
  await verifyTag(keys.answer, siteAnswerTag as string, new Uint8Array(siteRes.body), siteTag);
  const sitePayload = JSON.parse(siteRes.body.toString("utf8")) as {
    hostname: string;
    peerIpv4: string;
    http: string;
    https: string;
    txt: string;
  };
  assert.equal(sitePayload.hostname, siteHostname);
  assert.equal(sitePayload.peerIpv4, publicIpv4);
  assert.equal(sitePayload.http, httpChallenge);
  assert.equal(sitePayload.https, httpsChallenge);
  assert.equal(sitePayload.txt, dnsTxt);

  // 2) Replay is refused over mTLS
  const replayRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port: listening.port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: `${verifierHostname}:${listening.port}`,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: siteBytes,
  });
  assert.equal(replayRes.status, 403);
  assert.equal(replayRes.headers["x-pirate-verifier"], "request_replayed");

  // 3) Bad HMAC is refused over mTLS
  const badHmacRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port: listening.port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: verifierHostname,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    headers: { "content-type": "application/json", "x-pirate-request": "0".repeat(64) },
    body: siteBytes,
  });
  assert.equal(badHmacRes.status, 403);

  // 4) Request body exceeding MAX_REQUEST_BYTES is refused
  const oversizeRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port: listening.port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: verifierHostname,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    headers: { "content-type": "application/json", "x-pirate-request": siteTag },
    body: Buffer.alloc(MAX_REQUEST_BYTES + 1, 0x61),
  });
  assert.equal(oversizeRes.status, 400);
  assert.equal(oversizeRes.headers["x-pirate-verifier"], "request_body_size_invalid");

  // 5) Concurrency limit (maxConcurrent = 1) is enforced over mTLS
  holdSite = true;
  const enteredPromise = new Promise<void>((resolve) => {
    siteEntered = resolve;
  });
  const makeSiteReq = async (nonceChar: string) => {
    const ts = now();
    const b = new TextEncoder().encode(
      canonical({
        schema: SITE_OBSERVATION_REQUEST_SCHEMA,
        network: "testnet",
        chainId: 6343,
        serviceOrigin,
        verifierId,
        observationNonce: nonceChar.repeat(64),
        requestSha256: "3".repeat(64),
        hostname: siteHostname,
        expectedIpv4: publicIpv4,
        issuedAt: ts,
        validUntil: ts + lifetimeSeconds,
      }),
    );
    const tag = await authenticate(keys.request, b);
    return sendHttpsRequest({
      host: "127.0.0.1",
      port: listening.port,
      path: endpointPath,
      servername: verifierHostname,
      hostHeader: verifierHostname,
      ca: pki.serverCaPem,
      cert: pki.clientCertPem,
      key: pki.clientKeyPem,
      headers: { "content-type": "application/json", "x-pirate-request": tag },
      body: b,
    });
  };
  const firstInFlight = makeSiteReq("a");
  await enteredPromise;
  const secondBusy = await makeSiteReq("b");
  assert.equal(secondBusy.status, 503);
  holdSite = false;
  releaseSiteGate?.();
  const firstDone = await firstInFlight;
  assert.equal(firstDone.status, 200);
});

test("HTTPS mTLS verifier refuses absent/untrusted client cert, bad origin name (SNI/Host), and plain HTTP", { timeout: 30_000 }, async (t) => {
  const verifierHostname = "verifier.private.example";
  const pki = makeSyntheticPki(verifierHostname, "unused-site.example");
  t.after(() => rmSync(pki.dir, { recursive: true, force: true }));

  const verifierId = "node-verifier-refusals";
  const endpointPath = "/v1/observe";
  const endpoint = `https://${verifierHostname}${endpointPath}`;
  const serviceOrigin = "https://service.central.example";
  const requestKey = randomBytes(32).toString("hex");
  const answerKey = randomBytes(32).toString("hex");

  const prodServer = createProductionNodeVerifierServer({
    VERIFIER_LISTEN_HOST: "127.0.0.1",
    VERIFIER_LISTEN_PORT: "0",
    VERIFIER_TLS_CERT_FILE: pki.serverCertPath,
    VERIFIER_TLS_KEY_FILE: pki.serverKeyPath,
    VERIFIER_TLS_CLIENT_CA_FILE: pki.clientCaCertPath,
    NETWORK: "testnet",
    SERVICE_ORIGIN: serviceOrigin,
    INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint }),
    INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId, requestKey, answerKey }),
    WEB2_DOH_ENDPOINT: "https://doh.private.example/dns-query",
  });
  const listening = await prodServer.listen();
  t.after(async () => {
    prodServer.server.closeAllConnections();
    await prodServer.close();
  });

  // 1) Absent client certificate is rejected at TLS handshake
  await assert.rejects(
    () =>
      sendHttpsRequest({
        host: "127.0.0.1",
        port: listening.port,
        path: endpointPath,
        servername: verifierHostname,
        hostHeader: verifierHostname,
        ca: pki.serverCaPem,
        body: "{}",
      }),
  );

  // 2) Client certificate signed by an untrusted CA is rejected at TLS handshake
  await assert.rejects(
    () =>
      sendHttpsRequest({
        host: "127.0.0.1",
        port: listening.port,
        path: endpointPath,
        servername: verifierHostname,
        hostHeader: verifierHostname,
        ca: pki.serverCaPem,
        cert: pki.untrustedClientCertPem,
        key: pki.untrustedClientKeyPem,
        body: "{}",
      }),
  );

  // 3) Wrong SNI origin name is rejected by server SNICallback even when client skips server cert validation
  await assert.rejects(
    () =>
      sendHttpsRequest({
        host: "127.0.0.1",
        port: listening.port,
        path: endpointPath,
        servername: "wrong.private.example",
        hostHeader: "wrong.private.example",
        cert: pki.clientCertPem,
        key: pki.clientKeyPem,
        rejectUnauthorized: false,
        body: "{}",
      }),
  );

  // 4) Missing SNI (raw TLS without servername) is refused with 421 verifier_origin_mismatch
  const noSniResponse = await new Promise<string>((resolve, reject) => {
    const sock = tlsConnect({
      host: "127.0.0.1",
      port: listening.port,
      cert: pki.clientCertPem,
      key: pki.clientKeyPem,
      rejectUnauthorized: false,
      minVersion: "TLSv1.3",
    });
    const chunks: Buffer[] = [];
    sock.once("secureConnect", () => {
      sock.write(
        `POST ${endpointPath} HTTP/1.1\r\nHost: ${verifierHostname}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
    });
    sock.on("data", (chunk: Buffer) => chunks.push(chunk));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
  });
  assert.match(noSniResponse, /^HTTP\/1\.1 421 /);
  assert.match(noSniResponse, /x-pirate-verifier: verifier_origin_mismatch/i);

  // 5) Valid SNI + valid client cert, but bad Host header is refused with 421 verifier_origin_mismatch
  const badHostRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port: listening.port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: "wrong.private.example",
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    body: "{}",
  });
  assert.equal(badHostRes.status, 421);
  assert.equal(badHostRes.headers["x-pirate-verifier"], "verifier_origin_mismatch");
  assert.equal(badHostRes.headers["x-pirate-verifier-state"], undefined);

  // 6) Plain HTTP request to the HTTPS listener is refused
  await assert.rejects(
    () =>
      new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: listening.port,
            path: endpointPath,
            method: "POST",
            headers: { host: verifierHostname },
          },
          (res) => {
            res.resume();
            resolve();
          },
        );
        req.on("error", reject);
        req.end("{}");
      }),
  );
});

test("startup fails closed on non-loopback host, invalid port, missing/unprotected/invalid TLS material", () => {
  const verifierHostname = "verifier.private.example";
  const pki = makeSyntheticPki(verifierHostname, "unused-site.example");
  try {
    const baseEnv: NodeJS.ProcessEnv = {
      VERIFIER_LISTEN_HOST: "127.0.0.1",
      VERIFIER_LISTEN_PORT: "0",
      VERIFIER_TLS_CERT_FILE: pki.serverCertPath,
      VERIFIER_TLS_KEY_FILE: pki.serverKeyPath,
      VERIFIER_TLS_CLIENT_CA_FILE: pki.clientCaCertPath,
      NETWORK: "testnet",
      SERVICE_ORIGIN: "https://service.central.example",
      INSTALLATION_VERIFIER_CONFIG: canonical({
        network: "testnet",
        verifierId: "v-fail-closed",
        endpoint: `https://${verifierHostname}/v1/observe`,
      }),
      INSTALLATION_VERIFIER_KEYS: JSON.stringify({
        verifierId: "v-fail-closed",
        requestKey: randomBytes(32).toString("hex"),
        answerKey: randomBytes(32).toString("hex"),
      }),
      WEB2_DOH_ENDPOINT: "https://doh.private.example/dns-query",
    };

    // Non-loopback hosts rejected
    for (const badHost of ["0.0.0.0", "::", "192.0.2.10", "localhost", ""]) {
      assert.throws(
        () => assertLoopbackHost(badHost),
        (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_listen_host_not_loopback",
      );
      assert.throws(
        () => createProductionNodeVerifierServer({ ...baseEnv, VERIFIER_LISTEN_HOST: badHost }),
        (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_listen_host_not_loopback",
      );
    }

    // Invalid ports rejected
    for (const badPort of ["-1", "65536", "abc", "", "8790abc"]) {
      assert.throws(
        () => parseListenPort(badPort),
        (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_listen_port_invalid",
      );
    }

    // Missing TLS file paths rejected (no HTTP fallback)
    for (const envKey of ["VERIFIER_TLS_CERT_FILE", "VERIFIER_TLS_KEY_FILE", "VERIFIER_TLS_CLIENT_CA_FILE"] as const) {
      const missingEnv = { ...baseEnv };
      delete missingEnv[envKey];
      assert.throws(
        () => createProductionNodeVerifierServer(missingEnv),
        (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_material_missing",
      );
      assert.throws(
        () => createProductionNodeVerifierServer({ ...baseEnv, [envKey]: join(pki.dir, "does-not-exist.pem") }),
        (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_material_missing",
      );
    }

    // Group/world-readable private key file rejected
    const looseKeyPath = join(pki.dir, "loose.key");
    writeFileSync(looseKeyPath, readFileSync(pki.serverKeyPath));
    chmodSync(looseKeyPath, 0o644);
    assert.throws(
      () =>
        loadNodeVerifierTlsFromFiles({
          certFile: pki.serverCertPath,
          keyFile: looseKeyPath,
          clientCaFile: pki.clientCaCertPath,
        }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_key_permissions_invalid",
    );

    // Mismatched server private key rejected
    assert.throws(
      () => createProductionNodeVerifierServer({ ...baseEnv, VERIFIER_TLS_KEY_FILE: pki.mismatchKeyPath }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_key_mismatch",
    );

    // Server cert for wrong hostname rejected
    assert.throws(
      () =>
        createProductionNodeVerifierServer({
          ...baseEnv,
          VERIFIER_TLS_CERT_FILE: pki.wrongHostCertPath,
          VERIFIER_TLS_KEY_FILE: pki.wrongHostKeyPath,
        }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_cert_hostname_mismatch",
    );

    // Non-CA leaf cert passed as client CA rejected
    assert.throws(
      () => createProductionNodeVerifierServer({ ...baseEnv, VERIFIER_TLS_CLIENT_CA_FILE: pki.clientCertPath }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_client_ca_invalid",
    );

    // Server CA passed as client CA rejected (must be separate from server CA)
    assert.throws(
      () => createProductionNodeVerifierServer({ ...baseEnv, VERIFIER_TLS_CLIENT_CA_FILE: pki.serverCaCertPath }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_client_ca_invalid",
    );

    // Symlinked private key file rejected (O_NOFOLLOW)
    const symlinkKeyPath = join(pki.dir, "symlink.key");
    symlinkSync(pki.serverKeyPath, symlinkKeyPath);
    assert.throws(
      () => createProductionNodeVerifierServer({ ...baseEnv, VERIFIER_TLS_KEY_FILE: symlinkKeyPath }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_material_invalid",
    );

    // Missing or invalid WEB2_DOH_ENDPOINT in armed production startup rejected
    const missingDohEnv = { ...baseEnv };
    delete missingDohEnv.WEB2_DOH_ENDPOINT;
    assert.throws(
      () => createProductionNodeVerifierServer(missingDohEnv),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "web2_resolver_incomplete",
    );
    for (const badDoh of ["", "http://insecure.example/dns-query", "not-a-url"]) {
      assert.throws(
        () => createProductionNodeVerifierServer({ ...baseEnv, WEB2_DOH_ENDPOINT: badDoh }),
        (err: unknown) => err instanceof VerifierRefusal && err.reason === "web2_resolver_incomplete",
      );
    }

    // Expired server cert rejected (simulated via clock past 2-day cert validity)
    assert.throws(
      () =>
        createProductionNodeVerifierServer(baseEnv, {
          clock: () => Math.floor(Date.now() / 1000) + 10 * 86_400,
        }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_cert_expired",
    );

    // Corrupt PEM rejected
    const corruptPath = join(pki.dir, "corrupt.pem");
    writeFileSync(corruptPath, "not-a-pem-file\n", "utf8");
    assert.throws(
      () => createProductionNodeVerifierServer({ ...baseEnv, VERIFIER_TLS_CERT_FILE: corruptPath }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_cert_invalid",
    );

    // Legacy in-process API without TLS still enforces loopback-only
    assert.throws(
      () =>
        createNodeVerifierServer({
          host: "0.0.0.0",
          env: {
            NETWORK: "testnet",
            SERVICE_ORIGIN: "https://service.central.example",
            INSTALLATION_VERIFIER_CONFIG: baseEnv.INSTALLATION_VERIFIER_CONFIG,
            INSTALLATION_VERIFIER_KEYS: baseEnv.INSTALLATION_VERIFIER_KEYS,
          },
        }),
      (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_listen_host_not_loopback",
    );
  } finally {
    rmSync(pki.dir, { recursive: true, force: true });
  }
});

async function buildSymlinkedVerifierBundle(): Promise<{ rootDir: string; symlinkedEntry: string }> {
  const rootDir = mkdtempSync(join(tmpdir(), "pirate-verifier-bundle-"));
  const releaseDir = join(rootDir, "releases", "v1");
  mkdirSync(releaseDir, { recursive: true });
  const serverEntry = fileURLToPath(new URL("./server.ts", import.meta.url));
  const v4ArtifactSrc = fileURLToPath(new URL("../../packages/community-names/v4-registry-artifact.json", import.meta.url));
  const bundleOut = join(releaseDir, "installation-verifier.mjs");
  const result = await esbuild({
    entryPoints: [serverEntry],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    outfile: bundleOut,
    preserveSymlinks: true,
    nodePaths: [join(process.cwd(), "node_modules")],
  });
  assert.equal(result.errors.length, 0);
  copyFileSync(v4ArtifactSrc, join(releaseDir, "v4-registry-artifact.json"));
  const currentLink = join(rootDir, "current");
  symlinkSync(releaseDir, currentLink);
  return { rootDir, symlinkedEntry: join(currentLink, "installation-verifier.mjs") };
}

test("bundled symlinked armed CLI entrypoint refuses invalid/missing config and material, serves mTLS HTTPS, refuses HTTP, and logs no secrets", { timeout: 30_000 }, async (t) => {
  const bundle = await buildSymlinkedVerifierBundle();
  t.after(() => rmSync(bundle.rootDir, { recursive: true, force: true }));
  const verifierHostname = "verifier.private.example";
  const pki = makeSyntheticPki(verifierHostname, "unused-site.example");
  t.after(() => rmSync(pki.dir, { recursive: true, force: true }));

  const verifierId = "cli-verifier-1";
  const endpointPath = "/v1/observe";
  const endpoint = `https://${verifierHostname}${endpointPath}`;
  const serviceOrigin = "https://service.central.example";
  const requestKey = randomBytes(32).toString("hex");
  const answerKey = randomBytes(32).toString("hex");

  const runCliFailure = (env: NodeJS.ProcessEnv) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [bundle.symlinkedEntry], {
        env: { PATH: process.env.PATH ?? "", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  const validArmedEnv: NodeJS.ProcessEnv = {
    VERIFIER_LISTEN_HOST: "127.0.0.1",
    VERIFIER_LISTEN_PORT: "0",
    VERIFIER_TLS_CERT_FILE: pki.serverCertPath,
    VERIFIER_TLS_KEY_FILE: pki.serverKeyPath,
    VERIFIER_TLS_CLIENT_CA_FILE: pki.clientCaCertPath,
    NETWORK: "testnet",
    SERVICE_ORIGIN: serviceOrigin,
    INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint }),
    INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId, requestKey, answerKey }),
    WEB2_DOH_ENDPOINT: "https://doh.private.example/dns-query",
  };

  // 1) Missing TLS material fails closed with non-zero exit and no sensitive output
  const missingTlsEnv = { ...validArmedEnv };
  delete missingTlsEnv.VERIFIER_TLS_CERT_FILE;
  delete missingTlsEnv.VERIFIER_TLS_KEY_FILE;
  delete missingTlsEnv.VERIFIER_TLS_CLIENT_CA_FILE;
  const missingResult = await runCliFailure(missingTlsEnv);
  assert.notEqual(missingResult.code, 0);
  assert.match(missingResult.stderr, /verifier_tls_material_missing/);
  assert.ok(!missingResult.stderr.includes(requestKey));
  assert.ok(!missingResult.stderr.includes(answerKey));

  // 2) Non-loopback host fails closed with non-zero exit
  const nonLoopbackResult = await runCliFailure({
    ...validArmedEnv,
    VERIFIER_LISTEN_HOST: "0.0.0.0",
  });
  assert.notEqual(nonLoopbackResult.code, 0);
  assert.match(nonLoopbackResult.stderr, /verifier_listen_host_not_loopback/);

  // 3) Missing WEB2_DOH_ENDPOINT in armed mode fails closed
  const missingDohEnv = { ...validArmedEnv };
  delete missingDohEnv.WEB2_DOH_ENDPOINT;
  const missingDohResult = await runCliFailure(missingDohEnv);
  assert.notEqual(missingDohResult.code, 0);
  assert.match(missingDohResult.stderr, /web2_resolver_incomplete/);

  // 4) Missing or stale/mismatched INSTALLATION_VERIFIER_CONFIG fails closed
  const missingConfigEnv = { ...validArmedEnv };
  delete missingConfigEnv.INSTALLATION_VERIFIER_CONFIG;
  const missingConfigResult = await runCliFailure(missingConfigEnv);
  assert.notEqual(missingConfigResult.code, 0);
  assert.match(missingConfigResult.stderr, /pirate-installation-verifier refused startup:/);

  const staleConfigResult = await runCliFailure({
    ...validArmedEnv,
    INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId: "stale-id", endpoint }),
  });
  assert.notEqual(staleConfigResult.code, 0);
  assert.match(staleConfigResult.stderr, /pirate-installation-verifier refused startup:/);

  // 5) Server CA used as client CA fails closed
  const sharedCaResult = await runCliFailure({
    ...validArmedEnv,
    VERIFIER_TLS_CLIENT_CA_FILE: pki.serverCaCertPath,
  });
  assert.notEqual(sharedCaResult.code, 0);
  assert.match(sharedCaResult.stderr, /verifier_tls_client_ca_invalid/);

  // 6) Valid mTLS CLI startup through symlink without --preserve-symlinks
  const child = spawn(process.execPath, [bundle.symlinkedEntry], {
    env: {
      PATH: process.env.PATH ?? "",
      ...validArmedEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });

  const listeningLine = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`CLI startup timed out; stderr=${stderr}`)), 10_000);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      const line = stdout.split("\n").find((l) => l.includes("listening on https://"));
      if (line) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`CLI exited early (${code}); stderr=${stderr}`));
    });
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  });

  const match = listeningLine.match(/^pirate-installation-verifier listening on https:\/\/127\.0\.0\.1:(\d+)$/);
  assert.ok(match, `unexpected startup banner: ${listeningLine}`);
  const port = Number(match[1]);
  assert.ok(!stdout.includes(requestKey) && !stdout.includes(answerKey) && !stdout.includes("BEGIN "));

  // Authorized mTLS request with valid HMAC reaches verifier handler (private origin fails cleanly at 400 origin_invalid)
  const keys = verifierKeys({ requestKey, answerKey });
  const nowSec = Math.floor(Date.now() / 1000);
  const bodyBytes = new TextEncoder().encode(
    canonical({
      schema: SITE_OBSERVATION_REQUEST_SCHEMA,
      network: "testnet",
      chainId: 6343,
      serviceOrigin,
      verifierId,
      observationNonce: "f".repeat(64),
      requestSha256: "e".repeat(64),
      hostname: "localhost",
      expectedIpv4: "93.184.216.34",
      issuedAt: nowSec,
      validUntil: nowSec + lifetimeMs / 1000,
    }),
  );
  const tag = await authenticate(keys.request, bodyBytes);
  const res = await sendHttpsRequest({
    host: "127.0.0.1",
    port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: verifierHostname,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    headers: { "content-type": "application/json", "x-pirate-request": tag },
    body: bodyBytes,
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers["x-pirate-verifier"], "origin_invalid");

  // Absent client cert is rejected by the live CLI process
  await assert.rejects(() =>
    sendHttpsRequest({
      host: "127.0.0.1",
      port,
      path: endpointPath,
      servername: verifierHostname,
      hostHeader: verifierHostname,
      ca: pki.serverCaPem,
      body: bodyBytes,
    }),
  );

  // Plain HTTP is refused by the live CLI process
  await assert.rejects(() =>
    new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: endpointPath, method: "POST" }, (r) => {
        r.resume();
        resolve();
      });
      req.on("error", reject);
      req.end("{}");
    }),
  );

  // Clean SIGTERM shutdown
  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
    child.kill("SIGTERM");
  });
  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
});

test("bundled symlinked disarmed CLI launch enforces mTLS and returns 503 without HMAC keys while keeping normal missing-key startup closed", { timeout: 30_000 }, async (t) => {
  const bundle = await buildSymlinkedVerifierBundle();
  t.after(() => rmSync(bundle.rootDir, { recursive: true, force: true }));
  const verifierHostname = "verifier.private.example";
  const pki = makeSyntheticPki(verifierHostname, "unused-site.example");
  t.after(() => rmSync(pki.dir, { recursive: true, force: true }));

  const verifierId = "cli-disarmed-1";
  const endpointPath = "/v1/observe";
  const endpoint = `https://${verifierHostname}${endpointPath}`;
  const serviceOrigin = "https://service.central.example";
  const requestKey = randomBytes(32).toString("hex");
  const answerKey = randomBytes(32).toString("hex");

  const runCliFailure = (env: NodeJS.ProcessEnv) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [bundle.symlinkedEntry], {
        env: { PATH: process.env.PATH ?? "", ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });

  const baseTlsEnv: NodeJS.ProcessEnv = {
    VERIFIER_LISTEN_HOST: "127.0.0.1",
    VERIFIER_LISTEN_PORT: "0",
    VERIFIER_TLS_CERT_FILE: pki.serverCertPath,
    VERIFIER_TLS_KEY_FILE: pki.serverKeyPath,
    VERIFIER_TLS_CLIENT_CA_FILE: pki.clientCaCertPath,
    NETWORK: "testnet",
    SERVICE_ORIGIN: serviceOrigin,
    INSTALLATION_VERIFIER_CONFIG: canonical({ network: "testnet", verifierId, endpoint }),
  };

  // 1) Normal mode (without VERIFIER_DISARMED=1) with missing INSTALLATION_VERIFIER_KEYS stays closed
  const missingKeysNormal = await runCliFailure({
    ...baseTlsEnv,
    WEB2_DOH_ENDPOINT: "https://doh.private.example/dns-query",
  });
  assert.notEqual(missingKeysNormal.code, 0);
  assert.match(missingKeysNormal.stderr, /pirate-installation-verifier refused startup:/);
  assert.equal(missingKeysNormal.stdout, "");

  // 2) Disarmed mode REFUSES startup if INSTALLATION_VERIFIER_KEYS is present
  const keysInDisarmed = await runCliFailure({
    ...baseTlsEnv,
    VERIFIER_DISARMED: "1",
    INSTALLATION_VERIFIER_KEYS: JSON.stringify({ verifierId, requestKey, answerKey }),
  });
  assert.notEqual(keysInDisarmed.code, 0);
  assert.match(keysInDisarmed.stderr, /verifier_disarmed_keys_forbidden/);
  assert.ok(!keysInDisarmed.stderr.includes(requestKey) && !keysInDisarmed.stderr.includes(answerKey));

  // 3) Disarmed mode refuses missing or stale/invalid INSTALLATION_VERIFIER_CONFIG
  const missingDisarmedConfig: NodeJS.ProcessEnv = { ...baseTlsEnv, VERIFIER_DISARMED: "1" };
  delete missingDisarmedConfig.INSTALLATION_VERIFIER_CONFIG;
  const missingDisarmedRes = await runCliFailure(missingDisarmedConfig);
  assert.notEqual(missingDisarmedRes.code, 0);
  assert.match(missingDisarmedRes.stderr, /pirate-installation-verifier refused startup:/);

  const staleDisarmedRes = await runCliFailure({
    ...baseTlsEnv,
    VERIFIER_DISARMED: "1",
    INSTALLATION_VERIFIER_CONFIG: canonical({
      network: "testnet",
      verifierId,
      endpoint: `https://stale.private.example${endpointPath}`,
    }),
  });
  assert.notEqual(staleDisarmedRes.code, 0);
  assert.match(staleDisarmedRes.stderr, /verifier_tls_cert_hostname_mismatch/);

  // 4) Invalid VERIFIER_DISARMED flag fails closed
  const badFlag = await runCliFailure({
    ...baseTlsEnv,
    VERIFIER_DISARMED: "true",
  });
  assert.notEqual(badFlag.code, 0);
  assert.match(badFlag.stderr, /verifier_disarmed_flag_invalid/);

  // 5) Disarmed mode without TLS refuses startup (no HTTP fallback)
  assert.throws(
    () =>
      createNodeVerifierServer({
        disarmed: true,
        env: {
          NETWORK: "testnet",
          SERVICE_ORIGIN: serviceOrigin,
          INSTALLATION_VERIFIER_CONFIG: baseTlsEnv.INSTALLATION_VERIFIER_CONFIG,
        },
      }),
    (err: unknown) => err instanceof VerifierRefusal && err.reason === "verifier_tls_material_missing",
  );

  // 6) Real disarmed CLI launch through symlink without --preserve-symlinks
  const child = spawn(process.execPath, [bundle.symlinkedEntry], {
    env: {
      PATH: process.env.PATH ?? "",
      ...baseTlsEnv,
      VERIFIER_DISARMED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });

  const listeningLine = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Disarmed CLI startup timed out; stderr=${stderr}`)), 10_000);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      const line = stdout.split("\n").find((l) => l.includes("listening on https://"));
      if (line) {
        clearTimeout(timer);
        resolve(line);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Disarmed CLI exited early (${code}); stderr=${stderr}`));
    });
  });

  t.after(async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  });

  const match = listeningLine.match(
    /^pirate-installation-verifier listening on https:\/\/127\.0\.0\.1:(\d+) \(disarmed\)$/,
  );
  assert.ok(match, `unexpected disarmed startup banner: ${listeningLine}`);
  const port = Number(match[1]);

  // Authorized mTLS POST returns 503 central_verifier_unavailable with empty body and no HMAC/outbound work
  const disarmedRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: verifierHostname,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ probe: true }),
  });
  assert.equal(disarmedRes.status, 503);
  assert.equal(disarmedRes.headers["cache-control"], "no-store");
  assert.equal(disarmedRes.headers["x-pirate-verifier"], "central_verifier_unavailable");
  assert.equal(disarmedRes.headers["x-pirate-verifier-state"], "disarmed");
  assert.equal(disarmedRes.body.byteLength, 0);

  // Wrong path still returns 404
  const wrongPathRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port,
    path: "/other",
    servername: verifierHostname,
    hostHeader: verifierHostname,
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    body: "{}",
  });
  assert.equal(wrongPathRes.status, 404);
  assert.equal(wrongPathRes.headers["x-pirate-verifier-state"], undefined);

  // Absent client cert is rejected at TLS handshake
  await assert.rejects(() =>
    sendHttpsRequest({
      host: "127.0.0.1",
      port,
      path: endpointPath,
      servername: verifierHostname,
      hostHeader: verifierHostname,
      ca: pki.serverCaPem,
      body: "{}",
    }),
  );

  // Untrusted client cert is rejected at TLS handshake
  await assert.rejects(() =>
    sendHttpsRequest({
      host: "127.0.0.1",
      port,
      path: endpointPath,
      servername: verifierHostname,
      hostHeader: verifierHostname,
      ca: pki.serverCaPem,
      cert: pki.untrustedClientCertPem,
      key: pki.untrustedClientKeyPem,
      body: "{}",
    }),
  );

  // Bad origin name (bad Host header) is refused with 421
  const badHostRes = await sendHttpsRequest({
    host: "127.0.0.1",
    port,
    path: endpointPath,
    servername: verifierHostname,
    hostHeader: "wrong.private.example",
    ca: pki.serverCaPem,
    cert: pki.clientCertPem,
    key: pki.clientKeyPem,
    body: "{}",
  });
  assert.equal(badHostRes.status, 421);
  assert.equal(badHostRes.headers["x-pirate-verifier"], "verifier_origin_mismatch");
  assert.equal(badHostRes.headers["x-pirate-verifier-state"], undefined);

  // Plain HTTP is refused
  await assert.rejects(() =>
    new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: endpointPath, method: "POST" }, (r) => {
        r.resume();
        resolve();
      });
      req.on("error", reject);
      req.end("{}");
    }),
  );

  // Clean SIGTERM shutdown
  const exitCode = await new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
    child.kill("SIGTERM");
  });
  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
});
