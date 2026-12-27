import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import type { MigrationPlanEntry } from "../deploy/linux/web2-append-only-migrations.ts";
import {
  LIVE_AFTER_STUDY_MIGRATION_NAME,
  LIVE_AFTER_STUDY_PROFILE_ID,
  LIVE_HOST_LOSS_GRACE_SECONDS,
  planWeb2LiveUpgrade,
  validateAndMergeExtraAllowedOrigins,
  validateLiveTransportStability,
  validateMaintenanceConfigurationImmutability,
} from "../deploy/linux/web2-live-upgrade-plan.ts";
import type { Web2LivePolicySelection } from "../deploy/linux/web2-live-release.ts";
import { communityMigrations } from "../harness/package-migrations.ts";

const REPO_ROOT = process.cwd();
const MIGRATIONS_DIR = join(REPO_ROOT, "apps/community-wizard/infra/migrations");

const DURABLE_SCOPE = "ab".repeat(32);
const HOST_WALLET = "0x" + "12".repeat(20);
const FEED_OWNER_A = "0x" + "34".repeat(20);
const FEED_OWNER_B = "0x" + "56".repeat(20);
const SYNTHETIC_FEED_PRIVATE_KEY = "11".repeat(32);
const POSTAGE_BATCH_A = "22".repeat(32);
const POSTAGE_BATCH_B = "33".repeat(32);

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function loadRealMigrations(liveSwarm: boolean, quicknet = false): MigrationPlanEntry[] {
  // These release pairs end at Study, Live or Quicknet.
  const allNames = readdirSync(MIGRATIONS_DIR).filter(name => name < "0031").sort();
  const selectedNames = communityMigrations(allNames, {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
    privateDance: true,
    studyGraderV5: true,
    liveSwarm,
    quicknet,
  });
  return JSON.parse(
    execFileSync(
      "python3",
      [
        "-B",
        join(REPO_ROOT, "deploy/linux/split-migrations.py"),
        MIGRATIONS_DIR,
        JSON.stringify(selectedNames),
      ],
      { encoding: "utf8" },
    ),
  ) as MigrationPlanEntry[];
}

function makeMaintenanceConfig(intervalSeconds = 60) {
  return {
    version: 1 as const,
    scope: DURABLE_SCOPE,
    name: "community-maintenance",
    intervalSeconds,
    retryDelaySeconds: 30,
    leaseMs: 60_000,
  };
}

function makeBaseGraph(intervalSeconds = 60): NativeGraph {
  return {
    installationId: "inst-web2-live-upgrade-test",
    durableScope: DURABLE_SCOPE,
    releaseRoot: "/opt/pirate/releases/gen2",
    schemaPath: "/opt/pirate/releases/gen2/workerd.capnp",
    stateRoots: {
      database: "/var/lib/pirate/database",
      objects: "/var/lib/pirate/objects",
      jobs: "/var/lib/pirate/jobs",
      scheduler: "/var/lib/pirate/scheduler",
      readiness: "/var/lib/pirate/readiness",
    },
    socket: "/run/pirate/control.sock",
    applicationBindings: [
      { name: "COMMUNITY_ORIGIN", text: "https://community.example" },
    ],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: {
      version: 1,
      scope: DURABLE_SCOPE,
      name: "community-queue",
    },
    maintenanceConfiguration: makeMaintenanceConfig(intervalSeconds),
    directoryRuntimeBinding: JSON.stringify({ schema: "pirate.web2-runtime/1" }),
    allowedOrigins: ["https://ipfs.example"],
    secretBindings: [{ name: "EXISTING_SERVICE_SECRET", path: "/etc/pirate/existing.secret" }],
    listenAddress: "127.0.0.1:8443",
    tls: {
      keyFile: "/etc/pirate/tls.key",
      certificateFile: "/etc/pirate/tls.crt",
    },
    migrationPlanFile: "/opt/pirate/releases/gen2/migration-plan.json",
    probePlanFile: "/opt/pirate/releases/gen2/probe-plan.json",
    readbackKeyFile: "/etc/pirate/readback.key",
  };
}

