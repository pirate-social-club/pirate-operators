// Paid Live checkout must prove the writer proxy can durably rewrite its binding
// file and fit one more entry before anyone reserves or pays.
// Ways this can fail:
// 1. A healthy writer's offer or final review succeeds without actually rewriting
//    the binding file.
// 2. The binding directory becomes read-only (EROFS mount or 0500 mode) after a
//    fresh watch report, yet reservation or final review still lets a payer pay.
// 3. The binding disk fills up (ENOSPC), yet reservation or final review succeeds,
//    or a failed check harms the existing file or an active live stream.
// 4. The binding file is valid (<= 1 MiB) so startup and watch pass, but the next
//    entry for this site no longer fits, yet reservation or review succeeds.
// 5. A batch 30 writer that does not know the check (403) or a bare Bee (404)
//    still lets a payer reserve or pay, or hides an already-paid order.
// 6. An unauthenticated, wrong-host, wrong-method, non-empty or batch-header check
//    reaches the store or Bee, or concurrent checks and bindings race.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http, { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { encodeAbiParameters, keccak256, parseAbiParameters, toFunctionSelector, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashText } from "../packages/community/common.ts";
import { validateConfig } from "../packages/community/config-manifest.ts";
import { LIVE_ROOM } from "../packages/community/live.ts";
import { communityFetch, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import { batchCall, batchCreatedTopic, request, type Order } from "../services/community-live-receipt.ts";
import type { FirstSongDriverPorts } from "../services/first-song-driver.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { withInstalledPaidLive } from "../services/live-paid-runtime.ts";
import { communityRuntime } from "./community-runtime.ts";
import { onPayerLink } from "./fixtures/live-paid-checkout.ts";
import { configuration as baseline } from "./fixtures/release-admission.ts";

const WRITER_HOST = "writer.example.test";
const GATEWAY_HOST = "gateway.example.test";
const CHECK_PATH = "/pirate-writer/bindings-check";
const SCHEMA = "pirate.bee-proxy-batch-bindings/1";
const RPC_A = "https://rpc-a.invalid";
const RPC_B = "https://rpc-b.invalid";
const WRITER_ORIGIN = "https://" + WRITER_HOST;
const GATEWAY_ORIGIN = "https://" + GATEWAY_HOST;
const TOKEN_A = "synthetic-site-a-".repeat(3);
const TOKEN_B = "synthetic-site-b-".repeat(3);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hex = (c: string, bytes = 32): Hex => ("0x" + c.repeat(bytes * 2)) as Hex;
const rawHex = (c: string, n = 64) => c.repeat(n);
const hostAccount = privateKeyToAccount(`0x${"11".repeat(32)}`);
const sponsorAccount = privateKeyToAccount(`0x${"33".repeat(32)}`);
const hostWallet = hostAccount.address.toLowerCase();
const sponsorWallet = sponsorAccount.address.toLowerCase();
const paidOwner = "0x" + "22".repeat(20);
const feedKey = sha("public test fixture only");
const siteA = {
  id: "site-a",
  serviceIP: "127.0.0.1",
  serviceHash: sha(TOKEN_A),
  feedOwner: rawHex("a", 40),
  allowedOrigins: ["https://community.example"],
};
const longSiteId = "s" + "-9".repeat(26) + "z"; // 54 characters, the longest site id.
const siteLong = {
  id: longSiteId,
  serviceIP: "127.0.0.1",
  serviceHash: sha(TOKEN_B),
  feedOwner: rawHex("b", 40),
  allowedOrigins: ["https://long.example"],
};
const batchA = rawHex("1");
const batchB = rawHex("2");
const segment = "/bzz?name=segment-1.m4s";
const entryOf = (site: typeof siteA) => ({
  site: site.id,
  feedOwner: site.feedOwner,
  boundAtUtc: "2026-12-22T03:20:00.000Z",
});
const storeOf = (bindings: Record<string, ReturnType<typeof entryOf>>) =>
  JSON.stringify({ schema: SCHEMA, bindings }) + "\n";
const emptyStore = storeOf({});
const boundStore = storeOf({ [batchA]: entryOf(siteA) });
const pricePerBlock = "209528";
const perChunk = String(BigInt(pricePerBlock) * 138240n);
const settings = validateConfig(baseline);
const context = { communityId: settings.communityId, origin: settings.app.origin };

const CHILD_SCRIPT = `
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [proxyHref, mountDir, beePortRaw, initFile, sitesJson] = process.argv.slice(1);
const bindingsDir = join(mountDir, "bindings");
const file = join(bindingsDir, "batch-bindings.json");
mkdirSync(bindingsDir, { mode: 0o700 });
writeFileSync(file, readFileSync(initFile, "utf8"), { mode: 0o600, flag: "wx" });

const { startProxy } = await import(proxyHref);
const server = startProxy({
  writerHost: ${JSON.stringify(WRITER_HOST)},
  gatewayHost: ${JSON.stringify(GATEWAY_HOST)},
  batchBindingsFile: file,
  deniedBatches: [],
  sites: JSON.parse(sitesJson),
}, { beePort: Number(beePortRaw), listenPort: 0 });

server.on("listening", () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + "\\n");
});

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  try {
    let result = null;
    if (req.cmd === "remount") {
      execFileSync("mount", ["-o", "remount," + req.mode, mountDir]);
    } else if (req.cmd === "chmodDir") {
      chmodSync(dirname(file), req.mode);
    } else if (req.cmd === "fill") {
      const filler = openSync(join(mountDir, "filler"), "w");
      try {
        let hit = false;
        try { for (;;) writeSync(filler, Buffer.alloc(4096)); } catch (e) { hit = e?.code === "ENOSPC"; }
        try { for (;;) writeSync(filler, Buffer.alloc(64)); } catch (e) { if (e?.code === "ENOSPC") hit = true; }
        if (!hit) throw new Error("expected_enospc");
      } finally {
        closeSync(filler);
      }
    } else if (req.cmd === "unfill") {
      rmSync(join(mountDir, "filler"), { force: true });
    } else if (req.cmd === "corrupt") {
      writeFileSync(file, req.text, { mode: 0o600 });
    } else if (req.cmd === "unlink") {
      rmSync(file, { force: true });
    } else if (req.cmd === "stat") {
      const exists = existsSync(file);
      result = exists
        ? { exists: true, ino: statSync(file).ino, text: readFileSync(file, "utf8"), hasNext: existsSync(file + ".next") }
        : { exists: false, hasNext: existsSync(file + ".next") };
    } else if (req.cmd === "quit") {
      server.closeAllConnections();
      server.close(() => process.exit(0));
      process.stdout.write(JSON.stringify({ ok: true, result: null }) + "\\n");
      break;
    } else {
      throw new Error("unknown_cmd:" + req.cmd);
    }
    process.stdout.write(JSON.stringify({ ok: true, result }) + "\\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error?.code || error?.message || String(error) }) + "\\n");
  }
}
`;

interface ProxyControl {
  port: number;
  ctl(req: Record<string, unknown>): Promise<unknown>;
  stop(): Promise<void>;
  stat(): Promise<{ exists: boolean; ino?: number; text?: string; hasNext: boolean }>;
  raw(path: string, method: string, headers: Record<string, string>, body?: Buffer | string): Promise<{ status: number; body: string }>;
  upload(token: string, batch: string): Promise<number>;
}

async function startMountedProxy(
  t: TestContext,
  beePort: number,
  initialText: string,
  { mountSize = "4m", sites = [siteA] }: { mountSize?: string; sites?: (typeof siteA)[] } = {},
): Promise<ProxyControl> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "live-writer-mount-")));
  const mountDir = join(base, "mount");
  const initFile = join(base, "initial.json");
  await mkdir(mountDir, { mode: 0o700 });
  await writeFile(initFile, initialText, "utf8");
  const proxyHref = new URL("../deploy/bee-writer/bee-proxy.mjs", import.meta.url).href;
  const root = process.getuid!() === 0;
  const child = spawn(
    "unshare",
    [
      root ? "-m" : "-rm",
      "sh",
      "-ec",
      `mount -t tmpfs -o size=${mountSize},mode=0700 none "$1" && shift && exec "$@"`,
      "sh",
      mountDir,
      process.execPath,
      "--input-type=module",
      "-e",
      CHILD_SCRIPT,
      proxyHref,
      mountDir,
      String(beePort),
      initFile,
      JSON.stringify(sites),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const nextLine = async () => {
    const item = await lines.next();
    assert.ok(!item.done, `proxy child exited early: ${stderr}`);
    return JSON.parse(item.value);
  };
  const started = await nextLine() as { port: number };
  const ctl = async (req: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify(req) + "\n");
    const reply = await nextLine() as { ok: boolean; result: unknown; error?: string };
    assert.ok(reply.ok, `proxy control ${String(req.cmd)} failed: ${reply.error ?? ""}`);
    return reply.result;
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    try { await ctl({ cmd: "quit" }); } catch { child.kill("SIGKILL"); }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); })]);
    } finally {
      clearTimeout(timer);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  };
  t.after(async () => {
    await stop();
    await rm(base, { recursive: true, force: true });
  });
  const raw = (path: string, method: string, headers: Record<string, string>, body?: Buffer | string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: started.port, method, path, headers, agent: false }, async (res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(chunk as Buffer);
          resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString("utf8") });
        } catch (error) { reject(error); }
      });
      req.on("error", reject);
      req.end(body);
    });
  return {
    port: started.port,
    ctl,
    stop,
    stat: () => ctl({ cmd: "stat" }) as Promise<{ exists: boolean; ino?: number; text?: string; hasNext: boolean }>,
    raw,
    upload: async (token, batch) => (await raw(segment, "POST", {
      host: WRITER_HOST, "x-real-ip": "127.0.0.1", authorization: "Bearer " + token,
      "content-type": "video/mp4", "swarm-postage-batch-id": batch, "content-length": "1",
    }, "x")).status,
  };
}

