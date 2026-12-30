// Early owner fee-balance warning before publishing or drawing accounts run empty.
//
// Ways this can fail:
// 1. countRecentPublishingTransactions misses songs, videos, hides, Dance verdicts,
//    Dance submissions (registerSubmission), or first-time Dance accounts (bindIdentity).
// 2. checkOwnerFeeBalances ignores the new-site floor, warns on a chain failure,
//    flaps without 2x/top-up hysteresis, or leaves stale karaoke_state rows after clearing.
// 3. communityNotificationsApi leaks fee_balance_low to members, doubles posting_funds_low,
//    doubles lost_posts/publication_nonce_fee_too_low, or doubles drawing_balance_low.
import assert from "node:assert/strict";
import test from "node:test";
import { getAddress, keccak256, stringToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { verifyLoginOffline } from "../harness/login-verifier.ts";
import {
  bindMemberAction,
  loginChallenge,
  loginVerify,
  type AccountSession,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { publicId } from "../packages/community/common.ts";
import {
  freshSignedGasPrice,
  MAXIMUM_POST_GAS_PRICE,
  MINIMUM_FRESH_GAS_PRICE,
} from "../packages/community/post-limits.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { communityNotificationsApi } from "../services/community-notifications.ts";
import {
  checkOwnerFeeBalances,
  countRecentPublishingTransactions,
  feeWatchKey,
  POST_FLOOR_COUNT,
  readFeeWatchState,
  TYPICAL_POST_GAS,
} from "../services/owner-fee-watch.ts";
import { communityRuntime } from "./community-runtime.ts";

const h = (value: string) => keccak256(stringToHex(value));
const DAY = 86_400_000;
const HOUR = 60 * 60_000;
const ORIGIN = "https://owner-fee-warning.test";
const COMMUNITY_ID = directoryInstanceId(6343, h("owner-fee-warning-community"));
const OTHER_COMMUNITY = directoryInstanceId(6343, h("other-fee-warning-community"));
const PROGRAM_ID = h("owner-fee-warning-program");
const controllerAccount = privateKeyToAccount(h("owner-fee-controller"));
const memberAccount = privateKeyToAccount(h("owner-fee-member"));
const publisherAccount = privateKeyToAccount(h("owner-fee-publisher"));
const drawingAccount = privateKeyToAccount(h("owner-fee-drawing"));

async function signIn(
  db: D1Database,
  context: AuthContext,
  account: ReturnType<typeof privateKeyToAccount>,
  now: number,
) {
  const challenge = await loginChallenge(db, context, account.address, now);
  const signature = await account.signMessage({ message: challenge.message });
  const verified = await loginVerify(
    db,
    context,
    challenge.id,
    signature,
    verifyLoginOffline,
    now,
  );
  return verified.cookie.split(";")[0]!;
}

test("checkOwnerFeeBalances counts 7-day songs, videos, hides, and all Dance txs with floor, hysteresis, and silent chain failures", async () => {
  const runtime = await communityRuntime({ installed: true });
  try {
    const db = runtime.db;
    let now = Date.UTC(2026, 11, 30, 10, 0, 0);
    const gasPrice = 5_000_000n; // freshSignedGasPrice -> 10_000_000n
    const unitCost = TYPICAL_POST_GAS * freshSignedGasPrice(gasPrice, MAXIMUM_POST_GAS_PRICE);
    assert.equal(TYPICAL_POST_GAS, 500_000n);

    // 1. Chain failure produces no warning.
    const failed = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        async readBalanceAndGasPrice() {
          throw new Error("rpc_down");
        },
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        async readBudget() {
          throw new Error("rpc_down");
        },
      },
    });
    assert.deepEqual(failed, {});

    // 2. New site without use uses floor (10 posts, 7 drawings).
    const floorLow = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * 4n, gasPrice }),
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        readBudget: async () => ({ balance: 3_000_000n * 3n, unitCost: 3_000_000n }),
      },
    });
    assert.equal(floorLow.posting?.remaining, 4);
    assert.equal(floorLow.posting?.since, now);
    assert.equal(floorLow.drawing?.remaining, 3);
    assert.equal(floorLow.drawing?.since, now);

    // 3. Hysteresis: staying between 1x and 2x floor (10..19) without a top-up keeps the notice;
    //    a top-up (balance > previous) clears immediately.
    now += HOUR;
    const stillLow = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * 4n, gasPrice: 2_000_000n }),
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        readBudget: async () => ({ balance: 3_000_000n * 4n, unitCost: 3_000_000n }),
      },
    });
    assert.ok(stillLow.posting, "posting notice must stay until 2x need or top-up");
    assert.equal(stillLow.posting!.since, now - HOUR);
    assert.equal(stillLow.drawing, undefined, "drawing clears when account was filled");

    // Reaching >= 2x need clears posting and deletes the karaoke_state row.
    now += HOUR;
    const cleared = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * BigInt(POST_FLOOR_COUNT * 2), gasPrice }),
      },
    });
    assert.deepEqual(cleared, {});
    const rawRow = await db
      .prepare("SELECT value FROM karaoke_state WHERE key=?")
      .bind(feeWatchKey(COMMUNITY_ID))
      .first();
    assert.equal(rawRow, null);

    // 4. Real 7-day usage: 3 songs + 3 ready videos + 2 hidden videos + 2 Dance verdicts
    //    + 3 Dance submissions (registerSubmission) + 2 first-time Dance accounts (bindIdentity) = 15 (> floor 10).
    await db
      .prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('acc','author-acc',?)")
      .bind(now - 10 * DAY)
      .run();
    const insertSong = async (suffix: string, completedAt: number) => {
      await db
        .prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,created_at
          ) VALUES(?,'acc','author-acc',?,?,'rh','{}','0x1','{}','sha',100,?,'sealed',?)`,
        )
        .bind(`sub-${suffix}`, `post-${suffix}`, `idem-${suffix}`, `obj-${suffix}`, completedAt)
        .run();
      await db
        .prepare(
          `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at)
           VALUES(?,?,'h',?,'published',?,?,?)`,
        )
        .bind(`job-${suffix}`, `sub-${suffix}`, JSON.stringify({ communityId: COMMUNITY_ID }), now, completedAt, completedAt)
        .run();
      await db
        .prepare(
          `INSERT INTO external_operations(operation_id,job_id,step,request_hash,request_json,status,completed_at)
           VALUES(?,?,'publication','rh','{}','confirmed',?)`,
        )
        .bind(`op-${suffix}`, `job-${suffix}`, completedAt)
        .run();
    };
    for (let i = 0; i < 3; i++) await insertSong(String(i), now - DAY);
    await insertSong("old", now - 8 * DAY);

    for (let i = 0; i < 3; i++) {
      await db
        .prepare(
          `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
           VALUES(?,?,'acc',?,1,'ready','public-feed',?,?,'{}')`,
        )
        .bind(`vid-${i}`, COMMUNITY_ID, `vreq-${i}`, now + DAY, now - 2 * DAY)
        .run();
    }
    for (let i = 0; i < 2; i++) {
      await db
        .prepare(
          `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
           VALUES(?,?,'acc',?,2,'withdrawn','public-feed',?,0,?)`,
        )
        .bind(`hide-${i}`, COMMUNITY_ID, `hreq-${i}`, now + DAY, JSON.stringify({ removedAt: now - 3 * DAY }))
        .run();
    }
    await db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
         VALUES('vid-other',?,'acc','vreq-o',1,'ready','public-feed',?,?,'{}')`,
      )
      .bind(OTHER_COMMUNITY, now + DAY, now - DAY)
      .run();

    for (let i = 0; i < 2; i++) {
      await db
        .prepare(
          `INSERT INTO dance_outbox(command_id,community_id,subject_id,kind,payload_json,local_integrity_hash,status)
           VALUES(?,?,'subj','verdict','{}','lh','safe')`,
        )
        .bind(`dcmd-${i}`, COMMUNITY_ID)
        .run();
      await db
        .prepare(
          `INSERT INTO dance_chain_observations(observation_id,review_id,command_id,evidence_json,observed_at_ms)
           VALUES(?,?,?,'{}',?)`,
        )
        .bind(`dobs-${i}`, `rev-${i}`, `dcmd-${i}`, now - DAY)
        .run();
    }
    // 3 recent Dance submissions across 2 brand-new accounts (2 bindIdentity + 3 registerSubmission = 5),
    // plus 1 older submission for acc-old so acc-old is NOT counted as a new bindIdentity.
    const insertDanceSub = async (subId: string, mediaId: string, accountId: string, submittedAt: number) => {
      await db
        .prepare(
          `INSERT INTO community_media_submissions(
            community_id,submission_id,media_id,account_id,binding_commitment,submitted_at_ms,deadline_ms,media_revision
          ) VALUES(?,?,?,?,?,?,?,1)`,
        )
        .bind(COMMUNITY_ID, subId, mediaId, accountId, h(subId), submittedAt, submittedAt + 7 * DAY)
        .run();
    };
    await insertDanceSub("dsub-old", "dm-old", "dancer-old", now - 9 * DAY);
    await insertDanceSub("dsub-1", "dm-1", "dancer-old", now - DAY);
    await insertDanceSub("dsub-2", "dm-2", "dancer-new-1", now - DAY);
    await insertDanceSub("dsub-3", "dm-3", "dancer-new-2", now - DAY);

    const recentCount = await countRecentPublishingTransactions(db, COMMUNITY_ID, now - 7 * DAY);
    assert.equal(recentCount, 15);

    const usageLow = await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({ balance: unitCost * 12n, gasPrice }),
      },
    });
    assert.equal(usageLow.posting?.remaining, 12);
    assert.equal((await readFeeWatchState(db, COMMUNITY_ID)).posting?.remaining, 12);
  } finally {
    await runtime.dispose();
  }
});

