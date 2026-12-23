// Failure cases FIRST. Pinned Alchemy migrator + actual local workerd D1,
// production capture/source3 stores and guards. Offline configuration/proof
// fixtures are explicit; this does not qualify Directory, account or media access.
import test from "node:test";
import { createPublicClient, custom } from "viem";
import {
  MEDIA_VERSION,
  VIDEO_CONSENT,
  type MediaRecord,
} from "../packages/community-media/contracts.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build as esbuild } from "esbuild";
import { Miniflare } from "../harness/local-miniflare.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  communityMigrations,
  DANCE_PRIVATE_MIGRATION,
  DANCE_PRIVATE_VERDICT_MIGRATION,
} from "../harness/package-migrations.ts";
import { createPrivatePracticeDance } from "../services/community-private-dance.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import {
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
} from "../services/dance-private-verdict-publisher.ts";
import {
  migrateOwnerDatabase,
  ownerMigrationLedger,
} from "./owner-publishing-migration-fixture.ts";
import {
  privatePracticeFixture,
  exercisePrivateStores,
} from "./dance-private-practice-migration-fixture.ts";

const execFileAsync = promisify(execFile);

const activate = (
  f: Awaited<ReturnType<typeof privatePracticeFixture>>,
  current = async () => {},
) =>
  preparePrivateDanceState({
    db: f.db,
    config: f.config,
    policy: f.policy,
    policyHash: hashJson(f.policy),
    current,
  });

test(
  "real Alchemy1..21 to22 preserves first-song/V1 bytes, original triggers and migration ledger",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(21);
      await f.seedRetained();
      const before = await f.retained(),
        ledger = await f.ledger();
      await f.apply(22);
      assert.deepEqual(await f.retained(), before);
      assert.deepEqual((await f.ledger()).slice(0, 21), ledger);
      assert.equal((await f.ledger()).length, 22);
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM setup_schema WHERE version=22")
          .first<number>("n"),
        1,
      );
      await assert.rejects(
        f.db
          .prepare(
            "UPDATE dance_captures SET request_hash='changed' WHERE capture_id=?",
          )
          .bind(f.legacy.captureId)
          .run(),
        /dance_capture_immutable/,
      );
      await assert.rejects(
        f.db
          .prepare("DELETE FROM dance_consents WHERE capture_id=?")
          .bind(f.legacy.captureId)
          .run(),
        /dance_consent_immutable/,
      );
      const full = await f.ledger();
      await f.apply(22);
      assert.deepEqual(await f.ledger(), full);
      assert.deepEqual(
        (await f.db.prepare("PRAGMA foreign_key_check").all()).results,
        [],
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "empty22 initializes no policy/account/source and actual private stores work only after explicit activation",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(22);
      for (const table of [
        "dance_host_context",
        "dance_host_accounts",
        "dance_host_selections",
        "dance_host_song_keys",
        "dance_host_audio_probes",
        "dance_source3_requests",
      ])
        assert.equal(
          await f.db
            .prepare(`SELECT count(*) n FROM ${table}`)
            .first<number>("n"),
          0,
        );
      await f.seedRetained();
      await f.seedVerifiedConfiguration();
      const state = await activate(f);
      assert.equal(state.revision, 1);
      assert.equal(state.bodyJson, canonical(f.policy));
      const result = await exercisePrivateStores(f);
      assert.equal(result.capture.version, "pirate.dance/2");
      assert.equal(result.capture.publication.kind, "private");
      assert.ok(result.capture.consent);
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM dance_source3_requests")
          .first<number>("n"),
        1,
      );
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM dance_outbox")
          .first<number>("n"),
        0,
      );
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM dance_host_accounts")
          .first<number>("n"),
        0,
      );
      await assert.rejects(
        f.db.prepare("DELETE FROM dance_source3_requests").run(),
        /dance_source3_original_retained/,
      );
      await assert.rejects(
        f.db
          .prepare("UPDATE dance_source3_requests SET request_id='replacement'")
          .run(),
        /dance_source3_original_retained/,
      );
      await assert.rejects(
        f.db
          .prepare(
            "INSERT OR REPLACE INTO dance_source3_requests SELECT * FROM dance_source3_requests",
          )
          .run(),
        /dance_source3_original_retained/,
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "identical private activation retains original bytes/revision and never resets a generation",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(22);
      await f.seedVerifiedConfiguration();
      const first = await activate(f);
      assert.equal(first.revision, 1);
      await f.db
        .prepare("INSERT INTO dance_host_selections VALUES(?,?,'','',1,'{}')")
        .bind(f.config.communityId, f.shape.privateSnapshot.songKey)
        .run();
      await assert.rejects(
        f.db.prepare("UPDATE dance_host_selections SET body_json='[]'").run(),
        /dance_host_revision/,
      );
      const next = await activate(f);
      assert.equal(next.revision, 2);
      assert.equal(next.bodyJson, first.bodyJson);
      assert.equal(next.policyHash, first.policyHash);
      await assert.rejects(
        preparePrivateDanceState({
          db: f.db,
          config: f.config,
          policy: { ...f.policy, rulesEpoch: f.policy.rulesEpoch + 1 },
          policyHash: hashJson({
            ...f.policy,
            rulesEpoch: f.policy.rulesEpoch + 1,
          }),
          current: () => {},
        }),
        /policy_changed/,
      );
      assert.equal((await activate(f)).revision, 2);
      await assert.rejects(
        f.db.prepare("DELETE FROM dance_host_context").run(),
        /dance_host_context_retained/,
      );
      await assert.rejects(
        f.db
          .prepare(
            "INSERT OR REPLACE INTO dance_host_context SELECT * FROM dance_host_context",
          )
          .run(),
        /dance_host_context_retained/,
      );
    } finally {
      await f.dispose();
    }
  },
);

