import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  renderPublicIngress,
  startPublicIngress,
  type PublicIngress,
} from "../deploy/linux/public-ingress.ts";
import type { TelegramDeliveryPort } from "../packages/telegram/messages.ts";
import type { TelegramCatalogPort } from "../packages/telegram/study-contracts.ts";
import { telegramSignupFreeMount } from "../services/telegram-signup-free-mount.ts";
import type {
  TelegramSpeechAdmission,
  TelegramVoiceFiles,
} from "../services/telegram-speech.ts";
import { communityId, journalFixture } from "./telegram-fixture.ts";

const execute = promisify(execFile);

async function makeSelfSignedCert(dir: string, name: string, cn: string) {
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.pem`);
  await execute(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${cn}`,
      "-addext",
      `subjectAltName=DNS:${cn}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, maxBuffer: 65536 },
  );
  return {
    keyPath,
    certPath,
    key: await readFile(keyPath),
    cert: await readFile(certPath),
  };
}

async function reserveDistinctPorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createNetServer());
  const ports: number[] = [];
  try {
    for (const srv of servers) {
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = srv.address();
      assert(addr && typeof addr !== "string");
      ports.push(addr.port);
    }
  } finally {
    await Promise.all(
      servers.map(
        (srv) => new Promise<void>((resolve) => srv.close(() => resolve())),
      ),
    );
  }
  return ports;
}

/** Pinned executable local HTTPS reverse proxy driven by --config Caddyfile. */
async function createIngressProxyStub(
  root: string,
  ingressKeyPath: string,
  ingressCertPath: string,
) {
  const scriptPath = join(root, "fake-caddy.mjs");
  const script = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request as httpsRequest } from "node:https";

const configIdx = process.argv.indexOf("--config");
const configPath = configIdx >= 0 ? process.argv[configIdx + 1] : undefined;
if (!configPath) throw new Error("missing_config_arg");

const caddyfile = readFileSync(configPath, "utf8");
const httpsPortMatch = /^\\s*https_port\\s+(\\d+)\\s*$/m.exec(caddyfile);
const reverseProxyMatch = /reverse_proxy\\s+"([^"]+)"/.exec(caddyfile);
const headerUpHostMatch = /header_up\\s+Host\\s+"([^"]+)"/.exec(caddyfile);
const trustPoolMatch = /tls_trust_pool\\s+file\\s+"([^"]+)"/.exec(caddyfile);
const serverNameMatch = /tls_server_name\\s+"([^"]+)"/.exec(caddyfile);
if (
  !httpsPortMatch ||
  !reverseProxyMatch ||
  !headerUpHostMatch ||
  !trustPoolMatch ||
  !serverNameMatch
) {
  throw new Error("caddyfile_directives_missing");
}

const httpsPort = Number(httpsPortMatch[1]);
const upstreamUrl = new URL(reverseProxyMatch[1]);
const upstreamHost = headerUpHostMatch[1];
const ca = readFileSync(trustPoolMatch[1]);
const servername = serverNameMatch[1];

const key = readFileSync(${JSON.stringify(ingressKeyPath)});
const cert = readFileSync(${JSON.stringify(ingressCertPath)});

const server = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== upstreamHost) {
    res.writeHead(421).end("wrong host");
    return;
  }
  const forwardHeaders = { ...req.headers, host: upstreamHost };
  const forward = httpsRequest(
    {
      hostname: upstreamUrl.hostname,
      port: Number(upstreamUrl.port),
      servername,
      ca,
      method: req.method,
      path: req.url,
      headers: forwardHeaders,
      timeout: 4000,
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  forward.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("upstream error");
  });
  req.pipe(forward);
});
server.listen(httpsPort, "127.0.0.1");
const stop = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const resolved = await realpath(scriptPath);
  return {
    executable: resolved,
    executableSha256: hash(await readFile(resolved)),
  };
}

function makeAlarmStorage() {
  const j = journalFixture(":memory:");
  let alarmAt: number | null = null;
  const alarmMethods = {
    async getAlarm() {
      return alarmAt;
    },
    async setAlarm(at: number | Date) {
      alarmAt = typeof at === "number" ? at : at.getTime();
    },
    async deleteAlarm() {
      alarmAt = null;
    },
  };
  return {
    ...j,
    storage: {
      ...j.storage,
      ...alarmMethods,
      async transaction<T>(
        closure: (txn: typeof alarmMethods) => Promise<T>,
      ): Promise<T> {
        return closure(alarmMethods);
      },
    } as unknown as Parameters<typeof telegramSignupFreeMount>[0]["storage"],
  };
}

function httpsPost(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  headers?: Record<string, string>;
  body: string;
}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const payload = Buffer.from(input.body, "utf8");
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        servername: input.serverName,
        ca: input.ca,
        method: "POST",
        path: input.path,
        headers: {
          host: input.host,
          "content-type": "application/json",
          "content-length": String(payload.byteLength),
          ...(input.headers ?? {}),
        },
        timeout: 5_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("https_post_timeout")));
    req.end(payload);
  });
}

async function httpsPostWithStartupRetry(
  input: Parameters<typeof httpsPost>[0],
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await httpsPost(input);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? String(error.code)
          : undefined;
      if (code !== "ECONNREFUSED" || Date.now() >= deadline) {
        throw error;
      }
      await delay(50);
    }
  }
}

test("ingress proxy matches webhook origin for telegramSignupFreeMount", async (t) => {
  const baseTmp = await realpath(process.env.TMPDIR ?? tmpdir());
  const root = await realpath(await mkdtemp(join(baseTmp, "tg-ingress-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const opDir = join(root, "op");
  const configDir = join(root, "cfg");
  const dataDir = join(root, "data");
  await mkdir(opDir, { recursive: true, mode: 0o700 });
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const originHost = "community.test";
  const expectedOrigin = `https://${originHost}`;
  const ingressCert = await makeSelfSignedCert(root, "ingress", originHost);
  const upstreamCert = await makeSelfSignedCert(root, "upstream", "upstream.test");

  const store = makeAlarmStorage();
  t.after(() => store.close());

  const catalog: TelegramCatalogPort = {
    async list() {
      return { songs: [], drawAt: null };
    },
    async song() {
      throw new Error("unused_catalog_song");
    },
    async lines() {
      return [];
    },
    async referenceAudio() {
      return null;
    },
  };
  const admission: TelegramSpeechAdmission = {
    async reserve() {
      throw new Error("unused_admission");
    },
    async dispatch() {
      throw new Error("unused_admission");
    },
    async get() {
      return null;
    },
    async resolve() {
      return null;
    },
  };
  const delivery: TelegramDeliveryPort & TelegramVoiceFiles = {
    async send() {
      return { messageId: 1 };
    },
    async read() {
      throw new Error("unused_voice_read");
    },
  };

  const hookHeaderValue = "ingress-proof-hook-check-0123456789a";
  const mount = telegramSignupFreeMount({
    storage: store.storage,
    registration: {
      communityId,
      botId: "90001",
      generation: 1,
      enabled: true,
    },
    origin: expectedOrigin,
    webhookOrigin: expectedOrigin,
    webhookSecret: hookHeaderValue,
    catalog,
    speech: {
      admission,
      keyGeneration: "k1",
      transcriber: {
        providerRetention: "stored",
        async transcribe() {
          throw new Error("unused_transcriber");
        },
      },
    },
    trialLimits: { perUserDailySpeech: 5, maxOpenLessons: 1 },
    files: delivery,
    delivery,
  });

  const webhookOrigins: string[] = [];
  const originalWebhook = mount.runtime.webhook;
  mount.runtime.webhook = async (req: Request) => {
    webhookOrigins.push(new URL(req.url).origin);
    return originalWebhook(req);
  };

  const upstreamServer = createHttpsServer(
    { key: upstreamCert.key, cert: upstreamCert.cert },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.once("end", () => {
        void (async () => {
          const hostHeader =
            typeof req.headers.host === "string"
              ? req.headers.host
              : "missing.invalid";
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === "string") headers.set(k, v);
          }
          const bodyBuf = Buffer.concat(chunks);
          const reply = await mount.fetch(
            new Request(`https://${hostHeader}${req.url ?? "/"}`, {
              method: req.method ?? "GET",
              headers,
              ...(bodyBuf.byteLength > 0 ? { body: bodyBuf } : {}),
            }),
          );
          const replyBytes = Buffer.from(await reply.arrayBuffer());
          res
            .writeHead(reply.status, Object.fromEntries(reply.headers))
            .end(replyBytes);
        })().catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end("upstream_failed");
        });
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    upstreamServer.once("error", reject);
    upstreamServer.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        upstreamServer.closeAllConnections();
        upstreamServer.close(() => resolve());
      }),
  );
  const upstreamAddr = upstreamServer.address();
  assert(upstreamAddr && typeof upstreamAddr !== "string");
  const upstreamPort = upstreamAddr.port;

  const [httpPort, httpsPort] = await reserveDistinctPorts(2);
  assert(httpPort && httpsPort);

  const proxy = await createIngressProxyStub(
    root,
    ingressCert.keyPath,
    ingressCert.certPath,
  );

  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin: expectedOrigin,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName: "upstream.test",
    upstreamCaFile: upstreamCert.certPath,
    upstreamCaSha256: hash(upstreamCert.cert),
    executable: proxy.executable,
    executableSha256: proxy.executableSha256,
    configurationFile: join(configDir, "Caddyfile"),
    dataDirectory: dataDir,
    httpPort,
    httpsPort,
    tls: { kind: "local-fixture-ca" },
  };

  // 1. Prove renderPublicIngress emits loopback HTTPS reverse_proxy with
  //    header_up Host matching origin.host and stripped Forwarded/X-Forwarded-*.
  const rendered = renderPublicIngress(ingress);
  assert(
    rendered.includes(`reverse_proxy ${JSON.stringify(ingress.upstream)}`),
    "expected reverse_proxy to HTTPS loopback upstream",
  );
  assert(
    rendered.includes(`header_up Host ${JSON.stringify(new URL(ingress.origin).host)}`),
    "expected header_up Host matching origin.host",
  );
  assert(rendered.includes("header_up -Forwarded"), "expected Forwarded strip");
  assert(
    rendered.includes("header_up -X-Forwarded-*"),
    "expected X-Forwarded-* strip",
  );

  // 2. Start real local TLS reverse proxy via startPublicIngress and verify
  //    the retained Caddyfile on disk matches the rendered directives.
  const self = await processIdentity(process.pid);
  assert(self);
  const lease = await acquireOperation(
    opDir,
    "ingress-origin-proof-1",
    "inst-ingress-origin-1",
    { kind: "telegram-ingress-origin-proof" },
    self.pidNamespace,
  );
  const started = await startPublicIngress(ingress, lease, async () => {});
  t.after(() => started.stop().catch(() => {}));

  const retainedConfig = await readFile(ingress.configurationFile, "utf8");
  assert.equal(retainedConfig, rendered);
  assert(
    retainedConfig.includes(`reverse_proxy ${JSON.stringify(ingress.upstream)}`),
    "expected retained reverse_proxy to HTTPS loopback upstream",
  );
  assert(
    retainedConfig.includes(
      `header_up Host ${JSON.stringify(new URL(ingress.origin).host)}`,
    ),
    "expected retained header_up Host matching origin.host",
  );
  assert(
    retainedConfig.includes("header_up -Forwarded"),
    "expected retained Forwarded strip",
  );
  assert(
    retainedConfig.includes("header_up -X-Forwarded-*"),
    "expected retained X-Forwarded-* strip",
  );

  // 3. Real HTTPS POST /api/telegram/webhook through startPublicIngress arrives
  //    with url.origin === ingress.origin, passes origin check, hits webhook.
  const throughIngress = await httpsPostWithStartupRetry({
    port: ingress.httpsPort,
    ca: ingressCert.cert,
    serverName: originHost,
    host: originHost,
    path: "/api/telegram/webhook",
    headers: {
      "x-telegram-bot-api-secret-token": hookHeaderValue,
    },
    body: JSON.stringify({ update_id: 101 }),
  });
  assert.equal(throughIngress.status, 200);
  assert.deepEqual(webhookOrigins, [ingress.origin]);

  // 4. Direct wrong-Host HTTPS POST to upstream returns 404 before invoking
  //    the webhook handler.
  const wrongHost = await httpsPost({
    port: upstreamPort,
    ca: upstreamCert.cert,
    serverName: "upstream.test",
    host: "wrong-host.test",
    path: "/api/telegram/webhook",
    headers: {
      "x-telegram-bot-api-secret-token": hookHeaderValue,
    },
    body: JSON.stringify({ update_id: 102 }),
  });
  assert.equal(wrongHost.status, 404);
  assert.equal(wrongHost.body, "not_found");
  assert.deepEqual(
    webhookOrigins,
    [ingress.origin],
    "wrong-Host POST must return 404 before invoking webhook handler",
  );
});
