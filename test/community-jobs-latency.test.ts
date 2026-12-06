import assert from "node:assert/strict";
import test from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { runCommunityJob } from "../services/community-jobs.ts";
import { communityQueue, type CommunityDependencies, type CommunityEnv } from "../services/community-application.ts";
import type { FirstSongDriverPorts } from "../services/first-song-driver.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";

test("communityQueue does not double-fetch freshAuthority on Web2 single-message wakes", async () => {
  const communityId = ("0x" + "11".repeat(32)) as `0x${string}`;
  const origin = "https://queue-latency.example";
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Queue Latency",
    planId: "plan-1",
    postingPeriod: "period-1",
    rpcUrl: "http://127.0.0.1:8545",
    ipfsGateways: ["https://ipfs.filebase.io"],
    managedOrigin: "https://managed.example",
    directoryProfile: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x1111111111111111111111111111111111111111",
      directoryCodeHash: ("0x" + "22".repeat(32)) as `0x${string}`,
      directoryAbiSha256: ("0x" + "33".repeat(32)) as `0x${string}`,
      sourceCommit: "0".repeat(40),
      deploymentBlock: "1",
      communityKey: ("0x" + "44".repeat(32)) as `0x${string}`,
      communityId,
      installationId: ("0x" + "55".repeat(32)) as `0x${string}`,
    },
    posts: {
      address: "0x6666666666666666666666666666666666666666",
      runtimeCodeHash: ("0x" + "77".repeat(32)) as `0x${string}`,
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const config: Web2CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: deployment.directoryProfile.directory,
    communityKey: deployment.directoryProfile.communityKey,
    communityId,
    installationId: deployment.directoryProfile.installationId,
    configurationRevision: 1,
    postsContract: deployment.posts.address,
    controller: "0x3333333333333333333333333333333333333333",
    publisher: "0x4444444444444444444444444444444444444444",
    operatorPayments: "0x0000000000000000000000000000000000000000",
    learningRecords: "0x0000000000000000000000000000000000000000",
    app: { label: "queue-latency", origin },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: "0x5555555555555555555555555555555555555555",
    },
    publisherRevocations: [],
  };

  const sqlite = openSqliteD1(":memory:");
  await sqlite.exec(`
    CREATE TABLE publication_jobs (
      job_id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      authority_json TEXT NOT NULL,
      phase TEXT NOT NULL,
      progress_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      attempts INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  await sqlite
    .prepare(
      `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,progress_json,revision)
       VALUES(?,?,?,?,?,?,?)`,
    )
    .bind(
      "publication:done-job",
      "sub-1",
      "0x" + "aa".repeat(32),
      JSON.stringify({ policy: config.policies.admission }),
      "published",
      "{}",
      1,
    )
    .run();

  let freshReads = 0;
  let acked = 0;
  const ports: CommunityDependencies = {
    deployment,
    async configuration() {
      return config;
    },
    async freshConfiguration() {
      freshReads++;
      return config;
    },
    releaseRuntime() {
      return {
        db: sqlite as unknown as D1Database,
      } as FirstSongDriverPorts;
    },
    async verifyLogin() {
      return false;
    },
    async creatorHealth() {
      return false;
    },
  };
  const env = {
    DB: sqlite as unknown as D1Database,
    JOBS: { async send() {} },
  } as unknown as CommunityEnv;

  try {
    await communityQueue(
      {
        messages: [
          {
            body: { jobId: "publication:done-job" },
            ack() {
              acked++;
            },
            retry() {
              throw new Error("unexpected_retry");
            },
          } as unknown as Message<{ jobId: string }>,
        ],
      },
      env,
      ports,
    );
    assert.equal(acked, 1);
    assert.equal(
      freshReads,
      1,
      `expected exactly 1 freshAuthority read for a 1-message Web2 queue batch, got ${freshReads}`,
    );
  } finally {
    sqlite.close();
  }
});

test("runCommunityJob schedules immediate handoff on phase advance and bounded 15s wake on catalog_pending", async () => {
  const { nextJobWakeDelay } = await import("../services/community-jobs.ts");
  // Advancing from one publication step to the next should hand off immediately (0s delay)
  assert.equal(nextJobWakeDelay("catalog_reserve", "pin_audio", null), 0);
  assert.equal(nextJobWakeDelay("pin_audio", "pin_lyrics", null), 0);
  assert.equal(nextJobWakeDelay("pin_lyrics", "pin_manifest", null), 0);
  assert.equal(nextJobWakeDelay("pin_manifest", "publication", null), 0);
  assert.equal(nextJobWakeDelay("publication", "catalog_confirm", null), 0);
  // Staying in the same active step (e.g. concurrent lease held) keeps bounded 15s wait
  assert.equal(nextJobWakeDelay("pin_audio", "pin_audio", null), 15);
  // Waiting on async catalog enrollment or safe-block confirmation polls every 15s
  // instead of idling for the 60s maintenance cron
  assert.equal(nextJobWakeDelay("catalog_reserve", "uncertain", "catalog_pending"), 15);
  assert.equal(nextJobWakeDelay("catalog_confirm", "uncertain", "catalog_pending"), 15);
  // Non-catalog uncertain failures do not tight-loop on the queue
  assert.equal(nextJobWakeDelay("pin_audio", "uncertain", "external_result_uncertain"), null);
  // Terminal phases schedule nothing
  assert.equal(nextJobWakeDelay("catalog_confirm", "published", null), null);
  assert.equal(nextJobWakeDelay("catalog_reserve", "held", "recognition_match"), null);
  assert.equal(nextJobWakeDelay("catalog_reserve", "failed", "rejected"), null);
});