for (const failure of [
  "missing identity",
  "foreign identity",
  "missing configuration",
  "wrong hash",
  "wrong JSON",
  "wrong publisher",
  "later configuration",
  "wrong policy hash",
  "wrong policy revision",
  "old V4 context",
] as const)
  test(
    `activation refuses ${failure} without replacing or enabling policy`,
    { timeout: 30000 },
    async () => {
      const f = await privatePracticeFixture();
      try {
        await f.apply(22);
        await f.seedVerifiedConfiguration();
        if (failure === "missing identity")
          await f.db.prepare("DELETE FROM application_identity").run();
        if (failure === "foreign identity")
          await f.db
            .prepare(
              "UPDATE application_identity SET community_origin='https://foreign.invalid'",
            )
            .run();
        if (failure === "missing configuration")
          await f.db.prepare("DELETE FROM public_configurations").run();
        if (failure === "wrong hash")
          await f.db
            .prepare("UPDATE public_configurations SET manifest_sha256=?")
            .bind("0x" + "ef".repeat(32))
            .run();
        if (failure === "wrong JSON")
          await f.db
            .prepare("UPDATE public_configurations SET manifest_json='{}'")
            .run();
        if (failure === "wrong publisher")
          await f.db
            .prepare("UPDATE public_configurations SET publisher=?")
            .bind("0x" + "ab".repeat(20))
            .run();
        if (failure === "later configuration") await f.seedLaterConfiguration();
        if (failure === "old V4 context")
          await f.db
            .prepare("INSERT INTO dance_host_context VALUES(?,7,?)")
            .bind(
              f.config.communityId,
              canonical({
                version: "pirate.dance-host-context/1",
                sourceHash: "0x" + "11".repeat(32),
              }),
            )
            .run();
        const before = (
          await f.db.prepare("SELECT * FROM dance_host_context").all()
        ).results;
        await assert.rejects(
          preparePrivateDanceState({
            db: f.db,
            config: f.config,
            policy:
              failure === "wrong policy revision"
                ? {
                    ...f.policy,
                    configurationRevision: f.policy.configurationRevision + 1,
                  }
                : f.policy,
            policyHash:
              failure === "wrong policy hash"
                ? "0x" + "ef".repeat(32)
                : hashJson(f.policy),
            current: () => {},
          }),
        );
        assert.deepEqual(
          (await f.db.prepare("SELECT * FROM dance_host_context").all())
            .results,
          before,
        );
        assert.equal(
          await f.db
            .prepare("SELECT count(*) n FROM dance_transaction_guards")
            .first<number>("n"),
          0,
        );
      } finally {
        await f.dispose();
      }
    },
  );