type FixedLive = Extract<Web2LivePolicySelection, { enabled: true; postageBatchId: string }>;
function makeLivePolicy(overrides: Partial<FixedLive> = {}): FixedLive {
  return {
    schema: "pirate.web2-live-policy/1",
    enabled: true,
    hostWallet: HOST_WALLET,
    swarmNodeUrl: "https://bee.live.example",
    swarmGatewayUrl: "https://gateway.live.example",
    postageBatchId: POSTAGE_BATCH_A,
    feedKeyFile: "/etc/pirate/live-feed.key",
    ...overrides,
  };
}

test("plans real 23->24 migration gen-1 to gen-2 Live upgrade for Topology A (:443) and Topology B (:8443) deterministically", async () => {
  const gen1 = loadRealMigrations(false);
  const gen2 = loadRealMigrations(true);
  assert.equal(gen1.length, 23);
  assert.equal(gen1.at(-1)?.name, "0028_study_grader_v5.sql");
  assert.equal(gen2.length, 24);
  assert.equal(gen2.at(-1)?.name, LIVE_AFTER_STUDY_MIGRATION_NAME);

  // Topology A: separate IPv4 / standard :443 HTTPS origin
  const baseGraphA = makeBaseGraph(60);
  const baseSnapshot = structuredClone(baseGraphA);
  const policyA = makeLivePolicy({
    swarmNodeUrl: "https://203.0.113.10",
    swarmGatewayUrl: "https://gateway.live.example",
  });
  const firstA = await planWeb2LiveUpgrade({
    baseGraph: baseGraphA,
    priorMigrations: gen1,
    successorMigrations: gen2,
    priorLive: { schema: "pirate.web2-live-policy/1", enabled: false },
    successorLive: policyA,
    extraAllowedOrigins: ["https://203.0.113.10"],
  });
  const secondA = await planWeb2LiveUpgrade({
    baseGraph: baseGraphA,
    priorMigrations: gen1,
    successorMigrations: gen2,
    priorLive: { schema: "pirate.web2-live-policy/1", enabled: false },
    successorLive: policyA,
    extraAllowedOrigins: ["https://203.0.113.10"],
  });

  assert.deepEqual(baseGraphA, baseSnapshot);
  assert.equal(firstA.planDigest, secondA.planDigest);
  assert.match(firstA.planDigest, /^[a-f0-9]{64}$/);
  assert.equal(firstA.plan.liveEnabled, true);
  assert.equal(firstA.plan.migrationTransition.mode, "append_only");
  assert.equal(firstA.plan.migrationTransition.profileId, LIVE_AFTER_STUDY_PROFILE_ID);
  assert.equal(firstA.plan.migrationTransition.priorCount, 23);
  assert.equal(firstA.plan.migrationTransition.successorCount, 24);
  assert.deepEqual(firstA.plan.migrationTransition.appendedNames, [LIVE_AFTER_STUDY_MIGRATION_NAME]);
  assert.equal(firstA.plan.maintenance.worstCaseHostLossGraceExpirySeconds, LIVE_HOST_LOSS_GRACE_SECONDS + 60);
  assert.deepEqual(firstA.plan.warnings, []);
  assert.deepEqual(firstA.successorGraph.allowedOrigins, [
    "https://ipfs.example",
    "https://203.0.113.10",
  ]);
  assert.ok(
    firstA.successorGraph.applicationBindings.some(
      (b) => b.name === "LIVE_SWARM_NODE_URL" && b.text === "https://203.0.113.10",
    ),
  );
  assert.ok(
    firstA.successorGraph.secretBindings.some(
      (b) => b.name === "LIVE_SWARM_FEED_PRIVATE_KEY" && b.path === policyA.feedKeyFile,
    ),
  );

  // Topology B: explicit non-443 :8443/:8444 HTTPS origins
  const baseGraphB = makeBaseGraph(60);
  const policyB = makeLivePolicy({
    swarmNodeUrl: "https://bee.live.example:8443",
    swarmGatewayUrl: "https://gateway.live.example:8444",
  });
  const resultB = await planWeb2LiveUpgrade({
    baseGraph: baseGraphB,
    priorMigrations: gen1,
    successorMigrations: gen2,
    successorLive: policyB,
    extraAllowedOrigins: [
      "https://bee.live.example:8443",
      "https://gateway.live.example:8444",
    ],
  });
  assert.equal(resultB.plan.liveEnabled, true);
  assert.deepEqual(resultB.successorGraph.allowedOrigins, [
    "https://ipfs.example",
    "https://bee.live.example:8443",
    "https://gateway.live.example:8444",
  ]);
  assert.notEqual(resultB.planDigest, firstA.planDigest);
});

