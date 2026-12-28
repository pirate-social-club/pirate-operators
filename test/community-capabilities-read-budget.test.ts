import test from "node:test";
import assert from "node:assert/strict";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { communityFetch, type CommunityEnv, type CommunityDependencies } from "../services/community-application.ts";
import { CommunityPrivateDance } from "../services/community-private-dance.ts";
import { createPublicResults } from "../services/public-song-feed.ts";
import { firstSong } from "../services/first-song-profile.ts";
import {
  CATALOG_OWNER_POLICY,
  CATALOG_OWNER_POLICY_HASH,
} from "../packages/community/owner-policy.ts";
import { hashJson } from "../packages/community/common.ts";
import { privateKeyToAccount } from "viem/accounts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { OwnerBudgetGrant } from "../packages/release/owner-grant.ts";
import type { FirstSongDriverPorts } from "../services/first-song-driver.ts";
import type { Hex } from "viem";

const countMethod = (methods: readonly string[], name: string) =>
  methods.filter((method) => method === name).length;

test(
  "Web2 GET /api/capabilities performs one live community read per request and fails upload/publication closed on owner signature, window, grant, and managed health failures",
  { timeout: 180000 },
  async (t) => {
    const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
    t.after(f.close);

    // Baseline single-read endpoint: /.well-known/pirate-client.json executes
    // exactly one configuration() read on the live chain.
    const clientStart = f.chain.rpcMethods.length;
    const clientRes = await f.application.fetch("/.well-known/pirate-client.json");
    assert.equal(clientRes.status, 200, await clientRes.clone().text());
    const clientRpc = f.chain.rpcMethods.slice(clientStart);
    const baselineLogs = countMethod(clientRpc, "eth_getLogs");
    const baselineReceipts = countMethod(clientRpc, "eth_getTransactionReceipt");
    assert.equal(baselineLogs, 1, "cold client config must discover directory history once");
    assert.ok(baselineReceipts > 0, "baseline client config must verify receipts");

    // Both capabilities requests must authenticate the same receipts as the
    // cold read. Only the search at the already proven head is redundant.
    const cap1Start = f.chain.rpcMethods.length;
    const cap1Res = await f.application.fetch("/api/capabilities");
    assert.equal(cap1Res.status, 200, await cap1Res.clone().text());
    const cap1 = (await cap1Res.json()) as Record<string, unknown>;
    const cap1Rpc = f.chain.rpcMethods.slice(cap1Start);
    assert.equal(cap1.signIn, true);
    assert.equal(cap1.upload, true);
    assert.equal(cap1.publication, true);
    assert.equal(
      countMethod(cap1Rpc, "eth_getLogs"),
      0,
      "the unchanged head needs no second log scan",
    );
    assert.equal(
      countMethod(cap1Rpc, "eth_getTransactionReceipt"),
      baselineReceipts,
      "GET /api/capabilities must authenticate each configuration receipt once per request",
    );

    // A second GET /api/capabilities must execute its own fresh live read (the
    // read belongs to that request, never cached across requests).
    const cap2Start = f.chain.rpcMethods.length;
    const cap2Res = await f.application.fetch("/api/capabilities");
    assert.equal(cap2Res.status, 200, await cap2Res.clone().text());
    const cap2Rpc = f.chain.rpcMethods.slice(cap2Start);
    assert.equal(countMethod(cap2Rpc, "eth_getLogs"), 0);
    assert.equal(countMethod(cap2Rpc, "eth_getTransactionReceipt"), baselineReceipts);

    // Advancing chain revision is observed immediately on the next request,
    // and RPC outage fails closed (non-200).
    await f.chain.nextRevision();
    const cap3Start = f.chain.rpcMethods.length;
    const cap3Res = await f.application.fetch("/api/capabilities");
    assert.equal(cap3Res.status, 200, await cap3Res.clone().text());
    assert.equal(f.application.configuration().configurationRevision, 2);
    const cap3Rpc = f.chain.rpcMethods.slice(cap3Start);
    assert.equal(countMethod(cap3Rpc, "eth_getLogs"), baselineLogs);
    assert.equal(
      countMethod(cap3Rpc, "eth_getTransactionReceipt"),
      baselineReceipts * 2,
      "revision 2 authenticates both revision 1 and revision 2 receipts once",
    );

    f.chain.unavailable(true);
    const outageRes = await f.application.fetch("/api/capabilities");
    f.chain.unavailable(false);
    assert.notEqual(outageRes.status, 200, "RPC outage must fail closed");

    // Fail-closed checks: invalid owner signature, invalid/mismatched window,
    // mismatched owner grant, and managed health admission/grant mismatch must
    // all flip upload and publication to false on GET /api/capabilities.
    for (const mutation of [
      "domain",
      "text-hex",
      "owner",
      "window",
      "managed-grant",
      "admission",
    ] as const) {
      await f.changeOwnerProof(mutation);
      const res = await f.application.fetch("/api/capabilities");
      assert.equal(res.status, 200, `${mutation}: ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.signIn, true, `${mutation}: signIn stays true`);
      assert.equal(body.upload, false, `${mutation}: upload must fail closed`);
      assert.equal(
        body.publication,
        false,
        `${mutation}: publication must fail closed`,
      );
    }

    // Upload path still uses ready() -> checkReleaseReady() with fresh re-reads:
    // authority changing during owner verification must still refuse POST /api/uploads.
    const owner = await f.login();
    await f.changeOwnerProof("authority-during-await");
    const uploadRefused = await f.reserve(owner);
    assert.ok(
      [403, 409, 503].includes(uploadRefused.status),
      `upload path must still fail closed on authority change during await, got ${uploadRefused.status}`,
    );
  },
);

test("shared checkReleaseReady keeps upload path fresh re-reads while capabilities skips duplicate reads and fails closed on expired window, missing grant, and unhealthy managed service", async () => {
  const controller = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex);
  const publisher = privateKeyToAccount(("0x" + "22".repeat(32)) as Hex);
  const ownerWallet = privateKeyToAccount(("0x" + "33".repeat(32)) as Hex);
  const nowSec = Math.floor(Date.now() / 1000);

  const web2Deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin: firstSong.origin,
    name: "Test Community",
    planId: "a".repeat(64),
    postingPeriod: "test-period",
    rpcUrl: firstSong.rpcUrl,
    ipfsGateways: firstSong.ipfsGateways,
    managedOrigin: firstSong.managedOrigin,
    directoryProfile: {
      schema: "pirate.web2-directory/3" as const,
      chainId: 6343 as const,
      directory: ("0x" + "44".repeat(20)) as Hex,
      directoryCodeHash: ("0x" + "55".repeat(32)) as Hex,
      directoryAbiSha256: ("0x" + "56".repeat(32)) as Hex,
      sourceCommit: "0".repeat(40),
      deploymentBlock: "1",
      communityKey: ("0x" + "66".repeat(32)) as Hex,
      communityId: ("0x" + "77".repeat(32)) as Hex,
      installationId: ("0x" + "88".repeat(32)) as Hex,
    },
    posts: firstSong.posts,
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };

  const config: CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: web2Deployment.directoryProfile.directory,
    communityKey: web2Deployment.directoryProfile.communityKey,
    communityId: web2Deployment.directoryProfile.communityId,
    installationId: web2Deployment.directoryProfile.installationId,
    configurationRevision: 1,
    postsContract: web2Deployment.posts.address,
    controller: controller.address.toLowerCase() as Hex,
    publisher: publisher.address.toLowerCase() as Hex,
    operatorPayments: "0x0000000000000000000000000000000000000000",
    learningRecords: "0x0000000000000000000000000000000000000000",
    app: { label: "Test", origin: web2Deployment.origin },
    feed: { endpoint: `${web2Deployment.origin}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY.version,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: ("0x" + "99".repeat(20)) as Hex,
    },
    publisherRevocations: [],
  };

  const makeAuth = async (validFrom: number, expiresAt: number, signer = controller) => {
    const authorization = {
      schema: "pirate.owner-publishing-authorization/1" as const,
      communityId: config.communityId,
      ownerWallet: ownerWallet.address.toLowerCase(),
      policy: {
        version: CATALOG_OWNER_POLICY.version,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      validFrom,
      expiresAt,
    };
    const signature = await signer.signMessage({
      message: { raw: hashJson(authorization) },
    });
    return {
      authorization,
      signature,
    };
  };

  const grant: OwnerBudgetGrant = {
    schema: "pirate.owner-publishing-grant/1",
    communityId: config.communityId,
    communityOrigin: web2Deployment.origin,
    ownerWallet: ownerWallet.address.toLowerCase(),
    policy: {
      version: CATALOG_OWNER_POLICY.version,
      sha256: CATALOG_OWNER_POLICY_HASH,
    },
    validFrom: nowSec - 60,
    expiresAt: nowSec + 3600,
    limits: {
      songs: 1,
      pinAdds: 1,
      pinBytes: "10000000",
      recognitionRequests: 1,
      postFeeWei: "10000000000000",
    },
    destination: {
      chainId: 6343,
      postsContract: config.postsContract,
      publisher: config.publisher,
    },
    sha256: ("0x" + "ab".repeat(32)) as Hex,
  };

  let configCalls = 0;
  let freshCalls = 0;
  let danceCurrentCalls = 0;
  let danceCapabilityVerifyFlags: boolean[] = [];
  let managedHealthy = true;
  let includeGrant = true;
  let activeAuth = await makeAuth(nowSec - 60, nowSec + 3600);

  let videoPublishing = true;
  const mockDance = {
    hasPublicPosting: true,
    media: { publishingAvailable: () => videoPublishing },
    async danceCapability(verifyCurrent = true) {
      danceCapabilityVerifyFlags.push(verifyCurrent);
      if (verifyCurrent) danceCurrentCalls++;
      return null;
    },
  } as unknown as CommunityPrivateDance;

  const ports: CommunityDependencies = {
    deployment: web2Deployment,
    async configuration() {
      configCalls++;
      return structuredClone(config);
    },
    async freshConfiguration() {
      freshCalls++;
      return structuredClone(config);
    },
    async verifyLogin() {
      return false;
    },
    async creatorHealth() {
      return false;
    },
    privateDance: () => mockDance,
    releaseRuntime: () =>
      ({
        release: {
          ownerGrant: includeGrant ? grant : undefined,
        },
        ownerAuthorization: activeAuth,
        async checkServices() {
          if (!managedHealthy) throw new Error("managed_health_down");
        },
      }) as unknown as FirstSongDriverPorts,
  };

  const env = {
    COMMUNITY_NAME: "Test",
    PLAN_ID: web2Deployment.planId,
    APPLICATION_PROFILE_HASH: ("0x" + "cd".repeat(32)) as Hex,
    COMMUNITY_PUBLISHER_PRIVATE_KEY: ("0x" + "22".repeat(32)) as Hex,
    MANAGED_PROFILE_HASH: ("0x" + "ef".repeat(32)) as Hex,
  } as unknown as CommunityEnv;

  const callCaps = async () => {
    const res = await communityFetch(
      new Request(`${web2Deployment.origin}/api/capabilities`),
      env,
      ports,
    );
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as Record<string, unknown>;
  };

  // Healthy call: 1 configuration() read, 0 freshConfiguration() reads, danceCapability(false).
  const ok = await callCaps();
  assert.equal(ok.upload, true);
  assert.equal(ok.publication, true);
  assert.equal(ok.publicVideo, true);
  assert.equal(ok.publicVideoPublishing, true);
  assert.equal(configCalls, 1);
  assert.equal(freshCalls, 0);
  assert.equal(danceCurrentCalls, 0);
  assert.deepEqual(danceCapabilityVerifyFlags, [false]);

  // Second request does its own configuration() read (belongs to that request).
  videoPublishing = false;
  const readOnlyVideo = await callCaps();
  assert.equal(readOnlyVideo.publicVideo, true);
  assert.equal(readOnlyVideo.publicVideoPublishing, false);
  videoPublishing = true;
  assert.equal(configCalls, 2);
  assert.equal(freshCalls, 0);

  // Managed health failure -> upload/publication false.
  managedHealthy = false;
  const unhealthy = await callCaps();
  assert.equal(unhealthy.upload, false);
  assert.equal(unhealthy.publication, false);
  managedHealthy = true;

  // Missing owner grant -> upload/publication false.
  includeGrant = false;
  const noGrant = await callCaps();
  assert.equal(noGrant.upload, false);
  assert.equal(noGrant.publication, false);
  includeGrant = true;

  // Expired authorization window -> upload/publication false.
  activeAuth = await makeAuth(nowSec - 7200, nowSec - 60);
  const expired = await callCaps();
  assert.equal(expired.upload, false);
  assert.equal(expired.publication, false);

  // Wrong controller signer -> upload/publication false.
  activeAuth = await makeAuth(nowSec - 60, nowSec + 3600, publisher);
  const wrongSigner = await callCaps();
  assert.equal(wrongSigner.upload, false);
  assert.equal(wrongSigner.publication, false);

  // The app asks here first which Home to show: the same answer, for the same
  // single read, and never a reason to keep the community from loading.
  const callClient = async (dance: CommunityDependencies["privateDance"]) => {
    const reads = configCalls;
    const res = await communityFetch(
      new Request(`${web2Deployment.origin}/.well-known/pirate-client.json`),
      env,
      { ...ports, privateDance: dance },
    );
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(configCalls, reads + 1);
    return (await res.json()) as Record<string, unknown>;
  };
  danceCapabilityVerifyFlags = [];
  assert.equal((await callClient(() => mockDance)).publicVideo, true);
  assert.deepEqual(danceCapabilityVerifyFlags, []);
  const silent = { ...mockDance, hasPublicPosting: false } as CommunityPrivateDance;
  for (const dance of [
    undefined,
    () => silent,
    () => Promise.reject(new Error("dance_private_v2_runtime_required")),
  ]) {
    const client = await callClient(dance);
    assert.equal("publicVideo" in client, false);
    assert.equal(client.communityId, config.communityId);
  }
  assert.equal(freshCalls, 0);
  assert.equal(danceCurrentCalls, 0);
});

// Guarded here: an opening answer that waits for the chain, one that offers
// posting or rewards from a kept configuration, one that outlives its 90 s, and
// a full answer that takes over any of that reuse.
test("the opening answer needs no chain read and never grants posting", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  let now = Date.now(),
    refreshes: Promise<unknown>[] = [];
  f.application.env.PUBLIC_RESULTS = createPublicResults(() => now);
  f.application.env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  const ask = async (path: string) => {
    const start = f.chain.rpcMethods.length,
      response = await f.application.fetch(path),
      body = (await response.json()) as Record<string, unknown>,
      chainReads = f.chain.rpcMethods.length - start;
    await Promise.all(refreshes);
    refreshes = [];
    return { status: response.status, body, chainReads };
  };
  assert.equal((await ask("/api/capabilities/opening")).status, 200);
  const opening = await ask("/api/capabilities/opening"),
    full = await ask("/api/capabilities");
  assert.equal(opening.chainReads, 0);
  assert.ok(full.chainReads > 0, "the full answer still asks the chain");
  assert.deepEqual([full.body.upload, full.body.publication], [true, true]);
  assert.deepEqual(
    [opening.body.upload, opening.body.publication, opening.body.rewards, opening.body.creatorConnection],
    [false, false, undefined, false],
  );
  for (const shown of ["signIn", "study", "studyRuntime", "learningServiceMode", "dance", "publicVideo", "policyVersion"])
    assert.deepEqual(opening.body[shown], full.body[shown], shown);

  f.chain.unavailable(true);
  assert.equal((await ask("/api/capabilities/opening")).status, 200);
  assert.notEqual((await ask("/api/capabilities")).status, 200);
  now += 91_000;
  assert.notEqual((await ask("/api/capabilities/opening")).status, 200);
  f.chain.unavailable(false);
});

