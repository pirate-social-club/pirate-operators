// Part 1 proofs with real workerd, real Unix domain sockets, real SQLite
// storage, and the real Community/Ledger program adapter:
// 1. Cold start (Dance alone included) and a site without a coin unchanged.
// 2. Update from the launch version with an unchanged signed graph and the
//    coin socket absent while the control service is stopped.
// 3. Rollback to the launch version leaves coin files untouched on disk and
//    the next update finds them again.
// 4. Reconnect after the coin service stops and restarts without restarting
//    workerd.
// 5. Service-level invariants: timestamp bounds, pause and upgrade-hold never
//    stop moving already-held wallet coins or USDm/ETH, member/view omits
//    localBalance and degrades chain fields to null, non-blocking delivery/run,
//    transfers and outcome endpoints, and bootstrap failure isolation.
// 6. Service-level restart test settling an in-flight open payment before
//    sending anything new (both arrived-on-chain and never-sent cases).
// 7. Service-level return / old-copy test proving catchUp() holds payments and
//    balances while the chain does not answer and reconciles automatically
//    without paying twice once the chain answers.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { build } from "esbuild";
import {
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  keccak256,
  parseAbi,
  parseEther,
  parseTransaction,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  openInstalledCommunityCoin,
  openInstalledCommunityCoinOrDegrade,
} from "../deploy/linux/community-coin-bootstrap.ts";
import {
  web2GraphHasCoinActivities,
} from "../deploy/linux/community-coin-eligibility.ts";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
} from "../deploy/linux/community-coin-program-adapter.ts";
import {
  createCommunityCoinService,
} from "../deploy/linux/community-coin-service.ts";
import {
  fetchCommunityCoinSocket,
  listenCommunityCoin,
} from "../deploy/linux/community-coin-socket.ts";
import { communityCoinSocket } from "../deploy/linux/community-release-path.ts";
import {
  coinDbPath,
  coinKeyPath,
  coinNetworkDir,
  coinNetworkPath,
  coinRootPath,
  ensureCoinStorage,
  openExistingCoinStorage,
} from "../deploy/linux/community-coin-storage.ts";
import {
  renderFullNativeConfig,
  type NativeGraph,
} from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import { RETURN_GUARD } from "../deploy/linux/maintenance-guard.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import {
  Chain,
  serverWallet,
  type Launched,
  type MayPay,
  type Paid,
} from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import {
  networks,
  rewardsAbi,
  starterAbi,
  TEST_CHAIN_ID,
  type Network,
} from "../packages/community-coin/network.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";
import {
  decodeRpcJson,
  encodeRpcJson,
  type CoinChildConfig,
} from "./fixtures/community-coin-service-child.ts";
import { jpeg } from "./fixtures/community-image.ts";

const require = createRequire(import.meta.url);
const E18 = 10n ** 18n;
const SCOPE = "b".repeat(64);
const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const OWNER = ("0x" + "50".repeat(20)) as Address;
const MEMBER_1 = ("0x" + "10".repeat(20)) as Address;
const MEMBER_2 = ("0x" + "20".repeat(20)) as Address;
const MEMBER_3 = ("0x" + "30".repeat(20)) as Address;
const MEMBER_NEW = ("0x" + "40".repeat(20)) as Address;
const MEMBER_CLOCK_A = ("0x" + "61".repeat(20)) as Address;
const MEMBER_CLOCK_B = ("0x" + "62".repeat(20)) as Address;
const MEMBER_CLOCK_C = ("0x" + "63".repeat(20)) as Address;
const MEMBER_WALLET = ("0x" + "11".repeat(20)) as Address;
const RECIPIENT = ("0x" + "22".repeat(20)) as Address;
const COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
const REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const SUBJECT_A = ("0x" + "aa".repeat(32)) as Hex;
const SUBJECT_B = ("0x" + "bb".repeat(32)) as Hex;
const SUBJECT_C = ("0x" + "cc".repeat(32)) as Hex;
const dayAt = (day: number, offset = 100) => EPOCH + day * DAY + offset;

const sha256File = async (path: string) =>
  createHash("sha256").update(await readFile(path)).digest("hex");

/** Deterministic in-memory chain implementing the full Chain interface for
 * real Community + Ledger + CoinProgramAdapter service tests. */
class PretendChain {
  readonly net: Network = networks.test;
  now = 100n;
  clock = dayAt(0);
  ceiling = 1_000_000;
  used = 0;
  price = 0.00001;
  ownerDollars = 100;
  rpcFails = false;
  onChainPaused = false;
  onChainSigner: Address = ("0x" + "01".repeat(20)) as Address;
  held_ = new Map<string, number>();
  usdm_ = new Map<string, bigint>();
  eth_ = new Map<string, bigint>();
  paid_ = new Map<string, Paid & { block: bigint }>();
  tried: Hex[] = [];
  launchedResult: Launched | null = null;
  transferLogs: Array<{
    address: Address;
    transactionHash: Hex;
    blockNumber: bigint;
    args: { from: Address; to: Address; value: bigint };
  }> = [];
  deliverHook: ((s: Send) => Promise<void>) | null = null;
  deliverCount = 0;
  waited = 0;
  nextBlockHook: (() => Promise<void> | void) | null = null;

  readonly read = {
    getBalance: async ({ address }: { address: Address }) => {
      this.#checkRpc();
      return this.eth_.get(address.toLowerCase()) ?? 10n ** 16n;
    },
    getGasPrice: async () => {
      this.#checkRpc();
      return 1_000_000n;
    },
    readContract: async ({
      functionName,
    }: {
      address: Address;
      functionName: string;
    }) => {
      this.#checkRpc();
      if (functionName === "paused") return this.onChainPaused;
      if (functionName === "signer") return this.onChainSigner;
      throw new Error(`unexpected readContract ${functionName}`);
    },
    getContractEvents: async ({
      address,
      args,
      fromBlock,
    }: {
      address: Address;
      args?: { from?: Address; to?: Address };
      fromBlock?: bigint;
    }) => {
      this.#checkRpc();
      return this.transferLogs.filter(
        (log) =>
          log.address.toLowerCase() === address.toLowerCase() &&
          (fromBlock === undefined || log.blockNumber >= fromBlock) &&
          (!args?.from ||
            log.args.from.toLowerCase() === args.from.toLowerCase()) &&
          (!args?.to || log.args.to.toLowerCase() === args.to.toLowerCase()),
      );
    },
  };

  #checkRpc() {
    if (this.rpcFails) throw new Error("HTTP request failed: timed out");
  }

  async block() {
    this.#checkRpc();
    return this.now;
  }

  async nextBlock() {
    this.#checkRpc();
    this.waited++;
    this.now++;
    if (this.nextBlockHook) await this.nextBlockHook();
  }

  async time() {
    this.#checkRpc();
    return this.clock;
  }

  async held(token: Address, of: Address) {
    this.#checkRpc();
    if (token.toLowerCase() === this.net.usdm.toLowerCase()) {
      return this.usdm_.get(of.toLowerCase()) ?? 10n * E18;
    }
    return BigInt(this.held_.get(of.toLowerCase()) ?? 0) * E18;
  }

  async worth(_coin: Address, coins: number) {
    this.#checkRpc();
    return coins * this.price;
  }

  async ethWorth(amount: bigint) {
    this.#checkRpc();
    return (Number(amount) / 1e18) * 1500;
  }

  async funds(_payer: Address, dollars: number) {
    this.#checkRpc();
    const missing = Math.max(0, Math.ceil(dollars + 1 - this.ownerDollars));
    return {
      pay: null,
      usdm: (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n,
      eth: 0n,
      has: this.ownerDollars,
      fee: 0.5,
      missing,
      most: Math.max(0, Math.floor(this.ownerDollars - 1)),
    };
  }

  async estimate(dollars: number) {
    this.#checkRpc();
    return dollars * 1_000_000;
  }

  async launch(s: { attempt: Hex; starters?: Address[]; dollars: number }) {
    this.#checkRpc();
    const starter = s.starters?.[0] ?? STARTER_ADDR;
    this.tried.push(s.attempt);
    return {
      starter,
      coins: s.dollars * 1_000_000,
      calls: [{ to: starter, data: "0x1234" as Hex, value: "1000" }],
    };
  }

  async launched(_owner: Address, _community: Hex): Promise<Launched | null> {
    this.#checkRpc();
    return this.launchedResult;
  }

  async addMore(_payer: Address, _l: Launched, dollars: number) {
    this.#checkRpc();
    return {
      coins: dollars * 1_000_000,
      calls: [{ to: STARTER_ADDR, data: "0x5678" as Hex, value: "500" }],
    };
  }

  swap(_member: Address, coin: Address, coins: number, leastDollars: number) {
    return [{ to: coin, data: "0xaaaa" as Hex, value: `${coins} ${leastDollars}` }];
  }

  async dailyCeiling() {
    this.#checkRpc();
    return BigInt(this.ceiling) * E18;
  }

  async leftToday() {
    this.#checkRpc();
    return Math.max(0, this.ceiling - this.used);
  }

  async look(_rewards: Address, of: Address, ids: Hex[], blockNumber?: bigint) {
    this.#checkRpc();
    const atBlock = blockNumber ?? this.now;
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map((id) => {
        const p = this.paid_.get(id);
        return p && p.block <= atBlock ? { to: p.to, coins: p.coins } : null;
      }),
    };
  }

  async paid(_rewards: Address, id: Hex, block?: bigint): Promise<Paid | null> {
    this.#checkRpc();
    const p = this.paid_.get(id);
    return p && p.block <= (block ?? this.now) ? { to: p.to, coins: p.coins } : null;
  }

  pay(id: Hex, to: Address, coins: number) {
    const rk = REWARDS_ADDR.toLowerCase();
    const tk = to.toLowerCase();
    const there = this.held_.get(rk) ?? 0;
    if (this.paid_.has(id) || coins > there || this.used + coins > this.ceiling) {
      throw new Error("refused");
    }
    this.held_.set(rk, there - coins);
    this.held_.set(tk, (this.held_.get(tk) ?? 0) + coins);
    this.used += coins;
    this.paid_.set(id, { to: tk as Address, coins, block: ++this.now });
  }

  async deliver(
    _server: unknown,
    _rewards: Address,
    s: Send,
    mayPay: MayPay = () => {},
  ) {
    this.#checkRpc();
    if (this.paid_.has(s.id)) return;
    await mayPay();
    this.deliverCount++;
    if (this.deliverHook) {
      await this.deliverHook(s);
      return;
    }
    await mayPay();
    this.pay(s.id, s.to, s.coins);
  }

  async collect(
    _server?: unknown,
    _launched?: unknown,
    mayPay: MayPay = () => {},
  ) {
    this.#checkRpc();
    await mayPay();
    return false;
  }
}

/** Minimal Worker running inside real workerd to probe site availability and
 * COMMUNITY_COIN_SERVICE connectivity without changing product behavior. */
const WORKER_SOURCE = `
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/site-ok") {
      return Response.json({
        siteOk: true,
        hasCoinBinding: Boolean(env.COMMUNITY_COIN_SERVICE),
      });
    }
    if (url.pathname === "/coin-status") {
      if (!env.COMMUNITY_COIN_SERVICE) {
        return Response.json({ bound: false }, { status: 200 });
      }
      try {
        const reply = await env.COMMUNITY_COIN_SERVICE.fetch("https://coin.internal/v1/status");
        return Response.json({ bound: true, status: reply.status, body: await reply.json() });
      } catch {
        return Response.json({ bound: true, reachable: false }, { status: 503 });
      }
    }
    if (url.pathname.startsWith("/coin-picture/")) {
      if (!env.COMMUNITY_COIN_SERVICE) {
        return new Response("unbound", { status: 404 });
      }
      const hash = url.pathname.slice("/coin-picture/".length);
      try {
        const reply = await env.COMMUNITY_COIN_SERVICE.fetch("https://coin.internal/v1/picture/" + hash);
        return new Response(await reply.arrayBuffer(), {
          status: reply.status,
          headers: { "content-type": reply.headers.get("content-type") || "application/octet-stream" },
        });
      } catch {
        return new Response("down", { status: 503 });
      }
    }
    return new Response("not_found", { status: 404 });
  },
};
`;

const UNUSED_WORKER = `
import { DurableObject } from "cloudflare:workers";
export class D1DatabaseObject extends DurableObject {}
export class R2BucketObject extends DurableObject {}
export class HandlerReadbackAudit extends DurableObject {}
export class BootAdmission extends DurableObject {}
export default { fetch() { return new Response(null, { status: 404 }); } };
`;

async function createWorkerdRig(
  t: TestContext,
  activities?: Record<string, unknown>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-proof-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = (...parts: string[]) => join(root, ...parts);
  const release = at("release");
  const secrets = at("secrets");
  const wizard = at("wizard");
  await mkdir(at("release", "assets"), { recursive: true });
  await mkdir(secrets, { mode: 0o700, recursive: true });
  await mkdir(wizard, { mode: 0o700, recursive: true });
  const stateRoots = Object.fromEntries(
    ["configuration", "database", "objects", "jobs", "scheduler", "readiness"].map(
      (role) => [role, at("state", role)],
    ),
  );
  for (const dir of Object.values(stateRoots)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const bundle = (
    output: string,
    input:
      | { entryPoints: string[] }
      | { stdin: { contents: string; resolveDir: string } },
  ) =>
    build({
      ...input,
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2024",
      external: ["cloudflare:workers", "node:*"],
      outfile: join(release, output),
      logLevel: "silent",
    });

  const readbackKeyFile = join(secrets, "readback.key");
  await Promise.all([
    bundle("queue.mjs", { entryPoints: ["deploy/linux/durable-queue-worker.ts"] }),
    bundle("maintenance.mjs", {
      entryPoints: ["deploy/linux/durable-maintenance-worker.ts"],
    }),
    bundle("application.mjs", {
      stdin: { contents: WORKER_SOURCE, resolveDir: process.cwd() },
    }),
    ...[
      "object-entry.worker.js",
      "database.worker.js",
      "bucket.worker.js",
      "assets.worker.mjs",
      "egress-policy.worker.mjs",
      "deny.worker.mjs",
      "selected-handler-observer.worker.mjs",
      "full-startup.worker.mjs",
    ].map((name) => writeFile(join(release, name), UNUSED_WORKER)),
    ...["shared.worker.js", "zod.worker.js"].map((name) =>
      writeFile(join(release, name), "export default {};"),
    ),
    writeFile(
      join(release, "full-gateway.worker.mjs"),
      "export default { fetch: (request, env) => env.APPLICATION.fetch(request) };",
    ),
    copyFile(require.resolve("workerd/workerd.capnp"), join(release, "workerd.capnp")),
    writeFile(join(release, "asset-index.json"), "{}"),
    writeFile(join(release, "probe.json"), "{}"),
    writeFile(readbackKeyFile, "0".repeat(64), { mode: 0o600 }),
    promisify(execFile)("openssl", [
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
      "/CN=coin-proof.test",
      "-keyout",
      at("key.pem"),
      "-out",
      at("cert.pem"),
    ]),
  ]);

  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer()
      .once("error", reject)
      .listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() =>
          typeof address === "object" && address
            ? resolve(address.port)
            : reject(Error("no_port")),
        );
      });
  });

  const graph: NativeGraph = {
    installationId: "coin-proof",
    durableScope: SCOPE,
    releaseRoot: release,
    schemaPath: join(release, "workerd.capnp"),
    stateRoots,
    socket: at("control.sock"),
    listenAddress: `127.0.0.1:${port}`,
    tls: { keyFile: at("key.pem"), certificateFile: at("cert.pem") },
    directoryRuntimeBinding: "{}",
    migrationPlanFile: at("plan.json"),
    probePlanFile: join(release, "probe.json"),
    readbackKeyFile,
    applicationBindings: activities
      ? [
          {
            name: "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON",
            text: JSON.stringify({
              schema: "pirate.community-private-practice/1",
              communityId: COMMUNITY_ID,
              installationId: "coin-proof",
              deploymentDigest: "0x" + "1".repeat(64),
              activities,
            }),
          },
        ]
      : [],
    actors: [],
    requiredRoles: [],
    allowedOrigins: [],
    secretBindings: [],
    queueConfiguration: {
      version: 1,
      scope: SCOPE,
      name: "jobs",
      batchSize: 10,
      maxAttempts: 3,
      leaseMs: 30_000,
      retryDelaySeconds: 60,
      defaultDelaySeconds: 0,
      maxEntries: 100,
      maxBytes: 1_000_000,
    },
    maintenanceConfiguration: {
      version: 1,
      scope: SCOPE,
      name: "recovery",
      intervalSeconds: 60,
      retryDelaySeconds: 60,
      leaseMs: 60_000,
    },
  };

  const ask = (path: string) =>
    new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
      httpsRequest(
        { host: "127.0.0.1", port, path, rejectUnauthorized: false },
        async (response) => {
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of response) chunks.push(chunk as Buffer);
            resolve({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks),
            });
          } catch (error) {
            reject(error);
          }
        },
      )
        .once("error", reject)
        .end();
    });

  let activeStop: (() => Promise<void>) | undefined;
  t.after(async () => {
    if (activeStop) await activeStop();
  });

  const startWorkerd = async (communityCoin: boolean) => {
    if (activeStop) {
      await activeStop();
      activeStop = undefined;
    }
    await rm(graph.socket, { force: true });
    const configPath = at(`serve-${communityCoin ? "coin" : "launch"}.capnp`);
    await writeFile(
      configPath,
      renderFullNativeConfig(
        graph,
        "serve",
        "c".repeat(64),
        undefined,
        graph.socket,
        false,
        false,
        false,
        false,
        undefined,
        stateRoots.configuration,
        communityCoin,
      ),
    );
    let output = "";
    const child = spawn(
      require.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
      ["serve", "--experimental", "--import-path", "/", configPath],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (bytes) => {
        output += bytes;
      });
    }
    const gone = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await gone;
    };
    activeStop = stop;
    for (const deadline = Date.now() + 20_000; ; ) {
      try {
        const res = await ask("/site-ok");
        assert.equal(res.status, 200);
        return { pid: child.pid!, stop };
      } catch (error) {
        assert.ok(
          child.exitCode === null && Date.now() < deadline,
          `${String(error)}\n${output}`,
        );
        await delay(50);
      }
    }
  };

  return {
    root,
    wizard,
    readbackKeyFile,
    configurationRoot: stateRoots.configuration!,
    graph,
    ask,
    startWorkerd,
  };
}

async function startRealCoinHost(options: {
  wizard: string;
  readbackKeyFile: string;
  configurationRoot?: string;
  maintenanceRoot?: string;
  chain: PretendChain;
  clock?: () => number;
  assertHeld?: () => Promise<void> | void;
  lazySocket?: boolean;
}) {
  let listener: Awaited<ReturnType<typeof listenCommunityCoin>> | null = null;
  const ensureSocket = async () => {
    if (listener) return;
    listener = await listenCommunityCoin(
      options.readbackKeyFile,
      service.dispatch,
    );
  };
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    ...(options.configurationRoot
      ? { configurationRoot: options.configurationRoot }
      : {}),
    ...(options.maintenanceRoot
      ? { maintenanceRoot: options.maintenanceRoot }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.assertHeld ? { assertHeld: options.assertHeld } : {}),
    resolveOwner: () => OWNER,
    getExistingStorage: () =>
      openExistingCoinStorage({
        wizardDirectory: options.wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    ensureStorage: () =>
      ensureCoinStorage({
        wizardDirectory: options.wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    openProgram: (storage, hooks) =>
      createCoinProgramAdapter(storage, {
        chain: options.chain as unknown as Chain,
        beforeSend: hooks.beforeSend,
        ...(hooks.shutdownSignal
          ? { shutdownSignal: hooks.shutdownSignal }
          : {}),
      }),
    ...(options.lazySocket ? { onStorageReady: ensureSocket } : {}),
  });
  await service.warmup();
  if (!options.lazySocket) {
    await ensureSocket();
  }
  const post = async (path: string, body: unknown) => {
    assert.ok(listener, "coin socket not bound");
    const res = await fetchCommunityCoinSocket(
      listener.socketPath,
      new Request(`https://coin.internal${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };
  return {
    service,
    get socketPath() {
      return listener?.socketPath ?? null;
    },
    post,
    async close() {
      service.beginShutdown();
      try {
        await listener?.close();
      } finally {
        await service.close();
      }
    },
  };
}

async function launchCoinViaOwner(
  host: Awaited<ReturnType<typeof startRealCoinHost>>,
  chain: PretendChain,
  coins = 50_000_000,
) {
  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: jpeg,
    dollars: 50,
    perDay: 1000,
    streak: true,
  };
  const kept = await host.service.owner.keep({ draft: wish });
  const prepared = await host.service.owner.prepareLaunch({
    wish: { ...wish, picture: kept.draft.picture },
  });
  chain.onChainSigner = kept.signerAddress;
  chain.held_.set(REWARDS_ADDR.toLowerCase(), coins);
  chain.launchedResult = {
    starter: prepared.starter,
    attempt: prepared.attempt,
    coin: COIN_ADDR,
    rewards: REWARDS_ADDR,
    name: wish.name,
    symbol: wish.symbol,
    at: EPOCH,
  };
  const confirmed = await host.service.owner.confirmLaunch();
  assert.equal(confirmed.live, true);
  assert.equal(confirmed.coin?.launchedAt, EPOCH);
  return { kept, prepared, confirmed };
}

async function startPretendChainRpc(t: TestContext, chain: PretendChain) {
  const server = createHttpServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const { method, args } = decodeRpcJson<{
        method: string;
        args: unknown[];
      }>(Buffer.concat(chunks).toString("utf8"));
      let result: unknown;
      switch (method) {
        case "__setLaunched": {
          const info = args[0] as {
            signer: Address;
            coins: number;
            launched: Launched;
          };
          chain.onChainSigner = info.signer;
          chain.held_.set(info.launched.rewards.toLowerCase(), info.coins);
          chain.launchedResult = info.launched;
          result = true;
          break;
        }
        case "read.getBalance":
          result = await chain.read.getBalance(args[0] as { address: Address });
          break;
        case "read.getGasPrice":
          result = await chain.read.getGasPrice();
          break;
        case "read.readContract":
          result = await chain.read.readContract(
            args[0] as { address: Address; functionName: string },
          );
          break;
        case "read.getContractEvents":
          result = await chain.read.getContractEvents(
            args[0] as {
              address: Address;
              args?: { from?: Address; to?: Address };
              fromBlock?: bigint;
            },
          );
          break;
        case "block":
          result = await chain.block();
          break;
        case "nextBlock":
          await chain.nextBlock();
          result = null;
          break;
        case "time":
          result = await chain.time();
          break;
        case "held":
          result = await chain.held(args[0] as Address, args[1] as Address);
          break;
        case "worth":
          result = await chain.worth(args[0] as Address, args[1] as number);
          break;
        case "ethWorth":
          result = await chain.ethWorth(args[0] as bigint);
          break;
        case "funds":
          result = await chain.funds(args[0] as Address, args[1] as number);
          break;
        case "estimate":
          result = await chain.estimate(args[0] as number);
          break;
        case "launch":
          result = await chain.launch(
            args[0] as { attempt: Hex; starters?: Address[]; dollars: number },
          );
          break;
        case "launched":
          result = await chain.launched(args[0] as Address, args[1] as Hex);
          break;
        case "addMore":
          result = await chain.addMore(
            args[0] as Address,
            args[1] as Launched,
            args[2] as number,
          );
          break;
        case "dailyCeiling":
          result = await chain.dailyCeiling();
          break;
        case "leftToday":
          result = await chain.leftToday();
          break;
        case "look":
          result = await chain.look(
            args[0] as Address,
            args[1] as Address,
            args[2] as Hex[],
            args[3] as bigint | undefined,
          );
          break;
        case "paid":
          result = await chain.paid(
            args[0] as Address,
            args[1] as Hex,
            args[2] as bigint | undefined,
          );
          break;
        case "deliver":
          await chain.deliver(null, args[0] as Address, args[1] as Send);
          result = null;
          break;
        case "collect":
          result = await chain.collect();
          break;
        default:
          throw new Error(`unknown_rpc_${method}`);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(encodeRpcJson({ ok: true, result }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        encodeRpcJson({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return `http://127.0.0.1:${addr.port}/rpc`;
}

async function spawnCoinServiceChild(
  t: TestContext,
  config: CoinChildConfig,
) {
  const scriptPath = new URL(
    "./fixtures/community-coin-service-child.ts",
    import.meta.url,
  ).pathname;
  const child = spawn(
    process.execPath,
    [scriptPath, JSON.stringify(config)],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", (code) => resolve(code)),
  );
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 5000);
      await exited;
      clearTimeout(timer);
    }
  };
  t.after(stop);

  const ready = await new Promise<{ pid: number; socketPath: string }>(
    (resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`child_start_timeout\n${stderr}`)),
        20_000,
      );
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        const nl = stdout.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(deadline);
          try {
            const parsed = JSON.parse(stdout.slice(0, nl)) as {
              ready?: boolean;
              pid: number;
              socketPath: string;
            };
            if (!parsed.ready) reject(new Error(`child_not_ready\n${stdout}`));
            else resolve({ pid: parsed.pid, socketPath: parsed.socketPath });
          } catch (error) {
            reject(error);
          }
        }
      });
      child.once("exit", (code) => {
        clearTimeout(deadline);
        reject(new Error(`child_exited_${code}\n${stderr}`));
      });
    },
  );

  const post = async (path: string, body: unknown) => {
    const res = await fetchCommunityCoinSocket(
      ready.socketPath,
      new Request(`https://coin.internal${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
    };
  };

  return { pid: ready.pid, socketPath: ready.socketPath, post, stop };
}

/** Takes a consistent live backup copy of network.json, signer.hex, and
 * coin.sqlite via VACUUM INTO while the primary process stays open and active. */
async function snapshotLiveCoinBackup(
  sourceWizard: string,
  targetWizard: string,
) {
  await mkdir(coinNetworkDir(targetWizard, "test"), {
    recursive: true,
    mode: 0o700,
  });
  await chmod(coinRootPath(targetWizard), 0o700);
  await chmod(coinNetworkDir(targetWizard, "test"), 0o700);
  await copyFile(coinNetworkPath(sourceWizard), coinNetworkPath(targetWizard));
  await chmod(coinNetworkPath(targetWizard), 0o600);
  await copyFile(
    coinKeyPath(sourceWizard, "test"),
    coinKeyPath(targetWizard, "test"),
  );
  await chmod(coinKeyPath(targetWizard, "test"), 0o600);
  const targetDb = coinDbPath(targetWizard, "test");
  const reader = new DatabaseSync(coinDbPath(sourceWizard, "test"));
  try {
    reader.exec("pragma busy_timeout = 5000;");
    reader.exec(`VACUUM INTO '${targetDb.replace(/'/g, "''")}'`);
  } finally {
    reader.close();
  }
  await chmod(targetDb, 0o600);
}

