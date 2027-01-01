// Attempt-scoped reservation HTTP & queue configuration reuse, allowlisted
// per-stage timing, pre-write/post-sign fences, soft request budget, WAN
// latency qualification, and abort-after-write idempotence over the real
// canonicalCommunityClient <-> communityCanonicalFetch HTTP boundary.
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
import { canonical, CommunityError, hashJson, hashText, publicId } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { requireAuthorizedOwner } from "../packages/community/owner-authorization.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import { requireOwnerGrantScope } from "../packages/release/owner-release.ts";
import { signRecognitionRequest, type RecognitionAction } from "../packages/recognition/authorization.ts";
import { recognitionCommunityClient } from "../services/shared-recognition-configuration.ts";
import type { RecognitionReservationTimingEvent } from "../packages/recognition/failure-diagnostics.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import { verifyReservation } from "../packages/recognition/reservation-receipt.ts";
import { reservationId } from "../packages/recognition/intent.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { RESERVATION_REQUEST_BUDGET_MS } from "../services/shared-recognition-reservations.ts";
import { ownerController } from "./fixtures/recognition-community.ts";
import { reservationFixture, reservationSigner } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";

const TIMING_FIELDS = new Set([
  "event",
  "action",
  "reservationId",
  "outcome",
  "status",
  "elapsedMs",
  "configReads",
  "configReadMs",
  "hostCalls",
  "hostCallMs",
  "stages",
  "code",
]);
const STAGE_FIELDS = new Set([
  "authMs",
  "intentMs",
  "verifyMs",
  "preWriteMs",
  "writeMs",
  "signMs",
  "fenceMs",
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

function assertAllowlistedReservationTiming(event: RecognitionReservationTimingEvent) {
  assert.equal(event.event, "recognition_reservation_timing");
  for (const key of Object.keys(event))
    assert.ok(TIMING_FIELDS.has(key), `unexpected timing field ${key}`);
  for (const key of Object.keys(event.stages))
    assert.ok(STAGE_FIELDS.has(key), `unexpected stage field ${key}`);
  if (event.reservationId !== undefined)
    assert.match(event.reservationId, /^0x[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0);
  const line = JSON.stringify(event);
  for (const needle of PRIVATE)
    assert.ok(!line.includes(needle), `timing event leaked ${needle}`);
}

interface ReservationHttpHarness {
  f: Awaited<ReturnType<typeof reservationFixture>>;
  web2Config: Web2CommunityConfig;
  communityId: string;
  timings: RecognitionReservationTimingEvent[];
  offset: { ms: number; start?: number; gatewayMs?: number };
  configReads: number;
  admissionChecks: number;
  signatureValidations: number;
  hostActions: string[];
  invalid: { owner?: boolean; receipt?: boolean };
  setConfig(next: CommunityConfig): void;
  setOnConfigRead(hook?: (readIndex: number) => Promise<void> | void): void;
  setOnHostReply(hook?: (action: string, replyIndex: number) => Promise<void> | void): void;
  setOnOwnerVerify(hook?: () => Promise<void> | void): void;
  setOnChainWitness(hook?: () => Promise<void> | void): void;
  setAdmitted(hook?: () => Promise<void> | void): void;
  resetCounters(): void;
  wire(jobId: string, action: RecognitionAction, posting?: unknown): Promise<unknown>;
  send(path: string, signed: unknown): Promise<Response>;
}

/** Real canonicalCommunityClient over communityCanonicalFetch with live v2
 * owner signature verification and full uncached currentConfiguration() tracking. */
async function reservationHttpHarness(options?: {
  requestBudgetMs?: number;
  serviceDatabase?: (db: D1Database) => D1Database;
}): Promise<ReservationHttpHarness> {
  const timings: RecognitionReservationTimingEvent[] = [];
  const offset: ReservationHttpHarness["offset"] = { ms: 0 };
  const f = await reservationFixture({
    serviceNow: () => (offset.start ?? Date.now()) + offset.ms,
    reservationTimingDiagnostics: (e) => {
      timings.push(e);
    },
    reservationRequestBudgetMs: options?.requestBudgetMs,
    serviceDatabase: options?.serviceDatabase,
  });
  try {
    const app = f.apps[0]!;
    const baseConfig = app.f.configuration;
    const web2Config: Web2CommunityConfig = {
      schema: "pirate.community-config/4",
      chainId: 6343,
      directory: baseConfig.directory,
      communityId: baseConfig.communityId,
      communityKey: hashText("fixture-web2-reservation-key"),
      installationId: hashText("fixture-web2-reservation-installation"),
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
    let onOwnerVerify: (() => Promise<void> | void) | undefined;
    let onChainWitness: (() => Promise<void> | void) | undefined;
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

    const admitted = async () => {
      admissionChecks++;
      await admittedHook?.();
    };
    const currentConfiguration = async () => {
      const idx = ++configReads;
      await admitted();
      await onConfigRead?.(idx);
      const snapshot = structuredClone(currentConfig);
      await admitted();
      return snapshot;
    };
    const safeBlockHash = hashText("safe-block-hash-reservation-reuse");
    const basePostsClient = app.f.posts.client as unknown as Record<string, unknown>;
    const invalid: ReservationHttpHarness["invalid"] = {};
    const verificationClient = {
      ...basePostsClient,
      getChainId: async () => 6343,
      getTransactionReceipt: async (params: unknown) => {
        await onChainWitness?.();
        if (invalid.receipt) return { status: "reverted" };
        return (basePostsClient.getTransactionReceipt as (p: unknown) => Promise<unknown>)(params);
      },
      getBlock: async (params: { blockTag?: string; blockNumber?: bigint }) => {
        if (params.blockTag === "safe" || params.blockNumber === 101n) {
          return {
            number: 101n,
            hash: safeBlockHash,
            timestamp: BigInt(Math.floor((Date.now() + offset.ms) / 1000) - 5),
          };
        }
        return (basePostsClient.getBlock as (p: { blockNumber: bigint }) => Promise<unknown>)(
          params as { blockNumber: bigint },
        );
      },
      call: async (parameters: { data?: `0x${string}` }) => {
        signatureValidations++;
        await onOwnerVerify?.();
        return {
          data: !invalid.owner && parameters.data === expectedValidatorCall ? "0x01" : "0x00",
        };
      },
    } as unknown as PublicClient;

    const hostOwnerVerification = {
      client: {
        ...basePostsClient,
        getChainId: async () => 6343,
        getBlock: async (params: { blockTag?: string; blockNumber?: bigint }) => {
          if (params.blockTag === "safe" || params.blockNumber === 101n) {
            return {
              number: 101n,
              hash: safeBlockHash,
              timestamp: BigInt(Math.floor((Date.now() + offset.ms) / 1000) - 5),
            };
          }
          return (basePostsClient.getBlock as (p: { blockNumber: bigint }) => Promise<unknown>)(
            params as { blockNumber: bigint },
          );
        },
        call: async (parameters: { data?: `0x${string}` }) => ({
          data: parameters.data === expectedValidatorCall ? "0x01" : "0x00",
        }),
      } as unknown as PublicClient,
      currentConfiguration: async () => structuredClone(web2Config),
      now: () => Math.floor((Date.now() + offset.ms) / 1000),
      maxSafeBlockAgeSeconds: 120n,
    };

    app.f.changeConfiguration(web2Config as unknown as typeof app.f.configuration);
    app.f.managed.config.currentConfiguration = (async () =>
      structuredClone(web2Config)) as unknown as typeof app.f.managed.config.currentConfiguration;
    const oldPairing = app.f.managed.config.pairings[0]!;
    app.f.managed.config.pairings[0] = {
      schema: "pirate.managed-pairing/2",
      chainId: 6343,
      communityKey: web2Config.communityKey,
      installationId: web2Config.installationId,
      communityId: web2Config.communityId,
      directory: web2Config.directory,
      controller: web2Config.controller,
      communityOrigin: web2Config.app.origin,
      serviceOrigin: oldPairing.serviceOrigin,
      enabled: true,
      budgetPeriod: oldPairing.budgetPeriod,
      requestCap: oldPairing.requestCap,
    };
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
      ownerAuthorization: async () => ownerAuthV2,
      ownerVerification: hostOwnerVerification,
    };

    const client = recognitionCommunityClient({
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
        ipfs: async request => {
          if (offset.gatewayMs) {
            offset.ms += offset.gatewayMs;
            offset.gatewayMs = 0;
            throw new Error("simulated gateway timeout");
          }
          return app.f.managed.service.pinTransport(request);
        },
      },
    });

    f.communityOverrides.set(web2Config.communityId, client);
    f.restart();

    const wire = async (jobId: string, action: RecognitionAction, posting?: unknown) => {
      const now = Math.floor(((offset.start ?? Date.now()) + offset.ms) / 1000);
      return signRecognitionRequest(
        app.f.ports.managed.publisher,
        {
          namespace: f.profile.namespace as `0x${string}`,
          profileSha256: f.profile.sha256 as `0x${string}`,
          communityId: web2Config.communityId,
          communityOrigin: web2Config.app.origin,
          serviceOrigin: f.profile.origin,
          configurationRevision: web2Config.configurationRevision,
          action,
          nonce: publicId(),
          issuedAt: now,
          expiresAt: now + 120,
        },
        { jobId, ...(posting !== undefined ? { posting } : {}) },
      );
    };
    const send = (path: string, signed: unknown) =>
      f.fetch(
        new Request(f.profile.origin + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(signed),
        }),
      );

    return {
      f,
      web2Config,
      communityId: web2Config.communityId,
      timings,
      offset,
      get configReads() {
        return configReads;
      },
      get admissionChecks() {
        return admissionChecks;
      },
      get signatureValidations() {
        return signatureValidations;
      },
      hostActions, invalid,
      setConfig(next) {
        currentConfig = structuredClone(next);
      },
      setOnConfigRead(hook) {
        onConfigRead = hook;
      },
      setOnHostReply(hook) {
        onHostReply = hook;
      },
      setOnOwnerVerify(hook) {
        onOwnerVerify = hook;
      },
      setOnChainWitness(hook) {
        onChainWitness = hook;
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
      },
      wire,
      send,
    };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}

test("attempt-scoped reservation HTTP & queue reuse cuts config reads across all routes with allowlisted timings and abort-after-write idempotence", async () => {
  const h = await reservationHttpHarness();
  try {
    const song = await submit(h.f);
    const id = reservationId(song.intent);

    // 1. Signed absence status before reserve: exactly 2 uncached config reads (opening + receipt fence).
    h.resetCounters();
    const absentResp = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
    assert.equal(absentResp.status, 200, await absentResp.clone().text());
    const absentBody = (await absentResp.json()) as { receipt: { payload: { purpose: string; state: string } } };
    assert.equal(absentBody.receipt.payload.purpose, "reservation_absent");
    assert.equal(absentBody.receipt.payload.state, "absent");
    assert.equal(h.configReads, 2);
    assert.equal(h.admissionChecks, 4);
    assert.ok(h.signatureValidations > 0);
    assert.deepEqual(h.hostActions, ["read", "read"]);
    assert.equal(h.timings.length, 1);
    assertAllowlistedReservationTiming(h.timings[0]!);
    assert.equal(h.timings[0]!.action, "intent_status");
    assert.equal(h.timings[0]!.outcome, "ok");
    assert.equal(h.timings[0]!.configReads, 2);
    assert.equal(h.timings[0]!.hostCalls, 2);

    // 2. Reserve + abort-after-write retry idempotence: 2 config reads, 1 host read, single row. "Not yet" is not proved again.
    h.resetCounters();
    const reserveResp = await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"));
    assert.equal(reserveResp.status, 202, await reserveResp.clone().text());
    assert.equal(h.configReads, 2);
    assert.equal(h.admissionChecks, 4);
    assert.deepEqual(h.hostActions, ["read"]);
    assertAllowlistedReservationTiming(h.timings[0]!);
    assert.equal(h.timings[0]!.action, "intent_reserve");
    assert.equal(h.timings[0]!.configReads, 2);

    // Simulated host abort after Worker persisted queued reservation: retry with fresh nonce is idempotent.
    h.resetCounters();
    const reserveRetry = await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"));
    assert.equal(reserveRetry.status, 202, await reserveRetry.clone().text());
    assert.equal((await rows(h.f.db, "shared_recognition_reservations")).length, 1);

    // 3. Queue run for original identification: opening + pre-sample/pre-dispatch + disposition = 4 config reads (down from 25!). A new recording cannot be ready yet.
    h.resetCounters();
    const beforeIdentifies = h.f.counts.identifies;
    await h.f.runShared(id);
    assert.equal(h.f.counts.identifies, beforeIdentifies + 1);
    assert.equal(h.configReads, 4);
    assert.equal(h.admissionChecks, 8);
    // The authorization proves the intent at the host, so nothing asks for it just before.
    assert.deepEqual(h.hostActions, ["read", "audio", "authorize", "read", "read"]);

    // A run with nothing left to look up asks once, right before it may record "ready".
    h.resetCounters();
    await h.f.runShared(id);
    assert.equal(h.f.counts.identifies, beforeIdentifies + 1);
    assert.equal(h.configReads, 2);
    assert.deepEqual(h.hostActions, ["read"]);

    // Finish recording enrollment (upload + verify) to reach ready.
    const [recording] = await rows(h.f.db, "shared_recognition_recordings");
    assert.ok(recording);
    await h.f.runRecording(String(recording.recording_id));
    await h.f.runRecording(String(recording.recording_id));

    // 4. First ready status: exactly 2 uncached config reads (opening + receipt fence), 2 host reads (down from 14!). It is the one that records "ready".
    h.resetCounters();
    const readyResp = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
    assert.equal(readyResp.status, 200, await readyResp.clone().text());
    const readyBody = (await readyResp.json()) as { receipt: { payload: { state: string; recordingState: string } } };
    assert.equal(readyBody.receipt.payload.state, "ready");
    assert.equal(readyBody.receipt.payload.recordingState, "ready");
    assert.equal(h.configReads, 2);
    assert.equal(h.admissionChecks, 4);
    assert.deepEqual(h.hostActions, ["read", "read"]);
    assertAllowlistedReservationTiming(h.timings[0]!);
    assert.equal(h.timings[0]!.configReads, 2);
    assert.equal(h.timings[0]!.hostCalls, 2);

    // Every later one asks the host once, in the receipt fence.
    h.resetCounters();
    const readyAgain = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
    assert.equal(readyAgain.status, 200, await readyAgain.clone().text());
    assert.equal(h.configReads, 2);
    assert.equal(h.admissionChecks, 4);
    assert.deepEqual(h.hostActions, ["read"]);
    assert.equal(h.timings[0]!.hostCalls, 1);

    // Drive community job up to prepared posting (before bind completes on host).
    const app = h.f.apps[0]!;
    h.f.flags.loseBindAck = true;
    for (let i = 0; i < 20; i++) {
      await app.deliver(song.jobId);
      const ob = await catalogObligation(app.f.community.db, song.jobId);
      if (ob.posting_json) break;
    }
    const obligation = await catalogObligation(app.f.community.db, song.jobId);
    assert.ok(obligation.posting_json, `expected prepared posting on community obligation; job=${JSON.stringify(await loadJob(app.f.community.db, song.jobId))}`);
    const posting = JSON.parse(obligation.posting_json);

    // 5. Bind (idempotent retry after lost bind ack): opening + pre-write(Ipre+Cpre) + post-sign(I1+C1) = 3 config reads (down from 21!).
    h.resetCounters();
    const bindResp = await h.send("/v1/reservations/bind", await h.wire(song.jobId, "intent_bind", posting));
    assert.equal(bindResp.status, 200, await bindResp.clone().text());
    assert.equal(h.configReads, 3);
    assert.equal(h.admissionChecks, 6);
    assert.deepEqual(h.hostActions, ["posting", "read", "read"]);
    assertAllowlistedReservationTiming(h.timings[0]!);
    assert.equal(h.timings[0]!.action, "intent_bind");
    assert.equal(h.timings[0]!.configReads, 3);
    assert.equal(h.timings[0]!.hostCalls, 3);

    // Broadcast & mine on-chain publication, stopping right before catalog_confirm sends commit.
    for (let i = 0; i < 8; i++) {
      await app.deliver(song.jobId);
      if (app.f.posts.broadcasts() === 1) break;
    }
    assert.equal(app.f.posts.broadcasts(), 1);
    app.f.posts.mine();
    // Let community confirm chain receipt locally without letting commit succeed on Worker yet.
    const originalFetch = h.f.apps[0]!.f.ports.catalog!.transport;
    h.f.apps[0]!.f.ports.catalog!.transport = async (req) => {
      if (new URL(req.url).pathname === "/v1/reservations/commit")
        return Response.json({ error: "simulated_pause_before_commit" }, { status: 503 });
      return originalFetch!(req);
    };
    for (let i = 0; i < 4; i++) {
      await app.deliver(song.jobId);
      const job = await loadJob(app.f.community.db, song.jobId);
      if (job.phase === "catalog_confirm") break;
    }
    h.f.apps[0]!.f.ports.catalog!.transport = originalFetch;
    assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "committing");

    // 6. Fresh commit (committing -> committed): skips redundant 2nd verifyPublication, 3 config reads (down from 36!).
    h.resetCounters();
    const commitResp = await h.send("/v1/reservations/commit", await h.wire(song.jobId, "intent_commit", posting));
    assert.equal(commitResp.status, 200, await commitResp.clone().text());
    const commitBody = (await commitResp.json()) as { receipt: { payload: { state: string } } };
    assert.equal(commitBody.receipt.payload.state, "committed");
    assert.equal(h.configReads, 3);
    assert.equal(h.admissionChecks, 6);
    assert.deepEqual(h.hostActions, ["publication", "read", "read"]);
    assertAllowlistedReservationTiming(h.timings[0]!);
    assert.equal(h.timings[0]!.action, "intent_commit");
    assert.equal(h.timings[0]!.configReads, 3);
    assert.equal(h.timings[0]!.hostCalls, 3);

    // 7. Abort-after-write commit replay (already committed): idempotent 200, single publication row, AND retains post-sign verifyPublication.
    h.resetCounters();
    const commitReplay = await h.send("/v1/reservations/commit", await h.wire(song.jobId, "intent_commit", posting));
    assert.equal(commitReplay.status, 200, await commitReplay.clone().text());
    assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 1);
    assert.equal(h.configReads, 3);
    assert.deepEqual(h.hostActions, ["read", "posting", "publication", "read", "publication", "read"]);

    // 8. Committed status: opening + post-sign verifyPublication + I1 + C1 = 2 config reads (down from 19!).
    h.resetCounters();
    const committedStatus = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
    assert.equal(committedStatus.status, 200, await committedStatus.clone().text());
    assert.equal(h.configReads, 2);
    assert.equal(h.admissionChecks, 4);
    assert.deepEqual(h.hostActions, ["publication", "read"]);
    assertAllowlistedReservationTiming(h.timings[0]!);
    assert.equal(h.timings[0]!.configReads, 2);
    assert.equal(h.timings[0]!.hostCalls, 2);
  } finally {
    await h.f.dispose();
  }
});

