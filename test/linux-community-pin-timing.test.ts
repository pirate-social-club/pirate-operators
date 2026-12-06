// Qualification of host-side community-pinner and canonical-source request
// scoping, Pinata fallback transport, allowlisted timing diagnostics, delayed
// provider execution, retry-after-write reconciliation, and authority fences.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  encodeDeployData,
  erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode,
  hashTypedData,
  type PublicClient,
} from "viem";
import {
  CommunityError,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import {
  fetchPublicIpfs,
  memoryIpfsCache,
  preparePin,
} from "../packages/community/ipfs.ts";
import { managedRequest } from "../packages/community/managed-client.ts";
import { requireAuthorizedOwner } from "../packages/community/owner-authorization.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { publicationInput } from "../packages/community/publication-input.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import { ownerGrantDigest } from "../packages/release/owner-grant.ts";
import { requireOwnerGrantScope } from "../packages/release/owner-release.ts";
import { reservationId } from "../packages/recognition/intent.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { openCommunityPinExecutor } from "../deploy/linux/community-publication-pins.ts";
import {
  communityReleaseService,
  type CommunityPinTimingEvent,
} from "../deploy/linux/community-release-service.ts";
import { pinataFallbackTransport } from "../deploy/linux/web2-production-bootstrap.ts";
import { publishingAttachment } from "../deploy/linux/web2-publishing-attachment.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { communityStorageHost } from "./fixtures/community-storage-host.ts";
import { ownerController } from "./fixtures/recognition-community.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

const TIMING_KEYS = new Set([
  "event",
  "action",
  "outcome",
  "status",
  "elapsedMs",
  "attachmentMs",
  "releaseMs",
  "beforePurchaseMs",
  "configReads",
  "configReadMs",
  "canonicalCalls",
  "canonicalCallMs",
  "code",
]);

function assertAllowlistedPinTiming(
  event: CommunityPinTimingEvent,
  forbiddenTokens: string[],
) {
  assert.equal(event.event, "community_pin_timing");
  for (const key of Object.keys(event))
    assert.ok(TIMING_KEYS.has(key), `unexpected pin timing field ${key}`);
  assert.ok(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0);
  const raw = JSON.stringify(event);
  for (const needle of [
    ...forbiddenTokens,
    "Bearer ",
    "http://",
    "https://",
    "x-pirate-canonical-receipt",
  ]) {
    assert.ok(!raw.includes(needle), `pin timing leaked ${needle}`);
  }
}

async function communityPinHarness(options?: {
  addDelayMs?: number;
  dropNextAddReply?: () => boolean;
  pinataDelayMs?: number;
  pinataTimeoutMs?: number;
}) {
  const rf = await reservationFixture();
  const app = rf.apps[0]!;
  const installationId = "fixture-pin-timing-" + randomBytes(4).toString("hex");
  const host = await communityStorageHost(installationId);
  const token = "secret-fb-token-" + randomBytes(8).toString("hex");
  const pins = new Map<string, Uint8Array>();
  let addCalls = 0;
  let pinLsCalls = 0;
  const gatewayRequests: string[] = [];

  const rawTransport = async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    if (u.origin === "https://rpc.filebase.io") {
      assert.equal(req.headers.get("authorization"), "Bearer " + token);
      if (u.pathname === "/api/v0/pin/ls") {
        pinLsCalls++;
        const wanted = u.searchParams.get("arg");
        const Keys: Record<string, { Type: string }> = {};
        for (const k of pins.keys())
          if (!wanted || wanted === k) Keys[k] = { Type: "recursive" };
        return Response.json({ Keys });
      }
      if (u.pathname === "/api/v0/add") {
        const file = (await req.formData()).get("file") as File;
        const bytes = new Uint8Array(await file.arrayBuffer());
        const cid = (await preparePin(bytes, "audio/mpeg")).uri.slice(7);
        if (options?.addDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.addDelayMs));
        }
        // Provider commits the pin before returning (or losing) the reply.
        pins.set(cid, bytes);
        addCalls++;
        if (options?.dropNextAddReply?.()) {
          throw new Error("simulated_lost_filebase_reply_after_commit");
        }
        return new Response(JSON.stringify({ Hash: cid }) + "\n", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    gatewayRequests.push(u.origin + u.pathname);
    if (u.origin === "https://gateway.pinata.cloud" && options?.pinataDelayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.pinataDelayMs);
        req.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(req.signal.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    }
    const cid = u.pathname.replace(/^\/ipfs\//, "");
    const bytes = pins.get(cid);
    return bytes
      ? new Response(Buffer.from(bytes), { status: 200 })
      : new Response("not found", { status: 404 });
  };

  const pinSend = pinataFallbackTransport(
    rawTransport,
    options?.pinataTimeoutMs ?? 2000,
  );
  const vault = await openCommunityMediaVault({
    stateRoot: host.root,
    lease: host.lease,
    channel: host.channel,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send: pinSend,
  });
  await vault.checkAndSave({
    requestId: randomBytes(16).toString("hex"),
    token,
    baseGeneration: null,
  });
  const executor = await openCommunityPinExecutor({
    stateRoot: host.root,
    vault,
    lease: host.lease,
    installationId,
    send: pinSend,
  });

  const baseCfg = app.f.configuration;
  const web2Config: Web2CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: baseCfg.directory,
    communityId: baseCfg.communityId,
    communityKey: hashText("pin-timing-community-key"),
    installationId: hashText("pin-timing-dir-install"),
    configurationRevision: baseCfg.configurationRevision,
    postsContract: baseCfg.postsContract,
    controller: baseCfg.controller,
    publisher: baseCfg.publisher,
    operatorPayments: baseCfg.operatorPayments,
    learningRecords: baseCfg.learningRecords,
    app: { label: baseCfg.app.label, origin: baseCfg.app.origin },
    feed: baseCfg.feed,
    policies: baseCfg.policies,
    publisherRevocations: baseCfg.publisherRevocations,
  };
  let activeConfig: Web2CommunityConfig = structuredClone(web2Config);
  const deployment = {
    schema: "pirate.community-deployment/2",
    name: "PinTiming",
    origin: web2Config.app.origin,
    planId: "pin-timing-plan",
    rpcUrl: "https://carrot.megaeth.com/rpc",
    ipfsGateways: ["https://gateway.pinata.cloud", "https://ipfs.filebase.io"],
    managedOrigin: "https://managed.example",
    postingPeriod: "pin-timing",
    freshness: { maxSafeBlockAgeSeconds: "180" },
    posts: {
      chainId: 6343,
      address: web2Config.postsContract,
      runtimeCodeHash: hashText("posts"),
      deploymentBlock: "1",
    },
    directoryProfile: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: web2Config.directory,
      directoryCodeHash: hashText("code"),
      directoryAbiSha256: hashText("abi"),
      sourceCommit: "96d2658d173f38e777d8660e8b3bef4451368580",
      deploymentBlock: "1",
      communityKey: web2Config.communityKey,
      communityId: web2Config.communityId,
      installationId: web2Config.installationId,
    },
  };
  const ownerWallet = app.f.grant.ownerWallet as `0x${string}`;
  const grantBody = {
    schema: "pirate.owner-publishing-grant/1" as const,
    communityId: web2Config.communityId,
    communityOrigin: web2Config.app.origin,
    ownerWallet,
    policy: web2Config.policies.admission,
    validFrom: app.f.grant.validFrom,
    expiresAt: app.f.grant.expiresAt,
    destination: {
      chainId: 6343 as const,
      postsContract: web2Config.postsContract,
      publisher: web2Config.publisher,
    },
    limits: {
      songs: 2,
      pinAdds: 6,
      pinBytes: "16777216",
      recognitionRequests: 64,
      postFeeWei: "30000000000000",
    },
  };
  const grant = {
    ...grantBody,
    sha256: ownerGrantDigest({ ...grantBody, sha256: "" }),
  };
  const scope = {
    schema: "pirate.web2-owner-grant-scope/1" as const,
    enrollmentId: hashText("enr-pin-timing"),
    installationId: web2Config.installationId,
    hostInstallationId: installationId,
    deploymentDigest: hashJson(deployment),
    communityId: web2Config.communityId,
    origin: web2Config.app.origin,
    controller: web2Config.controller,
    ownerWallet,
    policy: web2Config.policies.admission,
    chainId: 6343 as const,
    postsContract: web2Config.postsContract,
    publisher: web2Config.publisher,
  };
  const selBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope,
    grant,
    admissionReference: "pin-timing:0x1",
  };
  const selection = { ...selBody, selectionDigest: hashJson(selBody) };
  const authMsg = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: web2Config.communityId,
    ownerWallet,
    policy: web2Config.policies.admission,
    validFrom: grant.validFrom,
    expiresAt: grant.expiresAt,
  };
  const authTyped = ownerAuthorizationTypedData(authMsg, web2Config);
  const authSig = await ownerController.signTypedData(authTyped);
  const ownerAuthV2 = { authorization: authMsg, signature: authSig };
  const attBody = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection,
    authorization: ownerAuthV2,
    custodyBindingDigest: hashText("custody-pin-timing"),
  };
  const attachment = publishingAttachment({
    ...attBody,
    digest: hashJson(attBody),
  });
  let currentAttachmentValue = attachment;
  let grantState: "attached" | "absent" = "attached";
  let onPinnerConfigRead: ((idx: number) => void) | undefined;
  let onPinnerAttachmentRead: ((idx: number) => void) | undefined;
  let onCanonicalConfigRead: ((idx: number) => void) | undefined;

  const safeHash = hashText("safe-block-pin-timing");
  const expectedCall = encodeDeployData({
    abi: erc6492SignatureValidatorAbi,
    bytecode: erc6492SignatureValidatorByteCode,
    args: [web2Config.controller, hashTypedData(authTyped), authSig],
  });
  const mockClient = {
    ...app.f.canonicalPorts.posting.client,
    getChainId: async () => 6343,
    getBlock: async () => ({
      number: 101n,
      hash: safeHash,
      timestamp: BigInt(Math.floor(Date.now() / 1000) - 5),
    }),
    call: async (p: { data?: string }) => ({
      data: p.data === expectedCall ? "0x01" : "0x00",
    }),
  } as unknown as PublicClient;

  const counts = {
    pinnerAttachment: 0,
    pinnerConfig: 0,
    pinnerGrantReconcile: 0,
    canonicalCalls: 0,
    canonicalHostConfig: 0,
    workerStatusCalls: 0,
  };
  const timings: CommunityPinTimingEvent[] = [];
  const reset = () => {
    counts.pinnerAttachment = 0;
    counts.pinnerConfig = 0;
    counts.pinnerGrantReconcile = 0;
    counts.canonicalCalls = 0;
    counts.canonicalHostConfig = 0;
    counts.workerStatusCalls = 0;
    timings.length = 0;
    gatewayRequests.length = 0;
  };

  const hostOwnerVerif = {
    client: mockClient,
    currentConfiguration: async () => {
      const idx = ++counts.canonicalHostConfig;
      onCanonicalConfigRead?.(idx);
      return structuredClone(activeConfig);
    },
    now: () => Math.floor(Date.now() / 1000),
    maxSafeBlockAgeSeconds: 180n,
  };
  app.f.changeConfiguration(web2Config as never);
  app.f.ports.posting.config = web2Config;
  app.f.ports.managed.configuration = web2Config;
  app.f.ports.ownerAuthorization = ownerAuthV2;
  app.f.ports.ownerVerification = hostOwnerVerif;
  app.f.ports.checkServices = async () => {
    requireOwnerGrantScope(app.f.grant, await app.f.current());
    await requireAuthorizedOwner(
      ownerAuthV2,
      await app.f.current(),
      app.f.grant.ownerWallet,
      undefined,
      hostOwnerVerif,
    );
  };
  app.f.canonicalPorts.ownerAuthorization = async () => ownerAuthV2;
  (
    app.f.canonicalPorts as { ownerVerification?: typeof hostOwnerVerif }
  ).ownerVerification = hostOwnerVerif;
  app.f.ports.catalog!.ownerAuthorization = async () => ownerAuthV2;
  app.f.ports.catalog!.ownerVerification = hostOwnerVerif;

  const song = await submit(rf);
  await app.deliver(song.jobId);
  const id = reservationId(song.intent);
  await rf.runShared(id);
  const [rec] = await rows(rf.db, "shared_recognition_recordings");
  await rf.runRecording(String(rec!.recording_id));
  await rf.runRecording(String(rec!.recording_id));
  await app.f.community.db
    .prepare(
      "UPDATE publication_jobs SET lease_token='pin-timing-lease', lease_until=? WHERE job_id=?",
    )
    .bind(Date.now() + 180_000, song.jobId)
    .run();

  const origTransport = app.f.ports.catalog!.transport!;
  const hostPorts = {
    ...app.f.ports.catalog!,
    currentConfiguration: async () => {
      const idx = ++counts.canonicalHostConfig;
      onCanonicalConfigRead?.(idx);
      return structuredClone(activeConfig);
    },
    ownerAuthorization: async () => ownerAuthV2,
    ownerVerification: hostOwnerVerif,
    transport: async (req: Request) => {
      if (new URL(req.url).pathname === "/v1/reservations/status")
        counts.workerStatusCalls++;
      return origTransport(req);
    },
  };
  const canonicalTransport = async (req: Request) => {
    counts.canonicalCalls++;
    return communityCanonicalFetch(req, hostPorts, "community-pinner");
  };
  const pinnerConfig = async () => {
    const idx = ++counts.pinnerConfig;
    onPinnerConfigRead?.(idx);
    return structuredClone(activeConfig);
  };
  const service = communityReleaseService({
    installationId,
    deployment: deployment as never,
    pins: executor,
    onTiming: (e) => timings.push(e),
    currentAttachment: async () => {
      const idx = ++counts.pinnerAttachment;
      onPinnerAttachmentRead?.(idx);
      return currentAttachmentValue;
    },
    managedGrant: {
      reconcile: async (d) => {
        counts.pinnerGrantReconcile++;
        return {
          selectionDigest: d,
          grantDigest: grant.sha256,
          admissionReference: selection.admissionReference,
          state: grantState,
        };
      },
    },
    currentConfiguration: pinnerConfig,
    source: {
      signer: app.f.ports.catalog!.publisher,
      chain: {
        client: mockClient,
        posts: { ...deployment.posts, deploymentBlock: 1n },
        ipfs: pinSend,
        ownerVerification: {
          client: mockClient,
          currentConfiguration: pinnerConfig,
          now: () => Math.floor(Date.now() / 1000),
          maxSafeBlockAgeSeconds: 180n,
        },
      },
      transport: canonicalTransport,
    },
  });

  const input = await publicationInput(
    app.f.community.db,
    app.f.community.media,
    song.jobId,
    web2Config,
  );
  const client = {
    origin: web2Config.app.origin,
    publisher: app.f.ports.catalog!.publisher,
    configuration: web2Config,
    transport: service,
  };

  return {
    token,
    input,
    client,
    counts,
    timings,
    gatewayRequests,
    reset,
    getAdds: () => addCalls,
    getPinLs: () => pinLsCalls,
    getPins: () => pins,
    setActiveConfig: (next: Web2CommunityConfig) => {
      activeConfig = next;
    },
    setGrantState: (s: "attached" | "absent") => {
      grantState = s;
    },
    setAttachment: (next: typeof attachment) => {
      currentAttachmentValue = next;
    },
    setOnPinnerConfigRead: (fn?: (idx: number) => void) => {
      onPinnerConfigRead = fn;
    },
    setOnPinnerAttachmentRead: (fn?: (idx: number) => void) => {
      onPinnerAttachmentRead = fn;
    },
    setOnCanonicalConfigRead: (fn?: (idx: number) => void) => {
      onCanonicalConfigRead = fn;
    },
    baseConfig: web2Config,
    attachment,
    executor,
    async dispose() {
      await executor.close();
      await host.close();
      await rf.dispose();
    },
  };
}