test(
  "part 1 proofs: cold start (Dance alone), update from launch version, rollback preserving files, reconnect after downtime, and site without coin unchanged",
  { timeout: 90_000 },
  async (t) => {
    // A site without eligible activities has no coin binding and behaves identically.
    const noActivity = await createWorkerdRig(t);
    assert.equal(web2GraphHasCoinActivities(noActivity.graph), false);
    await noActivity.startWorkerd(web2GraphHasCoinActivities(noActivity.graph));
    const plainOk = await noActivity.ask("/site-ok");
    assert.deepEqual(JSON.parse(plainOk.body.toString()), {
      siteOk: true,
      hasCoinBinding: false,
    });
    await assert.rejects(() => lstat(coinRootPath(noActivity.wizard)), {
      code: "ENOENT",
    });

    // Dance alone is eligible; signed graph digest never changes across launch,
    // update, and rollback.
    const rig = await createWorkerdRig(t, {
      study: null,
      karaoke: null,
      dance: { kind: "private-v2", policyHash: "0x" + "2".repeat(64) },
    });
    const signedGraphDigest = canonicalDigest(rig.graph);
    assert.equal(web2GraphHasCoinActivities(rig.graph), true);

    // Proof 2a: launch version has no coin service binding.
    await rig.startWorkerd(false);
    assert.deepEqual(JSON.parse((await rig.ask("/site-ok")).body.toString()), {
      siteOk: true,
      hasCoinBinding: false,
    });
    assert.deepEqual(
      JSON.parse((await rig.ask("/coin-status")).body.toString()),
      { bound: false },
    );

    // Proof 1 & 2b: cold start / update from launch version while the control
    // service is stopped (socket absent). Signed graph stays identical.
    assert.equal(canonicalDigest(rig.graph), signedGraphDigest);
    const updatedProc = await rig.startWorkerd(
      web2GraphHasCoinActivities(rig.graph),
    );
    assert.deepEqual(JSON.parse((await rig.ask("/site-ok")).body.toString()), {
      siteOk: true,
      hasCoinBinding: true,
    });
    assert.equal((await rig.ask("/coin-status")).status, 503);

    const chain = new PretendChain();
    let host: Awaited<ReturnType<typeof startRealCoinHost>> | undefined =
      await startRealCoinHost({
        wizard: rig.wizard,
        readbackKeyFile: rig.readbackKeyFile,
        configurationRoot: rig.configurationRoot,
        chain,
      });
    t.after(async () => {
      if (host) await host.close();
    });

    // Without a coin on disk, the socket is already bound on an eligible site
    // so the site gets live: false / 409 coin_not_live (distinct from 503 down),
    // while zero coin files or keys are created on disk.
    assert.ok(host.socketPath);
    const beforeSetup = await rig.ask("/coin-status");
    assert.equal(beforeSetup.status, 200);
    assert.deepEqual(JSON.parse(beforeSetup.body.toString()), {
      bound: true,
      status: 200,
      body: { live: false, network: "test", chainId: TEST_CHAIN_ID },
    });
    const noCoinCompletion = await host.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      activity: "study",
      source: "before-setup-1",
      at: dayAt(0),
    });
    assert.equal(noCoinCompletion.status, 409);
    assert.equal(noCoinCompletion.body.error, "coin_not_live");
    await assert.rejects(() => lstat(coinRootPath(rig.wizard)), {
      code: "ENOENT",
    });

    // Save draft and validated JPEG picture via owner port: storage materializes
    // lazily and workerd keeps using the same socket without restart.
    const kept = await host.service.owner.keep({
      draft: {
        name: "Harbor Lights",
        symbol: "HARBOR",
        picture: jpeg,
        dollars: 50,
        perDay: 1000,
        streak: true,
      },
    });
    const pictureHash = kept.draft.picture;
    assert.match(pictureHash, /^[0-9a-f]{64}$/);
    const originalSigner = kept.signerAddress;
    assert.ok(host.socketPath);
    const connected = await rig.ask("/coin-status");
    assert.equal(connected.status, 200);
    assert.deepEqual(JSON.parse(connected.body.toString()), {
      bound: true,
      status: 200,
      body: { live: false, network: "test", chainId: TEST_CHAIN_ID },
    });

    // Proof 4: stop coin service while workerd keeps running (same PID), then
    // restart coin service and verify workerd reconnects on the next request.
    await host.close();
    host = undefined;
    assert.deepEqual(JSON.parse((await rig.ask("/site-ok")).body.toString()), {
      siteOk: true,
      hasCoinBinding: true,
    });
    assert.equal((await rig.ask("/coin-status")).status, 503);

    host = await startRealCoinHost({
      wizard: rig.wizard,
      readbackKeyFile: rig.readbackKeyFile,
      configurationRoot: rig.configurationRoot,
      chain,
    });
    const reconnected = await rig.ask("/coin-status");
    assert.equal(reconnected.status, 200);
    const picReply = await rig.ask(`/coin-picture/${pictureHash}`);
    assert.equal(picReply.status, 200);
    assert.equal(
      createHash("sha256").update(picReply.body).digest("hex"),
      pictureHash,
    );
    assert.ok(updatedProc.pid > 0);

    // Proof 3: rollback to launch version leaves coin files completely untouched,
    // and updating forward again recovers the exact signer, draft, and picture.
    await host.close();
    host = undefined;
    const keyShaBefore = await sha256File(coinKeyPath(rig.wizard, "test"));
    const dbShaBefore = await sha256File(coinDbPath(rig.wizard, "test"));
    const netShaBefore = await sha256File(coinNetworkPath(rig.wizard));

    await rig.startWorkerd(false);
    assert.deepEqual(JSON.parse((await rig.ask("/site-ok")).body.toString()), {
      siteOk: true,
      hasCoinBinding: false,
    });
    assert.equal(await sha256File(coinKeyPath(rig.wizard, "test")), keyShaBefore);
    assert.equal(await sha256File(coinDbPath(rig.wizard, "test")), dbShaBefore);
    assert.equal(await sha256File(coinNetworkPath(rig.wizard)), netShaBefore);

    await rig.startWorkerd(web2GraphHasCoinActivities(rig.graph));
    host = await startRealCoinHost({
      wizard: rig.wizard,
      readbackKeyFile: rig.readbackKeyFile,
      configurationRoot: rig.configurationRoot,
      chain,
    });
    const afterUpdate = await host.service.owner.read();
    assert.equal(afterUpdate.signerAddress, originalSigner);
    assert.equal(afterUpdate.draft?.symbol, "HARBOR");
    assert.equal(afterUpdate.draft?.picture, pictureHash);
    const picAgain = await rig.ask(`/coin-picture/${pictureHash}`);
    assert.equal(picAgain.status, 200);
  },
);

test("service invariants: timestamp bounds, pause and upgrade-hold scope, member/view without localBalance, transfers/outcome, and non-blocking delivery/run", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-inv-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const configDir = join(root, "plans");
  const secretsDir = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(configDir, { mode: 0o700 });
  await mkdir(secretsDir, { mode: 0o700 });
  const readbackKey = join(secretsDir, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const now = dayAt(2, 500);
  const chain = new PretendChain();
  chain.clock = now;
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    configurationRoot: configDir,
    chain,
    clock: () => now,
  });
  let finishSweep: (() => void) | undefined;
  t.after(async () => {
    finishSweep?.();
    await host.close();
  });

  // Before launch, owner.keep saves draft locally with funds: null when RPC is down,
  // and owner.skip saves partial input separately without overwriting the draft.
  chain.rpcFails = true;
  const keptOffline = await host.service.owner.keep({
    draft: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  assert.equal(keptOffline.draft.symbol, "HARBOR");
  assert.equal(keptOffline.funds, null);
  const skipped = await host.service.owner.skip({
    input: { name: "Half Typed" },
  });
  assert.equal(skipped.stepSkipped, true);
  assert.equal((await host.service.owner.read()).draft?.symbol, "HARBOR");
  assert.deepEqual((await host.service.owner.read()).skippedInput, {
    name: "Half Typed",
  });
  chain.rpcFails = false;

  await launchCoinViaOwner(host, chain);

  // Member identity must be the lowercase sign-in address (never account_id or uppercase).
  for (const badMember of [
    "00000000-0000-4000-8000-000000000001",
    "0x" + "AB".repeat(20),
    "0x" + "00".repeat(20),
    "",
  ]) {
    const rComp = await host.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: badMember,
      activity: "study",
      source: `bad:${badMember}`,
      at: dayAt(0),
    });
    assert.equal(rComp.status, 400);
    assert.equal(rComp.body.error, "member_invalid");
    const rPalm = await host.post("/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member: badMember,
      wallet: MEMBER_WALLET,
      subjectHash: SUBJECT_A,
    });
    assert.equal(rPalm.status, 400);
    assert.equal(rPalm.body.error, "member_invalid");
    const rView = await host.post("/v1/member/view", {
      communityId: COMMUNITY_ID,
      member: badMember,
      wallet: MEMBER_WALLET,
    });
    assert.equal(rView.status, 400);
    assert.equal(rView.body.error, "member_invalid");
  }

  const palm = await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });
  assert.equal(palm.status, 200);
  // Repeat scan by same member with same wallet is a no-op (even different palm hash).
  const palmRepeat = await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_B,
  });
  assert.equal(palmRepeat.status, 200);

  // Earn 1000 coins on day 0.
  const earned = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "study:day0",
    at: dayAt(0),
  });
  assert.equal(earned.status, 200);
  assert.equal(earned.body.coins, 1000);
  assert.deepEqual(earned.body.week, [
    true,
    false,
    false,
    false,
    false,
    false,
    false,
  ]);

  // A second activity on an already-earned day remembers its source too so
  // reusing it for another member or day fails with 409 source_reused.
  const secondSameDay = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "karaoke",
    source: "karaoke:day0-second",
    at: dayAt(0, 200),
  });
  assert.equal(secondSameDay.status, 200);
  assert.equal(secondSameDay.body.first, false);
  const reusedOtherMember = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    activity: "karaoke",
    source: "karaoke:day0-second",
    at: dayAt(0, 200),
  });
  assert.equal(reusedOtherMember.status, 409);
  assert.equal(reusedOtherMember.body.error, "source_reused");
  const reusedOtherDay = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "karaoke",
    source: "karaoke:day0-second",
    at: dayAt(1),
  });
  // Program 76df59d: retrying the same source for the same member on another
  // day (e.g. after a corrected clock around 17:00 UTC) returns 200 and keeps
  // the original day instead of returning source_reused or earning a second day.
  assert.equal(reusedOtherDay.status, 200);
  assert.equal(reusedOtherDay.body.day, 0);
  assert.equal(reusedOtherDay.body.first, false);

  // 1. Millisecond timestamp and >10m future timestamp refused with timestamp_invalid.
  for (const badAt of [now * 1000, now + 601, 0, -5, 1.5]) {
    const r = await host.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      activity: "study",
      source: `study:${badAt}`,
      at: badAt,
    });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "timestamp_invalid");
  }

  // 2. Delivery pause and upgrade hold stop deliveries only — never moving
  // already-held wallet coins or USDm/ETH!
  await host.service.owner.setDeliveryPaused({ paused: true });
  await writeFile(
    join(configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );

  for (const token of ["usdm", "eth"] as const) {
    const r = await host.post("/v1/send/prepare", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      token,
      to: RECIPIENT,
      amount: 1,
    });
    assert.equal(r.status, 200, `${token} send must not be blocked`);
    assert.equal(r.body.since, String(chain.now));
  }

  const blockedSend = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    token: "coin",
    to: RECIPIENT,
    amount: 1000,
  });
  assert.equal(blockedSend.status, 503);
  assert.equal(blockedSend.body.error, "coin_delivery_paused");
  assert.equal(chain.deliverCount, 0);

  await host.service.owner.setDeliveryPaused({ paused: false });
  const heldByUpgrade = await host.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    minCoins: 1000,
  });
  assert.equal(heldByUpgrade.status, 503);
  assert.equal(heldByUpgrade.body.error, "coin_delivery_held");

  // When wallet ALREADY holds enough coins on-chain, send and swap succeed even
  // while upgrade hold is active — zero delivery triggered!
  chain.held_.set(MEMBER_WALLET.toLowerCase(), 20_000);
  const walletSend = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    token: "coin",
    to: RECIPIENT,
    amount: 15_000,
  });
  assert.equal(walletSend.status, 200);
  const walletSwap = await host.post("/v1/swap/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    coins: 15_000,
    shownDollars: 0.15,
  });
  assert.equal(walletSwap.status, 200);
  assert.equal(chain.deliverCount, 0);

  // Transfers and outcome read on-chain Transfer events cleanly.
  const txHash = ("0x" + "ef".repeat(32)) as Hex;
  chain.transferLogs.push({
    address: COIN_ADDR,
    transactionHash: txHash,
    blockNumber: chain.now,
    args: { from: MEMBER_WALLET, to: RECIPIENT, value: 15_000n * E18 },
  });
  const transfers = await host.post("/v1/member/transfers", {
    communityId: COMMUNITY_ID,
    wallet: MEMBER_WALLET,
  });
  assert.equal(transfers.status, 200);
  assert.deepEqual(transfers.body.transfers, [
    {
      txHash,
      blockNumber: String(chain.now),
      to: RECIPIENT,
      coins: 15_000,
    },
  ]);
  const outcome = await host.post("/v1/member/outcome", {
    communityId: COMMUNITY_ID,
    wallet: MEMBER_WALLET,
    token: "coin",
    to: RECIPIENT,
    amount: 15_000,
    since: String(chain.now),
  });
  assert.equal(outcome.status, 200);
  assert.deepEqual(outcome.body, { status: "confirmed", txHash });

  // 3. Partial degradation: RPC failure still returns local data in member/view
  // (with NO localBalance field) while chain-dependent fields degrade to null.
  chain.rpcFails = true;
  const localView = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(localView.status, 200);
  assert.equal(localView.body.live, true);
  assert.equal(localView.body.hasEarned, true);
  assert.equal("localBalance" in localView.body, false);
  assert.equal(localView.body.coins, null);
  assert.equal(localView.body.ready, null);
  chain.rpcFails = false;

  // 4. delivery/run rejects `force` on the site socket and answers immediately
  // without waiting for a slow deliverAll() sweep.
  const withForce = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
    force: true,
  });
  assert.equal(withForce.status, 400);

  await unlink(join(configDir, UPGRADE_JOURNAL));
  let markSweepEntered: (() => void) | undefined;
  const sweepEntered = new Promise<void>((resolve) => {
    markSweepEntered = resolve;
  });
  chain.deliverHook = async (s) => {
    markSweepEntered?.();
    await new Promise<void>((resolve) => {
      finishSweep = resolve;
    });
    chain.pay(s.id, s.to, s.coins);
  };
  const started = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.started, true);
  assert.equal(started.body.running, true);
  await sweepEntered;
  const second = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.started, false);
  assert.equal(second.body.running, true);
  finishSweep!();
});

test("service restart settles an in-flight open payment before paying again (arrived and never-sent cases)", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-restart-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  chain.clock = dayAt(3);

  // Instance 1: launch coin, earn day 0 (1000), scan palm, and crash right
  // after the delivery lands on chain (leaving send n=0 in state='open').
  const host1 = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(3),
  });
  t.after(() => host1.close());
  await launchCoinViaOwner(host1, chain);
  await host1.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "s-day0",
    at: dayAt(0),
  });
  await host1.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });

  // Case A: tx lands on chain, then connection drops before service finishes.
  chain.deliverHook = async (s) => {
    chain.pay(s.id, s.to, s.coins);
    throw new Error("HTTP request failed: connection reset");
  };
  const dropped = await host1.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(dropped.status, 503);
  await host1.close();

  const dbAfterCrash1 = new DatabaseSync(coinDbPath(wizard, "test"), {
    readOnly: true,
  });
  const openRows1 = dbAfterCrash1
    .prepare("select id, n, coins, state from sends order by n")
    .all() as unknown as Array<{ id: Hex; n: number; coins: number; state: string }>;
  dbAfterCrash1.close();
  assert.equal(openRows1.length, 1);
  assert.equal(openRows1[0]!.state, "open");
  assert.equal(openRows1[0]!.n, 0);
  const id0 = openRows1[0]!.id;
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 1000);

  // Advance chain past finality depth and restart Instance 2 on same DB + key.
  chain.now += 20n;
  chain.deliverHook = null;
  const host2 = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(3),
  });
  t.after(() => host2.close());
  // Earn day 1 (1100) and deliver: Instance 2 must settle id0 first and send
  // ONLY day 1 under n=1, never paying id0 twice.
  await host2.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "s-day1",
    at: dayAt(1),
  });
  const delivered2 = await host2.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(delivered2.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);
  assert.equal(chain.paid_.size, 2);

  // Case B: settle id1, earn day 2 (1200), delivery persists n=2 as open and
  // fails BEFORE reaching the chain. Restart Instance 3 and verify it reuses
  // the exact same deterministic id2 without creating a duplicate send row.
  chain.now += 20n;
  await host2.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "s-day2",
    at: dayAt(2),
  });
  chain.deliverHook = async () => {
    throw new Error("HTTP request failed: timed out");
  };
  const failedBeforeChain = await host2.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(failedBeforeChain.status, 503);
  await host2.close();

  const dbAfterCrash2 = new DatabaseSync(coinDbPath(wizard, "test"), {
    readOnly: true,
  });
  const rows2 = dbAfterCrash2
    .prepare("select id, n, coins, state from sends order by n")
    .all() as unknown as Array<{ id: Hex; n: number; coins: number; state: string }>;
  dbAfterCrash2.close();
  assert.equal(rows2.length, 3);
  assert.equal(rows2[0]!.id, id0);
  assert.equal(rows2[0]!.state, "done");
  assert.equal(rows2[2]!.n, 2);
  assert.equal(rows2[2]!.state, "open");
  const id2 = rows2[2]!.id;
  assert.equal(chain.paid_.has(id2), false);

  chain.now += 20n;
  chain.deliverHook = null;
  const host3 = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(3),
  });
  t.after(() => host3.close());
  const delivered3 = await host3.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(delivered3.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 3300);
  assert.equal(chain.paid_.has(id2), true);
  assert.equal(chain.paid_.size, 3);
});

test("service return from an old backup holds payments and balances while offline and reconciles automatically via catchUp()", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-return-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryWizard = join(root, "primary");
  const restoredWizard = join(root, "restored");
  const primarySecrets = join(root, "primary-secrets");
  const restoredSecrets = join(root, "restored-secrets");
  for (const d of [
    primaryWizard,
    restoredWizard,
    primarySecrets,
    restoredSecrets,
  ]) {
    await mkdir(d, { mode: 0o700 });
  }
  const primaryKey = join(primarySecrets, "readback.key");
  const restoredKey = join(restoredSecrets, "readback.key");
  await writeFile(primaryKey, "0".repeat(64), { mode: 0o600 });
  await writeFile(restoredKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  chain.clock = dayAt(2);

  // Start primary server, launch coin, member earns day 0 and scans palm.
  const primary1 = await startRealCoinHost({
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => primary1.close());
  await launchCoinViaOwner(primary1, chain);
  await primary1.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "r-day0",
    at: dayAt(0),
  });
  await primary1.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });
  await primary1.close();

  // Take a clean backup copy (same signer.hex + old coin.sqlite with 0 sends).
  await mkdir(coinNetworkDir(restoredWizard, "test"), {
    recursive: true,
    mode: 0o700,
  });
  await chmod(coinRootPath(restoredWizard), 0o700);
  await chmod(coinNetworkDir(restoredWizard, "test"), 0o700);
  await copyFile(
    coinNetworkPath(primaryWizard),
    coinNetworkPath(restoredWizard),
  );
  await chmod(coinNetworkPath(restoredWizard), 0o600);
  await copyFile(
    coinKeyPath(primaryWizard, "test"),
    coinKeyPath(restoredWizard, "test"),
  );
  await chmod(coinKeyPath(restoredWizard, "test"), 0o600);
  await copyFile(
    coinDbPath(primaryWizard, "test"),
    coinDbPath(restoredWizard, "test"),
  );
  await chmod(coinDbPath(restoredWizard, "test"), 0o600);

  // Old server keeps running and stays open while the returned server starts.
  const primary2 = await startRealCoinHost({
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => primary2.close());
  await primary2.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "r-day1",
    at: dayAt(1),
  });
  const paidByOld = await primary2.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(paidByOld.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);

  // Now start the returned server from the old backup while the chain does NOT
  // answer and primary2 stays running: it must pay nothing, tell no balance,
  // and not count delivery/run done.
  chain.rpcFails = true;
  const returned = await startRealCoinHost({
    wizard: restoredWizard,
    readbackKeyFile: restoredKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => returned.close());

  const offlineView = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(offlineView.status, 200);
  assert.equal("localBalance" in offlineView.body, false);
  assert.equal(offlineView.body.coins, null);
  assert.equal(offlineView.body.ready, null);

  const offlineDeliver = await returned.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(offlineDeliver.status, 503);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);

  const offlineRun = await returned.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(offlineRun.status, 200);
  await delay(50);
  assert.equal((await returned.service.owner.read()).lastDelivery, null);

  // Once the chain answers, comparison takes over the 2100-coin send automatically
  // (no owner release action) and never pays twice.
  chain.rpcFails = false;
  const onlineView = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(onlineView.status, 200);
  assert.equal(onlineView.body.coins, 2100);

  const onlineDeliver = await returned.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(onlineDeliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);
  assert.equal(chain.paid_.size, 1);
});