async function liveHarness(
  t: TestContext,
  initialText: string,
  options: { mountSize?: string; sites?: (typeof siteA)[] } = {},
) {
  const runtime = await communityRuntime({ installed: true });
  t.after(() => runtime.dispose());
  const { db, media } = runtime;
  let clock = Date.now();
  const beeSeen: { method: string; url: string }[] = [];
  const stamps = new Map<string, Record<string, unknown>>([
    [batchA, {}],
    [batchB, {}],
  ]);
  const stampBody = (id: string, extra: Record<string, unknown>) => ({
    batchID: id, utilization: 16, usable: true, label: "fixture",
    depth: 21, bucketDepth: 16, immutableFlag: true, exists: true,
    batchTTL: 345_600, utilizationRatio: 0.5, ...extra,
  });
  let beeChainBlock = 30;
  const bee = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const url = req.url!, method = req.method!;
    beeSeen.push({ method, url });
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (method === "POST") return res.writeHead(201).end(JSON.stringify({ reference: rawHex("c") }));
    if (url === "/health") return res.end(JSON.stringify({ status: "ok", version: "2.8.5" }));
    if (url === "/readiness") return res.end(JSON.stringify({ status: "ready" }));
    if (url === "/addresses") return res.end(JSON.stringify({ ethereum: paidOwner }));
    if (url === "/chainstate") return res.end(JSON.stringify({ block: beeChainBlock, chainTip: beeChainBlock }));
    if (url === "/peers") return res.end(JSON.stringify({ peers: [{}] }));
    if (url.startsWith("/stamps/")) {
      const id = url.slice(8), entry = stamps.get(id);
      if (!entry) return res.writeHead(404).end('{"code":404,"message":"not found"}');
      return res.end(JSON.stringify(stampBody(id, entry)));
    }
    res.writeHead(404).end("{}");
  });
  bee.listen(0, "127.0.0.1");
  await once(bee, "listening");
  t.after(() => { bee.closeAllConnections(); bee.close(); });
  const beePort = (bee.address() as AddressInfo).port;
  const proxy = await startMountedProxy(t, beePort, initialText, options);

  const login = async (account: typeof hostAccount) => {
    const subject = account.address.toLowerCase();
    const accountId = crypto.randomUUID(), bindingId = crypto.randomUUID();
    const session = sha("session-" + subject), csrf = sha("csrf-" + subject);
    await db.batch([
      db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
        .bind(accountId, "0x" + sha("author-" + subject), clock),
      db.prepare("INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)")
        .bind(bindingId, accountId, subject, clock),
      db.prepare(`INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at)
        VALUES(?,?,?,?,?,?,?)`).bind(hashText(session), context.communityId, context.origin, accountId, bindingId, csrf, clock + 30 * 86_400_000),
    ]);
    return { origin: context.origin, cookie: "__Host-community_session=" + session, "x-csrf-token": csrf, accountId, account };
  };
  const host = await login(hostAccount);
  const sponsor = await login(sponsorAccount);

  const terms = new Map([
    ["bzzToken()", "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da"], ["decimals()", "16"],
    ["postageStamp()", "0x45a1502382541cd610cc9068e88727426b696293"], ["paused()", "0"], ["isPaused()", "0"],
    ["expiredBatchesExist()", "0"], ["lastPrice()", pricePerBlock], ["currentPrice()", pricePerBlock],
    ["minimumValidityBlocks()", "17280"], ["minimumInitialBalancePerChunk()", String(17280 * Number(pricePerBlock))],
    ["minimumBucketDepth()", "16"], ["currentTotalOutPayment()", "0"],
  ].map(([sig, val]) => [toFunctionSelector(sig!), val!] as const));

  let mined: { order: Order; batch: string; buy: { to: string; data: string }; tx: Hex } | undefined;
  function rpcResult(method: string, params: unknown[]) {
    const latest = mined ? 41 : 29;
    const finalized = mined ? 40 : 28;
    const where = { blockNumber: "0x1e", blockHash: hex("7"), transactionIndex: "0x0" };
    const event = mined && {
      ...where, transactionHash: mined.tx, address: mined.buy.to, topics: [batchCreatedTopic, mined.batch],
      removed: false, logIndex: "0x2",
      data: encodeAbiParameters(parseAbiParameters("uint256,uint256,address,uint8,uint8,bool"), [
        BigInt(mined.order.total), BigInt(mined.order.perChunk) + 1n, paidOwner as Hex, 21, 16, true,
      ]),
    };
    switch (method) {
      case "eth_chainId": return "0x64";
      case "eth_call": {
        const data = (params[0] as { data: Hex }).data;
        if (data.startsWith(toFunctionSelector("batches(bytes32)"))) {
          if (mined && data === batchCall(mined.order).data) {
            return encodeAbiParameters(parseAbiParameters("address,uint8,uint8,bool,uint256,uint256"), [
              paidOwner as Hex, 21, 16, true, BigInt(mined.order.perChunk) + 1n, 30n,
            ]);
          }
          return "0x" + "0".repeat(384);
        }
        const value = terms.get(data);
        assert.ok(value !== undefined, "unexpected eth_call: " + data);
        return "0x" + BigInt(value).toString(16).padStart(64, "0");
      }
      case "eth_getLogs": return mined ? [event] : [];
      case "eth_getCode": return "0x";
      case "eth_getTransactionByHash":
        assert.ok(mined);
        return { ...where, hash: mined.tx, chainId: "0x64", from: sponsorWallet, to: mined.buy.to, input: mined.buy.data, value: "0x0" };
      case "eth_getTransactionReceipt":
        assert.ok(mined);
        return { ...where, transactionHash: mined.tx, from: sponsorWallet, to: mined.buy.to, status: "0x1", logs: [event] };
      case "eth_getBlockByNumber":
        if (params[0] === "finalized") return { number: "0x" + finalized.toString(16), hash: hex("8"), transactions: [] };
        if (params[0] === where.blockNumber) return { number: where.blockNumber, hash: where.blockHash, transactions: mined ? [mined.tx] : [] };
        return { number: "0x" + latest.toString(16), timestamp: "0x" + Math.floor(clock / 1000).toString(16), hash: hex("9") };
      default: throw new Error("unexpected rpc: " + method);
    }
  }

  let checkOverride: ((req: { method: string; pathname: string }) => Response | null) | undefined;
  let checkCalls = 0;
  async function fetchImpl(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    if (parsed.origin === WRITER_ORIGIN) {
      if (parsed.pathname === CHECK_PATH) {
        checkCalls++;
        const custom = checkOverride?.({ method: init.method ?? "GET", pathname: parsed.pathname });
        if (custom) return custom;
      }
      const headers: Record<string, string> = { host: WRITER_HOST, "x-real-ip": "127.0.0.1" };
      for (const [k, v] of new Headers(init.headers)) headers[k] = v;
      const method = init.method ?? "GET";
      if (method === "POST" && !init.body) headers["content-length"] = "0";
      return await new Promise<Response>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1", port: proxy.port, method, path: parsed.pathname + parsed.search,
          headers, agent: false, signal: init.signal ?? undefined,
        }, async (res) => {
          try {
            const parts: Buffer[] = [];
            for await (const part of res) parts.push(part as Buffer);
            const body = Buffer.concat(parts);
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === "string") outHeaders.set(k, v);
              else if (Array.isArray(v)) outHeaders.set(k, v.join(", "));
            }
            resolve(new Response(body.length ? body : null, { status: res.statusCode ?? 502, headers: outHeaders }));
          } catch (error) { reject(error); }
        });
        req.on("error", reject);
        req.end(typeof init.body === "string" ? init.body : undefined);
      });
    }
    assert.ok(parsed.origin === RPC_A || parsed.origin === RPC_B, "unexpected url: " + url);
    const rpc = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: rpcResult(rpc.method, rpc.params) });
  }

  const env = {
    DB: db, MEDIA: media, COMMUNITY_NAME: "Live writer check",
    LIVE_HOST_WALLET: hostWallet, LIVE_PAID_OWNER: paidOwner,
    LIVE_PAID_RPC_A: RPC_A, LIVE_PAID_RPC_B: RPC_B,
    LIVE_SWARM_NODE_URL: WRITER_ORIGIN, LIVE_SWARM_GATEWAY_URL: GATEWAY_ORIGIN,
    LIVE_SWARM_NODE_AUTH_TOKEN: TOKEN_A, LIVE_SWARM_FEED_PRIVATE_KEY: feedKey,
    // Models a fresh-looking colocated report saying disk and writer are fine.
    COMMUNITY_PIN_SERVICE: { fetch: async () => Response.json({ bytes: LIVE_ROOM, below: 0 }) },
  } as unknown as CommunityEnv;
  const configuration = async () => settings;
  const basePorts = {
    deployment: {
      ...firstSong, origin: context.origin,
      posts: { ...firstSong.posts, address: settings.postsContract },
      directoryProfile: {
        ...firstSong.directoryProfile, communityId: context.communityId,
        directory: settings.directory, registry: settings.registry,
      },
    },
    configuration, freshConfiguration: configuration,
  } as unknown as CommunityDependencies;

  async function call(path: string, who: typeof host, method = "GET", body?: string) {
    const service = withInstalledPaidLive(path, env, { ...basePorts, now: () => clock }, () => ({} as FirstSongDriverPorts), fetchImpl);
    const auth = await onPayerLink(path, who, (link, payload) => communityFetch(new Request(who.origin + link, {
      method: "POST", headers: { origin: who.origin, "content-type": "application/json" }, body: payload,
    }), env, service));
    return communityFetch(new Request(who.origin + path, {
      method, body,
      headers: {
        origin: who.origin, cookie: auth.cookie, "x-csrf-token": auth["x-csrf-token"],
        ...(body ? { "content-type": "application/json" } : {}),
      },
    }), env, service);
  }

  const createInvitation = async (requestId: string, title = "Evening broadcast") => {
    const res = await call("/api/live/setup", host, "POST", JSON.stringify({ requestId, title }));
    assert.equal(res.status, 201);
    return await res.json() as { setup: { id: string }; reservationPath: string };
  };
  const issueLink = async (setupId: string) => {
    const res = await call(`/api/live/setup/${setupId}/payment-link`, host, "POST");
    assert.equal(res.status, 200);
    const { sponsorUrl } = await res.json() as { sponsorUrl: string };
    const handle = sponsorUrl.split("/").at(-1)!;
    return { handle, review: "/api/live/payment-review/" + handle, confirm: "/api/live/payment-confirmation/" + handle };
  };
  const orders = async () => (await db.prepare("SELECT * FROM live_paid_orders").all()).results;
  const markLatestPaid = async () => {
    const rows = await orders();
    const row = rows.at(-1)!;
    const saved: Order = {
      community: context.communityId,
      setup: keccak256(toHex(JSON.stringify([context.communityId, String(row.setup_id)]))),
      order: String(row.nonce), owner: paidOwner, payer: sponsorWallet,
      first: Number(row.first_block), last: Number(row.last_block), depth: 21, bucketDepth: 16,
      pricePerBlock: String(row.price_per_block), perChunk: String(row.per_chunk),
      total: String(BigInt(String(row.per_chunk)) * 2n ** 21n),
    };
    const { batch, buy } = request(saved);
    stamps.set(batch.slice(2), {});
    beeChainBlock = 40;
    const tx = hex("6");
    mined = { order: saved, batch, buy, tx };
    return { batch, tx };
  };

  return {
    proxy, beeSeen, host, sponsor, call, createInvitation, issueLink, orders, markLatestPaid,
    setCheckOverride(fn: typeof checkOverride) { checkOverride = fn; },
    checkCalls: () => checkCalls,
    clearOrders: async () => { await db.prepare("DELETE FROM live_paid_orders").run(); },
  };
}