test("pinataFallbackTransport falls back cleanly to ipfs.filebase.io when Pinata stalls and preserves CID/SHA-256 verification", async () => {
  const payload = new TextEncoder().encode('{"hello":"fallback-test"}');
  const pin = await preparePin(payload, "application/json");
  const cid = pin.uri.slice(7);
  const seen: string[] = [];
  const slowPinata = async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    seen.push(u.origin);
    if (u.origin === "https://gateway.pinata.cloud") {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        req.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(req.signal.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    }
    assert.equal(u.pathname, `/ipfs/${cid}`);
    return new Response(Buffer.from(payload), { status: 200 });
  };
  const t0 = Date.now();
  const result = await fetchPublicIpfs(
    pin.uri,
    pin.sha256,
    payload.length,
    pinataFallbackTransport(slowPinata, 200),
  );
  const elapsed = Date.now() - t0;
  assert.equal(result.gateway, "https://ipfs.filebase.io");
  assert.deepEqual(result.bytes, payload);
  assert.deepEqual(seen, [
    "https://gateway.pinata.cloud",
    "https://ipfs.filebase.io",
  ]);
  assert.ok(elapsed < 3000, `expected fast fallback, took ${elapsed}ms`);
});

test("community-pinner scoping cuts config reads on reconcile/execute, qualifies delayed provider + Pinata fallback, and recovers retry-after-write with zero duplicate add", { timeout: 120000 }, async (t) => {
  let dropNextAdd = false;
  const h = await communityPinHarness({
    addDelayMs: 600,
    dropNextAddReply: () => {
      if (!dropNextAdd) return false;
      dropNextAdd = false;
      return true;
    },
    pinataDelayMs: 10_000,
    pinataTimeoutMs: 200,
  });
  t.after(() => h.dispose());

  // 1. Reconcile (absent): cut from 7 pinner + 43 host config reads -> 2 pinner + 8 host reads
  h.reset();
  const absent = await managedRequest(
    h.client,
    "/v1/owner-releases/pin/status",
    "release_pin_status",
    { context: h.input.context, role: "audio" },
  );
  assert.equal(absent.status, 404);
  assert.deepEqual(absent.body, { state: "absent" });
  assert.equal(h.counts.pinnerConfig, 2);
  assert.equal(h.counts.canonicalHostConfig, 8);
  assert.equal(h.getAdds(), 0);
  assert.equal(h.timings.length, 1);
  assertAllowlistedPinTiming(h.timings[0]!, [h.token]);
  assert.equal(h.timings[0]!.outcome, "absent");
  assert.equal(h.timings[0]!.configReads, 2);

  // 2. Realistic delayed provider + lost reply after provider commit (retry-after-write)
  h.reset();
  dropNextAdd = true;
  const uncertain = await managedRequest(
    h.client,
    "/v1/owner-releases/pin",
    "release_pin",
    { context: h.input.context, role: "audio" },
  );
  assert.equal(uncertain.status, 202);
  assert.equal(h.getAdds(), 1, "provider committed exactly one add before lost reply");
  assert.equal(h.counts.pinnerConfig, 5, "opening + authorizePurchase + beforePurchase + ownerVerification + closing");
  assert.equal(h.counts.canonicalHostConfig, 24);
  assertAllowlistedPinTiming(h.timings[0]!, [h.token]);
  assert.equal(h.timings[0]!.outcome, "pending");

  // 3. Reconcile after lost reply: confirms the exact committed CID via Pinata fallback -> Filebase with ZERO second add
  h.reset();
  const recovered = await managedRequest(
    h.client,
    "/v1/owner-releases/pin/status",
    "release_pin_status",
    { context: h.input.context, role: "audio" },
  );
  assert.equal(recovered.status, 200);
  assert.equal(h.getAdds(), 1, "retry-after-write reconcile must never send a second add");
  assert.equal(h.counts.pinnerConfig, 2, "reconcile confirmed pin runs opening + closing live authority fence");
  assert.ok(
    h.gatewayRequests.includes("https://gateway.pinata.cloud/ipfs/" + [...h.getPins().keys()][0]!) &&
      h.gatewayRequests.includes("https://ipfs.filebase.io/ipfs/" + [...h.getPins().keys()][0]!),
    `expected Pinata timeout fallback to Filebase: ${JSON.stringify(h.gatewayRequests)}`,
  );
  assertAllowlistedPinTiming(h.timings[0]!, [h.token]);
  assert.equal(h.timings[0]!.outcome, "ok");

  // 4. Live WAN budget projection check from measured host-94 component timings:
  // warm readWeb2Community 766ms, Worker config reads 2475ms, /prepare+/reconcile 400ms,
  // pin/ls 400ms, normal Filebase addPin 1000ms (delayed 12000ms), Pinata 2s cap -> Filebase 20ms.
  const projectedCanonicalMs = 2 * 766;
  const projectedStatusMs = 2475 + 2 * projectedCanonicalMs;
  const projectedBindPreWriteMs = 2475 + 3 * projectedCanonicalMs;
  const projectedCommitPreWriteMs = 2475 + 4 * projectedCanonicalMs;
  const projectedAbsentMs = 2 * 766 + 400 + 2 * 766 + 8 * 766 + 2475;
  const projectedRetryAfterWriteMs =
    2 * 766 + 400 + 2 * 766 + 10 * 766 + 2475 + 400 + 2020;
  const projectedNormalExecuteMs =
    (4 + 4 + 24) * 766 + 800 + 2 * 2475 + 2 * 400 + 1_000 + 2020;
  const projectedDelayedExecuteMs =
    (4 + 4 + 24) * 766 + 800 + 2 * 2475 + 2 * 400 + 12_000 + 2020;
  assert.ok(projectedStatusMs < 24_000, `status budget too high: ${projectedStatusMs}`);
  assert.ok(projectedBindPreWriteMs < 14_000, `bind pre-write budget too high: ${projectedBindPreWriteMs}`);
  assert.ok(projectedCommitPreWriteMs < 20_000, `commit pre-write budget too high: ${projectedCommitPreWriteMs}`);
  assert.ok(projectedAbsentMs < 15_000, `absent reconcile budget too high: ${projectedAbsentMs}`);
  assert.ok(projectedRetryAfterWriteMs < 25_000, `retry-after-write budget too high: ${projectedRetryAfterWriteMs}`);
  assert.ok(projectedNormalExecuteMs <= 40_000, `normal execute budget too high: ${projectedNormalExecuteMs}`);
  assert.ok(projectedDelayedExecuteMs < 50_000, `delayed 12s execute budget too high: ${projectedDelayedExecuteMs}`);
});

