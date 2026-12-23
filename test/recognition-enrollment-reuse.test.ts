// Attempt-scoped recognition configuration reuse, timing instrumentation,
// source deduplication, fresh pre-send authority checks, and lease sizing over
// the real canonicalCommunityClient <-> communityCanonicalFetch HTTP boundary.
import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeDeployData,
  erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode,
  hashTypedData,
  verifyTypedData,
  type PublicClient,
} from "viem";
import { CommunityError, hashText } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { requireAuthorizedOwner } from "../packages/community/owner-authorization.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import { requireOwnerGrantScope } from "../packages/release/owner-release.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { canonicalCommunity } from "../packages/recognition/canonical-community.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { ENROLLMENT_CLAIM_LEASE_MS } from "../packages/recognition/worker.ts";
import type {
  RecognitionEnrollmentTimingEvent,
  RecognitionFailureEvent,
} from "../packages/recognition/failure-diagnostics.ts";
import { ownerController } from "./fixtures/recognition-community.ts";
import { reservationFixture, reservationSigner } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

const TIMING_FIELDS = new Set([
  "event",
  "recordingId",
  "attempt",
  "effect",
  "outcome",
  "elapsedMs",
  "leaseMs",
  "leaseHeadroomMs",
  "configReads",
  "configReadMs",
  "hostCalls",
  "hostCallMs",
  "stages",
  "code",
]);
const STAGE_FIELDS = new Set([
  "lookupMs",
  "audioMs",
  "preflightMs",
  "freshAuthorityMs",
  "providerMs",
]);
const PRIVATE = [
  "fixture-key",
  "fixture-secret",
  "explicit-fixture-token",
  "acrcloud.com",
  "http://",
  "https://",
  "x-pirate-canonical-receipt",
];