test("pre-write authority and admission fences refuse reserve, bind, and commit before mutating D1", async () => {
  // Case A: intent_reserve refuses before insert/wake when authority changes after opening host read
  {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f);
      h.resetCounters();
      h.f.wakes.length = 0;
      h.setOnHostReply((action) => {
        if (action === "read") {
          h.setConfig({
            ...h.web2Config,
            configurationRevision: h.web2Config.configurationRevision + 1,
          });
        }
      });
      const resp = await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"));
      assert.equal(resp.status, 403);
      assert.equal(h.configReads, 2);
      assert.equal((await rows(h.f.db, "shared_recognition_reservations")).length, 0);
      assert.equal(h.f.wakes.length, 0);
    } finally {
      await h.f.dispose();
    }
  }

  // Case B: intent_bind refuses before binding when authority changes after posting verification
  {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f);
      const id = reservationId(song.intent);
      assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
      await h.f.runShared(id);
      const [rec] = await rows(h.f.db, "shared_recognition_recordings");
      await h.f.runRecording(String(rec!.recording_id));
      await h.f.runRecording(String(rec!.recording_id));
      // Drive host until posting is prepared locally without letting bind land on Worker.
      const app = h.f.apps[0]!;
      const orig = app.f.ports.catalog!.transport;
      app.f.ports.catalog!.transport = async (req) => {
        if (new URL(req.url).pathname === "/v1/reservations/bind")
          return Response.json({ error: "simulated_pause_before_bind" }, { status: 503 });
        return orig!(req);
      };
      for (let i = 0; i < 20; i++) {
        await app.deliver(song.jobId);
        const ob = await catalogObligation(app.f.community.db, song.jobId);
        if (ob.posting_json) break;
      }
      app.f.ports.catalog!.transport = orig;
      const bindOb = await catalogObligation(app.f.community.db, song.jobId);
      assert.ok(bindOb.posting_json, `expected prepared posting before bind fence; job=${JSON.stringify(await loadJob(app.f.community.db, song.jobId))}`);
      const posting = JSON.parse(bindOb.posting_json);
      assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "ready");
      h.resetCounters();
      const premature = await h.send("/v1/reservations/commit", await h.wire(song.jobId, "intent_commit", posting));
      assert.ok(!premature.ok);
      assert.equal(h.hostActions[0], "read");

      h.resetCounters();
      h.setOnHostReply((action) => {
        if (action === "posting") {
          h.setConfig({
            ...h.web2Config,
            configurationRevision: h.web2Config.configurationRevision + 1,
          });
        }
      });
      const resp = await h.send("/v1/reservations/bind", await h.wire(song.jobId, "intent_bind", posting));
      assert.equal(resp.status, 403);
      assert.equal(h.configReads, 2);
      const [after] = await rows(h.f.db, "shared_recognition_reservations");
      assert.equal(after!.state, "ready");
      assert.equal(after!.posting_json, null);
    } finally {
      await h.f.dispose();
    }
  }

  // Case C: intent_commit refuses before promote when admission revokes after publication verification
  {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f);
      const id = reservationId(song.intent);
      assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
      await h.f.runShared(id);
      const [rec] = await rows(h.f.db, "shared_recognition_recordings");
      await h.f.runRecording(String(rec!.recording_id));
      await h.f.runRecording(String(rec!.recording_id));
      const app = h.f.apps[0]!;
      const orig = app.f.ports.catalog!.transport;
      app.f.ports.catalog!.transport = async (req) => {
        if (new URL(req.url).pathname === "/v1/reservations/commit")
          return Response.json({ error: "simulated_pause_before_commit" }, { status: 503 });
        return orig!(req);
      };
      for (let i = 0; i < 24; i++) {
        app.f.posts.mine();
        await app.deliver(song.jobId);
        const job = await loadJob(app.f.community.db, song.jobId);
        if (job.phase === "catalog_confirm") break;
      }
      app.f.ports.catalog!.transport = orig;
      const commitOb = await catalogObligation(app.f.community.db, song.jobId);
      assert.ok(commitOb.posting_json, `expected prepared posting before commit fence; job=${JSON.stringify(await loadJob(app.f.community.db, song.jobId))}`);
      const posting = JSON.parse(commitOb.posting_json);
      assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "committing");

      h.resetCounters();
      h.setOnHostReply((action) => {
        if (action === "publication") {
          h.setAdmitted(async () => {
            throw new CommunityError("recognition_admission_unattached", 503);
          });
        }
      });
      const resp = await h.send("/v1/reservations/commit", await h.wire(song.jobId, "intent_commit", posting));
      assert.equal(resp.status, 503);
      assert.equal(h.configReads, 2);
      const [after] = await rows(h.f.db, "shared_recognition_reservations");
      assert.equal(after!.state, "committing");
      assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 0);
    } finally {
      await h.f.dispose();
    }
  }
});

