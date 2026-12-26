// Step 2 end-to-end proofs: coin palm scan apart from Rewards (reusing
// packages/rewards/very-{proof,transport,provider}.ts) and delivery to the
// checked wallet (on-demand, before Send, weekly/daily scheduled sweep,
// pause/upgrade-hold isolation, and backup return without manual release).
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  decodeFunctionData,
  erc20Abi,
  keccak256,
  parseEther,
  toHex,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { createCoinProgramAdapter } from "../deploy/linux/community-coin-program-adapter.ts";
import { createCommunityCoinService } from "../deploy/linux/community-coin-service.ts";
import {
  fetchCommunityCoinSocket,
  listenCommunityCoin,
} from "../deploy/linux/community-coin-socket.ts";
import {
  coinDbPath,
  coinKeyPath,
  ensureCoinStorage,
  openExistingCoinStorage,
  readDeliveryHoldOnDisk,
} from "../deploy/linux/community-coin-storage.ts";
import { RETURN_GUARD } from "../deploy/linux/maintenance-guard.ts";
import { readCoinDeliveryHold } from "../apps/community-wizard/server/web2-coin-upkeep.ts";
import { hashText } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  Chain,
  whole,
  type Call,
  type Launched,
  type MayPay,
  type Paid,
} from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import { networks, TEST_CHAIN_ID } from "../packages/community-coin/network.ts";
import {
  COIN_PALM_PENDING_TTL_MS,
  COIN_PALM_SCAN_WINDOW_MS,
  CoinPalmBook,
  DEFAULT_COIN_VERY_APP_ID,
  coinPalmScope,
  coinPalmSubjectHash,
} from "../packages/community-coin/palm.ts";
import {
  type ChainBlockRef,
  type CoinSendChain,
  type InspectWentResult,
  type OneAtATimeLook,
  type WentTransferLog,
} from "../packages/community-coin/send.ts";
import {
  ONE_AT_A_TIME_TESTNET_ADDRESS,
  oneAtATimeAbi,
} from "../packages/community-coin/send-abi.ts";
import {
  CONTEXT,
  CONTEXT_ID,
  FROM,
  TO,
  scopeSignal,
} from "../packages/rewards/very-proof.ts";
import { decrypt, encrypt } from "../packages/rewards/very-transport.ts";
import {
  communityFetch,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import { COMMUNITY_COIN_SEND_ACTIVE } from "../services/community-coin-send.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import { UPGRADE_JOURNAL } from "../services/upgrade-hold.ts";
import { communityRuntime } from "./community-runtime.ts";

const ORIGIN = "https://coin-palm.example";
const COMMUNITY_KEY = ("0x" + "55".repeat(32)) as Hex;
const COMMUNITY_ID = directoryInstanceId(TEST_CHAIN_ID, COMMUNITY_KEY);
const OTHER_COMMUNITY_ID = directoryInstanceId(
  TEST_CHAIN_ID,
  ("0x" + "66".repeat(32)) as Hex,
);
const INSTALLATION_ID = ("0x" + "77".repeat(32)) as Hex;
const COIN_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const REWARDS_ADDR = "0x0000000000000000000000000000000000000102" as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const OWNER_ADDR = "0x0000000000000000000000000000000000000050" as Address;
const MEMBER_1 = "0x00000000000000000000000000000000000000a1" as Address;
const MEMBER_2 = "0x00000000000000000000000000000000000000a2" as Address;
const RECIPIENT = "0x00000000000000000000000000000000000000c1" as Address;
const E18 = 10n ** 18n;
const dayAt = (d: number, offset = 120) => EPOCH + d * DAY + offset;

interface SimBlock {
  number: bigint;
  hash: Hex;
  time: number;
  entries: {
    txHash: Hex;
    account: Address;
    line: Hex;
    before: Hex;
    what: Hex;
    until: number;
    coinTransfers: WentTransferLog[];
    ok: boolean;
  }[];
}

class PretendWorld {
  readonly net = { ...networks.test, starters: [STARTER_ADDR] };
  readonly chainId = TEST_CHAIN_ID;
  ceiling = 1_000_000;
  used = 0;
  dollars = 200;
  tried: Hex[] = [];
  held_ = new Map<string, number>();
  paid_ = new Map<string, Paid & { block: bigint }>();
  deliverCount = 0;
  onChainPausedFlag = false;
  rpcFails = false;
  blocks: SimBlock[] = [];
  txSeq = 1;
  forkSeq = 1;

  constructor(startTime = dayAt(0)) {
    this.blocks.push({
      number: 100n,
      hash: keccak256(toHex("block-100")).toLowerCase() as Hex,
      time: startTime,
      entries: [],
    });
  }

  get head(): SimBlock {
    return this.blocks.at(-1)!;
  }

  get clock(): number {
    return this.head.time;
  }

  mine(seconds = 1): SimBlock {
    const prev = this.head;
    const next: SimBlock = {
      number: prev.number + 1n,
      hash: keccak256(
        toHex(`block-${(prev.number + 1n).toString()}-${this.forkSeq++}`),
      ).toLowerCase() as Hex,
      time: prev.time + seconds,
      entries: [],
    };
    this.blocks.push(next);
    return next;
  }

  advanceDays(days: number): void {
    this.used = 0;
    this.mine(days * DAY);
  }

  executeBatch(caller: Address, calls: readonly Call[]) {
    const callerLower = caller.toLowerCase() as Address;
    const prev = this.head;
    const blockTime = prev.time + 1;
    const lastByKey = new Map<string, Hex>();
    const atByKey = new Map<string, bigint>();
    for (const b of this.blocks) {
      for (const e of b.entries) {
        const key = `${e.account}:${e.line}`;
        lastByKey.set(key, e.what);
        atByKey.set(`${key}:${e.what}`, b.number);
      }
    }
    let went: {
      account: Address;
      line: Hex;
      before: Hex;
      what: Hex;
      until: number;
    } | null = null;
    const coinTransfers: WentTransferLog[] = [];
    for (const call of calls) {
      const target = call.to.toLowerCase();
      if (target === ONE_AT_A_TIME_TESTNET_ADDRESS.toLowerCase()) {
        const decoded = decodeFunctionData({
          abi: oneAtATimeAbi,
          data: call.data,
        });
        assert.equal(decoded.functionName, "take");
        const [account, line, before, what, until] = decoded.args;
        const acc = account.toLowerCase() as Address;
        const ln = line.toLowerCase() as Hex;
        const bef = before.toLowerCase() as Hex;
        const w = what.toLowerCase() as Hex;
        const key = `${acc}:${ln}`;
        const curLast = lastByKey.get(key) ?? zeroHash;
        if (
          callerLower !== acc ||
          BigInt(blockTime) > until ||
          w === zeroHash ||
          atByKey.has(`${key}:${w}`) ||
          curLast !== bef
        ) {
          throw new Error("NotNow");
        }
        went = { account: acc, line: ln, before: bef, what: w, until: Number(until) };
      } else if (target === COIN_ADDR.toLowerCase()) {
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        assert.equal(decoded.functionName, "transfer");
        const [to, value] = decoded.args;
        const toLower = to.toLowerCase() as Address;
        const coins = whole(value);
        const cur = this.held_.get(callerLower) ?? 0;
        if (cur < coins) throw new Error("ERC20InsufficientBalance");
        this.held_.set(callerLower, cur - coins);
        this.held_.set(toLower, (this.held_.get(toLower) ?? 0) + coins);
        coinTransfers.push({ from: callerLower, to: toLower, value });
      } else {
        throw new Error(`unexpected target ${target}`);
      }
    }
    assert.ok(went);
    const txHash = keccak256(
      toHex(`tx-${this.txSeq++}-${went.what}`),
    ).toLowerCase() as Hex;
    const next: SimBlock = {
      number: prev.number + 1n,
      hash: keccak256(
        toHex(`block-${(prev.number + 1n).toString()}-${this.forkSeq++}`),
      ).toLowerCase() as Hex,
      time: blockTime,
      entries: [
        {
          txHash,
          account: went.account,
          line: went.line,
          before: went.before,
          what: went.what,
          until: went.until,
          coinTransfers,
          ok: true,
        },
      ],
    };
    this.blocks.push(next);
    return { txHash, block: next };
  }

  toSendChain(): CoinSendChain {
    const self = this;
    return {
      chainId: self.chainId,
      async block(ref): Promise<ChainBlockRef | null> {
        if (self.rpcFails) throw new Error("HTTP request failed");
        if (ref === "finalized") return null;
        if (ref === "latest") {
          const b = self.head;
          return { number: b.number, hash: b.hash, time: b.time };
        }
        const b = self.blocks.find((x) => x.number === ref);
        return b ? { number: b.number, hash: b.hash, time: b.time } : null;
      },
      async lookAtBlock(
        _contract: Address,
        account: Address,
        line: Hex,
        what: Hex,
        blockRef: ChainBlockRef,
      ): Promise<OneAtATimeLook | null> {
        if (self.rpcFails) throw new Error("HTTP request failed");
        const target = self.blocks.find(
          (b) =>
            b.number === blockRef.number &&
            b.hash.toLowerCase() === blockRef.hash.toLowerCase(),
        );
        if (!target) return null;
        const acc = account.toLowerCase();
        const ln = line.toLowerCase();
        const w = what.toLowerCase();
        let last: Hex = zeroHash;
        let lastAt = 0n;
        let at = 0n;
        for (const b of self.blocks) {
          if (b.number > target.number) break;
          for (const e of b.entries) {
            if (e.account === acc && e.line === ln) {
              last = e.what;
              lastAt = b.number;
              if (w !== zeroHash && e.what === w) at = b.number;
            }
          }
        }
        return {
          last,
          lastAt,
          at,
          number: target.number,
          time: target.time,
        };
      },
      async inspectWent(
        _contract: Address,
        _coin: Address,
        account: Address,
        line: Hex,
        what: Hex,
        blockNumber: bigint,
      ): Promise<InspectWentResult> {
        const block = self.blocks.find((b) => b.number === blockNumber);
        if (!block) return { kind: "missing" };
        const entry = block.entries.find(
          (e) =>
            e.account === account.toLowerCase() &&
            e.line === line.toLowerCase() &&
            e.what === what.toLowerCase(),
        );
        if (!entry) return { kind: "missing" };
        return {
          kind: "found",
          check: {
            txHash: entry.txHash,
            blockNumber: block.number,
            blockHash: block.hash,
            blockTime: block.time,
            before: entry.before,
            until: entry.until,
            coinTransfers: entry.coinTransfers,
            ok: entry.ok,
          },
        };
      },
    };
  }

  read = {
    getBalance: async () => parseEther("0.1"),
    getGasPrice: async () => 1_000_000n,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (this.rpcFails) throw new Error("HTTP request failed");
      if (functionName === "market") return "0x0000000000000000000000000000000000000103";
      if (functionName === "paused") return this.onChainPausedFlag;
      if (functionName === "signer") return OWNER_ADDR;
      return 0n;
    },
    getContractEvents: async () => [],
  };

  async block() {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return this.head.number;
  }
  async nextBlock() {
    this.mine(1);
  }
  async time() {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return this.head.time;
  }
  async held(_: Address, of: Address) {
    if (this.rpcFails) throw new Error("HTTP request failed");
    return BigInt(this.held_.get(of.toLowerCase()) ?? 0) * E18;
  }
  async worth(_: Address, coins: number) {
    return coins * 0.001;
  }
  async ethWorth(amount: bigint) {
    return (Number(amount) / 1e18) * 2000;
  }
  async estimate(dollars: number) {
    return dollars * 1000;
  }
  async funds(_: Address, dollars: number) {
    const missing = Math.max(0, Math.ceil(dollars + 1 - this.dollars));
    return {
      pay: null,
      usdm: BigInt(Math.round(this.dollars * 100)) * (E18 / 100n),
      eth: parseEther("0.1"),
      has: this.dollars,
      fee: 0.5,
      missing,
      most: Math.max(0, Math.floor(this.dollars - 1)),
    };
  }
  async launch(s: { attempt: Hex; starters?: Address[] }) {
    this.tried.push(s.attempt);
    return { starter: s.starters?.[0] ?? STARTER_ADDR, coins: 50_000, calls: [] };
  }
  async launched(owner: Address): Promise<Launched | null> {
    if (owner.toLowerCase() !== OWNER_ADDR.toLowerCase() || !this.tried.length) {
      return null;
    }
    return {
      starter: STARTER_ADDR,
      attempt: this.tried[0]!,
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      name: "Harbor",
      symbol: "HARBOR",
      at: EPOCH,
    };
  }
  async dailyCeiling() {
    return BigInt(this.ceiling) * E18;
  }
  async leftToday() {
    return Math.max(0, this.ceiling - this.used);
  }
  async lookRewards(
    _rewards: Address,
    of: Address,
    ids: readonly Hex[],
    block?: bigint,
  ) {
    const max = block ?? this.head.number;
    return {
      there: this.held_.get(of.toLowerCase()) ?? 0,
      was: ids.map((id) => {
        const p = this.paid_.get(id);
        return p && p.block <= max ? { to: p.to, coins: p.coins } : null;
      }),
    };
  }
  async paid(_rewards: Address, id: Hex, block?: bigint) {
    const p = this.paid_.get(id);
    return p && p.block <= (block ?? this.head.number)
      ? { to: p.to, coins: p.coins }
      : null;
  }
  async deliver(
    _server: unknown,
    _rewards: Address,
    s: Send,
    mayPay: MayPay = () => {},
  ) {
    if (this.paid_.has(s.id)) return;
    await mayPay();
    this.deliverCount++;
    const purse = this.held_.get(REWARDS_ADDR.toLowerCase()) ?? 0;
    if (s.coins > purse || this.used + s.coins > this.ceiling) {
      throw new Error("refused");
    }
    this.held_.set(REWARDS_ADDR.toLowerCase(), purse - s.coins);
    const to = s.to.toLowerCase();
    this.held_.set(to, (this.held_.get(to) ?? 0) + s.coins);
    this.used += s.coins;
    const b = this.mine(1);
    this.paid_.set(s.id, { to: s.to, coins: s.coins, block: b.number });
  }
  async collect() {
    return false;
  }
}