test("the paired append requires the Live policy and reports both migrations", async () => {
  const input = {
    baseGraph: makeBaseGraph(60),
    priorMigrations: loadRealMigrations(false),
    successorMigrations: loadRealMigrations(true, true),
    extraAllowedOrigins: ["https://bee.live.example"],
  };
  await assert.rejects(planWeb2LiveUpgrade({
    ...input, successorLive: { schema: "pirate.web2-live-policy/1", enabled: false },
  }), /web2_live_upgrade_policy_required_for_0029/);
  const { plan } = await planWeb2LiveUpgrade({ ...input, successorLive: makeLivePolicy() });
  assert.equal(plan.liveEnabled, true);
  assert.equal(plan.migrationTransition.profileId, "live-quicknet-after-study-v1");
  assert.deepEqual(plan.migrationTransition.appendedNames, ["0029_live.sql", "0030_quicknet.sql"]);
  assert.deepEqual(plan.migrationTransition.allowedAlteredTables, ["reward_inventory"]);
});

test("enforces registered transition profiles without a 0029 ceiling and refuses disabling prior Live", async () => {
  const gen1 = loadRealMigrations(false);
  const gen2 = loadRealMigrations(true);
  const sql0030 = "CREATE TABLE future_probe (id TEXT PRIMARY KEY);\n";
  const migration0030: MigrationPlanEntry = {
    name: "0030_future_probe.sql",
    sha256: sha256Hex(sql0030),
    sql: sql0030,
    statements: [sql0030],
  };

  // Same-schema without Live migrations is refused by validateLiveMigrations.
  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(),
        priorMigrations: [...gen1, migration0030],
        successorMigrations: [...gen1, migration0030],
        successorLive: makeLivePolicy(),
        extraAllowedOrigins: ["https://bee.live.example"],
      }),
    /web2_live_migration_missing:/,
  );

  // Unregistered append-only transition (0029 + 0030) is refused by transition profiles.
  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(),
        priorMigrations: gen1,
        successorMigrations: [...gen2, migration0030],
        successorLive: makeLivePolicy(),
        extraAllowedOrigins: ["https://bee.live.example"],
      }),
    /web2_upgrade_unreviewed_migration_append_profile/,
  );

  // Future already-Live same-schema release carrying 0029_live.sql + 0030+ succeeds (no 0029 ceiling).
  const futureSameSchema = await planWeb2LiveUpgrade({
    baseGraph: makeBaseGraph(),
    priorMigrations: [...gen2, migration0030],
    successorMigrations: [...gen2, migration0030],
    priorLive: makeLivePolicy(),
    successorLive: makeLivePolicy(),
    extraAllowedOrigins: ["https://bee.live.example"],
    transportStability: {
      hasActiveLiveBroadcast: false,
      maxEndedReplayUntilMs: null,
      nowMs: 1_760_000_000_000,
    },
  });
  assert.equal(futureSameSchema.plan.liveEnabled, true);
  assert.equal(futureSameSchema.plan.migrationTransition.mode, "same_schema");
  assert.equal(futureSameSchema.plan.migrationTransition.successorCount, 25);

  // Missing transportStability on already-Live upgrade fails closed.
  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(),
        priorMigrations: gen2,
        successorMigrations: gen2,
        priorLive: makeLivePolicy(),
        successorLive: makeLivePolicy(),
        extraAllowedOrigins: ["https://bee.live.example"],
      }),
    /web2_live_upgrade_transport_stability_required/,
  );

  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(),
        priorMigrations: gen2,
        successorMigrations: gen2,
        priorLive: makeLivePolicy(),
        successorLive: { schema: "pirate.web2-live-policy/1", enabled: false },
      }),
    /web2_upgrade_live_changed/,
  );
});