test("post-sign receipt fence rejects authority change, admission revocation, and private media tampering on HTTP status", async () => {
  // Case A: authority change during async signing on absent status
  {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f);
      h.resetCounters();
      h.f.beforeSign(async () => {
        h.setConfig({
          ...h.web2Config,
          configurationRevision: h.web2Config.configurationRevision + 1,
        });
      });
      const resp = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
      assert.equal(resp.status, 403);
      const body = (await resp.json()) as { receipt?: unknown };
      assert.equal(body.receipt, undefined);
      assert.equal(h.configReads, 2);
    } finally {
      await h.f.dispose();
    }
  }

  // Case B: admission revocation during async signing on ready status
  {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f);
      const id = reservationId(song.intent);
      assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
      await h.f.runShared(id);
      const [recording] = await rows(h.f.db, "shared_recognition_recordings");
      await h.f.runRecording(String(recording!.recording_id));
      await h.f.runRecording(String(recording!.recording_id));

      h.resetCounters();
      h.f.beforeSign(async () => {
        h.setAdmitted(async () => {
          throw new CommunityError("recognition_admission_unattached", 503);
        });
      });
      const resp = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
      assert.equal(resp.status, 503);
      const body = (await resp.json()) as { error?: string; receipt?: unknown };
      assert.equal(body.error, "recognition_admission_unattached");
      assert.equal(body.receipt, undefined);
      assert.equal(h.configReads, 2);
    } finally {
      await h.f.dispose();
    }
  }

  // Case C: sealed private media mutated on host during async signing on ready status
  {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f);
      const id = reservationId(song.intent);
      assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
      await h.f.runShared(id);
      const [recording] = await rows(h.f.db, "shared_recognition_recordings");
      await h.f.runRecording(String(recording!.recording_id));
      await h.f.runRecording(String(recording!.recording_id));

      h.resetCounters();
      h.f.beforeSign(async () => {
        const tampered = new Uint8Array(song.audio);
        tampered[4] = 99;
        await song.app.f.community.media.put(song.intent.audioObjectKey, tampered, {
          customMetadata: { sha256: song.intent.audioSha256 },
        });
      });
      const resp = await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"));
      assert.notEqual(resp.status, 200);
      const body = (await resp.json()) as { receipt?: unknown };
      assert.equal(body.receipt, undefined);
    } finally {
      await h.f.dispose();
    }
  }
});