// Guarded here: a share address that outlives its grant, that fails the answer it
// comes with, or that costs a page's opening its own read.
test("both capabilities answers name the approved .eth page while the grant lasts", { timeout: 180000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  let now = Date.now(), refreshes: Promise<unknown>[] = [], reads = 0;
  const { env } = f.application, page = "https://community.eth.gateway.invalid";
  env.PUBLIC_RESULTS = createPublicResults(() => now);
  env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
  let granted: () => string | undefined = () => page;
  const ask = async (path: string) => {
    const response = await communityFetch(new Request(f.application.deployment.origin + path), env, {
      configuration: async () => f.application.configuration(),
      freshConfiguration: async () => f.application.configuration(),
      settledConfiguration: async () => f.application.configuration(),
      publicReads: { shareOrigin: async () => { reads++; return granted(); } } as unknown as NonNullable<CommunityDependencies["publicReads"]>,
      verifyLogin: async () => assert.fail("unexpected login"),
      creatorHealth: async () => false,
    });
    assert.equal(response.status, 200, await response.clone().text());
    await Promise.all(refreshes);
    refreshes = [];
    return ((await response.json()) as { shareOrigin?: string }).shareOrigin;
  };
  const opening = "/api/capabilities/opening", full = "/api/capabilities";
  assert.deepEqual([await ask(opening), await ask(full)], [page, page]);
  reads = 0;
  assert.equal(await ask(opening), page);
  assert.equal(reads, 0, "an opening uses what is kept");
  granted = () => undefined;
  assert.equal(await ask(full), undefined);
  now += 91_000;
  assert.equal(await ask(opening), undefined);
  granted = () => { throw new Error("no fresh grant"); };
  now += 91_000;
  assert.deepEqual([await ask(opening), await ask(full)], [undefined, undefined]);
});