test("enforces generation-1 maintenanceConfiguration immutability and reports 60s vs 300s host-loss grace latency", async () => {
  const gen1 = loadRealMigrations(false);
  const gen2 = loadRealMigrations(true);

  const ok60 = validateMaintenanceConfigurationImmutability(
    makeMaintenanceConfig(60),
    makeMaintenanceConfig(60),
  );
  assert.equal(ok60.worstCaseHostLossGraceExpirySeconds, 100);
  assert.deepEqual(ok60.warnings, []);

  const warn300 = validateMaintenanceConfigurationImmutability(
    makeMaintenanceConfig(300),
    makeMaintenanceConfig(300),
  );
  assert.equal(warn300.worstCaseHostLossGraceExpirySeconds, 340);
  assert.equal(warn300.warnings.length, 1);
  assert.equal(warn300.warnings[0]?.code, "web2_live_upgrade_maintenance_interval_elevated");
  assert.equal(warn300.warnings[0]?.worstCaseHostLossGraceExpirySeconds, 340);

  const planned300 = await planWeb2LiveUpgrade({
    baseGraph: makeBaseGraph(300),
    priorMigrations: gen1,
    successorMigrations: gen2,
    successorLive: makeLivePolicy(),
    extraAllowedOrigins: ["https://bee.live.example"],
  });
  assert.equal(planned300.plan.maintenance.worstCaseHostLossGraceExpirySeconds, 340);
  assert.equal(planned300.plan.warnings.length, 1);
  assert.equal(planned300.plan.warnings[0]?.code, "web2_live_upgrade_maintenance_interval_elevated");

  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(300),
        priorMigrations: gen1,
        successorMigrations: gen2,
        successorLive: makeLivePolicy(),
        successorMaintenanceConfiguration: makeMaintenanceConfig(60),
        extraAllowedOrigins: ["https://bee.live.example"],
      }),
    /web2_live_upgrade_maintenance_config_immutable/,
  );
});