test("queue runShared pre-dispatch authority change refuses before journaling or calling provider identify", async () => {
  const h = await reservationHttpHarness();
  try {
    const song = await submit(h.f);
    const id = reservationId(song.intent);
    assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);

    h.resetCounters();
    const beforeIdentifies = h.f.counts.identifies;
    h.setOnHostReply((action) => {
      if (action === "authorize") {
        h.setConfig({
          ...h.web2Config,
          configurationRevision: h.web2Config.configurationRevision + 1,
        });
      }
    });
    await h.f.runShared(id);
    assert.equal(h.f.counts.identifies, beforeIdentifies);
    assert.equal(h.configReads, 3);
    assert.equal((await rows(h.f.db, "shared_recognition_original_calls")).length, 0);
    const [res] = await rows(h.f.db, "shared_recognition_reservations");
    assert.equal(res!.state, "queued");
  } finally {
    await h.f.dispose();
  }
});

test("soft request deadline refuses 503 before D1 write begins and never aborts after write has started", async () => {
  // Pre-write budget exhaustion returns 503 with zero D1 writes.
  {
    const h = await reservationHttpHarness({ requestBudgetMs: RESERVATION_REQUEST_BUDGET_MS });
    try {
      const song = await submit(h.f);
      h.resetCounters();
      h.setOnHostReply((action) => {
        if (action === "read") h.offset.ms += RESERVATION_REQUEST_BUDGET_MS;
      });
      const resp = await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"));
      assert.equal(resp.status, 503);
      assert.deepEqual(await resp.json(), { error: "recognition_request_deadline_exceeded" });
      assert.equal((await rows(h.f.db, "shared_recognition_reservations")).length, 0);
      assertAllowlistedReservationTiming(h.timings[0]!);
      assert.equal(h.timings[0]!.code, "recognition_request_deadline_exceeded");
    } finally {
      await h.f.dispose();
    }
  }

  // Post-write elapsed time past soft budget does not abort the final fence or receipt.
  {
    const h = await reservationHttpHarness({ requestBudgetMs: RESERVATION_REQUEST_BUDGET_MS });
    try {
      const song = await submit(h.f);
      h.resetCounters();
      h.f.beforeSign(async () => {
        h.offset.ms += RESERVATION_REQUEST_BUDGET_MS + 1000;
      });
      const resp = await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"));
      assert.equal(resp.status, 202, await resp.clone().text());
      assert.equal((await rows(h.f.db, "shared_recognition_reservations")).length, 1);
    } finally {
      await h.f.dispose();
    }
  }
});

