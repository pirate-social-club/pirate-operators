// Failures guarded for Part 3 (community coin earning):
// 1. Coin stays switched off on an installed site while part 4 is absent.
// 2. A site without a coin behaves unchanged and closes receipts on coin_not_live.
// 3. Study saves a receipt atomically with lesson completion, ignores non-final
//    submissions, lost CAS races, and Telegram-linked lessons.
// 4. Karaoke qualifies final completed performances with audio and >= 1 assessed
//    line (including score 0), and rejects abandoned, silent, or unassessed takes.
// 5. Dance saves a receipt on first submission receipt (converted from ms to s)
//    without counting later verdicts again.
// 6. Activities before live().at close with coin_not_started; same-day second
//    activity returns first: false; next 17:00 UTC day advances streak and coins.
// 7. Coin service silence, 503 try_again, or >5 s timeout never fails an activity
//    or maintenance, backs off up to 1 hour, and confirms when service returns.
// 8. A 400 or 409 source_reused fault keeps the receipt, reports once, and stops
//    retrying.
// 9. Picture proxy serves immutable JPEG bytes; /api/coin/wallet degrades chain
//    fields to null on RPC failure while keeping local streak and history;
//    /api/coin/transfers serves outgoing on-chain transfers; part 4 endpoints
//    remain absent (404).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  Miniflare,
  Response as MiniflareResponse,
  type Request as MiniflareRequest,
} from "miniflare";
import type { Address, Hex } from "viem";
import {
  buildCoinWalletPresentation,
  type LiveCoinWalletData,
} from "../apps/web/src/wallet/coin-wallet-presentation.ts";
import type { CoinTransferEntry } from "../apps/web/src/api-contract.ts";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
} from "../deploy/linux/community-coin-program-adapter.ts";
import { createCommunityCoinService } from "../deploy/linux/community-coin-service.ts";
import {
  ensureCoinStorage,
  openExistingCoinStorage,
} from "../deploy/linux/community-coin-storage.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { hashText } from "../packages/community/common.ts";
import type { LegacyCommunityConfig } from "../packages/community/config-manifest.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import type { Chain, Launched, MayPay, Paid } from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import {
  networks,
  TEST_CHAIN_ID,
  type Network,
} from "../packages/community-coin/network.ts";
import { digest } from "../packages/protocol/index.ts";
import {
  newLesson,
  type LessonState,
} from "../packages/study/lesson.ts";
import { StudyLessonStore } from "../packages/study/lesson-store.ts";
import {
  telegramStudyFence,
  type TelegramStudyFacts,
} from "../packages/study/telegram-publication.ts";
import {
  communityFetch,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import {
  coinReceiptInsertIfChangedStatement,
  coinReceiptInsertStatement,
  coinRetryBackoffSeconds,
  COMMUNITY_COIN_SITE_ACTIVE,
  danceCoinReceipt,
  deliverCoinReceiptBySource,
  drainPendingCoinReceipts,
  karaokeCoinReceipt,
  readMemberCoinCompletion,
  scheduleCoinReceiptDelivery,
  studyCoinReceipt,
} from "../services/community-coin.ts";
import type {
  HistoricalCommunityDeploymentProfile,
  Web2CommunityDeploymentProfile,
} from "../services/community-deployment-profile.ts";
import type { DancePrivateRequestSession } from "../services/dance-private-session.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";
import {
  liveStudy,
  type StudyCommunityPorts,
  type StudyEnv,
} from "../services/study-community.ts";
import { recoverStudyLessons } from "../services/study-recovery.ts";
import {
  livePrivateStudyV5,
  type StudyV5Request,
} from "../services/study-v5-community.ts";
import { jpeg } from "./fixtures/community-image.ts";

const E18 = 10n ** 18n;
const ORIGIN = "https://community.example";
const COMMUNITY_KEY = ("0x" + "ab".repeat(32)) as Hex;
const INSTALLATION_ID = ("0x" + "ef".repeat(32)) as Hex;
const COMMUNITY_ID = directoryInstanceId(6343, COMMUNITY_KEY);
const OWNER = ("0x" + "50".repeat(20)) as Address;
const MEMBER_A = ("0x" + "10".repeat(20)) as Address;
const MEMBER_B = ("0x" + "20".repeat(20)) as Address;
const RECIPIENT = ("0x" + "33".repeat(20)) as Address;
const COIN_ADDR = ("0x" + "c1".repeat(20)) as Address;
const REWARDS_ADDR = ("0x" + "c2".repeat(20)) as Address;
const STARTER_ADDR = networks.test.starters[0]!;
const dayAt = (day: number, offset = 100) => EPOCH + day * DAY + offset;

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
  launchedResult: Launched | null = null;
  transferLogs: Array<{
    address: Address;
    transactionHash: Hex;
    blockNumber: bigint;
    args: { from: Address; to: Address; value: bigint };
  }> = [];

  readonly read = {
    getBalance: async ({ address }: { address: Address }) => {
      this.#checkRpc();
      return this.eth_.get(address.toLowerCase()) ?? 2n * 10n ** 15n;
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
    this.now++;
  }

  async time() {
    this.#checkRpc();
    return this.clock;
  }

  async held(token: Address, of: Address) {
    this.#checkRpc();
    if (token.toLowerCase() === this.net.usdm.toLowerCase()) {
      return this.usdm_.get(of.toLowerCase()) ?? 12_400_000_000_000_000_000n;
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
    return {
      pay: null,
      usdm: (BigInt(Math.round(this.ownerDollars * 100)) * E18) / 100n,
      eth: 0n,
      has: this.ownerDollars,
      fee: 0.5,
      missing: Math.max(0, Math.ceil(dollars + 1 - this.ownerDollars)),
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
    return p && p.block <= (block ?? this.now)
      ? { to: p.to, coins: p.coins }
      : null;
  }

  async deliver(
    _server: unknown,
    _rewards: Address,
    _s: Send,
    _mayPay: MayPay = () => {},
  ) {
    this.#checkRpc();
  }

  async collect() {
    this.#checkRpc();
  }
}

async function openMigratedDb(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "coin-earning-db-")));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openSqliteD1(join(dir, "community.sqlite"));
  t.after(() => db.close());
  const migrationsDir = join(process.cwd(), "apps/community-wizard/infra/migrations");
  const selected = communityMigrations(await readdir(migrationsDir), {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
    privateDance: true,
    studyGraderV5: true,
    liveSwarm: true,
    livePaid: true,
    quicknet: true,
    drawingSender: true,
    coinReceipts: true,
  });
  const plan = JSON.parse(
    execFileSync(
      "python3",
      ["-B", join(process.cwd(), "deploy/linux/split-migrations.py"), migrationsDir, JSON.stringify(selected)],
      { encoding: "utf8", maxBuffer: 8 * 1024 ** 2 },
    ),
  ) as Array<{ statements: string[] }>;
  for (const migration of plan) {
    await db.batch(migration.statements.map((stmt) => db.prepare(stmt)));
  }
  return { dir, db: db as unknown as D1Database };
}

async function seedSession(
  db: D1Database,
  accountId: string,
  wallet: Address,
  tokenHex: string,
) {
  const createdAt = Date.now();
  const expiresAt = createdAt + 86_400_000;
  await db.batch([
    db
      .prepare(
        "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
      )
      .bind(accountId, `author-${accountId}`, createdAt),
    db
      .prepare(
        "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
      )
      .bind(`bind-${accountId}`, accountId, wallet.toLowerCase(), createdAt),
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
        `csrf-${accountId}`,
        expiresAt,
      ),
  ]);
  return `__Host-community_session=${tokenHex}`;
}