test("everything well: offer and final review rewrite the unchanged binding file, and bad requests never reach the store", { timeout: 60_000 }, async (t) => {
  const h = await liveHarness(t, boundStore);
  // Wait for startup write to settle by checking that an upload on batchA works.
  assert.equal(await h.proxy.upload(TOKEN_A, batchA), 201);
  const before = await h.proxy.stat();
  assert.equal(before.text, boundStore);

  const { setup, reservationPath } = await h.createInvitation("writer-check-well-01");
  const reserved = await h.call(reservationPath, h.sponsor, "POST");
  assert.deepEqual([reserved.status, await reserved.json()], [200, { reserved: true }]);
  const afterReserve = await h.proxy.stat();
  assert.equal(afterReserve.text, boundStore, "content stays unchanged");
  assert.notEqual(afterReserve.ino, before.ino, "reservation durably rewrote the binding file");
  assert.equal(afterReserve.hasNext, false);

  const { review } = await h.issueLink(setup.id);
  const reviewed = await h.call(review, h.sponsor);
  assert.equal(reviewed.status, 200);
  const afterReview = await h.proxy.stat();
  assert.equal(afterReview.text, boundStore, "content stays unchanged");
  assert.notEqual(afterReview.ino, afterReserve.ino, "final review durably rewrote the binding file");
  assert.equal(afterReview.hasNext, false);
  assert.ok(h.checkCalls() >= 2);
  assert.ok(!h.beeSeen.some((entry) => entry.url === CHECK_PATH), "check never forwards to Bee");

  // Authentication, host, method, body and header rules on the proxy check itself.
  const beeBefore = h.beeSeen.length;
  const auth: Record<string, string> = {
    host: WRITER_HOST, "x-real-ip": "127.0.0.1", authorization: "Bearer " + TOKEN_A, "content-length": "0",
  };
  const badCases: readonly [number, string, string, Record<string, string>, string?][] = [
    [403, CHECK_PATH, "GET", auth],
    [403, CHECK_PATH, "POST", { ...auth, authorization: "Bearer " + "x".repeat(40) }],
    [403, CHECK_PATH, "POST", { ...auth, "x-real-ip": "192.0.2.99" }],
    [403, CHECK_PATH, "POST", { ...auth, host: GATEWAY_HOST }],
    [421, CHECK_PATH, "POST", { ...auth, host: "other.example.test" }],
    [403, CHECK_PATH, "POST", { ...auth, origin: "https://community.example" }],
    [403, CHECK_PATH, "POST", { ...auth, "swarm-postage-batch-id": batchA }],
    [403, CHECK_PATH + "?x=1", "POST", auth],
    [400, CHECK_PATH, "POST", { ...auth, "content-length": "1" }, "x"],
    [400, CHECK_PATH, "POST", { host: WRITER_HOST, "x-real-ip": "127.0.0.1", authorization: "Bearer " + TOKEN_A, "transfer-encoding": "chunked" }, "x"],
  ];
  for (const [status, path, method, headers, body] of badCases) {
    const res = await h.proxy.raw(path, method, headers, body);
    assert.deepEqual([res.status, res.body], [status, ""], `${method} ${path} ${JSON.stringify(headers)}`);
  }
  assert.equal(h.beeSeen.length, beeBefore);
});