async function boundSong(h: ReservationHttpHarness) {
  const song = await submit(h.f);
  const catalog = song.app.f.ports.catalog!, send = catalog.transport!;
  catalog.transport = request => new URL(request.url).pathname.endsWith("/commit")
    ? Promise.resolve(new Response(null, { status: 503 })) : send(request);
  try {
    for (let i = 0; i < 24; i++)
      if ((await drive(h.f, song.jobId, 0, 1)).phase === "catalog_confirm") break;
  } finally { catalog.transport = send; }
  const [row] = await rows(h.f.db, "shared_recognition_reservations");
  assert.equal(row!.state, "committing");
  const posting = JSON.parse(String(row!.posting_json));
  const commit = async (claim = posting) =>
    h.send("/v1/reservations/commit", await h.wire(song.jobId, "intent_commit", claim));
  h.resetCounters();
  return { song, posting, commit };
}

// Freeze only the service budget clock. Charge the measured question and
// configuration costs plus estimates for each independent owner and chain read.
for (const profile of [
  { name: "median", config: 755, question: 5100, publication: 5600, owner: 184, chain: 356 },
  { name: "slow", config: 1171, question: 7300, publication: 7700, owner: 282, chain: 534 },
]) test(`bound commit fits the default write budget at ${profile.name} site timings`, async t => {
  const h = await reservationHttpHarness();
  try {
    const { song, commit } = await boundSong(h);
    const run = async (gatewayMs: number) => {
      h.resetCounters();
      h.offset.start = Date.now();
      h.offset.ms = 0;
      h.offset.gatewayMs = gatewayMs;
      let lastCheck = 0;
      h.setOnConfigRead(index => {
        if (index === 2) lastCheck = h.offset.ms;
        h.offset.ms += profile.config;
      });
      h.setOnHostReply(action => { h.offset.ms += action === "publication" ? profile.publication : profile.question; });
      h.setOnOwnerVerify(() => { h.offset.ms += profile.owner; });
      h.setOnChainWitness(() => { h.offset.ms += profile.chain; });
      const response = await commit();
      t.diagnostic(JSON.stringify({ gatewayMs, lastCheck, elapsed: h.offset.ms, actions: h.hostActions, status: response.status }));
      return { response, lastCheck };
    };
    const refused = await run(10_000);
    assert.equal(refused.response.status, 503);
    assert.deepEqual(await refused.response.json(), { error: "recognition_request_deadline_exceeded" });
    assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "committing");
    assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 0);
    const { response, lastCheck } = await run(2000);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(h.hostActions, ["publication", "read", "read"]);
    assert.equal(h.configReads, 3);
    assert.equal(lastCheck, profile.config + profile.publication + profile.question + 3 * profile.owner + profile.chain + 2000);
    assert.ok(lastCheck < 20_000 && h.offset.ms < 30_000);
    assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 1);
    assert.equal(song.app.f.posts.broadcasts(), 1);
  } finally { await h.f.dispose(); }
});

test("only the exact bound posting on a ready recording can start with publication", async t => {
  const h = await reservationHttpHarness();
  try {
    const { commit, posting, song } = await boundSong(h);
    const refused = async (claim = posting) => {
      h.resetCounters();
      const response = await commit(claim);
      assert.ok(!response.ok);
      assert.equal(h.hostActions[0], "read");
      assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 0);
    };
    const other = await h.send("/v1/reservations/commit", await h.wire("publication:" + publicId(), "intent_commit", posting));
    assert.ok(!other.ok);
    assert.equal(h.hostActions[0], "read");
    const { nonce, ...missing } = posting;
    for (const claim of [
      missing, { ...posting, extra: true }, { ...posting, nonce: nonce + 1 },
      { ...posting, transactionHash: "0x" + posting.transactionHash.slice(2).toUpperCase() },
    ]) await refused(claim);

    await h.f.db.prepare("UPDATE shared_recognition_recordings SET state='failed'").run();
    await refused();
    await h.f.db.prepare("UPDATE shared_recognition_recordings SET state='ready'").run();
    // An immutable row cannot be edited. Inject a conflicting storage read
    // instead and require a full live read and rejection against that row.
    for (const changed of [
      { ...song.intent, configurationRevision: song.intent.configurationRevision + 1 },
      { ...song.intent, inputHash: hashText("different input") },
    ]) {
      await assert.rejects(h.f.db.prepare("UPDATE shared_recognition_reservations SET intent_json=?")
        .bind(canonical(changed)).run(), /recognition_reservation_conflict/);
      const read = ReservationStore.prototype.snapshot;
      t.mock.method(ReservationStore.prototype, "snapshot", async function (this: ReservationStore, id: string, community: string) {
        const row = await read.call(this, id, community);
        return { ...row!, intent_json: canonical(changed), intent_sha256: hashJson(changed) };
      }, { times: 2 });
      await refused();
      assert.deepEqual(h.hostActions, ["read"]);
    }

    // An alternate attempt can supply all methods without guaranteeing that
    // its publication also proves the exact prepared posting.
    const base = h.f.communityOverrides.get(h.communityId)!;
    h.f.communityOverrides.set(h.communityId, { ...base, publicationVerifiesPosting: undefined });
    h.resetCounters();
    assert.equal((await commit()).status, 200);
    assert.deepEqual(h.hostActions, ["read", "posting", "publication", "read", "read"]);
  } finally { await h.f.dispose(); }
});

