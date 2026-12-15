import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { privateKeyToAccount } from "viem/accounts";
import { CommunityError } from "../packages/community/common.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { publicationStep } from "../packages/community/publication.ts";
import {
  loadJob,
  type ExternalOperation,
} from "../packages/community/publication-store.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import {
  ownerSongRuntime,
  type FirstSongRuntimeEnv,
} from "../services/first-song-runtime.ts";
import { firstSong } from "../services/first-song-profile.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { submit, drive, rows } from "./recognition-reservation-helpers.ts";

function wireExpiredClock(
  f: Awaited<ReturnType<typeof reservationFixture>>,
  getNowMs: () => number,
) {
  const app = f.apps[0]!;
  const origGetBlock = app.f.posts.client.getBlock;
  let minedAtOverride: bigint | undefined;
  let omitTimestamp = false;

  app.f.posts.client.getBlock = (async (args: Parameters<typeof origGetBlock>[0]) => {
    const block = await origGetBlock(args);
    if (omitTimestamp) {
      const { timestamp: _ignored, ...rest } = block as Record<string, unknown>;
      return rest as typeof block;
    }
    if (minedAtOverride !== undefined) {
      return { ...block, timestamp: minedAtOverride };
    }
    return block;
  }) as typeof origGetBlock;

  const ownerVerification = {
    client: app.f.posts.client,
    currentConfiguration: app.f.current,
    now: () => Math.floor(getNowMs() / 1000),
    maxSafeBlockAgeSeconds: 300n,
  };
  app.f.ports.ownerVerification = ownerVerification;
  if (app.f.ports.catalog) {
    app.f.ports.catalog.ownerVerification = ownerVerification;
    app.f.ports.catalog.now = getNowMs;
  }
  app.f.ports.checkServices = async () => {
    const nowSec = Math.floor(getNowMs() / 1000);
    if (nowSec < app.f.grant.validFrom || nowSec >= app.f.grant.expiresAt) {
      throw new CommunityError("release_service_unavailable", 503);
    }
  };
  return {
    setMinedTimestamp(ts: bigint | undefined) {
      minedAtOverride = ts;
    },
    setOmitTimestamp(flag: boolean) {
      omitTimestamp = flag;
    },
  };
}

async function advanceToPhase(
  f: Awaited<ReturnType<typeof reservationFixture>>,
  jobId: string,
  targetPhase: string,
) {
  const app = f.apps[0]!;
  for (let i = 0; i < 30; i++) {
    const job = await loadJob(app.f.community.db, jobId);
    if (job.phase === targetPhase) return job;
    await f.recoverShared();
    for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
    app.f.posts.mine();
    await app.deliver(jobId);
  }
  const job = await loadJob(app.f.community.db, jobId);
  assert.equal(job.phase, targetPhase, `expected phase ${targetPhase}, got ${job.phase}`);
  return job;
}

function makeRuntimePorts(
  f: Awaited<ReturnType<typeof reservationFixture>>,
  now: () => number,
) {
  const app = f.apps[0]!;
  const publisherKey = `0x${"11".repeat(32)}` as const;
  assert.equal(
    privateKeyToAccount(publisherKey).address.toLowerCase(),
    app.f.configuration.publisher,
  );
  const deployment = {
    ...firstSong,
    origin: app.f.configuration.app.origin,
    managedOrigin: app.f.ports.managed.origin,
    directoryProfile: {
      ...firstSong.directoryProfile,
      communityId: app.f.configuration.communityId,
      registry: app.f.configuration.registry,
      directory: app.f.configuration.directory,
    },
    posts: {
      ...app.f.posts.profile,
      deploymentBlock: app.f.posts.profile.deploymentBlock.toString(),
    },
  };
  const runtimePorts = ownerSongRuntime(
    {
      DB: app.f.community.db,
      MEDIA: app.f.community.media,
      COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKey,
      MANAGED_PROFILE_HASH: "0x" + "aa".repeat(32),
      OWNER_GRANT_JSON: JSON.stringify(app.f.grant),
      OWNER_AUTHORIZATION_JSON: JSON.stringify(app.f.ownerAuthorization),
      RECOGNITION_PROFILE_JSON: JSON.stringify(f.profile),
      CATALOG_ACCOUNT_FENCE: app.f.canonicalPorts.currentAccount,
      CATALOG_TRANSPORT: f.fetch,
      CLOCK_NOW: now,
    } as unknown as FirstSongRuntimeEnv,
    app.f.configuration,
    app.f.current,
    async () => false,
    deployment,
  );
  runtimePorts.posting.client = app.f.posts.client;
  runtimePorts.catalog!.posting.client = app.f.posts.client;
  return runtimePorts;
}

