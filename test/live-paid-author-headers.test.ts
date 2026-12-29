// Real workerd sends paidLiveIssuer's real reads to the real openAuthor header
// check on author.sock, backed by serveAuthor.
// Ways this can fail:
// 1. paidLiveIssuer sets cache: "no-store" (or another RequestInit option) that
//    causes workerd to add Cache-Control / Pragma or another header outside
//    openAuthor's allowlist, turning bindings-check and node reads into 400
//    and 503 live_disk_unknown / live_order_unavailable.
// 2. Wrapping the request through bindPrivateWriter and new Request(op, { signal })
//    (as linux-live-writer.ts does) introduces a header refused by openAuthor.
// 3. openAuthor's allowlist is weakened and stops refusing an unknown header or
//    cache: "no-store" headers with 400 and no lifetime proof.
// 4. paidLiveIssuer fails to parse a valid response or passes an unauthorized
//    header when nodeAuthToken is absent on a private writer.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { serveAuthor } from "../deploy/bee-writer/private-live-author.ts";
import { openAuthor, type AuthorIdentity } from "../deploy/linux/private-live-author-launcher.ts";
import type { LiveRecords } from "../deploy/linux/web2-live-release.ts";
import { hashJson } from "../packages/community/common.ts";

const require = createRequire(import.meta.url);

test("release workerd sends paidLiveIssuer reads through openAuthor while unknown headers stay refused", { timeout: 30_000 }, async t => {
  const baseDir = process.env.PIRATE_TEST_RUN_PARENT ?? tmpdir();
  const root = await mkdtemp(join(baseDir, "lh-"));
  const at = (name: string) => join(root, name);
  const cleanup: Array<() => Promise<unknown>> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const stop of cleanup.reverse()) await stop(); });

  const boot = at("boot");
  await mkdir(boot, { mode: 0o700 });
  const bootId = "1".repeat(64);
  const batch = "a".repeat(64);
  const nodeUrl = "https://writer.invalid";
  const paidOwner = "0x" + "7".repeat(40);
  const hostWallet = "0x" + "6".repeat(40);
  const feedOwner = "5".repeat(40);
  const identity: AuthorIdentity = {
    hostInstallationId: "fixture-host",
    durableScope: "3".repeat(64),
    generation: 1,
    originalDigest: "4".repeat(64),
    feedOwner,
    nodeUrl,
    gatewayUrl: "https://gateway.invalid",
    paidOwner,
    hostWallet,
  };
  const lifetime = hashJson({ ...identity, bootId, role: "author" });
  const stamp = {
    batchID: batch, exists: true, usable: true, immutableFlag: true,
    depth: 21, bucketDepth: 16, batchTTL: 345600, utilization: 16, utilizationRatio: 0.5,
  };
  const bee: Record<string, unknown> = {
    "/health": { status: "ok" },
    "/readiness": { status: "ready", version: "2.8.5-e7eff185", apiVersion: "9.3.0" },
    "/addresses": { ethereum: paidOwner },
    "/chainstate": { block: 30, chainTip: 31 },
    "/peers": { peers: [{}, {}] },
    ["/stamps/" + batch]: stamp,
    "/pirate-writer/bindings-check": { schema: "pirate.bee-proxy-bindings-check/1", writable: true },
  };
  const forwarded: string[] = [];
  const peers = new Set<Socket>();
  const control = createServer(socket => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    serveAuthor(socket, async () => ({
      identity,
      custody: async () => {},
      forward: async op => {
        forwarded.push(`${op.method} ${op.path}`);
        const reply = bee[op.path];
        assert.ok(reply !== undefined, `unexpected forwarded path: ${op.path}`);
        return Response.json(reply);
      },
    }), async () => {});
  });
  const activation = at("act.sock");
  await once(control.listen(activation), "listening");
  cleanup.push(async () => {
    for (const peer of peers) peer.destroy();
    control.close();
  });

  const readerAlive = new AbortController();
  const reader = { signal: readerAlive.signal, check: async () => {} };
  const playback = {
    reader: () => reader,
    renew() {},
    retire() { readerAlive.abort(); },
  } as unknown as Parameters<ReturnType<typeof openAuthor>["listen"]>[1];
  const author = openAuthor(
    async () => ({ socket: connect(activation), check: async () => {} }),
    { ...identity, bootId },
    {} as unknown as LiveRecords,
    async () => {},
  );
  cleanup.push(() => author.close());
  await author.listen(boot, playback);

  const site = { installationId: "fixture-site", communityId: "0x" + "4".repeat(64), origin: "https://site.invalid", generation: "1" };
  const writer = { paidOwner, hostWallet, nodeUrl, feedOwner };
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { paidLiveIssuer } from "./services/live-paid-readers.ts";
        import { bindPrivateWriter } from "./services/live-private-writer.ts";
        const site = ${JSON.stringify(site)};
        const writer = ${JSON.stringify(writer)};
        const expectedLifetime = ${JSON.stringify(lifetime)};
        const batch = ${JSON.stringify(batch)};
        export default {
          async fetch(request, env) {
            const path = new URL(request.url).pathname;
            if (path === "/ready") {
              const reply = await env.COMMUNITY_LIVE_AUTHOR_SERVICE.fetch(
                new Request(writer.nodeUrl + "/pirate-writer/identity", { method: "HEAD", redirect: "manual" }),
              );
              return Response.json({ status: reply.status, lifetime: reply.headers.get("x-pirate-writer-lifetime") });
            }
            if (path === "/refuse-unknown") {
              const unknown = await env.COMMUNITY_LIVE_AUTHOR_SERVICE.fetch(
                new Request(writer.nodeUrl + "/pirate-writer/bindings-check", {
                  method: "POST", redirect: "manual", headers: { "x-unexpected-header": "1" },
                }),
              );
              const noStore = await env.COMMUNITY_LIVE_AUTHOR_SERVICE.fetch(
                new Request(writer.nodeUrl + "/pirate-writer/bindings-check", {
                  method: "POST", redirect: "manual", cache: "no-store",
                }),
              );
              return Response.json({
                unknown: { status: unknown.status, lifetime: unknown.headers.get("x-pirate-writer-lifetime") },
                noStore: { status: noStore.status, lifetime: noStore.headers.get("x-pirate-writer-lifetime") },
              });
            }
            const binding = {
              ...site, ...writer,
              async fetch(operation) {
                if (operation.headers.has("authorization")) throw new Error("unexpected_auth");
                const response = await env.COMMUNITY_LIVE_AUTHOR_SERVICE.fetch(
                  new Request(operation, { signal: operation.signal }),
                );
                if (response.headers.get("x-pirate-writer-lifetime") !== expectedLifetime) {
                  void response.body?.cancel().catch(() => {});
                  throw new Error("missing_author_proof:" + response.status);
                }
                return response;
              },
            };
            const bound = bindPrivateWriter({ ...site, current: () => binding }, writer);
            const issuer = paidLiveIssuer({ paidOwner: writer.paidOwner, nodeUrl: writer.nodeUrl }, bound.fetch);
            try {
              if (path === "/bindings") {
                await issuer.bindingsReady();
                return Response.json({ ok: true });
              }
              if (path === "/status") return Response.json(await issuer.status());
              if (path === "/issuer") return Response.json(await issuer.getIssuer(batch));
              return new Response("not found", { status: 404 });
            } catch (error) {
              return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 503 });
            }
          },
        };
      `,
    },
    bundle: true, write: false, platform: "browser", format: "esm", target: "es2024", external: ["node:*"],
  });

  await copyFile(require.resolve("workerd/workerd.capnp"), at("workerd.capnp"));
  await writeFile(at("entry.mjs"), outputFiles[0]!.text);
  const appSock = at("app.sock");
  const authorSock = join(boot, "author.sock");
  const config = `using Workerd = import ${JSON.stringify(at("workerd.capnp"))};