test("bootstrap failure isolation: missing key degrades cleanly without blocking host startup", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-degrade-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "test-key",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const policyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "1".repeat(64),
    bootstrapSourceDigest: "0x" + "2".repeat(64),
    installationId: "inst-degrade",
    generation: 1,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_900_000_000_000,
    origin: "https://community.example",
    hostFingerprint: "fp-test",
    graph: {
      installationId: "inst-degrade",
      durableScope: SCOPE,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        database: "/var/lib/pirate/db",
        objects: "/var/lib/pirate/objects",
        jobs: "/var/lib/pirate/jobs",
        scheduler: "/var/lib/pirate/scheduler",
        readiness: "/var/lib/pirate/readiness",
      },
      socket: "/run/pirate/startup.sock",
      applicationBindings: [],
      actors: [],
      requiredRoles: [],
      queueConfiguration: { scope: SCOPE },
      maintenanceConfiguration: { scope: SCOPE },
      allowedOrigins: [],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe.json",
      readbackKeyFile: readbackKey,
    },
    target: {
      schema: "pirate.linux-installed-target/1",
      installationId: "inst-degrade",
      stateRoot: root,
      containers: [],
    } as unknown as Web2RuntimeBindingPolicy["target"],
    ingress: {} as Web2RuntimeBindingPolicy["ingress"],
    currentAdmissionFile: join(root, "admission.json"),
    bindingDirectory: root,
    privatePractice: { dance: {} as never } as never,
    nativeRuntimeDirectory: root,
  };
  const signedPolicy = signRecord(
    policyBody,
    trust,
    privateKey.export({ format: "der", type: "pkcs8" }),
  );

  // Create storage then delete the key to simulate lost key custody.
  const created = await ensureCoinStorage({
    wizardDirectory: wizard,
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  });
  created.close();
  await unlink(coinKeyPath(wizard, "test"));

  const opened = await openInstalledCommunityCoinOrDegrade(
    wizard,
    {
      policy: signedPolicy,
      trust,
      lease: {
        installationId: "inst-degrade",
        assertHeld: async () => {},
      } as never,
    },
    {
      communityId: COMMUNITY_ID,
    },
  );
  assert.equal(opened.degraded, true);
  assert.equal(opened.error, "coin_key_missing");
  assert.equal(opened.socketPath, null);
  const view = await opened.owner.read();
  assert.equal(view.available, false);
  assert.equal(view.error, "coin_key_missing");
  await assert.rejects(
    () =>
      opened.owner.prepareLaunch({
        wish: {
          name: "Harbor",
          symbol: "HARBOR",
          picture: "",
          dollars: 50,
          perDay: 1000,
          streak: true,
        },
      }),
    /coin_key_missing/,
  );
  await opened.close();
});

test("an eligible site without a coin always binds the socket, answers coin_not_live without files/key/chain client, and answers 503 on broken disk state", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-lazy-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "lazy-key",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const policyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "1".repeat(64),
    bootstrapSourceDigest: "0x" + "2".repeat(64),
    installationId: "inst-lazy",
    generation: 1,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_900_000_000_000,
    origin: "https://community.example",
    hostFingerprint: "fp-lazy",
    graph: {
      installationId: "inst-lazy",
      durableScope: SCOPE,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        database: "/var/lib/pirate/db",
        objects: "/var/lib/pirate/objects",
        jobs: "/var/lib/pirate/jobs",
        scheduler: "/var/lib/pirate/scheduler",
        readiness: "/var/lib/pirate/readiness",
      },
      socket: "/run/pirate/startup.sock",
      applicationBindings: [],
      actors: [],
      requiredRoles: [],
      queueConfiguration: { scope: SCOPE },
      maintenanceConfiguration: { scope: SCOPE },
      allowedOrigins: [],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe.json",
      readbackKeyFile: readbackKey,
    },
    target: {
      schema: "pirate.linux-installed-target/1",
      installationId: "inst-lazy",
      stateRoot: root,
      containers: [],
    } as unknown as Web2RuntimeBindingPolicy["target"],
    ingress: {} as Web2RuntimeBindingPolicy["ingress"],
    currentAdmissionFile: join(root, "admission.json"),
    bindingDirectory: root,
    privatePractice: { dance: {} as never } as never,
    nativeRuntimeDirectory: root,
  };
  const signedPolicy = signRecord(
    policyBody,
    trust,
    privateKey.export({ format: "der", type: "pkcs8" }),
  );

  let chainConstructed = 0;
  const pretend = new PretendChain();
  const opened = await openInstalledCommunityCoin(
    wizard,
    {
      policy: signedPolicy,
      trust,
      lease: {
        installationId: "inst-lazy",
        assertHeld: async () => {},
      } as never,
    },
    {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => {
        chainConstructed++;
        return pretend as unknown as Chain;
      },
    },
  );
  t.after(() => opened.close());

  // Eligible site with no coin on disk: socket is always bound, while zero coin
  // files, zero key, and zero chain client are created.
  assert.equal(chainConstructed, 0);
  assert.equal(opened.socketPath, communityCoinSocket(readbackKey));
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  // Status says live: false; completions return final 409 coin_not_live.
  const statusBefore = await fetchCommunityCoinSocket(
    opened.socketPath!,
    new Request("https://coin.internal/v1/status", { method: "GET" }),
  );
  assert.equal(statusBefore.status, 200);
  assert.deepEqual(await statusBefore.json(), {
    live: false,
    network: "test",
    chainId: TEST_CHAIN_ID,
  });
  const completionBefore = await fetchCommunityCoinSocket(
    opened.socketPath!,
    new Request("https://coin.internal/v1/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "study",
        source: "no-coin-receipt-1",
        at: dayAt(0),
      }),
    }),
  );
  assert.equal(completionBefore.status, 409);
  assert.deepEqual(await completionBefore.json(), { error: "coin_not_live" });

  // Without a coin, ETH and USDm prepare/outcome also answer 409 coin_not_live
  // before any chain client is created.
  for (const token of ["eth", "usdm"] as const) {
    const prepRes = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/send/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          wallet: MEMBER_WALLET,
          token,
          to: RECIPIENT,
          amount: "0.1",
        }),
      }),
    );
    assert.equal(prepRes.status, 409);
    assert.deepEqual(await prepRes.json(), { error: "coin_not_live" });
    const outRes = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/member/outcome", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          wallet: MEMBER_WALLET,
          token,
          to: RECIPIENT,
          amount: "0.1",
          since: "1",
          ...(token === "eth" ? { priorEthWei: "1000000000000000000" } : {}),
        }),
      }),
    );
    assert.equal(outRes.status, 409);
    assert.deepEqual(await outRes.json(), { error: "coin_not_live" });
  }

  const initialRead = await opened.owner.read();
  assert.equal(initialRead.status, "not-set-up");
  assert.equal(chainConstructed, 0);
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  // If state on disk exists but cannot be opened (missing key), answers are
  // 503 — never 409 coin_not_live.
  await mkdir(coinNetworkDir(wizard, "test"), { recursive: true, mode: 0o700 });
  await chmod(coinRootPath(wizard), 0o700);
  await chmod(coinNetworkDir(wizard, "test"), 0o700);
  const brokenCompletion = await fetchCommunityCoinSocket(
    opened.socketPath!,
    new Request("https://coin.internal/v1/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "study",
        source: "broken-state-receipt-1",
        at: dayAt(0),
      }),
    }),
  );
  assert.equal(brokenCompletion.status, 503);
  assert.deepEqual(await brokenCompletion.json(), {
    error: "coin_key_missing",
  });
  const brokenStatus = await fetchCommunityCoinSocket(
    opened.socketPath!,
    new Request("https://coin.internal/v1/status", { method: "GET" }),
  );
  assert.equal(brokenStatus.status, 503);
  assert.deepEqual(await brokenStatus.json(), { error: "coin_key_missing" });
  await rm(coinRootPath(wizard), { recursive: true, force: true });

  // Initializing coin state lazily creates storage and constructs the chain client.
  const kept = await opened.owner.keep({
    draft: {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    },
  });
  assert.equal(kept.draft.symbol, "HARBOR");
  assert.equal(chainConstructed, 1);
  assert.equal(opened.socketPath, communityCoinSocket(readbackKey));
  const statusRes = await fetchCommunityCoinSocket(
    opened.socketPath!,
    new Request("https://coin.internal/v1/status", { method: "GET" }),
  );
  assert.equal(statusRes.status, 200);
});

test("stop, pause, upgrade hold, and lease loss mid-sweep end right after the in-flight payment", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-sweep-stop-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const configDir = join(root, "plans");
  const secrets = join(root, "secrets");
  for (const d of [wizard, configDir, secrets]) await mkdir(d, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const w1 = ("0x" + "31".repeat(20)) as Address;
  const w2 = ("0x" + "32".repeat(20)) as Address;
  const w3 = ("0x" + "33".repeat(20)) as Address;
  const s1 = ("0x" + "d1".repeat(32)) as Hex;
  const s2 = ("0x" + "d2".repeat(32)) as Hex;
  const s3 = ("0x" + "d3".repeat(32)) as Hex;

  const chain = new PretendChain();
  let now = dayAt(2);
  chain.clock = now;
  let leaseHeld = true;
  let leaseRejectCount = 0;
  const assertHeld = () => {
    if (!leaseHeld) {
      leaseRejectCount++;
      throw new Error("operation_lease_lost");
    }
  };

  // Sub-case A: shutdown mid-sweep finishes only m1's in-flight payment,
  // leaves m1 open on disk without paying m2/m3, and settles m1 on restart.
  const host1 = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    configurationRoot: configDir,
    chain,
    clock: () => now,
    assertHeld,
  });
  t.after(() => host1.close());
  await launchCoinViaOwner(host1, chain);
  for (const [m, w, s] of [
    [MEMBER_1, w1, s1],
    [MEMBER_2, w2, s2],
    [MEMBER_3, w3, s3],
  ] as const) {
    await host1.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: m,
      activity: "study",
      source: `d0:${m}`,
      at: dayAt(0),
    });
    await host1.post("/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member: m,
      wallet: w,
      subjectHash: s,
    });
  }

  let notifyInFlight: (() => void) | undefined;
  const inFlight = new Promise<void>((r) => {
    notifyInFlight = r;
  });
  let releaseInFlight: (() => void) | undefined;
  chain.deliverHook = async (send) => {
    notifyInFlight?.();
    await new Promise<void>((r) => {
      releaseInFlight = r;
    });
    chain.pay(send.id, send.to, send.coins);
  };

  const started = await host1.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.started, true);
  await inFlight;

  const closing = host1.close();
  releaseInFlight!();
  await closing;

  assert.equal(chain.deliverCount, 1);
  assert.equal(chain.held_.get(w1.toLowerCase()), 1000);
  assert.equal(chain.held_.get(w2.toLowerCase()) ?? 0, 0);
  assert.equal(chain.held_.get(w3.toLowerCase()) ?? 0, 0);

  const dbCheck = new DatabaseSync(coinDbPath(wizard, "test"), {
    readOnly: true,
  });
  const sendsAfterStop = (
    dbCheck
      .prepare("select member, state, coins from sends")
      .all() as unknown as Array<{ member: string; state: string; coins: number }>
  ).map((row) => ({ ...row }));
  const metaAfterStop = dbCheck
    .prepare("select last_delivery_result from meta where one = 1")
    .get() as unknown as { last_delivery_result: string | null };
  dbCheck.close();
  assert.deepEqual(sendsAfterStop, [{ member: MEMBER_1, state: "open", coins: 1000 }]);
  assert.equal(metaAfterStop.last_delivery_result, null);

  // Restart settles MEMBER_1 without paying twice, then completes MEMBER_2 and MEMBER_3.
  chain.now += 20n;
  chain.deliverHook = null;
  const host2 = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    configurationRoot: configDir,
    chain,
    clock: () => now,
    assertHeld,
  });
  t.after(() => host2.close());
  const rerun = await host2.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(rerun.status, 200);
  for (let i = 0; i < 40; i++) {
    if ((await host2.service.owner.read()).lastDelivery !== null) break;
    await delay(25);
  }
  assert.equal(chain.held_.get(w1.toLowerCase()), 1000);
  assert.equal(chain.held_.get(w2.toLowerCase()), 1000);
  assert.equal(chain.held_.get(w3.toLowerCase()), 1000);

  // Sub-case B: /v1/delivery/run checks lease; pause, upgrade hold, and lease
  // loss mid-sweep stop promptly after the in-flight payment (and even on the
  // last member never record lastDelivery as done).
  const prevDeliveryAt = (await host2.service.owner.read()).lastDelivery!.at;
  now += 8 * DAY;
  chain.clock = now;
  chain.now += 20n;
  for (const m of [MEMBER_1, MEMBER_2, MEMBER_3]) {
    await host2.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: m,
      activity: "study",
      source: `d1:${m}`,
      at: dayAt(1),
    });
  }

  leaseHeld = false;
  const noLease = await host2.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(noLease.status, 503);
  leaseHeld = true;

  const pauseMidSweep = async (trigger: () => Promise<void>) => {
    let hit: (() => void) | undefined;
    const entered = new Promise<void>((r) => {
      hit = r;
    });
    let release: (() => void) | undefined;
    chain.deliverHook = async (send) => {
      hit?.();
      await new Promise<void>((r) => {
        release = r;
      });
      chain.pay(send.id, send.to, send.coins);
    };
    const r = await host2.post("/v1/delivery/run", {
      communityId: COMMUNITY_ID,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.started, true);
    await entered;
    await trigger();
    release!();
    for (let i = 0; i < 40; i++) {
      const probe = await host2.post("/v1/delivery/run", {
        communityId: COMMUNITY_ID,
      });
      if (probe.status !== 200 || probe.body.running === false) break;
      await delay(25);
    }
    chain.deliverHook = null;
  };

  // Pause mid-sweep after first remaining member (MEMBER_1).
  const beforePauseCount = chain.deliverCount;
  await pauseMidSweep(async () => {
    await host2.service.owner.setDeliveryPaused({ paused: true });
  });
  assert.equal(chain.deliverCount, beforePauseCount + 1);
  assert.equal(chain.held_.get(w1.toLowerCase()), 2100);
  assert.equal(chain.held_.get(w2.toLowerCase()), 1000);
  assert.equal(chain.held_.get(w3.toLowerCase()), 1000);
  assert.equal((await host2.service.owner.read()).lastDelivery!.at, prevDeliveryAt);

  // Unpause, then write upgrade hold mid-sweep after MEMBER_2.
  await host2.service.owner.setDeliveryPaused({ paused: false });
  const beforeUpgradeCount = chain.deliverCount;
  await pauseMidSweep(async () => {
    await writeFile(
      join(configDir, UPGRADE_JOURNAL),
      JSON.stringify({ phase: "promoting" }),
    );
  });
  assert.equal(chain.deliverCount, beforeUpgradeCount + 1);
  assert.equal(chain.held_.get(w2.toLowerCase()), 2100);
  assert.equal(chain.held_.get(w3.toLowerCase()), 1000);
  assert.equal((await host2.service.owner.read()).lastDelivery!.at, prevDeliveryAt);
  await unlink(join(configDir, UPGRADE_JOURNAL));

  // Lose lease during the LAST remaining member (MEMBER_3): sweep must NOT
  // record lastDelivery as done even though no member remains after MEMBER_3.
  const rejectsBeforeLast = leaseRejectCount;
  let lastHit: (() => void) | undefined;
  const lastEntered = new Promise<void>((r) => {
    lastHit = r;
  });
  let lastRelease: (() => void) | undefined;
  chain.deliverHook = async (send) => {
    lastHit?.();
    await new Promise<void>((r) => {
      lastRelease = r;
    });
    chain.pay(send.id, send.to, send.coins);
  };
  const lastRun = await host2.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(lastRun.status, 200);
  assert.equal(lastRun.body.started, true);
  await lastEntered;
  leaseHeld = false;
  lastRelease!();
  for (let i = 0; i < 40; i++) {
    if (
      chain.held_.get(w3.toLowerCase()) === 2100 &&
      leaseRejectCount > rejectsBeforeLast
    ) {
      break;
    }
    await delay(25);
  }
  await delay(50);
  chain.deliverHook = null;
  assert.equal(chain.held_.get(w3.toLowerCase()), 2100);
  assert.ok(leaseRejectCount > rejectsBeforeLast);
  leaseHeld = true;
  assert.equal((await host2.service.owner.read()).lastDelivery!.at, prevDeliveryAt);
});

test("learning day follows chain time when server clock crosses 17:00 UTC or exceeds skew allowance", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-clock-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  let serverNow = dayAt(0, 100);
  chain.clock = serverNow;
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => serverNow,
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  // Shared clock 5 minutes fast across 17:00 UTC boundary: never grants day 1 early.
  chain.clock = EPOCH + DAY - 120;
  serverNow = EPOCH + DAY + 180;
  const earlyCross = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_CLOCK_A,
    activity: "study",
    source: "clock-a-1",
    at: serverNow,
  });
  assert.equal(earlyCross.status, 200);
  assert.equal(earlyCross.body.day, 0);

  // Server clock 30 minutes fast (>10m allowance): day taken from chain time (day 0).
  chain.clock = EPOCH + DAY - 600;
  serverNow = EPOCH + DAY + 1200;
  const fastClock = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_CLOCK_B,
    activity: "study",
    source: "clock-b-1",
    at: serverNow,
  });
  assert.equal(fastClock.status, 200);
  assert.equal(fastClock.body.day, 0);

  // Server clock 30 minutes slow (>10m allowance): day taken from chain time (day 1).
  chain.clock = EPOCH + DAY + 1200;
  serverNow = EPOCH + DAY - 600;
  const slowClock = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_CLOCK_C,
    activity: "study",
    source: "clock-c-1",
    at: serverNow,
  });
  assert.equal(slowClock.status, 200);
  assert.equal(slowClock.body.day, 1);

  // Historical late-judged dance keeps its own earlier learning day.
  chain.clock = dayAt(2);
  serverNow = dayAt(2);
  const lateDance = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_CLOCK_C,
    activity: "dance",
    source: "clock-c-late",
    at: dayAt(0),
  });
  assert.equal(lateDance.status, 200);
  assert.equal(lateDance.body.day, 0);
});

test("program adapter and estimator refuse injected mainnet clients", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-main-guard-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  await mkdir(wizard, { mode: 0o700 });
  const storage = await ensureCoinStorage({
    wizardDirectory: wizard,
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  });
  t.after(() => storage.close());

  assert.throws(
    () => createCoinEstimator(networks.main),
    /coin_mainnet_refused/,
  );
  assert.throws(
    () =>
      createCoinProgramAdapter(storage, {
        chain: { net: networks.main } as unknown as Chain,
      }),
    /coin_mainnet_refused/,
  );
  assert.throws(
    () =>
      createCoinProgramAdapter(storage, {
        chain: new PretendChain() as unknown as Chain,
        server: { chain: { id: 4326 }, account: storage.account } as never,
      }),
    /coin_mainnet_refused/,
  );
});

test("two-process post-copy signup: member joining after backup copy is paid once after return", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-2p-signup-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryWizard = join(root, "primary");
  const restoredWizard = join(root, "restored");
  const primarySecrets = join(root, "primary-secrets");
  const restoredSecrets = join(root, "restored-secrets");
  for (const d of [
    primaryWizard,
    restoredWizard,
    primarySecrets,
    restoredSecrets,
  ]) {
    await mkdir(d, { mode: 0o700 });
  }
  const primaryKey = join(primarySecrets, "readback.key");
  const restoredKey = join(restoredSecrets, "readback.key");
  await writeFile(primaryKey, "0".repeat(64), { mode: 0o600 });
  await writeFile(restoredKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  chain.clock = dayAt(2);
  const rpcUrl = await startPretendChainRpc(t, chain);

  // Process 1 starts and launches the coin.
  const primary = await spawnCoinServiceChild(t, {
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    communityId: COMMUNITY_ID,
    owner: OWNER,
    coinAddress: COIN_ADDR,
    rewardsAddress: REWARDS_ADDR,
    chainRpcUrl: rpcUrl,
    clockSeconds: dayAt(2),
    launchCoins: 50_000_000,
  });

  // Live backup snapshot taken BEFORE MEMBER_NEW ever signs in; Process 1 stays running.
  await snapshotLiveCoinBackup(primaryWizard, restoredWizard);

  // MEMBER_NEW joins after the copy on Process 1, earns day 0, scans palm, gets paid 1000.
  assert.equal(
    (
      await primary.post("/v1/completions", {
        communityId: COMMUNITY_ID,
        member: MEMBER_NEW,
        activity: "study",
        source: "post-copy-d0-primary",
        at: dayAt(0),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await primary.post("/v1/member/palm", {
        communityId: COMMUNITY_ID,
        member: MEMBER_NEW,
        wallet: MEMBER_NEW,
        subjectHash: SUBJECT_C,
      })
    ).status,
    200,
  );
  const primaryDeliver = await primary.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
  });
  assert.equal(primaryDeliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_NEW.toLowerCase()), 1000);
  assert.equal(chain.paid_.size, 1);

  // Process 2 starts from the pre-signup backup while Process 1 stays alive!
  const returned = await spawnCoinServiceChild(t, {
    wizard: restoredWizard,
    readbackKeyFile: restoredKey,
    communityId: COMMUNITY_ID,
    owner: OWNER,
    coinAddress: COIN_ADDR,
    rewardsAddress: REWARDS_ADDR,
    chainRpcUrl: rpcUrl,
    clockSeconds: dayAt(2),
  });
  assert.notEqual(returned.pid, primary.pid);

  // Returned process has no record of MEMBER_NEW yet.
  const beforeSignup = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
  });
  assert.equal(beforeSignup.status, 200);
  assert.equal(beforeSignup.body.scanned, false);
  assert.equal(beforeSignup.body.hasEarned, false);
  assert.equal(beforeSignup.body.coins, 1000);

  // Same person signs in on the returned site (same sign-in address MEMBER_NEW),
  // completes day 0 again: even before scanning their palm again, balance is
  // 1000 (not 2000), and after palm scan + deliver day 0 is paid ONCE.
  assert.equal(
    (
      await returned.post("/v1/completions", {
        communityId: COMMUNITY_ID,
        member: MEMBER_NEW,
        activity: "study",
        source: "post-copy-d0-returned",
        at: dayAt(0, 300),
      })
    ).status,
    200,
  );
  const beforeScanAfterEarn = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
  });
  assert.equal(beforeScanAfterEarn.status, 200);
  assert.equal(beforeScanAfterEarn.body.scanned, false);
  assert.equal(beforeScanAfterEarn.body.coins, 1000);

  assert.equal(
    (
      await returned.post("/v1/member/palm", {
        communityId: COMMUNITY_ID,
        member: MEMBER_NEW,
        wallet: MEMBER_NEW,
        subjectHash: SUBJECT_C,
      })
    ).status,
    200,
  );
  const afterReturnView = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
  });
  assert.equal(afterReturnView.status, 200);
  assert.equal(afterReturnView.body.coins, 1000);

  const returnedDeliver0 = await returned.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
  });
  assert.equal(returnedDeliver0.status, 200);
  assert.equal(returnedDeliver0.body.onChainCoins, 1000);
  assert.equal(chain.held_.get(MEMBER_NEW.toLowerCase()), 1000);
  assert.equal(chain.paid_.size, 1);

  // Day 1 pays normally (1100 more -> 2100 total).
  assert.equal(
    (
      await returned.post("/v1/completions", {
        communityId: COMMUNITY_ID,
        member: MEMBER_NEW,
        activity: "study",
        source: "post-copy-d1-returned",
        at: dayAt(1),
      })
    ).status,
    200,
  );
  const returnedDeliver1 = await returned.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
  });
  assert.equal(returnedDeliver1.status, 200);
  assert.equal(returnedDeliver1.body.onChainCoins, 2100);
  assert.equal(chain.held_.get(MEMBER_NEW.toLowerCase()), 2100);
  assert.equal(chain.paid_.size, 2);
});