test(
  "changed Root selection after await refuses before the accepting policy insert",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(22);
      await f.seedVerifiedConfiguration();
      let selection = "original";
      const db = f.observeReads(() => {
        selection = "replaced";
      });
      await assert.rejects(
        preparePrivateDanceState({
          db,
          config: f.config,
          policy: f.policy,
          policyHash: hashJson(f.policy),
          current: () => {
            assert.equal(
              selection,
              "original",
              "Root selected profile changed",
            );
          },
        }),
      );
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM dance_host_context")
          .first<number>("n"),
        0,
      );
    } finally {
      await f.dispose();
    }
  },
);

for (const loss of [
  "identity",
  "configuration",
  "later configuration",
] as const)
  test(
    `actual accepting D1 transaction refuses last-moment ${loss} loss`,
    { timeout: 30000 },
    async () => {
      const f = await privatePracticeFixture();
      try {
        await f.apply(22);
        await f.seedVerifiedConfiguration();
        const db = f.beforeBatch(async () => {
          if (loss === "identity")
            await f.db.prepare("DELETE FROM application_identity").run();
          else if (loss === "configuration")
            await f.db.prepare("DELETE FROM public_configurations").run();
          else await f.seedLaterConfiguration();
        });
        await assert.rejects(
          preparePrivateDanceState({
            db,
            config: f.config,
            policy: f.policy,
            policyHash: hashJson(f.policy),
            current: () => {},
          }),
          /dance_fence_changed/,
        );
        assert.equal(
          await f.db
            .prepare("SELECT count(*) n FROM dance_host_context")
            .first<number>("n"),
          0,
        );
        assert.equal(
          await f.db
            .prepare("SELECT count(*) n FROM dance_transaction_guards")
            .first<number>("n"),
          0,
        );
      } finally {
        await f.dispose();
      }
    },
  );

