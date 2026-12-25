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
import type { Address, Hex } from "viem";
import {
  openInstalledCommunityCoinOrDegrade,
} from "../deploy/linux/community-coin-bootstrap.ts";
import {
  web2GraphHasCoinActivities,
} from "../deploy/linux/community-coin-eligibility.ts";
import {
  createCoinProgramAdapter,
} from "../deploy/linux/community-coin-program-adapter.ts";
import {
  createCommunityCoinService,
} from "../deploy/linux/community-coin-service.ts";
import {
  fetchCommunityCoinSocket,
  listenCommunityCoin,
} from "../deploy/linux/community-coin-socket.ts";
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
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import type { Chain, Launched, Paid } from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import {
  networks,
  TEST_CHAIN_ID,
  type Network,
} from "../packages/community-coin/network.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";
import { jpeg } from "./fixtures/community-image.ts";

const require = createRequire(import.meta.url);
const E18 = 10n ** 18n;
const SCOPE = "b".repeat(64);
const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
const OWNER = ("0x" + "50".repeat(20)) as Address;
const MEMBER_WALLET = ("0x" + "11".repeat(20)) as Address;
const RECIPIENT = ("0x" + "22".repeat(20)) as Address;
const COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
const REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const SUBJECT_A = ("0x" + "aa".repeat(32)) as Hex;
const SUBJECT_B = ("0x" + "bb".repeat(32)) as Hex;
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

  async look(_rewards: Address, of: Address, ids: Hex[]) {
    this.#checkRpc();
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map((id) => {
        const p = this.paid_.get(id);
        return p ? { to: p.to, coins: p.coins } : null;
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

  async deliver(_server: unknown, _rewards: Address, s: Send) {
    this.#checkRpc();
    this.deliverCount++;
    if (this.deliverHook) {
      await this.deliverHook(s);
      return;
    }
    if (!this.paid_.has(s.id)) this.pay(s.id, s.to, s.coins);
  }

  async collect() {
    this.#checkRpc();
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
  chain: PretendChain;
  clock?: () => number;
}) {
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    ...(options.configurationRoot
      ? { configurationRoot: options.configurationRoot }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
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
    openProgram: (storage) =>
      createCoinProgramAdapter(storage, {
        chain: options.chain as unknown as Chain,
      }),
  });
  await service.warmup();
  const listener = await listenCommunityCoin(
    options.readbackKeyFile,
    service.dispatch,
  );
  const post = async (path: string, body: unknown) => {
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
    socketPath: listener.socketPath,
    post,
    async close() {
      try {
        await listener.close();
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

    const connected = await rig.ask("/coin-status");
    assert.equal(connected.status, 200);
    assert.deepEqual(JSON.parse(connected.body.toString()), {
      bound: true,
      status: 200,
      body: { live: false, network: "test", chainId: TEST_CHAIN_ID },
    });
    // Still zero coin files on disk before owner saves anything.
    await assert.rejects(() => lstat(coinRootPath(rig.wizard)), {
      code: "ENOENT",
    });

    // Save draft and validated JPEG picture via owner port so we can verify
    // rollback preservation and reconnect readback.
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

test("service invariants: timestamp bounds, pause and upgrade-hold scope, member/view without localBalance, transfers/outcome, and non-blocking delivery/run", async (t) => {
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
  const palm = await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_A,
  });
  assert.equal(palm.status, 200);
  // Repeat scan by same member with same wallet is a no-op (even different palm hash).
  const palmRepeat = await host.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    wallet: MEMBER_WALLET,
    subjectHash: SUBJECT_B,
  });
  assert.equal(palmRepeat.status, 200);

  // Earn 1000 coins on day 0.
  const earned = await host.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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

  // 1. Millisecond timestamp and >10m future timestamp refused with timestamp_invalid.
  for (const badAt of [now * 1000, now + 601, 0, -5, 1.5]) {
    const r = await host.post("/v1/completions", {
      communityId: COMMUNITY_ID,
      member: "member-1",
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
      member: "member-1",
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
    member: "member-1",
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
    member: "member-1",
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
    member: "member-1",
    wallet: MEMBER_WALLET,
    token: "coin",
    to: RECIPIENT,
    amount: 15_000,
  });
  assert.equal(walletSend.status, 200);
  const walletSwap = await host.post("/v1/swap/prepare", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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
    member: "member-1",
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

test("service restart settles an in-flight open payment before paying again (arrived and never-sent cases)", async (t) => {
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
  await launchCoinViaOwner(host1, chain);
  await host1.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    activity: "study",
    source: "s-day0",
    at: dayAt(0),
  });
  await host1.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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
    member: "member-1",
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
  // Earn day 1 (1100) and deliver: Instance 2 must settle id0 first and send
  // ONLY day 1 under n=1, never paying id0 twice.
  await host2.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    activity: "study",
    source: "s-day1",
    at: dayAt(1),
  });
  const delivered2 = await host2.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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
    member: "member-1",
    activity: "study",
    source: "s-day2",
    at: dayAt(2),
  });
  chain.deliverHook = async () => {
    throw new Error("HTTP request failed: timed out");
  };
  const failedBeforeChain = await host2.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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
    member: "member-1",
    wallet: MEMBER_WALLET,
  });
  assert.equal(delivered3.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 3300);
  assert.equal(chain.paid_.has(id2), true);
  assert.equal(chain.paid_.size, 3);
});

test("service return from an old backup holds payments and balances while offline and reconciles automatically via catchUp()", async (t) => {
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
  await launchCoinViaOwner(primary1, chain);
  await primary1.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    activity: "study",
    source: "r-day0",
    at: dayAt(0),
  });
  await primary1.post("/v1/member/palm", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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

  // Old server keeps running and pays member 2100 coins (day 0 + day 1).
  const primary2 = await startRealCoinHost({
    wizard: primaryWizard,
    readbackKeyFile: primaryKey,
    chain,
    clock: () => dayAt(2),
  });
  await primary2.post("/v1/completions", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    activity: "study",
    source: "r-day1",
    at: dayAt(1),
  });
  const paidByOld = await primary2.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    wallet: MEMBER_WALLET,
  });
  assert.equal(paidByOld.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);
  await primary2.close();

  // Now start the returned server from the old backup while the chain does NOT
  // answer: it must pay nothing, tell no balance, and not count delivery/run done.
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
    member: "member-1",
    wallet: MEMBER_WALLET,
  });
  assert.equal(offlineView.status, 200);
  assert.equal("localBalance" in offlineView.body, false);
  assert.equal(offlineView.body.coins, null);
  assert.equal(offlineView.body.ready, null);

  const offlineDeliver = await returned.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: "member-1",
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

  // Once the chain answers, catchUp() takes over the 2100-coin send automatically
  // (no owner release action) and never pays twice.
  chain.rpcFails = false;
  const onlineView = await returned.post("/v1/member/view", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    wallet: MEMBER_WALLET,
  });
  assert.equal(onlineView.status, 200);
  assert.equal(onlineView.body.coins, 2100);

  const onlineDeliver = await returned.post("/v1/member/deliver", {
    communityId: COMMUNITY_ID,
    member: "member-1",
    wallet: MEMBER_WALLET,
  });
  assert.equal(onlineDeliver.status, 200);
  assert.equal(chain.held_.get(MEMBER_WALLET.toLowerCase()), 2100);
  assert.equal(chain.paid_.size, 1);
});

test("bootstrap failure isolation: missing key degrades cleanly without blocking host startup", async (t) => {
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