test("two-process simultaneous servers on one purse: balance counts once and no earned day is marked empty", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-2p-purse-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryWizard = join(root, "primary");
  const restoredWizard = join(root, "restored");
  const primarySecrets = join(root, "primary-secrets");
  const restoredSecrets = join(root, "restored-secrets");
  for (const d of [
    primaryWizard,
    restoredWizard,
    primarySecrets,
    restoredSecrets,
  ]) {
    await mkdir(d, { mode: 0o700 });
  }
  const primaryKey = join(primarySecrets, "readback.key");
  const restoredKey = join(restoredSecrets, "readback.key");
  await writeFile(primaryKey, "0".repeat(64), { mode: 0o600 });
  await writeFile(restoredKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  chain.clock = dayAt(2);
  const rpcUrl = await startPretendChainRpc(t, chain);

  // Purse funded with exactly 2000 coins; MEMBER_1 earns day 0 (1000) and scans palm.
  const primary = await spawnCoinServiceChild(t, {
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    communityId: COMMUNITY_ID,
    owner: OWNER,
    coinAddress: COIN_ADDR,
    rewardsAddress: REWARDS_ADDR,
    chainRpcUrl: rpcUrl,
    clockSeconds: dayAt(2),
    launchCoins: 2000,
  });
  assert.equal(
    (
      await primary.post("/v1/completions", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "study",
        source: "purse-m1-d0",
        at: dayAt(0),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await primary.post("/v1/member/palm", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: MEMBER_WALLET,
        subjectHash: SUBJECT_A,
      })
    ).status,
    200,
  );

  // Live backup snapshot while Process 1 stays running; start Process 2 simultaneously.
  await snapshotLiveCoinBackup(primaryWizard, restoredWizard);
  const returned = await spawnCoinServiceChild(t, {
    wizard: restoredWizard,
    readbackKeyFile: restoredKey,
    communityId: COMMUNITY_ID,
    owner: OWNER,
    coinAddress: COIN_ADDR,
    rewardsAddress: REWARDS_ADDR,
    chainRpcUrl: rpcUrl,
    clockSeconds: dayAt(2),
  });
  assert.notEqual(returned.pid, primary.pid);

  // Process 2 has already compared its books with the chain before Process 1 pays.
  const initialView = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(initialView.status, 200);
  assert.equal(initialView.body.coins, 1000);

  // Process 1 pays MEMBER_1 (1000 leaves purse; 1000 stays free in purse).
  const paidByPrimary = await primary.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(paidByPrimary.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 1000);
  assert.equal(chain.held_.get(REWARDS_ADDR.toLowerCase()), 1000);

  // Without restarting Process 2, it re-compares in one chain snapshot:
  // MEMBER_1's balance is 1000 (never 2000), and MEMBER_2's day 0 is funded (empty: false).
  const afterPayView = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(afterPayView.status, 200);
  assert.equal(afterPayView.body.coins, 1000);
  assert.deepEqual(
    (afterPayView.body.ready as { coins: number; moreTomorrow: boolean })?.coins,
    1000,
  );

  const m2Day0 = await returned.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    activity: "study",
    source: "purse-m2-d0",
    at: dayAt(0),
  });
  assert.equal(m2Day0.status, 200);
  assert.equal(m2Day0.body.coins, 1000);
  assert.equal(m2Day0.body.empty, false);

  // A second day for MEMBER_2 (1100 > 1000 free) truly exceeds the purse.
  const m2Day1 = await returned.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    activity: "study",
    source: "purse-m2-d1",
    at: dayAt(1),
  });
  assert.equal(m2Day1.status, 200);
  assert.equal(m2Day1.body.coins, 0);
  assert.equal(m2Day1.body.empty, true);
});

test("chain reversal: conflicting payment amount waits ten blocks and never pays extra on top", { timeout: 45_000 }, async (t) => {
  // Sub-case A: transient 400-coin conflict is reversed back to 1000 before 10 blocks.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-reorg-a-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const secrets = join(root, "secrets");
    await mkdir(wizard, { mode: 0o700 });
    await mkdir(secrets, { mode: 0o700 });
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const chain = new PretendChain();
    chain.clock = dayAt(2);
    const host = await startRealCoinHost({
      wizard,
      readbackKeyFile: readbackKey,
      chain,
      clock: () => dayAt(2),
    });
    t.after(() => host.close());
    await launchCoinViaOwner(host, chain, 50_000);

    await host.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      activity: "study",
      source: "reorg-a-d0",
      at: dayAt(0),
    });
    await host.post("/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      subjectHash: SUBJECT_A,
    });

    let conflictId: Hex | null = null;
    chain.deliverHook = async (s) => {
      if (!conflictId) {
        conflictId = s.id;
        // Simulate another attempt paying 400 under the same id on a transient fork.
        chain.pay(s.id, s.to, 400);
        return;
      }
      chain.pay(s.id, s.to, s.coins);
    };

    let sawProvisionalOpen = false;
    chain.nextBlockHook = () => {
      if (chain.waited === 2 && conflictId) {
        // Conflicting amount must stay open as 1000, never finalized as 400 or topped up.
        const db = new DatabaseSync(coinDbPath(wizard, "test"), {
          readOnly: true,
        });
        const rows = (
          db
            .prepare("select id, n, coins, state from sends order by n")
            .all() as unknown as Array<{
            id: Hex;
            n: number;
            coins: number;
            state: string;
          }>
        ).map((row) => ({ ...row }));
        db.close();
        assert.deepEqual(rows, [
          { id: conflictId, n: 0, coins: 1000, state: "open" },
        ]);
        assert.equal(chain.paid_.size, 1);
        sawProvisionalOpen = true;
      }
      if (chain.waited === 4 && conflictId) {
        // Chain reverses the 400-coin tx and confirms the 1000-coin tx in its place.
        chain.paid_.delete(conflictId);
        chain.held_.set(MEMBER_WALLET.toLowerCase(), 0);
        chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000);
        chain.used -= 400;
        chain.pay(conflictId, MEMBER_WALLET, 1000);
      }
    };

    const delivered = await host.post("/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.allDelivered, true);
    assert.equal(delivered.body.onChainCoins, 1000);
    assert.equal(sawProvisionalOpen, true);
    assert.ok(chain.waited >= 4);
    assert.equal(chain.paid_.size, 1);
    assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 1000);
  }

  // Sub-case B: permanent 400-coin payment settles after 10 blocks, then 600 follows under n=1.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-reorg-b-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const secrets = join(root, "secrets");
    await mkdir(wizard, { mode: 0o700 });
    await mkdir(secrets, { mode: 0o700 });
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const chain = new PretendChain();
    chain.clock = dayAt(2);
    const host = await startRealCoinHost({
      wizard,
      readbackKeyFile: readbackKey,
      chain,
      clock: () => dayAt(2),
    });
    t.after(() => host.close());
    await launchCoinViaOwner(host, chain, 50_000);

    await host.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: MEMBER_2,
      activity: "study",
      source: "reorg-b-d0",
      at: dayAt(0),
    });
    await host.post("/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member: MEMBER_2,
      wallet: RECIPIENT,
      subjectHash: SUBJECT_B,
    });

    let firstDeliver = true;
    chain.deliverHook = async (s) => {
      if (firstDeliver) {
        firstDeliver = false;
        chain.pay(s.id, s.to, 400);
        return;
      }
      chain.pay(s.id, s.to, s.coins);
    };

    const delivered = await host.post("/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_2,
      wallet: RECIPIENT,
    });
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body.allDelivered, true);
    assert.equal(delivered.body.onChainCoins, 1000);
    assert.ok(chain.waited >= 9 && chain.waited < 13, `waited ${chain.waited}`);
    assert.equal(chain.paid_.size, 2);

    const db = new DatabaseSync(coinDbPath(wizard, "test"), {
      readOnly: true,
    });
    const rows = (
      db
        .prepare("select n, coins, state from sends order by n")
        .all() as unknown as Array<{ n: number; coins: number; state: string }>
    ).map((row) => ({ ...row }));
    db.close();
    assert.deepEqual(rows, [
      { n: 0, coins: 400, state: "done" },
      { n: 1, coins: 600, state: "open" },
    ]);
  }
});

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer()
      .once("error", reject)
      .listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        srv.close(() =>
          typeof addr === "object" && addr
            ? resolve(addr.port)
            : reject(new Error("no_port")),
        );
      });
  });
}

/** Local Ethereum JSON-RPC server speaking MegaETH testnet (chain 6343) for
 * real `Chain` + `serverWallet` shutdown and receipt-wait cancellation proofs. */
async function startMockEthRpc(
  t: TestContext,
  options: {
    signerAddress: Address;
    chainTime: number;
    initialPurseCoins: number;
    ceiling?: number;
  },
) {
  let blockNumber = 100n;
  let chainTime = options.chainTime;
  let nonce = 0;
  let used = 0;
  const ceiling = options.ceiling ?? 1_000_000;
  let autoConfirm = false;
  const held = new Map<string, number>([
    [REWARDS_ADDR.toLowerCase(), options.initialPurseCoins],
  ]);
  const paid = new Map<Hex, { to: Address; coins: number; block: bigint }>();
  const receipts = new Map<Hex, Record<string, unknown>>();
  const submitted: Array<{ txHash: Hex; id: Hex; to: Address; coins: number }> =
    [];
  let receiptPolls = 0;
  let notifyReceiptPoll: (() => void) | undefined;
  const firstReceiptPoll = new Promise<void>((resolve) => {
    notifyReceiptPoll = resolve;
  });

  const confirmTx = (entry: {
    txHash: Hex;
    id: Hex;
    to: Address;
    coins: number;
  }) => {
    if (receipts.has(entry.txHash)) return;
    const rk = REWARDS_ADDR.toLowerCase();
    const tk = entry.to.toLowerCase();
    held.set(rk, (held.get(rk) ?? 0) - entry.coins);
    held.set(tk, (held.get(tk) ?? 0) + entry.coins);
    used += entry.coins;
    blockNumber += 1n;
    paid.set(entry.id, {
      to: tk as Address,
      coins: entry.coins,
      block: blockNumber,
    });
    receipts.set(entry.txHash, {
      transactionHash: entry.txHash,
      transactionIndex: "0x0",
      blockHash: ("0x" + blockNumber.toString(16).padStart(64, "0")) as Hex,
      blockNumber: toHex(blockNumber),
      from: options.signerAddress,
      to: REWARDS_ADDR,
      cumulativeGasUsed: "0x5208",
      gasUsed: "0x5208",
      effectiveGasPrice: "0x3b9aca00",
      contractAddress: null,
      logs: [],
      logsBloom: "0x" + "00".repeat(256),
      status: "0x1",
      type: "0x2",
    });
  };

  const handleOne = (req: { id: unknown; method: string; params?: unknown[] }) => {
    const params = req.params ?? [];
    try {
      switch (req.method) {
        case "eth_chainId":
          return { jsonrpc: "2.0", id: req.id, result: toHex(TEST_CHAIN_ID) };
        case "eth_blockNumber":
          return { jsonrpc: "2.0", id: req.id, result: toHex(blockNumber) };
        case "eth_getBlockByNumber":
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              number: toHex(blockNumber),
              hash: ("0x" + blockNumber.toString(16).padStart(64, "0")) as Hex,
              parentHash: (
                "0x" +
                (blockNumber > 0n ? blockNumber - 1n : 0n)
                  .toString(16)
                  .padStart(64, "0")
              ) as Hex,
              nonce: "0x0000000000000000",
              sha3Uncles: "0x" + "00".repeat(32),
              logsBloom: "0x" + "00".repeat(256),
              transactionsRoot: "0x" + "00".repeat(32),
              stateRoot: "0x" + "00".repeat(32),
              receiptsRoot: "0x" + "00".repeat(32),
              miner: zeroAddress,
              difficulty: "0x0",
              totalDifficulty: "0x0",
              extraData: "0x",
              size: "0x100",
              gasLimit: "0x1c9c380",
              gasUsed: "0x0",
              timestamp: toHex(chainTime),
              baseFeePerGas: "0x3b9aca00",
              transactions: [],
              uncles: [],
            },
          };
        case "eth_fillTransaction":
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: "Method not found" },
          };
        case "eth_getTransactionCount":
          return { jsonrpc: "2.0", id: req.id, result: toHex(nonce) };
        case "eth_estimateGas":
          return { jsonrpc: "2.0", id: req.id, result: "0x493e0" };
        case "eth_gasPrice":
        case "eth_maxPriorityFeePerGas":
          return { jsonrpc: "2.0", id: req.id, result: "0x3b9aca00" };
        case "eth_getBalance":
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: toHex(10n ** 18n),
          };
        case "eth_call": {
          const callObj = params[0] as { to?: Address; data?: Hex };
          const blockTag = params[1];
          const atBlock =
            typeof blockTag === "string" && blockTag.startsWith("0x")
              ? BigInt(blockTag)
              : blockNumber;
          const target = callObj.to?.toLowerCase();
          const data = callObj.data ?? "0x";
          if (target === STARTER_ADDR.toLowerCase()) {
            const decoded = decodeFunctionData({ abi: starterAbi, data });
            if (decoded.functionName === "collect") {
              return {
                jsonrpc: "2.0",
                id: req.id,
                result: encodeFunctionResult({
                  abi: starterAbi,
                  functionName: "collect",
                  result: [0n, 0n],
                }),
              };
            }
          }
          if (target === REWARDS_ADDR.toLowerCase()) {
            const decoded = decodeFunctionData({ abi: rewardsAbi, data });
            if (decoded.functionName === "look") {
              const [who, ids] = decoded.args as unknown as [
                Address,
                readonly Hex[],
              ];
              const there = BigInt(held.get(who.toLowerCase()) ?? 0) * E18;
              const was = ids.map((id) => {
                const p = paid.get(id);
                return p && p.block <= atBlock
                  ? { to: p.to, amount: BigInt(p.coins) * E18 }
                  : { to: zeroAddress, amount: 0n };
              });
              return {
                jsonrpc: "2.0",
                id: req.id,
                result: encodeFunctionResult({
                  abi: rewardsAbi,
                  functionName: "look",
                  result: [there, was],
                }),
              };
            }
            if (decoded.functionName === "leftToday") {
              return {
                jsonrpc: "2.0",
                id: req.id,
                result: encodeFunctionResult({
                  abi: rewardsAbi,
                  functionName: "leftToday",
                  result: BigInt(Math.max(0, ceiling - used)) * E18,
                }),
              };
            }
            if (decoded.functionName === "send") {
              return { jsonrpc: "2.0", id: req.id, result: "0x" };
            }
            if (decoded.functionName === "paused") {
              return {
                jsonrpc: "2.0",
                id: req.id,
                result: encodeFunctionResult({
                  abi: rewardsAbi,
                  functionName: "paused",
                  result: false,
                }),
              };
            }
            if (decoded.functionName === "signer") {
              return {
                jsonrpc: "2.0",
                id: req.id,
                result: encodeFunctionResult({
                  abi: rewardsAbi,
                  functionName: "signer",
                  result: options.signerAddress,
                }),
              };
            }
          }
          if (target === COIN_ADDR.toLowerCase()) {
            const decoded = decodeFunctionData({ abi: erc20Abi, data });
            if (decoded.functionName === "balanceOf") {
              const [who] = decoded.args;
              return {
                jsonrpc: "2.0",
                id: req.id,
                result: encodeFunctionResult({
                  abi: erc20Abi,
                  functionName: "balanceOf",
                  result: BigInt(held.get(who.toLowerCase()) ?? 0) * E18,
                }),
              };
            }
          }
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32000, message: `unhandled eth_call to ${target}` },
          };
        }
        case "eth_sendRawTransaction": {
          const rawTx = params[0] as Hex;
          const parsed = parseTransaction(rawTx);
          const decoded = decodeFunctionData({
            abi: rewardsAbi,
            data: parsed.data!,
          });
          assert.equal(decoded.functionName, "send");
          const [id, to, amount] = decoded.args as unknown as [
            Hex,
            Address,
            bigint,
          ];
          const txHash = keccak256(rawTx);
          nonce += 1;
          const entry = {
            txHash,
            id,
            to: to.toLowerCase() as Address,
            coins: Number(amount / E18),
          };
          submitted.push(entry);
          if (autoConfirm) confirmTx(entry);
          return { jsonrpc: "2.0", id: req.id, result: txHash };
        }
        case "eth_getTransactionByHash": {
          return { jsonrpc: "2.0", id: req.id, result: null };
        }
        case "eth_getTransactionReceipt": {
          const txHash = params[0] as Hex;
          receiptPolls += 1;
          notifyReceiptPoll?.();
          return {
            jsonrpc: "2.0",
            id: req.id,
            result: receipts.get(txHash) ?? null,
          };
        }
        default:
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: `unhandled ${req.method}` },
          };
      }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };

  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as
      | { id: unknown; method: string; params?: unknown[] }
      | Array<{ id: unknown; method: string; params?: unknown[] }>;
    const body = Array.isArray(parsed)
      ? parsed.map(handleOne)
      : handleOne(parsed);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    held,
    paid,
    submitted,
    firstReceiptPoll,
    get receiptPolls() {
      return receiptPolls;
    },
    setAutoConfirm(value: boolean) {
      autoConfirm = value;
    },
    confirmAllSubmitted() {
      for (const entry of submitted) confirmTx(entry);
    },
    advanceBlocks(n: bigint) {
      blockNumber += n;
    },
    setChainTime(tSec: number) {
      chainTime = tSec;
    },
  };
}

test(
  "host shutdown signals coin beginShutdown first, ends in-flight receipt wait promptly, signs nothing new, and settles open payment on restart",
  { timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-n-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "w");
    const configDir = join(root, "c");
    const secrets = join(root, "s");
    for (const d of [wizard, configDir, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "r.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const w1 = ("0x" + "31".repeat(20)) as Address;
    const w2 = ("0x" + "32".repeat(20)) as Address;
    const w3 = ("0x" + "33".repeat(20)) as Address;
    const s1 = ("0x" + "d1".repeat(32)) as Hex;
    const s2 = ("0x" + "d2".repeat(32)) as Hex;
    const s3 = ("0x" + "d3".repeat(32)) as Hex;

    // Seed a live coin and three scanned members with earned day 0 coins.
    const seedChain = new PretendChain();
    const now = dayAt(2);
    seedChain.clock = now;
    const seeder = await startRealCoinHost({
      wizard,
      readbackKeyFile: readbackKey,
      configurationRoot: configDir,
      chain: seedChain,
      clock: () => now,
    });
    t.after(() => seeder.close());
    const { kept } = await launchCoinViaOwner(seeder, seedChain, 50_000);
    for (const [m, w, s] of [
      [MEMBER_1, w1, s1],
      [MEMBER_2, w2, s2],
      [MEMBER_3, w3, s3],
    ] as const) {
      assert.equal(
        (
          await seeder.post("/v1/completions", {
            communityId: COMMUNITY_ID,
            member: m,
            activity: "study",
            source: `n-d0:${m}`,
            at: dayAt(0),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await seeder.post("/v1/member/palm", {
            communityId: COMMUNITY_ID,
            member: m,
            wallet: w,
            subjectHash: s,
          })
        ).status,
        200,
      );
    }
    await seeder.close();

    // Start local JSON-RPC server where M1's tx stays unconfirmed (receipt null,
    // which would otherwise wait 30 seconds in Chain.deliver).
    const rpc = await startMockEthRpc(t, {
      signerAddress: kept.signerAddress,
      chainTime: now,
      initialPurseCoins: 50_000,
    });
    const [frontPort, innerPort] = [
      await allocateFreePort(),
      await allocateFreePort(),
    ];

    const scriptPath = new URL(
      "./fixtures/community-coin-shutdown-host.ts",
      import.meta.url,
    ).pathname;
    const child = spawn(
      process.execPath,
      [
        scriptPath,
        JSON.stringify({
          root,
          wizardDirectory: wizard,
          configDirectory: configDir,
          readbackKeyFile: readbackKey,
          communityId: COMMUNITY_ID,
          owner: OWNER,
          rpcUrl: rpc.url,
          frontPort,
          innerPort,
          setupCloseDelayMs: 150,
        }),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const exited = new Promise<number | null>((resolve) =>
      child.once("exit", (code) => resolve(code)),
    );
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    });

    const ready = await new Promise<{ socketPath: string }>((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error(`shutdown_host_start_timeout\n${stderr}`)),
        20_000,
      );
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        const nl = stdout.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(deadline);
          try {
            const parsed = JSON.parse(stdout.slice(0, nl)) as {
              ready?: boolean;
              socketPath: string;
            };
            if (!parsed.ready) reject(new Error(`not_ready\n${stdout}`));
            else resolve({ socketPath: parsed.socketPath });
          } catch (error) {
            reject(error);
          }
        }
      });
      child.once("exit", (code) => {
        clearTimeout(deadline);
        reject(new Error(`shutdown_host_exited_${code}\n${stderr}`));
      });
    });

    // Trigger the 3-member sweep and wait until M1 is submitted and polling
    // for its 30-second transaction receipt.
    const runRes = await fetchCommunityCoinSocket(
      ready.socketPath,
      new Request("https://coin.internal/v1/delivery/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ communityId: COMMUNITY_ID }),
      }),
    );
    assert.equal(runRes.status, 200);
    assert.equal(((await runRes.json()) as { started: boolean }).started, true);
    await rpc.firstReceiptPoll;
    assert.equal(rpc.submitted.length, 1);
    assert.equal(rpc.submitted[0]!.to, w1.toLowerCase());

    // Signal host shutdown (calls launchWeb2LocalInstallation().shutdownService()).
    // Even if M1 confirms on-chain while setup takes 150ms to close, beginShutdown()
    // ran first so M2 and M3 are never signed or sent and the 30s receipt wait ends immediately.
    const stopBegan = performance.now();
    child.kill("SIGTERM");
    const exitCode = await exited;
    const stopElapsedMs = performance.now() - stopBegan;
    assert.equal(exitCode, 0, stderr);
    assert.ok(
      stopElapsedMs < 5_000,
      `shutdown must cancel 30s receipt wait immediately (took ${Math.round(stopElapsedMs)}ms)`,
    );

    const stopLine = stderr
      .trim()
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line) as {
            event?: string;
            ms?: Record<string, number>;
          };
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.event === "web2-service-stop");
    assert.ok(stopLine?.ms, `missing web2-service-stop line in stderr:\n${stderr}`);
    assert.ok(
      (stopLine.ms.setup ?? 0) >= 100,
      `expected setup close delay in stop log: ${JSON.stringify(stopLine.ms)}`,
    );
    assert.ok(
      (stopLine.ms.coin ?? 30_000) < 2_000,
      `coin.close waited too long: ${JSON.stringify(stopLine.ms)}`,
    );

    // Only M1 was signed/submitted; nothing new signed after shutdown; M1 stays open.
    assert.equal(rpc.submitted.length, 1);
    const dbAfterStop = new DatabaseSync(coinDbPath(wizard, "test"), {
      readOnly: true,
    });
    const sendsAfterStop = (
      dbAfterStop
        .prepare("select member, state, coins from sends order by rowid")
        .all() as unknown as Array<{
        member: string;
        state: string;
        coins: number;
      }>
    ).map((row) => ({ ...row }));
    const metaAfterStop = dbAfterStop
      .prepare("select last_delivery_result from meta where one = 1")
      .get() as unknown as { last_delivery_result: string | null };
    dbAfterStop.close();
    assert.deepEqual(sendsAfterStop, [
      { member: MEMBER_1, state: "open", coins: 1000 },
    ]);
    assert.equal(metaAfterStop.last_delivery_result, null);

    // Also verify directly with a counted real serverWallet that signTypedData is
    // never invoked after beginShutdown() even if an earlier member is in flight.
    {
      const directRoot = await realpath(
        await mkdtemp(join(tmpdir(), "coin-n-sign-")),
      );
      await chmod(directRoot, 0o700);
      t.after(() => rm(directRoot, { recursive: true, force: true }));
      const directWizard = join(directRoot, "w");
      const directSecrets = join(directRoot, "s");
      await mkdir(directWizard, { mode: 0o700 });
      await mkdir(directSecrets, { mode: 0o700 });
      const directKey = join(directSecrets, "r.key");
      await writeFile(directKey, "0".repeat(64), { mode: 0o600 });

      const seed2 = new PretendChain();
      seed2.clock = now;
      const seedHost2 = await startRealCoinHost({
        wizard: directWizard,
        readbackKeyFile: directKey,
        chain: seed2,
        clock: () => now,
      });
      const { kept: kept2 } = await launchCoinViaOwner(seedHost2, seed2, 50_000);
      for (const [m, w, s] of [
        [MEMBER_1, w1, s1],
        [MEMBER_2, w2, s2],
      ] as const) {
        await seedHost2.post("/v1/completions", {
          communityId: COMMUNITY_ID,
          member: m,
          activity: "study",
          source: `sign-d0:${m}`,
          at: dayAt(0),
        });
        await seedHost2.post("/v1/member/palm", {
          communityId: COMMUNITY_ID,
          member: m,
          wallet: w,
          subjectHash: s,
        });
      }
      await seedHost2.close();

      const rpc2 = await startMockEthRpc(t, {
        signerAddress: kept2.signerAddress,
        chainTime: now,
        initialPurseCoins: 50_000,
      });
      const net2 = { ...networks.test, rpc: rpc2.url };
      let signCount = 0;
      const svc2 = createCommunityCoinService({
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
        clock: () => now,
        resolveOwner: () => OWNER,
        getExistingStorage: () =>
          openExistingCoinStorage({
            wizardDirectory: directWizard,
            network: "test",
            chainId: TEST_CHAIN_ID,
            communityId: COMMUNITY_ID,
          }),
        ensureStorage: () =>
          ensureCoinStorage({
            wizardDirectory: directWizard,
            network: "test",
            chainId: TEST_CHAIN_ID,
            communityId: COMMUNITY_ID,
          }),
        openProgram: (storage, hooks) => {
          const baseWallet = serverWallet(net2, storage.account);
          const countedWallet = new Proxy(baseWallet, {
            get(target, prop) {
              if (prop === "signTypedData") {
                return (...args: unknown[]) => {
                  signCount += 1;
                  return (
                    target.signTypedData as (...a: unknown[]) => Promise<Hex>
                  )(...args);
                };
              }
              const value = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          return createCoinProgramAdapter(storage, {
            net: net2,
            chain: new Chain(net2),
            server: countedWallet,
            beforeSend: hooks.beforeSend,
            ...(hooks.shutdownSignal
              ? { shutdownSignal: hooks.shutdownSignal }
              : {}),
          });
        },
      });
      await svc2.warmup();
      const res2 = await svc2.dispatch(
        new Request("https://coin.internal/v1/delivery/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ communityId: COMMUNITY_ID }),
        }),
      );
      assert.equal(res2.status, 200);
      await rpc2.firstReceiptPoll;
      assert.equal(signCount, 1);
      svc2.beginShutdown();
      await svc2.close();
      assert.equal(signCount, 1);
      assert.equal(rpc2.submitted.length, 1);
      // Confirm on mock RPC after shutdown so viem's background receipt poller
      // clears its 30s timeout timer promptly before test exit.
      rpc2.confirmAllSubmitted();
    }

    // M1's in-flight tx now lands on-chain and reaches finality. Reopen on the
    // same wizard directory: M1 settles without a second payment, and M2 & M3 are paid.
    rpc.confirmAllSubmitted();
    rpc.advanceBlocks(20n);
    rpc.setAutoConfirm(true);

    const { privateKey: pKey, publicKey: pubKey } = generateKeyPairSync("ed25519");
    const trust2: TrustAnchor = {
      keyId: "coin-n-restart",
      spki: pubKey.export({ type: "spki", format: "der" }).toString("base64"),
    };
    const policyBody2: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: "0x" + "1".repeat(64),
      bootstrapSourceDigest: "0x" + "2".repeat(64),
      installationId: "inst-n-restart",
      generation: 1,
      issuedAt: 1_800_000_000_000,
      expiresAt: 1_900_000_000_000,
      origin: "https://community.example",
      hostFingerprint: "fp-n",
      graph: {
        installationId: "inst-n-restart",
        durableScope: SCOPE,
        releaseRoot: "/opt/pirate/release",
        schemaPath: "/opt/pirate/release/workerd.capnp",
        stateRoots: {
          configuration: configDir,
          database: "/var/lib/pirate/db",
          objects: "/var/lib/pirate/objects",
          jobs: "/var/lib/pirate/jobs",
          scheduler: "/var/lib/pirate/scheduler",
          readiness: "/var/lib/pirate/readiness",
        },
        socket: "/run/pirate/startup.sock",
        applicationBindings: [],
        actors: [],
        requiredRoles: [],
        queueConfiguration: { scope: SCOPE },
        maintenanceConfiguration: { scope: SCOPE },
        allowedOrigins: [],
        secretBindings: [],
        listenAddress: "127.0.0.1:8443",
        tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
        migrationPlanFile: "/opt/pirate/release/migration-plan.json",
        probePlanFile: "/opt/pirate/release/probe.json",
        readbackKeyFile: readbackKey,
      },
      target: {
        schema: "pirate.linux-installed-target/1",
        installationId: "inst-n-restart",
        stateRoot: root,
        containers: [],
      } as unknown as Web2RuntimeBindingPolicy["target"],
      ingress: {} as Web2RuntimeBindingPolicy["ingress"],
      currentAdmissionFile: join(root, "admission.json"),
      bindingDirectory: root,
      privatePractice: { dance: {} as never } as never,
      nativeRuntimeDirectory: root,
    };
    const policy2 = signRecord(
      policyBody2,
      trust2,
      pKey.export({ format: "der", type: "pkcs8" }),
    );

    const reopened = await openInstalledCommunityCoin(
      wizard,
      {
        policy: policy2,
        trust: trust2,
        lease: {
          installationId: "inst-n-restart",
          assertHeld: async () => {},
        } as never,
      },
      {
        communityId: COMMUNITY_ID,
        resolveOwner: () => OWNER,
        createChain: () => new Chain({ ...networks.test, rpc: rpc.url }),
      },
    );
    t.after(() => reopened.close());
    assert.ok(reopened.socketPath);

    const rerunRes = await fetchCommunityCoinSocket(
      reopened.socketPath,
      new Request("https://coin.internal/v1/delivery/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ communityId: COMMUNITY_ID }),
      }),
    );
    assert.equal(rerunRes.status, 200);
    for (let i = 0; i < 80; i++) {
      if ((await reopened.owner.read()).lastDelivery !== null) break;
      await delay(25);
    }
    assert.equal((await reopened.owner.read()).lastDelivery?.at, now);
    assert.equal(rpc.submitted.length, 3);
    assert.equal(rpc.held.get(w1.toLowerCase()), 1000);
    assert.equal(rpc.held.get(w2.toLowerCase()), 1000);
    assert.equal(rpc.held.get(w3.toLowerCase()), 1000);

    const dbFinal = new DatabaseSync(coinDbPath(wizard, "test"), {
      readOnly: true,
    });
    const m1Row = dbFinal
      .prepare("select state, coins from sends where member = ?")
      .get(MEMBER_1) as unknown as { state: string; coins: number };
    dbFinal.close();
    assert.deepEqual({ ...m1Row }, { state: "done", coins: 1000 });
  },
);