test("directory read-only: EROFS and 0500 refuse offer and final review with live_disk_unknown, preserve active and paid lives, and recover", { timeout: 60_000 }, async (t) => {
  const h = await liveHarness(t, boundStore);
  assert.equal(await h.proxy.upload(TOKEN_A, batchA), 201);
  // Make an existing reservation while writable, so we can test final review after read-only.
  const first = await h.createInvitation("writer-check-ro-01");
  assert.equal((await h.call(first.reservationPath, h.sponsor, "POST")).status, 200);
  const { review } = await h.issueLink(first.setup.id);

  // 1. Real read-only mount (EROFS, even as root).
  await h.proxy.ctl({ cmd: "remount", mode: "ro" });
  const roReview = await h.call(review, h.sponsor);
  assert.deepEqual([roReview.status, await roReview.json()], [503, { error: "live_disk_unknown" }]);
  // Active bound live stream continues unaffected.
  assert.equal(await h.proxy.upload(TOKEN_A, batchA), 201);

  // Clear the reservation so a fresh offer is attempted while read-only.
  await h.clearOrders();
  const second = await h.createInvitation("writer-check-ro-02");
  const roReserve = await h.call(second.reservationPath, h.sponsor, "POST");
  assert.deepEqual([roReserve.status, await roReserve.json()], [503, { error: "live_disk_unknown" }]);
  assert.deepEqual(await h.orders(), [], "read-only writer saves no order");

  // Remounting rw recovers immediately without a proxy restart.
  await h.proxy.ctl({ cmd: "remount", mode: "rw" });
  assert.equal((await h.call(second.reservationPath, h.sponsor, "POST")).status, 200);
  const secondLink = await h.issueLink(second.setup.id);
  assert.equal((await h.call(secondLink.review, h.sponsor)).status, 200);

  // 2. Directory mode 0500 also refuses review and offer, and recovers on 0700.
  await h.proxy.ctl({ cmd: "chmodDir", mode: 0o500 });
  const modeReview = await h.call(secondLink.review, h.sponsor);
  assert.deepEqual([modeReview.status, await modeReview.json()], [503, { error: "live_disk_unknown" }]);
  await h.proxy.ctl({ cmd: "chmodDir", mode: 0o700 });
  assert.equal((await h.call(secondLink.review, h.sponsor)).status, 200);

  // 3. An already-paid order is still found and confirmed even while read-only.
  await h.markLatestPaid();
  await h.proxy.ctl({ cmd: "remount", mode: "ro" });
  assert.equal((await h.call(secondLink.review, h.sponsor)).status, 404);
  const confirmed = await h.call(secondLink.confirm, h.host, "POST");
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json() as { phase: string }).phase, "ready");
});