function makeChainAdapter(world: PretendWorld): Chain {
  return new Proxy(world as unknown as Chain, {
    get(target, prop) {
      if (prop === "look") return world.lookRewards.bind(world);
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Real wire-level Very bridge + hosted verifier double exercising AES-256-GCM
 * encryption, decryption, and Groth16 publicSignals binding in packages/rewards/very-*.ts. */
function createVeryHttpDouble() {
  let seq = 0;
  const sessions = new Map<
    string,
    {
      envelope: { iv: string; payload: string };
      status: string;
      response?: { iv: string; payload: string };
    }
  >();
  let bridgeDown = false;
  let verifierValid = true;
  let verifierCalls = 0;
  let openCalls = 0;
  const openedAppIds: string[] = [];

  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (bridgeDown) {
      return new Response("down", { status: 503 });
    }
    if (url.endsWith("/sessions")) {
      openCalls++;
      const envelope = JSON.parse(String(init?.body)) as {
        iv: string;
        payload: string;
      };
      const sessionId = `very-session-${++seq}`;
      sessions.set(sessionId, { envelope, status: "pending" });
      return Response.json({ sessionId });
    }
    const pollMatch = /\/session\/([^/]+)$/.exec(url);
    if (pollMatch) {
      const s = sessions.get(decodeURIComponent(pollMatch[1]!));
      if (!s) return Response.json({ status: "error" });
      return Response.json({
        status: s.status,
        ...(s.response ? { response: s.response } : {}),
      });
    }
    if (url.endsWith("/verify")) {
      verifierCalls++;
      return Response.json({ status: verifierValid ? "valid" : "invalid" });
    }
    return new Response("not found", { status: 404 });
  };

  /** Simulates the Very mobile app scanning `launchUrl`, decrypting the
   * request, verifying its shape, and uploading an encrypted Groth16 proof. */
  function completeScanFromLaunchUrl(
    launchUrl: string,
    subject: string,
    tamper?: (signals: string[]) => void,
  ) {
    const parsed = new URL(launchUrl);
    assert.equal(parsed.protocol, "veros:");
    assert.equal(parsed.hostname, "verify");
    const sessionId = parsed.searchParams.get("sessionId")!;
    const keyB64 = parsed.searchParams.get("key")!;
    const key = Buffer.from(keyB64, "base64");
    const session = sessions.get(sessionId);
    assert.ok(session, `unknown Very session ${sessionId}`);

    const launch = JSON.parse(decrypt(session.envelope, key)) as {
      appId: string;
      idpContext: string;
      idpTypeId: string;
      idpQuery: string;
    };
    openedAppIds.push(launch.appId);
    assert.equal(launch.idpContext, CONTEXT);
    assert.equal(launch.idpTypeId, "3");
    const query = JSON.parse(launch.idpQuery) as {
      options: {
        expiredAtLowerBound: string;
        externalNullifier: string;
        pseudonym: string;
      };
    };
    const signals = [
      "3",
      CONTEXT_ID,
      subject,
      scopeSignal(query.options.externalNullifier),
      query.options.pseudonym,
      query.options.expiredAtLowerBound,
      "1",
      "0",
      FROM,
      TO,
    ];
    tamper?.(signals);
    const proof = JSON.stringify({
      proof: {
        pi_a: ["1", "2", "1"],
        pi_b: [
          ["1", "2"],
          ["3", "4"],
          ["1", "0"],
        ],
        pi_c: ["1", "2", "1"],
        protocol: "groth16",
        curve: "bn128",
      },
      publicSignals: signals,
    });
    session.status = "completed";
    session.response = encrypt(proof, key);
    return { sessionId, query };
  }

  return {
    fetcher,
    endpoints: {
      bridge: "https://bridge.very.test/api/v1",
      verifier: "https://verify.very.test/api/v1/verify",
    },
    completeScanFromLaunchUrl,
    setBridgeDown(v: boolean) {
      bridgeDown = v;
    },
    setVerifierValid(v: boolean) {
      verifierValid = v;
    },
    get openCalls() {
      return openCalls;
    },
    get verifierCalls() {
      return verifierCalls;
    },
    openedAppIds,
  };
}

function makeWeb2Deployment() {
  const addr1 = ("0x" + "71".repeat(20)) as Address;
  const addr3 = ("0x" + "73".repeat(20)) as Address;
  const addr4 = ("0x" + "74".repeat(20)) as Address;
  const addr5 = ("0x" + "75".repeat(20)) as Address;
  const hash1 = ("0x" + "81".repeat(32)) as Hex;
  const dirDoc = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: TEST_CHAIN_ID,
    directory: addr1,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "1".repeat(40),
    deploymentBlock: 1n,
    communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY,
    installationId: INSTALLATION_ID,
  });
  const config: Web2CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: TEST_CHAIN_ID,
    directory: addr1,
    communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY,
    installationId: INSTALLATION_ID,
    configurationRevision: 1,
    postsContract: addr3,
    controller: OWNER_ADDR,
    publisher: OWNER_ADDR,
    operatorPayments: addr4,
    learningRecords: addr5,
    app: { label: "community", origin: ORIGIN },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: { version: "1", sha256: hash1 },
      moderationSigner: OWNER_ADDR,
    },
    publisherRevocations: [],
  };
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin: ORIGIN,
    name: "Harbor Community",
    planId: "plan-1",
    postingPeriod: "daily",
    rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example/ipfs/"],
    managedOrigin: "https://managed.example",
    directoryProfile: dirDoc,
    posts: {
      address: addr3,
      runtimeCodeHash: hash1,
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "120" },
  };
  return { config, deployment };
}