test("bound commit refuses changed ledger, owner, transaction, receipt and live intent before promotion", async t => {
  const h = await reservationHttpHarness();
  try {
    const { song, commit, posting } = await boundSong(h);
    const db = song.app.f.community.db;
    const refused = async () => {
      h.resetCounters();
      const response = await commit();
      assert.ok(!response.ok);
      assert.equal(h.hostActions[0], "publication");
      assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "committing");
      assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 0);
    };
    const changed = canonical({ ...posting, nonce: posting.nonce + 1 });
    await assert.rejects(db.prepare("UPDATE publication_catalog_obligations SET posting_json=? WHERE job_id=?")
      .bind(changed, song.jobId).run(), /catalog_obligation_identity_changed/);
    const operation = (await rows(db, "external_operations")).find(row => row.step === "publication")!;
    const requestHash = (hash: string) => db.prepare("UPDATE external_operations SET request_hash=? WHERE operation_id=?")
      .bind(hash, posting.operationId).run();
    await requestHash(hashText("different publication request"));
    await refused();
    await requestHash(posting.requestHash);
    const prepared = JSON.parse(String(operation.prepared_json));
    const update = (value: string) => db.prepare("UPDATE external_operations SET prepared_json=? WHERE operation_id=?")
      .bind(value, posting.operationId).run();
    prepared.replay.signedTransaction = "0x00";
    await update(canonical(prepared));
    await refused();
    await update(String(operation.prepared_json));
    h.invalid.owner = true;
    await refused();
    assert.ok(h.signatureValidations > 0);
    h.invalid.owner = false;
    let observed = false;
    h.setOnChainWitness(() => { observed = true; });
    h.invalid.receipt = true;
    await refused();
    assert.ok(observed);
    h.invalid.receipt = false;
    // Inject a conflicting primary read after the last live question.
    h.setOnHostReply(action => {
      if (action !== "read") return;
      const read = ReservationStore.prototype.snapshot;
      t.mock.method(ReservationStore.prototype, "snapshot", async function (this: ReservationStore, id: string, community: string) {
        return { ...await read.call(this, id, community), posting_json: changed };
      }, { times: 1 });
    });
    await refused();
    assert.deepEqual(h.hostActions, ["publication", "read"]);
    h.setOnHostReply(async action => { if (action === "publication") await changeIntent(song); });
    await refused();
    assert.deepEqual(h.hostActions, ["publication", "read"]);
  } finally { await h.f.dispose(); }
});

for (const moment of ["second snapshot", "pre-write fence"]) {
  test(`another commit won before the ${moment} so the receipt rechecks publication`, async t => {
    const h = await reservationHttpHarness();
    try {
      const { commit } = await boundSong(h);
      let winner = 0;
      const race = async () => {
        winner = (await commit()).status;
        h.resetCounters();
      };
      if (moment === "second snapshot") {
        const snapshot = ReservationStore.prototype.snapshot;
        t.mock.method(ReservationStore.prototype, "snapshot", async function (this: ReservationStore, id: string, community: string) {
          await race();
          return snapshot.call(this, id, community);
        }, { times: 1 });
      } else {
        h.setOnHostReply(async action => {
          if (action !== "publication") return;
          h.setOnHostReply();
          await race();
        });
      }
      const response = await commit();
      assert.equal(winner, 200);
      assert.equal(response.status, 200);
      assert.deepEqual(h.hostActions, moment === "second snapshot"
        ? ["read", "posting", "publication", "read", "publication", "read"]
        : ["read", "publication", "read"]);
      assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 1);
    } finally { await h.f.dispose(); }
  });
}

test("a future commit request, then a future receipt, recover by signed status without another broadcast", async () => {
  const h = await reservationHttpHarness();
  try {
    const { song, posting } = await boundSong(h);
    const catalog = song.app.f.ports.catalog!, db = song.app.f.community.db;
    const tick = Math.floor(Date.now() / 1000) * 1000;
    let site = tick + 1000;
    catalog.now = () => site;
    h.offset.start = tick;
    const requests = () => h.f.requests.filter(r => new URL(r.url).pathname.endsWith("/commit"));
    const uncertain = async () => {
      const job = await loadJob(db, song.jobId);
      assert.equal(job.phase, "uncertain");
      assert.equal(JSON.parse(job.progress_json).resumePhase, "catalog_confirm");
      assert.equal((await rows(db, "external_operations")).find(r => r.step === "catalog_confirm")!.status, "uncertain");
      assert.equal((await catalogObligation(db, song.jobId)).promotion_receipt_json, null);
    };

    // One signed second ahead at the site. The service cannot write.
    await song.app.deliver(song.jobId);
    const first = h.f.responses.at(-1)!;
    assert.equal(first.status, 403);
    assert.equal(JSON.parse(first.body).error, "recognition_request_expired");
    assert.equal(requests().length, 1);
    assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 0);
    await uncertain();

    // The clocks meet for signed status. Only the service advances during
    // the retry. Promotion stands but the client cannot use a future receipt.
    h.offset.start = site;
    const send = catalog.transport!, start = h.f.requests.length;
    catalog.transport = request => {
      if (new URL(request.url).pathname.endsWith("/commit")) h.offset.start = site + 1000;
      return send(request);
    };
    await song.app.deliver(song.jobId);
    assert.ok(h.f.requests[start]!.url.endsWith("/status"));
    assert.equal(requests().length, 2);
    const receipt = JSON.parse(h.f.responses.at(-1)!.body).receipt;
    assert.equal(receipt.payload.issuedAt, site / 1000 + 1);
    await uncertain();
    const expected = { state: "committed", postingSha256: hashJson(posting) };
    for (const at of [site / 1000, receipt.payload.expiresAt])
      await assert.rejects(verifyReservation(receipt, h.f.profile, expected, at), /recognition_reservation_scope_mismatch/);
    for (const at of [receipt.payload.issuedAt, receipt.payload.expiresAt - 1])
      await verifyReservation(receipt, h.f.profile, expected, at);
    site += 1000;
    assert.equal((await drive(h.f, song.jobId)).phase, "published");
    assert.equal(requests().length, 2);
    assert.equal(song.app.f.posts.broadcasts(), 1);
    assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 1);
    const saved = JSON.parse((await catalogObligation(db, song.jobId)).promotion_receipt_json!);
    assert.equal(saved.payload.purpose, "accepted_intent");

    // The signed request is still usable a second before expiry, never at it.
    const status = await h.wire(song.jobId, "intent_status");
    h.offset.start = site + 119_000;
    assert.equal((await h.send("/v1/reservations/status", status)).status, 200);
    h.offset.start += 1000;
    const expired = await h.send("/v1/reservations/status", status);
    assert.equal(expired.status, 403);
    assert.deepEqual(await expired.json(), { error: "recognition_request_expired" });
  } finally { await h.f.dispose(); }
});