test("catalog_confirm succeeds after owner window expiry when publication tx was mined within original owner window", async () => {
  let overrideNowMs: number | undefined;
  const now = () => overrideNowMs ?? Date.now();
  const f = await reservationFixture({
    clientNow: now,
    serviceNow: now,
  });
  try {
    const app = f.apps[0]!;
    const controls = wireExpiredClock(f, now);
    const s = await submit(f);
    // Advance through catalog_reserve, pins, and publication confirmation while inside window.
    await advanceToPhase(f, s.jobId, "catalog_confirm");

    // Pin mined block timestamp strictly inside [validFrom, expiresAt).
    const minedInsideWindow = BigInt(app.f.grant.expiresAt - 10);
    controls.setMinedTimestamp(minedInsideWindow);

    // Advance clocks past both owner authorization and grant expiry.
    overrideNowMs = (app.f.grant.expiresAt + 120) * 1000;

    // Also wire ownerSongRuntime's real beforeCatalogDispatch to verify runtime boundary too.
    const runtimePorts = makeRuntimePorts(f, now);
    app.f.ports.catalog!.beforeCatalogDispatch =
      runtimePorts.catalog!.beforeCatalogDispatch;

    const finalJob = await drive(f, s.jobId);
    assert.equal(finalJob.phase, "published");
    const obligation = await catalogObligation(app.f.community.db, s.jobId);
    assert.equal(obligation.state, "complete");
    assert.equal(
      (await rows(f.db, "shared_recognition_reservations"))[0]!.state,
      "committed",
    );
  } finally {
    await f.dispose();
  }
});

test("catalog_confirm refuses after expiry when publication tx was mined outside original owner window or timestamp is missing, including reconcile and validate", async () => {
  let overrideNowMs: number | undefined;
  const now = () => overrideNowMs ?? Date.now();
  const f = await reservationFixture({
    clientNow: now,
    serviceNow: now,
  });
  try {
    const app = f.apps[0]!;
    const controls = wireExpiredClock(f, now);
    const s = await submit(f);
    await advanceToPhase(f, s.jobId, "catalog_confirm");

    // Advance clock past expiry.
    overrideNowMs = (app.f.grant.expiresAt + 120) * 1000;

    // 1. Mined AFTER expiresAt -> prepare/execute must fail closed.
    controls.setMinedTimestamp(BigInt(app.f.grant.expiresAt));
    const driver = firstSongDriver(app.f.ports);
    await assert.rejects(
      Effect.runPromise(
        publicationStep(app.f.community.db, s.jobId, driver, { now: () => Date.now() }),
      ),
      /owner_authorization_outside_window/,
    );
    assert.equal((await loadJob(app.f.community.db, s.jobId)).phase, "catalog_confirm");

    // 2. Mined BEFORE validFrom -> must also fail closed.
    controls.setMinedTimestamp(BigInt(app.f.grant.validFrom - 1));
    await assert.rejects(
      Effect.runPromise(
        publicationStep(app.f.community.db, s.jobId, driver, { now: () => Date.now() + 200_000 }),
      ),
      /owner_authorization_outside_window/,
    );

    // 3. Missing block timestamp -> must fail closed.
    controls.setMinedTimestamp(undefined);
    controls.setOmitTimestamp(true);
    await assert.rejects(
      Effect.runPromise(
        publicationStep(app.f.community.db, s.jobId, driver, { now: () => Date.now() + 400_000 }),
      ),
      /owner_authorization_outside_window/,
    );

    // 4. Reconcile and validate on catalog_confirm must NOT bypass mined-window proof after expiry.
    controls.setOmitTimestamp(false);
    controls.setMinedTimestamp(BigInt(app.f.grant.expiresAt + 5));
    const confirmOp = await app.f.community.db
      .prepare("SELECT * FROM external_operations WHERE job_id=? AND step='catalog_confirm'")
      .bind(s.jobId)
      .first<ExternalOperation>();
    assert.ok(confirmOp, "catalog_confirm operation should exist");
    const job = await loadJob(app.f.community.db, s.jobId);
    await assert.rejects(
      driver.reconcile(confirmOp, job),
      /owner_authorization_outside_window/,
    );
    await assert.rejects(
      driver.validate(
        confirmOp,
        { kind: "confirmed", providerId: "0x00", value: {} },
        job,
      ),
      /owner_authorization_outside_window/,
    );
  } finally {
    await f.dispose();
  }
});

test("after expiry, non-catalog_confirm steps (catalog_reserve, pin_audio, publication) remain strictly refused", async () => {
  let overrideNowMs: number | undefined;
  const now = () => overrideNowMs ?? Date.now();
  const f = await reservationFixture({
    clientNow: now,
    serviceNow: now,
  });
  try {
    const app = f.apps[0]!;
    wireExpiredClock(f, now);
    const s = await submit(f);
    // Job starts at catalog_reserve. Advance clock past expiry immediately.
    overrideNowMs = (app.f.grant.expiresAt + 120) * 1000;

    const driver = firstSongDriver(app.f.ports);
    await assert.rejects(
      Effect.runPromise(
        publicationStep(app.f.community.db, s.jobId, driver, { now: () => Date.now() }),
      ),
      /release_service_unavailable|owner_authorization_outside_window/,
    );
    assert.equal((await loadJob(app.f.community.db, s.jobId)).phase, "catalog_reserve");
    assert.equal(f.counts.uploads, 0);
    assert.equal(app.f.posts.broadcasts(), 0);

    // Also verify ownerSongRuntime.beforeCatalogDispatch refuses catalog_reserve after expiry.
    const runtimePorts = makeRuntimePorts(f, now);
    const reserveOp = await app.f.community.db
      .prepare("SELECT * FROM external_operations WHERE job_id=? AND step='catalog_reserve'")
      .bind(s.jobId)
      .first<ExternalOperation>();
    assert.ok(reserveOp);
    await assert.rejects(
      runtimePorts.catalog!.beforeCatalogDispatch!(reserveOp, async () => {}),
      /owner_authorization_outside_window/,
    );
  } finally {
    await f.dispose();
  }
});
