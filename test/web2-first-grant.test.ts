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
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { signingWire } from "../apps/community-wizard/src/web2-moss-window.ts";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, readPrivateJSON, signRecord, verifyRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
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
import { createWeb2GrantClient, GrantTransportUnknown } from "../deploy/linux/web2-grant-client.ts";
import {
  createFirstGrantTransport,
  createPinnedHttpsFirstGrantTransport,
  FIRST_GRANT_BOOTSTRAP_SCHEMA,
  verifyFirstGrantBootstrapEvidence,
  type FirstGrantBootstrapEvidence,
  type FirstGrantHttpTransport,
} from "../deploy/linux/web2-grant-transport.ts";
import { startWeb2HostAgent } from "../deploy/linux/web2-host-agent.ts";
import { composeHost, type HostFacts } from "../deploy/linux/web2-host-compose.ts";
import { initWeb2HostIssuer, signWeb2HostProvisionAttempt } from "../deploy/linux/web2-host-issuer.ts";
import { createHostIdentities, createServiceCredential } from "../deploy/linux/web2-host-keys.ts";
import { runWeb2HostProvision } from "../deploy/linux/web2-host-provision.ts";
import { remember } from "../deploy/linux/web2-managed-record.ts";
import { createWeb2ManagedServiceInputs, provisionWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { selectedWeb2Network } from "../deploy/linux/web2-network-profile.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { serviceInterfaceBytes } from "../deploy/linux/web2-service-interface.ts";
import { buildRegistrationFromInput } from "../harness/managed-registration-cli.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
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
import { provisionRuntime } from "./fixtures/web2-provision-runtime.ts";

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

const execFileAsync = promisify(execFile);

async function buildStubBootstrapRelease(releaseRoot: string): Promise<Web2BootstrapRelease> {
  const migrationsDir = join(process.cwd(), "apps/community-wizard/infra/migrations");
  const migrationNames = communityMigrations(await readdir(migrationsDir), {
    rewards: true, ownerPublishing: true, v4: true, rewardClosure: true,
    media: true, dance: true, quicknet: true, privateDance: true, liveSwarm: true, studyGraderV5: true,
  });
  const { stdout } = await execFileAsync(
    "/usr/bin/python3",
    ["-B", join(process.cwd(), "deploy/linux/split-migrations.py"), migrationsDir, JSON.stringify(migrationNames)],
    { maxBuffer: 64 * 1024 ** 2 },
  );
  const migrations = JSON.parse(stdout) as { name: string; sha256: string }[];
  const migrationPlanJson = JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations });
  const relFiles: Record<string, string> = {
    "toolchain/node": "#!/bin/sh\nexit 0\n",
    "toolchain/node_modules/tsx/package.json": JSON.stringify({ name: "tsx", version: "4.20.6" }),
    "toolchain/node_modules/tsx/dist/loader.mjs": "export {};\n",
    "wizard/index.html": "<!doctype html><title>Wizard</title>\n",
    "application.mjs": "export {};\n",
    "operator.mjs": "export {};\n",
    "dance-renderer.mjs": "export {};\n",
    "queue.mjs": "export {};\n",
    "maintenance.mjs": "export {};\n",
    "database.worker.js": "export {};\n",
    "bucket.worker.js": "export {};\n",
    "object-entry.worker.js": "export {};\n",
    "shared.worker.js": "export {};\n",
    "zod.worker.js": "export {};\n",
    "assets.worker.mjs": "export {};\n",
    "asset-index.json": "{}\n",
    "egress-policy.worker.mjs": "export {};\n",
    "deny.worker.mjs": "export {};\n",
    "full-gateway.worker.mjs": "export {};\n",
    "full-startup.worker.mjs": "export {};\n",
    "selected-handler-observer.worker.mjs": "export {};\n",
    "maintenance.bootstrap.mjs": "export {};\n",
    "cold-reconcile.worker.mjs": "export {};\n",
    workerd: "stub-workerd\n",
    "workerd.capnp": "# stub\n",
    "full-launch.mjs": "export {};\n",
    "migration-plan.json": migrationPlanJson,
    "service-interface.json": Buffer.from(serviceInterfaceBytes).toString("utf8"),
    "source/package.json": JSON.stringify({ name: "pirate-operators", type: "module" }),
    "source/backend.ts": 'export { createWeb2BootstrapInputs } from "./deploy/linux/web2-production-bootstrap.ts";\n',
    "source/services/community-application.ts": "export {};\n",
    "source/services/linux-community.ts": "export {};\n",
    "source/deploy/linux/local-install-main.ts": "export {};\n",
    "source/deploy/linux/local-installation.ts": "export {};\n",
    "source/deploy/linux/web2-local-installation.ts": "export {};\n",
    "source/deploy/linux/web2-launch.ts": "export {};\n",
    "source/deploy/linux/web2-service.ts": "export {};\n",
    "source/deploy/linux/web2-service-boot.ts": "export {};\n",
    "source/deploy/linux/web2-runtime-binding.ts": "export {};\n",
    "source/packages/community/web2-native-business-binding.ts": "export {};\n",
  };
  for (const row of migrations) {
    relFiles["sql/" + row.name] = await readFile(join(migrationsDir, row.name), "utf8");
  }
  const files: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  const dirs = new Set<string>([releaseRoot]);
  await mkdir(releaseRoot, { recursive: true, mode: 0o755 });
  for (const [rel, content] of Object.entries(relFiles)) {
    const full = join(releaseRoot, rel);
    let cur = dirname(full);
    while (cur.startsWith(releaseRoot)) {
      dirs.add(cur);
      if (cur === releaseRoot) break;
      cur = dirname(cur);
    }
    await mkdir(dirname(full), { recursive: true, mode: 0o755 });
    await writeFile(full, content, { mode: 0o444 });
    const digest = createHash("sha256").update(content).digest("hex");
    files[rel] = digest;
    if (rel.startsWith("source/")) sourceHashes[rel.slice(7)] = digest;
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    await chmod(dir, 0o555);
  }
  return {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: files["toolchain/node"]!,
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files,
    sourceHashes,
    artifactDigest: ("0x" + canonicalDigest(files)) as Hex,
    sourceDigest: ("0x" + canonicalDigest(sourceHashes)) as Hex,
    imageId: "sha256:" + "c".repeat(64),
  };
}

