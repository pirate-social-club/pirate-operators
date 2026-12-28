import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { VIDEO_CONSENT, type MediaStatus } from "../packages/community-media/contracts.ts";
import { NEW_CHOREOGRAPHY_CLIP_POLICY, PUBLIC_RETENTION_MS } from "../packages/community-media/validation.ts";
import { videoSite } from "./fixtures/restored-video-consent.ts";

test("return holds pending New Dance uploads across states idempotently while preserving publication evidence and Dance releases", async t => {
  const dir = await mkdtemp(join(tmpdir(), "returned-new-dance-matrix-"));
  const file = join(dir, "community.sqlite");
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE community_media(id TEXT,community_id TEXT,request_id TEXT,state TEXT,
    purpose TEXT,revision INTEGER,expires_at INTEGER,body TEXT);
    CREATE TABLE dance_private_video_releases(community_id TEXT, released_media_id TEXT);
    INSERT INTO dance_private_video_releases VALUES ('community','winner')`);
  const insert = db.prepare(`INSERT INTO community_media VALUES (?, 'community', ?, ?, ?, 1, ?, ?)`);
  const songBinding = {
    postId: `0x${"a".repeat(64)}`,
    manifestSha256: `0x${"b".repeat(64)}`,
    durationSamples: 6 * 48_000,
  };
  const pinnedIntent = {
    postId: `0x${"1".repeat(64)}`,
    authorId: `0x${"2".repeat(64)}`,
    configurationRevision: 1,
    video: { uri: "ipfs://bafyvideo", sha256: `0x${"3".repeat(64)}`, byteLength: 100, mediaType: "video/mp4" },
    manifest: { uri: "ipfs://bafymanifest", sha256: `0x${"4".repeat(64)}`, byteLength: 50, mediaType: "application/json" },
  };
  const routineBase = (id: string, state: string, mediaPolicyVersion = NEW_CHOREOGRAPHY_CLIP_POLICY.version) => ({
    id, state, purpose: "public-feed", revision: 1, publicConsent: true,
    publicationConsent: VIDEO_CONSENT, publicSong: songBinding,
    danceIntent: "new_choreography", mediaPolicyVersion,
    recordingSha256: "a".repeat(64),
  });
  const heldCases: Record<string, { state: string; body: Record<string, unknown> }> = {
    "queued-routine": {
      state: "queued",
      body: { ...routineBase("queued-routine", "queued"), sourceKey: "source/queued-routine", sealedAt: 10 },
    },
    "processing-routine": {
      state: "processing",
      body: {
        ...routineBase("processing-routine", "processing"),
        sourceKey: "source/processing-routine", sealedAt: 11,
        claim: "worker-claim-1", interruptedClaim: "worker-claim-0", leaseUntil: 999_999,
        rendition: { sha256: "b".repeat(64), bytes: 100, durationMs: 6000, width: 320, height: 240, videoCodec: "h264", audioCodec: "aac" },
      },
    },
    "low-balance-routine": {
      state: "publishing",
      body: { ...routineBase("low-balance-routine", "publishing"), renditionKey: "rendition/low-routine", error: "publication_publisher_balance_low" },
    },
    "fee-cap-routine": {
      state: "publishing",
      body: { ...routineBase("fee-cap-routine", "publishing"), renditionKey: "rendition/cap-routine", error: "publication_fee_exceeds_cap" },
    },
    "waiting-storage-routine": {
      state: "publishing",
      body: { ...routineBase("waiting-storage-routine", "publishing"), renditionKey: "rendition/wait-routine", waitingSince: 100, error: "media_waiting_for_storage" },
    },
    "pinned-low-balance-routine": {
      state: "publishing",
      body: { ...routineBase("pinned-low-balance-routine", "publishing"), renditionKey: "rendition/pinned-routine", storedAt: 50, error: "publication_publisher_balance_low", videoPost: pinnedIntent },
    },
    "legacy-policy-routine": {
      state: "publishing",
      body: { ...routineBase("legacy-policy-routine", "publishing", "song-clip/1"), renditionKey: "rendition/legacy-routine", waitingSince: 100 },
    },
    "queued-ordinary-clip": {
      state: "queued",
      body: {
        id: "queued-ordinary-clip", state: "queued", purpose: "public-feed", revision: 1,
        publicConsent: true, publicationConsent: VIDEO_CONSENT, publicSong: songBinding,
        mediaPolicyVersion: "song-clip/1", recordingSha256: "a".repeat(64),
        sourceKey: "source/ordinary", sealedAt: 12,
      },
    },
  };
  for (const [id, spec] of Object.entries(heldCases)) {
    insert.run(id, id, spec.state, "public-feed", Number.MAX_SAFE_INTEGER, JSON.stringify({
      ...spec.body, expiresAt: Number.MAX_SAFE_INTEGER,
    }));
  }
  const untouchedCases: Record<string, { state: string; purpose?: string; expiresAt?: number; body: Record<string, unknown> }> = {
    "routine-signed-unsent": {
      state: "publishing",
      body: { ...routineBase("routine-signed-unsent", "publishing"), videoPost: { ...pinnedIntent, operation: { prepared_json: "signed", retryAt: null } } },
    },
    "routine-unsent-create": {
      state: "publishing",
      body: { ...routineBase("routine-unsent-create", "publishing"), videoPost: { ...pinnedIntent, unsentCreate: { prepared_json: "prior" } } },
    },
    "routine-submitted-tx": {
      state: "publishing",
      body: { ...routineBase("routine-submitted-tx", "publishing"), videoPost: { ...pinnedIntent, transactionHash: `0x${"5".repeat(64)}` } },
    },
    "routine-ready-pending": {
      state: "ready",
      body: { ...routineBase("routine-ready-pending", "ready"), renditionKey: "rendition/ready-routine", videoPost: { ...pinnedIntent, transactionHash: `0x${"6".repeat(64)}`, routinePending: true } },
    },
    "routine-failed-control": {
      state: "failed",
      expiresAt: 5_000_000,
      body: { ...routineBase("routine-failed-control", "failed"), sourceKey: "source/failed-routine", error: "media_render_timeout" },
    },
    "routine-withdrawn": {
      state: "withdrawn",
      expiresAt: 5_000_000,
      body: { ...routineBase("routine-withdrawn", "withdrawn") },
    },
    "private-review-queued": {
      state: "queued",
      purpose: "private-review",
      expiresAt: 5_000_000,
      body: {
        id: "private-review-queued", state: "queued", purpose: "private-review", revision: 1,
        publicConsent: false, mediaPolicyVersion: "dance-private/1", recordingSha256: "a".repeat(64),
        sourceKey: "source/private",
      },
    },
    "performance-publishing": {
      state: "publishing",
      body: {
        id: "performance-publishing", state: "publishing", purpose: "public-feed", revision: 1,
        publicConsent: true, publicationConsent: VIDEO_CONSENT, mediaPolicyVersion: "song-clip/1",
        recordingSha256: "a".repeat(64), waitingSince: 100, performance: { referenceId: null },
      },
    },
    winner: {
      state: "publishing",
      body: {
        id: "winner", state: "publishing", purpose: "public-feed", revision: 1,
        publicConsent: true, publicationConsent: VIDEO_CONSENT, mediaPolicyVersion: "song-clip/1",
        recordingSha256: "a".repeat(64), waitingSince: 100,
      },
    },
    "dance-release:old": {
      state: "publishing",
      body: {
        id: "dance-release:old", state: "publishing", purpose: "public-feed", revision: 1,
        publicConsent: true, publicationConsent: VIDEO_CONSENT, mediaPolicyVersion: "song-clip/1",
        recordingSha256: "a".repeat(64), waitingSince: 100,
      },
    },
  };
  for (const [id, spec] of Object.entries(untouchedCases)) {
    const purpose = spec.purpose ?? "public-feed";
    const expiresAt = spec.expiresAt ?? Number.MAX_SAFE_INTEGER;
    insert.run(id, id, spec.state, purpose, expiresAt, JSON.stringify({ ...spec.body, expiresAt }));
  }

  const read = () => Object.fromEntries(
    (db.prepare("SELECT * FROM community_media ORDER BY id").all() as { id: string; state: string; revision: number; expires_at: number; body: string }[])
      .map(row => [row.id, row]),
  );
  const before = read();
  const settledAt = 1_700_000_000_000;
  settleCommunity(file, settledAt);
  const afterFirst = read();

  for (const id of Object.keys(heldCases)) {
    const row = afterFirst[id]!;
    const body = JSON.parse(row.body) as Record<string, unknown>;
    assert.equal(row.state, "failed", id);
    assert.equal(row.revision, 2, id);
    assert.equal(row.expires_at, settledAt + PUBLIC_RETENTION_MS, id);
    assert.equal(body.state, "failed", id);
    assert.equal(body.revision, 2, id);
    assert.equal(body.expiresAt, settledAt + PUBLIC_RETENTION_MS, id);
    assert.equal(body.error, "media_public_consent_required", id);
    assert.equal(body.returnError, "media_public_consent_required", id);
    assert.equal(body.claim, undefined, id);
    assert.equal(body.interruptedClaim, undefined, id);
    assert.equal(body.leaseUntil, undefined, id);
    assert.equal(body.waitingSince, undefined, id);
    assert.equal(body.recordingSha256, "a".repeat(64), id);
    assert.equal(body.publicationConsent, VIDEO_CONSENT, id);
    assert.deepEqual(body.publicSong, songBinding, id);
    if (id !== "queued-ordinary-clip") {
      assert.equal(body.danceIntent, "new_choreography", id);
    }
  }
  assert.deepEqual((JSON.parse(afterFirst["pinned-low-balance-routine"]!.body) as { videoPost?: unknown }).videoPost, pinnedIntent);
  for (const id of Object.keys(untouchedCases)) {
    assert.deepEqual(afterFirst[id], before[id], id);
  }

  // Duplicate settlement with a later clock must remain idempotent.
  settleCommunity(file, settledAt + 60_000);
  assert.deepEqual(read(), afterFirst);
});

test("return holds pending New Dance alongside private Dance review and released-winner holds in one transaction", async t => {
  const dir = await mkdtemp(join(tmpdir(), "returned-new-dance-coexist-"));
  const file = join(dir, "community.sqlite");
  const db = new DatabaseSync(file);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE karaoke_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE community_media(id TEXT,community_id TEXT,account_id TEXT,request_id TEXT,state TEXT,
      purpose TEXT,revision INTEGER,expires_at INTEGER,body TEXT);
    CREATE TABLE dance_captures(capture_id TEXT,community_id TEXT,account_id TEXT,capture_json TEXT);
    CREATE TABLE dance_reviews(review_id TEXT,community_id TEXT,account_id TEXT,media_id TEXT,
      recording_digest TEXT,receipt_json TEXT,media_json TEXT);
    CREATE TABLE dance_private_visibility(review_id TEXT,community_id TEXT,account_id TEXT,choice_revision INTEGER);
    CREATE TABLE dance_decision_intents(review_id TEXT,command_id TEXT,preimage_json TEXT);
    CREATE TABLE dance_private_video_releases(review_id TEXT,community_id TEXT,account_id TEXT,
      verdict_command_id TEXT,choice_revision INTEGER,release_state TEXT,released_media_id TEXT,
      staged_media_id TEXT,staged_rendition_key TEXT)`);

  const communityId = `0x${"1".repeat(64)}`;
  const accountId = "member-account";
  const wallet = `0x${"2".repeat(40)}`;
  const reviewId = `0x${"3".repeat(64)}`;
  const unsubmittedId = `0x${"4".repeat(64)}`;
  const commandId = "verdict-cmd-1";
  const privateMediaId = "private-media-1";
  const releasedMediaId = "released-winner-1";
  const releaseRequestId = `dance-release:${reviewId}:${commandId}`;
  const recordingHex = "c".repeat(64);
  const recordingDigest = `0x${recordingHex}`;

  db.prepare("INSERT INTO dance_captures VALUES (?,?,?,?)").run(
    reviewId, communityId, accountId, JSON.stringify({
      version: "pirate.dance/2", captureId: reviewId, communityId,
      learner: { accountId, wallet }, publication: { kind: "private" },
    }),
  );
  db.prepare("INSERT INTO dance_captures VALUES (?,?,?,?)").run(
    unsubmittedId, communityId, accountId, JSON.stringify({
      version: "pirate.dance/2", captureId: unsubmittedId, communityId,
      learner: { accountId, wallet }, publication: { kind: "private" },
    }),
  );
  db.prepare("INSERT INTO dance_reviews VALUES (?,?,?,?,?,?,?)").run(
    reviewId, communityId, accountId, privateMediaId, recordingDigest,
    JSON.stringify({ submissionId: reviewId, communityId, accountId, mediaId: privateMediaId, mediaRevision: 2 }),
    JSON.stringify({ communityId, accountId, recordingSha256: recordingDigest }),
  );
  db.prepare("INSERT INTO dance_private_visibility VALUES (?,?,?,?)").run(reviewId, communityId, accountId, 2);
  db.prepare("INSERT INTO dance_decision_intents VALUES (?,?,?)").run(
    reviewId, commandId, JSON.stringify({ publicationChoiceSnapshot: { choiceRevision: 2 } }),
  );
  db.prepare("INSERT INTO dance_private_video_releases VALUES (?,?,?,?,?,?,?,?,?)").run(
    reviewId, communityId, accountId, commandId, 2, "released", releasedMediaId, null, null,
  );
  db.prepare("INSERT INTO community_media VALUES (?,?,?,?,?,?,?,?,?)").run(
    releasedMediaId, communityId, accountId, releaseRequestId, "publishing", "public-feed", 1, Number.MAX_SAFE_INTEGER,
    JSON.stringify({
      id: releasedMediaId, requestId: releaseRequestId, state: "publishing", purpose: "public-feed",
      revision: 1, publicConsent: true, publicationConsent: VIDEO_CONSENT, mediaPolicyVersion: "song-clip/1",
      recordingSha256: recordingHex, waitingSince: 250, performance: { referenceId: null },
      expiresAt: Number.MAX_SAFE_INTEGER,
    }),
  );
  db.prepare("INSERT INTO community_media VALUES (?,?,?,?,?,?,?,?,?)").run(
    "new-dance-queued", communityId, accountId, "req-new-dance", "queued", "public-feed", 1, Number.MAX_SAFE_INTEGER,
    JSON.stringify({
      id: "new-dance-queued", requestId: "req-new-dance", state: "queued", purpose: "public-feed",
      revision: 1, publicConsent: true, publicationConsent: VIDEO_CONSENT,
      danceIntent: "new_choreography", mediaPolicyVersion: NEW_CHOREOGRAPHY_CLIP_POLICY.version,
      recordingSha256: "d".repeat(64), sourceKey: "source/new-dance", sealedAt: 50,
      expiresAt: Number.MAX_SAFE_INTEGER,
    }),
  );

  const settledAt = 1_700_000_000_000;
  const returnId = "f".repeat(64);
  settleCommunity(file, settledAt, undefined, returnId);

  const readMedia = () => Object.fromEntries(
    (db.prepare("SELECT id,state,revision,expires_at,body FROM community_media ORDER BY id").all() as {
      id: string; state: string; revision: number; expires_at: number; body: string;
    }[]).map(row => [row.id, row]),
  );
  const readState = () => Object.fromEntries(
    (db.prepare("SELECT key,value FROM karaoke_state ORDER BY key").all() as { key: string; value: string }[])
      .map(row => [row.key, JSON.parse(row.value) as Record<string, unknown>]),
  );

  const mediaAfter = readMedia();
  const stateAfter = readState();
  const heldRoutine = mediaAfter["new-dance-queued"]!;
  const heldBody = JSON.parse(heldRoutine.body) as Record<string, unknown>;
  assert.equal(heldRoutine.state, "failed");
  assert.equal(heldRoutine.revision, 2);
  assert.equal(heldRoutine.expires_at, settledAt + PUBLIC_RETENTION_MS);
  assert.equal(heldBody.error, "media_public_consent_required");
  assert.equal(heldBody.returnError, "media_public_consent_required");
  assert.equal(heldBody.danceIntent, "new_choreography");

  const winner = mediaAfter[releasedMediaId]!;
  const winnerBody = JSON.parse(winner.body) as Record<string, unknown>;
  assert.equal(winner.state, "publishing");
  assert.equal(winner.revision, 1);
  assert.equal(winnerBody.returnError, undefined);
  assert.equal(winnerBody.danceWaitingSince, 250);
  assert.equal(winnerBody.waitingSince, Number.MAX_SAFE_INTEGER);

  assert.deepEqual(stateAfter[`communityReturn:dance:${communityId}:${reviewId}`], {
    returnId, accountId, wallet, mediaId: privateMediaId, mediaRevision: 2,
    digest: recordingDigest, choiceRevision: 2, releaseId: releasedMediaId, granted: false,
  });
  assert.deepEqual(stateAfter[`communityReturn:dance:${communityId}:${unsubmittedId}`], {
    returnId, accountId, wallet, choiceRevision: 1, releaseId: null, granted: false,
  });

  settleCommunity(file, settledAt + 60_000, undefined, returnId);
  assert.deepEqual(readMedia(), mediaAfter);
  assert.deepEqual(readState(), stateAfter);
});