test("enforces Swarm transport immutability independently for active live broadcasts and maxEndedReplayUntilMs while permitting postageBatchId and swarmNodeUrl rotation", async () => {
  const gen2 = loadRealMigrations(true);
  const priorLive = makeLivePolicy({
    swarmNodeUrl: "https://bee.live.example:8443",
    swarmGatewayUrl: "https://gateway.live.example:8444",
    postageBatchId: POSTAGE_BATCH_A,
  });
  const maxEndedReplayUntilMs = 1_760_259_200_000;
  const beforeExpiryNow = maxEndedReplayUntilMs - 60_000;
  const atExpiryNow = maxEndedReplayUntilMs;

  // Fails closed when hasActiveLiveBroadcast or maxEndedReplayUntilMs is omitted/unknown
  assert.throws(
    () =>
      validateLiveTransportStability({
        priorLive,
        successorLive: priorLive,
        maxEndedReplayUntilMs: null,
        nowMs: beforeExpiryNow,
      }),
    /web2_live_upgrade_active_live_state_required/,
  );
  assert.throws(
    () =>
      validateLiveTransportStability({
        priorLive,
        successorLive: priorLive,
        hasActiveLiveBroadcast: false,
        nowMs: beforeExpiryNow,
      }),
    /web2_live_upgrade_replay_until_required/,
  );

  // Active live broadcast locks transport even after replayUntilMs expiry (community-live.ts:360-361,391-392)
  assert.throws(
    () =>
      validateLiveTransportStability({
        priorLive,
        successorLive: priorLive,
        priorFeedOwner: FEED_OWNER_A,
        successorFeedOwner: FEED_OWNER_B,
        hasActiveLiveBroadcast: true,
        maxEndedReplayUntilMs,
        nowMs: atExpiryNow + 60_000,
      }),
    /web2_live_upgrade_transport_stability_window/,
  );
  assert.throws(
    () =>
      validateLiveTransportStability({
        priorLive,
        successorLive: makeLivePolicy({
          swarmNodeUrl: "https://bee.live.example:8443",
          swarmGatewayUrl: "https://gateway.live.example:8444",
          postageBatchId: POSTAGE_BATCH_A,
          feedKeyFile: "/etc/pirate/relocated-live-feed.key",
        }),
        hasActiveLiveBroadcast: true,
        maxEndedReplayUntilMs: null,
        nowMs: atExpiryNow + 60_000,
      }),
    /web2_live_upgrade_feed_owner_required/,
  );

  // Refuses feedOwner change while maxEndedReplayUntilMs is unexpired
  assert.throws(
    () =>
      validateLiveTransportStability({
        priorLive,
        successorLive: priorLive,
        priorFeedOwner: FEED_OWNER_A,
        successorFeedOwner: FEED_OWNER_B,
        hasActiveLiveBroadcast: false,
        maxEndedReplayUntilMs,
        nowMs: beforeExpiryNow,
      }),
    /web2_live_upgrade_transport_stability_window/,
  );

  // Refuses swarmGatewayUrl change while maxEndedReplayUntilMs is unexpired
  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(),
        priorMigrations: gen2,
        successorMigrations: gen2,
        priorLive,
        successorLive: makeLivePolicy({
          swarmNodeUrl: "https://bee.live.example:8443",
          swarmGatewayUrl: "https://gateway-next.live.example:8444",
          postageBatchId: POSTAGE_BATCH_A,
        }),
        extraAllowedOrigins: ["https://bee.live.example:8443"],
        transportStability: {
          priorFeedOwner: FEED_OWNER_A,
          successorFeedOwner: FEED_OWNER_A,
          hasActiveLiveBroadcast: false,
          maxEndedReplayUntilMs,
          nowMs: beforeExpiryNow,
        },
      }),
    /web2_live_upgrade_transport_stability_window/,
  );

  // Permits safe postageBatchId and swarmNodeUrl rotation while replayUntilMs is unexpired
  // even when baseGraph already carries prior gen-2 LIVE_* bindings including
  // LIVE_SWARM_NODE_AUTH_TOKEN.
  const priorLiveGraph = makeBaseGraph();
  priorLiveGraph.allowedOrigins.push("https://bee.live.example:8443");
  priorLiveGraph.applicationBindings.push(
    { name: "LIVE_HOST_WALLET", text: HOST_WALLET },
    { name: "LIVE_SWARM_NODE_URL", text: priorLive.swarmNodeUrl },
    { name: "LIVE_SWARM_GATEWAY_URL", text: priorLive.swarmGatewayUrl },
    { name: "LIVE_SWARM_POSTAGE_BATCH_ID", text: priorLive.postageBatchId },
  );
  priorLiveGraph.secretBindings.push(
    { name: "LIVE_SWARM_FEED_PRIVATE_KEY", path: priorLive.feedKeyFile },
    { name: "LIVE_SWARM_NODE_AUTH_TOKEN", path: "/etc/pirate/live-node-auth.token" },
  );

  const rotated = await planWeb2LiveUpgrade({
    baseGraph: priorLiveGraph,
    priorMigrations: gen2,
    successorMigrations: gen2,
    priorLive,
    successorLive: makeLivePolicy({
      swarmNodeUrl: "https://bee-rotated.live.example:8443",
      swarmGatewayUrl: "https://gateway.live.example:8444/",
      postageBatchId: POSTAGE_BATCH_B,
    }),
    extraAllowedOrigins: ["https://bee-rotated.live.example:8443"],
    transportStability: {
      priorFeedOwner: FEED_OWNER_A,
      successorFeedOwner: FEED_OWNER_A,
      hasActiveLiveBroadcast: false,
      maxEndedReplayUntilMs,
      nowMs: beforeExpiryNow,
    },
  });
  assert.equal(rotated.plan.transportStability.hasActiveLiveBroadcast, false);
  assert.equal(rotated.plan.transportStability.withinReplayWindow, true);
  assert.equal(rotated.plan.transportStability.transportLocked, true);
  assert.equal(rotated.plan.transportStability.maxEndedReplayUntilMs, maxEndedReplayUntilMs);
  assert.equal(rotated.plan.transportStability.remainingReplayWindowMs, 60_000);
  assert.equal(rotated.plan.transportStability.feedOwnerChanged, false);
  assert.equal(rotated.plan.transportStability.swarmGatewayUrlChanged, false);
  assert.equal(rotated.plan.transportStability.postageBatchIdChanged, true);
  assert.equal(rotated.plan.transportStability.swarmNodeUrlChanged, true);
  assert.equal(
    rotated.successorGraph.applicationBindings.filter((b) => b.name === "LIVE_SWARM_POSTAGE_BATCH_ID").length,
    1,
  );
  assert.equal(
    rotated.successorGraph.secretBindings.some((b) => b.name === "LIVE_SWARM_NODE_AUTH_TOKEN"),
    false,
  );
  assert.ok(
    rotated.successorGraph.applicationBindings.some(
      (b) => b.name === "LIVE_SWARM_POSTAGE_BATCH_ID" && b.text === POSTAGE_BATCH_B,
    ),
  );
  assert.ok(
    rotated.successorGraph.applicationBindings.some(
      (b) => b.name === "LIVE_SWARM_NODE_URL" && b.text === "https://bee-rotated.live.example:8443",
    ),
  );

  // Fails closed when feedKeyFile changes while maxEndedReplayUntilMs is unexpired and feedOwners are omitted
  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: priorLiveGraph,
        priorMigrations: gen2,
        successorMigrations: gen2,
        priorLive,
        successorLive: makeLivePolicy({
          swarmNodeUrl: "https://bee.live.example:8443",
          swarmGatewayUrl: "https://gateway.live.example:8444",
          postageBatchId: POSTAGE_BATCH_A,
          feedKeyFile: "/etc/pirate/relocated-live-feed.key",
        }),
        extraAllowedOrigins: ["https://bee.live.example:8443"],
        transportStability: {
          hasActiveLiveBroadcast: false,
          maxEndedReplayUntilMs,
          nowMs: beforeExpiryNow,
        },
      }),
    /web2_live_upgrade_feed_owner_required/,
  );

  // Permits relocated feedKeyFile while maxEndedReplayUntilMs is unexpired when matching feedOwners are supplied
  const relocated = await planWeb2LiveUpgrade({
    baseGraph: priorLiveGraph,
    priorMigrations: gen2,
    successorMigrations: gen2,
    priorLive,
    successorLive: makeLivePolicy({
      swarmNodeUrl: "https://bee.live.example:8443",
      swarmGatewayUrl: "https://gateway.live.example:8444",
      postageBatchId: POSTAGE_BATCH_A,
      feedKeyFile: "/etc/pirate/relocated-live-feed.key",
    }),
    extraAllowedOrigins: ["https://bee.live.example:8443"],
    transportStability: {
      priorFeedOwner: FEED_OWNER_A,
      successorFeedOwner: FEED_OWNER_A,
      hasActiveLiveBroadcast: false,
      maxEndedReplayUntilMs,
      nowMs: beforeExpiryNow,
    },
  });
  assert.equal(relocated.plan.transportStability.withinReplayWindow, true);
  assert.equal(relocated.plan.transportStability.transportLocked, true);
  assert.equal(relocated.plan.transportStability.feedOwnerChanged, false);
  assert.ok(
    relocated.successorGraph.secretBindings.some(
      (b) => b.name === "LIVE_SWARM_FEED_PRIVATE_KEY" && b.path === "/etc/pirate/relocated-live-feed.key",
    ),
  );

  // Permits feedOwner and swarmGatewayUrl change once no active live broadcast remains and maxEndedReplayUntilMs has expired
  const afterWindow = validateLiveTransportStability({
    priorLive,
    successorLive: makeLivePolicy({
      swarmNodeUrl: "https://bee.live.example:8443",
      swarmGatewayUrl: "https://gateway-next.live.example:8444",
      postageBatchId: POSTAGE_BATCH_A,
    }),
    priorFeedOwner: FEED_OWNER_A,
    successorFeedOwner: FEED_OWNER_B,
    hasActiveLiveBroadcast: false,
    maxEndedReplayUntilMs,
    nowMs: atExpiryNow,
  });
  assert.equal(afterWindow.hasActiveLiveBroadcast, false);
  assert.equal(afterWindow.withinReplayWindow, false);
  assert.equal(afterWindow.transportLocked, false);
  assert.equal(afterWindow.remainingReplayWindowMs, 0);
  assert.equal(afterWindow.feedOwnerChanged, true);
  assert.equal(afterWindow.swarmGatewayUrlChanged, true);
});