test(
  "actual Alchemy migration22 DDL and ledger roll back together on a failed batch",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(21);
      const ledger = await f.ledger();
      await assert.rejects(
        f.applyBroken22(),
        /fixture_missing_private_dance_table/,
      );
      assert.deepEqual(await f.ledger(), ledger);
      assert.equal(
        await f.db
          .prepare(
            "SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name='dance_host_context'",
          )
          .first<number>("n"),
        0,
      );
      await f.apply(22);
      assert.equal((await f.ledger()).length, 22);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "migration22 refuses a conflicting pre-existing host schema instead of silently accepting it",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(21);
      await f.db
        .prepare("CREATE TABLE dance_host_context (unreviewed TEXT)")
        .run();
      const ledger = await f.ledger();
      await assert.rejects(f.apply(22), /already exists/);
      assert.deepEqual(await f.ledger(), ledger);
      assert.equal(
        await f.db
          .prepare(
            "SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name='dance_source3_requests'",
          )
          .first<number>("n"),
        0,
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "lost activation acknowledgement preserves the original canonical policy and duplicate recovers it",
  { timeout: 30000 },
  async () => {
    const f = await privatePracticeFixture();
    try {
      await f.apply(22);
      await f.seedVerifiedConfiguration();
      let lost = false;
      const db = new Proxy(f.db, {
        get(t, key) {
          if (key === "batch")
            return async (...args: Parameters<D1Database["batch"]>) => {
              const result = await t.batch(...args);
              if (!lost) {
                lost = true;
                throw Error("fixture_lost_policy_ack");
              }
              return result;
            };
          const value = Reflect.get(t, key);
          return typeof value === "function" ? value.bind(t) : value;
        },
      });
      await assert.rejects(
        preparePrivateDanceState({
          db,
          config: f.config,
          policy: f.policy,
          policyHash: hashJson(f.policy),
          current: () => {},
        }),
        /fixture_lost_policy_ack/,
      );
      const original = await f.db
        .prepare(
          "SELECT revision,body_json FROM dance_host_context WHERE community_id=?",
        )
        .bind(f.config.communityId)
        .first<{ revision: number; body_json: string }>();
      assert.ok(original);
      assert.equal(original.revision, 1);
      const recovered = await activate(f);
      assert.equal(recovered.revision, original.revision);
      assert.equal(recovered.bodyJson, original.body_json);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "installed privateDance profile fresh install and 0022->0023 upgrade preserve retained rows, enforce FK/CHECK constraints, and roll back cleanly",
  { timeout: 60000 },
  async () => {
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    const migrationBase = "apps/community-wizard/infra/migrations";
    const allNames = (await readdir(new URL(`../${migrationBase}/`, import.meta.url))).sort();

    // 1. Profile selection: 0023 enters ONLY privateDance: true.
    const defaultProfile = communityMigrations(allNames, {
      rewards: false,
      ownerPublishing: false,
      v4: false,
    });
    assert.equal(defaultProfile.includes(DANCE_PRIVATE_MIGRATION), false);
    assert.equal(defaultProfile.includes(DANCE_PRIVATE_VERDICT_MIGRATION), false);

    const legacyDanceProfile = communityMigrations(allNames, {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
    });
    assert.equal(legacyDanceProfile.includes(DANCE_PRIVATE_MIGRATION), false);
    assert.equal(
      legacyDanceProfile.includes(DANCE_PRIVATE_VERDICT_MIGRATION),
      false,
    );

    const privateProfile = communityMigrations(allNames, {
      rewards: false,
      ownerPublishing: false,
      v4: false,
      privateDance: true,
    });
    assert.ok(privateProfile.includes("0015_community_media.sql"));
    assert.ok(privateProfile.includes("0016_dance.sql"));
    assert.ok(privateProfile.includes("0017_dance_canonical_controls.sql"));
    assert.ok(privateProfile.includes(DANCE_PRIVATE_MIGRATION));
    assert.equal(privateProfile.at(-1), DANCE_PRIVATE_VERDICT_MIGRATION);

    // Linux migration splitter accepts 0023 cleanly.
    const splitOut = await execFileAsync(
      "python3",
      [
        "-B",
        `${repoRoot}deploy/linux/split-migrations.py`,
        `${repoRoot}${migrationBase}`,
        JSON.stringify(privateProfile),
      ],
      { cwd: repoRoot },
    );
    const splitPlan = JSON.parse(splitOut.stdout) as Array<{
      name: string;
      statements: string[];
    }>;
    assert.deepEqual(
      splitPlan.map((row) => row.name),
      privateProfile,
    );
    assert.equal(splitPlan.at(-1)!.statements.length, 3);

    // 2. Fresh install of the installed privateDance profile through real Alchemy migrator.
    const freshRuntime = new Miniflare({
      modules: true,
      script: "export default {fetch(){return new Response('fresh-private-dance')}}",
      compatibilityDate: "2026-08-06",
      d1Databases: ["DB"],
    });
    try {
      const db = (await freshRuntime.getD1Database("DB")) as unknown as D1Database;
      const records = await migrateOwnerDatabase(
        db,
        privateProfile.map((name) => `${migrationBase}/${name}`),
      );
      const ledger = await ownerMigrationLedger(db);
      assert.deepEqual(
        ledger,
        records.map(({ name, hash }) => ({ name, hash })),
      );
      assert.equal(
        await db
          .prepare("SELECT count(*) AS n FROM setup_schema WHERE version=23")
          .first<number>("n"),
        1,
      );
      for (const table of [
        "dance_private_visibility",
        "dance_private_video_releases",
      ]) {
        assert.equal(
          await db
            .prepare(`SELECT count(*) AS n FROM ${table}`)
            .first<number>("n"),
          0,
          table,
        );
      }
      // Idempotent re-application on fresh install leaves ledger identical.
      await migrateOwnerDatabase(
        db,
        privateProfile.map((name) => `${migrationBase}/${name}`),
      );
      assert.deepEqual(await ownerMigrationLedger(db), ledger);
      assert.deepEqual(
        (await db.prepare("PRAGMA foreign_key_check").all()).results,
        [],
      );
    } finally {
      await freshRuntime.dispose();
    }

    // 3. Upgrade 0001..0022 -> 0023 preserves retained rows, triggers, and ledger,
    //    and lets a pre-upgrade retained review write visibility and release rows.
    const f = await privatePracticeFixture();
    try {
      await f.apply(22);
      await f.seedRetained();
      await f.seedVerifiedConfiguration();
      await activate(f);
      const exercised = await exercisePrivateStores(f);
      await f.db
        .prepare(
          "INSERT INTO dance_reviews VALUES(?,?,?,?,?,?,?,1,'awaiting_review',0)",
        )
        .bind(
          exercised.capture.captureId,
          f.config.communityId,
          exercised.capture.learner.accountId,
          "11111111-1111-4111-8111-111111111111",
          "0x" + "aa".repeat(32),
          "{}",
          "{}",
        )
        .run();
      const beforeRetained = await f.retained();
      const beforeLedger = await f.ledger();

      await f.apply(23);
      assert.deepEqual(await f.retained(), beforeRetained);
      assert.deepEqual((await f.ledger()).slice(0, 22), beforeLedger);
      assert.equal((await f.ledger()).length, 23);
      assert.equal(
        await f.db
          .prepare("SELECT count(*) AS n FROM setup_schema WHERE version=23")
          .first<number>("n"),
        1,
      );

      // Idempotent re-apply after upgrade.
      const upgradedLedger = await f.ledger();
      await f.apply(23);
      assert.deepEqual(await f.ledger(), upgradedLedger);

      // CHECK and FK enforcement on upgraded tables.
      await assert.rejects(
        f.db
          .prepare(
            "INSERT INTO dance_private_visibility VALUES(?,?,?,?,?,?)",
          )
          .bind(
            exercised.capture.captureId,
            f.config.communityId,
            exercised.capture.learner.accountId,
            2,
            1,
            1000,
          )
          .run(),
      );
      await f.db
        .prepare(
          "INSERT INTO dance_private_visibility VALUES(?,?,?,?,?,?)",
        )
        .bind(
          exercised.capture.captureId,
          f.config.communityId,
          exercised.capture.learner.accountId,
          0,
          1,
          1000,
        )
        .run();
      await f.db
        .prepare(
          "INSERT INTO dance_private_video_releases VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,0,NULL,?)",
        )
        .bind(
          exercised.capture.captureId,
          f.config.communityId,
          exercised.capture.learner.accountId,
          "0x" + "cc".repeat(32),
          1,
          0,
          "private_kept",
          2000,
        )
        .run();
      assert.deepEqual(
        (await f.db.prepare("PRAGMA foreign_key_check").all()).results,
        [],
      );
    } finally {
      await f.dispose();
    }

    // 4. Atomic rollback on broken 0023 batch and refusal on conflicting pre-existing table.
    const rollbackFixture = await privatePracticeFixture();
    try {
      await rollbackFixture.apply(22);
      const ledger22 = await rollbackFixture.ledger();
      await assert.rejects(
        rollbackFixture.applyBroken23(),
        /fixture_missing_private_verdict_table/,
      );
      assert.deepEqual(await rollbackFixture.ledger(), ledger22);
      assert.equal(
        await rollbackFixture.db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='dance_private_visibility'",
          )
          .first<number>("n"),
        0,
      );

      await rollbackFixture.db
        .prepare("CREATE TABLE dance_private_visibility (unreviewed TEXT)")
        .run();
      await assert.rejects(rollbackFixture.apply(23), /already exists/);
      assert.deepEqual(await rollbackFixture.ledger(), ledger22);
      assert.equal(
        await rollbackFixture.db
          .prepare(
            "SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name='dance_private_video_releases'",
          )
          .first<number>("n"),
        0,
      );
    } finally {
      await rollbackFixture.dispose();
    }
  },
);

test(
  "production wiring keeps simulated verdict publication out of shipped bundles and refuses unflagged simulated publishers",
  { timeout: 30000 },
  async () => {
    const repoRoot = fileURLToPath(new URL("../", import.meta.url));
    for (const entry of [
      "services/community-application.ts",
      "services/community-private-dance.ts",
      "services/dance-production-defaults.ts",
    ]) {
      const built = await esbuild({
        entryPoints: [`${repoRoot}${entry}`],
        bundle: true,
        format: "esm",
        platform: "node",
        packages: "external",
        write: false,
        metafile: true,
        logLevel: "silent",
      });
      const inputs = Object.keys(built.metafile!.inputs);
      assert.equal(
        inputs.some((p) => p.includes("dance-private-verdict-publisher")),
        false,
        `${entry} must not bundle dance-private-verdict-publisher`,
      );
    }

    const f = await privatePracticeFixture();
    try {
      await f.apply(23);
      const v2Source = createLocalDancePublicationSourceV2({
        communityId: f.config.communityId as `0x${string}`,
        directory: f.config.directory as `0x${string}`,
        posts: f.config.postsContract as `0x${string}`,
      });
      const simulatedPublisher = createLocalSimulatedVerdictPublisher({
        source: v2Source.source,
        sourcePin: v2Source.sourcePin,
        runtimeCode: v2Source.runtimeCode,
        songPostIdForKey: () => ("0x" + "22".repeat(32)) as `0x${string}`,
        baseTimestampSeconds: 1_700_000_000n,
      });
      assert.throws(
        () =>
          createPrivatePracticeDance({
            db: f.db,
            bucket: {} as R2Bucket,
            config: f.config,
            reads: {
              client: simulatedPublisher.client,
              profile: {
                address: f.config.postsContract as `0x${string}`,
                runtimeCodeHash: ("0x" + "11".repeat(32)) as `0x${string}`,
                deploymentBlock: 1n,
              },
            },
            policy: f.policy,
            renderer: { fetch: async () => new Response("ok") },
            verdictPublisher: simulatedPublisher,
            enqueue: async () => {},
          }),
        /dance_simulated_verdict_publisher_forbidden/,
      );
    } finally {
      await f.dispose();
    }
  },
);

test("public video removal checks the current controller before any Dance selection", async (t) => {
  const f = await privatePracticeFixture();
  t.after(() => f.dispose());
  await f.apply(23);
  await f.seedVerifiedConfiguration();
  const { db, config } = f;
  const controller = { accountId: "controller" };
  const member = { accountId: "member" };
  const author = { accountId: "author" };
  for (const [i, actor] of [controller, member, author].entries()) {
    await db.batch([
      db
        .prepare("INSERT INTO community_accounts VALUES(?,?,10)")
        .bind(actor.accountId, hashText(actor.accountId)),
      db
        .prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,10)")
        .bind(
          "binding-" + i,
          actor.accountId,
          i === 0 ? config.controller : "0x" + String(i).repeat(40),
        ),
    ]);
  }
  let current = config;
  const runtime = createPrivatePracticeDance({
    db,
    config,
    policy: f.policy,
    currentConfiguration: async () => current,
    bucket: {} as R2Bucket,
    renderer: {
      fetch: async () => {
        throw Error("unexpected_render");
      },
    },
    enqueue: async () => {
      throw Error("unexpected_job");
    },
    reads: {
      client: createPublicClient({
        transport: custom({
          request: async () => {
            throw Error("unexpected_rpc");
          },
        }),
      }),
      profile: {
        address: config.postsContract,
        runtimeCodeHash: hashText("offline"),
        deploymentBlock: 1n,
      },
    },
  });
  const record: MediaRecord = {
    id: crypto.randomUUID(),
    communityId: config.communityId,
    accountId: author.accountId,
    requestId: "ordinary_video",
    version: MEDIA_VERSION,
    purpose: "public-feed",
    publicConsent: true,
    publicationConsent: VIDEO_CONSENT,
    state: "ready",
    songKey: hashText("song"),
    audioSha256: "a".repeat(64),
    recordingSha256: "b".repeat(64),
    songRevision: 1,
    revision: 1,
    mediaPolicyVersion: "1",
    durationSamples: 240000,
    startSample: 0,
    sourceBytes: 1,
    attempts: 1,
    createdAt: 1,
    uploadExpiresAt: 2,
    expiresAt: Date.now() + 60000,
  };
  const canReview = runtime.media.ports.reviewAuthority;
  assert.equal(await canReview(member, record), false);
  assert.equal(await canReview(author, record), false);
  assert.equal(
    await canReview(controller, { ...record, purpose: "private-review" }),
    false,
  );
  assert.equal(
    await canReview(controller, { ...record, communityId: hashText("other") }),
    false,
  );
  assert.equal(await canReview(controller, record), true);
  assert.equal(
    await db.prepare("SELECT count(*) n FROM dance_host_context").first("n"),
    0,
  );
  current = {
    ...config,
    controller: "0x1111111111111111111111111111111111111111",
  };
  assert.equal(await canReview(controller, record), false);
  current = config;
  await f.seedLaterConfiguration();
  assert.equal(await canReview(controller, record), false);
});