test("future lastDelivery counts as due now and rewrites delivery time from chain time with a clock a month ahead", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-o-clock-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const MONTH = 30 * DAY;
  const WEEK = 7 * DAY;
  const chain = new PretendChain();
  let chainNow = dayAt(2);
  let serverNow = chainNow + MONTH; // Server wall clock is a month fast!
  chain.clock = chainNow;

  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => serverNow,
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "o-d0",
    at: dayAt(0),
  });
  await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });

  // 1. Sweep runs while the server clock is a month fast: lastDelivery is written
  // from chain time (NOT serverNow). A follow-up tick answers immediately without
  // blocking on RPC, and its background chain-time check skips early delivery.
  const firstRun = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(firstRun.status, 200);
  assert.equal(firstRun.body.started, true);
  for (let i = 0; i < 40; i++) {
    if ((await host.service.owner.read()).lastDelivery !== null) break;
    await delay(25);
  }
  assert.equal((await host.service.owner.read()).lastDelivery?.at, chainNow);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 1000);
  const deliverCountAfterFirst = chain.deliverCount;

  // Earn day 1 while clock is still a month fast: follow-up trigger answers at
  // once and the background chain-time check does NOT run deliverAll() early.
  await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "o-d1",
    at: dayAt(1),
  });
  chainNow += 60;
  serverNow += 60;
  chain.clock = chainNow;
  const whileFast = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(whileFast.status, 200);
  await delay(60);
  assert.equal(chain.deliverCount, deliverCountAfterFirst);
  assert.equal((await host.service.owner.read()).lastDelivery?.at, dayAt(2));

  // Once the server clock matches chain time, idle triggers return started: false
  // immediately without awaiting any chain RPC, even if the chain never answers.
  serverNow = chainNow;
  const origTime = chain.time.bind(chain);
  let timeCalls = 0;
  chain.time = async () => {
    timeCalls += 1;
    return new Promise<number>(() => {});
  };
  const idleBegan = performance.now();
  const tooSoon = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(tooSoon.status, 200);
  assert.equal(tooSoon.body.started, false);
  assert.equal(tooSoon.body.nextDueAt, dayAt(2) + WEEK);
  assert.equal(timeCalls, 0);
  assert.ok(performance.now() - idleBegan < 500);
  chain.time = origTime;

  // 2. Simulate a pre-existing DB whose last_delivery was recorded a month in
  // the future, then check that a trigger answers immediately even if the chain
  // never answers, and recovers when the chain does answer.
  const futureAt = chainNow + MONTH;
  const dbWrite = new DatabaseSync(coinDbPath(wizard, "test"));
  dbWrite
    .prepare(
      "update meta set last_delivery_at = ?, last_delivery_result = ? where one = 1",
    )
    .run(
      futureAt,
      JSON.stringify({ at: futureAt, waitingCount: 0, failedCount: 0 }),
    );
  dbWrite.close();
  serverNow = chainNow;

  // A last run lying in the future counts as "due now" (nextDueAt: 0), answers
  // immediately, and rewrites lastDelivery from chain time in the background.
  const recovered = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.started, true);
  assert.equal(recovered.body.nextDueAt, 0);
  for (let i = 0; i < 40; i++) {
    if ((await host.service.owner.read()).lastDelivery?.at === chainNow) break;
    await delay(25);
  }
  assert.equal((await host.service.owner.read()).lastDelivery?.at, chainNow);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);

  // Immediately after recovery, the next weekly run is one week from chainNow.
  const afterRecovery = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(afterRecovery.status, 200);
  assert.equal(afterRecovery.body.started, false);
  assert.equal(afterRecovery.body.nextDueAt, chainNow + WEEK);

  // One week later, even if chain.time() hangs forever during an outage,
  // /v1/delivery/run still returns immediately without blocking the caller.
  chainNow += WEEK;
  serverNow = chainNow;
  chain.clock = chainNow;
  let releaseHungTime: (() => void) | undefined;
  chain.time = () =>
    new Promise<number>((resolve) => {
      releaseHungTime = () => resolve(chainNow);
    });
  const trigBegan = performance.now();
  const nextWeek = await host.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(nextWeek.status, 200);
  assert.equal(nextWeek.body.started, true);
  assert.ok(
    performance.now() - trigBegan < 500,
    "/v1/delivery/run must not wait for chain.time()",
  );
  chain.time = origTime;
  releaseHungTime!();
  for (let i = 0; i < 40; i++) {
    if ((await host.service.owner.read()).lastDelivery?.at === chainNow) break;
    await delay(25);
  }
  assert.equal((await host.service.owner.read()).lastDelivery?.at, chainNow);
});

test("unscanned member holding coins on-chain may send them without a scan; scan is required only when delivery is needed", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-p-send-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const configDir = join(root, "plans");
  const secrets = join(root, "secrets");
  for (const d of [wizard, configDir, secrets]) await mkdir(d, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const now = dayAt(2);
  chain.clock = now;
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    configurationRoot: configDir,
    chain,
    clock: () => now,
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  // MEMBER_NEW is NOT scanned, holds 500 coins on-chain (e.g. received from a
  // peer or prior return), and also has 1000 undelivered coins on the server.
  chain.held_.set(MEMBER_NEW.toLowerCase(), 500);
  await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    activity: "study",
    source: "p-d0",
    at: dayAt(0),
  });

  // Even while delivery is paused and upgrade-held, sending <= 500 on-chain
  // coins succeeds without a palm scan and triggers zero deliveries.
  await host.service.owner.setDeliveryPaused({ paused: true });
  await writeFile(
    join(configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );
  const sendHeld = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
    token: "coin",
    to: RECIPIENT,
    amount: 500,
  });
  assert.equal(sendHeld.status, 200);
  assert.equal(Array.isArray(sendHeld.body.calls), true);
  assert.equal((sendHeld.body.calls as unknown[]).length, 1);
  assert.equal(chain.deliverCount, 0);

  // Sending 501 needs server delivery -> asks for palm scan.
  await host.service.owner.setDeliveryPaused({ paused: false });
  await unlink(join(configDir, UPGRADE_JOURNAL));
  const sendNeedsDelivery = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
    token: "coin",
    to: RECIPIENT,
    amount: 501,
  });
  assert.equal(sendNeedsDelivery.status, 409);
  assert.equal(sendNeedsDelivery.body.error, "palm_scan_needed");
  assert.equal(chain.deliverCount, 0);

  // After scanning palm, sending 501 delivers the missing server coins and succeeds.
  assert.equal(
    (
      await host.post("/v1/member/palm", {
        communityId: COMMUNITY_ID,
        member: MEMBER_NEW,
        wallet: MEMBER_NEW,
        subjectHash: SUBJECT_C,
      })
    ).status,
    200,
  );
  const sendAfterScan = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_NEW,
    wallet: MEMBER_NEW,
    token: "coin",
    to: RECIPIENT,
    amount: 501,
  });
  assert.equal(sendAfterScan.status, 200);
  assert.equal(chain.deliverCount, 1);
  assert.equal(chain.held_.get(MEMBER_NEW.toLowerCase()), 1500);
});

test("while payments are paused or held, ready shows only what the wallet really holds on-chain", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-q-ready-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const configDir = join(root, "plans");
  const secrets = join(root, "secrets");
  for (const d of [wizard, configDir, secrets]) await mkdir(d, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const now = dayAt(2);
  chain.clock = now;
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    configurationRoot: configDir,
    chain,
    clock: () => now,
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  // Scanned member holds 400 coins on-chain and 1000 undelivered on server (total 1400).
  chain.held_.set(MEMBER_WALLET.toLowerCase(), 400);
  await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "q-d0",
    at: dayAt(0),
  });
  await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });

  // Unpaused: full 1400 is ready ("ok").
  const normal = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(normal.status, 200);
  assert.equal(normal.body.coins, 1400);
  assert.deepEqual(normal.body.ready, {
    coins: 1400,
    moreTomorrow: false,
    reason: "ok",
  });

  // Local delivery pause (on-chain paused = false): ready shows ONLY wallet's 400.
  await host.service.owner.setDeliveryPaused({ paused: true });
  const locallyPaused = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(locallyPaused.status, 200);
  assert.equal(locallyPaused.body.coins, 1400);
  assert.deepEqual(locallyPaused.body.ready, {
    coins: 400,
    moreTomorrow: false,
    reason: "paused",
  });

  // Upgrade hold (local unpaused, on-chain unpaused): ready shows ONLY wallet's 400.
  await host.service.owner.setDeliveryPaused({ paused: false });
  await writeFile(
    join(configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );
  const upgradeHeld = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(upgradeHeld.status, 200);
  assert.equal(upgradeHeld.body.coins, 1400);
  assert.deepEqual(upgradeHeld.body.ready, {
    coins: 400,
    moreTomorrow: false,
    reason: "paused",
  });

  // On-chain paused: ready also shows ONLY wallet's 400.
  await unlink(join(configDir, UPGRADE_JOURNAL));
  chain.onChainPaused = true;
  const onChainPausedView = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(onChainPausedView.status, 200);
  assert.equal(onChainPausedView.body.coins, 1400);
  assert.deepEqual(onChainPausedView.body.ready, {
    coins: 400,
    moreTomorrow: false,
    reason: "paused",
  });

  // Deliver the 1000 server coins so the wallet holds all 1400 on-chain.
  chain.onChainPaused = false;
  assert.equal(
    (
      await host.post("/v1/member/deliver", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: MEMBER_WALLET,
      })
    ).status,
    200,
  );
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 1400);

  // Now while locally paused OR upgrade-held, wallet already holds the full
  // balance: ready shows 1400 with reason "ok" (not "paused").
  await host.service.owner.setDeliveryPaused({ paused: true });
  const pausedAllHeld = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(pausedAllHeld.status, 200);
  assert.equal(pausedAllHeld.body.coins, 1400);
  assert.deepEqual(pausedAllHeld.body.ready, {
    coins: 1400,
    moreTomorrow: false,
    reason: "ok",
  });

  await host.service.owner.setDeliveryPaused({ paused: false });
  await writeFile(
    join(configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );
  const heldAllHeld = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(heldAllHeld.status, 200);
  assert.equal(heldAllHeld.body.coins, 1400);
  assert.deepEqual(heldAllHeld.body.ready, {
    coins: 1400,
    moreTomorrow: false,
    reason: "ok",
  });
});

test("owner.readPicture reads stored JPEG bytes lazily without creating files and returns null on invalid hashes or degraded port", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-pic-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => host.close());

  const zeroHash = "0".repeat(64);
  // Before setup: returns null and leaves zero coin files on disk.
  assert.equal(await host.service.owner.readPicture(zeroHash), null);
  for (const bad of ["", "not-a-hash", "A".repeat(64), "../secret"]) {
    assert.equal(await host.service.owner.readPicture(bad), null);
  }
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  // After skip({ input: { pictureHash: jpeg } }): returns exact JPEG bytes.
  await host.service.owner.skip({ input: { name: "Draft", pictureHash: jpeg } });
  const afterSkip = await host.service.owner.read();
  const skipHash = afterSkip.skippedInput?.pictureHash;
  assert.ok(skipHash && /^[0-9a-f]{64}$/.test(skipHash));
  const skipBytes = await host.service.owner.readPicture(skipHash);
  assert.ok(skipBytes instanceof Uint8Array && skipBytes.length > 0);
  assert.equal(
    createHash("sha256").update(skipBytes).digest("hex"),
    skipHash,
  );
  assert.equal(await host.service.owner.readPicture(zeroHash), null);
  assert.equal(await host.service.owner.readPicture("INVALID"), null);

  // Degraded owner port always returns null without throwing.
  const { degradedCoinOwnerPort } = await import(
    "../deploy/linux/community-coin-port.ts"
  );
  const degraded = degradedCoinOwnerPort(
    "coin_key_missing",
    "test",
    TEST_CHAIN_ID,
  );
  assert.equal(await degraded.readPicture(skipHash), null);
  assert.equal(await degraded.readPicture("bad"), null);
});

test("failed first socket bind or onStorageReady retries cleanly on the next request without restart", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-retry-bind-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  await mkdir(wizard, { mode: 0o700 });

  const chain = new PretendChain();
  let readyAttempts = 0;
  let shouldFail = true;
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    clock: () => dayAt(2),
    resolveOwner: () => OWNER,
    getExistingStorage: () =>
      openExistingCoinStorage({
        wizardDirectory: wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    ensureStorage: () =>
      ensureCoinStorage({
        wizardDirectory: wizard,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      }),
    openProgram: (storage, hooks) =>
      createCoinProgramAdapter(storage, {
        chain: chain as unknown as Chain,
        beforeSend: hooks.beforeSend,
        ...(hooks.shutdownSignal
          ? { shutdownSignal: hooks.shutdownSignal }
          : {}),
      }),
    onStorageReady: async () => {
      readyAttempts += 1;
      if (shouldFail) throw new Error("socket_bind_failed_once");
    },
  });
  t.after(() => service.close());

  const draft = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: "",
    dollars: 50,
    perDay: 1000,
    streak: true,
  };
  await assert.rejects(
    () => service.owner.keep({ draft }),
    /socket_bind_failed_once/,
  );
  assert.equal(readyAttempts, 1);

  // Still failing: a second call must retry onStorageReady instead of treating
  // the cached session as ready.
  await assert.rejects(() => service.owner.read(), /socket_bind_failed_once/);
  assert.equal(readyAttempts, 2);

  // Once the transient bind fault clears, recovery succeeds without restart and
  // subsequent calls do not re-run onStorageReady.
  shouldFail = false;
  const kept = await service.owner.keep({ draft });
  assert.equal(kept.draft.symbol, "HARBOR");
  assert.equal(readyAttempts, 3);
  const view = await service.owner.read();
  assert.equal(view.status, "not-finished");
  assert.equal(readyAttempts, 3);
});

test("ETH and USDm send/prepare and member/outcome parse decimal text directly to exact wei without float distortion", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-dec-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  // 0.1 ETH as string and as number both map to exact 100000000000000000 wei (never ...006).
  for (const amount of ["0.1", 0.1]) {
    const ethRes = await host.post("/v1/send/prepare", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      token: "eth",
      to: RECIPIENT,
      amount,
    });
    assert.equal(ethRes.status, 200);
    const calls = ethRes.body.calls as Array<{ value: string }>;
    assert.equal(calls[0]!.value, "100000000000000000");
  }

  // Exact 18-decimal Max precision beyond IEEE-754 float accuracy.
  const ethMax = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    token: "eth",
    to: RECIPIENT,
    amount: "100.000000000000000001",
  });
  assert.equal(ethMax.status, 200);
  assert.equal(
    (ethMax.body.calls as Array<{ value: string }>)[0]!.value,
    "100000000000000000001",
  );

  // Exact 18-decimal USDm transfer calldata and outcome matching.
  const usdmSend = await host.post("/v1/send/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    token: "usdm",
    to: RECIPIENT,
    amount: "0.123456789012345678",
  });
  assert.equal(usdmSend.status, 200);
  const usdmCall = (usdmSend.body.calls as Array<{ data: Hex }>)[0]!;
  const decoded = decodeFunctionData({ abi: erc20Abi, data: usdmCall.data });
  if (decoded.functionName !== "transfer") {
    assert.fail(`expected transfer, got ${decoded.functionName}`);
  }
  assert.equal(decoded.args[1], 123456789012345678n);

  const txHash = ("0x" + "55".repeat(32)) as Hex;
  chain.transferLogs.push({
    address: networks.test.usdm,
    transactionHash: txHash,
    blockNumber: chain.now,
    args: { from: MEMBER_WALLET, to: RECIPIENT, value: 123456789012345678n },
  });
  const usdmOutcome = await host.post("/v1/member/outcome", {
    communityId: COMMUNITY_ID,
    wallet: MEMBER_WALLET,
    token: "usdm",
    to: RECIPIENT,
    amount: "0.123456789012345678",
    since: String(chain.now),
  });
  assert.equal(usdmOutcome.status, 200);
  assert.deepEqual(usdmOutcome.body, { status: "confirmed", txHash });

  // Invalid decimal strings are refused with 400 amount_invalid.
  for (const bad of ["0", "0.0", "-0.1", "0.1234567890123456789", "1e-5", "abc"]) {
    const res = await host.post("/v1/send/prepare", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      token: "usdm",
      to: RECIPIENT,
      amount: bad,
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "amount_invalid");
  }
});

test("plain skip without entered input creates no coin folder, key, database, or chain client", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-skip-plain-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "skip-key",
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const policyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "1".repeat(64),
    bootstrapSourceDigest: "0x" + "2".repeat(64),
    installationId: "inst-skip",
    generation: 1,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_900_000_000_000,
    origin: "https://community.example",
    hostFingerprint: "fp-skip",
    graph: {
      installationId: "inst-skip",
      durableScope: SCOPE,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        database: "/var/lib/pirate/db",
        objects: "/var/lib/pirate/objects",
        jobs: "/var/lib/pirate/jobs",
        scheduler: "/var/lib/pirate/scheduler",
        readiness: "/var/lib/pirate/readiness",
      },
      socket: "/run/pirate/startup.sock",
      applicationBindings: [],
      actors: [],
      requiredRoles: [],
      queueConfiguration: { scope: SCOPE },
      maintenanceConfiguration: { scope: SCOPE },
      allowedOrigins: [],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe.json",
      readbackKeyFile: readbackKey,
    },
    target: {
      schema: "pirate.linux-installed-target/1",
      installationId: "inst-skip",
      stateRoot: root,
      containers: [],
    } as unknown as Web2RuntimeBindingPolicy["target"],
    ingress: {} as Web2RuntimeBindingPolicy["ingress"],
    currentAdmissionFile: join(root, "admission.json"),
    bindingDirectory: root,
    privatePractice: { dance: {} as never } as never,
    nativeRuntimeDirectory: root,
  };
  const signedPolicy = signRecord(
    policyBody,
    trust,
    privateKey.export({ format: "der", type: "pkcs8" }),
  );

  let chainConstructed = 0;
  const opened = await openInstalledCommunityCoin(
    wizard,
    {
      policy: signedPolicy,
      trust,
      lease: {
        installationId: "inst-skip",
        assertHeld: async () => {},
      } as never,
    },
    {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      createChain: () => {
        chainConstructed += 1;
        return new PretendChain() as unknown as Chain;
      },
    },
  );
  t.after(() => opened.close());

  for (const args of [
    undefined,
    {},
    { input: {} },
    { input: { name: "   ", symbol: "", pictureHash: "" } },
  ]) {
    const res = await opened.owner.skip(args);
    assert.deepEqual(res, { status: "not-set-up", stepSkipped: true });
    assert.equal(chainConstructed, 0);
    await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });
  }

  // Skipping with actual partial entry persists it normally.
  const partial = await opened.owner.skip({ input: { name: "Half Typed" } });
  assert.deepEqual(partial, { status: "not-finished", stepSkipped: true });
  assert.deepEqual((await opened.owner.read()).skippedInput, {
    name: "Half Typed",
  });
});

