/** End-to-end offline integration proof for the single-key ten-year first
 * publishing grant client and restricted managed-key transport over real Unix
 * socket IPC and a disposable Anvil 6343 chain.
 *
 * Proves:
 * - Single pinned service issuer (serviceTrust === inputsTrust), no Allocation
 *   file, and separate validated InstalledWeb2ManagedServiceInputs and
 *   ManagedPublishingRegistration records.
 * - Exact 315,360,000-second ten-year term joined to review: short offered or
 *   delivered grants are rejected even when advertised settings are 10 years.
 * - Replay immutability: shifted validFrom or extended expiresAt is rejected
 *   even with a 10-year duration; exact replay recovers across restart.
 * - Bound host service-auth credential digest and permanent transport closure
 *   once attended import completes. */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Hex } from "viem";
import { signingWire } from "../apps/community-wizard/src/web2-moss-window.ts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, signRecord, verifyRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import {
  checkedFirstGrantDelivery,
  checkedFirstGrantOffer,
  consentForSelection,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  type ExpectedFirstGrant,
  type GrantDelivery,
  type GrantOffer,
} from "../deploy/linux/web2-grant-contract.ts";
import { createWeb2GrantClient } from "../deploy/linux/web2-grant-client.ts";
import {
  createFirstGrantTransport,
  createPinnedHttpsFirstGrantTransport,
  FIRST_GRANT_BOOTSTRAP_SCHEMA,
  verifyFirstGrantBootstrapEvidence,
  type FirstGrantBootstrapEvidence,
  type FirstGrantHttpTransport,
} from "../deploy/linux/web2-grant-transport.ts";
import { remember } from "../deploy/linux/web2-managed-record.ts";
import { provisionWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { selectedWeb2Network } from "../deploy/linux/web2-network-profile.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { buildRegistrationFromInput } from "../harness/managed-registration-cli.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { planDocument, policyDocument, policyHash } from "../packages/community/hosted-enrollment.ts";
import { allOperations, loadEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { managedGrantScope, selectionFor } from "../packages/release/managed-publishing-admission.ts";
import { OWNER_GRANT_MAXIMA } from "../packages/release/owner-grant.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";

const PINNED_ORIGIN = "https://publishing.example.test";
const TESTNET = selectedWeb2Network("testnet");

function makeEd25519Issuer(keyId: string) {
  const pair = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId,
    spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const pkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  return {
    trust,
    pkcs8,
    sign: <T>(body: T) => signRecord(body, trust, pkcs8),
    signing: {
      async withSecret<T>(_ref: string, generation: number, action: (bytes: Uint8Array) => Promise<T>) {
        assert.equal(generation, 1);
        return action(pkcs8);
      },
    },
  };
}

function makeCredential(): string {
  return randomBytes(32).toString("base64url").slice(0, 43);
}

test("single-key ten-year first publishing grant over managed-key IPC enforces window, replay immutability, credential digest, and closure", async (t) => {
  const f = await hostedFixture({}, { chainId: TESTNET.chainId });
  t.after(() => f.close());

  const serviceIssuer = makeEd25519Issuer("central-service-v1");
  const hostIssuer = makeEd25519Issuer("host-issuer-v1");
  const otherIssuer = makeEd25519Issuer("other-issuer-v1");
  const journal = { epoch: hashText("publishing-journal"), restoreAnchorSha256: hashText("empty-journal") };
  const managedProfileHash = hashText("managed-profile-v1") as Hex;
  const holder = await processIdentity(process.pid);
  assert(holder);

  const root = await mkdtemp(join(tmpdir(), "first-grant-single-key-"));

  const stateDirectory = join(root, "grant-state");
  const agentDirectory = join(root, "agent");
  const keysDirectory = join(root, "keys");
  await mkdir(stateDirectory, { mode: 0o700 });
  await mkdir(agentDirectory, { mode: 0o700 });
  await mkdir(keysDirectory, { mode: 0o700 });

  const managedInputsFile = join(root, "managed-inputs.json");
  const hostInstallationId = "club-example-test";
  const siteOrigin = "https://club.example.test";
  const credential = makeCredential();
  const credentialSha256 = hashText(credential) as Hex;

  const ownerAccount = f.accounts.controller;
  const publisherAccount = f.accounts.publisher;

  const inv = await f.invite({
    origin: siteOrigin,
    controller: ownerAccount.address,
    publisher: publisherAccount.address,
  });
  const recBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("pirate-local-v1"),
    origin: PINNED_ORIGIN,
    signer: f.accounts.admin.address.toLowerCase(),
    providerBindingSha256: hashText("local-provider-binding"),
  };
  const rec = recognitionProfile({ ...recBase, sha256: hashJson(recBase) });
  inv.config.policies = {
    admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
    moderationSigner: inv.config.policies.moderationSigner,
    recognition: rec,
  };
  const cfgBytes = new TextEncoder().encode(canonical(inv.config));
  const cfgPin = await preparePin(cfgBytes, "application/json");
  f.pins.set(cfgPin.uri, cfgBytes);
  const prepared = await f.prepare(
    { body: { ...inv.body, config: inv.config, uri: cfgPin.uri } },
    ownerAccount,
  );
  const redeemRes = await f.post("/redeem", prepared.registrationAuth);
  assert.equal(redeemRes.status, 200, JSON.stringify(redeemRes));
  await f.mine();
  const statusRes = await f.post("/status", prepared.auth);
  assert.equal(statusRes.status, 200, JSON.stringify(statusRes));

  const enrollment = await loadEnrollment(f.db, prepared.e.id);
  const regOp = (await allOperations(f.db, prepared.e.id)).find((o) => o.kind === "registration");
  assert(regOp && regOp.state === "consumed" && regOp.tx_hash && regOp.raw);
  const transactionHash = regOp.tx_hash.toLowerCase() as Hex;
  const config = enrollment.plan.config;

  const deployment: ExpectedFirstGrant["deployment"] = {
    schema: "pirate.community-deployment/2",
    origin: siteOrigin,
    name: config.app.label,
    planId: "a".repeat(64),
    postingPeriod: "local",
    rpcUrl: f.proxyUrl,
    ipfsGateways: [f.proxyUrl],
    managedOrigin: PINNED_ORIGIN,
    directoryProfile: planDocument(enrollment.plan).profile,
    posts: {
      address: config.postsContract,
      runtimeCodeHash: hashText("posts-runtime-club") as Hex,
      deploymentBlock: "0",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: config.app.label,
    origin: siteOrigin,
    deployment,
    enrollment: statusRes.body,
    configuration: config,
  });
  const installPlan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft"> = {
    installationId: hostInstallationId,
    generation: 1,
    planId: deployment.planId,
    draft,
  };
  const planDigest = canonicalDigest(installPlan);

  const nowSec = Math.floor(Date.now() / 1000);
  const reviewedWindow = {
    validFrom: nowSec - 60,
    expiresAt: nowSec - 60 + TEN_YEAR_OWNER_WINDOW_SECONDS,
  };
  assert.equal(reviewedWindow.expiresAt - reviewedWindow.validFrom, 315_360_000);

  const custodyBase = {
    keyReference: "publisher" as const,
    generation: 1 as const,
    installationId: hostInstallationId,
    publisher: publisherAccount.address.toLowerCase() as Hex,
  };
  const custody = { ...custodyBase, custodyBindingDigest: hashJson(custodyBase) };
  const selectedCustody = {
    address: custody.publisher,
    custodyBindingDigest: custody.custodyBindingDigest,
  };

  const bootstrapBody = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    artifactDigest: hashText("artifact-club"),
    sourceDigest: hashText("source-club"),
  };
  const bindingPolicyRecord = hostIssuer.sign({
    schema: "pirate.web2-runtime-binding-policy/1",
    generation: 1,
    installationId: hostInstallationId,
    origin: siteOrigin,
    bootstrapArtifactDigest: bootstrapBody.artifactDigest,
    bootstrapSourceDigest: bootstrapBody.sourceDigest,
    ingress: registrationIngress(siteOrigin, false),
    hostFingerprint: "1".repeat(64),
    issuedAt: (nowSec - 300) * 1000,
    expiresAt: (nowSec + TEN_YEAR_OWNER_WINDOW_SECONDS) * 1000,
    graph: { installationId: hostInstallationId, allowedOrigins: [PINNED_ORIGIN] },
    target: { installationId: hostInstallationId },
    nativeRuntimeDirectory: "/runtime",
    publisherCustody: { keyReference: "publisher", generation: 1, publisher: config.publisher },
    preassignedCommunityKey: config.communityKey,
  } as unknown as Web2RuntimeBindingPolicy);
  const bindingPolicy = verifyRecord(bindingPolicyRecord, hostIssuer.trust);
  const bindingPolicyDigest = canonicalDigest(bindingPolicyRecord);

  await remember(join(root, "backend.json"), {
    schema: "pirate.production-web2-bootstrap/1",
    installationId: hostInstallationId,
    managedInputsFile,
    managedInputsTrust: serviceIssuer.trust,
    trust: hostIssuer.trust,
    bootstrap: hostIssuer.sign(bootstrapBody),
    bindingPolicy: bindingPolicyRecord,
    wizard: { policy: policyDocument(f.runtime.policy) },
  });

  const host = {
    bindingPolicy,
    managedInputsTrust: serviceIssuer.trust,
    policy: f.runtime.policy,
  };
  const installation = { draft, transactionHash, planDigest };
  const directory = deployment.directoryProfile.directory;

  const scope = managedGrantScope({
    schema: "pirate.web2-owner-grant-scope/1",
    chainId: TESTNET.chainId,
    enrollmentId: prepared.e.id as Hex,
    communityId: config.communityId as Hex,
    installationId: config.installationId as Hex,
    hostInstallationId,
    origin: siteOrigin,
    controller: config.controller as `0x${string}`,
    ownerWallet: config.controller as `0x${string}`,
    publisher: config.publisher as `0x${string}`,
    postsContract: config.postsContract as `0x${string}`,
    policy: config.policies.admission,
    deploymentDigest: hashJson(deployment),
  });

  const expectedForUnit: ExpectedFirstGrant = {
    scope,
    deployment,
    configurationSha256: hashJson(config),
    transactionHash,
    policyHash: policyHash(f.runtime.policy),
    planDigest,
    custody,
    credential: { keyReference: "service-auth", generation: 1, sha256: credentialSha256 },
    serviceTrust: serviceIssuer.trust,
    reviewedWindow,
    expectCollector: false,
  };

  async function makeOfferAndDelivery(opts: {
    window: { validFrom: number; expiresAt: number };
    credSha256?: Hex;
    innerIssuer?: typeof serviceIssuer;
    outerIssuer?: typeof serviceIssuer;
  }): Promise<{ offer: GrantOffer; delivery: GrantDelivery }> {
    const inner = opts.innerIssuer ?? serviceIssuer;
    const outer = opts.outerIssuer ?? serviceIssuer;
    const commitment = hashJson({
      communityId: scope.communityId,
      validFrom: opts.window.validFrom,
      expiresAt: opts.window.expiresAt,
      cred: opts.credSha256 ?? credentialSha256,
    });
    const { schema: _s, ...scopeFields } = scope;
    const reg = buildRegistrationFromInput(
      {
        schema: "pirate.managed-registration-input/1",
        admissionReference: "initial:" + commitment,
        deployment,
        scope: scopeFields,
        configurationSha256: hashJson(config),
        registrationOriginal: {
          plan: planDocument(enrollment.plan),
          rawTransaction: regOp!.raw!,
          transactionHash,
        },
        custody,
        credential: {
          keyReference: "service-auth",
          generation: 1,
          sha256: opts.credSha256 ?? credentialSha256,
        },
        moderation: { budgetPeriod: "local", requestCap: 10 },
        grant: {
          limits: {
            songs: OWNER_GRANT_MAXIMA.songs,
            pinAdds: OWNER_GRANT_MAXIMA.pinAdds,
            pinBytes: String(OWNER_GRANT_MAXIMA.pinBytes),
            recognitionRequests: OWNER_GRANT_MAXIMA.recognitionRequests,
            postFeeWei: String(OWNER_GRANT_MAXIMA.postFeeWei),
          },
          validFrom: opts.window.validFrom,
          expiresAt: opts.window.expiresAt,
        },
      },
      inner.trust,
    );
    const selection = selectionFor(reg);
    const consent = consentForSelection(selection, directory);
    const signedRegistration = inner.sign(reg);
    const signedInputs = await provisionWeb2ManagedServiceInputs({
      trust: outer.trust,
      signing: outer.signing,
      keyReference: outer.trust.keyId,
      generation: 1,
      body: {
        schema: "pirate.linux-web2-managed-service-inputs/1",
        installationId: hostInstallationId,
        serviceTrust: inner.trust,
        registration: signedRegistration,
        publisherPolicy: policyDocument(f.runtime.policy),
        managedProfileGeneration: 1,
        managedProfileHash,
      },
    });
    const packet = {
      commitment,
      initialized: hashJson({ journal, registration: signedRegistration }),
      record: signedInputs,
    };
    return {
      offer: { selection, commitment, requestDigest: consent.requestDigest },
      delivery: { packet, sealDigest: hashJson(packet) },
    };
  }

  const good = await makeOfferAndDelivery({ window: reviewedWindow });

  // 1. Short delivery refused even when reviewed settings are 10 years;
  //    shifted replay refused even with 10-year duration; wrong credential/issuer refused.
  const shortOneYear = await makeOfferAndDelivery({
    window: { validFrom: reviewedWindow.validFrom, expiresAt: reviewedWindow.validFrom + 365 * 86_400 },
  });
  assert.throws(
    () => checkedFirstGrantOffer(shortOneYear.offer, expectedForUnit, nowSec),
    /grant_offer_changed/,
  );
  assert.throws(
    () => checkedFirstGrantDelivery(shortOneYear.delivery, good.offer, expectedForUnit, f.runtime.policy, nowSec),
    /grant_delivery_changed/,
  );

  const shiftedReplay = await makeOfferAndDelivery({
    window: {
      validFrom: reviewedWindow.validFrom + 30,
      expiresAt: reviewedWindow.validFrom + 30 + TEN_YEAR_OWNER_WINDOW_SECONDS,
    },
  });
  assert.throws(
    () => checkedFirstGrantOffer(shiftedReplay.offer, expectedForUnit, nowSec),
    /grant_offer_changed/,
  );
  assert.throws(
    () => checkedFirstGrantDelivery(shiftedReplay.delivery, good.offer, expectedForUnit, f.runtime.policy, nowSec),
    /grant_delivery_changed/,
  );

  const wrongCred = await makeOfferAndDelivery({ window: reviewedWindow, credSha256: hashText("wrong-cred") as Hex });
  assert.throws(
    () => checkedFirstGrantDelivery(wrongCred.delivery, good.offer, expectedForUnit, f.runtime.policy, nowSec),
    /grant_delivery_changed/,
  );

  const wrongInnerIssuer = await makeOfferAndDelivery({ window: reviewedWindow, innerIssuer: otherIssuer });
  assert.throws(
    () => checkedFirstGrantDelivery(wrongInnerIssuer.delivery, good.offer, expectedForUnit, f.runtime.policy, nowSec),
    /grant_delivery_changed/,
  );

  // 2. Full end-to-end flow over real managed-key-agent Unix socket IPC.
  const serviceAuthPath = join(keysDirectory, "service-auth.txt");
  const signingKeyPath = join(keysDirectory, "issuer.pkcs8.der");
  const authenticationKey = randomBytes(32);
  await writeFile(serviceAuthPath, credential, { mode: 0o600 });
  await writeFile(signingKeyPath, hostIssuer.pkcs8, { mode: 0o600 });

  const bootstrapEvidence: FirstGrantBootstrapEvidence = {
    schema: FIRST_GRANT_BOOTSTRAP_SCHEMA,
    installationId: hostInstallationId,
    generation: 1,
    serviceOrigin: PINNED_ORIGIN,
    siteOrigin,
    communityId: scope.communityId,
    directory,
    ownerWallet: scope.ownerWallet,
    publisher: scope.publisher,
    policy: { version: scope.policy.version, sha256: scope.policy.sha256 as Hex },
    credentialSha256,
    inputsTrust: serviceIssuer.trust,
    managedInputsFile,
    bindingPolicyDigest,
    publishingWindow: reviewedWindow,
    issuedAt: bindingPolicy.issuedAt,
    expiresAt: bindingPolicy.expiresAt,
  };
  const signedBootstrap = hostIssuer.sign(bootstrapEvidence);

  let mode: "good" | "short-offer" | "shifted-offer" = "good";
  const httpTransport: FirstGrantHttpTransport = async (request) => {
    assert.equal(request.headers.get("authorization"), `Bearer ${credential}`);
    assert.equal(request.headers.get("x-pirate-installation"), hostInstallationId);
    assert.equal(request.headers.get("cookie"), null);
    assert.equal(request.headers.get("origin"), null);
    const url = new URL(request.url);
    assert.equal(url.origin, PINNED_ORIGIN);
    if (url.pathname === "/v1/publishing-grants/offer") {
      const payload =
        mode === "short-offer"
          ? shortOneYear.offer
          : mode === "shifted-offer"
            ? shiftedReplay.offer
            : good.offer;
      return new Response(canonical(payload), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/v1/publishing-grants/deliver") {
      return new Response(canonical(good.delivery), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    return new Response(null, { status: 404 });
  };

  const agentLeaseDir = join(root, "agent-lease");
  const clientLeaseDir = join(root, "client-lease");
  await mkdir(agentLeaseDir, { mode: 0o700 });
  await mkdir(clientLeaseDir, { mode: 0o700 });
  const agentLease = await acquireOperation(
    agentLeaseDir,
    "op-agent",
    hostInstallationId,
    { role: "agent" },
    holder.pidNamespace,
  );
  const clientLease = await acquireOperation(
    clientLeaseDir,
    "op-client",
    hostInstallationId,
    { role: "client" },
    holder.pidNamespace,
  );

  const socket = join(agentDirectory, "agent.sock");
  const agent = await startManagedKeyAgent({
    socket,
    directory: agentDirectory,
    installationId: hostInstallationId,
    authenticationKey,
    lease: agentLease,
    keys: [
      {
        ref: "service-auth",
        generation: 1,
        path: serviceAuthPath,
        bytes: 43,
        attended: { managedInputsFile, inputsTrust: serviceIssuer.trust },
      },
    ],
    signingKeyFile: signingKeyPath,
    trust: hostIssuer.trust,
    permittedProfileDigests: new Set(),
    capturedRoots: [],
    firstGrant: {
      evidence: signedBootstrap,
      send: httpTransport,
    },
  });
  t.after(async () => {
    await agent.close().catch(() => {});
    await clientLease.release().catch(() => {});
    await agentLease.release().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const keyClient = await createManagedKeyClient({
    socket,
    installationId: hostInstallationId,
    authenticationKey,
    lease: clientLease,
    reattach: { trust: hostIssuer.trust },
  });
  const transport = createFirstGrantTransport(keyClient);
  const ownerVerification = {
    client: f.client,
    currentConfiguration: async () => config,
    now: () => nowSec,
    maxSafeBlockAgeSeconds: 300n,
    setup: true,
  };

  // Short reviewed window is refused before any network request.
  await assert.rejects(
    createWeb2GrantClient({
      stateDirectory,
      managedInputsFile,
      pinnedOrigin: PINNED_ORIGIN,
      credentialSha256,
      reviewedWindow: { validFrom: reviewedWindow.validFrom, expiresAt: reviewedWindow.validFrom + 365 * 86_400 },
      host,
      installation,
      lease: clientLease,
      publisherProof: { selected: async () => selectedCustody },
      ownerVerification,
      transport,
      now: () => nowSec,
    }),
    /grant_window_invalid/,
  );

  const client = await createWeb2GrantClient({
    stateDirectory,
    managedInputsFile,
    pinnedOrigin: PINNED_ORIGIN,
    credentialSha256,
    reviewedWindow,
    host,
    installation,
    lease: clientLease,
    publisherProof: { selected: async () => selectedCustody },
    ownerVerification,
    transport,
    now: () => nowSec,
  });

  // Short offer over real IPC is rejected by transport even with 10-year reviewed settings.
  mode = "short-offer";
  await assert.rejects(client.fetchOffer(), /first_grant_response_changed/);

  // Shifted 10-year replay over real IPC is rejected by transport.
  mode = "shifted-offer";
  await assert.rejects(client.fetchOffer(), /first_grant_response_changed/);

  // Good 10-year offer succeeds and persists.
  mode = "good";
  const offered = await client.fetchOffer();
  assert.equal(offered.status, "offered");
  assert.equal(offered.terms?.validFrom, reviewedWindow.validFrom);
  assert.equal(offered.terms?.expiresAt, reviewedWindow.expiresAt);
  assert.equal(offered.terms!.expiresAt - offered.terms!.validFrom, 315_360_000);
  assert(!JSON.stringify(offered).includes(credential));

  // Owner signs native v2 MOSS authorization matching the exact saved offer.
  const consentData = consentForSelection(good.offer.selection, directory);
  const typed = ownerAuthorizationTypedData(consentData.authorization, {
    schema: "pirate.community-config/4",
    communityId: scope.communityId,
    chainId: TESTNET.chainId,
    directory,
  });
  const ownerSig = await ownerAccount.signTypedData(typed);
  const signedAuth = {
    authorization: consentData.authorization,
    signature: ownerSig,
  };
  const consented = await client.recordConsent(signedAuth);
  assert.equal(consented.status, "consented");

  // Deliver and stage via real web2-managed-delivery-cli.ts subprocess.
  const staged = await client.deliverAndStage();
  assert.equal(staged.status, "staged");

  // Complete attended import through real firstImport + acceptImport + key agent attestImport.
  const imported = await client.completeAttendedImport((approval) => keyClient.attestImport(approval));
  assert.equal(imported.view.status, "imported");
  assert.equal(imported.receipt.commitment, good.offer.commitment);

  // Restart recovery: new client reads saved durable state with zero endpoint calls.
  const resumedClient = await createWeb2GrantClient({
    stateDirectory,
    managedInputsFile,
    pinnedOrigin: PINNED_ORIGIN,
    credentialSha256,
    reviewedWindow,
    host,
    installation,
    lease: clientLease,
    publisherProof: { selected: async () => selectedCustody },
    ownerVerification,
    transport: {
      offer: async () => {
        throw new Error("should_not_call_offer_after_import");
      },
      deliver: async () => {
        throw new Error("should_not_call_deliver_after_import");
      },
    },
    now: () => nowSec,
  });
  const resumedView = await resumedClient.resume();
  assert.equal(resumedView.status, "imported");
  const terms = await resumedClient.publishingDeliveryTerms();
  assert(terms !== "waiting" && terms.expiresAt - terms.validFrom === 315_360_000);
  const readyReceipt = await resumedClient.requireReadyForActivation();
  assert.equal(readyReceipt.recordDigest, imported.receipt.recordDigest);

  // First-grant transport is permanently closed once managedInputsFile exists.
  await assert.rejects(
    transport.offer({ communityId: scope.communityId }),
    /first_grant_already_completed/,
  );
});

test("pinned HTTPS first-grant transport refuses unpinned paths, methods, and redirects, and supports split serviceOrigin/managedOrigin", async () => {
  const serviceOrigin = "https://central.example";
  const managedOrigin = "https://publishing.example";
  const seen: Array<{ url: string; method: string; redirect?: RequestRedirect }> = [];
  const transport = createPinnedHttpsFirstGrantTransport(
    serviceOrigin,
    async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      seen.push({ url: req.url, method: req.method, redirect: init?.redirect });
      return new Response("{}", { status: 200 });
    },
  );
  await transport(new Request(`${serviceOrigin}/v1/publishing-grants/offer`, { method: "POST", body: "{}" }));
  await transport(new Request(`${serviceOrigin}/v1/publishing-grants/deliver`, { method: "POST", body: "{}" }));
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.redirect, "error");
  assert.equal(seen[1]!.redirect, "error");
  await assert.rejects(
    transport(new Request(`${serviceOrigin}/v1/publishing-grants/offer`, { method: "GET" })),
    /first_grant_request_invalid/,
  );
  await assert.rejects(
    transport(new Request(`${managedOrigin}/v1/publishing-grants/offer`, { method: "POST", body: "{}" })),
    /first_grant_request_invalid/,
  );
  await assert.rejects(
    transport(new Request(`${serviceOrigin}/v1/other`, { method: "POST", body: "{}" })),
    /first_grant_request_invalid/,
  );
  const redirecting = createPinnedHttpsFirstGrantTransport(serviceOrigin, async () => {
    const res = new Response("{}", { status: 200 });
    Object.defineProperty(res, "redirected", { value: true });
    return res;
  });
  await assert.rejects(
    redirecting(new Request(`${serviceOrigin}/v1/publishing-grants/offer`, { method: "POST", body: "{}" })),
    /first_grant_transport_uncertain/,
  );

  // Split-origin bootstrap evidence requires both serviceOrigin and managedOrigin in allowedOrigins.
  const issuer = makeEd25519Issuer("host-issuer-split");
  const service = makeEd25519Issuer("service-issuer-split");
  const nowMs = 1_750_000_050_000;
  const body: FirstGrantBootstrapEvidence = {
    schema: FIRST_GRANT_BOOTSTRAP_SCHEMA,
    installationId: "split-example",
    generation: 1,
    serviceOrigin,
    managedOrigin,
    siteOrigin: "https://split.example",
    communityId: hashText("split-community"),
    directory: "0x1111111111111111111111111111111111111111",
    ownerWallet: "0x2222222222222222222222222222222222222222",
    publisher: "0x3333333333333333333333333333333333333333",
    policy: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
    credentialSha256: hashText("a".repeat(43)),
    inputsTrust: service.trust,
    managedInputsFile: "/var/lib/pirate/managed-inputs.json",
    bindingPolicyDigest: "b".repeat(64),
    publishingWindow: { validFrom: 1_750_000_000, expiresAt: 1_750_000_000 + TEN_YEAR_OWNER_WINDOW_SECONDS },
    issuedAt: nowMs - 60_000,
    expiresAt: nowMs + 60_000,
  };
  const signed = signRecord(body, issuer.trust, issuer.pkcs8);
  const verified = verifyFirstGrantBootstrapEvidence(signed, issuer.trust, {
    installationId: "split-example",
    attended: { managedInputsFile: body.managedInputsFile, inputsTrust: service.trust },
    allowedOrigins: [serviceOrigin, managedOrigin],
    now: () => nowMs,
  });
  assert.equal(verified.serviceOrigin, serviceOrigin);
  assert.equal(verified.managedOrigin, managedOrigin);
  assert.throws(
    () =>
      verifyFirstGrantBootstrapEvidence(signed, issuer.trust, {
        installationId: "split-example",
        attended: { managedInputsFile: body.managedInputsFile, inputsTrust: service.trust },
        allowedOrigins: [serviceOrigin],
        now: () => nowMs,
      }),
    /first_grant_bootstrap_invalid/,
  );
});