test("withdrawn New Dance uploads cannot publish on return until fresh consent is submitted", { timeout: 240_000 }, async t => {
  const site = await videoSite(t);
  const { app, clips, record, sweep, visible, effects } = site;
  const communityPrefix = `community-media/${encodeURIComponent(clips.config.communityId)}`;

  async function savePendingRoutine(
    state: "queued" | "processing" | "publishing",
    extra: Record<string, unknown> = {},
  ) {
    const id = crypto.randomUUID();
    const sourceKey = `${communityPrefix}/${id}/source/${crypto.randomUUID()}`;
    const bytes = new TextEncoder().encode(`new dance routine ${state} ${id}`);
    const sealedAt = Date.now();
    await app.env.MEDIA.put(sourceKey, bytes);
    await clips.save(id, bytes, {
      state,
      sourceKey,
      sealedAt,
      expiresAt: Number.MAX_SAFE_INTEGER,
      danceIntent: "new_choreography",
      mediaPolicyVersion: NEW_CHOREOGRAPHY_CLIP_POLICY.version,
      ...(state !== "publishing" ? { readyAt: 0, attempts: state === "queued" ? 0 : 1 } : {}),
      ...extra,
    });
    if (state !== "publishing") {
      const placeholder = `${communityPrefix}/${id}/rendition`;
      await app.env.MEDIA.delete(placeholder);
      await app.db.prepare(
        "UPDATE community_media SET body=json_remove(body,'$.readyAt','$.renditionKey','$.rendition') WHERE id=?",
      ).bind(id).run();
    }
    return { id, sourceKey, bytes, sealedAt };
  }

  const queued = await savePendingRoutine("queued");
  const processing = await savePendingRoutine("processing", {
    claim: "worker-claim-1",
    interruptedClaim: "worker-claim-0",
    leaseUntil: Date.now() - 10_000,
  });
  await site.wallet("0x0");
  const publishing = await savePendingRoutine("publishing");
  await site.process(publishing.id);

  const oldQueued = await record(queued.id);
  const oldProcessing = await record(processing.id);
  const oldPublishing = await record(publishing.id);
  assert.equal(oldQueued.state, "queued");
  assert.equal(oldQueued.danceIntent, "new_choreography");
  assert.equal(oldQueued.mediaPolicyVersion, NEW_CHOREOGRAPHY_CLIP_POLICY.version);
  assert.equal(oldQueued.publicationConsent, VIDEO_CONSENT);
  assert.equal(oldProcessing.state, "processing");
  assert.equal(oldProcessing.claim, "worker-claim-1");
  assert.equal(oldPublishing.state, "publishing");
  assert.equal(oldPublishing.error, "publication_publisher_balance_low");
  assert.equal(oldPublishing.waitingSince, undefined);
  assert.equal(oldPublishing.videoPost, undefined);
  assert.ok(oldPublishing.renditionKey);

  const before = await effects();
  const restore = await site.copy();

  // Author withdraws all three New Dance uploads on the live server after the copy.
  for (const item of [queued, processing, publishing]) {
    const deleted = await site.author.write(`/api/media/${item.id}`, "DELETE", "");
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal((await record(item.id)).state, "withdrawn");
    assert.equal(await app.env.MEDIA.head(item.sourceKey), null);
  }
  assert.equal(await app.env.MEDIA.head(oldPublishing.renditionKey), null);
  assert.deepEqual(await effects(), before);

  // Interrupted return settlement runs settleCommunity twice before reopening.
  await restore({ repeatSettle: true });
  const heldSnapshots = new Map<string, Awaited<ReturnType<typeof record>>>();
  for (const [item, old] of [
    [queued, oldQueued],
    [processing, oldProcessing],
    [publishing, oldPublishing],
  ] as const) {
    assert.ok(await app.env.MEDIA.head(item.sourceKey));
    const held = await record(item.id) as Awaited<ReturnType<typeof record>> & { returnError?: string };
    assert.equal(held.state, "failed");
    assert.equal(held.error, "media_public_consent_required");
    assert.equal(held.returnError, "media_public_consent_required");
    assert.equal(held.revision, old.revision + 1);
    assert.equal(held.danceIntent, "new_choreography");
    assert.equal(held.mediaPolicyVersion, NEW_CHOREOGRAPHY_CLIP_POLICY.version);
    assert.equal(held.sourceKey, item.sourceKey);
    assert.equal(held.recordingSha256, old.recordingSha256);
    assert.equal(held.publicationConsent, VIDEO_CONSENT);
    assert.equal(held.claim, undefined);
    assert.equal(held.interruptedClaim, undefined);
    assert.equal(held.leaseUntil, undefined);
    assert.equal(held.waitingSince, undefined);
    heldSnapshots.set(item.id, held);
  }
  assert.ok(await app.env.MEDIA.head(oldPublishing.renditionKey));

  // Refilling the wallet, sweeps, stale queue deliveries, and restarts cannot publish any of them.
  await site.wallet("0x3635c9adc5dea00000");
  const wakes = await sweep();
  for (const item of [queued, processing, publishing]) {
    assert.equal(wakes.includes(item.id), false);
    await site.process(item.id);
  }
  await site.restart();
  const wakesAfterRestart = await sweep();
  for (const item of [queued, processing, publishing]) {
    assert.equal(wakesAfterRestart.includes(item.id), false);
    const { listed, playback } = await visible(item.id);
    assert.deepEqual({ listed, denied: playback === 409 || playback === 410 }, { listed: false, denied: true });
    assert.equal((await record(item.id)).videoPost, undefined);
  }
  assert.deepEqual(await effects(), before);

  // Renewed login observes the consent hold, refuses retry, ignores stale upload replay, and shows notice without retryUntil.
  const author = await site.f.login();
  const noticesResponse = await app.fetch("/api/notifications", { headers: { cookie: author.cookie } });
  assert.equal(noticesResponse.status, 200, await noticesResponse.clone().text());
  const notices = await noticesResponse.json() as CommunityNotifications;
  for (const [item, old] of [
    [queued, oldQueued],
    [processing, oldProcessing],
    [publishing, oldPublishing],
  ] as const) {
    const statusResponse = await app.fetch(`/api/media/${item.id}`, { headers: { cookie: author.cookie } });
    assert.equal(statusResponse.status, 200, await statusResponse.clone().text());
    const status = await statusResponse.json() as MediaStatus;
    assert.equal(status.state, "failed");
    assert.equal(status.error, "media_public_consent_required");
    assert.equal(status.canRetry, false);

    const retry = await author.write(`/api/media/${item.id}/retry`, "POST", "");
    assert.equal(retry.status, 409, await retry.clone().text());
    assert.deepEqual(await retry.json(), { error: "media_retry_unavailable" });

    const replay = await author.write(`/api/media/${item.id}/upload`, "PUT", item.bytes, { "content-type": "video/mp4" });
    assert.equal(replay.status, 200, await replay.clone().text());
    const replayStatus = await replay.json() as MediaStatus;
    assert.equal(replayStatus.state, "failed");
    assert.equal(replayStatus.error, "media_public_consent_required");
    assert.equal(replayStatus.canRetry, false);
    assert.deepEqual(await record(item.id), heldSnapshots.get(item.id));

    assert.deepEqual(
      notices.items.filter(entry => entry.kind === "video_failed" && entry.id === item.id),
      [{ kind: "video_failed", id: item.id, at: old.sealedAt, reason: "media_public_consent_required" }],
    );
  }

  // A second copy and return stays idempotent and keeps all three withdrawn clips unpublished.
  const again = await site.copy();
  await again();
  await sweep();
  for (const item of [queued, processing, publishing]) {
    assert.deepEqual(await record(item.id), heldSnapshots.get(item.id));
  }
  assert.deepEqual(await effects(), before);

  // Fresh consent after return creates a new New Dance upload that publishes normally.
  const freshId = crypto.randomUUID();
  await clips.save(freshId, new TextEncoder().encode(`fresh new dance ${freshId}`), {
    state: "publishing",
    expiresAt: Number.MAX_SAFE_INTEGER,
    danceIntent: "new_choreography",
    mediaPolicyVersion: NEW_CHOREOGRAPHY_CLIP_POLICY.version,
  });
  assert.ok((await sweep()).includes(freshId));
  if ((await record(freshId)).state !== "ready") await sweep();
  const fresh = await record(freshId);
  assert.equal(fresh.state, "ready");
  assert.equal(fresh.danceIntent, "new_choreography");
  assert.equal(fresh.mediaPolicyVersion, NEW_CHOREOGRAPHY_CLIP_POLICY.version);
  assert.ok(fresh.videoPost?.transactionHash);
  assert.deepEqual(await visible(freshId), { listed: true, playback: 200 });
  for (const item of [queued, processing, publishing]) {
    assert.equal((await record(item.id)).state, "failed");
    assert.equal((await record(item.id)).videoPost, undefined);
  }
});