test("status reports actual on-chain paused state and degrades to null when RPC is unavailable", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-status-pause-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  const getStatus = async () => {
    const res = await fetchCommunityCoinSocket(
      host.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        live: boolean;
        coin?: { paused: boolean | null; deliveryPaused: boolean };
      },
    };
  };

  assert.equal((await getStatus()).body.coin?.paused, false);
  chain.onChainPaused = true;
  assert.equal((await getStatus()).body.coin?.paused, true);
  chain.rpcFails = true;
  const offline = await getStatus();
  assert.equal(offline.status, 200);
  assert.equal(offline.body.live, true);
  assert.equal(offline.body.coin?.paused, null);
  const offlineView = await host.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(offlineView.status, 200);
  assert.equal(
    (offlineView.body.coin as { paused: boolean | null }).paused,
    null,
  );
});

test("prepareSwap uses a single price quote so minDollars matches the decoded swap call", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-swap-one-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const realChain = new Chain(networks.test);
  const chain = new PretendChain();
  chain.swap = (member, coin, coins, leastDollars) =>
    realChain.swap(member, coin, coins, leastDollars);

  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);
  await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });
  chain.held_.set(MEMBER_WALLET.toLowerCase(), 20_000);

  // Price falls on every worth() call ($11 -> $10): prepareSwap must call worth
  // only ONCE, and minDollars must match exactInput.amountOutMinimum in calls[1].
  let worthCalls = 0;
  const prices = [11, 10, 8];
  chain.worth = async () => prices[Math.min(worthCalls++, prices.length - 1)]!;

  const swapRes = await host.post("/v1/swap/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    coins: 10_000,
    shownDollars: 10,
  });
  assert.equal(swapRes.status, 200);
  assert.equal(worthCalls, 1);
  assert.equal(swapRes.body.quotedDollars, 11);
  assert.equal(swapRes.body.minDollars, 11 * 0.995);

  const routerAbi = parseAbi([
    "struct Path { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }",
    "function exactInput(Path) payable returns (uint256)",
  ]);
  const calls = swapRes.body.calls as Array<{ to: Address; data: Hex }>;
  const decoded = decodeFunctionData({ abi: routerAbi, data: calls[1]!.data });
  assert.equal(decoded.functionName, "exactInput");
  assert.equal(
    decoded.args[0].amountOutMinimum,
    parseEther((swapRes.body.minDollars as number).toFixed(18)),
  );

  // Falling below 0.5% tolerance returns 409 price_changed with currentDollars.
  worthCalls = 2;
  const changed = await host.post("/v1/swap/prepare", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    coins: 10_000,
    shownDollars: 10,
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, "price_changed");
  assert.equal(changed.body.currentDollars, 8);
});

test("restored server after partial payment counts only the unpaid increase against purse stock", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-k-partial-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryWizard = join(root, "primary");
  const restoredWizard = join(root, "restored");
  const primarySecrets = join(root, "primary-secrets");
  const restoredSecrets = join(root, "restored-secrets");
  for (const d of [
    primaryWizard,
    restoredWizard,
    primarySecrets,
    restoredSecrets,
  ]) {
    await mkdir(d, { mode: 0o700 });
  }
  const primaryKey = join(primarySecrets, "readback.key");
  const restoredKey = join(restoredSecrets, "readback.key");
  await writeFile(primaryKey, "0".repeat(64), { mode: 0o600 });
  await writeFile(restoredKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  chain.clock = dayAt(2);
  const primary = await startRealCoinHost({
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => primary.close());
  await launchCoinViaOwner(primary, chain, 1000);
  await primary.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });

  // Snapshot before MEMBER_1 earns day 0 (1000).
  await snapshotLiveCoinBackup(primaryWizard, restoredWizard);

  // Primary records day 0 (1000) and pays 400 under daily ceiling, leaving 600 in purse.
  assert.equal(
    (
      await primary.post("/v1/completions", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "study",
        source: "k-d0-primary",
        at: dayAt(0),
      })
    ).status,
    200,
  );
  chain.ceiling = 400;
  const partialDeliver = await primary.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(partialDeliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 400);
  assert.equal(chain.held_.get(REWARDS_ADDR.toLowerCase()), 600);
  await primary.close();

  // Restore copy and replay day 0: 600 left in purse covers the unpaid 600 increase,
  // member ends with 1000, and the 400 does not count against later days.
  const restored = await startRealCoinHost({
    wizard: restoredWizard,
    readbackKeyFile: restoredKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => restored.close());

  const replayed = await restored.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "k-d0-replayed",
    at: dayAt(0),
  });
  assert.equal(replayed.status, 200);
  assert.equal(replayed.body.coins, 1000);
  assert.equal(replayed.body.empty, false);

  chain.used = 0;
  chain.ceiling = 1_000_000;
  const finishDeliver = await restored.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(finishDeliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 1000);
  assert.equal(chain.held_.get(REWARDS_ADDR.toLowerCase()), 0);
});

test("shutdown finishes within 5s when the chain never answers and rechecks shutdown right before signing and sending", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-n-hang-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700 });
  await mkdir(secrets, { mode: 0o700 });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  // Seed a live coin and one scanned member with earned coins.
  const seedChain = new PretendChain();
  const now = dayAt(2);
  seedChain.clock = now;
  const seeder = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain: seedChain,
    clock: () => now,
  });
  t.after(() => seeder.close());
  await launchCoinViaOwner(seeder, seedChain, 50_000);
  await seeder.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "hang-d0",
    at: dayAt(0),
  });
  await seeder.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });
  await seeder.close();

  // Sub-case A: chain NEVER answers look, block, leftToday, paid, or time.
  // Startup catchUp(), a background delivery sweep, and a queued /v1/member/deliver
  // are all parked on hung RPCs; shutdown must finish well under 5 seconds.
  const hungChain = new PretendChain();
  let lookEntered = 0;
  let notifyLook: (() => void) | undefined;
  const sawLook = new Promise<void>((resolve) => {
    notifyLook = resolve;
  });
  hungChain.look = () => {
    lookEntered += 1;
    notifyLook?.();
    return new Promise(() => {});
  };
  hungChain.block = () => new Promise(() => {});
  hungChain.leftToday = () => new Promise(() => {});
  hungChain.paid = () => new Promise(() => {});
  hungChain.time = () => new Promise(() => {});

  const hungHost = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    chain: hungChain,
    clock: () => now,
  });
  t.after(() => hungHost.close());
  await sawLook;
  assert.ok(lookEntered >= 1);

  // Trigger a background sweep AND a queued member delivery while the chain never answers.
  const sweepRes = await hungHost.post("/v1/delivery/run", {
    communityId: COMMUNITY_ID,
  });
  assert.equal(sweepRes.status, 200);
  const deliverPending = hungHost.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  await delay(40);

  const stopBegan = performance.now();
  await hungHost.close();
  const stopMs = performance.now() - stopBegan;
  assert.ok(
    stopMs < 5_000,
    `shutdown with unresponsive chain must finish in <= 5s (took ${Math.round(stopMs)}ms)`,
  );
  await deliverPending.catch(() => {});

  // Sub-case B: beginShutdown() fires while an async pre-sign / pre-send guard
  // (e.g. lease check) is awaiting, and the guard resolves normally afterwards:
  // synchronous recheck right before signTypedData and writeContract refuses both.
  const storage = await openExistingCoinStorage({
    wizardDirectory: wizard,
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
  });
  assert.ok(storage);
  t.after(() => storage.close());

  for (const stage of ["sign", "send"] as const) {
    const ac = new AbortController();
    let guardCalls = 0;
    let signCalls = 0;
    let writeCalls = 0;
    const baseWallet = serverWallet(networks.test, storage.account);
    const instrumentedWallet = new Proxy(baseWallet, {
      get(target, prop) {
        if (prop === "signTypedData") {
          return async (...args: unknown[]) => {
            signCalls += 1;
            return (target.signTypedData as (...a: unknown[]) => Promise<Hex>)(
              ...args,
            );
          };
        }
        if (prop === "writeContract") {
          return async () => {
            writeCalls += 1;
            return ("0x" + "11".repeat(32)) as Hex;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const probeChain = new PretendChain();
    probeChain.clock = now;
    probeChain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000);
    // Exercise both signTypedData and writeContract on the wrapped server wallet.
    probeChain.deliver = async (srv, rewards, s) => {
      const w = srv as typeof baseWallet;
      const sig = await w.signTypedData({
        account: w.account!,
        domain: {
          name: "DailyRewards",
          version: "1",
          chainId: TEST_CHAIN_ID,
          verifyingContract: rewards,
        },
        types: {
          Send: [
            { name: "id", type: "bytes32" },
            { name: "to", type: "address" },
            { name: "amount", type: "uint256" },
          ],
        },
        primaryType: "Send",
        message: {
          id: s.id,
          to: s.to,
          amount: BigInt(s.coins) * E18,
        },
      });
      await w.writeContract({
        address: rewards,
        abi: rewardsAbi,
        functionName: "send",
        args: [s.id, s.to, BigInt(s.coins) * E18, sig],
        account: w.account!,
        chain: w.chain,
      } as any);
    };

    // Abort right before signTypedData (stage "sign") or right before writeContract
    // (stage "send") WHILE the async beforeSend guard is resolving normally.
    // Call order: 1 = #step mayPay, 2 = wrapChain.deliver beforeSend,
    // 3 = wrapServer.signTypedData beforeSend, 4 = wrapServer.writeContract beforeSend.
    const abortAtCall = stage === "sign" ? 3 : 4;
    const adapter = createCoinProgramAdapter(storage, {
      chain: probeChain as unknown as Chain,
      server: instrumentedWallet,
      shutdownSignal: ac.signal,
      beforeSend: async () => {
        guardCalls += 1;
        if (guardCalls === abortAtCall) {
          // Simulate shutdown arriving while the async guard is in flight, then
          // the guard finishing without throwing on its own.
          await Promise.resolve();
          ac.abort();
        }
      },
    });
    await assert.rejects(() => adapter.deliver(MEMBER_1), /coin_stopping/);
    adapter.close();
    if (stage === "sign") {
      assert.equal(signCalls, 0);
      assert.equal(writeCalls, 0);
    } else {
      assert.equal(signCalls, 1);
      assert.equal(writeCalls, 0);
    }
  }
});

test("installed coin start survives first socket bind failure and retries with 1s, 2s, 4s ... 60s backoff", { timeout: 45_000 }, async (t) => {
  // Sub-case A: real openInstalledCommunityCoinOrDegrade + real listenCommunityCoin
  // when the socket directory initially rejects binding (mode 0755), recovering
  // automatically after the 1s retry once permissions are fixed.
  {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "coin-bind-real-")),
    );
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const secrets = join(root, "secrets");
    await mkdir(wizard, { mode: 0o700 });
    await mkdir(secrets, { mode: 0o755 });
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const trust: TrustAnchor = {
      keyId: "bind-real-key",
      spki: publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64"),
    };
    const policyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: "0x" + "1".repeat(64),
      bootstrapSourceDigest: "0x" + "2".repeat(64),
      installationId: "inst-bind-real",
      generation: 1,
      issuedAt: 1_800_000_000_000,
      expiresAt: 1_900_000_000_000,
      origin: "https://community.example",
      hostFingerprint: "fp-bind",
      graph: {
        installationId: "inst-bind-real",
        durableScope: SCOPE,
        releaseRoot: "/opt/pirate/release",
        schemaPath: "/opt/pirate/release/workerd.capnp",
        stateRoots: {
          database: "/var/lib/pirate/db",
          objects: "/var/lib/pirate/objects",
          jobs: "/var/lib/pirate/jobs",
          scheduler: "/var/lib/pirate/scheduler",
          readiness: "/var/lib/pirate/readiness",
        },
        socket: "/run/pirate/startup.sock",
        applicationBindings: [],
        actors: [],
        requiredRoles: [],
        queueConfiguration: { scope: SCOPE },
        maintenanceConfiguration: { scope: SCOPE },
        allowedOrigins: [],
        secretBindings: [],
        listenAddress: "127.0.0.1:8443",
        tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
        migrationPlanFile: "/opt/pirate/release/migration-plan.json",
        probePlanFile: "/opt/pirate/release/probe.json",
        readbackKeyFile: readbackKey,
      },
      target: {
        schema: "pirate.linux-installed-target/1",
        installationId: "inst-bind-real",
        stateRoot: root,
        containers: [],
      } as unknown as Web2RuntimeBindingPolicy["target"],
      ingress: {} as Web2RuntimeBindingPolicy["ingress"],
      currentAdmissionFile: join(root, "admission.json"),
      bindingDirectory: root,
      privatePractice: { dance: {} as never } as never,
      nativeRuntimeDirectory: root,
    };
    const signedPolicy = signRecord(
      policyBody,
      trust,
      privateKey.export({ format: "der", type: "pkcs8" }),
    );

    const opened = await openInstalledCommunityCoinOrDegrade(
      wizard,
      {
        policy: signedPolicy,
        trust,
        lease: {
          installationId: "inst-bind-real",
          assertHeld: async () => {},
        } as never,
      },
      {
        communityId: COMMUNITY_ID,
        resolveOwner: () => OWNER,
        createChain: () => new PretendChain() as unknown as Chain,
      },
    );
    t.after(() => opened.close());

    // Service stays alive (not permanently degraded) while the socket retries.
    assert.equal(opened.degraded, false);
    assert.equal(opened.socketPath, null);
    assert.equal((await opened.owner.read()).available, true);

    // Fix directory permissions; the scheduled 1s retry binds the real socket.
    await chmod(secrets, 0o700);
    for (let i = 0; i < 60 && opened.socketPath === null; i++) {
      await delay(50);
    }
    assert.equal(opened.socketPath, communityCoinSocket(readbackKey));
    const statusRes = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), {
      live: false,
      network: "test",
      chainId: TEST_CHAIN_ID,
    });
    await Promise.all([opened.close(), opened.close()]);
    assert.equal(opened.socketPath, null);
  }

  // Sub-case B: verify exact 1s, 2s, 4s, ..., max 60s exponential backoff
  // schedule through openInstalledCommunityCoinOrDegrade.
  {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "coin-bind-backoff-")),
    );
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const secrets = join(root, "secrets");
    await mkdir(wizard, { mode: 0o700 });
    await mkdir(secrets, { mode: 0o700 });
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const trust: TrustAnchor = {
      keyId: "bind-backoff-key",
      spki: publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64"),
    };
    const policyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: "0x" + "1".repeat(64),
      bootstrapSourceDigest: "0x" + "2".repeat(64),
      installationId: "inst-bind-backoff",
      generation: 1,
      issuedAt: 1_800_000_000_000,
      expiresAt: 1_900_000_000_000,
      origin: "https://community.example",
      hostFingerprint: "fp-backoff",
      graph: {
        installationId: "inst-bind-backoff",
        durableScope: SCOPE,
        releaseRoot: "/opt/pirate/release",
        schemaPath: "/opt/pirate/release/workerd.capnp",
        stateRoots: {
          database: "/var/lib/pirate/db",
          objects: "/var/lib/pirate/objects",
          jobs: "/var/lib/pirate/jobs",
          scheduler: "/var/lib/pirate/scheduler",
          readiness: "/var/lib/pirate/readiness",
        },
        socket: "/run/pirate/startup.sock",
        applicationBindings: [],
        actors: [],
        requiredRoles: [],
        queueConfiguration: { scope: SCOPE },
        maintenanceConfiguration: { scope: SCOPE },
        allowedOrigins: [],
        secretBindings: [],
        listenAddress: "127.0.0.1:8443",
        tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
        migrationPlanFile: "/opt/pirate/release/migration-plan.json",
        probePlanFile: "/opt/pirate/release/probe.json",
        readbackKeyFile: readbackKey,
      },
      target: {
        schema: "pirate.linux-installed-target/1",
        installationId: "inst-bind-backoff",
        stateRoot: root,
        containers: [],
      } as unknown as Web2RuntimeBindingPolicy["target"],
      ingress: {} as Web2RuntimeBindingPolicy["ingress"],
      currentAdmissionFile: join(root, "admission.json"),
      bindingDirectory: root,
      privatePractice: { dance: {} as never } as never,
      nativeRuntimeDirectory: root,
    };
    const signedPolicy = signRecord(
      policyBody,
      trust,
      privateKey.export({ format: "der", type: "pkcs8" }),
    );

    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => t.mock.timers.reset());
    let elapsed = 0;
    let lastAttemptAt = 0;
    let attempts = 0;
    const gaps: number[] = [];

    const opened = await openInstalledCommunityCoinOrDegrade(
      wizard,
      {
        policy: signedPolicy,
        trust,
        lease: {
          installationId: "inst-bind-backoff",
          assertHeld: async () => {},
        } as never,
      },
      {
        communityId: COMMUNITY_ID,
        resolveOwner: () => OWNER,
        createChain: () => new PretendChain() as unknown as Chain,
        listenSocket: async (keyFile) => {
          attempts += 1;
          if (attempts > 1) gaps.push(elapsed - lastAttemptAt);
          lastAttemptAt = elapsed;
          if (attempts <= 8) throw new Error("transient_bind_error");
          return {
            socketPath: communityCoinSocket(keyFile),
            close: async () => {},
          };
        },
      },
    );
    t.after(() => opened.close());

    assert.equal(opened.degraded, false);
    assert.equal(opened.socketPath, null);
    assert.equal(attempts, 1);

    while (opened.socketPath === null && elapsed < 250_000) {
      elapsed += 500;
      t.mock.timers.tick(500);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(opened.socketPath, communityCoinSocket(readbackKey));
    assert.equal(attempts, 9);
    assert.deepEqual(gaps, [
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      32_000,
      60_000,
      60_000,
    ]);
    t.mock.timers.reset();
  }
});

function createSignedCoinTestBinding(input: {
  root: string;
  plansDir: string;
  maintenanceDir: string;
  readbackKeyFile: string;
  installationId: string;
}) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: `${input.installationId}-key`,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const policyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "1".repeat(64),
    bootstrapSourceDigest: "0x" + "2".repeat(64),
    installationId: input.installationId,
    generation: 1,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_900_000_000_000,
    origin: "https://community.example",
    hostFingerprint: `fp-${input.installationId}`,
    graph: {
      installationId: input.installationId,
      durableScope: SCOPE,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        database: "/var/lib/pirate/db",
        objects: "/var/lib/pirate/objects",
        jobs: "/var/lib/pirate/jobs",
        scheduler: "/var/lib/pirate/scheduler",
        readiness: "/var/lib/pirate/readiness",
        configuration: input.plansDir,
      },
      socket: "/run/pirate/startup.sock",
      applicationBindings: [],
      actors: [],
      requiredRoles: [],
      queueConfiguration: { scope: SCOPE },
      maintenanceConfiguration: { scope: SCOPE },
      allowedOrigins: [],
      secretBindings: [],
      listenAddress: "127.0.0.1:8443",
      tls: { keyFile: "/run/tls.key", certificateFile: "/run/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe.json",
      readbackKeyFile: input.readbackKeyFile,
    },
    target: {
      schema: "pirate.linux-installed-target/1",
      installationId: input.installationId,
      stateRoot: input.root,
      maintenanceDirectory: input.maintenanceDir,
      containers: [],
    } as unknown as Web2RuntimeBindingPolicy["target"],
    ingress: {} as Web2RuntimeBindingPolicy["ingress"],
    currentAdmissionFile: join(input.root, "admission.json"),
    bindingDirectory: input.plansDir,
    privatePractice: { dance: {} as never } as never,
    nativeRuntimeDirectory: input.root,
  };
  const policy = signRecord(
    policyBody,
    trust,
    privateKey.export({ format: "der", type: "pkcs8" }),
  );
  return {
    policy,
    trust,
    lease: {
      installationId: input.installationId,
      assertHeld: async () => {},
    } as never,
  };
}

test("delivery holds enforce upgrade, restore, and return maintenance guards, ignore web2-return-hold.json, and report deliveryHeld/deliveryHoldReason", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-upkeep-holds-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const plans = join(root, "plans");
  const maintenance = join(root, "maintenance");
  const secrets = join(root, "secrets");
  for (const d of [wizard, plans, maintenance, secrets]) {
    await mkdir(d, { mode: 0o700 });
  }
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const now = dayAt(7);
  chain.clock = now;
  const host = await startRealCoinHost({
    wizard,
    readbackKeyFile: readbackKey,
    configurationRoot: plans,
    maintenanceRoot: maintenance,
    chain,
    clock: () => now,
  });
  t.after(() => host.close());
  await launchCoinViaOwner(host, chain);

  // Earn days 0..6 (14,100 coins including day-7 bonus) so swap >= 10,000 is eligible.
  for (let d = 0; d < 7; d++) {
    assert.equal(
      (
        await host.post("/v1/completions", {
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: `hold-d${d}`,
          at: dayAt(d),
        })
      ).status,
      200,
    );
  }
  assert.equal(
    (
      await host.post("/v1/member/palm", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: MEMBER_WALLET,
        subjectHash: SUBJECT_A,
      })
    ).status,
    200,
  );

  const getStatus = async () => {
    const res = await fetchCommunityCoinSocket(
      host.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    return {
      status: res.status,
      body: (await res.json()) as {
        live: boolean;
        coin?: { deliveryPaused: boolean; deliveryHeld: boolean };
      },
    };
  };

  // No hold on disk: deliveryHeld is false, deliveryHoldReason is null.
  assert.equal((await host.service.owner.read()).deliveryHeld, false);
  assert.equal((await host.service.owner.read()).deliveryHoldReason, null);
  assert.equal((await host.service.owner.refresh()).deliveryHeld, false);
  assert.equal((await host.service.owner.refresh()).deliveryHoldReason, null);
  assert.equal((await getStatus()).body.coin?.deliveryHeld, false);

  // plans/web2-return-hold.json must NEVER hold coin deliveries.
  await writeFile(
    join(plans, "web2-return-hold.json"),
    JSON.stringify({ schema: "pirate.web2-return-hold/1" }),
    { mode: 0o600 },
  );
  assert.equal((await host.service.owner.read()).deliveryHeld, false);
  assert.equal((await host.service.owner.read()).deliveryHoldReason, null);
  assert.equal((await getStatus()).body.coin?.deliveryHeld, false);

  const cases: Array<{
    file: string;
    content: string;
    reason: "upgrade" | "restore" | "return";
  }> = [
    {
      file: join(plans, "web2-restore-journal.json"),
      content: JSON.stringify({ phase: "swapping" }),
      reason: "restore",
    },
    {
      file: join(maintenance, "maintenance-guard.json"),
      content: JSON.stringify({ schema: RETURN_GUARD }),
      reason: "return",
    },
    {
      file: join(maintenance, "maintenance-guard.json"),
      content: JSON.stringify({ schema: "pirate.maintenance-guard/1" }),
      reason: "upgrade",
    },
    {
      file: join(plans, "web2-upgrade-journal.json"),
      content: JSON.stringify({ phase: "promoting" }),
      reason: "upgrade",
    },
  ];

  for (const item of cases) {
    await writeFile(item.file, item.content, { mode: 0o600 });
    const readView = await host.service.owner.read();
    assert.equal(readView.deliveryHeld, true);
    assert.equal(readView.deliveryHoldReason, item.reason);
    const refreshedView = await host.service.owner.refresh();
    assert.equal(refreshedView.deliveryHeld, true);
    assert.equal(refreshedView.deliveryHoldReason, item.reason);
    assert.equal((await getStatus()).body.coin?.deliveryHeld, true);

    const deliverRes = await host.post("/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      minCoins: 500,
    });
    assert.equal(deliverRes.status, 503);
    assert.equal(deliverRes.body.error, "coin_delivery_held");

    const swapRes = await host.post("/v1/swap/prepare", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      coins: 10_000,
      shownDollars: 0.1,
    });
    assert.equal(swapRes.status, 503);
    assert.equal(swapRes.body.error, "coin_delivery_held");

    const sendRes = await host.post("/v1/send/prepare", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      token: "coin",
      to: RECIPIENT,
      amount: 500,
    });
    assert.equal(sendRes.status, 503);
    assert.equal(sendRes.body.error, "coin_delivery_held");

    await assert.rejects(
      () => host.service.owner.deliverNow(),
      /coin_delivery_held/,
    );

    const runRes = await host.post("/v1/delivery/run", {
      communityId: COMMUNITY_ID,
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.body.started, false);
    assert.equal(runRes.body.running, false);

    const viewRes = await host.post("/v1/member/view", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
    });
    assert.equal(viewRes.status, 200);
    assert.equal((viewRes.body.ready as { reason?: string })?.reason, "paused");
    assert.equal(chain.deliverCount, 0);

    await unlink(item.file);
  }

  // After removing hold files (with web2-return-hold.json still present),
  // deliveries proceed cleanly.
  assert.equal((await host.service.owner.read()).deliveryHeld, false);
  assert.equal((await host.service.owner.read()).deliveryHoldReason, null);
  const delivered = await host.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(delivered.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 14_100);
});