async function seedSession(
  db: D1Database,
  accountId: string,
  wallet: Address,
  nowMs: number,
) {
  const tokenHex = keccak256(toHex(`session-${accountId}-${wallet}`)).slice(2);
  const authorId = keccak256(toHex(`author-${accountId}`));
  const csrf = `csrf-${accountId}`;
  // accountSession checks expires_at against Date.now(); stay valid against both
  // wall-clock time and the simulated chain clock.
  const expiresAt = Math.max(nowMs, Date.now()) + 365 * 86_400_000;
  await db.batch([
    db
      .prepare(
        "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
      )
      .bind(accountId, authorId, nowMs),
    db
      .prepare(
        "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
      )
      .bind(`bind-${accountId}`, accountId, wallet.toLowerCase(), nowMs),
    db
      .prepare(
        "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        hashText(tokenHex),
        COMMUNITY_ID,
        ORIGIN,
        accountId,
        `bind-${accountId}`,
        csrf,
        expiresAt,
      ),
  ]);
  return {
    cookie: `__Host-community_session=${tokenHex}`,
    csrf,
    wallet: wallet.toLowerCase() as Address,
  };
}

async function createEndToEndFixture(
  t: TestContext,
  options: {
    coinActive?: boolean;
    existingDir?: string;
    world?: PretendWorld;
    very?: ReturnType<typeof createVeryHttpDouble>;
    deliverRateLimit?: { maxRequests: number; windowSeconds: number };
  } = {},
) {
  const world = options.world ?? new PretendWorld();
  const very = options.very ?? createVeryHttpDouble();
  const root =
    options.existingDir ??
    (await realpath(await mkdtemp(join(tmpdir(), "coin-palm-e2e-"))));
  await chmod(root, 0o700);
  if (!options.existingDir) {
    t.after(() => rm(root, { recursive: true, force: true }));
  }
  const wizard = join(root, "wizard");
  const configDir = join(root, "config");
  const maintenanceDir = join(root, "maintenance");
  const secrets = join(root, "secrets");
  await mkdir(wizard, { mode: 0o700, recursive: true });
  await mkdir(configDir, { mode: 0o700, recursive: true });
  await mkdir(maintenanceDir, { mode: 0o700, recursive: true });
  await mkdir(secrets, { mode: 0o700, recursive: true });
  const readbackKey = join(secrets, "readback.key");
  await writeFile(readbackKey, "0".repeat(64), { mode: 0o600 });

  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    configurationRoot: configDir,
    maintenanceRoot: maintenanceDir,
    clock: () => world.clock,
    resolveOwner: () => OWNER_ADDR,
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
        net: world.net,
        chain: makeChainAdapter(world),
        beforeSend: hooks.beforeSend,
        ...(hooks.shutdownSignal
          ? { shutdownSignal: hooks.shutdownSignal }
          : {}),
        sendChain: world.toSendChain(),
      }),
    ...(options.deliverRateLimit
      ? { deliverRateLimit: options.deliverRateLimit }
      : {}),
    veryFetch: very.fetcher,
    veryEndpoints: very.endpoints,
    palmPollPauseMs: 0,
  });

  const listener = await listenCommunityCoin(readbackKey, service.dispatch);
  let closed = false;
  const closeHost = async () => {
    if (closed) return;
    closed = true;
    await listener.close();
    await service.close();
  };
  t.after(closeHost);

  const coinFetcher = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      fetchCommunityCoinSocket(
        listener.socketPath,
        input instanceof Request ? input : new Request(String(input), init),
      ),
  } as unknown as Pick<Fetcher, "fetch">;

  const runtime = await communityRuntime();
  t.after(() => runtime.dispose());
  const { config, deployment } = makeWeb2Deployment();

  // Explicitly NO REWARDS_PROFILE_JSON: proves coin palm scan is completely
  // independent of Rewards!
  const env = {
    DB: runtime.db,
    MEDIA: runtime.media,
    JOBS: { send: async () => {} },
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    COMMUNITY_COIN_SERVICE: coinFetcher,
  } as unknown as CommunityEnv;
  const ports: CommunityDependencies = {
    deployment,
    configuration: async () => config,
    freshConfiguration: async () => config,
    verifyLogin: async () => true,
    creatorHealth: async () => false,
    now: () => world.clock * 1000,
    ...(options.coinActive !== undefined
      ? { coinActive: options.coinActive }
      : {}),
  };

  const launchLive = async (purseCoins = 50_000) => {
    world.held_.set(REWARDS_ADDR.toLowerCase(), purseCoins);
    await service.owner.prepareLaunch({
      wish: {
        name: "Harbor",
        symbol: "HARBOR",
        picture: "",
        dollars: 50,
        perDay: 1000,
        streak: true,
      },
    });
    const confirmed = await service.owner.confirmLaunch();
    assert.equal(confirmed.live, true);
  };

  const earnDay = async (member: Address, day: number) => {
    assert.ok(
      dayAt(day) <= world.clock,
      `world.clock (${world.clock}) must be >= dayAt(${day}) (${dayAt(day)})`,
    );
    const r = await fetchCommunityCoinSocket(
      listener.socketPath,
      new Request("https://coin.internal/v1/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          communityId: COMMUNITY_ID,
          member,
          activity: "study",
          source: `study:${member}:d${day}`,
          at: dayAt(day),
        }),
      }),
    );
    assert.equal(r.status, 200);
  };

  const api = async (
    method: "GET" | "POST",
    path: string,
    session?: { cookie: string; csrf: string; wallet: Address },
    body?: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ) => {
    const headers: Record<string, string> = {
      ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}),
      ...(session
        ? {
            cookie: session.cookie,
            ...(method === "POST" ? { "x-csrf-token": session.csrf } : {}),
          }
        : {}),
      ...extraHeaders,
    };
    const res = await communityFetch(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        ...(method === "POST" && body !== undefined
          ? { body: JSON.stringify(body) }
          : {}),
      }),
      env,
      ports,
    );
    return {
      status: res.status,
      body: (await res.json()) as Record<string, any>,
    };
  };

  return {
    root,
    wizard,
    configDir,
    maintenanceDir,
    world,
    very,
    service,
    listener,
    env,
    ports,
    db: runtime.db,
    launchLive,
    earnDay,
    api,
    closeHost,
  };
}