test("disk full: ENOSPC refuses offer and final review with live_disk_unknown, preserves the file and live stream, and recovers", { timeout: 60_000 }, async (t) => {
  const h = await liveHarness(t, boundStore, { mountSize: "1m" });
  assert.equal(await h.proxy.upload(TOKEN_A, batchA), 201);
  const first = await h.createInvitation("writer-check-full-01");
  assert.equal((await h.call(first.reservationPath, h.sponsor, "POST")).status, 200);
  const { review } = await h.issueLink(first.setup.id);

  await h.proxy.ctl({ cmd: "fill" });
  const fullReview = await h.call(review, h.sponsor);
  assert.deepEqual([fullReview.status, await fullReview.json()], [503, { error: "live_disk_unknown" }]);
  assert.equal(await h.proxy.upload(TOKEN_A, batchA), 201, "already-bound stream keeps uploading");
  const duringFull = await h.proxy.stat();
  assert.equal(duringFull.text, boundStore, "binding file stays intact");
  assert.equal(duringFull.hasNext, false, "failed write leaves no .next file");

  await h.clearOrders();
  const second = await h.createInvitation("writer-check-full-02");
  const fullReserve = await h.call(second.reservationPath, h.sponsor, "POST");
  assert.deepEqual([fullReserve.status, await fullReserve.json()], [503, { error: "live_disk_unknown" }]);
  assert.deepEqual(await h.orders(), [], "full disk saves no order");

  await h.proxy.ctl({ cmd: "unfill" });
  assert.equal((await h.call(second.reservationPath, h.sponsor, "POST")).status, 200);
  const secondLink = await h.issueLink(second.setup.id);
  assert.equal((await h.call(secondLink.review, h.sponsor)).status, 200);
});