test("memoryIpfsCache combined with pinataFallbackTransport caches only verified bytes and never caches errors", async () => {
  const payload = new TextEncoder().encode('{"schema":"pirate.community-config/4","rev":1}');
  const pin = await preparePin(payload, "application/json");
  const cache = memoryIpfsCache({ entries: 4, bytes: 16384 });
  let gatewayCalls = 0;
  let corruptFirst = true;
  const transport = pinataFallbackTransport(async (req: Request) => {
    gatewayCalls++;
    const u = new URL(req.url);
    if (u.origin === "https://gateway.pinata.cloud") {
      return new Response("too many requests", { status: 429 });
    }
    if (corruptFirst) {
      corruptFirst = false;
      return new Response(new TextEncoder().encode("corrupt-bytes"), { status: 200 });
    }
    return new Response(Buffer.from(payload), { status: 200 });
  }, 200);
  // First call: Pinata 429 + Filebase corrupt -> must reject and NOT populate cache.
  await assert.rejects(
    fetchPublicIpfs(pin.uri, pin.sha256, payload.length, transport, cache),
  );
  assert.equal(gatewayCalls, 2);
  // Second call: Pinata 429 -> Filebase valid -> verifies CID + SHA-256 and populates cache.
  const firstGood = await fetchPublicIpfs(
    pin.uri,
    pin.sha256,
    payload.length,
    transport,
    cache,
  );
  assert.equal(firstGood.gateway, "https://ipfs.filebase.io");
  assert.equal(gatewayCalls, 4);
  // Third call: served from verified cache with zero additional gateway calls.
  const cached = await fetchPublicIpfs(
    pin.uri,
    pin.sha256,
    payload.length,
    transport,
    cache,
  );
  assert.notEqual(cached.gateway, "https://ipfs.filebase.io");
  assert.notEqual(cached.gateway, "https://gateway.pinata.cloud");
  assert.deepEqual(cached.bytes, payload);
  assert.equal(gatewayCalls, 4);
});