test("owner.setDeliveryPaused refuses coin_not_live without creating coin storage before launch", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-pause-nolive-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const plans = join(root, "plans");
  const maintenance = join(root, "maintenance");
  const secrets = join(root, "secrets");
  for (const d of [wizard, plans, maintenance, secrets]) {
    await mkdir(d, { mode: 0o700 });
  }
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const binding = createSignedCoinTestBinding({
    root,
    plansDir: plans,
    maintenanceDir: maintenance,
    readbackKeyFile: readbackKey,
    installationId: "inst-pause-nolive",
  });
  let chainConstructed = 0;
  const chain = new PretendChain();
  const opened = await openInstalledCommunityCoin(wizard, binding, {
    communityId: COMMUNITY_ID,
    resolveOwner: () => OWNER,
    clock: () => dayAt(2),
    createChain: () => {
      chainConstructed += 1;
      return chain as unknown as Chain;
    },
  });
  t.after(() => opened.close());

  for (const paused of [true, false]) {
    await assert.rejects(
      () => opened.owner.setDeliveryPaused({ paused }),
      /coin_not_live/,
    );
  }
  assert.equal(chainConstructed, 0);
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  // Draft alone (not yet live) still refuses setDeliveryPaused.
  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: jpeg,
    dollars: 50,
    perDay: 1000,
    streak: true,
  };
  const kept = await opened.owner.keep({ draft: wish });
  await assert.rejects(
    () => opened.owner.setDeliveryPaused({ paused: true }),
    /coin_not_live/,
  );

  // Once live, pause and resume succeed.
  const prepared = await opened.owner.prepareLaunch({
    wish: { ...wish, picture: kept.draft.picture },
  });
  chain.onChainSigner = kept.signerAddress;
  chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
  chain.launchedResult = {
    starter: prepared.starter,
    attempt: prepared.attempt,
    coin: COIN_ADDR,
    rewards: REWARDS_ADDR,
    name: wish.name,
    symbol: wish.symbol,
    at: EPOCH,
  };
  assert.equal((await opened.owner.confirmLaunch()).live, true);
  assert.deepEqual(await opened.owner.setDeliveryPaused({ paused: true }), {
    deliveryPaused: true,
  });
  assert.deepEqual(await opened.owner.setDeliveryPaused({ paused: false }), {
    deliveryPaused: false,
  });
});

test("after a return without live coin state, the service checks the chain before creating files, answers 503 when unreadable or key-missing, and adopts matching local keys", { timeout: 45_000 }, async (t) => {
  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: "",
    dollars: 50,
    perDay: 1000,
    streak: true,
  };

  // Sub-cases A & B: returned via <plans>/web2-return.json with NO coin folder.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-ret-check-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });
    await writeFile(
      join(plans, "web2-return.json"),
      JSON.stringify({
        schema: "pirate.web2-community-return/1",
        copySha256: "a".repeat(64),
      }),
      { mode: 0o600 },
    );

    const chain = new PretendChain();
    chain.rpcFails = true;
    const binding = createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-ret-a",
    });
    const opened = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => chain as unknown as Chain,
    });
    t.after(() => opened.close());

    // Sub-case A: chain cannot be read -> create NOTHING, answer 503 everywhere.
    const refreshOffline = await opened.owner.refresh();
    assert.equal(refreshOffline.status, "not-set-up");
    assert.equal(refreshOffline.returnCheckNeeded, true);
    assert.equal(refreshOffline.foundOnChain, null);
    for (const op of [
      () => opened.owner.keep({ draft: wish }),
      () => opened.owner.skip({ input: { name: "Draft" } }),
      () => opened.owner.funds({ dollars: 50, what: "launch" }),
      () => opened.owner.prepareLaunch({ wish }),
      () => opened.owner.confirmLaunch(),
    ]) {
      await assert.rejects(op, (err: unknown) => {
        return (
          err instanceof Error &&
          err.message === "no_connection" &&
          (err as { status?: number }).status === 503
        );
      });
    }
    const statusOffline = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    assert.equal(statusOffline.status, 503);
    assert.deepEqual(await statusOffline.json(), { error: "no_connection" });
    const compOffline = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "ret-offline-1",
          at: dayAt(0),
        }),
      }),
    );
    assert.equal(compOffline.status, 503);
    assert.deepEqual(await compOffline.json(), { error: "no_connection" });
    await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

    // Sub-case B: chain answers with an existing launch while local coin folder
    // is absent -> create NOTHING, owner gets status key-missing / 409, socket
    // gets 503 coin_key_missing_on_return (never 409 coin_not_live).
    chain.rpcFails = false;
    chain.onChainSigner = ("0x" + "99".repeat(20)) as Address;
    chain.launchedResult = {
      starter: STARTER_ADDR,
      attempt: ("0x" + "88".repeat(32)) as Hex,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: "Harbor Lights",
      symbol: "HARBOR",
      at: EPOCH,
    };
    const refreshFound = await opened.owner.refresh();
    assert.equal(refreshFound.status, "key-missing");
    assert.equal(refreshFound.error, "coin_key_missing_on_return");
    assert.deepEqual(refreshFound.foundOnChain, {
      address: COIN_ADDR.toLowerCase(),
      rewards: REWARDS_ADDR.toLowerCase(),
      starter: STARTER_ADDR.toLowerCase(),
      signer: ("0x" + "99".repeat(20)).toLowerCase(),
      name: "Harbor Lights",
      symbol: "HARBOR",
      launchedAt: EPOCH,
    });
    const readFound = await opened.owner.read();
    assert.equal(readFound.status, "key-missing");
    assert.equal(readFound.error, "coin_key_missing_on_return");
    for (const op of [
      () => opened.owner.keep({ draft: wish }),
      () => opened.owner.skip({ input: { name: "Draft" } }),
      () => opened.owner.funds({ dollars: 50, what: "launch" }),
      () => opened.owner.prepareLaunch({ wish }),
      () => opened.owner.confirmLaunch(),
    ]) {
      await assert.rejects(op, (err: unknown) => {
        return (
          err instanceof Error &&
          err.message === "coin_key_missing_on_return" &&
          (err as { status?: number }).status === 409
        );
      });
    }
    const statusMissing = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    assert.equal(statusMissing.status, 503);
    assert.deepEqual(await statusMissing.json(), {
      error: "coin_key_missing_on_return",
    });
    const compMissing = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "ret-missing-1",
          at: dayAt(0),
        }),
      }),
    );
    assert.equal(compMissing.status, 503);
    assert.deepEqual(await compMissing.json(), {
      error: "coin_key_missing_on_return",
    });
    await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });
  }

  // Sub-case C: returned via <stateRoot>/returned/placed.json, chain cleanly
  // answers null -> creation is allowed and socket answers normal no-coin responses.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-ret-absent-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    const returnedDir = join(root, "returned");
    for (const d of [wizard, plans, maintenance, secrets, returnedDir]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });
    await writeFile(
      join(returnedDir, "placed.json"),
      JSON.stringify({ copySha256: "a".repeat(64) }),
      { mode: 0o600 },
    );

    const chain = new PretendChain();
    chain.launchedResult = null;
    const binding = createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-ret-c",
    });
    const opened = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => chain as unknown as Chain,
    });
    t.after(() => opened.close());

    const refreshed = await opened.owner.refresh();
    assert.equal(refreshed.status, "not-set-up");
    assert.equal(refreshed.returnCheckNeeded, false);
    assert.equal(refreshed.foundOnChain, null);
    const statusRes = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), {
      live: false,
      network: "test",
      chainId: TEST_CHAIN_ID,
    });
    const kept = await opened.owner.keep({ draft: wish });
    assert.equal(kept.draft.symbol, "HARBOR");
  }

  // Sub-case D: returned pre-launch copy WITH local draft + signer key.
  // Mismatched on-chain signer -> key-missing; matching signer -> adopts live coin.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-ret-draft-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const binding = createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-ret-d",
    });
    const seedChain = new PretendChain();
    const seeder = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => seedChain as unknown as Chain,
    });
    t.after(() => seeder.close());
    const kept = await seeder.owner.keep({ draft: wish });
    await seeder.close();

    // Mark server as returned while coin launched on chain after the copy.
    await writeFile(
      join(plans, "web2-return.json"),
      JSON.stringify({
        schema: "pirate.web2-community-return/1",
        copySha256: "b".repeat(64),
      }),
      { mode: 0o600 },
    );

    const chain = new PretendChain();
    chain.clock = dayAt(2);
    chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
    chain.launchedResult = {
      starter: STARTER_ADDR,
      attempt: ("0x" + "77".repeat(32)) as Hex,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: wish.name,
      symbol: wish.symbol,
      at: EPOCH,
    };

    // D1: On-chain signer differs from local signer.hex -> key-missing + 503 on socket,
    // and ordinary confirmLaunch ALSO refuses coin_key_missing_on_return.
    chain.onChainSigner = ("0x" + "cc".repeat(20)) as Address;
    const mismatchHost = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => chain as unknown as Chain,
    });
    t.after(() => mismatchHost.close());
    const mismatchView = await mismatchHost.owner.refresh();
    assert.equal(mismatchView.status, "key-missing");
    assert.equal(mismatchView.error, "coin_key_missing_on_return");
    await assert.rejects(
      () => mismatchHost.owner.confirmLaunch(),
      /coin_key_missing_on_return/,
    );
    const mismatchStatus = await fetchCommunityCoinSocket(
      mismatchHost.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    assert.equal(mismatchStatus.status, 503);
    await mismatchHost.close();

    // D2: On-chain signer matches local signer.hex -> adopts live coin cleanly!
    // Return day D = 2 is closed (0 coins, streak goes on); day 3 earns in full.
    chain.onChainSigner = kept.signerAddress;
    const matchHost = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => chain.clock,
      createChain: () => chain as unknown as Chain,
    });
    t.after(() => matchHost.close());
    const matchView = await matchHost.owner.refresh();
    assert.equal(matchView.status, "live");
    assert.equal(matchView.coin?.address, COIN_ADDR.toLowerCase());
    const liveStatus = await fetchCommunityCoinSocket(
      matchHost.socketPath!,
      new Request("https://coin.internal/v1/status", { method: "GET" }),
    );
    assert.equal(liveStatus.status, 200);
    assert.equal(((await liveStatus.json()) as { live: boolean }).live, true);
    const compClosed = await fetchCommunityCoinSocket(
      matchHost.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "ret-adopted-d2-closed",
          at: dayAt(2),
        }),
      }),
    );
    assert.equal(compClosed.status, 200);
    const closedBody = (await compClosed.json()) as {
      coins: number;
      empty: boolean;
      closed?: boolean;
      streak: number;
    };
    assert.equal(closedBody.coins, 0);
    assert.equal(closedBody.empty, false);
    assert.equal(closedBody.closed, true);
    assert.equal(closedBody.streak, 1);

    chain.clock = dayAt(3);
    const compOpen = await fetchCommunityCoinSocket(
      matchHost.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "ret-adopted-d3",
          at: dayAt(3),
        }),
      }),
    );
    assert.equal(compOpen.status, 200);
    assert.equal(((await compOpen.json()) as { coins: number }).coins, 1100);
  }

  // Sub-case E (DECISION-2 point 4): returned pre-launch copy WITH bare key
  // (created via partial skip, zero draft, zero attempts) whose signer matches
  // on-chain Rewards.signer. While chain is unreadable, completions get 503
  // (never final 409). Once chain answers, owner.keep/prepareLaunch take over
  // the live coin and refuse 409 coin_already_live without making a second coin,
  // and completions succeed with 200.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-ret-bare-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    const binding = createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-ret-e",
    });
    const seedChain = new PretendChain();
    const seeder = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => seedChain as unknown as Chain,
    });
    t.after(() => seeder.close());
    await seeder.owner.skip({ input: { name: "Bare Key Only" } });
    const bareSigner = (await seeder.owner.read()).signerAddress!;
    assert.ok(bareSigner);
    await seeder.close();

    await writeFile(
      join(plans, "web2-return.json"),
      JSON.stringify({
        schema: "pirate.web2-community-return/1",
        copySha256: "c".repeat(64),
      }),
      { mode: 0o600 },
    );

    const chain = new PretendChain();
    chain.clock = dayAt(2);
    chain.rpcFails = true;
    chain.onChainSigner = bareSigner;
    chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
    chain.launchedResult = {
      starter: STARTER_ADDR,
      attempt: ("0x" + "66".repeat(32)) as Hex,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: wish.name,
      symbol: wish.symbol,
      at: EPOCH,
    };

    const bareHost = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => chain.clock,
      createChain: () => chain as unknown as Chain,
    });
    t.after(() => bareHost.close());

    // Until settled, completions get 503 (never final 409).
    const compWhileOffline = await fetchCommunityCoinSocket(
      bareHost.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "bare-offline-1",
          at: dayAt(0),
        }),
      }),
    );
    assert.equal(compWhileOffline.status, 503);

    // Once chain answers, calling keep or prepareLaunch adopts the existing coin
    // and refuses coin_already_live (never creating a second launch).
    chain.rpcFails = false;
    await assert.rejects(
      () => bareHost.owner.keep({ draft: wish }),
      /coin_already_live/,
    );
    await assert.rejects(
      () => bareHost.owner.prepareLaunch({ wish }),
      /coin_already_live/,
    );
    assert.equal(chain.tried.length, 0);
    assert.equal((await bareHost.owner.read()).status, "live");

    // Return day D = 2 is closed (0 coins); day 3 earns 1000.
    const compClosed = await fetchCommunityCoinSocket(
      bareHost.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "bare-adopted-d2-closed",
          at: dayAt(2),
        }),
      }),
    );
    assert.equal(compClosed.status, 200);
    assert.equal(((await compClosed.json()) as { closed?: boolean }).closed, true);

    chain.clock = dayAt(3);
    const compAfterAdopt = await fetchCommunityCoinSocket(
      bareHost.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "bare-adopted-d3",
          at: dayAt(3),
        }),
      }),
    );
    assert.equal(compAfterAdopt.status, 200);
    assert.equal(((await compAfterAdopt.json()) as { coins: number }).coins, 1100);
  }
});

test("service return closes day D (0 coins, streak alive), starts fresh on D+1, and foreign-key conflict stops only that member without reserving coins", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-ret-ledger-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryWizard = join(root, "primary");
  const returnedWizard = join(root, "returned-w");
  const conflictWizard = join(root, "conflict-w");
  const primarySecrets = join(root, "primary-s");
  const returnedSecrets = join(root, "returned-s");
  const conflictSecrets = join(root, "conflict-s");
  const returnedPlans = join(root, "returned-plans");
  const conflictPlans = join(root, "conflict-plans");
  const returnedMaint = join(root, "returned-maint");
  const conflictMaint = join(root, "conflict-maint");
  for (const d of [
    primaryWizard,
    returnedWizard,
    conflictWizard,
    primarySecrets,
    returnedSecrets,
    conflictSecrets,
    returnedPlans,
    conflictPlans,
    returnedMaint,
    conflictMaint,
  ]) {
    await mkdir(d, { mode: 0o700 });
  }
  const primaryKey = join(primarySecrets, "readback.key");
  const returnedKey = join(returnedSecrets, "readback.key");
  const conflictKey = join(conflictSecrets, "readback.key");
  for (const k of [primaryKey, returnedKey, conflictKey]) {
    await writeFile(k, "0".repeat(64), { mode: 0o600 });
  }

  const chain = new PretendChain();
  chain.clock = dayAt(2);
  const primary = await startRealCoinHost({
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    chain,
    clock: () => dayAt(2),
  });
  t.after(() => primary.close());
  await launchCoinViaOwner(primary, chain, 50_000);
  await primary.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "rl-d0",
    at: dayAt(0),
  });
  await primary.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });

  // Snapshot before day 1 and delivery.
  await snapshotLiveCoinBackup(primaryWizard, returnedWizard);

  // Primary credits day 1 (1100) and delivers 2100 on chain, then chain finalizes.
  await primary.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "rl-d1",
    at: dayAt(1),
  });
  assert.equal(
    (
      await primary.post("/v1/member/deliver", {
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: MEMBER_WALLET,
      })
    ).status,
    200,
  );
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);
  await primary.close();
  chain.now += 20n;

  // 1. Returned site (<plans>/web2-return.json present): closes return day D = 1
  // (0 coins, closed: true, streak alive), repeating reconcile is idempotent,
  // and day 2 (D+1) counts in full on the fresh return stream (1200 -> 3300).
  await writeFile(
    join(returnedPlans, "web2-return.json"),
    JSON.stringify({
      schema: "pirate.web2-community-return/1",
      copySha256: "1".repeat(64),
    }),
    { mode: 0o600 },
  );
  let retClock = dayAt(1);
  chain.clock = dayAt(1);
  const retHost = await openInstalledCommunityCoin(
    returnedWizard,
    createSignedCoinTestBinding({
      root: join(root, "ret-root"),
      plansDir: returnedPlans,
      maintenanceDir: returnedMaint,
      readbackKeyFile: returnedKey,
      installationId: "inst-rl-ret",
    }),
    {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => retClock,
      createChain: () => chain as unknown as Chain,
    },
  );
  t.after(() => retHost.close());
  const rec1 = await retHost.owner.reconcile();
  assert.equal(rec1.openSends, 0);
  const rec2 = await retHost.owner.reconcile();
  assert.equal(rec2.openSends, 0);

  // The copy already credited day 0. A different activity on it earns nothing.
  const replay = await fetchCommunityCoinSocket(
    retHost.socketPath!,
    new Request("https://coin.internal/v1/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "dance",
        source: "rl-d0-dance",
        at: dayAt(0),
      }),
    }),
  );
  assert.equal(replay.status, 200);
  const copied = (await replay.json()) as Record<string, unknown>;
  assert.deepEqual(
    [copied.closed, copied.coins, copied.bonus, copied.total, copied.empty],
    [true, 0, 0, 0, false],
  );

  // Day 1 on return day D = 1 is closed (0 coins, closed: true, streak continues to 2).
  const day1Replay = await fetchCommunityCoinSocket(
    retHost.socketPath!,
    new Request("https://coin.internal/v1/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "study",
        source: "rl-d1-replay",
        at: dayAt(1),
      }),
    }),
  );
  assert.equal(day1Replay.status, 200);
  const day1Body = (await day1Replay.json()) as {
    coins: number;
    empty: boolean;
    closed?: boolean;
    streak: number;
  };
  assert.equal(day1Body.coins, 0);
  assert.equal(day1Body.empty, false);
  assert.equal(day1Body.closed, true);
  assert.equal(day1Body.streak, 2);
  const day1Deliver = await fetchCommunityCoinSocket(
    retHost.socketPath!,
    new Request("https://coin.internal/v1/member/deliver", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: MEMBER_WALLET,
      }),
    }),
  );
  assert.equal(day1Deliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);

  // Day 2 (day after return) counts in full (1200 on streak 3 -> 3300).
  retClock = dayAt(2);
  chain.clock = dayAt(2);
  const day2Comp = await fetchCommunityCoinSocket(
    retHost.socketPath!,
    new Request("https://coin.internal/v1/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        activity: "study",
        source: "rl-d2",
        at: dayAt(2),
      }),
    }),
  );
  assert.equal(day2Comp.status, 200);
  assert.equal(((await day2Comp.json()) as { coins: number }).coins, 1200);
  const day2Deliver = await fetchCommunityCoinSocket(
    retHost.socketPath!,
    new Request("https://coin.internal/v1/member/deliver", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        communityId: COMMUNITY_ID,
        member: MEMBER_1,
        wallet: MEMBER_WALLET,
      }),
    }),
  );
  assert.equal(day2Deliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 3300);

  // 2. Foreign-key wrong-wallet conflict under a 1,000-coin purse shortage:
  // MEMBER_1 (checked first!) has a send paid to a thief's wallet. Only MEMBER_1
  // stops with 409 send_taken and appears in owner.read().conflictingSends;
  // MEMBER_1 reserves NOTHING for MEMBER_2, who earns and receives all 1,000!
  const conflictChain = new PretendChain();
  conflictChain.clock = dayAt(0);
  const conflictHost = await startRealCoinHost({
    wizard: conflictWizard,
    readbackKeyFile: conflictKey,
    chain: conflictChain,
    clock: () => conflictChain.clock,
  });
  t.after(() => conflictHost.close());
  await launchCoinViaOwner(conflictHost, conflictChain, 2_000);
  await conflictHost.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    activity: "study",
    source: "fk-m1-d0",
    at: dayAt(0),
  });
  await conflictHost.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });
  await conflictHost.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    wallet: RECIPIENT,
    subjectHash: SUBJECT_B,
  });
  const conflictSigner = (await conflictHost.service.owner.read()).signerAddress!;
  const thiefWallet = ("0x" + "66".repeat(20)) as Address;
  const stolenSendId = keccak256(
    toHex(
      JSON.stringify([
        COMMUNITY_ID.toLowerCase(),
        conflictSigner.toLowerCase(),
        MEMBER_1.toLowerCase(),
        0,
      ]),
    ),
  );
  // Thief pays MEMBER_1's send #0 to thiefWallet, draining purse to 1,000 coins!
  conflictChain.paid_.set(stolenSendId, {
    to: thiefWallet,
    coins: 1000,
    block: conflictChain.now,
  });
  conflictChain.held_.set(REWARDS_ADDR.toLowerCase(), 1000);
  conflictChain.held_.set(thiefWallet.toLowerCase(), 1000);
  conflictChain.now += 20n;

  await conflictHost.service.owner.reconcile();
  const conflictView = await conflictHost.service.owner.read();
  assert.equal(conflictView.error, "send_taken");
  assert.equal(conflictView.conflictingSends?.length, 1);
  assert.equal(conflictView.conflictingSends?.[0]?.member, MEMBER_1.toLowerCase());

  // MEMBER_1 is stopped with 409 send_taken.
  const m1Del = await conflictHost.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_1,
    wallet: MEMBER_WALLET,
  });
  assert.equal(m1Del.status, 409);
  assert.equal(m1Del.body.error, "send_taken");

  // MEMBER_2 earns 1,000 (not empty!) and receives all 1,000 coins cleanly.
  const m2Comp = await conflictHost.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    activity: "study",
    source: "fk-m2-d0",
    at: dayAt(0),
  });
  assert.equal(m2Comp.status, 200);
  assert.equal(m2Comp.body.coins, 1000);
  assert.equal(m2Comp.body.empty, false);
  const m2Del = await conflictHost.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: MEMBER_2,
    wallet: RECIPIENT,
  });
  assert.equal(m2Del.status, 200);
  assert.equal(conflictChain.held_.get(RECIPIENT.toLowerCase()), 1000);
  await conflictHost.close();
});