for (const boundary of ["before", "after"] as const) {
  test(`the installed client's 30 s abort ${boundary} promotion recovers through signed status`, async t => {
    let fault: ReturnType<typeof journalFault> | undefined;
    let expire: (() => void) | undefined;
    const h = await reservationHttpHarness({ serviceDatabase(db) {
      fault ??= journalFault(db, sql => {
        if (!sql.includes("INSERT INTO shared_recognition_publications")) return false;
        expire?.();
        return true;
      }, boundary);
      return fault.database;
    } });
    try {
      const song = await submit(h.f), catalog = song.app.f.ports.catalog!, send = catalog.transport!;
      // Drive the installed client's own deadline at the database boundary.
      // The fault also stops the Worker, even if a disconnect would not.
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      let timer: AbortController | undefined;
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        if (ms !== 30_000) return timeout(ms);
        timer = new AbortController();
        return timer.signal;
      });
      let lost = false;
      catalog.transport = async request => {
        if (!new URL(request.url).pathname.endsWith("/commit") || lost) return send(request);
        const deadline = timer!;
        expire = () => deadline.abort(new DOMException("expired", "TimeoutError"));
        const response = await send(request);
        lost = request.signal.aborted;
        request.signal.throwIfAborted();
        return response;
      };
      for (let i = 0; i < 24 && !lost; i++) await drive(h.f, song.jobId, 0, 1);
      assert.ok(fault?.fired() && lost);
      const db = song.app.f.community.db;
      const confirm = (await rows(db, "external_operations")).find(row => row.step === "catalog_confirm")!;
      assert.equal(confirm.status, "uncertain");
      const before = await catalogObligation(db, song.jobId);
      const state = boundary === "before" ? "committing" : "committed";
      assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, state);
      assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, boundary === "before" ? 0 : 1);
      const start = h.f.requests.length;
      h.f.restart();
      assert.equal((await drive(h.f, song.jobId)).phase, "published");
      const next = h.f.requests[start]!;
      assert.ok(new URL(next.url).pathname.endsWith("/status"));
      const commits = h.f.requests.filter(r => new URL(r.url).pathname.endsWith("/commit"));
      assert.equal(commits.length, boundary === "before" ? 2 : 1);
      for (const request of commits) {
        const wire = await request.clone().json() as { body: { posting: unknown } };
        assert.equal(canonical(wire.body.posting), before.posting_json);
      }
      const after = await catalogObligation(db, song.jobId);
      assert.equal(after.state, "complete");
      const proofs = (await rows(db, "external_operation_reconciliations")).filter(row => row.operation_id === confirm.operation_id);
      assert.equal(proofs.length, boundary === "before" ? 1 : 0);
      const receipt = boundary === "before"
        ? JSON.parse(JSON.parse(String(proofs[0]!.proof_json)).absenceProof).receipt
        : JSON.parse(after.promotion_receipt_json!);
      await verifyReservation(receipt, h.f.profile, {
        state, purpose: "accepted_intent", requestSha256: hashJson(await next.clone().json()),
        postingSha256: hashJson(JSON.parse(before.posting_json!)), intentSha256: hashJson(song.intent),
      }, receipt.payload.issuedAt);
      assert.equal((await rows(h.f.db, "shared_recognition_publications")).length, 1);
      assert.equal(song.app.f.posts.broadcasts(), 1);
    } finally { await h.f.dispose(); }
  });
}