test("installed site keeps coin palm/deliver/send routes switched off by default and enforces auth/CSRF", { timeout: 30_000 }, async (t) => {
  assert.equal(COMMUNITY_COIN_SEND_ACTIVE, false);
  const f = await createEndToEndFixture(t);
  await f.launchLive();
  const s1 = await seedSession(f.db, "acct-1", MEMBER_1, f.world.clock * 1000);

  // Coin stays off on an installed site without coinActive opt-in.
  for (const path of [
    "/api/coin/palm/intents",
    "/api/coin/deliver",
    "/api/coin/send/press",
    "/api/coin/send/status",
  ]) {
    const res = await f.api("POST", path, s1, {});
    assert.equal(res.status, 404, path);
  }

  // Opt-in enabled: cross-origin -> 403, wrong CSRF -> 403, unauthenticated -> 401, account switch -> 409.
  const fOn = await createEndToEndFixture(t, { coinActive: true });
  await fOn.launchLive();
  const sOn = await seedSession(
    fOn.db,
    "acct-on",
    MEMBER_1,
    fOn.world.clock * 1000,
  );
  assert.equal(
    (
      await fOn.api("POST", "/api/coin/palm/intents", sOn, {}, {
        origin: "https://evil.example",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fOn.api("POST", "/api/coin/palm/intents", sOn, {}, {
        "x-csrf-token": "wrong-csrf",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fOn.api("POST", "/api/coin/palm/intents", undefined, {}, {
        origin: ORIGIN,
      })
    ).status,
    401,
  );
  const wrongAccount = await fOn.api(
    "POST",
    "/api/coin/palm/intents",
    sOn,
    {},
    { "x-study-account": MEMBER_2 },
  );
  assert.equal(wrongAccount.status, 409);
  assert.equal(wrongAccount.body.error, "study_account_changed");
});

test("coin palm scan apart from Rewards uses real Very encryption and proof binding, stores only subjectHash, and enforces one palm per community", { timeout: 30_000 }, async (t) => {
  const f = await createEndToEndFixture(t, { coinActive: true });
  await f.launchLive();
  const s1 = await seedSession(f.db, "acct-1", MEMBER_1, f.world.clock * 1000);
  const s2 = await seedSession(f.db, "acct-2", MEMBER_2, f.world.clock * 1000);

  // 1. Open palm scan intent for Member 1 (no REWARDS_PROFILE_JSON anywhere!).
  const opened = await f.api("POST", "/api/coin/palm/intents", s1, {});
  assert.equal(opened.status, 200);
  assert.equal(opened.body.alreadyScanned, false);
  assert.equal(opened.body.wallet, MEMBER_1);
  assert.equal(opened.body.intent.state, "pending");
  assert.ok(String(opened.body.intent.launch_url).startsWith("veros://verify?"));
  const intentId = opened.body.intent.intent_id as string;

  // Opening again while pending returns the SAME open intent without calling Very again.
  const openedAgain = await f.api("POST", "/api/coin/palm/intents", s1, {});
  assert.equal(openedAgain.status, 200);
  assert.equal(openedAgain.body.intent.intent_id, intentId);
  assert.equal(f.very.openCalls, 1);

  // GET reads pending without polling; POST /complete while bridge pending stays pending.
  const peek = await f.api("GET", `/api/coin/palm/intents/${intentId}`, s1);
  assert.equal(peek.status, 200);
  assert.equal(peek.body.scanned, false);
  assert.equal(peek.body.intent.state, "pending");
  const stillPending = await f.api(
    "POST",
    `/api/coin/palm/intents/${intentId}/complete`,
    s1,
    {},
  );
  assert.equal(stillPending.status, 200);
  assert.equal(stillPending.body.scanned, false);
  assert.equal(stillPending.body.intent.state, "pending");

  // 2. Temporary Very outage returns 503 coin_palm_unavailable and keeps intent open.
  f.very.setBridgeDown(true);
  const outage = await f.api(
    "POST",
    `/api/coin/palm/intents/${intentId}/complete`,
    s1,
    {},
  );
  assert.equal(outage.status, 503);
  assert.equal(outage.body.error, "coin_palm_unavailable");
  f.very.setBridgeDown(false);

  // 3. Complete Very scan with real AES-256-GCM encryption + Groth16 signals.
  const rawSubject = "987654321012345";
  f.very.completeScanFromLaunchUrl(opened.body.intent.launch_url, rawSubject);
  assert.equal(f.very.openedAppIds[0], DEFAULT_COIN_VERY_APP_ID);

  const completed = await f.api(
    "POST",
    `/api/coin/palm/intents/${intentId}/complete`,
    s1,
    {},
  );
  assert.equal(completed.status, 200);
  assert.equal(completed.body.scanned, true);
  assert.equal(completed.body.wallet, MEMBER_1);
  assert.equal(completed.body.intent.state, "verified");
  assert.equal(completed.body.intent.launch_url, null);
  assert.equal(f.very.verifierCalls, 1);

  // Verify SQLite stores ONLY the community-scoped subjectHash, wipes key_hex
  // and launch_url, and NEVER stores the raw Very decimal subject or proof!
  const db = new DatabaseSync(coinDbPath(f.wizard, "test"), { readOnly: true });
  try {
    const checkedRow = db
      .prepare("select member, wallet, subject_hash from checked where member = ?")
      .get(MEMBER_1) as { member: string; wallet: string; subject_hash: string };
    const { scope } = coinPalmScope(COMMUNITY_ID, TEST_CHAIN_ID);
    assert.equal(
      checkedRow.subject_hash,
      coinPalmSubjectHash(scope, rawSubject),
    );
    assert.notEqual(checkedRow.subject_hash, rawSubject);
    const intentRow = db
      .prepare("select state, key_hex, launch_url from coin_palm_intents where intent_id = ?")
      .get(intentId) as { state: string; key_hex: string; launch_url: string };
    assert.equal(intentRow.state, "verified");
    assert.equal(intentRow.key_hex, "");
    assert.equal(intentRow.launch_url, "");
  } finally {
    db.close();
  }

  // Repeat open by same member with same wallet -> alreadyScanned without calling Very.
  const already = await f.api("POST", "/api/coin/palm/intents", s1, {});
  assert.equal(already.status, 200);
  assert.equal(already.body.alreadyScanned, true);
  assert.equal(already.body.intent, null);
  assert.equal(f.very.openCalls, 1);

  // 4. Member 2 tries to reuse the SAME palm in the SAME community -> subject_conflict!
  const opened2 = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(opened2.status, 200);
  f.very.completeScanFromLaunchUrl(opened2.body.intent.launch_url, rawSubject);
  const conflict = await f.api(
    "POST",
    `/api/coin/palm/intents/${opened2.body.intent.intent_id}/complete`,
    s2,
    {},
  );
  assert.equal(conflict.status, 200);
  assert.equal(conflict.body.scanned, false);
  assert.equal(conflict.body.conflict, "palm_taken");
  assert.equal(conflict.body.intent.state, "subject_conflict");

  // 5. Tampered proof signal or verifier rejection expires the intent and links nothing.
  const openedTamper = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(openedTamper.status, 200);
  f.very.completeScanFromLaunchUrl(
    openedTamper.body.intent.launch_url,
    "111222333444",
    (signals) => {
      signals[4] = "99999"; // wrong pseudonym/challenge binding
    },
  );
  const rejected = await f.api(
    "POST",
    `/api/coin/palm/intents/${openedTamper.body.intent.intent_id}/complete`,
    s2,
    {},
  );
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.scanned, false);
  assert.equal(rejected.body.intent.state, "expired");
  assert.equal(rejected.body.rejected, true);

  // 5b. Hosted verifier rejecting a proof expires the intent and links nothing.
  f.very.setVerifierValid(false);
  const openedBadVerifier = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(openedBadVerifier.status, 200);
  f.very.completeScanFromLaunchUrl(
    openedBadVerifier.body.intent.launch_url,
    "222333444555",
  );
  const verifierRejected = await f.api(
    "POST",
    `/api/coin/palm/intents/${openedBadVerifier.body.intent.intent_id}/complete`,
    s2,
    {},
  );
  assert.equal(verifierRejected.status, 200);
  assert.equal(verifierRejected.body.scanned, false);
  assert.equal(verifierRejected.body.intent.state, "expired");
  assert.equal(verifierRejected.body.rejected, true);
  f.very.setVerifierValid(true);

  // 6. Cross-community isolation: the SAME palm produces a distinct scope and
  //    subjectHash in another community, and mainnet stays refused unconditionally.
  const scopeA = coinPalmScope(COMMUNITY_ID, TEST_CHAIN_ID);
  const scopeB = coinPalmScope(OTHER_COMMUNITY_ID, TEST_CHAIN_ID);
  assert.notEqual(scopeA.scope, scopeB.scope);
  assert.notEqual(scopeA.externalNullifier, scopeB.externalNullifier);
  assert.notEqual(
    coinPalmSubjectHash(scopeA.scope, rawSubject),
    coinPalmSubjectHash(scopeB.scope, rawSubject),
  );
  assert.throws(() => coinPalmScope(COMMUNITY_ID, 4326), /coin_mainnet_refused/);
  assert.throws(
    () =>
      new CoinPalmBook(":memory:", {
        chainId: 4326,
        communityId: COMMUNITY_ID,
      }),
    /coin_mainnet_refused/,
  );

  // 7. Expired intent closes cleanly when TTL elapses, and rate limiting kicks in
  //    at 5 scans per 10 minutes with retryAfterSeconds, then recovers after the window.
  const openedLate = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(openedLate.status, 200);
  f.world.mine(Math.ceil(COIN_PALM_PENDING_TTL_MS / 1000) + 5);
  const lateRead = await f.api(
    "POST",
    `/api/coin/palm/intents/${openedLate.body.intent.intent_id}/complete`,
    s2,
    {},
  );
  assert.equal(lateRead.status, 200);
  assert.equal(lateRead.body.intent.state, "expired");
  assert.equal(lateRead.body.rejected, undefined);

  // 5th scan for s2 inside the 10-minute window (opens & expires on tampered proof).
  const openedFifth = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(openedFifth.status, 200);
  f.very.completeScanFromLaunchUrl(
    openedFifth.body.intent.launch_url,
    "333444555666",
    (signals) => {
      signals[4] = "12345";
    },
  );
  assert.equal(
    (
      await f.api(
        "POST",
        `/api/coin/palm/intents/${openedFifth.body.intent.intent_id}/complete`,
        s2,
        {},
      )
    ).body.intent.state,
    "expired",
  );

  // 6th scan within the 10-minute window -> 429 coin_palm_rate_limited.
  const limited = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, "coin_palm_rate_limited");
  assert.ok(
    typeof limited.body.retryAfterSeconds === "number" &&
      limited.body.retryAfterSeconds > 0,
  );

  // Once the 10-minute window rolls past the earlier attempts, opening succeeds again.
  f.world.mine(Math.ceil(COIN_PALM_SCAN_WINDOW_MS / 1000) + 5);
  const afterWindow = await f.api("POST", "/api/coin/palm/intents", s2, {});
  assert.equal(afterWindow.status, 200);
  assert.equal(afterWindow.body.intent.state, "pending");
});

test("delivery to checked wallet: on-demand, daily ceiling, pause/upgrade hold, scheduled weekly/daily sweep, Send handoff, and backup return", { timeout: 30_000 }, async (t) => {
  const f = await createEndToEndFixture(t, {
    coinActive: true,
    world: new PretendWorld(dayAt(3)),
  });
  await f.launchLive(50_000);
  const s1 = await seedSession(f.db, "acct-1", MEMBER_1, f.world.clock * 1000);
  const s2 = await seedSession(f.db, "acct-2", MEMBER_2, f.world.clock * 1000);

  // Member 1 earns 4 consecutive days (1000 + 1100 + 1200 + 1300 = 4600 coins).
  for (const d of [0, 1, 2, 3]) await f.earnDay(MEMBER_1, d);

  // Delivery before palm scan is refused with 409 palm_scan_needed.
  const beforeScan = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(beforeScan.status, 409);
  assert.equal(beforeScan.body.error, "palm_scan_needed");
  assert.equal(f.world.deliverCount, 0);

  // Complete palm scan for Member 1.
  const open1 = await f.api("POST", "/api/coin/palm/intents", s1, {});
  f.very.completeScanFromLaunchUrl(open1.body.intent.launch_url, "5550001");
  const done1 = await f.api(
    "POST",
    `/api/coin/palm/intents/${open1.body.intent.intent_id}/complete`,
    s1,
    {},
  );
  assert.equal(done1.body.scanned, true);

  // Pause and upgrade hold refuse delivery when wallet is short, without erasing palm scan.
  await f.service.owner.setDeliveryPaused({ paused: true });
  const whilePaused = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(whilePaused.status, 503);
  assert.equal(whilePaused.body.error, "coin_delivery_paused");
  await f.service.owner.setDeliveryPaused({ paused: false });

  await writeFile(
    join(f.configDir, UPGRADE_JOURNAL),
    JSON.stringify({ phase: "promoting" }),
  );
  const whileHeld = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(whileHeld.status, 503);
  assert.equal(whileHeld.body.error, "coin_delivery_held");
  await rm(join(f.configDir, UPGRADE_JOURNAL), { force: true });

  // Daily ceiling caps delivery at 2500 -> minCoins: 3000 returns 409 rest_later
  // with 2500 delivered on-chain; next day delivers the remaining 2100.
  f.world.ceiling = 2500;
  const partial = await f.api("POST", "/api/coin/deliver", s1, {
    minCoins: 3000,
  });
  assert.equal(partial.status, 409);
  assert.equal(partial.body.error, "rest_later");
  assert.equal(partial.body.onChainCoins, 2500);
  assert.equal(partial.body.reason, "daily_cap");
  assert.equal(f.world.held_.get(MEMBER_1), 2500);

  // Already holding 2500 on-chain: minCoins: 2000 succeeds immediately even while paused!
  await f.service.owner.setDeliveryPaused({ paused: true });
  const alreadyHeld = await f.api("POST", "/api/coin/deliver", s1, {
    minCoins: 2000,
  });
  assert.equal(alreadyHeld.status, 200);
  assert.equal(alreadyHeld.body.onChainCoins, 2500);
  await f.service.owner.setDeliveryPaused({ paused: false });

  // Member 2 earns day 3 (1000 coins) and scans palm.
  await f.earnDay(MEMBER_2, 3);
  const open2 = await f.api("POST", "/api/coin/palm/intents", s2, {});
  f.very.completeScanFromLaunchUrl(open2.body.intent.launch_url, "5550002");
  assert.equal(
    (
      await f.api(
        "POST",
        `/api/coin/palm/intents/${open2.body.intent.intent_id}/complete`,
        s2,
        {},
      )
    ).body.scanned,
    true,
  );

  // Advance 1 day (day 4, ceiling resets) and run communityScheduled -> triggers
  // /v1/delivery/run non-blockingly and delivers to checked wallets!
  // Ledger.inTurn() serves Member 2 first (never paid yet -> gets all 1000) and
  // Member 1 second (already got 2500 earlier -> gets 1500 to 4000, 600 waits).
  f.world.advanceDays(1);
  f.world.ceiling = 2500;
  await communityScheduled(f.env, f.ports);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const view = await f.service.owner.read();
    if (view.lastDelivery !== null) break;
  }
  const afterSweep1 = await f.service.owner.read();
  assert.ok(afterSweep1.lastDelivery !== null);
  assert.equal(afterSweep1.lastDelivery.waitingCount, 1);
  assert.equal(f.world.held_.get(MEMBER_2), 1000);
  assert.equal(f.world.held_.get(MEMBER_1), 4000);

  // Because waitingCount > 0, the next scheduled sweep is due in 1 day (daily retry),
  // NOT 7 days! Advance 1 day (day 5) -> communityScheduled delivers Member 1's remaining 600!
  f.world.advanceDays(1);
  await communityScheduled(f.env, f.ports);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const view = await f.service.owner.read();
    if (view.lastDelivery && view.lastDelivery.waitingCount === 0) break;
  }
  const afterSweep2 = await f.service.owner.read();
  assert.equal(afterSweep2.lastDelivery?.waitingCount, 0);
  assert.equal(f.world.held_.get(MEMBER_1), 4600);
  assert.equal(f.world.held_.get(MEMBER_2), 1000);

  // With waitingCount === 0, the schedule reverts to weekly (7 days): earning
  // day 4 (+1100 streak day 2) and advancing only 2 days (day 7) does NOT run a sweep yet.
  await f.earnDay(MEMBER_2, 4);
  f.world.advanceDays(2);
  const deliversBeforeEarlyTick = f.world.deliverCount;
  await communityScheduled(f.env, f.ports);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(f.world.deliverCount, deliversBeforeEarlyTick);
  assert.equal(f.world.held_.get(MEMBER_2), 1000);

  // Worker-side OneAtATime coin send triggers automatic delivery BEFORE Send:
  // Member 1 holds 4600 on-chain, earns day 7 (+1000 -> 5600 total), and presses
  // Send for 5000 -> /api/coin/send/press delivers the 1000 on-chain automatically!
  await f.earnDay(MEMBER_1, 7);
  const pressed = await f.api("POST", "/api/coin/send/press", s1, {
    to: RECIPIENT,
    amount: 5000,
    shown: zeroHash,
    nonce: "0x112233445566",
  });
  assert.equal(pressed.status, 200);
  assert.equal(pressed.body.kind, "prepared");
  assert.equal(pressed.body.calls.length, 2);
  assert.equal(f.world.held_.get(MEMBER_1), 5600);

  // ETH/USDm/Swap token field is refused at Worker boundary.
  const badToken = await f.api("POST", "/api/coin/send/press", s1, {
    token: "eth",
    to: RECIPIENT,
    amount: 10,
    shown: zeroHash,
    nonce: "0x112233445567",
  });
  assert.equal(badToken.status, 400);

  // Execute batch on chain double and verify Worker status settles to "sent".
  const mined = f.world.executeBatch(MEMBER_1, pressed.body.calls as Call[]);
  const status = await f.api("POST", "/api/coin/send/status", s1, {
    shown: zeroHash,
    presses: [{
      what: pressed.body.what,
      before: pressed.body.before,
      until: pressed.body.until,
      to: RECIPIENT,
      amount: 5000,
    }],
  });
  assert.equal(status.status, 200);
  assert.equal(status.body.results[pressed.body.what].status, "sent");
  assert.equal(status.body.results[pressed.body.what].txHash, mined.txHash);
  assert.equal(f.world.held_.get(RECIPIENT), 5000);
  assert.equal(f.world.held_.get(MEMBER_1), 600);

  // Backup return without manual release: snapshot DB before delivering Member 2's
  // 1100 due coins, deliver, restore snapshot, and confirm nothing is paid twice!
  {
    const snap = new DatabaseSync(coinDbPath(f.wizard, "test"));
    try {
      snap.exec("pragma wal_checkpoint(truncate)");
    } finally {
      snap.close();
    }
  }
  const backupDir = await realpath(
    await mkdtemp(join(tmpdir(), "coin-palm-backup-")),
  );
  t.after(() => rm(backupDir, { recursive: true, force: true }));
  const backupDb = join(backupDir, "coin.sqlite");
  const backupKey = join(backupDir, "signer.hex");
  await copyFile(coinDbPath(f.wizard, "test"), backupDb);
  await copyFile(coinKeyPath(f.wizard, "test"), backupKey);

  const deliveredBeforeReturn = await f.api("POST", "/api/coin/deliver", s2, {});
  assert.equal(deliveredBeforeReturn.status, 200);
  assert.equal(f.world.held_.get(MEMBER_2), 2100);
  const deliversBefore = f.world.deliverCount;

  // Close, restore old snapshot, start a new host on the same folder, and
  // call /api/coin/deliver again: chain reconciliation takes over prior payment
  // automatically (no manual release!) and pays NOTHING a second time!
  await f.closeHost();
  await rm(`${coinDbPath(f.wizard, "test")}-wal`, { force: true });
  await rm(`${coinDbPath(f.wizard, "test")}-shm`, { force: true });
  await copyFile(backupDb, coinDbPath(f.wizard, "test"));
  await copyFile(backupKey, coinKeyPath(f.wizard, "test"));
  await chmod(coinDbPath(f.wizard, "test"), 0o600);
  await chmod(coinKeyPath(f.wizard, "test"), 0o600);

  const fReturned = await createEndToEndFixture(t, {
    coinActive: true,
    existingDir: f.root,
    world: f.world,
    very: f.very,
  });
  const s2Returned = await seedSession(
    fReturned.db,
    "acct-2-ret",
    MEMBER_2,
    f.world.clock * 1000,
  );
  const deliveredAfterReturn = await fReturned.api(
    "POST",
    "/api/coin/deliver",
    s2Returned,
    {},
  );
  assert.equal(deliveredAfterReturn.status, 200);
  assert.equal(f.world.held_.get(MEMBER_2), 2100);
  assert.equal(f.world.deliverCount, deliversBefore);

  // Coin service down during communityScheduled never fails site maintenance!
  const downEnv: CommunityEnv = {
    ...fReturned.env,
    COMMUNITY_COIN_SERVICE: {
      fetch: async () => {
        throw new Error("socket_down");
      },
    } as unknown as Pick<Fetcher, "fetch">,
  };
  await communityScheduled(downEnv, fReturned.ports);
});