function makeConfigAndDeployment(): {
  config: LegacyCommunityConfig;
  deployment: HistoricalCommunityDeploymentProfile;
} {
  const addr1 = ("0x" + "71".repeat(20)) as Address;
  const addr2 = ("0x" + "72".repeat(20)) as Address;
  const addr3 = ("0x" + "73".repeat(20)) as Address;
  const addr4 = ("0x" + "74".repeat(20)) as Address;
  const addr5 = ("0x" + "75".repeat(20)) as Address;
  const hash1 = ("0x" + "81".repeat(32)) as Hex;
  const config: LegacyCommunityConfig = {
    schema: "pirate.community-config/1",
    chainId: 6343,
    directory: addr1,
    communityId: COMMUNITY_ID,
    registry: addr2,
    tld: "example",
    configurationRevision: 1,
    postsContract: addr3,
    controller: OWNER,
    publisher: OWNER,
    operatorPayments: addr4,
    learningRecords: addr5,
    app: {
      label: "community",
      tokenGeneration: "0",
      origin: ORIGIN,
      httpsAlias: null,
      hnsIngress: "none",
    },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: { version: "1", sha256: hash1 },
      moderationSigner: OWNER,
    },
    publisherRevocations: [],
  };
  const deployment: HistoricalCommunityDeploymentProfile = {
    schema: "pirate.community-deployment/1",
    origin: ORIGIN,
    name: "Test Community",
    planId: "plan-1",
    postingPeriod: "daily",
    rpcUrl: "https://rpc.example",
    ipfsGateways: ["https://ipfs.example/ipfs/"],
    managedOrigin: "https://managed.example",
    creatorOrigin: "https://creator.example",
    directoryProfile: {
      chainId: 6343,
      communityId: COMMUNITY_ID,
      registry: addr2,
      directory: addr1,
      directoryCodeHash: hash1,
      deploymentBlock: "1",
    },
    posts: {
      address: addr3,
      runtimeCodeHash: hash1,
      deploymentBlock: "1",
    },
  };
  return { config, deployment };
}