test("simulated realistic WAN latencies keep every reservation route well below the 30s client timeout", async () => {
  // Simulated WAN budget inputs: 1.7s pinned read (from local parallelized
  // readPinnedManagedCommunity warm samples 1544-1817ms; live Worker sequential
  // pre-fix baseline was 4571/2225/2237ms; parallelized live Worker timings are
  // captured via recognition_reservation_timing on rollout), 1.5s host call,
  // 0.5s owner verification, 2.0s chain witness.
  const h = await reservationHttpHarness({ requestBudgetMs: 60_000 });
  try {
    const song = await submit(h.f);
    const id = reservationId(song.intent);
    const inject = (pinnedMs: number, hostMs: number, ownerMs: number, witnessMs: number) => {
      h.setOnConfigRead(() => { h.offset.ms += pinnedMs; });
      h.setOnHostReply(() => { h.offset.ms += hostMs; });
      h.setOnOwnerVerify(() => { h.offset.ms += ownerMs; });
      h.setOnChainWitness(() => { h.offset.ms += witnessMs; });
    };
    const clearInject = () => {
      h.setOnConfigRead(undefined);
      h.setOnHostReply(undefined);
      h.setOnOwnerVerify(undefined);
      h.setOnChainWitness(undefined);
      h.offset.ms = 0;
    };

    const measured: Record<string, number> = {};
    const injected: Record<string, number> = {};
    const recordRoute = (name: string, beforeOffsetMs: number) => {
      measured[name] = h.timings[0]!.elapsedMs;
      injected[name] = h.offset.ms - beforeOffsetMs;
    };
    inject(1700, 1500, 500, 2000);

    h.resetCounters();
    let offsetBefore = h.offset.ms;
    assert.equal((await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"))).status, 200);
    recordRoute("absentStatusMs", offsetBefore);

    h.resetCounters();
    offsetBefore = h.offset.ms;
    assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
    recordRoute("reserveMs", offsetBefore);

    clearInject();
    await h.f.runShared(id);
    const [rec] = await rows(h.f.db, "shared_recognition_recordings");
    await h.f.runRecording(String(rec!.recording_id));
    await h.f.runRecording(String(rec!.recording_id));

    inject(1700, 1500, 500, 2000);
    h.resetCounters();
    offsetBefore = h.offset.ms;
    assert.equal((await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"))).status, 200);
    recordRoute("readyStatusMs", offsetBefore);

    clearInject();
    const app = h.f.apps[0]!;
    const orig = app.f.ports.catalog!.transport;
    app.f.ports.catalog!.transport = async (req) => {
      if (new URL(req.url).pathname === "/v1/reservations/bind")
        return Response.json({ error: "pause_bind" }, { status: 503 });
      return orig!(req);
    };
    for (let i = 0; i < 20; i++) {
      await app.deliver(song.jobId);
      if ((await catalogObligation(app.f.community.db, song.jobId)).posting_json) break;
    }
    app.f.ports.catalog!.transport = orig;
    const wanOb = await catalogObligation(app.f.community.db, song.jobId);
    assert.ok(wanOb.posting_json, `expected prepared posting in WAN test; job=${JSON.stringify(await loadJob(app.f.community.db, song.jobId))}`);
    const posting = JSON.parse(wanOb.posting_json);

    inject(1700, 1500, 500, 2000);
    h.resetCounters();
    offsetBefore = h.offset.ms;
    assert.equal((await h.send("/v1/reservations/bind", await h.wire(song.jobId, "intent_bind", posting))).status, 200);
    recordRoute("bindMs", offsetBefore);

    clearInject();
    app.f.ports.catalog!.transport = async (req) => {
      if (new URL(req.url).pathname === "/v1/reservations/commit")
        return Response.json({ error: "pause_commit" }, { status: 503 });
      return orig!(req);
    };
    for (let i = 0; i < 20; i++) {
      app.f.posts.mine();
      await app.deliver(song.jobId);
      if ((await loadJob(app.f.community.db, song.jobId)).phase === "catalog_confirm") break;
    }
    app.f.ports.catalog!.transport = orig;

    inject(1700, 1500, 500, 2000);
    h.resetCounters();
    offsetBefore = h.offset.ms;
    assert.equal((await h.send("/v1/reservations/commit", await h.wire(song.jobId, "intent_commit", posting))).status, 200);
    recordRoute("commitMs", offsetBefore);

    h.resetCounters();
    offsetBefore = h.offset.ms;
    assert.equal((await h.send("/v1/reservations/status", await h.wire(song.jobId, "intent_status"))).status, 200);
    recordRoute("committedStatusMs", offsetBefore);

    console.info("SIMULATED_REALISTIC_WAN_MS", JSON.stringify({ measured, injected }));
    for (const [route, ms] of Object.entries(injected)) {
      assert.ok(ms < 20_000, `${route} exceeded 20s synthetic WAN budget: ${ms}ms`);
    }
    for (const [route, ms] of Object.entries(measured)) {
      assert.ok(ms < 24_000, `${route} exceeded 24s total WAN+wall budget: ${ms}ms`);
    }
  } finally {
    await h.f.dispose();
  }
});

/** The sealed audio is part of the intent: replacing it changes the live one. */
async function changeIntent(song: Awaited<ReturnType<typeof submit>>) {
  const changed = new Uint8Array(song.audio);
  changed[4] = 99;
  await song.app.f.community.media.put(song.intent.audioObjectKey, changed, {
    customMetadata: { sha256: song.intent.audioSha256 },
  });
}

for (const [moment, after] of [["before", "audio"], ["after", "authorize"]] as const) {
  test(`an intent changed ${moment} the authorization is never looked up`, async () => {
    const h = await reservationHttpHarness();
    try {
      const song = await submit(h.f), id = reservationId(song.intent);
      assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
      const allowance = async () => (await rows(song.app.f.community.db, "spending_reservations")).length;
      const used = await allowance(), identifies = h.f.counts.identifies;
      let changed = false;
      h.setOnHostReply(async (action) => {
        if (action !== after || changed) return;
        changed = true;
        await changeIntent(song);
      });
      h.resetCounters();
      await h.f.runShared(id);
      assert.equal(changed, true);
      assert.deepEqual(h.hostActions, moment === "before" ? ["read", "audio", "authorize"] : ["read", "audio", "authorize", "read"]);
      assert.equal(await allowance(), moment === "before" ? used : used + 1, "the owner's allowance is used only for an unchanged intent");
      assert.equal(h.f.counts.identifies, identifies);
      assert.equal((await rows(h.f.db, "shared_recognition_original_calls")).length, 0);
      assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "queued");
    } finally {
      await h.f.dispose();
    }
  });
}

test("a community read in the same process also proves the intent within the authorization", async () => {
  const f = await reservationFixture();
  try {
    const song = await submit(f), communityId = song.app.f.configuration.communityId;
    await song.app.deliver(song.jobId);
    const [reservation] = await rows(f.db, "shared_recognition_reservations");
    const actual = f.communities.get(communityId)!;
    const allowance = async () => (await rows(song.app.f.community.db, "spending_reservations")).length;
    const used = await allowance(), identifies = f.counts.identifies;
    let changed = false;
    const media = new Proxy(actual.media, {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (name !== "get") return typeof value === "function" ? value.bind(target) : value;
        return async (key: string) => {
          const object = await target.get(key);
          if (key !== song.intent.audioObjectKey || changed) return object;
          const bytes = await object!.arrayBuffer();
          changed = true;
          await changeIntent(song);
          return { arrayBuffer: async () => bytes };
        };
      },
    });
    f.communities.set(communityId, { ...actual, media });
    await f.runShared(String(reservation!.reservation_id));
    assert.equal(changed, true);
    assert.equal(await allowance(), used, "no allowance for an intent that changed while its audio was read");
    assert.equal(f.counts.identifies, identifies);
    assert.equal((await rows(f.db, "shared_recognition_original_calls")).length, 0);
  } finally {
    await f.dispose();
  }
});

test("a run without a lookup records nothing for a changed intent", async () => {
  const h = await reservationHttpHarness();
  try {
    const song = await submit(h.f), id = reservationId(song.intent);
    assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
    await h.f.runShared(id);
    const [recording] = await rows(h.f.db, "shared_recognition_recordings");
    await h.f.runRecording(String(recording!.recording_id));
    await h.f.runRecording(String(recording!.recording_id));
    assert.equal((await rows(h.f.db, "shared_recognition_recordings"))[0]!.state, "ready");
    await changeIntent(song);
    h.resetCounters();
    await h.f.runShared(id);
    assert.deepEqual(h.hostActions, ["read"]);
    assert.equal((await rows(h.f.db, "shared_recognition_reservations"))[0]!.state, "enrollment_pending");
  } finally {
    await h.f.dispose();
  }
});

test("a stored intent never binds a post once the live one has changed", async () => {
  const h = await reservationHttpHarness();
  try {
    const song = await submit(h.f), id = reservationId(song.intent), app = h.f.apps[0]!;
    assert.equal((await h.send("/v1/reservations", await h.wire(song.jobId, "intent_reserve"))).status, 202);
    await h.f.runShared(id);
    const [recording] = await rows(h.f.db, "shared_recognition_recordings");
    await h.f.runRecording(String(recording!.recording_id));
    await h.f.runRecording(String(recording!.recording_id));
    const transport = app.f.ports.catalog!.transport;
    app.f.ports.catalog!.transport = async (req) => new URL(req.url).pathname === "/v1/reservations/bind"
      ? Response.json({ error: "simulated_pause_before_bind" }, { status: 503 })
      : transport!(req);
    for (let i = 0; i < 20 && !(await catalogObligation(app.f.community.db, song.jobId)).posting_json; i++)
      await app.deliver(song.jobId);
    app.f.ports.catalog!.transport = transport;
    const { posting_json } = await catalogObligation(app.f.community.db, song.jobId);
    assert.ok(posting_json);
    // Once before the site has compared the posting, once after it.
    for (const after of [null, "posting"]) {
      if (after) await song.app.f.community.media.put(song.intent.audioObjectKey, song.audio, {
        customMetadata: { sha256: song.intent.audioSha256 },
      });
      else await changeIntent(song);
      h.setOnHostReply(async (action) => { if (action === after) await changeIntent(song); });
      const response = await h.send("/v1/reservations/bind", await h.wire(song.jobId, "intent_bind", JSON.parse(posting_json)));
      assert.notEqual(response.status, 200);
      const [row] = await rows(h.f.db, "shared_recognition_reservations");
      assert.deepEqual([row!.state, row!.posting_json], ["ready", null]);
    }
  } finally {
    await h.f.dispose();
  }
});