const config :Workerd.Config = (
  services = [
    (
      name = "application",
      worker = (
        modules = [(name = "entry.mjs", esModule = embed ${JSON.stringify(at("entry.mjs"))})],
        compatibilityDate = "2026-08-06",
        compatibilityFlags = ["nodejs_compat", "service_binding_extra_handlers"],
        bindings = [
          (name = "COMMUNITY_LIVE_AUTHOR_SERVICE", service = "community-live-author"),
        ],
      ),
    ),
    (
      name = "community-live-author",
      external = (address = ${JSON.stringify("unix:" + authorSock)}, http = ()),
    ),
  ],
  sockets = [
    (name = "http", address = ${JSON.stringify("unix:" + appSock)}, http = (), service = "application"),
  ],
);`;
  await writeFile(at("workerd.capnp.conf"), config);

  const child = spawn(require.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
    ["serve", "--experimental", "--import-path", "/", at("workerd.capnp.conf")]);
  let log = "";
  child.stderr.on("data", bytes => { log += bytes; });
  const done = once(child, "close");
  cleanup.push(async () => { child.kill(); await done; });

  function ask(path: string) {
    return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      get({ socketPath: appSock, path, agent: false, signal: AbortSignal.timeout(5000) }, async res => {
        try {
          let text = "";
          for await (const chunk of res) text += chunk;
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> });
        } catch (error) { reject(error); }
      }).once("error", reject);
    });
  }

  let lastReady = "none";
  for (const end = Date.now() + 10_000; ; ) {
    try {
      const ready = await ask("/ready");
      lastReady = JSON.stringify(ready);
      if (ready.status === 200 && ready.body.status === 204 && ready.body.lifetime === lifetime &&
          forwarded.includes("GET /health")) {
        await delay(50);
        break;
      }
    } catch (error) {
      lastReady = String(error);
    }
    assert(child.exitCode === null && Date.now() < end, `workerd did not become ready (last=${lastReady}, forwarded=${JSON.stringify(forwarded)})\n${log}`);
    await delay(50);
  }

  const bindings = await ask("/bindings");
  assert.deepEqual(bindings, { status: 200, body: { ok: true } });

  const status = await ask("/status");
  assert.deepEqual(status, {
    status: 200,
    body: { owner: paidOwner, healthy: true, peers: 2, syncedBlock: 30 },
  });

  const issuer = await ask("/issuer");
  assert.deepEqual(issuer, {
    status: 200,
    body: { owner: paidOwner, healthy: true, peers: 2, syncedBlock: 30, stamp },
  });

  const beforeRefused = forwarded.length;
  const refused = await ask("/refuse-unknown");
  assert.deepEqual(refused, {
    status: 200,
    body: {
      unknown: { status: 400, lifetime: null },
      noStore: { status: 400, lifetime: null },
    },
  });
  assert.equal(forwarded.length, beforeRefused, "refused requests must never reach serveAuthor");
});