function makeWeb2ConfigAndDeployment() {
  const addr1 = ("0x" + "71".repeat(20)) as Address;
  const addr3 = ("0x" + "73".repeat(20)) as Address;
  const addr4 = ("0x" + "74".repeat(20)) as Address;
  const addr5 = ("0x" + "75".repeat(20)) as Address;
  const hash1 = ("0x" + "81".repeat(32)) as Hex;
  const dirDoc = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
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
    chainId: 6343,
    directory: addr1,
    communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY,
    installationId: INSTALLATION_ID,
    configurationRevision: 1,
    postsContract: addr3,
    controller: OWNER,
    publisher: OWNER,
    operatorPayments: addr4,
    learningRecords: addr5,
    app: { label: "community", origin: ORIGIN },
    feed: { endpoint: `${ORIGIN}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: { version: "1", sha256: hash1 },
      moderationSigner: OWNER,
    },
    publisherRevocations: [],
  };
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin: ORIGIN,
    name: "Test Community",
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

async function openCoinServiceFixture(
  t: TestContext,
  wizardDir: string,
  chain: PretendChain,
  options: { launchLive?: boolean } = {},
) {
  await mkdir(wizardDir, { recursive: true, mode: 0o700 });
  await chmod(wizardDir, 0o700);
  let storage: Awaited<ReturnType<typeof ensureCoinStorage>> | null = null;
  const service = createCommunityCoinService({
    network: "test",
    chainId: TEST_CHAIN_ID,
    communityId: COMMUNITY_ID,
    clock: () => chain.clock,
    resolveOwner: async () => OWNER,
    async getExistingStorage() {
      if (storage) return storage;
      storage = await openExistingCoinStorage({
        wizardDirectory: wizardDir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      });
      return storage;
    },
    async ensureStorage() {
      if (storage) return storage;
      storage = await ensureCoinStorage({
        wizardDirectory: wizardDir,
        network: "test",
        chainId: TEST_CHAIN_ID,
        communityId: COMMUNITY_ID,
      });
      return storage;
    },
    openProgram: (handle, hooks) =>
      createCoinProgramAdapter(handle, {
        net: networks.test,
        chain: chain as unknown as Chain,
        beforeSend: hooks.beforeSend,
      }),
    estimateWithoutStorage: createCoinEstimator(
      networks.test,
      chain as unknown as Chain,
    ),
  });
  t.after(() => service.close());

  let pictureHash = "";
  if (options.launchLive) {
    const kept = await service.owner.keep({
      draft: {
        name: "Test Community",
        symbol: "WAVE",
        picture: `data:image/jpeg;base64,${jpeg}`,
        dollars: 50,
        perDay: 1_000,
        streak: true,
      },
    });
    pictureHash = kept.draft.picture;
    const prepared = await service.owner.prepareLaunch({
      wish: {
        name: "Test Community",
        symbol: "WAVE",
        picture: pictureHash,
        dollars: 50,
        perDay: 1_000,
        streak: true,
      },
    });
    const launchedAt = dayAt(0, 50);
    chain.held_.set(REWARDS_ADDR.toLowerCase(), 50_000_000);
    chain.launchedResult = {
      coin: COIN_ADDR,
      rewards: REWARDS_ADDR,
      starter: prepared.starter,
      attempt: prepared.attempt,
      name: "Test Community",
      symbol: "WAVE",
      at: launchedAt,
    };
    const confirmed = await service.owner.confirmLaunch();
    assert.equal(confirmed.live, true);
  }

  const fetcher = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      service.dispatch(
        input instanceof Request ? input : new Request(String(input), init),
      ),
  } as unknown as Pick<Fetcher, "fetch">;
  return { service, fetcher, pictureHash };
}

function sampleKaraokeResult(
  overrides: Partial<KaraokeResultBody> = {},
): KaraokeResultBody {
  const ticketId = ("0x" + "91".repeat(32)) as Hex;
  return {
    serviceMode: "internal",
    attemptId: ("0x" + "92".repeat(32)) as Hex,
    ticketId,
    communityId: COMMUNITY_ID,
    participant: MEMBER_A,
    songHash: ("0x" + "93".repeat(32)) as Hex,
    manifestSha256: ("0x" + "94".repeat(32)) as Hex,
    quoteId: ("0x" + "98".repeat(32)) as Hex,
    community: OWNER,
    mode: "performance",
    status: "completed",
    finality: "final",
    revision: 1,
    startedAt: dayAt(0, 60),
    lastAudioAt: dayAt(0, 95),
    performanceEndedAt: dayAt(0, 100),
    endedAt: dayAt(0, 105),
    closedAtBlock: 100,
    summary: { scoreBps: 0, coverageBps: 10000, scoringVersion: 1 },
    presentation: {
      finalScore: 0,
      lyricsScore: 0,
      timingScore: 0,
      timingTrend: "on_time",
      scoredLineCount: 1,
      uncertainLineCount: 0,
      bestCombo: 0,
    },
    summaryHash: ("0x" + "95".repeat(32)) as Hex,
    lines: [
      { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 0 },
    ],
    billing: [],
    linesHash: ("0x" + "96".repeat(32)) as Hex,
    billingHash: ("0x" + "97".repeat(32)) as Hex,
    linesTotal: 1,
    unmeasuredCount: 0,
    rewardScoreBps: 0,
    paidCount: 0,
    paidAmount: "0",
    ...overrides,
  };
}

test("installed sites keep the community coin switched off while part 4 is absent", async (t) => {
  assert.equal(COMMUNITY_COIN_SITE_ACTIVE, false);
  const { dir, db } = await openMigratedDb(t);
  const chain = new PretendChain();
  const { fetcher, pictureHash } = await openCoinServiceFixture(
    t,
    join(dir, "wizard"),
    chain,
    { launchLive: true },
  );
  const cookie = await seedSession(db, "acc-a", MEMBER_A, "a".repeat(64));
  const { config, deployment } = makeConfigAndDeployment();
  let socketHits = 0;
  const countingFetcher: Pick<Fetcher, "fetch"> = {
    fetch: (input, init) => {
      socketHits++;
      return fetcher.fetch(input, init);
    },
  };
  const env = {
    DB: db,
    COMMUNITY_COIN_SERVICE: countingFetcher,
  } as unknown as CommunityEnv;
  const ports: CommunityDependencies = {
    deployment,
    configuration: async () => config,
    verifyLogin: async () => true,
    creatorHealth: async () => false,
    now: () => dayAt(0, 200) * 1000,
  };

  const caps = await communityFetch(
    new Request(`${ORIGIN}/api/capabilities`),
    env,
    ports,
  );
  assert.equal(caps.status, 200);
  const capsBody = (await caps.json()) as { coin?: unknown };
  assert.equal(capsBody.coin, undefined);

  for (const path of [
    "/api/coin/wallet",
    "/api/coin/transfers",
    "/api/coin/completion?activity=study&id=lesson-1",
    `/api/coin/picture/${pictureHash}`,
  ]) {
    const res = await communityFetch(
      new Request(`${ORIGIN}${path}`, { headers: { cookie } }),
      env,
      ports,
    );
    assert.equal(res.status, 404, `expected 404 for ${path} when coin is off`);
  }
  assert.equal(socketHits, 0);
});

test("Study, Karaoke, and Dance qualification and atomic receipt insertion rules", async (t) => {
  const { db } = await openMigratedDb(t);
  const nowMs = dayAt(0, 200) * 1000;
  const { config } = makeConfigAndDeployment();
  const owner = { accountId: "acc-study", communityId: COMMUNITY_ID };
  await db
    .prepare(
      "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
    )
    .bind(owner.accountId, "author-study", nowMs)
    .run();
  const song = {
    chainId: 6343,
    postsContract: config.postsContract,
    communityId: COMMUNITY_ID,
    postId: ("0x" + "44".repeat(32)) as Hex,
    lyricRevision: 1,
  };
  const manifestDigest = ("0x" + "66".repeat(32)) as Hex;
  const makeLine = (n: number) => ({
    ...song,
    lineId: (`0x${String(n).padStart(64, "0")}`) as Hex,
    lineVersion: 1,
    text: `line ${n}`,
    language: "en",
    manifestDigest,
  });

  // Helper to seed an active Study lesson with an already-assessed attempt so
  // makeStudyLessonService.get() reconciles and finishes the lesson through the
  // real service layer (not by calling StudyLessonStore.update directly).
  const seedActiveWithAssessedAttempt = async (opts: {
    requestId: string;
    attemptId: string;
    remaining: 1 | 2;
    startedAt: number;
    expiresAt?: number;
    completedAt: number;
    extraState?: Partial<LessonState>;
    publication?: {
      bindingJson: string;
      state?: string;
    };
  }) => {
    const rawStore = new StudyLessonStore(db);
    const fourLines = [1, 2, 3, 4].map(makeLine);
    const resolvedCount = 4 - opts.remaining;
    const base = newLesson(song, fourLines, opts.startedAt);
    const state: LessonState = {
      ...base,
      items: base.items.map((item, idx) =>
        idx < resolvedCount
          ? {
              ...item,
              presentations: 1,
              lastQueueOrdinal: idx,
              mastered: true,
              resolved: true,
              firstPassOutcome: "correct" as const,
            }
          : item,
      ),
      presentationCount: resolvedCount,
      ...(opts.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      ...(opts.extraState ?? {}),
      currentIndex: resolvedCount,
      currentAttemptId: opts.attemptId,
      takeNumber: 1,
    };
    const row = await rawStore.create(owner, opts.requestId, state);
    await db
      .prepare(
        `INSERT INTO study_attempts(
          attempt_id, account_id, community_id, request_id, line_json, policy,
          started_at, completed_at, state, audio_digest, audio_duration_ms,
          lesson_id, presentation_number, take_number, grade_json, failure
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        opts.attemptId,
        owner.accountId,
        owner.communityId,
        `req-${opts.attemptId}`,
        JSON.stringify(fourLines[resolvedCount]),
        "script_aware_token_phonetic_v5",
        opts.startedAt,
        opts.completedAt,
        "assessed",
        "0x" + "aa".repeat(32),
        1200,
        row.lesson_id,
        resolvedCount + 1,
        1,
        JSON.stringify({ correct: true, scoreBps: 10000, rerecordReason: null }),
        null,
      )
      .run();
    if (opts.publication) {
      await db
        .prepare(
          `INSERT INTO study_publications(
            lesson_id, account_id, community_id, learner, source_json,
            binding_json, state, receipt_json, created_at, updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          row.lesson_id,
          owner.accountId,
          owner.communityId,
          MEMBER_A.toLowerCase(),
          JSON.stringify({}),
          opts.publication.bindingJson,
          opts.publication.state ?? "bound",
          null,
          opts.startedAt,
          opts.startedAt,
        )
        .run();
    }
    return row;
  };

  const savedSources: string[] = [];
  const coinReceipts = {
    enabled: true,
    onSaved: (source: string) => savedSources.push(source),
  };
  const noopOperator = {
    fetch: async () => new Response("unavailable", { status: 503 }),
  } as unknown as Fetcher;

  // 1. Private V5 Study service finishes a 2-line attempt (still active -> no receipt)
  //    and a 1-line lesson (completed -> atomic receipt written via makeStudyLessonService).
  const speechPolicy = {
    communityId: COMMUNITY_ID,
    keyGeneration: "gen1",
    dailyUnits: 10,
    websiteStudyReservedUnits: 5,
    telegramTrialUnits: 0,
  };
  const v5Profile = {
    schema: "pirate.study-private-runtime/5" as const,
    version: 5 as const,
    chainId: 6343 as const,
    communityId: COMMUNITY_ID,
    sourceChainId: 6343 as const,
    contract: config.learningRecords,
    releaseHash: ("0x" + "78".repeat(32)) as Hex,
    speechPolicyHash: digest(speechPolicy),
  };
  const v5Env: StudyEnv = {
    KARAOKE_SERVICE_MODE: "internal",
    KARAOKE_OPERATOR: noopOperator,
    KARAOKE_SIGNER_PRIVATE_KEY: ("0x" + "11".repeat(32)) as Hex,
    KARAOKE_OPERATOR_ADDRESS: ("0x" + "76".repeat(20)) as Address,
    KARAOKE_PAYMENT_CHAIN_ID: "6343",
    STUDY_RUNTIME: "private-v5",
    STUDY_PRIVATE_V5_PROFILE: JSON.stringify(v5Profile),
    SPEECH_ADMISSION_CONFIG: JSON.stringify(speechPolicy),
    SPEECH_BUDGET: {} as unknown as StudyEnv["SPEECH_BUDGET"],
  };
  const v5Request: StudyV5Request = {
    session: {
      actor: { accountId: owner.accountId, wallet: MEMBER_A.toLowerCase() },
    } as unknown as DancePrivateRequestSession,
    check: async () => {},
    near: db,
    accept: () => {},
  };
  const v5Ports: StudyCommunityPorts = {
    env: v5Env,
    db,
    config,
    reads: {} as StudyCommunityPorts["reads"],
    now: () => nowMs,
    coinReceipts,
    privateV5: v5Request,
  };
  const v5Extra: Partial<LessonState> = {
    privateV5: {
      schema: "pirate.study-private-entry/5",
      version: 5,
      publication: { kind: "private" },
      profileHash: digest(v5Profile),
      learner: MEMBER_A.toLowerCase() as Address,
      source: {
        schema: "pirate.lyric-manifest/1",
        postId: song.postId,
        revision: 1,
        language: "en",
        lines: [],
      } as unknown as NonNullable<LessonState["privateV5"]>["source"],
    },
  };
  const v5Service = livePrivateStudyV5(
    v5Ports,
    { account_id: owner.accountId, wallet: MEMBER_A },
    v5Request,
  );
  const v5Active = await seedActiveWithAssessedAttempt({
    requestId: "req-study-v5-active-01",
    attemptId: "att-v5-active-1",
    remaining: 2,
    startedAt: nowMs - 5000,
    completedAt: nowMs - 1000,
    extraState: v5Extra,
  });
  const afterOneLine = await v5Service.get(v5Active.lesson_id);
  assert.equal(afterOneLine.status, "active");
  assert.equal(
    (
      await db
        .prepare("SELECT count(*) AS n FROM coin_completion_receipts")
        .first<{ n: number }>()
    )?.n,
    0,
  );

  const v5Done = await seedActiveWithAssessedAttempt({
    requestId: "req-study-v5-done-0001",
    attemptId: "att-v5-done-1",
    remaining: 1,
    startedAt: nowMs - 5000,
    completedAt: nowMs,
    extraState: v5Extra,
  });
  const v5Completed = await v5Service.get(v5Done.lesson_id);
  assert.equal(v5Completed.status, "completed");
  assert.ok(savedSources.includes(`study:${v5Done.lesson_id}`));
  const v5Receipt = await db
    .prepare(
      "SELECT source, member, activity, completed_at, status FROM coin_completion_receipts WHERE source = ?",
    )
    .bind(`study:${v5Done.lesson_id}`)
    .first<{
      source: string;
      member: string;
      activity: string;
      completed_at: number;
      status: string;
    }>();
  assert.deepEqual(v5Receipt, {
    source: `study:${v5Done.lesson_id}`,
    member: MEMBER_A.toLowerCase(),
    activity: "study",
    completed_at: Math.floor(nowMs / 1000),
    status: "pending",
  });

  // 2. Website liveStudy (V4) writes receipt through makeStudyLessonService;
  //    Telegram-linked liveStudy completes the lesson with ZERO coin receipt.
  const authId = ("0x" + "13".repeat(32)) as Hex;
  const v4Env: StudyEnv = {
    KARAOKE_SERVICE_MODE: "internal",
    KARAOKE_OPERATOR: noopOperator,
    KARAOKE_SIGNER_PRIVATE_KEY: ("0x" + "11".repeat(32)) as Hex,
    KARAOKE_OPERATOR_ADDRESS: ("0x" + "76".repeat(20)) as Address,
    KARAOKE_PAYMENT_CHAIN_ID: "6343",
    STUDY_RESULTS_V4_CONTRACT: config.learningRecords,
    STUDY_TELEGRAM_AUTHORITY: noopOperator,
  };
  const v4Ports: StudyCommunityPorts = {
    env: v4Env,
    db,
    config,
    reads: {} as StudyCommunityPorts["reads"],
    now: () => nowMs,
    coinReceipts,
  };
  const v4WebRow = await seedActiveWithAssessedAttempt({
    requestId: "req-study-v4-web-00001",
    attemptId: "att-v4-web-1",
    remaining: 1,
    startedAt: nowMs - 5000,
    completedAt: nowMs,
    publication: {
      bindingJson: JSON.stringify({
        target: { version: 4 },
        authorization: { id: authId },
        offer: { authorizationId: authId },
      }),
    },
  });
  const webService = liveStudy(v4Ports, {
    account_id: owner.accountId,
    wallet: MEMBER_A,
  });
  const webCompleted = await webService.get(v4WebRow.lesson_id);
  assert.equal(webCompleted.status, "completed");
  assert.ok(savedSources.includes(`study:${v4WebRow.lesson_id}`));
  const webReceipt = await db
    .prepare("SELECT source, status FROM coin_completion_receipts WHERE source = ?")
    .bind(`study:${v4WebRow.lesson_id}`)
    .first<{ source: string; status: string }>();
  assert.deepEqual(webReceipt, {
    source: `study:${v4WebRow.lesson_id}`,
    status: "pending",
  });

  const tgFacts: TelegramStudyFacts = {
    schema: "pirate.study.telegram-publication-fence/1",
    version: 1,
    grantId: "grant-tg-1",
    actor: {
      communityId: COMMUNITY_ID,
      botId: "90001",
      generation: 1,
      userId: "101",
      chatId: "101",
    },
    accountId: owner.accountId,
    authorityVersion: "v1",
  };
  const tgFence = telegramStudyFence({ facts: tgFacts, hash: digest(tgFacts) });
  const tgRow = await seedActiveWithAssessedAttempt({
    requestId: "req-study-tg-linked-01",
    attemptId: "att-tg-linked-1",
    remaining: 1,
    startedAt: nowMs - 5000,
    completedAt: nowMs,
    extraState: {
      telegram: { fenceHash: tgFence.hash, authorizationId: authId },
    },
    publication: {
      bindingJson: JSON.stringify({
        target: { version: 4 },
        authorization: { id: authId },
        offer: {
          speechChannel: "telegram-linked",
          telegramFence: { hash: tgFence.hash },
          authorizationId: authId,
        },
      }),
    },
  });
  const linkedService = liveStudy(
    v4Ports,
    { account_id: owner.accountId, wallet: MEMBER_A },
    {
      fence: tgFence,
      authorizationId: authId,
      startedAt: nowMs - 5000,
      check: async () => {},
    },
  );
  const tgCompleted = await linkedService.get(tgRow.lesson_id);
  assert.equal(tgCompleted.status, "completed");
  assert.equal(savedSources.includes(`study:${tgRow.lesson_id}`), false);
  assert.equal(
    await db
      .prepare("SELECT 1 FROM coin_completion_receipts WHERE source = ?")
      .bind(`study:${tgRow.lesson_id}`)
      .first(),
    null,
  );

  // 3. Scheduled recoverStudyLessons also saves receipts for website lessons
  //    and excludes Telegram-linked lessons (note b).
  const recWebRow = await seedActiveWithAssessedAttempt({
    requestId: "req-study-recover-web1",
    attemptId: "att-recover-web-1",
    remaining: 1,
    startedAt: nowMs - 10_000,
    expiresAt: nowMs - 1_000,
    completedAt: nowMs - 2_000,
    publication: {
      bindingJson: JSON.stringify({
        target: { version: 4 },
        authorization: { id: authId },
        offer: { authorizationId: authId },
      }),
    },
  });
  const recTgRow = await seedActiveWithAssessedAttempt({
    requestId: "req-study-recover-tg01",
    attemptId: "att-recover-tg-1",
    remaining: 1,
    startedAt: nowMs - 10_000,
    expiresAt: nowMs - 1_000,
    completedAt: nowMs - 2_000,
    extraState: {
      telegram: { fenceHash: tgFence.hash, authorizationId: authId },
    },
    publication: {
      bindingJson: JSON.stringify({
        target: { version: 4 },
        authorization: { id: authId },
        offer: {
          speechChannel: "telegram-linked",
          telegramFence: { hash: tgFence.hash },
          authorizationId: authId,
        },
      }),
    },
  });
  await recoverStudyLessons(v4Ports, 20);
  assert.ok(savedSources.includes(`study:${recWebRow.lesson_id}`));
  assert.ok(
    await db
      .prepare("SELECT 1 FROM coin_completion_receipts WHERE source = ?")
      .bind(`study:${recWebRow.lesson_id}`)
      .first(),
  );
  assert.equal(savedSources.includes(`study:${recTgRow.lesson_id}`), false);
  assert.equal(
    await db
      .prepare("SELECT 1 FROM coin_completion_receipts WHERE source = ?")
      .bind(`study:${recTgRow.lesson_id}`)
      .first(),
    null,
  );

  // 4. Lost CAS race writes neither lesson nor receipt.
  const casStore = new StudyLessonStore(db, {
    onCompleteStatement: (lessonId, state) => {
      const receipt = studyCoinReceipt(
        COMMUNITY_ID,
        MEMBER_A,
        lessonId,
        state,
        nowMs,
      );
      return receipt ? coinReceiptInsertIfChangedStatement(db, receipt) : null;
    },
  });
  const casBase = newLesson(song, [1, 2, 3, 4].map(makeLine), nowMs - 5000);
  const casCreated = await casStore.create(
    owner,
    "req-study-cas-race-001",
    casBase,
  );
  assert.equal(
    await casStore.update(owner, casCreated, {
      ...casBase,
      presentationCount: 1,
    }),
    true,
  );
  assert.equal(
    await casStore.update(owner, casCreated, {
      ...casBase,
      status: "completed",
      completedAt: nowMs,
      currentIndex: null,
      completionReason: "all_resolved",
    }),
    false,
  );
  assert.equal(
    await db
      .prepare("SELECT 1 FROM coin_completion_receipts WHERE source = ?")
      .bind(`study:${casCreated.lesson_id}`)
      .first(),
    null,
  );

  // Karaoke: assessed score of 0 counts; abandoned, no-audio, or silent-only do not.
  const zeroScore = karaokeCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    sampleKaraokeResult({ summary: { scoreBps: 0, coverageBps: 10000, scoringVersion: 1 } }),
    nowMs,
  );
  assert.ok(zeroScore);
  assert.equal(zeroScore.activity, "karaoke");
  assert.equal(zeroScore.completedAt, dayAt(0, 100));

  assert.equal(
    karaokeCoinReceipt(COMMUNITY_ID, MEMBER_A, sampleKaraokeResult({ status: "abandoned" }), nowMs),
    null,
  );
  assert.equal(
    karaokeCoinReceipt(COMMUNITY_ID, MEMBER_A, sampleKaraokeResult({ lastAudioAt: null }), nowMs),
    null,
  );
  assert.equal(
    karaokeCoinReceipt(
      COMMUNITY_ID,
      MEMBER_A,
      sampleKaraokeResult({
        lines: [{ lineId: "l1", lineVersion: 1, status: "silent", scoreBps: null }],
      }),
      nowMs,
    ),
    null,
  );

  // Dance: converts ms submission timestamp to whole seconds, idempotent insert.
  const dance = danceCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    "0x" + "55".repeat(32),
    dayAt(0, 150) * 1000 + 789,
    nowMs,
  );
  assert.ok(dance);
  assert.equal(dance.completedAt, dayAt(0, 150));
  assert.equal(dance.source, `dance:${"0x" + "55".repeat(32)}`);
  await db.batch([
    coinReceiptInsertStatement(db, dance),
    coinReceiptInsertStatement(db, dance),
  ]);
  const danceCount = await db
    .prepare("SELECT count(*) AS n FROM coin_completion_receipts WHERE activity = 'dance'")
    .first<{ n: number }>();
  assert.equal(danceCount?.n, 1);
});

test("end-to-end earning across days, second-activity same day, picture proxy, wallet view, and transfers", async (t) => {
  const { dir, db } = await openMigratedDb(t);
  const chain = new PretendChain();
  const { fetcher, pictureHash } = await openCoinServiceFixture(
    t,
    join(dir, "wizard"),
    chain,
    { launchLive: true },
  );
  const cookieA = await seedSession(db, "acc-a", MEMBER_A, "1".repeat(64));
  const cookieB = await seedSession(db, "acc-b", MEMBER_B, "2".repeat(64));
  const { config, deployment } = makeConfigAndDeployment();
  const env = {
    DB: db,
    COMMUNITY_COIN_SERVICE: fetcher,
  } as unknown as CommunityEnv;
  const ports: CommunityDependencies = {
    deployment,
    configuration: async () => config,
    verifyLogin: async () => true,
    creatorHealth: async () => false,
    coinActive: true,
    now: () => chain.clock * 1000,
  };

  // Capabilities advertise live coin metadata.
  const capsRes = await communityFetch(
    new Request(`${ORIGIN}/api/capabilities`),
    env,
    ports,
  );
  assert.equal(capsRes.status, 200);
  const caps = (await capsRes.json()) as {
    coin?: { symbol: string; name: string; pictureHash: string; dailyMin: number; dailyMax: number; streakEnabled: boolean };
  };
  assert.deepEqual(caps.coin, {
    name: "Test Community",
    symbol: "WAVE",
    pictureHash,
    dailyMin: 1_000,
    dailyMax: 2_000,
    streakEnabled: true,
  });

  // Picture proxy returns exact immutable JPEG; invalid hash is 404.
  const picRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/picture/${pictureHash}`),
    env,
    ports,
  );
  assert.equal(picRes.status, 200);
  assert.equal(picRes.headers.get("content-type"), "image/jpeg");
  assert.equal(
    picRes.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(picRes.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(
    Buffer.from(await picRes.arrayBuffer()),
    Buffer.from(jpeg, "base64"),
  );
  const missingPic = await communityFetch(
    new Request(`${ORIGIN}/api/coin/picture/${"f".repeat(64)}`),
    env,
    ports,
  );
  assert.equal(missingPic.status, 404);

  // Pre-launch activity deletes the receipt on coin_not_started and returns status: none.
  const preLaunch = studyCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    "lesson-prelaunch",
    { status: "completed", completedAt: dayAt(0, 10) * 1000 },
    chain.clock * 1000,
  )!;
  await coinReceiptInsertStatement(db, preLaunch).run();
  const preRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/completion?activity=study&id=lesson-prelaunch`, {
      headers: { cookie: cookieA, "x-study-account": MEMBER_A },
    }),
    env,
    ports,
  );
  assert.equal(preRes.status, 200);
  assert.deepEqual(await preRes.json(), { status: "none" });
  const preRow = await db
    .prepare("SELECT status, last_error FROM coin_completion_receipts WHERE source = ?")
    .bind("study:lesson-prelaunch")
    .first<{ status: string; last_error: string }>();
  assert.equal(preRow, null);

  // Day 0 Study earns 1,000 WAVE and starts a 1-day streak.
  const day0Study = studyCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    "lesson-day0",
    { status: "completed", completedAt: dayAt(0, 100) * 1000 },
    chain.clock * 1000,
  )!;
  await coinReceiptInsertStatement(db, day0Study).run();
  const day0Res = await communityFetch(
    new Request(`${ORIGIN}/api/coin/completion?activity=study&id=lesson-day0`, {
      headers: { cookie: cookieA, "x-study-account": MEMBER_A },
    }),
    env,
    ports,
  );
  assert.equal(day0Res.status, 200);
  const day0Body = (await day0Res.json()) as {
    status: string;
    result: {
      first: boolean;
      coins: number;
      bonus: number;
      total: number;
      streak: number;
      tomorrow: number;
      nextBonus: { day: number; coins: number } | null;
      week: boolean[];
      coin: { symbol: string; name: string; pictureHash: string };
    };
  };
  assert.equal(day0Body.status, "confirmed");
  assert.equal(day0Body.result.first, true);
  assert.equal(day0Body.result.coins, 1_000);
  assert.equal(day0Body.result.bonus, 0);
  assert.equal(day0Body.result.total, 1_000);
  assert.equal(day0Body.result.streak, 1);
  assert.equal(day0Body.result.tomorrow, 1_100);
  assert.deepEqual(day0Body.result.nextBonus, { day: 7, coins: 5_000 });
  assert.deepEqual(day0Body.result.week, [true, false, false, false, false, false, false]);
  assert.equal(day0Body.result.coin.symbol, "WAVE");

  // Cross-member isolation: member B cannot read member A's completion, and
  // mismatched x-study-account is refused with 409.
  const otherRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/completion?activity=study&id=lesson-day0`, {
      headers: { cookie: cookieB, "x-study-account": MEMBER_B },
    }),
    env,
    ports,
  );
  assert.equal(otherRes.status, 200);
  assert.deepEqual(await otherRes.json(), { status: "none" });
  const mismatchRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/completion?activity=study&id=lesson-day0`, {
      headers: { cookie: cookieA, "x-study-account": MEMBER_B },
    }),
    env,
    ports,
  );
  assert.equal(mismatchRes.status, 409);

  // Second activity same learning day (Karaoke): first === false.
  const day0Karaoke = karaokeCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    sampleKaraokeResult({ performanceEndedAt: dayAt(0, 120) }),
    chain.clock * 1000,
  )!;
  await coinReceiptInsertStatement(db, day0Karaoke).run();
  const secondRes = await communityFetch(
    new Request(
      `${ORIGIN}/api/coin/completion?activity=karaoke&id=${sampleKaraokeResult().ticketId}`,
      { headers: { cookie: cookieA, "x-study-account": MEMBER_A } },
    ),
    env,
    ports,
  );
  assert.equal(secondRes.status, 200);
  const secondBody = (await secondRes.json()) as {
    status: string;
    result: { first: boolean; streak: number; total: number };
  };
  assert.equal(secondBody.status, "confirmed");
  assert.equal(secondBody.result.first, false);
  assert.equal(secondBody.result.streak, 1);

  // Next 17:00 UTC learning day (Dance): earns 1,100 WAVE, streak 2.
  chain.clock = dayAt(1, 200);
  const day1Dance = danceCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    "0x" + "66".repeat(32),
    dayAt(1, 180) * 1000,
    chain.clock * 1000,
  )!;
  await coinReceiptInsertStatement(db, day1Dance).run();
  const day1Res = await communityFetch(
    new Request(
      `${ORIGIN}/api/coin/completion?activity=dance&id=${"0x" + "66".repeat(32)}`,
      { headers: { cookie: cookieA, "x-study-account": MEMBER_A } },
    ),
    env,
    ports,
  );
  assert.equal(day1Res.status, 200);
  const day1Body = (await day1Res.json()) as {
    status: string;
    result: { first: boolean; coins: number; streak: number; tomorrow: number; week: boolean[] };
  };
  assert.equal(day1Body.status, "confirmed");
  assert.equal(day1Body.result.first, true);
  assert.equal(day1Body.result.coins, 1_100);
  assert.equal(day1Body.result.streak, 2);
  assert.equal(day1Body.result.tomorrow, 1_200);
  assert.deepEqual(day1Body.result.week, [true, true, false, false, false, false, false]);

  // Wallet view returns earned coins, USDm, ETH, streak, and history; transfers
  // returns outgoing Transfer events separately.
  chain.transferLogs.push({
    address: COIN_ADDR,
    transactionHash: ("0x" + "ef".repeat(32)) as Hex,
    blockNumber: 120n,
    args: { from: MEMBER_A, to: RECIPIENT, value: 500n * E18 },
  });
  const walletRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/wallet`, { headers: { cookie: cookieA } }),
    env,
    ports,
  );
  assert.equal(walletRes.status, 200);
  const walletBody = (await walletRes.json()) as LiveCoinWalletData;
  assert.equal(walletBody.live, true);
  assert.equal(walletBody.hasEarned, true);
  assert.equal(walletBody.coins, 2_100);
  assert.equal(walletBody.usdm, "12.4");
  assert.equal(walletBody.eth, "0.002");
  assert.equal(walletBody.streak.days, 2);
  assert.equal(walletBody.streak.doneToday, true);
  assert.equal(walletBody.history.length, 2);
  assert.equal(walletBody.history[0]!.activity, "dance");
  assert.equal(walletBody.history[0]!.ago, 0);
  assert.equal(walletBody.history[1]!.activity, "study");
  assert.equal(walletBody.history[1]!.ago, 1);

  const transfersRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/transfers`, { headers: { cookie: cookieA } }),
    env,
    ports,
  );
  assert.equal(transfersRes.status, 200);
  const transfersBody = (await transfersRes.json()) as {
    transfers: CoinTransferEntry[];
  };
  assert.deepEqual(transfersBody, {
    transfers: [
      {
        txHash: "0x" + "ef".repeat(32),
        blockNumber: "120",
        to: RECIPIENT.toLowerCase(),
        coins: 500,
      },
    ],
  });

  // Cross-layer contract test: feed the real coin service's /api/coin/wallet
  // and /api/coin/transfers responses directly into the Wallet view model so
  // decimal formatting and parsing cannot drift apart.
  const presented = buildCoinWalletPresentation(
    walletBody,
    transfersBody.transfers,
    "en",
  );
  assert.equal(presented.chainUnavailable, false);
  assert.equal(presented.totalUsd, "$15.42");
  assert.deepEqual(
    presented.tokens.map((token) => [token.symbol, token.amount, token.usdValue]),
    [
      ["USDm", "12.40", "$12.40"],
      ["ETH", "0.002", "$3.00"],
      ["WAVE", "2,100", "$0.02"],
    ],
  );
  assert.equal(presented.detailActivity[0]?.kind, "sent");
  assert.equal(presented.detailActivity[0]?.amountLabel, "-500");
  assert.equal(presented.detailActivity[1]?.kind, "dance");
  assert.equal(presented.detailActivity[2]?.kind, "study");

  // When RPC fails, /api/coin/wallet still returns local streak and history
  // while chain fields degrade to null.
  chain.rpcFails = true;
  const degradedRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/wallet`, { headers: { cookie: cookieA } }),
    env,
    ports,
  );
  assert.equal(degradedRes.status, 200);
  const degradedBody = (await degradedRes.json()) as LiveCoinWalletData;
  const degradedPresented = buildCoinWalletPresentation(degradedBody, [], "en");
  assert.equal(degradedPresented.totalUsd, null);
  assert.deepEqual(
    degradedPresented.tokens.map((token) => [token.symbol, token.amount, token.usdValue]),
    [["WAVE", "—", "—"]],
  );
  assert.equal(degradedPresented.hubActivity.length, 2);
  assert.equal(degradedBody.live, true);
  assert.equal(degradedBody.hasEarned, true);
  assert.equal(degradedBody.coins, null);
  assert.equal(degradedBody.usdm, null);
  assert.equal(degradedBody.eth, null);
  assert.equal(degradedBody.streak.days, 2);
  assert.equal(degradedBody.history.length, 2);

  // Swap and unmounted legacy coin paths stay 404 (part 4a mounts palm intents,
  // deliver, and OneAtATime send under /api/coin/palm/intents*, /api/coin/deliver,
  // and /api/coin/send/{press,status}).
  for (const unmountedPath of [
    "/api/coin/palm",
    "/api/coin/send",
    "/api/coin/swap",
  ]) {
    const res = await communityFetch(
      new Request(`${ORIGIN}${unmountedPath}`, {
        method: "POST",
        headers: { cookie: cookieA, origin: ORIGIN },
      }),
      env,
      ports,
    );
    assert.equal(res.status, 404, `unmounted coin path ${unmountedPath} must be 404`);
  }
});