test("file nearly at its 1 MiB limit: refuses when the next entry no longer fits, allows one fewer entry, and checks per-site entry size", { timeout: 60_000 }, async (t) => {
  const each = boundStore.length - emptyStore.length + 1;
  const fit = Math.floor((1024 * 1024 - emptyStore.length + 1) / each);
  const makeFilled = (count: number) => storeOf(Object.fromEntries([
    [batchA, entryOf(siteA)],
    ...Array.from({ length: count - 1 }, (_, i) => [sha("fill-" + i), entryOf(siteA)]),
  ]));
  const atLimit = makeFilled(fit);
  assert.ok(atLimit.length <= 1024 * 1024 && atLimit.length + each > 1024 * 1024);

  // At limit: valid file (<= 1 MiB), existing bound uploads work, but offer and review refuse.
  const full = await liveHarness(t, atLimit, { mountSize: "4m", sites: [siteA, siteLong] });
  assert.equal(await full.proxy.upload(TOKEN_A, batchA), 201, "already-bound uploads still work");
  const inv = await full.createInvitation("writer-check-limit-01");
  const refusedReserve = await full.call(inv.reservationPath, full.sponsor, "POST");
  assert.deepEqual([refusedReserve.status, await refusedReserve.json()], [503, { error: "live_disk_unknown" }]);
  assert.deepEqual(await full.orders(), []);

  // One entry short of limit, with enough long-id entries that siteA (6 chars) fits while siteLong (54 chars) overflows 1 MiB.
  const longExtra = each + (siteLong.id.length - siteA.id.length);
  const boundaryEntries: [string, ReturnType<typeof entryOf>][] = [
    [batchA, entryOf(siteA)],
    ...Array.from({ length: fit - 2 }, (_, i) => [sha("fill-" + i), entryOf(siteA)] as [string, ReturnType<typeof entryOf>]),
  ];
  let boundary = storeOf(Object.fromEntries(boundaryEntries));
  for (let i = 1; i < boundaryEntries.length && boundary.length + longExtra <= 1024 * 1024; i++) {
    boundaryEntries[i]![1] = entryOf(siteLong);
    boundary = storeOf(Object.fromEntries(boundaryEntries));
  }
  assert.ok(boundary.length + each <= 1024 * 1024, "siteA entry fits");
  assert.ok(boundary.length + longExtra > 1024 * 1024, "siteLong entry overflows 1 MiB");

  const almost = await liveHarness(t, boundary, { mountSize: "4m", sites: [siteA, siteLong] });
  assert.equal(await almost.proxy.upload(TOKEN_A, batchA), 201);
  const longCheck = await almost.proxy.raw(CHECK_PATH, "POST", {
    host: WRITER_HOST, "x-real-ip": "127.0.0.1", authorization: "Bearer " + TOKEN_B, "content-length": "0",
  });
  const shortCheck = await almost.proxy.raw(CHECK_PATH, "POST", {
    host: WRITER_HOST, "x-real-ip": "127.0.0.1", authorization: "Bearer " + TOKEN_A, "content-length": "0",
  });
  assert.equal(shortCheck.status, 200);
  assert.equal(longCheck.status, 503);

  // Reserve while one slot remains, then fill that last slot via an upload -> final review must now refuse!
  const almostInv = await almost.createInvitation("writer-check-limit-02");
  assert.equal((await almost.call(almostInv.reservationPath, almost.sponsor, "POST")).status, 200);
  const { review } = await almost.issueLink(almostInv.setup.id);
  assert.equal((await almost.call(review, almost.sponsor)).status, 200);
  assert.equal(await almost.proxy.upload(TOKEN_A, batchB), 201, "last slot is now consumed");
  const limitReview = await almost.call(review, almost.sponsor);
  assert.deepEqual([limitReview.status, await limitReview.json()], [503, { error: "live_disk_unknown" }]);
});