function assertAllowlistedTiming(event: RecognitionEnrollmentTimingEvent) {
  assert.equal(event.event, "recognition_enrollment_timing");
  for (const key of Object.keys(event))
    assert.ok(TIMING_FIELDS.has(key), `unexpected timing field ${key}`);
  for (const key of Object.keys(event.stages))
    assert.ok(STAGE_FIELDS.has(key), `unexpected stage field ${key}`);
  assert.match(event.recordingId, /^0x[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0);
  assert.ok(Number.isSafeInteger(event.leaseMs) && event.leaseMs <= 180_000);
  assert.ok(Number.isSafeInteger(event.leaseHeadroomMs));
  const line = JSON.stringify(event);
  for (const needle of PRIVATE)
    assert.ok(!line.includes(needle), `timing event leaked ${needle}`);
}

interface HttpHarness {
  f: Awaited<ReturnType<typeof reservationFixture>>;
  web2Config: Web2CommunityConfig;
  recordingId: string;
  communityId: string;
  timings: RecognitionEnrollmentTimingEvent[];
  failures: RecognitionFailureEvent[];
  configReads: number;
  admissionChecks: number;
  signatureValidations: number;
  hostActions: string[];
  offset: { ms: number };
  setConfig(next: CommunityConfig): void;
  /** The owner signs a new, equally valid record at the community. */
  replaceOwnerRecord(): Promise<void>;
  setOnConfigRead(hook?: (readIndex: number) => Promise<void> | void): void;
  setOnHostReply(hook?: (action: string, replyIndex: number) => Promise<void> | void): void;
  setAdmitted(hook?: () => Promise<void> | void): void;
  resetCounters(): void;
  sends(): { uploads: number; identifies: number; lookups: number };
  client: ReturnType<typeof canonicalCommunityClient>;
}

/** Real canonicalCommunityClient over communityCanonicalFetch with live owner
 * signature verification and full uncached currentConfiguration() tracking. */
async function httpHarness(): Promise<HttpHarness> {
  const timings: RecognitionEnrollmentTimingEvent[] = [];
  const failures: RecognitionFailureEvent[] = [];
  const offset = { ms: 0 };
  const f = await reservationFixture({
    serviceNow: () => Date.now() + offset.ms,
    diagnostics: (e) => {
      failures.push(e);
    },
    timingDiagnostics: (e) => {
      timings.push(e);
    },
  });
  try {
  const app = f.apps[0]!;
  const baseConfig = app.f.configuration;
  const web2Config: Web2CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: baseConfig.directory,
    communityId: baseConfig.communityId,
    communityKey: hashText("fixture-web2-community-key"),
    installationId: hashText("fixture-web2-installation"),
    configurationRevision: baseConfig.configurationRevision,
    postsContract: baseConfig.postsContract,
    controller: baseConfig.controller,
    publisher: baseConfig.publisher,
    operatorPayments: baseConfig.operatorPayments,
    learningRecords: baseConfig.learningRecords,
    app: { label: baseConfig.app.label, origin: baseConfig.app.origin },
    feed: baseConfig.feed,
    policies: baseConfig.policies,
    publisherRevocations: baseConfig.publisherRevocations,
  };
  let currentConfig: CommunityConfig = structuredClone(web2Config);
  let configReads = 0;
  let admissionChecks = 0;
  let signatureValidations = 0;
  const hostActions: string[] = [];
  let onConfigRead: ((readIndex: number) => Promise<void> | void) | undefined;
  let onHostReply: ((action: string, replyIndex: number) => Promise<void> | void) | undefined;
  let admittedHook: (() => Promise<void> | void) | undefined;

  const nowSeconds = Math.floor(Date.now() / 1000);
  const ownerAuthBody = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: web2Config.communityId,
    ownerWallet: app.f.session.wallet,
    policy: web2Config.policies.admission,
    validFrom: nowSeconds - 60,
    expiresAt: nowSeconds + 3600,
  };
  const ownerAuthTyped = ownerAuthorizationTypedData(ownerAuthBody, web2Config);
  const ownerAuthSignature = await ownerController.signTypedData(ownerAuthTyped);
  assert.equal(
    await verifyTypedData({
      ...ownerAuthTyped,
      address: ownerController.address,
      signature: ownerAuthSignature,
    }),
    true,
  );
  const expectedValidatorCall = encodeDeployData({
    abi: erc6492SignatureValidatorAbi,
    bytecode: erc6492SignatureValidatorByteCode,
    args: [
      web2Config.controller,
      hashTypedData(ownerAuthTyped),
      ownerAuthSignature,
    ],
  });
  const ownerAuthV2 = {
    authorization: ownerAuthBody,
    signature: ownerAuthSignature,
  };
  let hostOwnerRecord = ownerAuthV2;
  const validatorCalls = new Set<string>([expectedValidatorCall]);

  const admitted = async () => {
    admissionChecks++;
    await admittedHook?.();
  };
  const currentConfiguration = async () => {
    const index = ++configReads;
    await admitted();
    await onConfigRead?.(index);
    const snapshot = structuredClone(currentConfig);
    await admitted();
    return snapshot;
  };
  const safeBlockHash = hashText("safe-block-hash");
  const verificationClient = {
    getChainId: async () => 6343,
    getBlock: async () => ({
      number: 36_760_000n,
      hash: safeBlockHash,
      timestamp: BigInt(Math.floor((Date.now() + offset.ms) / 1000) - 5),
    }),
    call: async (parameters: { data?: `0x${string}` }) => {
      signatureValidations++;
      return {
        data: validatorCalls.has(parameters.data ?? "") ? "0x01" : "0x00",
      };
    },
  } as unknown as PublicClient;

  const hostOwnerVerification = {
    client: verificationClient,
    currentConfiguration: async () => structuredClone(web2Config),
    now: () => Math.floor((Date.now() + offset.ms) / 1000),
    maxSafeBlockAgeSeconds: 120n,
  };
  // Configure the community app to seal and serve Web2 schema v4 + owner auth v2
  // so every submitted job, obligation, and host reply exercises the production v2 path.
  app.f.changeConfiguration(web2Config as unknown as typeof app.f.configuration);
  app.f.managed.config.currentConfiguration = (async () =>
    structuredClone(web2Config)) as unknown as typeof app.f.managed.config.currentConfiguration;
  app.f.ports.posting.config = web2Config;
  app.f.ports.managed.configuration = web2Config;
  app.f.ports.ownerAuthorization = ownerAuthV2;
  app.f.ports.ownerVerification = hostOwnerVerification;
  app.f.ports.checkServices = async () => {
    requireOwnerGrantScope(app.f.grant, await app.f.current());
    await requireAuthorizedOwner(
      ownerAuthV2,
      await app.f.current(),
      app.f.grant.ownerWallet,
      undefined,
      hostOwnerVerification,
    );
  };
  app.f.canonicalPorts.ownerAuthorization = async () => ownerAuthV2;
  (app.f.canonicalPorts as { ownerVerification?: typeof hostOwnerVerification }).ownerVerification =
    hostOwnerVerification;
  app.f.ports.catalog!.ownerAuthorization = async () => ownerAuthV2;
  app.f.ports.catalog!.ownerVerification = hostOwnerVerification;

  const hostCatalogPorts = {
    ...app.f.ports.catalog!,
    currentConfiguration: async () => structuredClone(web2Config),
    ownerAuthorization: async () => hostOwnerRecord,
    ownerVerification: hostOwnerVerification,
  };

  const client = canonicalCommunityClient({
    signer: reservationSigner,
    currentConfiguration,
    transport: async (request) => {
      const wire = JSON.parse(await request.clone().text()) as {
        payload: { action: string };
      };
      const action = wire.payload.action;
      hostActions.push(action);
      const reply = await communityCanonicalFetch(
        request,
        hostCatalogPorts,
        "managed",
      );
      await onHostReply?.(action, hostActions.length);
      return reply;
    },
    chain: {
      client: verificationClient,
      ownerVerification: {
        client: verificationClient,
        currentConfiguration,
        now: () => Math.floor((Date.now() + offset.ms) / 1000),
        maxSafeBlockAgeSeconds: 120n,
      },
      posts: {
        address: app.f.posts.profile.address,
        runtimeCodeHash: app.f.posts.profile.runtimeCodeHash,
        deploymentBlock: app.f.posts.profile.deploymentBlock,
      },
      ipfs: app.f.managed.service.pinTransport,
    },
  });

  // Configured Workers pass a remote client. A db property would silently
  // select the application's local adapter and its nonce journal.
  assert.equal("db" in client, false);
  assert.equal(canonicalCommunity(client), client);

  // Submit song and finish original identification so the recording is pending.
  const song = await submit(f);
  await song.app.deliver(song.jobId);
  const [reservation] = await rows(f.db, "shared_recognition_reservations");
  assert.ok(
    reservation,
    `expected reservation after deliver; responses=${JSON.stringify(f.responses)} jobs=${JSON.stringify(await rows(song.app.f.community.db, "publication_jobs"))}`,
  );
  await f.runShared(String(reservation!.reservation_id));
  const [recording] = await rows(f.db, "shared_recognition_recordings");
  assert.equal(recording?.state, "pending");

  // Switch the recognition runtime to the real HTTP canonicalCommunityClient.
  f.communityOverrides.set(app.f.configuration.communityId, client);
  f.restart();

  const baseCounts = { ...f.counts };
  return {
    f,
    web2Config,
    recordingId: String(recording!.recording_id),
    communityId: app.f.configuration.communityId,
    timings,
    failures,
    get configReads() {
      return configReads;
    },
    get admissionChecks() {
      return admissionChecks;
    },
    get signatureValidations() {
      return signatureValidations;
    },
    hostActions,
    offset,
    client,
    setConfig(next) {
      currentConfig = structuredClone(next);
    },
    async replaceOwnerRecord() {
      const authorization = { ...ownerAuthBody, expiresAt: ownerAuthBody.expiresAt + 60 },
        typed = ownerAuthorizationTypedData(authorization, web2Config),
        signature = await ownerController.signTypedData(typed);
      validatorCalls.add(encodeDeployData({
        abi: erc6492SignatureValidatorAbi,
        bytecode: erc6492SignatureValidatorByteCode,
        args: [web2Config.controller, hashTypedData(typed), signature],
      }));
      hostOwnerRecord = { authorization, signature };
    },
    setOnConfigRead(hook) {
      onConfigRead = hook;
    },
    setOnHostReply(hook) {
      onHostReply = hook;
    },
    setAdmitted(hook) {
      admittedHook = hook;
    },
    resetCounters() {
      configReads = 0;
      admissionChecks = 0;
      signatureValidations = 0;
      hostActions.length = 0;
      timings.length = 0;
      failures.length = 0;
    },
    sends: () => ({
      uploads: f.counts.uploads - baseCounts.uploads,
      identifies: f.counts.identifies - baseCounts.identifies,
      lookups: f.counts.lookups - baseCounts.lookups,
    }),
  };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

test("attempt-scoped reuse cuts upload (11->2 reads, 4->2 host calls) and verify (13->2 reads, 5->3 host calls) with allowlisted timings", async () => {
  const h = await httpHarness();
  try {
    const [reservation] = await rows(h.f.db, "shared_recognition_reservations");
    const intent = JSON.parse(String(reservation!.intent_json));

    // Measure unmodified un-scoped canonicalCommunityClient on production
    // schema v2 (pirate.owner-publishing-authorization/2):
    // upload = 2 (audio) + 3 (source) + 3 (source) + 3 (read) = 11 reads, 4 host calls.
    h.resetCounters();
    await h.client.audio(intent);
    await h.client.source(intent);
    const accepted = await h.client.source(intent);
    await h.client.read(accepted.jobId);
    assert.equal(h.configReads, 11, "un-scoped v2 upload path performs 11 configuration reads across 4 host calls");
    assert.deepEqual(h.hostActions, ["audio", "source", "source", "read"]);

    // verify = 2 (audio) + 2 (authorize) + 3 (source) + 3 (read) + 3 (source) = 13 reads, 5 host calls.
    h.resetCounters();
    await h.client.audio(intent);
    await h.client.authorize(intent, hashText("baseline-verify-op"));
    const verifyAccepted = await h.client.source(intent);
    await h.client.read(verifyAccepted.jobId);
    await h.client.source(intent);
    assert.equal(h.configReads, 13, "un-scoped v2 verify path performs 13 configuration reads across 5 host calls");
    assert.deepEqual(h.hostActions, ["audio", "authorize", "source", "read", "source"]);

    // Now run actual upload enrollment through sharedRecognitionRuntime + advanceEnrollment.
    h.resetCounters();
    await h.f.runRecording(h.recordingId);
    assert.equal(h.sends().uploads, 1);
    assert.equal(h.configReads, 2, "upload attempt performs exactly 2 full configuration reads");
    assert.equal(h.admissionChecks, 4, "both uncached configuration reads run admission checks on both sides");
    assert.ok(h.signatureValidations > 0, "upload attempt exercises v2 EIP-712 owner authorization verification");
    assert.deepEqual(h.hostActions, ["audio", "read"]);
    assert.equal(h.timings.length, 1);
    const uploadTiming = h.timings[0]!;
    assertAllowlistedTiming(uploadTiming);
    assert.equal(uploadTiming.effect, "upload");
    assert.equal(uploadTiming.outcome, "progress");
    assert.equal(uploadTiming.configReads, 2);
    assert.equal(uploadTiming.hostCalls, 2);
    assert.equal(uploadTiming.leaseMs, ENROLLMENT_CLAIM_LEASE_MS);
    assert.ok(uploadTiming.leaseHeadroomMs > 0);

    // Run actual verification enrollment through sharedRecognitionRuntime + advanceEnrollment.
    h.resetCounters();
    await h.f.runRecording(h.recordingId);
    assert.equal(h.sends().identifies, 1);
    assert.equal(h.configReads, 2, "verify attempt performs exactly 2 full configuration reads");
    assert.equal(h.admissionChecks, 4, "both uncached configuration reads run admission checks on both sides");
    assert.ok(h.signatureValidations > 0, "verify attempt exercises v2 EIP-712 owner authorization verification");
    assert.deepEqual(h.hostActions, ["audio", "authorize", "read"]);
    assert.equal(h.timings.length, 1);
    const verifyTiming = h.timings[0]!;
    assertAllowlistedTiming(verifyTiming);
    assert.equal(verifyTiming.effect, "verify");
    assert.equal(verifyTiming.outcome, "ready");
    assert.equal(verifyTiming.configReads, 2);
    assert.equal(verifyTiming.hostCalls, 3);
    assert.equal(verifyTiming.leaseMs, ENROLLMENT_CLAIM_LEASE_MS);
    assert.ok(verifyTiming.leaseHeadroomMs > 0);
  } finally {
    await h.f.dispose();
  }
});

for (const effect of ["upload", "verify"] as const) {
  test(`${effect}: authority change after the final host reply rejects before journaling and sends zero provider requests`, async () => {
    const h = await httpHarness();
    try {
      if (effect === "verify") {
        await h.f.runRecording(h.recordingId);
        assert.equal(h.sends().uploads, 1);
      }
      h.resetCounters();
      let mutated = false;
      h.setOnHostReply((action) => {
        if (action === "read" && !mutated) {
          mutated = true;
          h.setConfig({
            ...h.web2Config,
            configurationRevision: h.web2Config.configurationRevision + 1,
          });
        }
      });

      await h.f.runRecording(h.recordingId);
      assert.equal(mutated, true);
      assert.equal(h.configReads, 2, "fresh uncached second read executed after final host reply");
      assert.equal(h.admissionChecks, 4);
      assert.equal(effect === "upload" ? h.sends().uploads : h.sends().identifies, 0);
      const [rec] = await rows(h.f.db, "shared_recognition_recordings");
      assert.equal(rec!.state, effect === "upload" ? "pending" : "processing");
      const unknownKind = effect === "upload" ? "upload_unknown" : "verification_unknown";
      const journalRows = (await rows(h.f.db, "shared_recognition_events")).filter(
        (e) => e.kind === unknownKind,
      );
      assert.equal(journalRows.length, 0, "dispatch journal must remain uncommitted");
      assert.equal(h.timings.length, 1);
      assertAllowlistedTiming(h.timings[0]!);
      assert.equal(h.timings[0]!.outcome, "error");
      assert.equal(h.timings[0]!.code, "canonical_authority_changed");
    } finally {
      await h.f.dispose();
    }
  });

  test(`${effect}: admission failure on the fresh pre-commit read rejects before journaling and sends zero provider requests`, async () => {
    const h = await httpHarness();
    try {
      if (effect === "verify") {
        await h.f.runRecording(h.recordingId);
        assert.equal(h.sends().uploads, 1);
      }
      h.resetCounters();
      let revoked = false;
      h.setOnHostReply((action) => {
        if (action === "read" && !revoked) {
          revoked = true;
          h.setAdmitted(async () => {
            await new Promise((resolve) => setTimeout(resolve, 25));
            throw new CommunityError("recognition_admission_unattached", 503);
          });
        }
      });

      await h.f.runRecording(h.recordingId);
      assert.equal(revoked, true);
      assert.equal(h.configReads, 2);
      assert.equal(effect === "upload" ? h.sends().uploads : h.sends().identifies, 0);
      const [rec] = await rows(h.f.db, "shared_recognition_recordings");
      assert.equal(rec!.state, effect === "upload" ? "pending" : "processing");
      const unknownKind = effect === "upload" ? "upload_unknown" : "verification_unknown";
      const journalRows = (await rows(h.f.db, "shared_recognition_events")).filter(
        (e) => e.kind === unknownKind,
      );
      assert.equal(journalRows.length, 0, "dispatch journal must remain uncommitted");
      const timing = h.timings[0]!;
    assertAllowlistedTiming(timing);
    assert.equal(timing.configReads, 2, "rejected final config read must still be counted in finally");
    assert.ok(timing.configReadMs >= 15, "rejected final config read duration must be timed in finally");
    assert.ok(timing.stages.freshAuthorityMs >= 15);
    assert.equal(timing.code, "recognition_admission_unattached");
    } finally {
      await h.f.dispose();
    }
  });
}

test("provisional 120s lease completes simulated slow upload (70s) and verify (80s) attempts, while exceeding 120s fails closed with recognition_claim_lost", async () => {
  const h = await httpHarness();
  try {
    // Simulate 25s per configuration read and 10s per host call:
    // upload = 2*25s + 2*10s = 70s (> old 60s lease, < 120s lease).
    // verify = 2*25s + 3*10s = 80s (> old 60s lease, < 120s lease).
    h.setOnConfigRead(() => {
      h.offset.ms += 25_000;
    });
    h.setOnHostReply(() => {
      h.offset.ms += 10_000;
    });

    h.resetCounters();
    await h.f.runRecording(h.recordingId);
    assert.equal(h.sends().uploads, 1);
    assert.equal(h.timings[0]!.outcome, "progress");
    assert.ok(h.timings[0]!.elapsedMs >= 70_000);
    assert.ok(h.timings[0]!.leaseHeadroomMs > 40_000);

    h.resetCounters();
    await h.f.runRecording(h.recordingId);
    assert.equal(h.sends().identifies, 1);
    assert.equal(h.timings[0]!.outcome, "ready");
    assert.ok(h.timings[0]!.elapsedMs >= 80_000);
    assert.ok(h.timings[0]!.leaseHeadroomMs > 35_000);
  } finally {
    await h.f.dispose();
  }

  // Exceeding the 120s lease fails closed before commit with zero provider requests.
  const expired = await httpHarness();
  try {
    expired.setOnConfigRead(() => {
      expired.offset.ms += 65_000;
    });
    expired.resetCounters();
    await expired.f.runRecording(expired.recordingId);
    assert.equal(expired.sends().uploads, 0);
    const [rec] = await rows(expired.f.db, "shared_recognition_recordings");
    assert.equal(rec!.state, "pending");
    const journalRows = (await rows(expired.f.db, "shared_recognition_events")).filter(
      (e) => e.kind === "upload_unknown",
    );
    assert.equal(journalRows.length, 0);
    assert.equal(expired.timings[0]!.outcome, "error");
    assert.equal(expired.timings[0]!.code, "recognition_claim_lost");
    assert.ok(expired.timings[0]!.leaseHeadroomMs <= 0);
  } finally {
    await expired.f.dispose();
  }
});

test("rejected opening configuration read is counted and timed in finally with zero paid sends (HTTP canonicalCommunityClient)", async () => {
  const h = await httpHarness();
  try {
    h.resetCounters();
    h.setOnConfigRead(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      throw new CommunityError("recognition_admission_unattached", 503);
    });

    await h.f.runRecording(h.recordingId);
    assert.equal(h.configReads, 1);
    assert.equal(h.sends().uploads, 0);
    assert.equal(h.sends().identifies, 0);
    const [rec] = await rows(h.f.db, "shared_recognition_recordings");
    assert.equal(rec!.state, "pending");
    const journalRows = (await rows(h.f.db, "shared_recognition_events")).filter(
      (e) => e.kind === "upload_unknown",
    );
    assert.equal(journalRows.length, 0);
    assert.equal(h.timings.length, 1);
    const timing = h.timings[0]!;
    assertAllowlistedTiming(timing);
    assert.equal(timing.outcome, "error");
    assert.equal(timing.code, "recognition_admission_unattached");
    assert.equal(timing.configReads, 1);
    assert.ok(timing.configReadMs >= 15, `expected timed rejected opening read, got ${timing.configReadMs}ms`);
  } finally {
    await h.f.dispose();
  }
});