test("outage, 503 try_again, timeout backoff up to 1 hour, scheduled drain, and fault once-reporting", async (t) => {
  assert.equal(coinRetryBackoffSeconds(1), 60);
  assert.equal(coinRetryBackoffSeconds(2), 120);
  assert.equal(coinRetryBackoffSeconds(6), 1920);
  assert.equal(coinRetryBackoffSeconds(7), 3600);
  assert.equal(coinRetryBackoffSeconds(20), 3600);

  const { dir, db } = await openMigratedDb(t);
  const chain = new PretendChain();
  const { fetcher: liveFetcher } = await openCoinServiceFixture(
    t,
    join(dir, "wizard"),
    chain,
    { launchLive: true },
  );

  const mode: { kind: "down" | "try_again" | "timeout" | "fault" | "live"; calls: number } = {
    kind: "try_again",
    calls: 0,
  };
  const stubFetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const reqUrl =
        input instanceof Request
          ? new URL(input.url)
          : new URL(String(input), "https://coin.internal");
      if (reqUrl.pathname === "/v1/delivery/run") {
        return liveFetcher.fetch(input, init);
      }
      mode.calls++;
      if (mode.kind === "down") throw new Error("socket connect ENOENT");
      if (mode.kind === "try_again") {
        return Response.json({ error: "try_again" }, { status: 503 });
      }
      if (mode.kind === "timeout") {
        const sig = input instanceof Request ? input.signal : init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          };
          if (sig?.aborted) return onAbort();
          sig?.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (mode.kind === "fault") {
        return Response.json({ error: "source_reused" }, { status: 409 });
      }
      return liveFetcher.fetch(input, init);
    },
  } as unknown as Pick<Fetcher, "fetch">;

  const env = { DB: db, COMMUNITY_COIN_SERVICE: stubFetcher };
  const t0 = dayAt(0, 150) * 1000;
  const r1 = studyCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    "lesson-retry-1",
    { status: "completed", completedAt: t0 },
    t0,
  )!;
  const faultDanceId = "0x" + "77".repeat(32);
  const r2 = danceCoinReceipt(
    COMMUNITY_ID,
    MEMBER_B,
    faultDanceId,
    t0,
    t0,
  )!;
  await db.batch([
    coinReceiptInsertStatement(db, r1),
    coinReceiptInsertStatement(db, r2),
  ]);

  // 503 try_again keeps receipt pending with 60 s backoff.
  assert.deepEqual(
    await deliverCoinReceiptBySource(env, COMMUNITY_ID, r1.source, t0, 50),
    { status: "pending" },
  );
  const afterTryAgain = await db
    .prepare("SELECT status, attempts, next_attempt_at, last_error FROM coin_completion_receipts WHERE source = ?")
    .bind(r1.source)
    .first<{ status: string; attempts: number; next_attempt_at: number; last_error: string }>();
  assert.deepEqual(afterTryAgain, {
    status: "pending",
    attempts: 1,
    next_attempt_at: Math.floor(t0 / 1000) + 60,
    last_error: "try_again",
  });

  // Timeout aborts cleanly and stays pending without throwing.
  mode.kind = "timeout";
  assert.deepEqual(
    await deliverCoinReceiptBySource(env, COMMUNITY_ID, r1.source, t0 + 61_000, 30),
    { status: "pending" },
  );
  const afterTimeout = await db
    .prepare("SELECT status, attempts, last_error FROM coin_completion_receipts WHERE source = ?")
    .bind(r1.source)
    .first<{ status: string; attempts: number; last_error: string }>();
  assert.deepEqual(afterTimeout, {
    status: "pending",
    attempts: 2,
    last_error: "timeout",
  });

  // Transport outage circuit-breaks drainPendingCoinReceipts after 1 failure.
  mode.kind = "down";
  mode.calls = 0;
  await db
    .prepare("UPDATE coin_completion_receipts SET next_attempt_at = 0")
    .run();
  const downDrain = await drainPendingCoinReceipts(env, COMMUNITY_ID, t0 + 200_000);
  assert.equal(downDrain.processed, 1);
  assert.equal(mode.calls, 1);

  // Fault (409 source_reused) marks receipt fault once, returns { status: "none" }
  // (never promising coins on the way), and stops retrying.
  mode.kind = "fault";
  await db
    .prepare("UPDATE coin_completion_receipts SET next_attempt_at = 0 WHERE source = ?")
    .bind(r2.source)
    .run();
  const faultDeliver = await deliverCoinReceiptBySource(
    env,
    COMMUNITY_ID,
    r2.source,
    t0 + 210_000,
    50,
  );
  assert.deepEqual(faultDeliver, { status: "none" });
  const callsAfterFaultDeliver = mode.calls;
  const faultReadback = await readMemberCoinCompletion(
    env,
    COMMUNITY_ID,
    MEMBER_B,
    "dance",
    faultDanceId,
    t0 + 215_000,
  );
  assert.deepEqual(faultReadback, { status: "none" });
  assert.equal(mode.calls, callsAfterFaultDeliver);
  const faultRow = await db
    .prepare("SELECT status, last_error, reported_at FROM coin_completion_receipts WHERE source = ?")
    .bind(r2.source)
    .first<{ status: string; last_error: string; reported_at: number | null }>();
  assert.equal(faultRow?.status, "fault");
  assert.equal(faultRow?.last_error, "source_reused");
  assert.ok(faultRow?.reported_at && faultRow.reported_at > 0);

  // Concurrent scheduleCoinReceiptDelivery + readMemberCoinCompletion coalesce
  // into a single /v1/completions socket request (note c).
  let releaseHold!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let coalescedCalls = 0;
  const heldFetcher = {
    fetch: async (input: Request) => {
      coalescedCalls += 1;
      await holdPromise;
      return liveFetcher.fetch(input);
    },
  };
  const rCoalesce = studyCoinReceipt(
    COMMUNITY_ID,
    MEMBER_B,
    "lesson-coalesce-1",
    { status: "completed", completedAt: dayAt(1, 100) * 1000 },
    dayAt(1, 100) * 1000,
  )!;
  await coinReceiptInsertStatement(db, rCoalesce).run();
  chain.clock = dayAt(1, 120);
  const bgPromises: Promise<unknown>[] = [];
  const coalesceEnv = {
    DB: db,
    COMMUNITY_COIN_SERVICE: heldFetcher,
    LIVE_WAIT_UNTIL: (work: Promise<unknown>) => bgPromises.push(work),
  };
  scheduleCoinReceiptDelivery(
    coalesceEnv,
    COMMUNITY_ID,
    rCoalesce.source,
    dayAt(1, 120) * 1000,
  );
  const readPromise = readMemberCoinCompletion(
    coalesceEnv,
    COMMUNITY_ID,
    MEMBER_B,
    "study",
    "lesson-coalesce-1",
    dayAt(1, 120) * 1000,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseHold();
  const [coalescedRes] = await Promise.all([readPromise, ...bgPromises]);
  assert.equal(coalescedCalls, 1);
  assert.equal(coalescedRes.status, "confirmed");

  // Service returns: Web2 communityScheduled drains pending receipt r1 even when
  // a sibling maintenance job (backup_copy) fails and causes report() to throw.
  mode.kind = "live";
  mode.calls = 0;
  const { config: web2Config, deployment: web2Deployment } =
    makeWeb2ConfigAndDeployment();
  const recoverTimeMs = t0 + 4_000_000;
  chain.clock = Math.floor(recoverTimeMs / 1000);
  const failingPinService = {
    fetch: async () => new Response("pin down", { status: 503 }),
  } as unknown as Fetcher;
  await assert.rejects(
    communityScheduled(
      {
        DB: db,
        COMMUNITY_COIN_SERVICE: stubFetcher,
        COMMUNITY_PIN_SERVICE: failingPinService,
      } as unknown as CommunityEnv,
      {
        deployment: web2Deployment,
        configuration: async () => web2Config,
        freshConfiguration: async () => web2Config,
        verifyLogin: async () => true,
        creatorHealth: async () => false,
        coinActive: true,
        now: () => recoverTimeMs,
      },
    ),
    (error: unknown) => {
      const list =
        error instanceof AggregateError ? error.errors : [error];
      return list.some(
        (item) =>
          item instanceof Error && item.message === "backup_copy_unreadable",
      );
    },
  );
  assert.equal(mode.calls, 1);
  const confirmedRow = await db
    .prepare("SELECT status, result_json FROM coin_completion_receipts WHERE source = ?")
    .bind(r1.source)
    .first<{ status: string; result_json: string | null }>();
  assert.equal(confirmedRow?.status, "confirmed");
  const parsed = JSON.parse(confirmedRow!.result_json!) as {
    day: number;
    first: boolean;
    coins: number;
  };
  assert.equal(parsed.day, 0);
  assert.equal(parsed.first, true);
  assert.equal(parsed.coins, 1_000);

  // Site without a live coin deletes receipts on 409 coin_not_live so zero
  // rows remain after the first answer.
  const noCoinDir = join(dir, "wizard-empty");
  const noCoinChain = new PretendChain();
  const { fetcher: emptyFetcher } = await openCoinServiceFixture(
    t,
    noCoinDir,
    noCoinChain,
    { launchLive: false },
  );
  const r3 = studyCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    "lesson-no-coin",
    { status: "completed", completedAt: t0 },
    t0,
  )!;
  await coinReceiptInsertStatement(db, r3).run();
  const closed = await deliverCoinReceiptBySource(
    { DB: db, COMMUNITY_COIN_SERVICE: emptyFetcher },
    COMMUNITY_ID,
    r3.source,
    t0,
  );
  assert.deepEqual(closed, { status: "none" });
  const deletedRow = await db
    .prepare("SELECT status, last_error FROM coin_completion_receipts WHERE source = ?")
    .bind(r3.source)
    .first<{ status: string; last_error: string }>();
  assert.equal(deletedRow, null);
});