test("writer without the check: batch 30 403 and bare Bee 404 refuse offer and review with live_disk_unknown without affecting paid orders", { timeout: 60_000 }, async (t) => {
  const h = await liveHarness(t, boundStore);
  const first = await h.createInvitation("writer-check-old-01");
  assert.equal((await h.call(first.reservationPath, h.sponsor, "POST")).status, 200);
  const { review } = await h.issueLink(first.setup.id);

  for (const status of [403, 404, 503] as const) {
    h.setCheckOverride(() => new Response(null, { status, headers: { "content-length": "0" } }));
    const oldReview = await h.call(review, h.sponsor);
    assert.deepEqual([oldReview.status, await oldReview.json()], [503, { error: "live_disk_unknown" }], `review status ${status}`);
  }
  await h.clearOrders();
  const second = await h.createInvitation("writer-check-old-02");
  for (const status of [403, 404] as const) {
    h.setCheckOverride(() => new Response(null, { status, headers: { "content-length": "0" } }));
    const oldReserve = await h.call(second.reservationPath, h.sponsor, "POST");
    assert.deepEqual([oldReserve.status, await oldReserve.json()], [503, { error: "live_disk_unknown" }], `reserve status ${status}`);
    assert.deepEqual(await h.orders(), [], `status ${status} saves no order`);
  }

  // Reserve while check is available, pay on chain, then switch to batch 30 writer: paid order still works.
  h.setCheckOverride(undefined);
  assert.equal((await h.call(second.reservationPath, h.sponsor, "POST")).status, 200);
  const paidLink = await h.issueLink(second.setup.id);
  await h.markLatestPaid();
  h.setCheckOverride(() => new Response(null, { status: 403, headers: { "content-length": "0" } }));
  assert.equal((await h.call(paidLink.review, h.sponsor)).status, 404, "paid order is still found on old writer");
  const confirmed = await h.call(paidLink.confirm, h.host, "POST");
  assert.equal(confirmed.status, 200);
  assert.equal((await confirmed.json() as { phase: string }).phase, "ready");
});