test("repair 8 (worker + deliver): all five POST routes enforce 8 KiB jsonBody cap and deliver enforces per-member rate limit", { timeout: 30_000 }, async (t) => {
  const f = await createEndToEndFixture(t, {
    coinActive: true,
    deliverRateLimit: { maxRequests: 2, windowSeconds: 60 },
  });
  await f.launchLive();
  const s1 = await seedSession(f.db, "acct-cap-1", MEMBER_1, f.world.clock * 1000);
  const s2 = await seedSession(f.db, "acct-cap-2", MEMBER_2, f.world.clock * 1000);

  const routes = [
    "/api/coin/palm/intents",
    "/api/coin/palm/intents/intent_12345678/complete",
    "/api/coin/deliver",
    "/api/coin/send/press",
    "/api/coin/send/status",
  ];
  const oversized = JSON.stringify({ pad: "x".repeat(9 * 1024) });

  for (const path of routes) {
    // > 8 KiB body -> 413 body_too_large via streaming jsonBody before reaching host socket!
    const tooBigRes = await communityFetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          cookie: s1.cookie,
          "x-csrf-token": s1.csrf,
        },
        body: oversized,
      }),
      f.env,
      f.ports,
    );
    assert.equal(tooBigRes.status, 413, `${path} must reject >8 KiB with 413`);
    const tooBigJson = (await tooBigRes.json()) as { error: string };
    assert.equal(tooBigJson.error, "body_too_large");

    // Non-JSON content-type -> 415 json_required.
    const wrongTypeRes = await communityFetch(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "text/plain",
          cookie: s1.cookie,
          "x-csrf-token": s1.csrf,
        },
        body: "{}",
      }),
      f.env,
      f.ports,
    );
    assert.equal(wrongTypeRes.status, 415, `${path} must reject text/plain with 415`);
    const wrongTypeJson = (await wrongTypeRes.json()) as { error: string };
    assert.equal(wrongTypeJson.error, "json_required");
  }

  // Per-member rate limit on /api/coin/deliver: 3rd attempt in 60s returns 429
  // coin_delivery_rate_limited with retryAfterSeconds; Member 2 stays unaffected.
  assert.equal((await f.api("POST", "/api/coin/deliver", s1, {})).status, 409);
  assert.equal((await f.api("POST", "/api/coin/deliver", s1, {})).status, 409);
  const limitedDeliver = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(limitedDeliver.status, 429);
  assert.equal(limitedDeliver.body.error, "coin_delivery_rate_limited");
  assert.ok(limitedDeliver.body.retryAfterSeconds >= 1);

  const member2Deliver = await f.api("POST", "/api/coin/deliver", s2, {});
  assert.equal(member2Deliver.status, 409);
  assert.equal(member2Deliver.body.error, "palm_scan_needed");

  // Window elapses -> Member 1 is allowed again.
  f.world.mine(61);
  const afterWindow = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(afterWindow.status, 409);
  assert.equal(afterWindow.body.error, "palm_scan_needed");
});