test("workerd: concurrent scheduleCoinReceiptDelivery and readMemberCoinCompletion coalesce without cross-request I/O failure", { timeout: 40_000 }, async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "coin-workerd-")));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const chain = new PretendChain();
  const { fetcher: liveFetcher } = await openCoinServiceFixture(
    t,
    join(dir, "wizard"),
    chain,
    { launchLive: true },
  );

  const compiled = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      sourcefile: "coin-workerd-coalesce.ts",
      contents: `
        import {
          coinReceiptInsertStatement,
          readMemberCoinCompletion,
          scheduleCoinReceiptDelivery,
          studyCoinReceipt,
        } from "./services/community-coin.ts";

        export default {
          async fetch(request, bindings, ctx) {
            try {
              const url = new URL(request.url);
              const env = {
                DB: bindings.DB,
                COMMUNITY_COIN_SERVICE: bindings.COMMUNITY_COIN_SERVICE,
                LIVE_WAIT_UNTIL: (work) => ctx.waitUntil(work),
              };
              if (url.pathname === "/complete") {
                const { communityId, member, id, atMs } = await request.json();
                const receipt = studyCoinReceipt(
                  communityId,
                  member,
                  id,
                  { status: "completed", completedAt: atMs },
                  atMs,
                );
                await coinReceiptInsertStatement(env.DB, receipt).run();
                scheduleCoinReceiptDelivery(env, communityId, receipt.source, atMs);
                return Response.json({ source: receipt.source }, { status: 200 });
              }
              if (url.pathname === "/completion") {
                const res = await readMemberCoinCompletion(
                  env,
                  url.searchParams.get("communityId"),
                  url.searchParams.get("member"),
                  "study",
                  url.searchParams.get("id"),
                  Number(url.searchParams.get("atMs")),
                );
                return Response.json(res, { status: 200 });
              }
              return new Response("not_found", { status: 404 });
            } catch (error) {
              return Response.json(
                { error: error instanceof Error ? error.message : String(error) },
                { status: 500 },
              );
            }
          },
        };
      `,
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2024",
    external: ["node:*"],
    logLevel: "silent",
  });

  let coinServiceCalls = 0;
  let markCoinCallStarted!: () => void;
  const coinCallStarted = new Promise<void>((resolve) => {
    markCoinCallStarted = resolve;
  });
  let releaseCoinResponse!: () => void;
  const holdCoinResponse = new Promise<void>((resolve) => {
    releaseCoinResponse = resolve;
  });

  const mf = new Miniflare({
    modules: true,
    script: compiled.outputFiles[0]!.text,
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    serviceBindings: {
      COMMUNITY_COIN_SERVICE: async (request: MiniflareRequest) => {
        const bodyBytes =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.arrayBuffer();
        const headers = new Headers();
        request.headers.forEach((value, key) => headers.set(key, value));
        const forwarded = new Request(request.url, {
          method: request.method,
          headers,
          ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
        });
        if (new URL(request.url).pathname === "/v1/completions") {
          coinServiceCalls += 1;
          markCoinCallStarted();
          await holdCoinResponse;
        }
        const upstream = await liveFetcher.fetch(forwarded);
        return new MiniflareResponse(await upstream.arrayBuffer(), {
          status: upstream.status,
          headers: Object.fromEntries(upstream.headers.entries()),
        });
      },
    },
  });
  t.after(() => mf.dispose());

  const mfDb = await mf.getD1Database("DB");
  const receiptMigrationSql = await readFile(
    new URL(
      "../apps/community-wizard/infra/migrations/0033_community_coin_receipts.sql",
      import.meta.url,
    ),
    "utf8",
  );
  for (const statement of receiptMigrationSql
    .replace(/--[^\n]*/g, "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)) {
    await mfDb.prepare(statement).run();
  }

  const atMs = dayAt(0, 300) * 1000;
  chain.clock = Math.floor(atMs / 1000);

  // Request 1 commits the receipt and starts /v1/completions in ctx.waitUntil.
  const completeRes = await mf.dispatchFetch("https://site.invalid/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      communityId: COMMUNITY_ID,
      member: MEMBER_A,
      id: "lesson-workerd-1",
      atMs,
    }),
  });
  assert.equal(completeRes.status, 200, await completeRes.clone().text());

  // Wait until Request 1's ctx.waitUntil is actively in flight over the service binding.
  await coinCallStarted;

  // Request 2 arrives in a separate workerd request context while Request 1's I/O is open.
  const completionUrl = `https://site.invalid/completion?communityId=${COMMUNITY_ID}&member=${MEMBER_A}&id=lesson-workerd-1&atMs=${atMs}`;
  const readPromise = mf.dispatchFetch(completionUrl);
  await new Promise((resolve) => setTimeout(resolve, 75));
  assert.equal(coinServiceCalls, 1);

  releaseCoinResponse();
  const readRes = await readPromise;
  assert.equal(readRes.status, 200, await readRes.clone().text());
  const readBody = (await readRes.json()) as {
    status: string;
    result?: { first: boolean; coins: number; streak: number };
  };
  assert.equal(readBody.status, "confirmed");
  assert.equal(readBody.result?.first, true);
  assert.equal(readBody.result?.coins, 1_000);
  assert.equal(readBody.result?.streak, 1);
  assert.equal(coinServiceCalls, 1);

  // Follow-up read hits confirmed D1 row without calling the coin service again.
  const repeatRes = await mf.dispatchFetch(completionUrl);
  assert.equal(repeatRes.status, 200, await repeatRes.clone().text());
  const repeatBody = (await repeatRes.json()) as { status: string };
  assert.equal(repeatBody.status, "confirmed");
  assert.equal(coinServiceCalls, 1);
});