test("localCanonicalCommunity counts and times rejected opening and final configuration reads in finally with zero paid sends", async () => {
  const timings: RecognitionEnrollmentTimingEvent[] = [];
  const f = await reservationFixture({
    timingDiagnostics: (e) => {
      timings.push(e);
    },
  });
  try {
    const song = await submit(f);
    await song.app.deliver(song.jobId);
    const [reservation] = await rows(f.db, "shared_recognition_reservations");
    await f.runShared(String(reservation!.reservation_id));
    const [recording] = await rows(f.db, "shared_recognition_recordings");
    assert.equal(recording?.state, "pending");
    const recordingId = String(recording!.recording_id);
    const baseUploads = f.counts.uploads;
    const baseIdentifies = f.counts.identifies;
    const communityId = song.app.f.configuration.communityId;
    const originalPorts = f.communities.get(communityId)!;

    // 1. Rejected opening configuration read on localCanonicalCommunity.
    timings.length = 0;
    f.communities.set(communityId, {
      ...originalPorts,
      currentConfiguration: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        throw new CommunityError("canonical_community_unavailable", 503);
      },
    });
    await f.runRecording(recordingId);
    assert.equal(f.counts.uploads, baseUploads);
    assert.equal(f.counts.identifies, baseIdentifies);
    assert.equal(timings.length, 1);
    assertAllowlistedTiming(timings[0]!);
    assert.equal(timings[0]!.outcome, "error");
    assert.equal(timings[0]!.code, "canonical_community_unavailable");
    assert.equal(timings[0]!.configReads, 1);
    assert.ok(timings[0]!.configReadMs >= 15);

    // 2. Rejected final verifyFreshAuthority() read on localCanonicalCommunity.
    timings.length = 0;
    let configCalls = 0;
    f.communities.set(communityId, {
      ...originalPorts,
      currentConfiguration: async () => {
        configCalls++;
        if (configCalls === 2) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          throw new CommunityError("recognition_admission_unattached", 503);
        }
        return originalPorts.currentConfiguration();
      },
    });
    await f.runRecording(recordingId);
    assert.equal(configCalls, 2);
    assert.equal(f.counts.uploads, baseUploads);
    assert.equal(f.counts.identifies, baseIdentifies);
    const journalRows = (await rows(f.db, "shared_recognition_events")).filter(
      (e) => e.kind === "upload_unknown",
    );
    assert.equal(journalRows.length, 0);
    assert.equal(timings.length, 1);
    assertAllowlistedTiming(timings[0]!);
    assert.equal(timings[0]!.outcome, "error");
    assert.equal(timings[0]!.code, "recognition_admission_unattached");
    assert.equal(timings[0]!.configReads, 2);
    assert.ok(timings[0]!.configReadMs >= 15);
    assert.ok(timings[0]!.stages.freshAuthorityMs >= 15);
  } finally {
    await f.dispose();
  }
});