test("repair 9: host delivery and Wizard upkeep share all three disk holds and ignore web2-return-hold.json", { timeout: 30_000 }, async (t) => {
  const f = await createEndToEndFixture(t, { coinActive: true });
  await f.launchLive();
  const s1 = await seedSession(f.db, "acct-hold-1", MEMBER_1, f.world.clock * 1000);

  // Member 1 earns coins and scans palm so delivery would otherwise succeed.
  await f.earnDay(MEMBER_1, 0);
  const opened = await f.api("POST", "/api/coin/palm/intents", s1, {});
  f.very.completeScanFromLaunchUrl(opened.body.intent.launch_url, "990001");
  assert.equal(
    (
      await f.api(
        "POST",
        `/api/coin/palm/intents/${opened.body.intent.intent_id}/complete`,
        s1,
        {},
      )
    ).body.scanned,
    true,
  );

  const roots = {
    configurationRoot: f.configDir,
    maintenanceRoot: f.maintenanceDir,
  };

  // 1. Upgrade journal hold -> both host and Wizard report "upgrade" and host refuses delivery.
  const upgradePath = join(f.configDir, UPGRADE_JOURNAL);
  await writeFile(upgradePath, JSON.stringify({ phase: "promoting" }));
  assert.equal(await readDeliveryHoldOnDisk(f.configDir, f.maintenanceDir), "upgrade");
  assert.equal(await readCoinDeliveryHold(roots), "upgrade");
  const heldUpgrade = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(heldUpgrade.status, 503);
  assert.equal(heldUpgrade.body.error, "coin_delivery_held");
  await rm(upgradePath, { force: true });

  // 2. Restore journal hold -> both host and Wizard report "restore" and host refuses delivery.
  const restorePath = join(f.configDir, "web2-restore-journal.json");
  await writeFile(restorePath, JSON.stringify({ phase: "restoring" }));
  assert.equal(await readDeliveryHoldOnDisk(f.configDir, f.maintenanceDir), "restore");
  assert.equal(await readCoinDeliveryHold(roots), "restore");
  const heldRestore = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(heldRestore.status, 503);
  assert.equal(heldRestore.body.error, "coin_delivery_held");
  await rm(restorePath, { force: true });

  // 3. Return-in-progress maintenance guard -> both host and Wizard report "return" and host refuses delivery.
  const guardPath = join(f.maintenanceDir, "maintenance-guard.json");
  await writeFile(guardPath, JSON.stringify({ schema: RETURN_GUARD }));
  assert.equal(await readDeliveryHoldOnDisk(f.configDir, f.maintenanceDir), "return");
  assert.equal(await readCoinDeliveryHold(roots), "return");
  const heldReturn = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(heldReturn.status, 503);
  assert.equal(heldReturn.body.error, "coin_delivery_held");

  // 4. Generic maintenance guard -> both report "upgrade" and host refuses delivery.
  await writeFile(
    guardPath,
    JSON.stringify({ schema: "pirate.maintenance-guard/1" }),
  );
  assert.equal(await readDeliveryHoldOnDisk(f.configDir, f.maintenanceDir), "upgrade");
  assert.equal(await readCoinDeliveryHold(roots), "upgrade");
  const heldMaint = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(heldMaint.status, 503);
  assert.equal(heldMaint.body.error, "coin_delivery_held");
  await rm(guardPath, { force: true });

  // 5. Post-return `web2-return-hold.json` MUST NOT hold coin deliveries!
  const returnHoldPath = join(f.configDir, "web2-return-hold.json");
  await writeFile(returnHoldPath, JSON.stringify({ active: true }));
  assert.equal(await readDeliveryHoldOnDisk(f.configDir, f.maintenanceDir), null);
  assert.equal(await readCoinDeliveryHold(roots), null);
  const delivered = await f.api("POST", "/api/coin/deliver", s1, {});
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.onChainCoins, 1000);
});