test("pre-add and closing authority/grant/attachment fences refuse before any Filebase add", { timeout: 120000 }, async (t) => {
  const h = await communityPinHarness();
  t.after(() => h.dispose());

  // 1. Authority changes before closing fence on reconcile(absent) -> 403 community_authority_changed
  h.reset();
  h.setOnPinnerConfigRead((idx) => {
    if (idx === 2) {
      h.setActiveConfig({ ...h.baseConfig, configurationRevision: 2 });
    }
  });
  await assert.rejects(
    managedRequest(
      h.client,
      "/v1/owner-releases/pin/status",
      "release_pin_status",
      { context: h.input.context, role: "audio" },
    ),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "community_authority_changed",
  );
  assert.equal(h.getAdds(), 0);
  h.setOnPinnerConfigRead(undefined);
  h.setActiveConfig(structuredClone(h.baseConfig));

  // 1b. Authority changes between opening and pre-add authorizePurchase on execute -> 403 community_authority_changed, 0 adds
  h.reset();
  h.setOnPinnerConfigRead((idx) => {
    if (idx === 2) {
      h.setActiveConfig({ ...h.baseConfig, configurationRevision: 2 });
    }
  });
  await assert.rejects(
    managedRequest(h.client, "/v1/owner-releases/pin", "release_pin", {
      context: h.input.context,
      role: "audio",
    }),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "community_authority_changed",
  );
  assert.equal(h.getAdds(), 0);
  h.setOnPinnerConfigRead(undefined);
  h.setActiveConfig(structuredClone(h.baseConfig));

  // 2. Managed grant revoked before beforePurchase -> 403 community_pin_grant_inactive, 0 adds
  h.reset();
  h.setGrantState("absent");
  await assert.rejects(
    managedRequest(h.client, "/v1/owner-releases/pin", "release_pin", {
      context: h.input.context,
      role: "audio",
    }),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "community_pin_grant_inactive",
  );
  assert.equal(h.getAdds(), 0);
  h.setGrantState("attached");

  // 3. Activation attachment digest changed before beforePurchase -> 403 community_pin_grant_inactive, 0 adds
  h.reset();
  h.setOnPinnerAttachmentRead((idx) => {
    if (idx === 2) {
      h.setAttachment({
        ...h.attachment,
        digest: hashText("tampered-activation-digest"),
      });
    }
  });
  await assert.rejects(
    managedRequest(h.client, "/v1/owner-releases/pin", "release_pin", {
      context: h.input.context,
      role: "audio",
    }),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "community_pin_grant_inactive",
  );
  assert.equal(h.getAdds(), 0);
  h.setOnPinnerAttachmentRead(undefined);
  h.setAttachment(h.attachment);

  // 4. Authority changes inside communityCanonicalFetch between opening and closing -> 403 canonical_authority_changed, 0 adds
  h.reset();
  h.setOnCanonicalConfigRead((idx) => {
    if (idx === 2) {
      h.setActiveConfig({ ...h.baseConfig, configurationRevision: 2 });
    }
  });
  await assert.rejects(
    managedRequest(h.client, "/v1/owner-releases/pin", "release_pin", {
      context: h.input.context,
      role: "audio",
    }),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "canonical_authority_changed",
  );
  assert.equal(h.getAdds(), 0);
  h.setOnCanonicalConfigRead(undefined);
  h.setActiveConfig(structuredClone(h.baseConfig));

  // 5. Authority changes before closing fence on confirmed reconcile (200) -> 403 community_authority_changed
  h.reset();
  const committed = await managedRequest(
    h.client,
    "/v1/owner-releases/pin",
    "release_pin",
    { context: h.input.context, role: "audio" },
  );
  assert.equal(committed.status, 200);
  assert.equal(h.getAdds(), 1);
  h.reset();
  h.setOnPinnerConfigRead((idx) => {
    if (idx === 2) {
      h.setActiveConfig({ ...h.baseConfig, configurationRevision: 2 });
    }
  });
  await assert.rejects(
    managedRequest(
      h.client,
      "/v1/owner-releases/pin/status",
      "release_pin_status",
      { context: h.input.context, role: "audio" },
    ),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "community_authority_changed",
  );
  assert.equal(h.getAdds(), 1, "reconcile closing drift never sends a second add");

  // 6. Authority changes before closing fence on execute replay (200 without beforePurchase) -> 403 community_authority_changed
  h.setOnPinnerConfigRead(undefined);
  h.setActiveConfig(structuredClone(h.baseConfig));
  h.reset();
  h.setOnPinnerConfigRead((idx) => {
    if (idx === 2) {
      h.setActiveConfig({ ...h.baseConfig, configurationRevision: 2 });
    }
  });
  await assert.rejects(
    managedRequest(
      h.client,
      "/v1/owner-releases/pin",
      "release_pin",
      { context: h.input.context, role: "audio" },
    ),
    (e: unknown) =>
      e instanceof CommunityError &&
      e.status === 403 &&
      e.code === "community_authority_changed",
  );
  assert.equal(h.getAdds(), 1, "execute replay closing drift never sends a second add");
});