test("communityNotificationsApi exposes fee_balance_low only to controller and suppresses when publication_nonce_fee_too_low or drawing_balance_low is active", async () => {
  const runtime = await communityRuntime({ installed: true });
  try {
    const db = runtime.db;
    const now = Date.UTC(2026, 11, 30, 9, 0, 0);
    const context: AuthContext = { communityId: COMMUNITY_ID, origin: ORIGIN };

    await checkOwnerFeeBalances({
      db,
      communityId: COMMUNITY_ID,
      now: () => now - HOUR,
      posting: {
        account: publisherAccount.address,
        readBalanceAndGasPrice: async () => ({
          balance: TYPICAL_POST_GAS * MINIMUM_FRESH_GAS_PRICE * 2n,
          gasPrice: 500_000n,
        }),
      },
      drawing: {
        programId: PROGRAM_ID,
        account: drawingAccount.address,
        readBudget: async () => ({ balance: 1_000_000n * 2n, unitCost: 1_000_000n }),
      },
    });

    const ownerCookie = await signIn(db, context, controllerAccount, now);
    const memberCookie = await signIn(db, context, memberAccount, now);
    const rewards: RewardsProfile = {
      schema: "pirate.manual-rewards/1",
      mode: "quicknet-6343",
      programId: PROGRAM_ID,
      chainId: 6343,
      token: "0x0000000000000000000000000000000000000001",
      decimals: 6,
      operatorWallet: controllerAccount.address,
      payoutWallet: controllerAccount.address,
      drawingWallet: drawingAccount.address,
      ticketWallet: controllerAccount.address,
      veryAppId: "app-test",
      rpcUrl: "https://rewards-rpc.test",
      resultSourceHash: h("result-source"),
    };

    // Ordinary member sees nothing and triggers 0 owner calls.
    let ownerCalls = 0;
    const memberRes = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: memberCookie } }),
      {
        db,
        context,
        rewards,
        dance: false,
        knownController: () => controllerAccount.address,
        controller: async () => {
          ownerCalls++;
          return controllerAccount.address;
        },
        publisher: async () => {
          ownerCalls++;
          return publisherAccount.address;
        },
        now: () => now,
      },
    );
    const memberBody = (await memberRes.json()) as CommunityNotifications;
    assert.equal(ownerCalls, 0);
    assert.equal(memberBody.items.some((i) => i.kind === "fee_balance_low"), false);

    // Controller sees both on .eth with live checksummed addresses.
    const namedReq = new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: ownerCookie } });
    const ownerSession: AccountSession = {
      session_hash: h("owner-named-sess"),
      account_id: "owner-acc",
      author_id: publicId(),
      binding_id: h("owner-named-bind"),
      wallet: controllerAccount.address,
      csrf_token: "",
      expires_at: now + HOUR,
    };
    bindMemberAction(namedReq, context, ownerSession);
    const ownerRes = await communityNotificationsApi(namedReq, {
      db,
      context,
      rewards,
      dance: false,
      knownController: () => controllerAccount.address,
      controller: async () => controllerAccount.address,
      publisher: async () => publisherAccount.address,
      now: () => now,
    });
    const ownerBody = (await ownerRes.json()) as CommunityNotifications;
    const postingFee = ownerBody.items.find((i) => i.kind === "fee_balance_low" && i.role === "posting");
    const drawingFee = ownerBody.items.find((i) => i.kind === "fee_balance_low" && i.role === "drawing");
    assert.ok(postingFee && postingFee.kind === "fee_balance_low");
    assert.equal(postingFee.account, getAddress(publisherAccount.address));
    assert.equal(postingFee.remaining, 2);
    assert.ok(drawingFee && drawingFee.kind === "fee_balance_low");
    assert.equal(drawingFee.account, getAddress(drawingAccount.address));
    assert.equal(drawingFee.remaining, 2);

    // Suppressed when lost_posts/publication_nonce_fee_too_low or drawing/drawing_balance_low is active.
    const suppressedRes = await communityNotificationsApi(
      new Request(`${ORIGIN}/api/notifications`, { headers: { cookie: ownerCookie } }),
      {
        db,
        context,
        rewards,
        dance: false,
        failing: () => [
          { job: "lost_posts", since: now - 120_000, code: "publication_nonce_fee_too_low" },
          { job: "drawing", since: now - 120_000, code: "drawing_balance_low" },
        ],
        knownController: () => controllerAccount.address,
        controller: async () => controllerAccount.address,
        publisher: async () => publisherAccount.address,
        now: () => now,
      },
    );
    const suppressedBody = (await suppressedRes.json()) as CommunityNotifications;
    assert.equal(suppressedBody.items.some((i) => i.kind === "fee_balance_low"), false);
  } finally {
    await runtime.dispose();
  }
});