for (const effect of ["upload", "verify"] as const) for (const what of ["owner record", "intent"] as const) {
  test(`${effect}: an ${what} replaced after the last answer before the owner check stops the paid request`, async () => {
    const h = await httpHarness();
    try {
      if (effect === "verify") {
        await h.f.runRecording(h.recordingId);
        assert.equal(h.sends().uploads, 1);
      }
      h.resetCounters();
      const last = effect === "upload" ? "audio" : "authorize";
      let replaced = false;
      h.setOnHostReply(async (action) => {
        if (action !== last || replaced) return;
        replaced = true;
        if (what === "owner record") return h.replaceOwnerRecord();
        // The sealed audio is part of the intent.
        const [reservation] = await rows(h.f.db, "shared_recognition_reservations");
        const intent = JSON.parse(String(reservation!.intent_json)), media = h.f.apps[0]!.f.community.media;
        const changed = new Uint8Array(await (await media.get(intent.audioObjectKey))!.arrayBuffer());
        changed[4] = 99;
        await media.put(intent.audioObjectKey, changed, { customMetadata: { sha256: intent.audioSha256 } });
      });
      await h.f.runRecording(h.recordingId);
      assert.equal(replaced, true);
      assert.deepEqual(h.hostActions, effect === "upload" ? ["audio", "read"] : ["audio", "authorize", "read"]);
      assert.equal(effect === "upload" ? h.sends().uploads : h.sends().identifies, 0);
      const [recording] = await rows(h.f.db, "shared_recognition_recordings");
      assert.equal(recording!.state, effect === "upload" ? "pending" : "processing");
      const unknown = effect === "upload" ? "upload_unknown" : "verification_unknown";
      assert.equal((await rows(h.f.db, "shared_recognition_events")).filter((e) => e.kind === unknown).length, 0);
      assert.equal(h.timings[0]!.outcome, "error");
    } finally {
      await h.f.dispose();
    }
  });
}