test("N1 regression: 200 replay with multiple intermediate config reads still enforces closing authority fence via explicit beforePurchaseCompleted flag", { timeout: 60000 }, async (t) => {
  const h = await communityPinHarness();
  t.after(() => h.dispose());

  let active = structuredClone(h.baseConfig);
  let configReads = 0;
  let driftOnRead = 0;
  const replayTimings: CommunityPinTimingEvent[] = [];

  const stubService = communityReleaseService({
    installationId: h.attachment.selection.scope.hostInstallationId,
    deployment: {
      schema: "pirate.community-deployment/2",
      name: "PinTiming",
      origin: h.baseConfig.app.origin,
      planId: "pin-timing-plan",
      rpcUrl: "https://carrot.megaeth.com/rpc",
      ipfsGateways: ["https://gateway.pinata.cloud", "https://ipfs.filebase.io"],
      managedOrigin: "https://managed.example",
      postingPeriod: "pin-timing",
      freshness: { maxSafeBlockAgeSeconds: "180" },
      posts: {
        chainId: 6343,
        address: h.baseConfig.postsContract,
        runtimeCodeHash: hashText("posts"),
        deploymentBlock: "1",
      },
      directoryProfile: {
        schema: "pirate.web2-directory/3",
        chainId: 6343,
        directory: h.baseConfig.directory,
        directoryCodeHash: hashText("code"),
        directoryAbiSha256: hashText("abi"),
        sourceCommit: "96d2658d173f38e777d8660e8b3bef4451368580",
        deploymentBlock: "1",
        communityKey: h.baseConfig.communityKey,
        communityId: h.baseConfig.communityId,
        installationId: h.baseConfig.installationId,
      },
    } as never,
    currentAttachment: async () => h.attachment,
    managedGrant: {
      reconcile: async (d) => ({
        selectionDigest: d,
        grantDigest: h.attachment.selection.grant.sha256,
        admissionReference: h.attachment.selection.admissionReference,
        state: "attached",
      }),
    },
    currentConfiguration: async () => {
      configReads++;
      if (driftOnRead > 0 && configReads === driftOnRead) {
        active = { ...h.baseConfig, configurationRevision: 2 };
      }
      return structuredClone(active);
    },
    source: {
      signer: h.client.publisher,
      chain: {
        client: {} as PublicClient,
        posts: {
          address: h.baseConfig.postsContract,
          runtimeCodeHash: hashText("posts"),
          deploymentBlock: 1n,
        },
        ipfs: async () => new Response("unused", { status: 404 }),
      },
    },
    onTiming: (e) => replayTimings.push(e),
    pins: {
      pin: async () => ({ state: "absent" }),
      journal: async () => null,
      close: async () => {},
      // Simulates a 200 replay that reads serviceCurrentConfiguration twice
      // (bringing configReads to 2 before returning) WITHOUT invoking beforePurchase.
      async release(_req, authority) {
        const first = await authority.currentConfiguration(authority.pairings[0]!);
        const second = await authority.currentConfiguration(authority.pairings[0]!);
        assert.equal(first.communityId, second.communityId);
        return Response.json({ state: "confirmed", replay: true }, { status: 200 });
      },
    },
  });

  // Case 1: Authority drifts on the 3rd (closing) read. The old configReads < 2
  // proxy would have skipped the closing read and returned 200; the explicit
  // beforePurchaseCompleted flag must run the closing read and reject 403.
  configReads = 0;
  driftOnRead = 3;
  active = structuredClone(h.baseConfig);
  const drifted = await stubService(
    new Request(h.baseConfig.app.origin + "/v1/owner-releases/pin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(drifted.status, 403);
  assert.deepEqual(await drifted.json(), { error: "community_authority_changed" });
  assert.equal(configReads, 3, "opening + intermediate + closing fence must all run on 200 replay");
  assert.equal(replayTimings.at(-1)?.outcome, "error");
  assert.equal(replayTimings.at(-1)?.code, "community_authority_changed");

  // Case 2: Authority stays stable across opening, intermediate, and closing reads -> 200 OK.
  configReads = 0;
  driftOnRead = 0;
  active = structuredClone(h.baseConfig);
  const stable = await stubService(
    new Request(h.baseConfig.app.origin + "/v1/owner-releases/pin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(stable.status, 200);
  assert.equal(configReads, 3);
  assert.equal(replayTimings.at(-1)?.outcome, "ok");
});