test("rejects invalid extraAllowedOrigins and missing swarmNodeUrl origin", async () => {
  const badOriginCases: Array<[string[], RegExp]> = [
    [["http://bee.live.example"], /web2_live_upgrade_origin_invalid/],
    [["https://localhost:8443"], /web2_live_upgrade_origin_loopback_refused/],
    [["https://127.0.0.1:8443"], /web2_live_upgrade_origin_loopback_refused/],
    [["https://[::1]:8443"], /web2_live_upgrade_origin_loopback_refused/],
    [["https://user:pass@bee.live.example"], /web2_live_upgrade_origin_invalid/],
    [["https://bee.live.example?x=1"], /web2_live_upgrade_origin_invalid/],
    [["https://bee.live.example#frag"], /web2_live_upgrade_origin_invalid/],
    [["https://bee.live.example/path"], /web2_live_upgrade_origin_invalid/],
    [
      ["https://bee.live.example:8443", "https://bee.live.example:8443"],
      /web2_live_upgrade_origin_duplicate/,
    ],
  ];
  for (const [extra, expected] of badOriginCases) {
    assert.throws(
      () => validateAndMergeExtraAllowedOrigins(["https://ipfs.example"], extra),
      expected,
    );
  }

  const gen1 = loadRealMigrations(false);
  const gen2 = loadRealMigrations(true);
  await assert.rejects(
    () =>
      planWeb2LiveUpgrade({
        baseGraph: makeBaseGraph(),
        priorMigrations: gen1,
        successorMigrations: gen2,
        successorLive: makeLivePolicy({ swarmNodeUrl: "https://bee.live.example:8443" }),
        extraAllowedOrigins: ["https://other.live.example:8443"],
      }),
    /web2_live_swarm_node_origin_not_allowed/,
  );
});

