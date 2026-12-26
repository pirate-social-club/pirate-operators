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
import { chmod, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Address, Hex } from "viem";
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
import type { Chain, Launched, MayPay, Paid } from "../packages/community-coin/chain.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";
import {
  networks,
  TEST_CHAIN_ID,
  type Network,
} from "../packages/community-coin/network.ts";
import {
  newLesson,
  type LessonState,
} from "../packages/study/lesson.ts";
import { StudyLessonStore } from "../packages/study/lesson-store.ts";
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
  studyCoinReceipt,
} from "../services/community-coin.ts";
import type { HistoricalCommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import type { KaraokeResultBody } from "../services/karaoke-result.ts";
import { jpeg } from "./fixtures/community-image.ts";

const E18 = 10n ** 18n;
const ORIGIN = "https://community.example";
const COMMUNITY_ID = ("0x" + "ab".repeat(32)) as Hex;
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
  const zeroAddr = "0x0000000000000000000000000000000000000000" as Address;
  const addr1 = ("0x" + "71".repeat(20)) as Address;
  const addr2 = ("0x" + "72".repeat(20)) as Address;
  const addr3 = ("0x" + "73".repeat(20)) as Address;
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
    operatorPayments: zeroAddr,
    learningRecords: zeroAddr,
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
      owner: OWNER,
      name: "Test Community",
      symbol: "WAVE",
      coins: 50_000_000,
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
    quoteId: "q1",
    community: OWNER,
    mode: "performance",
    status: "completed",
    finality: "final",
    revision: 1,
    startedAt: dayAt(0, 60),
    lastAudioAt: dayAt(0, 95),
    performanceEndedAt: dayAt(0, 100),
    endedAt: dayAt(0, 105),
    closedAtBlock: "100",
    summary: { scoreBps: 0, coverageBps: 10000, scoringVersion: "v1" },
    presentation: {
      finalScore: 0,
      lyricsScore: 0,
      timingScore: 0,
      timingTrend: "on_time",
      scoredLineCount: 1,
      uncertainLineCount: 0,
      totalLineCount: 1,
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

  // Study: atomic insert paired with StudyLessonStore.update CAS, excluded for
  // active lessons, lost CAS races, and Telegram-linked lessons.
  const store = new StudyLessonStore(db, {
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
  const owner = { accountId: "acc-study", communityId: COMMUNITY_ID };
  await db
    .prepare(
      "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)",
    )
    .bind(owner.accountId, "author-study", nowMs)
    .run();
  const song = {
    chainId: 6343,
    postsContract: ("0x" + "73".repeat(20)) as Address,
    communityId: COMMUNITY_ID,
    postId: ("0x" + "44".repeat(32)) as Hex,
    lyricRevision: 1,
  };
  const manifestDigest = ("0x" + "66".repeat(32)) as Hex;
  const baseState = newLesson(
    song,
    [1, 2, 3, 4].map((n) => ({
      ...song,
      lineId: (`0x${String(n).padStart(64, "0")}`) as Hex,
      lineVersion: 1,
      text: `line ${n}`,
      language: "en",
      manifestDigest,
    })),
    nowMs - 5000,
  );
  const created = await store.create(owner, "req-study-1234567890", baseState);

  // Active lesson update (audio submission before completion) writes no receipt.
  assert.equal(
    await store.update(owner, created, { ...baseState, presentationCount: 1 }),
    true,
  );
  assert.equal(
    (await db.prepare("SELECT count(*) AS n FROM coin_completion_receipts").first<{ n: number }>())?.n,
    0,
  );

  // Lost CAS race (stale revision) writes neither lesson nor receipt.
  const completedState: LessonState = {
    ...baseState,
    status: "completed",
    completedAt: nowMs,
    currentIndex: null,
    completionReason: "all_resolved",
  };
  assert.equal(await store.update(owner, created, completedState), false);
  assert.equal(
    (await db.prepare("SELECT count(*) AS n FROM coin_completion_receipts").first<{ n: number }>())?.n,
    0,
  );

  // Winning CAS update commits completed lesson and coin receipt in one batch.
  const latestRow = await store.row(owner, created.lesson_id);
  assert.equal(await store.update(owner, latestRow, completedState), true);
  const savedStudy = await db
    .prepare("SELECT source, member, activity, completed_at, status FROM coin_completion_receipts")
    .first<{ source: string; member: string; activity: string; completed_at: number; status: string }>();
  assert.deepEqual(savedStudy, {
    source: `study:${created.lesson_id}`,
    member: MEMBER_A.toLowerCase(),
    activity: "study",
    completed_at: Math.floor(nowMs / 1000),
    status: "pending",
  });

  // Telegram-linked Study lesson never creates a coin receipt.
  assert.equal(
    studyCoinReceipt(
      COMMUNITY_ID,
      MEMBER_A,
      "tg-lesson-1",
      {
        status: "completed",
        completedAt: nowMs,
        telegram: {
          fenceHash: ("0x" + "12".repeat(32)) as Hex,
          authorizationId: ("0x" + "13".repeat(32)) as Hex,
        },
      },
      nowMs,
    ),
    null,
  );

  // Karaoke: assessed score of 0 counts; abandoned, no-audio, or silent-only do not.
  const zeroScore = karaokeCoinReceipt(
    COMMUNITY_ID,
    MEMBER_A,
    sampleKaraokeResult({ summary: { scoreBps: 0, coverageBps: 10000, scoringVersion: "v1" } }),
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
  const walletBody = (await walletRes.json()) as {
    live: boolean;
    hasEarned: boolean;
    coins: number | null;
    usdm: string | null;
    eth: string | null;
    streak: { days: number; doneToday: boolean };
    history: Array<{ activity: string; coins: number; ago: number }>;
  };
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
  assert.deepEqual(await transfersRes.json(), {
    transfers: [
      {
        txHash: "0x" + "ef".repeat(32),
        blockNumber: "120",
        to: RECIPIENT.toLowerCase(),
        coins: 500,
      },
    ],
  });

  // When RPC fails, /api/coin/wallet still returns local streak and history
  // while chain fields degrade to null.
  chain.rpcFails = true;
  const degradedRes = await communityFetch(
    new Request(`${ORIGIN}/api/coin/wallet`, { headers: { cookie: cookieA } }),
    env,
    ports,
  );
  assert.equal(degradedRes.status, 200);
  const degradedBody = (await degradedRes.json()) as {
    live: boolean;
    hasEarned: boolean;
    coins: number | null;
    usdm: string | null;
    eth: string | null;
    streak: { days: number };
    history: unknown[];
  };
  assert.equal(degradedBody.live, true);
  assert.equal(degradedBody.hasEarned, true);
  assert.equal(degradedBody.coins, null);
  assert.equal(degradedBody.usdm, null);
  assert.equal(degradedBody.eth, null);
  assert.equal(degradedBody.streak.days, 2);
  assert.equal(degradedBody.history.length, 2);

  // Part 4 endpoints (palm, send, swap, deliver) are never mounted here.
  for (const part4Path of [
    "/api/coin/palm",
    "/api/coin/send",
    "/api/coin/swap",
    "/api/coin/deliver",
  ]) {
    const res = await communityFetch(
      new Request(`${ORIGIN}${part4Path}`, {
        method: "POST",
        headers: { cookie: cookieA, origin: ORIGIN },
      }),
      env,
      ports,
    );
    assert.equal(res.status, 404, `part 4 path ${part4Path} must be 404`);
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
  const r2 = danceCoinReceipt(
    COMMUNITY_ID,
    MEMBER_B,
    "0x" + "77".repeat(32),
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

  // Fault (409 source_reused) marks receipt fault once and stops retrying.
  mode.kind = "fault";
  await db
    .prepare("UPDATE coin_completion_receipts SET next_attempt_at = 0 WHERE source = ?")
    .bind(r2.source)
    .run();
  await deliverCoinReceiptBySource(env, COMMUNITY_ID, r2.source, t0 + 210_000, 50);
  const faultRow = await db
    .prepare("SELECT status, last_error, reported_at FROM coin_completion_receipts WHERE source = ?")
    .bind(r2.source)
    .first<{ status: string; last_error: string; reported_at: number | null }>();
  assert.equal(faultRow?.status, "fault");
  assert.equal(faultRow?.last_error, "source_reused");
  assert.ok(faultRow?.reported_at && faultRow.reported_at > 0);

  // Service returns: communityScheduled drains pending receipt r1 and confirms
  // it on its original learning day, without touching faulted r2.
  mode.kind = "live";
  mode.calls = 0;
  const { config, deployment } = makeConfigAndDeployment();
  const recoverTimeMs = t0 + 4_000_000;
  chain.clock = Math.floor(recoverTimeMs / 1000);
  await communityScheduled(
    { DB: db, COMMUNITY_COIN_SERVICE: stubFetcher } as unknown as CommunityEnv,
    {
      deployment,
      configuration: async () => config,
      verifyLogin: async () => true,
      creatorHealth: async () => false,
      coinActive: true,
      now: () => recoverTimeMs,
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