test("corrupt or missing binding file refuses check without repairing it, and concurrent checks serialize with new bindings", { timeout: 60_000 }, async (t) => {
  const h = await liveHarness(t, boundStore);
  assert.equal(await h.proxy.upload(TOKEN_A, batchA), 201);
  const auth = { host: WRITER_HOST, "x-real-ip": "127.0.0.1", authorization: "Bearer " + TOKEN_A, "content-length": "0" };

  // Corrupting or unlinking the file fails the check without touching or recreating it.
  await h.proxy.ctl({ cmd: "corrupt", text: "{" });
  assert.equal((await h.proxy.raw(CHECK_PATH, "POST", auth)).status, 503);
  assert.equal((await h.proxy.stat()).text, "{");

  await h.proxy.ctl({ cmd: "unlink" });
  assert.equal((await h.proxy.raw(CHECK_PATH, "POST", auth)).status, 503);
  assert.equal((await h.proxy.stat()).exists, false);

  await h.proxy.ctl({ cmd: "corrupt", text: boundStore });
  assert.equal((await h.proxy.raw(CHECK_PATH, "POST", auth)).status, 200);

  // Concurrent checks and a new binding run in the same queue and never lose the binding.
  const results = await Promise.all([
    h.proxy.raw(CHECK_PATH, "POST", auth).then((r) => r.status),
    h.proxy.upload(TOKEN_A, batchB),
    h.proxy.raw(CHECK_PATH, "POST", auth).then((r) => r.status),
  ]);
  assert.deepEqual(results, [200, 201, 200]);
  const finalState = await h.proxy.stat();
  assert.deepEqual(Object.keys(JSON.parse(finalState.text!).bindings).sort(), [batchA, batchB]);
});

test("writer away: when both status and binding check fail, offer and review refuse with live_disk_unknown while observed payment still takes precedence", { timeout: 60_000 }, async (t) => {
  const h = await liveHarness(t, boundStore);
  const first = await h.createInvitation("writer-check-away-01");
  assert.equal((await h.call(first.reservationPath, h.sponsor, "POST")).status, 200);
  const { review } = await h.issueLink(first.setup.id);

  // Stop the proxy so both Bee status and the bindings check fail together.
  await h.proxy.stop();
  const awayReview = await h.call(review, h.sponsor);
  assert.deepEqual([awayReview.status, await awayReview.json()], [503, { error: "live_disk_unknown" }]);

  // An observed on-chain payment still takes precedence in canOffer while the writer is away.
  await h.markLatestPaid();
  assert.equal((await h.call(review, h.sponsor)).status, 404);

  // A fresh offer while the writer is away also refuses with live_disk_unknown and saves no order.
  await h.clearOrders();
  const second = await h.createInvitation("writer-check-away-02");
  const awayReserve = await h.call(second.reservationPath, h.sponsor, "POST");
  assert.deepEqual([awayReserve.status, await awayReserve.json()], [503, { error: "live_disk_unknown" }]);
  assert.deepEqual(await h.orders(), []);
});