async function thawDirTree(root: string): Promise<void> {
  await chmod(root, 0o755).catch(() => {});
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) await thawDirTree(full);
    else await chmod(full, 0o644).catch(() => {});
  }
}

test("generated compose -> issuer -> provision host config wires firstGrant into agent.json and backend.json, recovers lost deliver response, and preserves legacy hosts", async (t) => {
  const cleanups: Array<() => Promise<void> | void> = [];
  t.after(async () => {
    for (const fn of [...cleanups].reverse()) {
      await fn();
    }
  });
  const serviceOrigin = "https://central.example.test";
  const notice = "Testnet shared community setup notice.";
  const f = await hostedFixture(
    {
      serviceOrigin,
      noticeSha256: hashText(notice),
      controllerInitialWei: "0",
      publisherInitialWei: "0",
    },
    { chainId: TESTNET.chainId },
  );
  cleanups.push(() => f.close());

  const root = await mkdtemp(join(tmpdir(), "fg-gen-"));
  const releaseRoot = join(root, "rel");
  cleanups.push(async () => {
    await thawDirTree(releaseRoot);
    await rm(root, { recursive: true, force: true });
  });

  const bootstrap = await buildStubBootstrapRelease(releaseRoot);
  const stateDir = join(root, "st");
  const keysDir = join(root, "k");
  const publicDir = join(root, "pub");
  const binDir = join(root, "bin");
  for (const d of [
    publicDir,
    join(stateDir, "inputs"),
    join(stateDir, "plans"),
    join(stateDir, "control"),
    join(stateDir, "wizard"),
    join(stateDir, "pairing"),
    join(stateDir, "provision"),
    join(stateDir, "service", "service-secrets"),
    join(keysDir, "roles"),
    join(keysDir, "signed"),
    join(keysDir, "agent", "control"),
    join(keysDir, "agent", "socket"),
    join(keysDir, "agent", "handoff"),
    join(root, "run"),
    join(root, "client-lease"),
    binDir,
  ]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
  }
  const fakeDocker = join(binDir, "docker");
  const fakeCaddy = join(binDir, "caddy");
  const fakeCa = join(binDir, "ca.pem");
  await writeFile(fakeDocker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(fakeCaddy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(fakeCa, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n", { mode: 0o600 });

  const hostname = "gen.community.example";
  const installationId = "gen-community-example";
  const origin = "https://" + hostname;
  const managedOrigin = "https://publishing.example.test";
  const ownerAccount = f.accounts.controller;
  const publisherAccount = f.accounts.publisher;
  const controller = ownerAccount.address.toLowerCase() as Hex;
  const publisher = publisherAccount.address.toLowerCase() as Hex;

  const recBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("pirate-gen-v1"),
    origin: "https://recognition.example.test",
    signer: f.accounts.admin.address.toLowerCase(),
    providerBindingSha256: hashText("gen-recognition-binding"),
  };
  const recognition = recognitionProfile({ ...recBase, sha256: hashJson(recBase) });

  // Register this community on the disposable Anvil 6343 chain first so communityKey/communityId/publisher match live chain state.
  const inv = await f.invite({
    origin,
    controller: ownerAccount.address,
    publisher: publisherAccount.address,
  });
  inv.config.policies = {
    admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
    moderationSigner: inv.config.policies.moderationSigner,
    recognition,
  };
  const cfgBytes = new TextEncoder().encode(canonical(inv.config));
  const cfgPin = await preparePin(cfgBytes, "application/json");
  f.pins.set(cfgPin.uri, cfgBytes);
  const preparedEnr = await f.prepare(
    { body: { ...inv.body, config: inv.config, uri: cfgPin.uri } },
    ownerAccount,
  );
  const redeemRes = await f.post("/redeem", preparedEnr.registrationAuth);
  assert.equal(redeemRes.status, 200, JSON.stringify(redeemRes));
  await f.mine();
  const statusRes = await f.post("/status", preparedEnr.auth);
  assert.equal(statusRes.status, 200, JSON.stringify(statusRes));
  const enrollment = await loadEnrollment(f.db, preparedEnr.e.id);
  const regOp = (await allOperations(f.db, preparedEnr.e.id)).find((op) => op.kind === "registration");
  assert(regOp && regOp.state === "consumed" && regOp.tx_hash && regOp.raw);
  const transactionHash = regOp.tx_hash.toLowerCase() as Hex;
  const config = enrollment.plan.config;
  const communityKey = config.communityKey as Hex;

  const issuerDir = join(keysDir, "issuer");
  const hostIssuer = await initWeb2HostIssuer({
    issuerDir,
    keyId: installationId,
    excludeRoots: [stateDir, releaseRoot],
  });
  const baseIdentities = await createHostIdentities({
    record: publicDir,
    inputs: join(stateDir, "inputs"),
    roles: join(keysDir, "roles"),
    hostname,
    communityKey,
  });
  const identities = {
    ...baseIdentities,
    communityId: config.communityId as Hex,
    addresses: { ...baseIdentities.addresses, publisher },
  };
  const publisherPrivHex = Array.from({ length: 6 }, (_, i) => (i + 1).toString(16).padStart(64, "0")).find(
    (h) => privateKeyToAccount(("0x" + h) as Hex).address.toLowerCase() === publisher,
  );
  assert(publisherPrivHex);
  await writeFile(join(keysDir, "roles", "publisher.bin"), Buffer.from(publisherPrivHex, "hex"), { mode: 0o600 });
  const credInfo = await createServiceCredential(join(keysDir, "roles", "service-auth.txt"));
  const credential = (await readFile(join(keysDir, "roles", "service-auth.txt"), "utf8")).trim();

  const serviceIssuer = makeEd25519Issuer("central-service-issuer");
  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const reviewedWindow = { validFrom: nowSec - 60, expiresAt: nowSec - 60 + TEN_YEAR_OWNER_WINDOW_SECONDS };
  const hostPolicy = f.runtime.policy;
  const policyDoc = policyDocument(hostPolicy);
  const servicesDoc = {
    schema: "pirate.web2-host-services/1",
    chainRpcUrl: "https://rpc.example.test",
    signing: { origin: "https://signing.example.test", closureSha256: hashText("closure") },
    managedInputsTrust: serviceIssuer.trust,
    enrollment: { notice, policy: policyDoc },
    deployment: {
      freshness: { maxSafeBlockAgeSeconds: 300 },
      ipfsGateways: ["https://gateway.example.test"],
      managedOrigin,
      postingPeriod: { durationSeconds: 3600 },
      posts: { maxSizeBytes: 1024 * 1024, maxPerPeriod: 100 },
    },
    signingKeyId: "feed-key-1",
    moderationSigner: f.accounts.admin.address.toLowerCase(),
    recognition,
    controller,
    publishingWindow: reviewedWindow,
    communityId: identities.communityId,
    funding: { publisherMinimumWei: "100000000000000" },
  };
  const runtimeDir = await provisionRuntime(t);
  const baseFacts: HostFacts = {
    schema: "pirate.web2-host-facts/1",
    installationId,
    hostname,
    serverIpv4: "93.184.216.34",
    serviceUser: "pirate",
    features: [],
    paths: {
      state: stateDir,
      plans: join(stateDir, "plans"),
      keys: keysDir,
      runtime: runtimeDir,
      issuer: issuerDir,
      signed: join(keysDir, "signed"),
      systemd: "/etc/systemd/system",
      canonicalCa: fakeCa,
      caddy: fakeCaddy,
      docker: fakeDocker,
      dockerSocket: "/run/docker.sock",
      tools: releaseRoot,
    },
    ports: { front: 8789, inner: 8790, upstream: 31443 },
    units: { web: "pirate-web2-gen.service", agent: "pirate-web2-gen-agent.service" },
    containerName: "pirate-gen",
    network: "n".repeat(64),
    daemonId: "ENGINE",
    containerConfig: { User: "1000:1000" },
  };

  // 1. Legacy host (no serviceCredentialSha256) omits firstGrant completely.
  const legacyComposed = await composeHost({
    facts: baseFacts,
    services: servicesDoc,
    identities,
    bootstrap,
    issuer: hostIssuer,
    now: nowMs,
  });
  assert.equal(legacyComposed.provision.firstGrant, undefined);
  assert.equal(legacyComposed.agent.firstGrant, undefined);

  // 2. Shared host (with serviceCredentialSha256 + 10-year window) emits firstGrant in provision & agent.
  const sharedComposed = await composeHost({
    facts: { ...baseFacts, serviceCredentialSha256: credInfo.sha256 },
    services: servicesDoc,
    identities,
    bootstrap,
    issuer: hostIssuer,
    now: nowMs,
  });
  assert(sharedComposed.provision.firstGrant);
  assert.equal(sharedComposed.provision.firstGrant.serviceOrigin, serviceOrigin);
  assert.equal(sharedComposed.provision.firstGrant.managedOrigin, managedOrigin);
  assert.equal(sharedComposed.provision.firstGrant.credentialSha256, credInfo.sha256);
  assert.deepEqual(sharedComposed.provision.firstGrant.publishingWindow, reviewedWindow);
  assert.deepEqual(sharedComposed.agent.firstGrant, {
    evidenceFile: join(keysDir, "signed", "first-grant-bootstrap.json"),
    allowLiveHttps: true,
  });
  assert.equal(sharedComposed.temporaryAgent.firstGrant, undefined);

  // Drop systemd + temporaryAgent for offline unitless provision run.
  const provisionCfg = { ...sharedComposed.provision };
  delete provisionCfg.systemd;
  delete provisionCfg.temporaryAgent;
  const provisionPath = join(root, "provision.json");
  await writeFile(provisionPath, JSON.stringify(provisionCfg), { mode: 0o600 });

  // 3. Prepare -> Sign (same host issuer signs bootstrap, binding-policy, AND first-grant-bootstrap) -> Provision.
  const prepared = (await runWeb2HostProvision(provisionPath, "prepare", {
    attemptId: "setup-1",
    now: () => nowMs,
  })) as { commitmentDigest: string };
  const bootstrapOut = join(keysDir, "signed", "bootstrap.json");
  const bindingPolicyOut = join(keysDir, "signed", "binding-policy.json");
  const signResult = await signWeb2HostProvisionAttempt({
    issuerDir,
    provisionConfigFile: provisionPath,
    attemptId: "setup-1",
    expectedCommitmentDigest: prepared.commitmentDigest,
    bootstrapOutFile: bootstrapOut,
    bindingPolicyOutFile: bindingPolicyOut,
    now: () => nowMs,
  });
  assert.equal(signResult.files.firstGrant, "created");
  assert.equal(signResult.paths.firstGrantOut, join(keysDir, "signed", "first-grant-bootstrap.json"));

  await runWeb2HostProvision(provisionPath, "provision", {
    attemptId: "setup-1",
    bootstrapSignatureFile: bootstrapOut,
    bindingPolicySignatureFile: bindingPolicyOut,
    now: () => nowMs,
  });

  // 4. Verify generated backend.json carries firstGrant and agent.json starts with generated evidence file.
  const backendPath = join(stateDir, "service", "service-secrets", "backend.json");
  const generatedBackend = await readPrivateJSON<{
    managedInputsFile: string;
    managedInputsTrust: TrustAnchor;
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    firstGrant?: {
      stateDirectory: string;
      serviceOrigin: string;
      managedOrigin: string;
      credentialSha256: Hex;
      publishingWindow: { validFrom: number; expiresAt: number };
    };
  }>(backendPath, 16 * 1024 ** 2);
  assert(generatedBackend.firstGrant);
  assert.equal(generatedBackend.firstGrant.serviceOrigin, serviceOrigin);
  assert.equal(generatedBackend.firstGrant.managedOrigin, managedOrigin);
  assert.equal(generatedBackend.firstGrant.credentialSha256, credInfo.sha256);
  assert.deepEqual(generatedBackend.firstGrant.publishingWindow, reviewedWindow);

  const agentCfg = { ...sharedComposed.agent };
  delete agentCfg.systemd;
  const agentPath = join(root, "agent.json");
  await writeFile(agentPath, JSON.stringify(agentCfg), { mode: 0o600 });

  const deployment: ExpectedFirstGrant["deployment"] = {
    schema: "pirate.community-deployment/2",
    origin,
    name: config.app.label,
    planId: "b".repeat(64),
    postingPeriod: "local",
    rpcUrl: f.proxyUrl,
    ipfsGateways: ["https://gateway.example.test"],
    managedOrigin,
    directoryProfile: planDocument(enrollment.plan).profile,
    posts: {
      address: config.postsContract,
      runtimeCodeHash: hashText("posts-runtime-gen") as Hex,
      deploymentBlock: "0",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: config.app.label,
    origin,
    deployment,
    enrollment: statusRes.body,
    configuration: config,
  });
  const installPlan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft"> = {
    installationId,
    generation: 1,
    planId: deployment.planId,
    draft,
  };
  const planDigest = canonicalDigest(installPlan);
  const scope = managedGrantScope({
    schema: "pirate.web2-owner-grant-scope/1",
    chainId: TESTNET.chainId,
    enrollmentId: preparedEnr.e.id as Hex,
    communityId: config.communityId as Hex,
    installationId: config.installationId as Hex,
    hostInstallationId: installationId,
    origin,
    controller: config.controller as `0x${string}`,
    ownerWallet: config.controller as `0x${string}`,
    publisher: config.publisher as `0x${string}`,
    postsContract: config.postsContract as `0x${string}`,
    policy: config.policies.admission,
    deploymentDigest: hashJson(deployment),
  });
  const custodyBase = { keyReference: "publisher" as const, generation: 1 as const, installationId, publisher };
  const selectedCustody = { address: publisher, custodyBindingDigest: hashJson(custodyBase) };
  const custody = { ...custodyBase, custodyBindingDigest: selectedCustody.custodyBindingDigest };
  const commitment = hashJson({
    communityId: scope.communityId,
    validFrom: reviewedWindow.validFrom,
    expiresAt: reviewedWindow.expiresAt,
    cred: credInfo.sha256,
  });
  const { schema: _genSchema, ...scopeFields } = scope;
  const reg = buildRegistrationFromInput(
    {
      schema: "pirate.managed-registration-input/1",
      admissionReference: "initial:" + commitment,
      deployment,
      scope: scopeFields,
      configurationSha256: hashJson(config),
      registrationOriginal: {
        plan: planDocument(enrollment.plan),
        rawTransaction: regOp.raw,
        transactionHash,
      },
      custody,
      credential: { keyReference: "service-auth", generation: 1, sha256: credInfo.sha256 },
      moderation: { budgetPeriod: "local", requestCap: 10 },
      grant: {
        limits: {
          songs: OWNER_GRANT_MAXIMA.songs,
          pinAdds: OWNER_GRANT_MAXIMA.pinAdds,
          pinBytes: String(OWNER_GRANT_MAXIMA.pinBytes),
          recognitionRequests: OWNER_GRANT_MAXIMA.recognitionRequests,
          postFeeWei: String(OWNER_GRANT_MAXIMA.postFeeWei),
        },
        validFrom: reviewedWindow.validFrom,
        expiresAt: reviewedWindow.expiresAt,
      },
    },
    serviceIssuer.trust,
  );
  const selection = selectionFor(reg);
  const consentData = consentForSelection(selection, deployment.directoryProfile.directory);
  const signedRegistration = serviceIssuer.sign(reg);
  const inputsRecord = await provisionWeb2ManagedServiceInputs({
    trust: serviceIssuer.trust,
    signing: serviceIssuer.signing,
    keyReference: serviceIssuer.trust.keyId,
    generation: 1,
    body: {
      schema: "pirate.linux-web2-managed-service-inputs/1",
      installationId,
      serviceTrust: serviceIssuer.trust,
      registration: signedRegistration,
      publisherPolicy: policyDoc,
      managedProfileGeneration: 1,
      managedProfileHash: hashText("managed-profile-v1") as Hex,
    },
  });
  const deliveryPacket = {
    commitment,
    initialized: hashJson({ ok: true, registration: signedRegistration }),
    record: inputsRecord,
  };
  const deliveryBody = { packet: deliveryPacket, sealDigest: hashJson(deliveryPacket) };

  // Simulate split central service: deliver commits on first attempt then drops response (lost reply),
  // and replays identical sealed packet on retry.
  let deliverCalls = 0;
  let attachCalls = 0;
  const firstGrantTransport: FirstGrantHttpTransport = async (req) => {
    assert.equal(req.headers.get("authorization"), `Bearer ${credential}`);
    assert.equal(req.headers.get("x-pirate-installation"), installationId);
    if (req.url === `${serviceOrigin}/v1/publishing-grants/offer`) {
      return new Response(
        JSON.stringify({ selection, commitment, requestDigest: consentData.requestDigest }),
        {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        },
      );
    }
    if (req.url === `${serviceOrigin}/v1/publishing-grants/deliver`) {
      deliverCalls++;
      if (deliverCalls === 1) {
        // Server committed delivery, then response was lost in transit!
        throw new Error("simulated_lost_delivery_response");
      }
      return new Response(JSON.stringify(deliveryBody), {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  // Start the REAL persistent host agent from the generated agent.json (NO options.firstGrant!).
  const hostAgent = await startWeb2HostAgent(agentPath, {
    firstGrantTransport,
    clock: { now: () => nowMs },
  });
  let hostAgentClosed = false;
  const closeHostAgent = async () => {
    if (!hostAgentClosed) {
      hostAgentClosed = true;
      await hostAgent.close();
    }
  };
  cleanups.push(closeHostAgent);
  const holder = await processIdentity(process.pid);
  assert(holder);
  const clientLease = await acquireOperation(
    join(stateDir, "control"),
    "fg-gen-client",
    installationId,
    holder,
    holder.pidNamespace,
  );
  const channelAuth = await readFile(sharedComposed.agent.keyAuthenticationFile);
  const keyClient = await createManagedKeyClient({
    socket: hostAgent.socket,
    installationId,
    authenticationKey: channelAuth,
    lease: clientLease,
    clock: { now: () => nowMs },
  });
  cleanups.push(() => keyClient.dispose());

  const grantClient = await createWeb2GrantClient({
    stateDirectory: generatedBackend.firstGrant.stateDirectory,
    managedInputsFile: generatedBackend.managedInputsFile,
    pinnedOrigin: generatedBackend.firstGrant.managedOrigin,
    credentialSha256: generatedBackend.firstGrant.credentialSha256,
    reviewedWindow: generatedBackend.firstGrant.publishingWindow,
    host: {
      bindingPolicy: generatedBackend.bindingPolicy.body,
      managedInputsTrust: generatedBackend.managedInputsTrust,
      policy: hostPolicy,
    },
    installation: { draft, transactionHash, planDigest },
    lease: clientLease,
    publisherProof: { selected: async () => selectedCustody },
    ownerVerification: {
      client: f.client,
      currentConfiguration: async () => config,
      now: () => nowSec,
      maxSafeBlockAgeSeconds: 300n,
      setup: true,
    },
    transport: createFirstGrantTransport(keyClient),
    now: () => nowSec,
  });

  await grantClient.fetchOffer();
  const ownerSig = await ownerAccount.signTypedData(
    ownerAuthorizationTypedData(consentData.authorization, {
      schema: "pirate.community-config/4",
      communityId: scope.communityId,
      chainId: TESTNET.chainId,
      directory: deployment.directoryProfile.directory,
    }),
  );
  await grantClient.recordConsent({ authorization: consentData.authorization, signature: ownerSig });

  // First deliver loses the response; retry replays the identical sealed packet cleanly!
  await assert.rejects(grantClient.deliverAndStage(), (err: unknown) => err instanceof GrantTransportUnknown);
  assert.equal(deliverCalls, 1);
  const staged = await grantClient.deliverAndStage();
  assert.equal(deliverCalls, 2);
  assert.equal(staged.status, "staged");

  const imported = await grantClient.completeAttendedImport((approval) => keyClient.attestImport(approval));
  assert.equal(imported.view.status, "imported");

  // Open the freshly imported managedInputsFile and complete first attachment against split managedOrigin!
  const installedRecord = await readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(
    generatedBackend.managedInputsFile,
    16 * 1024 ** 2,
  );
  const managed = await createWeb2ManagedServiceInputs({
    record: installedRecord,
    trust: generatedBackend.managedInputsTrust,
    key: keyClient,
    lease: clientLease,
    now: () => nowSec,
    currentInstalled: async () => installedRecord,
    transport: async (req) => {
      const parsed = new URL(req.url);
      assert.equal(parsed.origin, managedOrigin);
      assert.equal(req.headers.get("authorization"), `Bearer ${credential}`);
      if (parsed.pathname.endsWith("/prepare")) {
        return new Response(JSON.stringify(selection), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      attachCalls++;
      return new Response(
        JSON.stringify({
          selectionDigest: selection.selectionDigest,
          grantDigest: reg.grant.sha256,
          admissionReference: selection.admissionReference,
          state: "attached",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const preparedSel = await managed.managedGrant.prepare(scope);
  assert.equal(preparedSel.selectionDigest, selection.selectionDigest);
  const attached = await managed.managedGrant.attach(selection.selectionDigest);
  assert.equal(attached.state, "attached");
  assert.equal(attachCalls, 1);

  // Verify real host agent application-release signing with approved SERVICE_CREDENTIAL_SHA256 binding:
  // accepts exact match, refuses missing field, wrong digest, zero digest, or extra field.
  const appReleaseClient = await createManagedKeyClient({
    socket: hostAgent.socket,
    installationId,
    authenticationKey: channelAuth,
    lease: clientLease,
    web2SigningDirectory: join(keysDir, "agent", "handoff"),
    clock: { now: () => nowMs },
  });
  const baseAppRelease = {
    schema: "pirate.complete-linux-web2-release/1" as const,
    artifactDigest: bootstrap.artifactDigest,
    sourceDigest: bootstrap.sourceDigest,
    graph: {
      installationId,
      durableScope: sharedComposed.provision.bindingPolicyBody.graph.durableScope,
      directoryRuntimeBinding: canonical(deployment),
    },
  };
  const signedSharedAppRelease = await appReleaseClient.signWeb2Record({
    purpose: "application-release",
    generation: 1,
    body: { ...baseAppRelease, serviceCredentialSha256: credInfo.sha256 },
  });
  assert.equal(
    (signedSharedAppRelease as { body: { serviceCredentialSha256?: string } }).body.serviceCredentialSha256,
    credInfo.sha256,
  );
  // Refuses missing serviceCredentialSha256 relative to approved binding.
  await assert.rejects(
    appReleaseClient.signWeb2Record({ purpose: "application-release", generation: 1, body: baseAppRelease }),
    /web2_record_signing_denied/,
  );
  // Refuses different digest, zero digest, and extra fields.
  await assert.rejects(
    appReleaseClient.signWeb2Record({
      purpose: "application-release",
      generation: 1,
      body: { ...baseAppRelease, serviceCredentialSha256: ("0x" + "f".repeat(64)) as Hex },
    }),
    /web2_record_signing_denied/,
  );
  await assert.rejects(
    appReleaseClient.signWeb2Record({
      purpose: "application-release",
      generation: 1,
      body: { ...baseAppRelease, serviceCredentialSha256: ("0x" + "0".repeat(64)) as Hex },
    }),
    /web2_record_signing_denied/,
  );
  await assert.rejects(
    appReleaseClient.signWeb2Record({
      purpose: "application-release",
      generation: 1,
      body: { ...baseAppRelease, serviceCredentialSha256: credInfo.sha256, extraField: "nope" },
    }),
    /web2_record_signing_denied/,
  );
  appReleaseClient.dispose();

  // Verify signed allowedOrigins carries BOTH distinct pinned origins (serviceOrigin & managedOrigin).
  assert.ok(generatedBackend.bindingPolicy.body.graph.allowedOrigins.includes(serviceOrigin));
  assert.ok(generatedBackend.bindingPolicy.body.graph.allowedOrigins.includes(managedOrigin));

  // Restart the REAL persistent host agent far AFTER bootstrap evidence expiry:
  // it must succeed without needing expired bootstrap evidence and keep first-grant transport closed!
  keyClient.dispose();
  await closeHostAgent();
  const restartedAgent = await startWeb2HostAgent(agentPath, {
    firstGrantTransport,
    clock: { now: () => nowMs + 90 * 86_400_000 },
  });
  cleanups.push(async () => {
    await restartedAgent.close();
  });
  const restartedClient = await createManagedKeyClient({
    socket: restartedAgent.socket,
    installationId,
    authenticationKey: channelAuth,
    lease: clientLease,
    clock: { now: () => nowMs + 90 * 86_400_000 },
  });
  cleanups.push(() => {
    restartedClient.dispose();
  });
  await assert.rejects(
    restartedClient.firstGrantOffer({ communityId: scope.communityId }),
    /first_grant_transport_unavailable|first_grant_already_completed|closed/i,
  );

  // Legacy host (no SERVICE_CREDENTIAL_SHA256 binding in bindingPolicy): signs application-release
  // without serviceCredentialSha256 and refuses extra serviceCredentialSha256.
  const legacyRoot = await mkdtemp(join(tmpdir(), "fg-legacy-app-"));
  cleanups.push(() => rm(legacyRoot, { recursive: true, force: true }));
  const legacyState = join(legacyRoot, "st");
  const legacyKeys = join(legacyRoot, "k");
  for (const d of [
    join(legacyRoot, "pub"),
    join(legacyState, "inputs"),
    join(legacyState, "plans"),
    join(legacyState, "control"),
    join(legacyState, "wizard"),
    join(legacyState, "pairing"),
    join(legacyState, "provision"),
    join(legacyState, "service", "service-secrets"),
    join(legacyKeys, "roles"),
    join(legacyKeys, "signed"),
    join(legacyKeys, "agent", "control"),
    join(legacyKeys, "agent", "socket"),
    join(legacyKeys, "agent", "handoff"),
    join(legacyRoot, "run"),
    join(legacyRoot, "lease"),
  ]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
  }
  const legacyIssuerDir = join(legacyKeys, "issuer");
  const legacyHostIssuer = await initWeb2HostIssuer({
    issuerDir: legacyIssuerDir,
    keyId: "legacy-gen-host",
    excludeRoots: [legacyState, releaseRoot],
  });
  const legacyIds = await createHostIdentities({
    record: join(legacyRoot, "pub"),
    inputs: join(legacyState, "inputs"),
    roles: join(legacyKeys, "roles"),
    hostname: "legacy.community.example",
    communityKey: ("0x" + "66".repeat(32)) as Hex,
  });
  await createServiceCredential(join(legacyKeys, "roles", "service-auth.txt"));
  const legacyRuntimeDir = await provisionRuntime(t);
  const legacyComposedFull = await composeHost({
    facts: {
      ...baseFacts,
      installationId: "legacy-community-example",
      hostname: "legacy.community.example",
      paths: {
        ...baseFacts.paths,
        state: legacyState,
        plans: join(legacyState, "plans"),
        keys: legacyKeys,
        runtime: legacyRuntimeDir,
        issuer: legacyIssuerDir,
        signed: join(legacyKeys, "signed"),
      },
      units: { web: "pirate-web2-leg.service", agent: "pirate-web2-leg-agent.service" },
      containerName: "pirate-leg",
    },
    services: { ...servicesDoc, communityId: legacyIds.communityId },
    identities: legacyIds,
    bootstrap,
    issuer: legacyHostIssuer,
    now: nowMs,
  });
  const legacyProvCfg = { ...legacyComposedFull.provision };
  delete legacyProvCfg.systemd;
  delete legacyProvCfg.temporaryAgent;
  const legacyProvPath = join(legacyRoot, "provision.json");
  await writeFile(legacyProvPath, JSON.stringify(legacyProvCfg), { mode: 0o600 });
  const legacyPrep = (await runWeb2HostProvision(legacyProvPath, "prepare", {
    attemptId: "setup-1",
    now: () => nowMs,
  })) as { commitmentDigest: string };
  const legacyBootstrapOut = join(legacyKeys, "signed", "bootstrap.json");
  const legacyBindingPolicyOut = join(legacyKeys, "signed", "binding-policy.json");
  await signWeb2HostProvisionAttempt({
    issuerDir: legacyIssuerDir,
    provisionConfigFile: legacyProvPath,
    attemptId: "setup-1",
    expectedCommitmentDigest: legacyPrep.commitmentDigest,
    bootstrapOutFile: legacyBootstrapOut,
    bindingPolicyOutFile: legacyBindingPolicyOut,
    now: () => nowMs,
  });
  await runWeb2HostProvision(legacyProvPath, "provision", {
    attemptId: "setup-1",
    bootstrapSignatureFile: legacyBootstrapOut,
    bindingPolicySignatureFile: legacyBindingPolicyOut,
    now: () => nowMs,
  });
  const legacyAgentCfg = { ...legacyComposedFull.agent };
  delete legacyAgentCfg.systemd;
  const legacyAgentPath = join(legacyRoot, "agent.json");
  await writeFile(legacyAgentPath, JSON.stringify(legacyAgentCfg), { mode: 0o600 });
  const legacyAgent = await startWeb2HostAgent(legacyAgentPath, { clock: { now: () => nowMs } });
  cleanups.push(async () => {
    await legacyAgent.close();
  });
  const legacyLease = await acquireOperation(
    join(legacyState, "control"),
    "leg-client",
    "legacy-community-example",
    holder,
    holder.pidNamespace,
  );
  const legacyChannelAuth = await readFile(legacyComposedFull.agent.keyAuthenticationFile);
  const legacyClient = await createManagedKeyClient({
    socket: legacyAgent.socket,
    installationId: "legacy-community-example",
    authenticationKey: legacyChannelAuth,
    lease: legacyLease,
    web2SigningDirectory: join(legacyKeys, "agent", "handoff"),
    clock: { now: () => nowMs },
  });
  cleanups.push(() => {
    legacyClient.dispose();
  });
  const legacyAppBody = {
    schema: "pirate.complete-linux-web2-release/1" as const,
    artifactDigest: bootstrap.artifactDigest,
    sourceDigest: bootstrap.sourceDigest,
    graph: {
      installationId: "legacy-community-example",
      durableScope: legacyComposedFull.provision.bindingPolicyBody.graph.durableScope,
      directoryRuntimeBinding: canonical(deployment),
    },
  };
  const signedLegacyApp = await legacyClient.signWeb2Record({
    purpose: "application-release",
    generation: 1,
    body: legacyAppBody,
  });
  assert.equal("serviceCredentialSha256" in (signedLegacyApp as { body: Record<string, unknown> }).body, false);
  await assert.rejects(
    legacyClient.signWeb2Record({
      purpose: "application-release",
      generation: 1,
      body: { ...legacyAppBody, serviceCredentialSha256: credInfo.sha256 },
    }),
    /web2_record_signing_denied/,
  );
});

test("publishingDelivery distinguishes terminal first-grant refusal from transient waiting", async (t) => {
  const { createWeb2Setup } = await import("../apps/community-wizard/server/web2-setup.ts");
  const { wizardInputs } = await import("./fixtures/web2-wizard-inputs.ts");
  const dir = await mkdtemp(join(tmpdir(), "fg-refusal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await wizardInputs();

  let mode: "transient" | "refused" = "transient";
  const setup = await createWeb2Setup(dir, {
    ...base,
    speechRequired: false,
    speechCredential: undefined,
    publishingDelivery: async () => {
      if (mode === "transient") {
        throw new CommunityError("first_grant_service_unavailable", 503);
      }
      throw new CommunityError("first_grant_response_changed", 409);
    },
  });

  await setup.refreshPublishingDelivery();
  assert.equal(setup.snapshot().publishingDelivery, "waiting");
  assert.equal(setup.snapshot().publishingDeliveryRefusal, undefined);

  mode = "refused";
  await setup.refreshPublishingDelivery();
  assert.equal(setup.snapshot().publishingDelivery, "refused");
  assert.equal(setup.snapshot().publishingDeliveryRefusal, "first_grant_response_changed");
});