test("verifies synthetic 0600 secret custody and refuses 0644 and symlink key files without echoing key bytes", async () => {
  const gen1 = loadRealMigrations(false);
  const gen2 = loadRealMigrations(true);
  const rawDir = await mkdtemp(join(tmpdir(), "pirate-i2-live-custody-"));
  const dir = await realpath(rawDir);
  try {
    const keyPath = join(dir, "live-feed.key");
    const linkPath = join(dir, "live-feed.symlink.key");
    await writeFile(keyPath, SYNTHETIC_FEED_PRIVATE_KEY + "\n", { mode: 0o600 });
    await chmod(keyPath, 0o600);
    await symlink(keyPath, linkPath);

    // 0600 regular file passes and never echoes key bytes into the plan
    const ok = await planWeb2LiveUpgrade({
      baseGraph: makeBaseGraph(),
      priorMigrations: gen1,
      successorMigrations: gen2,
      successorLive: makeLivePolicy({ feedKeyFile: keyPath }),
      extraAllowedOrigins: ["https://bee.live.example"],
      verifySecretCustody: true,
    });
    assert.equal(ok.plan.secretCustodyVerified, true);
    assert.ok(!JSON.stringify(ok.plan).includes(SYNTHETIC_FEED_PRIVATE_KEY));

    // Symlink is refused
    await assert.rejects(
      () =>
        planWeb2LiveUpgrade({
          baseGraph: makeBaseGraph(),
          priorMigrations: gen1,
          successorMigrations: gen2,
          successorLive: makeLivePolicy({ feedKeyFile: linkPath }),
          extraAllowedOrigins: ["https://bee.live.example"],
          verifySecretCustody: true,
        }),
      /backend_file_not_canonical/,
    );

    // 0644 group/world-readable file is refused
    await chmod(keyPath, 0o644);
    await assert.rejects(
      () =>
        planWeb2LiveUpgrade({
          baseGraph: makeBaseGraph(),
          priorMigrations: gen1,
          successorMigrations: gen2,
          successorLive: makeLivePolicy({ feedKeyFile: keyPath }),
          extraAllowedOrigins: ["https://bee.live.example"],
          verifySecretCustody: true,
        }),
      /backend_private_file_required/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