test("queued mutating orders (resume, pause, deliverNow, setRules, keep, skip) that wait longer than their caller are never carried out", { timeout: 45_000 }, async (t) => {
  // Part A: live coin with deliveries PAUSED; slow queued refresh stalls the
  // queue past 3s -> queued resume, deliverNow, setRules, aborted resume, and
  // short-deadline resume are ALL refused and leave state untouched.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-q-exp-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    let virtualNowMs = 1_800_000_000_000;
    let leaseDelayHook: (() => Promise<void>) | null = null;
    const baseBinding = createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-q-exp",
    });
    const binding = {
      ...baseBinding,
      lease: {
        installationId: "inst-q-exp",
        assertHeld: async () => {
          if (leaseDelayHook) await leaseDelayHook();
        },
      } as never,
    };

    const chain = new PretendChain();
    chain.clock = dayAt(2);
    const opened = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      nowMs: () => virtualNowMs,
      createChain: () => chain as unknown as Chain,
    });
    t.after(() => opened.close());

    const wish = {
      name: "Harbor Lights",
      symbol: "HARBOR",
      picture: "",
      dollars: 50,
      perDay: 1000,
      streak: true,
    };
    const kept = await opened.owner.keep({ draft: wish });
    const prepared = await opened.owner.prepareLaunch({ wish });
    chain.onChainSigner = kept.signerAddress;
    chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
    chain.launchedResult = {
      starter: prepared.starter,
      attempt: prepared.attempt,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: wish.name,
      symbol: wish.symbol,
      at: EPOCH,
    };
    assert.equal((await opened.owner.confirmLaunch()).live, true);

    assert.equal(
      (
        await fetchCommunityCoinSocket(
          opened.socketPath!,
          new Request("https://coin.internal/v1/completions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              communityId: COMMUNITY_ID,
              member: MEMBER_1,
              activity: "study",
              source: "q-exp-d0",
              at: dayAt(0),
            }),
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await fetchCommunityCoinSocket(
          opened.socketPath!,
          new Request("https://coin.internal/v1/member/palm", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              communityId: COMMUNITY_ID,
              member: MEMBER_1,
              wallet: MEMBER_WALLET,
              subjectHash: SUBJECT_A,
            }),
          }),
        )
      ).status,
      200,
    );

    // Pause deliveries cleanly first.
    assert.deepEqual(await opened.owner.setDeliveryPaused({ paused: true }), {
      deliveryPaused: true,
    });

    // Park a slow refresh in the queue by holding chain.read.getBalance.
    const origGetBalance = chain.read.getBalance;
    let enteredSlow: (() => void) | undefined;
    let releaseSlow: (() => void) | undefined;
    const sawSlow = new Promise<void>((resolve) => {
      enteredSlow = resolve;
    });
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    chain.read.getBalance = async (arg) => {
      enteredSlow?.();
      await slowGate;
      return origGetBalance(arg);
    };

    const slowRefresh = opened.owner.refresh();
    await sawSlow;

    // Queue Resume (default 3s wait), deliverNow (default 3s wait), setRules
    // (default 3s wait), and an AbortSignal-controlled Resume while stalled.
    const ac = new AbortController();
    const timedOutResume = opened.owner.setDeliveryPaused({ paused: false });
    const timedOutDeliverNow = opened.owner.deliverNow();
    const timedOutSetRules = opened.owner.setRules({
      perDay: 2500,
      streak: false,
    });
    const abortedResume = opened.owner.setDeliveryPaused({
      paused: false,
      signal: ac.signal,
    });

    // Advance virtual clock beyond the 3s default wait and abort the signaled order.
    virtualNowMs += 3_001;
    ac.abort();

    // Attach rejection assertions before releasing the queue head so Node
    // never observes an unhandled rejection on intermediate microtasks.
    const expiryChecks = [
      assert.rejects(timedOutResume, /coin_order_expired/),
      assert.rejects(timedOutDeliverNow, /coin_order_expired/),
      assert.rejects(timedOutSetRules, /coin_order_expired/),
      assert.rejects(abortedResume, /coin_order_expired/),
    ];

    // Release the slow head-of-queue operation.
    chain.read.getBalance = origGetBalance;
    releaseSlow!();
    await slowRefresh;
    await Promise.all(expiryChecks);

    // Resume MUST NOT have been applied; rules and deliveries MUST remain untouched!
    const afterStall = await opened.owner.read();
    assert.equal(afterStall.deliveryPaused, true);
    assert.equal(afterStall.coin?.perDay, 1000);
    assert.equal(afterStall.coin?.streakEnabled, true);
    assert.equal(chain.deliverCount, 0);

    // Also verify the check stands right before writing when time expires
    // DURING the async lease check (after queue entry already succeeded).
    leaseDelayHook = async () => {
      virtualNowMs += 3_001;
    };
    await assert.rejects(
      () => opened.owner.setDeliveryPaused({ paused: false }),
      /coin_order_expired/,
    );
    leaseDelayHook = null;
    assert.equal((await opened.owner.read()).deliveryPaused, true);

    // A fresh Resume within the deadline succeeds normally.
    assert.deepEqual(await opened.owner.setDeliveryPaused({ paused: false }), {
      deliveryPaused: false,
    });
    assert.equal((await opened.owner.read()).deliveryPaused, false);
  }

  // Part B: expired keep and skip on a fresh site create ZERO files on disk.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-q-fresh-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    let virtualNowMs = 1_800_000_000_000;
    const binding = createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-q-fresh",
    });
    const opened = await openInstalledCommunityCoin(wizard, binding, {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      nowMs: () => virtualNowMs,
      createChain: () => new PretendChain() as unknown as Chain,
    });
    t.after(() => opened.close());

    await assert.rejects(
      () =>
        opened.owner.keep({
          draft: {
            name: "Harbor",
            symbol: "HARBOR",
            picture: "",
            dollars: 50,
            perDay: 1000,
            streak: true,
          },
          deadlineMs: virtualNowMs - 1,
        }),
      /coin_order_expired/,
    );
    await assert.rejects(
      () =>
        opened.owner.skip({
          input: { name: "Draft" },
          deadlineMs: virtualNowMs - 1,
        }),
      /coin_order_expired/,
    );
    await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });
  }
});

test("unreadable return marker blocks recovery/counting/payment until readable, cached absence rechecks chain before creation or final 409, and write deadlines hold through launch preparation, funds, and Unix socket cancellation", { timeout: 45_000 }, async (t) => {
  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: "",
    dollars: 50,
    perDay: 1000,
    streak: true,
  };

  // Part 1 (DECISION #4): unreadable return marker is "not known" — nothing is
  // recovered, counted, or paid until it can be read, and the owner sees the fault.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-bad-marker-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const primaryWizard = join(root, "primary");
    const retWizard = join(root, "returned");
    const primarySecrets = join(root, "primary-s");
    const retSecrets = join(root, "ret-s");
    const retPlans = join(root, "ret-plans");
    const retMaint = join(root, "ret-maint");
    for (const d of [
      primaryWizard,
      retWizard,
      primarySecrets,
      retSecrets,
      retPlans,
      retMaint,
    ]) {
      await mkdir(d, { mode: 0o700 });
    }
    const primaryKey = join(primarySecrets, "readback.key");
    const retKey = join(retSecrets, "readback.key");
    await writeFile(primaryKey, "0".repeat(64), { mode: 0o600 });
    await writeFile(retKey, "0".repeat(64), { mode: 0o600 });

    const chain = new PretendChain();
    chain.clock = dayAt(1);
    const primary = await startRealCoinHost({
      wizard: primaryWizard,
      readbackKeyFile: primaryKey,
      chain,
      clock: () => dayAt(1),
    });
    t.after(() => primary.close());
    await launchCoinViaOwner(primary, chain, 50_000);
    await primary.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      activity: "study",
      source: "bm-d0",
      at: dayAt(0),
    });
    await primary.post("/v1/member/palm", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
      subjectHash: SUBJECT_A,
    });
    await snapshotLiveCoinBackup(primaryWizard, retWizard);
    await primary.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      activity: "study",
      source: "bm-d1",
      at: dayAt(1),
    });
    await primary.post("/v1/member/deliver", {
      communityId: COMMUNITY_ID,
      member: MEMBER_1,
      wallet: MEMBER_WALLET,
    });
    await primary.close();
    chain.now += 20n;
    const deliveriesBefore = chain.deliverCount;

    // Place a corrupt (unreadable) return marker on disk.
    await writeFile(join(retPlans, "web2-return.json"), "{corrupt-json", {
      mode: 0o600,
    });
    let hostClock = dayAt(1);
    const opened = await openInstalledCommunityCoin(
      retWizard,
      createSignedCoinTestBinding({
        root: join(root, "ret-root"),
        plansDir: retPlans,
        maintenanceDir: retMaint,
        readbackKeyFile: retKey,
        installationId: "inst-bad-marker",
      }),
      {
        communityId: COMMUNITY_ID,
        resolveOwner: () => OWNER,
        clock: () => hostClock,
        createChain: () => chain as unknown as Chain,
      },
    );
    t.after(() => opened.close());

    const readFault = await opened.owner.read();
    assert.equal(readFault.available, false);
    assert.equal(readFault.error, "coin_return_marker_unreadable");
    const refreshFault = await opened.owner.refresh();
    assert.equal(refreshFault.available, false);
    assert.equal(refreshFault.error, "coin_return_marker_unreadable");
    for (const req of [
      new Request("https://coin.internal/v1/status", { method: "GET" }),
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "bm-blocked-d2",
          at: dayAt(1),
        }),
      }),
      new Request("https://coin.internal/v1/member/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          wallet: MEMBER_WALLET,
        }),
      }),
      new Request("https://coin.internal/v1/delivery/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ communityId: COMMUNITY_ID }),
      }),
    ]) {
      const res = await fetchCommunityCoinSocket(opened.socketPath!, req);
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {
        error: "coin_return_marker_unreadable",
      });
    }
    assert.equal(chain.deliverCount, deliveriesBefore);
    // Zero return epochs written while marker was unreadable.
    {
      const db = new DatabaseSync(coinDbPath(retWizard, "test"), {
        readOnly: true,
      });
      const epTable = db
        .prepare(
          "SELECT 1 AS yes FROM sqlite_schema WHERE type = 'table' AND name = 'epochs'",
        )
        .get();
      if (epTable) {
        const rows = db.prepare("SELECT * FROM epochs").all();
        assert.equal(rows.length, 0);
      }
      db.close();
    }

    // Also reject {}, missing copySha256, wrong schema, short copySha256, and
    // mismatched web2-return.json vs returned/placed.json as unreadable.
    const retReturned = join(root, "ret-root", "returned");
    await mkdir(retReturned, { recursive: true, mode: 0o700 });
    for (const [permitBody, placedBody] of [
      ["{}", null],
      [JSON.stringify({ schema: "pirate.web2-community-return/1" }), null],
      [
        JSON.stringify({
          schema: "pirate.wrong-schema/1",
          copySha256: "2".repeat(64),
        }),
        null,
      ],
      [
        JSON.stringify({
          schema: "pirate.web2-community-return/1",
          copySha256: "short",
        }),
        null,
      ],
      [
        JSON.stringify({
          schema: "pirate.web2-community-return/1",
          copySha256: "2".repeat(64),
        }),
        JSON.stringify({ copySha256: "3".repeat(64) }),
      ],
    ] as const) {
      await writeFile(join(retPlans, "web2-return.json"), permitBody, {
        mode: 0o600,
      });
      if (placedBody !== null) {
        await writeFile(join(retReturned, "placed.json"), placedBody, {
          mode: 0o600,
        });
      } else {
        await rm(join(retReturned, "placed.json"), { force: true });
      }
      const badRead = await opened.owner.read();
      assert.equal(badRead.available, false);
      assert.equal(badRead.error, "coin_return_marker_unreadable");
    }
    await rm(join(retReturned, "placed.json"), { force: true });

    // Repair marker -> opening day D = 1, day 2 counting, and delivery succeed cleanly.
    await writeFile(
      join(retPlans, "web2-return.json"),
      JSON.stringify({
        schema: "pirate.web2-community-return/1",
        copySha256: "2".repeat(64),
      }),
      { mode: 0o600 },
    );
    await opened.owner.reconcile();
    hostClock = dayAt(2);
    chain.clock = dayAt(2);
    const compAfterFix = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "bm-after-d2",
          at: dayAt(2),
        }),
      }),
    );
    assert.equal(compAfterFix.status, 200);
    const delAfterFix = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/member/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          wallet: MEMBER_WALLET,
        }),
      }),
    );
    assert.equal(delAfterFix.status, 200);
    assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 3100);
  }

  // Part 2 (DECISION #5 + SECOND #2 & #3): cached absence NEVER survives a late
  // launch, uncertain "not found" (at > chainTime - 60) answers 503 try_again
  // instead of final 409, and an expired probe before storage creation leaves
  // ZERO files on disk.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-ret-recheck-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });
    await writeFile(
      join(plans, "web2-return.json"),
      JSON.stringify({
        schema: "pirate.web2-community-return/1",
        copySha256: "3".repeat(64),
      }),
      { mode: 0o600 },
    );

    let virtualNowMs = 1_800_000_000_000;
    const chain = new PretendChain();
    chain.clock = dayAt(2);
    chain.launchedResult = null;
    const opened = await openInstalledCommunityCoin(
      wizard,
      createSignedCoinTestBinding({
        root,
        plansDir: plans,
        maintenanceDir: maintenance,
        readbackKeyFile: readbackKey,
        installationId: "inst-ret-recheck",
      }),
      {
        communityId: COMMUNITY_ID,
        resolveOwner: () => OWNER,
        clock: () => chain.clock,
        nowMs: () => virtualNowMs,
        createChain: () => chain as unknown as Chain,
      },
    );
    t.after(() => opened.close());

    // First refresh sees null (caches confirmed-absent).
    const first = await opened.owner.refresh();
    assert.equal(first.status, "not-set-up");
    assert.equal(first.returnCheckNeeded, false);

    // Uncertain "not found" (activity time within 60s of chain time or ahead of a
    // lagging chain) MUST return 503 try_again, NEVER final 409 coin_not_live.
    const compRecent = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "ret-uncertain-recent",
          at: dayAt(2) - 10,
        }),
      }),
    );
    assert.equal(compRecent.status, 503);
    assert.deepEqual(await compRecent.json(), { error: "try_again" });

    // Once the chain is caught up (at <= chainTime - 60) and still null, final 409 is allowed.
    const compOld = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "ret-sure-old",
          at: dayAt(0),
        }),
      }),
    );
    assert.equal(compOld.status, 409);
    assert.deepEqual(await compOld.json(), { error: "coin_not_live" });

    // Only the second probe crosses the 3s deadline, just before storage creation.
    const origLaunched = chain.launched.bind(chain);
    chain.launched = async (owner, community) => {
      virtualNowMs += 1_501;
      return origLaunched(owner, community);
    };
    await assert.rejects(
      () => opened.owner.keep({ draft: wish }),
      /coin_order_expired/,
    );
    chain.launched = origLaunched;
    await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

    // Late launch now appears on chain.
    chain.onChainSigner = ("0x" + "99".repeat(20)) as Address;
    chain.launchedResult = {
      starter: STARTER_ADDR,
      attempt: ("0x" + "88".repeat(32)) as Hex,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: wish.name,
      symbol: wish.symbol,
      at: EPOCH,
    };

    // Receipt MUST re-query chain and get 503 coin_key_missing_on_return (never final 409!).
    const compRes = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_1,
          activity: "study",
          source: "late-launch-receipt",
          at: dayAt(0),
        }),
      }),
    );
    assert.equal(compRes.status, 503);
    assert.deepEqual(await compRes.json(), {
      error: "coin_key_missing_on_return",
    });

    // Creation MUST re-query chain and refuse 409 coin_key_missing_on_return with ZERO files created.
    await assert.rejects(
      () => opened.owner.keep({ draft: wish }),
      /coin_key_missing_on_return/,
    );
    await assert.rejects(
      () => opened.owner.prepareLaunch({ wish }),
      /coin_key_missing_on_return/,
    );
    await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });
  }

  // Part 3 (DECISION #6): write deadlines in prepareLaunch and funds AFTER async
  // RPC completes, plus real Unix socket cancellation aborting a queued write.
  {
    const root = await realpath(await mkdtemp(join(tmpdir(), "coin-deadline-sock-")));
    await chmod(root, 0o700);
    t.after(() => rm(root, { recursive: true, force: true }));
    const wizard = join(root, "wizard");
    const plans = join(root, "plans");
    const maintenance = join(root, "maintenance");
    const secrets = join(root, "secrets");
    for (const d of [wizard, plans, maintenance, secrets]) {
      await mkdir(d, { mode: 0o700 });
    }
    const readbackKey = join(secrets, "readback.key");
    await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

    let virtualNowMs = 1_800_000_000_000;
    const chain = new PretendChain();
    chain.clock = dayAt(2);
    let enteredPalm!: () => void;
    let sawPalmAbort!: () => void;
    const palmEntered = new Promise<void>((resolve) => {
      enteredPalm = resolve;
    });
    const palmAborted = new Promise<void>((resolve) => {
      sawPalmAbort = resolve;
    });

    const opened = await openInstalledCommunityCoin(
      wizard,
      createSignedCoinTestBinding({
        root,
        plansDir: plans,
        maintenanceDir: maintenance,
        readbackKeyFile: readbackKey,
        installationId: "inst-deadline-sock",
      }),
      {
        communityId: COMMUNITY_ID,
        resolveOwner: () => OWNER,
        clock: () => dayAt(2),
        nowMs: () => virtualNowMs,
        createChain: () => chain as unknown as Chain,
        listenSocket: (keyFile, dispatch) =>
          listenCommunityCoin(keyFile, (req) => {
            if (new URL(req.url).pathname === "/v1/member/palm") {
              enteredPalm();
              req.signal.addEventListener("abort", () => sawPalmAbort(), {
                once: true,
              });
            }
            return dispatch(req);
          }),
      },
    );
    t.after(() => opened.close());

    // 3a. prepareLaunch expires DURING async chain.launch RPC -> writes ZERO attempts.
    const origLaunch = chain.launch.bind(chain);
    chain.launch = async (args) => {
      virtualNowMs += 3_001;
      return origLaunch(args);
    };
    await assert.rejects(
      () => opened.owner.prepareLaunch({ wish }),
      /coin_order_expired/,
    );
    chain.launch = origLaunch;
    assert.equal((await opened.owner.read()).status, "not-set-up");

    // 3b. funds expires DURING async chain.funds RPC -> writes ZERO rows to asked.
    const origFunds = chain.funds.bind(chain);
    chain.ownerDollars = 47;
    chain.funds = async (payer, dollars) => {
      virtualNowMs += 3_001;
      return origFunds(payer, dollars);
    };
    await assert.rejects(
      () => opened.owner.funds({ dollars: 50, what: "launch" }),
      /coin_order_expired/,
    );
    chain.funds = origFunds;
    // Verify asked table has no row written by the expired funds call.
    {
      const db = new DatabaseSync(coinDbPath(wizard, "test"), {
        readOnly: true,
      });
      const askedRows = db.prepare("SELECT * FROM asked").all();
      assert.equal(askedRows.length, 0);
      db.close();
    }

    // Launch cleanly so we can test Unix socket cancellation on a queued write.
    chain.ownerDollars = 100;
    const kept = await opened.owner.keep({ draft: wish });
    const prepared = await opened.owner.prepareLaunch({ wish });
    chain.onChainSigner = kept.signerAddress;
    chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
    chain.launchedResult = {
      starter: prepared.starter,
      attempt: prepared.attempt,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: wish.name,
      symbol: wish.symbol,
      at: EPOCH,
    };
    assert.equal((await opened.owner.confirmLaunch()).live, true);

    // 3c. Park a slow refresh at the head of the queue; send POST /v1/member/palm
    // over the real Unix socket, cancel it while queued, and confirm NO palm
    // scan is written after the queue resumes.
    const origGetBalance = chain.read.getBalance;
    let enteredSlow!: () => void;
    let releaseSlow!: () => void;
    const sawSlow = new Promise<void>((resolve) => {
      enteredSlow = resolve;
    });
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    chain.read.getBalance = async (arg) => {
      enteredSlow();
      await slowGate;
      return origGetBalance(arg);
    };
    const slowRefresh = opened.owner.refresh();
    await sawSlow;

    const palmAc = new AbortController();
    const abortedPalmReq = fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/member/palm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: palmAc.signal,
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_2,
          wallet: RECIPIENT,
          subjectHash: SUBJECT_B,
        }),
      }),
    );
    const palmRejectCheck = assert.rejects(
      abortedPalmReq,
      /community_coin_socket_aborted/,
    );
    await palmEntered;
    palmAc.abort();
    await palmRejectCheck;
    await palmAborted;

    chain.read.getBalance = origGetBalance;
    releaseSlow();
    await slowRefresh;
    // Drain the serial queue behind the aborted palm request so we prove the
    // queued task actually ran and refused rather than reading before it woke.
    await opened.owner.reconcile();

    // MEMBER_2 MUST NOT be scanned because the Unix socket request was cancelled while queued.
    const viewAfterAbort = await fetchCommunityCoinSocket(
      opened.socketPath!,
      new Request("https://coin.internal/v1/member/view", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member: MEMBER_2,
          wallet: RECIPIENT,
        }),
      }),
    );
    assert.equal(viewAfterAbort.status, 200);
    const viewBody = (await viewAfterAbort.json()) as {
      scanned: boolean;
      checkedWallet: string | null;
    };
    assert.equal(viewBody.scanned, false);
    assert.equal(viewBody.checkedWallet, null);
  }
});

test("prepareLaunch checks expected owner and communityId before creating any files and reports unknown fee as null", { timeout: 45_000 }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "coin-prep-check-")));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));
  const wizard = join(root, "wizard");
  const plans = join(root, "plans");
  const maintenance = join(root, "maintenance");
  const secrets = join(root, "secrets");
  for (const d of [wizard, plans, maintenance, secrets]) {
    await mkdir(d, { mode: 0o700 });
  }
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const chain = new PretendChain();
  const opened = await openInstalledCommunityCoin(
    wizard,
    createSignedCoinTestBinding({
      root,
      plansDir: plans,
      maintenanceDir: maintenance,
      readbackKeyFile: readbackKey,
      installationId: "inst-prep-check",
    }),
    {
      communityId: COMMUNITY_ID,
      resolveOwner: () => OWNER,
      clock: () => dayAt(2),
      createChain: () => chain as unknown as Chain,
    },
  );
  t.after(() => opened.close());

  const wish = {
    name: "Harbor Lights",
    symbol: "HARBOR",
    picture: "",
    dollars: 50,
    perDay: 1000,
    streak: true,
  };
  const wrongOwner = ("0x" + "99".repeat(20)) as Address;
  const wrongCommunity = ("0x" + "cd".repeat(32)) as Hex;

  // Mismatched expected owner refuses 409 wrong_wallet BEFORE creating any files.
  await assert.rejects(
    () =>
      opened.owner.prepareLaunch({
        wish,
        expected: { owner: wrongOwner, communityId: COMMUNITY_ID },
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.message === "wrong_wallet" &&
      (err as { status?: number }).status === 409,
  );
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  // Mismatched expected communityId refuses 400 community_mismatch BEFORE creating any files.
  await assert.rejects(
    () =>
      opened.owner.prepareLaunch({
        wish,
        expected: { owner: OWNER, communityId: wrongCommunity },
      }),
    (err: unknown) =>
      err instanceof Error &&
      err.message === "community_mismatch" &&
      (err as { status?: number }).status === 400,
  );
  await assert.rejects(() => lstat(coinRootPath(wizard)), { code: "ENOENT" });

  // Matching expected (case-insensitive) succeeds, returns lowercase owner &
  // communityId, and reports fee: null (never 0) when chain.funds fails.
  const origFunds = chain.funds.bind(chain);
  chain.funds = async () => {
    throw new Error("HTTP request failed: fee unavailable");
  };
  const prepared = await opened.owner.prepareLaunch({
    wish,
    expected: {
      owner: OWNER.toUpperCase().replace("0X", "0x") as Address,
      communityId: COMMUNITY_ID.toUpperCase().replace("0X", "0x") as Hex,
    },
  });
  assert.equal(prepared.owner, OWNER.toLowerCase());
  assert.equal(prepared.communityId, COMMUNITY_ID.toLowerCase());
  assert.equal(prepared.fee, null);

  chain.funds = origFunds;
  const view = await opened.owner.read();
  assert.equal(view.communityId, COMMUNITY_ID.toLowerCase());
  const kept = await opened.owner.keep({ draft: wish });
  assert.equal(kept.communityId, COMMUNITY_ID.toLowerCase());
  const funds = await opened.owner.funds({ dollars: 50, what: "launch" });
  assert.equal(funds.communityId, COMMUNITY_ID.toLowerCase());
});
