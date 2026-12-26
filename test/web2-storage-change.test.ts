// Integration tests for Web2 configuration pins across storage key replacement,
// confirmed pin errors and gateway refusals, and automatic post-update repair
// of a launch-version site moved to another bucket.
//
// Failure modes written down before the code:
// 1. Saving a new storage key during setup, on a running site, or on a returned
//    site whose new bucket already holds a post leaves rev 1 and/or rev 2
//    stranded in the old bucket, or sends files twice when already held, or
//    deletes files from the old bucket.
// 2. A confirmed upload whose old key no longer works fails with an uncoded
//    error (HTTP 502 without a code) instead of checking with the active key or
//    returning a coded CommunityError; a gateway refusal (public_ipfs_unavailable)
//    sticks on the old generation even after a fresh bucket key is saved.
// 3. After updating a site that moved to another bucket with the launch version,
//    starting the service or running the upgrade CLI fails or leaves rev 1 and
//    rev 2 missing from the active bucket unless someone clicks in the Wizard.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  encodeAbiParameters,
  encodeEventTopics,
  erc6492SignatureValidatorByteCode,
  keccak256,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { storageRowStatus } from "../apps/community-wizard/src/setup/storage-status.ts";
import { createWizardServer } from "../apps/community-wizard/server/http.ts";
import { createWeb2DnsSetup } from "../apps/community-wizard/server/web2-dns-setup.ts";
import { createWeb2Setup, type Web2ActionView } from "../apps/community-wizard/server/web2-setup.ts";
import { acquireOperation, privateDirectory, processIdentity } from "../deploy/linux/backend-state.ts";
import { openCommunityMediaVault } from "../deploy/linux/community-media-bootstrap.ts";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import type { CommunitySpeechCredential } from "../deploy/linux/community-speech-credential.ts";
import { signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { repairWeb2ConfigurationPins } from "../deploy/linux/web2-configuration-pin-repair.ts";
import { openWeb2ConfigurationPins } from "../deploy/linux/web2-configuration-pins.ts";
import type {
  ConfiguredGrantSelection,
  GrantAttachmentObservation,
  ManagedOwnerGrantPort,
  OwnerGrantScope,
} from "../deploy/linux/web2-operator-inputs.ts";
import type { Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { configuredGrantSelection } from "../deploy/linux/web2-publishing-attachment.ts";
import type { Web2LocalInstallationConfiguration } from "../deploy/linux/web2-service.ts";
import {
  runWeb2UpgradeOperation,
  type Web2UpgradeOperationConfiguration,
} from "../deploy/linux/web2-upgrade-cli.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import { enrollmentTypedData, policyHash } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { directoryV3Abi, directoryV3Build, parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import type { LinuxWeb2Draft, LinuxWeb2PlanSummary } from "../packages/community-setup/linux-web2-profile.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { digest } from "../packages/protocol/index.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { ownerGrantDigest, validateOwnerGrant } from "../packages/release/owner-grant.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import {
  createDisposableInstallationFixture,
  reserveDistinctLoopbackPorts,
} from "./fixtures/web2-upgrade-installation.ts";
import { wizardInputs } from "./fixtures/web2-wizard-inputs.ts";

const NOW = 1_800_000_000;
const fbKey = (id: string, bucket = "community-a") =>
  Buffer.from(`${id}:secret-${id}:${bucket}`).toString("base64");
const TOKEN_1 = fbKey("k1");
const TOKEN_1B = fbKey("k1b");
const TOKEN_2 = fbKey("k2");
const TOKEN_2B = fbKey("k2b");
const TOKEN_3 = fbKey("k3");
const TOKEN_4 = fbKey("k4");
const TOKEN_RET_2 = fbKey("r2", "returned-b");
const TOKEN_RET_3 = fbKey("r3", "returned-b");
const TOKEN_RET_BUCKET2 = fbKey("retb2", "returned-b2");
const TOKEN_RET_FULL = fbKey("retfull", "returned-full");
const TOKEN_OLD = fbKey("old");
const TOKEN_NEW = fbKey("new");
const KEY = h("d");
const COMMUNITY_ID = directoryInstanceId(6343, KEY);
const PUBLISHER = a("5");
const LEARNING = a("7");
const DANCE = a("8");
const CAPTURE = a("9");
const SIGNATURE = `0x${"11".repeat(65)}` as Hex;
const SIGNING_ORIGIN = "https://signing.example";
const REG_TX = h("2");
const REG_BLOCK_HASH = h("3");
const SAFE_BLOCK_HASH = h("a");
const SERVICE_BACKENDS = "__pirateStorageChangeServiceBackends";

const wire = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)));

interface Bucket {
  pins: Map<string, Uint8Array>;
  gatewayRefused: boolean;
  full: boolean;
  maxAdds?: number;
  adds: number;
}

function makeFilebase() {
  const buckets = new Map<string, Bucket>();
  const allBuckets: Bucket[] = [];
  let adds = 0;
  let removals = 0;
  let calls = 0;
  let networkErrorOnPinLs = false;
  let offline = false;
  return {
    get adds() { return adds; },
    get removals() { return removals; },
    get calls() { return calls; },
    setNetworkErrorOnPinLs(value: boolean) { networkErrorOnPinLs = value; },
    setOffline(value: boolean) { offline = value; },
    key(token: string, sibling?: string) {
      const bucket = sibling
        ? buckets.get(sibling)!
        : { pins: new Map<string, Uint8Array>(), gatewayRefused: false, full: false, adds: 0 };
      assert.ok(bucket);
      if (!sibling) allBuckets.push(bucket);
      buckets.set(token, bucket);
      return bucket;
    },
    revoke(token: string) { assert.ok(buckets.delete(token)); },
    /** Simulates closing a bucket at Filebase: its token is revoked and its gateway stops serving its CIDs. */
    closeBucket(token: string) {
      const bucket = buckets.get(token);
      assert.ok(bucket);
      bucket.gatewayRefused = true;
      buckets.delete(token);
    },
    setGatewayRefused(token: string, refused: boolean) {
      const bucket = buckets.get(token);
      assert.ok(bucket);
      bucket.gatewayRefused = refused;
    },
    setFull(token: string, full: boolean) {
      const bucket = buckets.get(token);
      assert.ok(bucket);
      bucket.full = full;
    },
    setMaxAdds(token: string, maxAdds: number | undefined) {
      const bucket = buckets.get(token);
      assert.ok(bucket);
      bucket.maxAdds = maxAdds;
    },
    has(token: string, cid: string) { return buckets.get(token)?.pins.has(cid) ?? false; },
    bucketHas(bucket: Bucket, cid: string) { return bucket.pins.has(cid); },
    seed(token: string, cid: string, bytes: Uint8Array) {
      const bucket = buckets.get(token);
      assert.ok(bucket);
      bucket.pins.set(cid, bytes);
    },
    publicHas(cid: string) {
      return allBuckets.some((b) => !b.gatewayRefused && b.pins.has(cid));
    },
    async send(request: Request) {
      calls++;
      if (offline) throw new Error("simulated Filebase outage");
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ipfs/")) {
        const cid = url.pathname.slice(6);
        for (const bucket of allBuckets) {
          if (!bucket.gatewayRefused && bucket.pins.has(cid))
            return new Response(bucket.pins.get(cid)!.slice());
        }
        return new Response("gateway refused or missing", { status: 403 });
      }
      const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
      const bucket = buckets.get(token);
      if (!bucket) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      if (url.pathname === "/api/v0/pin/rm") {
        removals++;
        return new Response(JSON.stringify({ error: "unexpected_rm" }), { status: 500 });
      }
      if (url.pathname === "/api/v0/add") {
        adds++;
        if (bucket.full || (bucket.maxAdds !== undefined && bucket.adds >= bucket.maxAdds)) {
          return new Response(JSON.stringify({ error: "storage_quota_exceeded" }), { status: 402 });
        }
        bucket.adds++;
        const bytes = new Uint8Array(await ((await request.formData()).get("file") as File).arrayBuffer());
        const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
        bucket.pins.set(cid, bytes);
        return Response.json({ Hash: cid });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        if (networkErrorOnPinLs) throw new Error("simulated socket hang up");
        return filebasePinLs(url, bucket.pins.keys());
      }
      throw new Error(`unexpected path ${url.pathname}`);
    },
  };
}

function grantPort(nowSeconds: number): ManagedOwnerGrantPort {
  let selected: ConfiguredGrantSelection | undefined;
  let attached = false;
  const observe = async (selectionDigest: Hex): Promise<GrantAttachmentObservation> => {
    assert.ok(selected && selected.selectionDigest === selectionDigest);
    return {
      selectionDigest,
      grantDigest: selected.grant.sha256,
      admissionReference: selected.admissionReference,
      state: attached ? "attached" : "absent",
    };
  };
  return {
    async prepare(scope: OwnerGrantScope) {
      const draftGrant = {
        schema: "pirate.owner-publishing-grant/1" as const,
        sha256: "0x" + "00".repeat(32),
        communityId: scope.communityId,
        communityOrigin: scope.origin,
        ownerWallet: scope.ownerWallet,
        policy: scope.policy,
        destination: { chainId: scope.chainId, postsContract: scope.postsContract, publisher: scope.publisher },
        validFrom: nowSeconds - 60,
        expiresAt: nowSeconds + 7200,
        limits: {
          songs: 3,
          pinAdds: 20,
          pinBytes: String(128 * 1024 * 1024),
          recognitionRequests: 12,
          postFeeWei: "100000000000000",
        },
      };
      const grant = validateOwnerGrant({ ...draftGrant, sha256: ownerGrantDigest(draftGrant) });
      const body = {
        schema: "pirate.web2-configured-owner-grant/1" as const,
        scope,
        grant,
        admissionReference: `local-fixture-grant:${grant.sha256.slice(2, 18)}`,
      };
      const selection = configuredGrantSelection({ ...body, selectionDigest: hashJson(body) }, scope);
      selected = selection;
      return selection;
    },
    reconcile: observe,
    async attach(selectionDigest) {
      await observe(selectionDigest);
      attached = true;
      return observe(selectionDigest);
    },
  };
}

async function createSetupHarness(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "web2-storage-change-")));
  await privateDirectory(root);
  for (const name of ["lease", "keys", "handoff", "wizard", "dns", "plans", "admission"])
    await mkdir(join(root, name), { mode: 0o700 });
  const identity = await processIdentity(process.pid);
  assert(identity);
  const installationId = "storage-change-" + randomBytes(8).toString("hex");
  const lease = await acquireOperation(join(root, "lease"), "storage-change", installationId, { disposable: true }, identity.pidNamespace);
  const pair = generateKeyPairSync("ed25519");
  const issuer = new Uint8Array(pair.privateKey.export({ format: "der", type: "pkcs8" }));
  const trust: TrustAnchor = {
    keyId: "storage-change-issuer",
    spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  await writeFile(join(root, "keys/host-issuer"), issuer, { mode: 0o600 });
  const master = randomBytes(32);
  await writeFile(join(root, "keys/community-media"), master, { mode: 0o600 });
  master.fill(0);
  const authenticationKey = randomBytes(32);
  const agent = await startManagedKeyAgent({
    socket: join(root, "keys/agent.sock"),
    directory: join(root, "keys"),
    installationId,
    authenticationKey,
    lease,
    keys: [{ ref: "community-media", generation: 1, path: join(root, "keys/community-media"), bytes: 32 }],
    signingKeyFile: join(root, "keys/host-issuer"),
    trust,
    permittedProfileDigests: new Set(),
    capturedRoots: [join(root, "wizard")],
  });
  const key = await createManagedKeyClient({
    socket: join(root, "keys/agent.sock"),
    installationId,
    authenticationKey,
    lease,
    web2SigningDirectory: join(root, "handoff"),
  });
  const filebase = makeFilebase();
  const bucket1 = filebase.key(TOKEN_1);
  let vault = await openCommunityMediaVault({
    stateRoot: join(root, "wizard"),
    lease,
    channel: key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send: filebase.send,
  });
  let pins = await openWeb2ConfigurationPins({
    stateRoot: join(root, "wizard"),
    vault,
    lease,
    installationId,
    send: filebase.send,
  });
  t.after(async () => {
    await pins.close();
    vault.dispose();
    key.dispose();
    await agent.close();
    await rm(root, { recursive: true, force: true });
  });

  const saved = await vault.checkAndSave({ requestId: "11".repeat(16), token: TOKEN_1, baseGeneration: null });
  assert.equal(saved.state, "saved");

  let txt = "";
  const dns = await createWeb2DnsSetup({
    directory: join(root, "dns"),
    serverIpv4: "203.0.113.10",
    resolver: {
      resolveTxt: async () => [[txt]],
      resolve4: async () => ["203.0.113.10"],
      resolve6: async () => [],
    },
  });
  await dns.select({ name: "Storage change test", hostname: "community.example.com" });
  txt = dns.snapshot().challenge!.value;
  await dns.check();

  const ownerAccount = privateKeyToAccount(generatePrivateKey());
  const controller = ownerAccount.address.toLowerCase() as Address;
  const base = await wizardInputs();
  const directory = base.policy.deployment.directory.toLowerCase() as Address;
  const dirCodeHash = directoryV3Build.runtimeCodeHash;
  const deploymentBlock = BigInt(base.policy.deployment.deploymentBlock);

  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: LEARNING,
      releaseHash: digest({ release: "storage-change-test" }),
      speechAdmission: { keyGeneration: "gen-1", dailyUnits: 50, websiteStudyReservedUnits: 10, telegramTrialUnits: 0 },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: "/tmp/operator",
        address: controller,
        issuerAddress: PUBLISHER,
        communityAddress: controller,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: "0x00000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example",
        signerKeyFile: "/tmp/karaoke.key",
        operatorKeyFile: "/tmp/operator.key",
        quoteValidFrom: NOW - 3600,
        quoteValidUntil: NOW + 3600,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice terms."),
          publicityPolicyHash: hashText("storage-change-publicity/2"),
          text: "Private practice terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: (() => {
        const domain = { chainId: 6343n, verifier: DANCE, communityId: COMMUNITY_ID };
        const pin = {
          directory,
          directoryRuntimeHash: dirCodeHash,
          learningRecords: LEARNING,
          learningRecordsRuntimeHash: dirCodeHash,
          posts: base.deployment.posts.address,
          postsRuntimeHash: base.deployment.posts.runtimeCodeHash,
          executionRule: keccak256(stringToHex("directory-current-publisher/1")),
          deploymentBlock,
          runtimeCodeHash: dirCodeHash,
        };
        return {
          schema: "pirate.dance-canonical-source/2" as const,
          domain: { chainId: "6343", verifier: DANCE, communityId: COMMUNITY_ID },
          pin: { ...pin, deploymentBlock: String(deploymentBlock) },
          sourceHash: danceSourceHash(domain, pin),
          capturePolicy: CAPTURE,
          capturePolicyRuntimeHash: hashText("cp-runtime"),
        };
      })(),
      rendererService: "dance-renderer",
      rendererStateRoot: "/tmp/dance-renderer",
      publisherKeyFile: "/tmp/dance-pub.key",
    },
  };

  let rev1:
    | { communityKey: Hex; installationId: Hex; uri: string; sha256: Hex; origin: string; operationId: Hex }
    | undefined;
  let rev2:
    | { uri: string; sha256: Hex; operationId: Hex }
    | undefined;
  let identityPayload: Record<string, unknown> = {};
  let planSummary: LinuxWeb2PlanSummary | undefined;
  let savedDraft: LinuxWeb2Draft | undefined;
  let failRegistrarPrepare = false;

  const makeConfigLog = () => {
    assert(rev1);
    const eventAbi = directoryV3Abi.find((item) => item.type === "event" && item.name === "ConfigurationPublished")!;
    const topics = encodeEventTopics({ abi: directoryV3Abi, eventName: "ConfigurationPublished", args: { communityId: COMMUNITY_ID } });
    const data = encodeAbiParameters(
      eventAbi.inputs.filter((item) => !item.indexed),
      [1n, controller, PUBLISHER, zeroAddress, zeroAddress, rev1.sha256, rev1.uri],
    );
    return {
      address: directory,
      topics,
      data,
      blockNumber: deploymentBlock + 1n,
      blockHash: REG_BLOCK_HASH,
      transactionHash: REG_TX,
      logIndex: 0,
      removed: false,
      args: {
        communityId: COMMUNITY_ID,
        revision: 1n,
        controller,
        publisher: PUBLISHER,
        operatorPayments: zeroAddress,
        learningRecords: zeroAddress,
        sha256Digest: rev1.sha256,
        uri: rev1.uri,
      },
    };
  };
  const makeOriginLog = () => {
    assert(rev1);
    const eventAbi = directoryV3Abi.find((item) => item.type === "event" && item.name === "OriginConfigured")!;
    const topics = encodeEventTopics({ abi: directoryV3Abi, eventName: "OriginConfigured", args: { communityId: COMMUNITY_ID } });
    const data = encodeAbiParameters(
      eventAbi.inputs.filter((item) => !item.indexed),
      [1n, { sha256Digest: hashText(rev1.origin), revision: 1n, controllerRevision: 1n }],
    );
    return {
      address: directory,
      topics,
      data,
      blockNumber: deploymentBlock + 1n,
      blockHash: REG_BLOCK_HASH,
      transactionHash: REG_TX,
      logIndex: 1,
      removed: false,
    };
  };

  const mockClient = {
    getChainId: async () => 6343,
    getBalance: async () => 10n ** 18n,
    getGasPrice: async () => 1n,
    getCode: async () => directoryV3Runtime,
    call: async ({ data }: { data?: Hex }) => {
      assert(data?.startsWith(erc6492SignatureValidatorByteCode));
      return { data: "0x01" as Hex };
    },
    getBlock: async ({ blockTag, blockNumber }: { blockTag?: string; blockNumber?: bigint }) => {
      if (blockTag === "safe" || blockTag === "latest" || blockNumber === deploymentBlock + 10n)
        return { number: deploymentBlock + 10n, hash: SAFE_BLOCK_HASH, parentHash: h("9"), timestamp: BigInt(NOW - 5), transactions: [] };
      return { number: deploymentBlock + 1n, hash: REG_BLOCK_HASH, parentHash: h("9"), timestamp: BigInt(NOW - 30), transactions: [] };
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      const regBlock = deploymentBlock + 1n;
      return rev1 && regBlock >= fromBlock && regBlock <= toBlock ? [makeConfigLog()] : [];
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      assert.equal(hash, REG_TX);
      return {
        status: "success",
        transactionHash: REG_TX,
        blockNumber: deploymentBlock + 1n,
        blockHash: REG_BLOCK_HASH,
        logs: [makeConfigLog(), makeOriginLog()],
      };
    },
    readContract: async ({ address: target, functionName }: { address: Address; functionName: string }) => {
      const addr = target.toLowerCase();
      if (addr === directory) {
        assert(rev1);
        switch (functionName) {
          case "getCommunity":
            return {
              configurationRevision: 1n,
              listed: true,
              listingRevision: 1n,
              configuration: {
                controller,
                publisher: PUBLISHER,
                operatorPayments: zeroAddress,
                learningRecords: zeroAddress,
                sha256Digest: rev1.sha256,
                uri: rev1.uri,
              },
            };
          case "getBinding":
            return { communityKey: rev1.communityKey, installationId: rev1.installationId };
          case "getOrigin":
            return { sha256Digest: hashText(rev1.origin), revision: 1n, controllerRevision: 1n };
          case "isDiscoverable":
          case "isWeb2Verified":
          case "isHnsVerified":
            return false;
          case "getWeb2Verification":
            return [0n, { originHash: h("0"), observedAt: 0n, validUntil: 0n }] as const;
          case "getHnsAttachment":
            return [0n, { nameHash: h("0"), observedAt: 0n, validUntil: 0n }] as const;
          case "getWeb2ProofAuthority":
          case "getHnsProofAuthority":
            return [base.policy.registrar, 3n, 0n] as const;
          case "getWeb2ProofGeneration":
          case "getHnsProofGeneration":
            return 1n;
        }
      }
      if (addr === LEARNING) {
        if (functionName === "communityId") return COMMUNITY_ID;
        if (functionName === "isAdmitted") return true;
      }
      if (addr === DANCE) {
        if (functionName === "communityId") return COMMUNITY_ID;
        if (functionName === "learningRecords") return LEARNING;
        if (functionName === "isAdmitted") return true;
      }
      throw new Error(`unexpected readContract ${target}.${functionName}`);
    },
  } as unknown as PublicClient;

  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (path === "/prepare") {
      if (failRegistrarPrepare)
        return Response.json({ error: "registrar_unavailable" }, { status: 503 });
      const parsed = parseWeb2ProfileDocument(body.profile);
      const plan = prepareWeb2Registration(
        parsed,
        body.config,
        String(body.uri),
        base.policy.registrar,
        BigInt(base.policy.registrarRevision),
      );
      rev1 = {
        communityKey: parsed.communityKey,
        installationId: parsed.installationId,
        uri: plan.uri,
        sha256: hashJson(plan.config),
        origin: plan.config.app.origin,
        operationId: plan.commitment,
      };
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: hashText(`hosted-enrollment:${plan.commitment}`),
        inviteId: null,
        allowanceId: null,
        expiresAt: NOW + base.policy.challengeSeconds,
        policyHash: policyHash(base.policy),
        noticeSha256: base.policy.noticeSha256,
        plan,
      };
      identityPayload = {
        enrollmentId: enrollment.id,
        communityId: plan.profile.communityId,
        installationId: plan.profile.installationId,
        profile: body.profile,
        configurationUri: plan.uri,
      };
      return Response.json({
        schema: enrollment.schema,
        enrollmentId: enrollment.id,
        expiresAt: enrollment.expiresAt,
        typedData: wire(enrollmentTypedData(enrollment)),
      });
    }
    if (path === "/readiness")
      return Response.json({ schema: "pirate.hosted-enrollment-readiness/1", enrollmentId: body.enrollmentId, registration: "open" });
    assert(path === "/redeem" || path === "/status", `unexpected hosted path ${path}`);
    return Response.json({
      schema: "pirate.hosted-enrollment-status/1",
      ...identityPayload,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: REG_TX,
          receipt: {
            transactionHash: REG_TX,
            blockNumber: String(deploymentBlock + 1n),
            blockHash: REG_BLOCK_HASH,
          },
        },
      ],
    });
  };

  const chainAuthority = {
    client: mockClient,
    send: filebase.send,
    now: () => BigInt(NOW),
    maxSafeBlockAgeSeconds: 600n,
    deployment: { ...base.policy.deployment, deploymentBlock: String(deploymentBlock) },
    registrar: base.policy.registrar,
    registrarRevision: 3n,
  };
  const observed = () => ({
    planId: planSummary!.planId,
    planDigest: planSummary!.planDigest,
    installationId: planSummary!.installationId,
    state: "running" as const,
  });

  const openSetup = async () => createWeb2Setup(join(root, "wizard"), {
    ...base,
    dns,
    transport,
    clock: () => NOW,
    preassignedCommunityKey: KEY,
    checkCommunityUnregistered: async () => {},
    signingOrigin: SIGNING_ORIGIN,
    checkSigningOrigin: async () => {},
    mediaStorage: vault,
    speechCredential: {
      status: async () => ({
        generation: 1,
        savedAt: NOW,
        check: { responseSha256: "a".repeat(64), checkedAt: NOW },
        observation: { outcome: "ok", checkedAt: NOW },
        definitiveObservation: { outcome: "ok", checkedAt: NOW },
      }),
    } as unknown as CommunitySpeechCredential,
    publisherProof: {
      selected: async () => ({ address: PUBLISHER, custodyBindingDigest: h("7") }),
      signEnrollment: async () => assert.fail("unexpected publisher signature"),
    },
    pinConfiguration: async (pin) => {
      if (!rev1 || pin.operationId !== rev1.operationId) {
        if (!rev1) {
          rev1 = {
            communityKey: KEY,
            installationId: h("0"),
            uri: pin.uri,
            sha256: pin.sha256,
            origin: "https://community.example.com",
            operationId: pin.operationId,
          };
        } else {
          rev2 = { uri: pin.uri, sha256: pin.sha256, operationId: pin.operationId };
        }
      }
      await pins.pin(pin);
    },
    configurationPins: pins,
    installation: {
      stateWriterConflicts: async () => [],
      async prepare(value) {
        savedDraft = value as LinuxWeb2Draft;
        planSummary = {
          planId: "plan-1",
          planDigest: "a".repeat(64),
          installationId: base.hostInstallationId!,
          binding: {
            generation: 1,
            planId: "plan-1",
            durableScope: "1".repeat(64),
            releaseArtifactDigest: h("b"),
            releaseSourceDigest: h("c"),
            targetDigest: "d".repeat(64),
            hostFingerprint: "e".repeat(64),
          },
          summary: {
            communityId: savedDraft.enrollment.communityId,
            origin: savedDraft.origin,
            name: savedDraft.name,
            controller: savedDraft.configuration.controller,
            publisher: savedDraft.configuration.publisher,
            registrationTransaction:
              savedDraft.enrollment.operations.find(
                (op) => op.kind === "registration" && op.state === "consumed",
              )?.transactionHash ?? null,
            verifiedListing: false,
            namesEnabled: false,
            learningEnabled: false,
            danceEnabled: false,
          },
        };
        return planSummary;
      },
      apply: async () => observed(),
      status: async () => observed(),
      close: async () => {},
    },
    publishing: {
      chain: { ...chainAuthority, initialSetup: true },
      grants: grantPort(NOW),
      authenticateEnrollment: async () => {},
      activate: async () => {},
    },
    activation: {
      template,
      chain: chainAuthority,
      activate: async () => assert.fail("unexpected activation"),
    },
  });

  let setup = await openSetup();
  t.after(() => setup.settled());
  const send = (action: string, body: Record<string, unknown> = {}) =>
    setup.send(action, { ...body, revision: setup.snapshot().revision });
  const selection = { controller, publisher: PUBLISHER, noticeAccepted: true };

  return {
    root,
    installationId,
    lease,
    key,
    trust,
    issuer,
    base,
    template,
    filebase,
    bucket1,
    get vault() { return vault; },
    get pins() { return pins; },
    get setup() { return setup; },
    get rev1() { return rev1!; },
    get rev2() { return rev2!; },
    get savedDraft() { return savedDraft!; },
    selection,
    send,
    failRegistrarPrepare: (fail: boolean) => { failRegistrarPrepare = fail; },
    async reopenStorageAndSetup() {
      await setup.settled();
      await pins.close();
      vault.dispose();
      vault = await openCommunityMediaVault({
        stateRoot: join(root, "wizard"),
        lease,
        channel: key,
        keyRef: "community-media",
        keyGeneration: 1,
        installationId,
        send: filebase.send,
      });
      pins = await openWeb2ConfigurationPins({
        stateRoot: join(root, "wizard"),
        vault,
        lease,
        installationId,
        send: filebase.send,
      });
      setup = await openSetup();
    },
    async reachRev2Prepared() {
      await send("prepare", selection);
      await send("authorize", { signature: SIGNATURE });
      await send("installation-prepare");
      await send("install", { planId: "plan-1", planDigest: "a".repeat(64), approved: true, installationSignature: SIGNATURE });
      const prepared = await send("publishing-prepare", { ownerWallet: controller, rolesReviewed: true });
      const typed = ownerAuthorizationTypedData(prepared.publishing!.authorization, {
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory,
        communityId: COMMUNITY_ID,
      });
      const sig = await ownerAccount.signTypedData(typed);
      await send("publishing-authorize", { signature: sig, requestDigest: prepared.publishing!.requestDigest, reviewed: true });
      await send("publishing-attach");
      await send("activation-prepare");
      assert.equal(setup.snapshot().activation?.prepared, true);
    },
    async reachPublishingAttached() {
      await send("prepare", selection);
      await send("authorize", { signature: SIGNATURE });
      await send("installation-prepare");
      await send("install", { planId: "plan-1", planDigest: "a".repeat(64), approved: true, installationSignature: SIGNATURE });
      const prepared = await send("publishing-prepare", { ownerWallet: controller, rolesReviewed: true });
      const typed = ownerAuthorizationTypedData(prepared.publishing!.authorization, {
        schema: "pirate.community-config/4",
        chainId: 6343,
        directory,
        communityId: COMMUNITY_ID,
      });
      const sig = await ownerAccount.signTypedData(typed);
      await send("publishing-authorize", { signature: sig, requestDigest: prepared.publishing!.requestDigest, reviewed: true });
      await send("publishing-attach");
      assert.equal(setup.snapshot().publishing?.attached, true);
      assert.equal(setup.snapshot().activation?.prepared, false);
    },
  };
}

// An older marker used zero for generation one. A surviving first document
// must not cause the Wizard to skip the missing second one after a restore.
test("a named setup-only return repairs just the missing document before posting", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const directory = join(f.root, "wizard/community-media-vault");
  const roots = [f.rev1.uri.slice(7), f.rev2.uri.slice(7)];
  assert.ok(f.bucket1.pins.delete(roots[1]!));
  const before = f.filebase.adds;
  await rm(directory, { recursive: true });
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "returned-tokens.json"), JSON.stringify({
    schema: "pirate.community-media-returned-tokens/1", last: 0, bucket: "community-a", roots,
  }), { mode: 0o600 });
  await f.reopenStorageAndSetup();
  const save: Web2ActionView = await f.send("storage-save", {
    token: TOKEN_1, requestId: "d4".repeat(16), baseGeneration: null,
  });
  assert.equal(save.outcome?.state, "saved");
  assert.deepEqual(roots.map(root => f.filebase.has(TOKEN_1, root)), [true, true]);
  assert.equal(f.filebase.adds, before + 1);
  await f.reopenStorageAndSetup();
  for (const doc of [f.rev1, f.rev2])
    assert.equal((await f.pins.journal(doc.operationId))?.generation, 2);
  assert.equal(f.filebase.adds, before + 1);
  assert.equal(f.filebase.removals, 0);
});

// A site may already have saved its key under the copied number. Check
// must not bless the stale confirmations or bypass the required save.
test("a reopened zero marker requires Replace key and repairs setup on save", async t => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const roots = [f.rev1.uri.slice(7), f.rev2.uri.slice(7)];
  assert.ok(f.bucket1.pins.delete(roots[1]!));
  const before = f.filebase.adds;
  await writeFile(join(f.root, "wizard/community-media-vault/returned-tokens.json"), JSON.stringify({
    schema: "pirate.community-media-returned-tokens/1", last: 0, roots,
  }), { mode: 0o600 });
  await f.reopenStorageAndSetup();
  const view = f.setup.snapshot().mediaStorage!;
  assert.equal(view.generation, 1);
  const status = storageRowStatus(view);
  assert.equal(status.connected, false);
  assert.match(status.detail, /Replace key/);
  const check: Web2ActionView = await f.send("storage-check");
  assert.notEqual(check.outcome?.state, "ok");
  assert.equal(f.filebase.adds, before);
  const saved = await f.send("storage-save", { token: TOKEN_1, requestId: "d5".repeat(16), baseGeneration: 1 });
  assert.equal(saved.mediaStorage?.generation, 2);
  await f.reopenStorageAndSetup();
  assert.equal(storageRowStatus(f.setup.snapshot().mediaStorage!).connected, true);
  for (const doc of [f.rev1, f.rev2]) {
    assert.equal((await f.pins.journal(doc.operationId))?.generation, 2);
    assert.ok(f.filebase.has(TOKEN_1, doc.uri.slice(7)));
  }
  assert.equal(f.filebase.adds, before + 1);
  assert.equal(f.filebase.removals, 0);
});

test("a reopened zero marker with no surviving setup samples accepts only the identical key", async t => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const roots = [f.rev1.uri.slice(7), f.rev2.uri.slice(7)];
  for (const root of roots) assert.ok(f.bucket1.pins.delete(root));
  const before = f.filebase.adds;
  await writeFile(join(f.root, "wizard/community-media-vault/returned-tokens.json"), JSON.stringify({
    schema: "pirate.community-media-returned-tokens/1", last: 0, roots,
  }), { mode: 0o600 });
  await f.reopenStorageAndSetup();
  assert.equal(storageRowStatus(f.setup.snapshot().mediaStorage!).connected, false);
  f.filebase.key(TOKEN_1B, TOKEN_1);
  const other: Web2ActionView = await f.send("storage-save", { token: TOKEN_1B, requestId: "d6".repeat(16), baseGeneration: 1 });
  assert.equal(other.outcome?.state, "other-bucket");
  assert.equal(await f.vault.activeGeneration(), 1);
  assert.equal(f.filebase.adds, before);
  const saved: Web2ActionView = await f.send("storage-save", { token: TOKEN_1, requestId: "d7".repeat(16), baseGeneration: 1 });
  assert.equal(saved.outcome?.state, "saved");
  assert.equal(saved.mediaStorage?.generation, 2);
  await f.reopenStorageAndSetup();
  assert.equal(storageRowStatus(f.setup.snapshot().mediaStorage!).connected, true);
  for (const doc of [f.rev1, f.rev2]) {
    assert.equal((await f.pins.journal(doc.operationId))?.generation, 2);
    assert.ok(f.filebase.has(TOKEN_1, doc.uri.slice(7)));
  }
  assert.equal(f.filebase.adds, before + 2);
  assert.equal(f.filebase.removals, 0);
});

// A provisional choice may repin setup documents. That must not lock the
// Wizard to the wrong bucket or make the next copy trust its name.
test("Replace key corrects a legacy return after configuration repair and restart", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const wizard = join(f.root, "wizard"), directory = join(wizard, "community-media-vault");
  const file = join(wizard, "web2-configuration-pins/configuration-pins.sqlite");
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE pin_bucket_names");
  db.close();
  await rm(directory, { recursive: true });
  await mkdir(directory, { mode: 0o700 });
  const root = f.rev1.uri.slice(7);
  await writeFile(join(directory, "returned-tokens.json"), JSON.stringify({
    schema: "pirate.community-media-returned-tokens/1", last: 0, roots: [root],
  }), { mode: 0o600 });
  await f.reopenStorageAndSetup();
  f.filebase.key(TOKEN_RET_2);
  f.filebase.seed(TOKEN_RET_2, root, f.bucket1.pins.get(root)!);
  const choose = (token: string, id: string, baseGeneration: number | null) =>
    f.send("storage-save", { token, requestId: id.repeat(16), baseGeneration });
  const saved = await choose(TOKEN_RET_2, "d1", null);
  assert.equal(saved.mediaStorage?.generation, 2);
  assert.equal((await f.pins.journal(f.rev2.operationId))?.generation, 2);
  await f.reopenStorageAndSetup();
  const status = storageRowStatus(f.setup.snapshot().mediaStorage!);
  assert.equal(status.warning, true);
  assert.match(status.detail, /Replace key/);
  const copy = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(copy.prepare("SELECT count(*) AS n FROM pin_bucket_names").get()!.n, 0); }
  finally { copy.close(); }
  f.filebase.key(TOKEN_RET_FULL);
  const refused: Web2ActionView = await choose(TOKEN_RET_FULL, "d2", 2);
  assert.equal(refused.outcome?.state, "other-bucket");
  assert.equal(await f.vault.activeGeneration(), 2);
  const corrected = await choose(TOKEN_1, "d3", 2);
  assert.equal(corrected.mediaStorage?.generation, 3);
  assert.equal(corrected.mediaStorage?.unverified, true);
  assert.equal((await f.pins.journal(f.rev2.operationId))?.generation, 3);
  assert.equal(f.filebase.removals, 0);
});

test("Point 1: saving a new storage key during setup, on a running site, and on a returned site puts missing configuration files into the active bucket without duplicates or deletions", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);

  // Mid-setup (after rev 1 prepare, before enrollment): switching to bucket 2 copies rev 1 into bucket 2.
  await f.send("prepare", f.selection);
  const rev1Cid = f.rev1.uri.slice(7);
  assert.equal(f.filebase.has(TOKEN_1, rev1Cid), true);
  assert.equal(f.filebase.adds, 1);

  const bucket2 = f.filebase.key(TOKEN_2);
  const midSave: Web2ActionView = await f.send("storage-save", { token: TOKEN_2, requestId: "22".repeat(16), baseGeneration: 1 });
  assert.equal(midSave.outcome?.state, "saved");
  assert.equal(f.filebase.has(TOKEN_2, rev1Cid), true, "mid-setup key change must put rev 1 in bucket 2");
  assert.equal(f.filebase.bucketHas(f.bucket1, rev1Cid), true, "nothing deleted from bucket 1");
  assert.equal(f.filebase.adds, 2);
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 2);

  // Rotating key on the same bucket 2 sends nothing twice.
  f.filebase.key(TOKEN_2B, TOKEN_2);
  await f.send("storage-save", { token: TOKEN_2B, requestId: "23".repeat(16), baseGeneration: 2 });
  assert.equal(f.filebase.adds, 2, "same-bucket rotation must not upload rev 1 twice");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 3);

  const running = await createSetupHarness(t);
  await running.reachRev2Prepared();
  const r1Cid = running.rev1.uri.slice(7);
  const r2Cid = running.rev2.uri.slice(7);
  assert.equal(running.filebase.has(TOKEN_1, r1Cid), true);
  assert.equal(running.filebase.has(TOKEN_1, r2Cid), true);
  assert.equal(running.filebase.adds, 2);

  // Running site: switching to a fresh bucket 2 puts BOTH rev 1 and rev 2 into bucket 2.
  running.filebase.key(TOKEN_2);
  const liveSave: Web2ActionView = await running.send("storage-save", { token: TOKEN_2, requestId: "33".repeat(16), baseGeneration: 1 });
  assert.equal(liveSave.outcome?.state, "saved");
  assert.equal(running.filebase.has(TOKEN_2, r1Cid), true, "running-site key change must put rev 1 in active bucket");
  assert.equal(running.filebase.has(TOKEN_2, r2Cid), true, "running-site key change must put rev 2 in active bucket");
  assert.equal(running.filebase.bucketHas(running.bucket1, r1Cid), true, "nothing deleted from bucket 1");
  assert.equal(running.filebase.bucketHas(running.bucket1, r2Cid), true, "nothing deleted from bucket 1");
  assert.equal(running.filebase.adds, 4);
  assert.equal((await running.pins.journal(running.rev1.operationId))?.generation, 2);
  assert.equal((await running.pins.journal(running.rev2.operationId))?.generation, 2);

  // Rotating key on the same bucket 2 sends neither file twice.
  running.filebase.key(TOKEN_2B, TOKEN_2);
  await running.send("storage-save", { token: TOKEN_2B, requestId: "34".repeat(16), baseGeneration: 2 });
  assert.equal(running.filebase.adds, 4, "same-bucket rotation must not re-upload rev 1 or rev 2");
  assert.equal((await running.pins.journal(running.rev1.operationId))?.generation, 3);
  assert.equal((await running.pins.journal(running.rev2.operationId))?.generation, 3);

  // Returned site whose new bucket already holds a post (so seen === true and goneThrough() === 0):
  // rev 1 and rev 2 were stranded in bucket 1 on the old machine (generation 1 in setup_pins).
  const returned = await createSetupHarness(t);
  await returned.reachRev2Prepared();
  const retRev1Cid = returned.rev1.uri.slice(7);
  const retRev2Cid = returned.rev2.uri.slice(7);
  const postCid = "bafybeig" + "a".repeat(40);
  // Replace the vault directory with returned-tokens.json (last: 2, roots includes a post in bucket 2).
  await rm(join(returned.root, "wizard", "community-media-vault"), { recursive: true, force: true });
  await mkdir(join(returned.root, "wizard", "community-media-vault"), { mode: 0o700 });
  await writeFile(
    join(returned.root, "wizard", "community-media-vault", "returned-tokens.json"),
    JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 2, bucket: "returned-b2", roots: [retRev1Cid, retRev2Cid, postCid] }),
    { mode: 0o600 },
  );
  await returned.reopenStorageAndSetup();
  returned.filebase.key(TOKEN_RET_BUCKET2);
  returned.filebase.seed(TOKEN_RET_BUCKET2, postCid, new TextEncoder().encode("post-in-bucket-2"));
  const addsBeforeReturn = returned.filebase.adds;
  const retSave: Web2ActionView = await returned.send("storage-save", { token: TOKEN_RET_BUCKET2, requestId: "44".repeat(16), baseGeneration: null });
  assert.equal(retSave.outcome?.state, "saved");
  assert.equal(await returned.vault.goneThrough(), 0, "seen post keeps goneThrough at 0");
  assert.equal(returned.filebase.has(TOKEN_RET_BUCKET2, retRev1Cid), true, "returned site must put rev 1 in active bucket even when goneThrough is 0");
  assert.equal(returned.filebase.has(TOKEN_RET_BUCKET2, retRev2Cid), true, "returned site must put rev 2 in active bucket even when goneThrough is 0");
  assert.equal(returned.filebase.adds, addsBeforeReturn + 2);

  // Returned site with oldStorageGone: true that later switches to a third bucket also puts both configs in bucket 3.
  const returnedGone = await createSetupHarness(t);
  await returnedGone.reachRev2Prepared();
  const g1Cid = returnedGone.rev1.uri.slice(7);
  const g2Cid = returnedGone.rev2.uri.slice(7);
  await rm(join(returnedGone.root, "wizard", "community-media-vault"), { recursive: true, force: true });
  await mkdir(join(returnedGone.root, "wizard", "community-media-vault"), { mode: 0o700 });
  await writeFile(
    join(returnedGone.root, "wizard", "community-media-vault", "returned-tokens.json"),
    JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 0, bucket: "community-a", roots: [g1Cid] }),
    { mode: 0o600 },
  );
  await returnedGone.reopenStorageAndSetup();
  returnedGone.filebase.key(TOKEN_RET_2);
  await returnedGone.send("storage-save", { token: TOKEN_RET_2, requestId: "55".repeat(16), baseGeneration: null, oldStorageGone: true });
  const setupCopy = new DatabaseSync(join(returnedGone.root, "wizard/web2-configuration-pins/configuration-pins.sqlite"), { readOnly: true });
  try { assert.equal(setupCopy.prepare("SELECT max(through) AS gone FROM pin_buckets_gone").get()!.gone, 1); }
  finally { setupCopy.close(); }
  assert.equal(returnedGone.filebase.has(TOKEN_RET_2, g1Cid), true);
  assert.equal(returnedGone.filebase.has(TOKEN_RET_2, g2Cid), true);
  returnedGone.filebase.key(TOKEN_RET_3);
  await returnedGone.send("storage-save", { token: TOKEN_RET_3, requestId: "56".repeat(16), baseGeneration: 2 });
  assert.equal(returnedGone.filebase.has(TOKEN_RET_3, g1Cid), true, "switching from returned bucket 2 to bucket 3 must put rev 1 in bucket 3");
  assert.equal(returnedGone.filebase.has(TOKEN_RET_3, g2Cid), true, "switching from returned bucket 2 to bucket 3 must put rev 2 in bucket 3");

  assert.equal(f.filebase.removals, 0);
  assert.equal(running.filebase.removals, 0);
  assert.equal(returned.filebase.removals, 0);
  assert.equal(returnedGone.filebase.removals, 0);
  assert.equal(bucket2.pins.has(rev1Cid), true);
});

test("Point 2: confirmed upload whose old key no longer works is checked with the active key and never ends in an uncoded HTTP error, and gateway refusal recovers on a new bucket", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  // Confirm rev 1 on gen 1, but fail registrar /prepare so journal.prepared stays null.
  f.failRegistrarPrepare(true);
  await assert.rejects(f.send("prepare", f.selection), /hosted_request_refused/);
  f.failRegistrarPrepare(false);
  const rev1Journal = await f.pins.journal(f.rev1.operationId);
  assert.equal(rev1Journal?.state, "confirmed");
  assert.equal(rev1Journal?.generation, 1);

  // Mount real Wizard HTTP server so we observe the exact HTTP status and JSON code.
  const server = createWizardServer(
    undefined,
    join(f.root, "unused-dist"),
    { infisical: false, cloudflare: false },
    { web2: f.setup, authorizeWeb2: async () => {} },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const stateRes = await fetch(`${origin}/api/web2/state`);
  const { csrf, view } = (await stateRes.json()) as { csrf: string; view: { revision: number } };
  const postResume = async () => {
    const current = (await (await fetch(`${origin}/api/web2/state`)).json()) as { view: { revision: number } };
    const res = await fetch(`${origin}/api/web2/resume-prepare`, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        "x-wizard-token": csrf,
      },
      body: JSON.stringify({ revision: current.view.revision }),
    });
    return { status: res.status, body: (await res.json()) as { code?: string; error?: string } };
  };
  assert.ok(view.revision >= 0);

  // Raw network error while reconciling a confirmed row: MUST return HTTP 503 with a code, never uncoded 502.
  f.filebase.setNetworkErrorOnPinLs(true);
  const netFailure = await postResume();
  assert.equal(netFailure.status, 503, `expected 503, got ${netFailure.status}: ${JSON.stringify(netFailure.body)}`);
  assert.equal(netFailure.body.code, "web2_configuration_pin_uncertain");
  f.filebase.setNetworkErrorOnPinLs(false);

  // Revoke generation 1 before any replacement key is saved: MUST return HTTP 503 with a code, never uncoded 502.
  f.filebase.key(TOKEN_1B, TOKEN_1);
  f.filebase.revoke(TOKEN_1);
  const revokedFailure = await postResume();
  assert.equal(revokedFailure.status, 503, `expected 503, got ${revokedFailure.status}: ${JSON.stringify(revokedFailure.body)}`);
  assert.ok(
    revokedFailure.body.code && ["ipfs_unavailable", "web2_configuration_pin_uncertain", "community_storage_access_unconfirmed"].includes(revokedFailure.body.code),
    `expected storage error code, got ${JSON.stringify(revokedFailure.body)}`,
  );

  // Save generation 2 (rotated key for the same bucket) directly in vault, then resume-prepare:
  // confirmed row must be checked with the active key (gen 2) and succeed with 0 extra uploads!
  const addsBeforeRotate = f.filebase.adds;
  const savedRotate = await f.vault.checkAndSave({ requestId: "66".repeat(16), token: TOKEN_1B, baseGeneration: 1 });
  assert.equal(savedRotate.state, "saved");
  const resumedSame = await postResume();
  assert.equal(resumedSame.status, 200, JSON.stringify(resumedSame.body));
  assert.equal(f.filebase.adds, addsBeforeRotate, "checking confirmed upload with rotated active key must not upload twice");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 2);

  // Gateway refusal on an uncertain upload: bucket 1 accepted /api/v0/add 200 and holds the pin,
  // but its gateway refuses readback (public_ipfs_unavailable). Saving a fresh bucket key (gen 2)
  // must upload to bucket 2 instead of sticking on generation 1.
  const gw = await createSetupHarness(t);
  gw.filebase.setGatewayRefused(TOKEN_1, true);
  await assert.rejects(gw.send("prepare", gw.selection), /public_ipfs_unavailable/);
  assert.equal((await gw.pins.journal(gw.rev1.operationId))?.state, "uncertain");
  assert.equal(gw.filebase.has(TOKEN_1, gw.rev1.uri.slice(7)), true);

  gw.filebase.key(TOKEN_2);
  await gw.send("storage-save", { token: TOKEN_2, requestId: "77".repeat(16), baseGeneration: 1 });
  assert.equal(gw.filebase.has(TOKEN_2, gw.rev1.uri.slice(7)), true, "fresh bucket must receive the file after gateway refusal");
  const gwJournal = await gw.pins.journal(gw.rev1.operationId);
  assert.equal(gwJournal?.state, "confirmed");
  assert.equal(gwJournal?.generation, 2);
});

test("Point 4 (service startup): a site moved to another bucket with the launch version repairs itself on startup without a click, using wizard or host records, and never sends twice", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const rev1Cid = f.rev1.uri.slice(7);
  const rev2Cid = f.rev2.uri.slice(7);

  // Write host-signed web2-original.json and web2-private-practice-activation.json like a real installed site.
  const originalPlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "plan-1",
    installationId: f.installationId,
    durableScope: "1".repeat(64),
    generation: 1,
    draft: f.savedDraft,
    releaseArtifactDigest: h("b"),
    releaseSourceDigest: h("c"),
    targetDigest: "d".repeat(64),
    hostFingerprint: "e".repeat(64),
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1",
      transactionHash: REG_TX,
      registrationBlock: String(BigInt(f.base.policy.deployment.deploymentBlock) + 1n),
      registrationBlockHash: REG_BLOCK_HASH,
      safeBlock: String(BigInt(f.base.policy.deployment.deploymentBlock) + 10n),
      safeBlockHash: SAFE_BLOCK_HASH,
      observedAt: String(NOW),
      configurationRevision: 1,
      configurationSha256: f.rev1.sha256.slice(2),
    },
    registrationAuthority: {
      registrar: f.base.policy.registrar,
      registrarRevision: String(f.base.policy.registrarRevision),
      maxSafeBlockAgeSeconds: String(f.base.policy.maxSafeBlockAgeSeconds),
    },
  };
  await writeFile(
    join(f.root, "plans", "web2-original.json"),
    JSON.stringify(signRecord(originalPlanBody, f.trust, f.issuer)) + "\n",
    { mode: 0o600 },
  );
  const practiceBody = web2PrivatePracticeActivationBodyFor({
    plan: originalPlanBody,
    configurationRevision: 2,
    configurationUri: f.rev2.uri,
    configurationSha256: f.rev2.sha256,
    activationTransactionHash: h("4"),
    danceOwnerContextExpiresAtSeconds: NOW + 10 * 365 * 86_400,
    privatePractice: f.template,
  });
  const practiceFile = join(f.root, "admission", "web2-private-practice-activation.json");
  await writeFile(
    practiceFile,
    JSON.stringify(signRecord(practiceBody, f.trust, f.issuer)) + "\n",
    { mode: 0o600 },
  );

  // Simulate launch-version bucket switch: generation 2 saved directly in vault for empty bucket 2,
  // leaving configuration-pins.sqlite rows at generation 1, then bucket 1 is CLOSED.
  f.filebase.key(TOKEN_2);
  const moved = await f.vault.checkAndSave({ requestId: "88".repeat(16), token: TOKEN_2, baseGeneration: 1 });
  assert.equal(moved.state, "saved");
  assert.equal(moved.generation, 2);
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 1);
  assert.equal((await f.pins.journal(f.rev2.operationId))?.generation, 1);
  f.filebase.closeBucket(TOKEN_1);
  assert.equal(f.filebase.publicHas(rev1Cid), false, "closed bucket 1 no longer serves rev 1");
  assert.equal(f.filebase.publicHas(rev2Cid), false, "closed bucket 1 no longer serves rev 2");

  // Close harness's vault/pins so the service owns them cleanly.
  await f.setup.settled();
  await f.pins.close();
  f.vault.dispose();

  const launchService = async (
    wizardDir: string,
    onResume: () => Promise<void>,
  ) => {
    const svcRoot = await realpath(await mkdtemp(join(tmpdir(), "web2-svc-repair-")));
    const pairingDir = join(svcRoot, "pairing");
    await mkdir(pairingDir, { mode: 0o700 });
    await mkdir(join(svcRoot, "service-secrets"), { mode: 0o700 });
    const receivedHome = "/fixture-storage-repair-home";
    const bindingPolicy = signRecord(
      {
        installationId: f.installationId,
        bindingDirectory: join(f.root, "plans"),
        currentAdmissionFile: join(f.root, "admission", "web2-host-admission.json"),
        target: { environment: { HOME: receivedHome }, stateRoot: f.root },
      },
      f.trust,
      f.issuer,
    );
    await writeFile(
      join(svcRoot, "service-secrets", "backend.json"),
      JSON.stringify({ bindingPolicy }),
      { mode: 0o600 },
    );
    const release = signRecord({}, f.trust, f.issuer);
    const registry = ((globalThis as Record<string, unknown>)[SERVICE_BACKENDS] ??= new Map()) as Map<string, unknown>;
    registry.set(svcRoot, {
      onResume,
      async open() {
        return {
          binding: {
            bootstrap: release,
            trust: f.trust,
            policy: bindingPolicy,
            lease: f.lease,
          },
          communityStorage: {
            channel: f.key,
            keyRef: "community-media",
            keyGeneration: 1,
            send: f.filebase.send,
            registeredAttachment: async () => assert.fail("unused"),
            canonicalTransport: async () => assert.fail("unused"),
            publisherKey: { reference: "unused", generation: 1 },
          },
          closeControl: async () => {},
          createWizard: async () => {
            const server = createServer((_req, res) => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ view: {} }));
            });
            return {
              server,
              listen: async (port: number) => { server.listen(port, "127.0.0.1"); await once(server, "listening"); },
              close: () => new Promise<void>((resolve) => server.close(() => resolve())),
            };
          },
        };
      },
    });
    const entry = `globalThis[${JSON.stringify(SERVICE_BACKENDS)}].get(${JSON.stringify(svcRoot)})`;
    const backend = join(svcRoot, "backend.mjs");
    const releaseShim = join(svcRoot, "release.mjs");
    const binderShim = join(svcRoot, "binder.mjs");
    const installShim = join(svcRoot, "install.mjs");
    const storageShim = join(svcRoot, "storage.mjs");
    await writeFile(backend, `export const createWeb2BootstrapInputs = async () => ${entry}.open();\n`);
    await writeFile(releaseShim, `export const verifyWeb2BootstrapRelease = async () => (${JSON.stringify({ root: join(svcRoot, "release"), execution: { nodeVersion: process.version } })});
export const installedExecutionPaths = () => (${JSON.stringify({ backend, node: await realpath(process.execPath), loader: "fixture-loader", wizardDist: svcRoot })});\n`);
    await writeFile(binderShim, `export * from ${JSON.stringify(new URL("../deploy/linux/web2-runtime-binding.ts", import.meta.url).href)};
export const createWeb2RuntimeBinder = async () => ({
  retained: async () => ({ planDirectory: ${JSON.stringify(join(f.root, "plans"))} }),
});\n`);
    await writeFile(installShim, `export const createWeb2Installation = async () => ({
  resumeOriginal: async () => { await ${entry}.onResume(); },
  close: async () => {},
  shutdownService: async () => {},
});\n`);
    await writeFile(storageShim, `import { openCommunityMediaVault } from ${JSON.stringify(new URL("../deploy/linux/community-media-bootstrap.ts", import.meta.url).href)};
export async function openInstalledCommunityStorage(wizardDirectory, binding, storage) {
  const vault = await openCommunityMediaVault({
    stateRoot: wizardDirectory,
    lease: binding.lease,
    channel: storage.channel,
    keyRef: storage.keyRef,
    keyGeneration: storage.keyGeneration,
    installationId: binding.lease.installationId,
    send: storage.send,
  });
  return { vault, close: async () => vault.dispose() };
}\n`);

    const [frontPort, innerPort] = await reserveDistinctLoopbackPorts(2);
    const runtimeProfileFile = join(svcRoot, "web2-runtime-profile.json");
    await writeFile(runtimeProfileFile, JSON.stringify({
      schema: "pirate.linux-web2-runtime/1",
      installationId: f.installationId,
      backendConfigurationFile: backend,
      wizardDirectory: wizardDir,
      pairingNonceDirectory: pairingDir,
      frontPort,
      innerPort,
    }), { mode: 0o600 });
    const config = {
      schema: "pirate.web2-local-installation/1",
      release,
      trust: f.trust,
      runtimeProfileFile,
    } as unknown as Web2LocalInstallationConfiguration;

    const serviceUrl = new URL(`../deploy/linux/web2-service.ts?repair=${randomUUID()}`, import.meta.url).href;
    const shims = new Map([
      ["./installed-release.ts", pathToFileURL(releaseShim).href],
      ["./web2-runtime-binding.ts", pathToFileURL(binderShim).href],
      ["./web2-local-installation.ts", pathToFileURL(installShim).href],
      ["./community-release-bootstrap.ts", pathToFileURL(storageShim).href],
    ]);
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        const url = context.parentURL === serviceUrl ? shims.get(specifier) : undefined;
        return url ? { shortCircuit: true, url } : next(specifier, context);
      },
    });
    const prevHome = process.env.HOME;
    const prevNodePath = process.env.NODE_PATH;
    const prevNodeOptions = process.env.NODE_OPTIONS;
    const prevArgv = process.execArgv;
    try {
      const service = (await import(serviceUrl)) as typeof import("../deploy/linux/web2-service.ts");
      process.env.HOME = receivedHome;
      delete process.env.NODE_PATH;
      delete process.env.NODE_OPTIONS;
      process.execArgv = ["--import", "fixture-loader"];
      const session = await service.launchWeb2LocalInstallation(config, join(svcRoot, "web2-local-installation.json"));
      await session.shutdownService();
    } finally {
      process.execArgv = prevArgv;
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevNodePath === undefined) delete process.env.NODE_PATH; else process.env.NODE_PATH = prevNodePath;
      if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevNodeOptions;
      hooks.deregister();
      registry.delete(svcRoot);
      await rm(svcRoot, { recursive: true, force: true });
    }
  };

  // First startup after update: repairs BOTH rev 1 and rev 2 into bucket 2 BEFORE resumeOriginal runs!
  const addsBeforeStart = f.filebase.adds;
  let resumeSawBoth = false;
  await launchService(join(f.root, "wizard"), async () => {
    resumeSawBoth = f.filebase.publicHas(rev1Cid) && f.filebase.publicHas(rev2Cid);
    assert.equal(resumeSawBoth, true, "both configuration files must be available in bucket 2 before resumeOriginal runs");
  });
  assert.equal(resumeSawBoth, true);
  assert.equal(f.filebase.has(TOKEN_2, rev1Cid), true);
  assert.equal(f.filebase.has(TOKEN_2, rev2Cid), true);
  assert.equal(f.filebase.bucketHas(f.bucket1, rev1Cid), true, "nothing deleted from bucket 1");
  assert.equal(f.filebase.bucketHas(f.bucket1, rev2Cid), true, "nothing deleted from bucket 1");
  assert.equal(f.filebase.adds, addsBeforeStart + 2);

  // Second startup: already repaired at generation 2 -> sends nothing twice!
  await launchService(join(f.root, "wizard"), async () => {});
  assert.equal(f.filebase.adds, addsBeforeStart + 2, "second startup must not upload twice");

  // Same-bucket rotated key (token-2b shares bucket 2): startup updates generation with ZERO uploads!
  f.filebase.key(TOKEN_2B, TOKEN_2);
  const vaultForRotate = await openCommunityMediaVault({
    stateRoot: join(f.root, "wizard"),
    lease: f.lease,
    channel: f.key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  await vaultForRotate.checkAndSave({ requestId: "89".repeat(16), token: TOKEN_2B, baseGeneration: 2 });
  vaultForRotate.dispose();
  await launchService(join(f.root, "wizard"), async () => {});
  assert.equal(f.filebase.adds, addsBeforeStart + 2, "same-bucket rotated key must not upload twice on startup");

  // Fallback to host records (web2-original.json + web2-private-practice-activation.json) when wizard journal/sidecar are gone!
  await rm(join(f.root, "wizard", "web2-wizard-original.json"), { force: true });
  await rm(join(f.root, "wizard", "web2-wizard-initialized.json"), { force: true });
  await rm(join(f.root, "wizard", "web2-activation-sidecar.json"), { force: true });
  f.filebase.key(TOKEN_3);
  const vaultForBucket3 = await openCommunityMediaVault({
    stateRoot: join(f.root, "wizard"),
    lease: f.lease,
    channel: f.key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  await vaultForBucket3.checkAndSave({ requestId: "90".repeat(16), token: TOKEN_3, baseGeneration: 3 });
  vaultForBucket3.dispose();
  await launchService(join(f.root, "wizard"), async () => {});
  assert.equal(f.filebase.has(TOKEN_3, rev1Cid), true, "host-record fallback must repair rev 1");
  assert.equal(f.filebase.has(TOKEN_3, rev2Cid), true, "host-record fallback must repair rev 2");
  assert.equal(f.filebase.adds, addsBeforeStart + 4);

  // When records cannot make the files (all record files absent), startup still succeeds without uploading or deleting.
  await rm(join(f.root, "plans", "web2-original.json"), { force: true });
  await rm(practiceFile, { force: true });
  f.filebase.key(TOKEN_4);
  const vaultForBucket4 = await openCommunityMediaVault({
    stateRoot: join(f.root, "wizard"),
    lease: f.lease,
    channel: f.key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  await vaultForBucket4.checkAndSave({ requestId: "91".repeat(16), token: TOKEN_4, baseGeneration: 4 });
  vaultForBucket4.dispose();
  await launchService(join(f.root, "wizard"), async () => {});
  assert.equal(f.filebase.adds, addsBeforeStart + 4, "missing records must skip cleanly without throwing or uploading");
  assert.equal(f.filebase.removals, 0);
});

test("Point 4 (upgrade CLI): upgrading a launch-version site moved to another bucket repairs missing configuration into the active bucket before authentication even when bucket 1 is closed", { timeout: 180_000 }, async (t) => {
  const buckets = new Map<string, Map<string, Uint8Array>>();
  buckets.set(TOKEN_OLD, new Map());
  buckets.set(TOKEN_NEW, new Map());
  let adds = 0;
  let onAdd: ((cid: string, bytes: Uint8Array) => void) | undefined;

  const handleFilebaseRpc = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
    const bucket = buckets.get(token);
    if (!bucket) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    if (url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, bucket.keys());
    if (url.pathname === "/api/v0/add") {
      adds++;
      const file = (await request.formData()).get("file");
      assert(file instanceof File);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
      bucket.set(cid, bytes);
      onAdd?.(cid, bytes);
      return Response.json({ Hash: cid });
    }
    return new Response("not found", { status: 404 });
  };

  const f = await createDisposableInstallationFixture(t);
  // When Filebase receives an upload into bucket 2, public IPFS serves it again.
  onAdd = (cid, bytes) => {
    f.hosted.pins.set(`ipfs://${cid}`, bytes);
  };

  // Set up the installed service boot entry + key agent holding media-vault and speech-vault-v1.
  const serviceDir = join(f.root, "installed-service-boot");
  const serviceSecretsDir = join(serviceDir, "service-secrets");
  const serviceWizardDir = join(f.root, "boot-wizard");
  const serviceNonceDir = join(f.root, "boot-nonces");
  const vaultKeysDir = join(f.root, "vault-keys");
  const agentDir = join(f.root, "upgrade-agent");
  const agentOpDir = join(f.root, "upgrade-agent-op");
  const signingDir = join(f.root, "upgrade-signing");
  for (const dir of [serviceDir, serviceSecretsDir, serviceWizardDir, serviceNonceDir, vaultKeysDir, agentDir, agentOpDir, signingDir])
    await mkdir(dir, { recursive: true, mode: 0o700 });

  const mediaKeyPath = join(vaultKeysDir, "media-vault-v1.key");
  const speechKeyPath = join(vaultKeysDir, "speech-vault-v1.key");
  await writeFile(mediaKeyPath, randomBytes(32), { mode: 0o400 });
  await writeFile(speechKeyPath, randomBytes(32), { mode: 0o400 });

  const managedServicePair = generateKeyPairSync("ed25519");
  const managedServiceKey = managedServicePair.privateKey.export({ format: "der", type: "pkcs8" });
  const managedServiceTrust: TrustAnchor = {
    keyId: "managed-service-issuer-v1",
    spki: managedServicePair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const managedCustodyBase = {
    keyReference: "managed-publisher-custody",
    generation: 1,
    installationId: f.installationId,
    publisher: f.grantScope.publisher,
  };
  const rawTx = "0x02f801" as Hex;
  const managedRegistrationBody: ManagedPublishingRegistration = {
    schema: "pirate.managed-publishing-registration/1",
    issuerKeyId: managedServiceTrust.keyId,
    admissionReference: "upgrade-fixture-admission",
    serviceOrigin: f.deployment.managedOrigin,
    scope: f.grantScope,
    grant: f.ownerGrant,
    deployment: f.deployment,
    configurationSha256: hashJson(f.input.config) as Hex,
    registrationOriginal: {
      plan: { schema: "pirate.test-plan/1" },
      rawTransaction: rawTx,
      transactionHash: keccak256(rawTx),
    },
    custody: {
      ...managedCustodyBase,
      custodyBindingDigest: hashJson(managedCustodyBase) as Hex,
    },
    credential: {
      keyReference: "managed-publishing-bearer",
      generation: 1,
      sha256: hashText("fixture-managed-publishing-bearer-token-32bytes") as Hex,
    },
    moderation: {
      budgetPeriod: "daily",
      requestCap: 25,
    },
  };
  const managedInputsBody: InstalledWeb2ManagedServiceInputs = {
    schema: "pirate.linux-web2-managed-service-inputs/1",
    installationId: f.installationId,
    serviceTrust: managedServiceTrust,
    registration: signRecord(managedRegistrationBody, managedServiceTrust, managedServiceKey),
    publisherPolicy: f.policyDoc,
  };
  const managedInputsPath = join(serviceSecretsDir, "managed-inputs.json");
  await writeFile(managedInputsPath, canonical(signRecord(managedInputsBody, f.trust, f.signingKey)) + "\n", { mode: 0o600 });

  const agentSocket = join(agentDir, "agent.sock");
  const authBytes = randomBytes(32);
  const authFile = join(agentDir, "agent.auth");
  await writeFile(authFile, authBytes, { mode: 0o600 });
  const signingKeyFile = join(vaultKeysDir, "runtime-issuer.pkcs8");
  await writeFile(signingKeyFile, f.signingKey, { mode: 0o400 });
  const gen2BootstrapFile = join(vaultKeysDir, "gen2-bootstrap.json");
  await writeFile(gen2BootstrapFile, JSON.stringify(f.gen2Bootstrap) + "\n", { mode: 0o600 });
  const selfIdentity = await processIdentity(process.pid);
  assert(selfIdentity);
  const agentLease = await acquireOperation(agentOpDir, "upgrade-repair-agent", f.installationId, { kind: "test-agent" }, selfIdentity.pidNamespace);
  const agent = await startManagedKeyAgent({
    directory: agentDir,
    socket: agentSocket,
    installationId: f.installationId,
    authenticationKey: authBytes,
    lease: agentLease,
    keys: [
      { ref: "media-vault", generation: 1, path: mediaKeyPath, bytes: 32 },
      { ref: "speech-vault-v1", generation: 1, path: speechKeyPath, bytes: 32 },
    ],
    signingKeyFile,
    trust: f.trust,
    permittedProfileDigests: new Set<string>(),
    web2Signing: {
      directory: signingDir,
      admissions: [
        { purpose: "full-release", generation: 2, bootstrapFile: gen2BootstrapFile, durableScope: f.durableScope },
        { purpose: "application-release", generation: 2, bootstrapFile: gen2BootstrapFile, durableScope: f.durableScope },
        {
          purpose: "host-admission",
          generation: 2,
          hostFingerprint: f.gen2Approval.hostFingerprint,
          releaseArtifactDigest: f.gen2Bootstrap.body.artifactDigest,
          targetDigest: f.gen2TargetDigest,
        },
        {
          purpose: "install-plan",
          generation: 2,
          durableScope: f.durableScope,
          hostFingerprint: f.gen2Approval.hostFingerprint,
          releaseArtifactDigest: f.gen2Bootstrap.body.artifactDigest,
          releaseSourceDigest: f.gen2Bootstrap.body.sourceDigest,
          targetDigest: f.gen2TargetDigest,
          registeredPlan: {
            currentAdmissionFile: join(f.dirs.plan, "web2-upgrade-admission.json"),
            boundRuntimeFile: join(f.dirs.plan, "web2-upgrade-bound-runtime.json"),
            registrationAuthority: f.gen1OriginalPlanBody.registrationAuthority,
          },
        },
      ],
    },
    capturedRoots: [f.dirs.plan, f.dirs.database, f.dirs.objects, serviceWizardDir],
  });
  t.after(async () => {
    await agent.close();
  });

  // Seed launch-version moved-bucket state: rev 1 confirmed at generation 1, then generation 2 saved
  // for empty bucket 2, then bucket 1 is closed (revoked + removed from public IPFS).
  const seedClient = await createManagedKeyClient({
    socket: agentSocket,
    installationId: f.installationId,
    authenticationKey: authBytes,
    lease: agentLease,
    web2SigningDirectory: signingDir,
  });
  const localSend = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === "https://rpc.filebase.io") return handleFilebaseRpc(request);
    const cid = url.pathname.slice(6);
    const bytes = f.hosted.pins.get(`ipfs://${cid}`);
    return bytes ? new Response(bytes.slice()) : new Response("missing", { status: 404 });
  };
  const vault = await openCommunityMediaVault({
    stateRoot: serviceWizardDir,
    lease: agentLease,
    channel: seedClient,
    keyRef: "media-vault",
    keyGeneration: 1,
    installationId: f.installationId,
    send: localSend,
  });
  const pins = await openWeb2ConfigurationPins({
    stateRoot: serviceWizardDir,
    vault,
    lease: agentLease,
    installationId: f.installationId,
    send: localSend,
  });
  const rev1Plan = prepareWeb2Registration(
    parseWeb2ProfileDocument(f.gen1OriginalPlanBody.draft.deployment.directoryProfile),
    f.gen1OriginalPlanBody.draft.configuration,
    f.gen1OriginalPlanBody.draft.enrollment.configurationUri,
    f.gen1OriginalPlanBody.registrationAuthority.registrar,
    BigInt(f.gen1OriginalPlanBody.registrationAuthority.registrarRevision),
  );
  const rev1Bytes = new TextEncoder().encode(canonical(rev1Plan.config));
  const rev1Cid = rev1Plan.uri.slice(7);
  await vault.checkAndSave({ requestId: "a1".repeat(16), token: TOKEN_OLD, baseGeneration: null });
  await pins.pin({ operationId: rev1Plan.commitment, uri: rev1Plan.uri, bytes: rev1Bytes, sha256: hashJson(rev1Plan.config) });
  await vault.checkAndSave({ requestId: "a2".repeat(16), token: TOKEN_NEW, baseGeneration: 1 });
  assert.equal((await pins.journal(rev1Plan.commitment))?.generation, 1);
  assert.equal(adds, 1);
  await pins.close();
  vault.dispose();
  seedClient.dispose();

  // Close bucket 1: revoke token-old AND remove rev 1 from public IPFS.
  buckets.delete(TOKEN_OLD);
  assert.equal(f.hosted.pins.delete(rev1Plan.uri), true);
  assert.equal(buckets.get(TOKEN_NEW)!.has(rev1Cid), false);

  const [frontPort, innerPort] = await reserveDistinctLoopbackPorts(2);
  const serviceConfigPath = join(serviceDir, "web2-local-installation.json");
  const runtimeProfilePath = join(serviceDir, "web2-runtime-profile.json");
  const backendConfigPath = join(serviceSecretsDir, "backend.json");
  const {
    schema: _ds,
    name: _dn,
    origin: _do,
    planId: _dp,
    directoryProfile: _ddp,
    ...wizardDeployment
  } = f.deployment;
  await writeFile(runtimeProfilePath, JSON.stringify({
    schema: "pirate.linux-web2-runtime/1",
    installationId: f.installationId,
    backendConfigurationFile: join(f.dirs.gen1Release, "source/backend.ts"),
    wizardDirectory: serviceWizardDir,
    pairingNonceDirectory: serviceNonceDir,
    frontPort,
    innerPort,
  }) + "\n", { mode: 0o600 });
  await writeFile(serviceConfigPath, JSON.stringify({
    schema: "pirate.web2-local-installation/1",
    release: f.gen1Bootstrap,
    trust: f.trust,
    runtimeProfileFile: runtimeProfilePath,
  }) + "\n", { mode: 0o600 });
  await writeFile(backendConfigPath, JSON.stringify({
    schema: "pirate.production-web2-bootstrap/1",
    installationId: f.installationId,
    controlDirectory: f.dirs.control,
    bootstrap: f.gen1Bootstrap,
    trust: f.trust,
    bindingPolicy: f.priorPolicy,
    keyAuthenticationFile: authFile,
    keyAgent: { socket: agentSocket, web2SigningDirectory: signingDir },
    managedInputsFile: managedInputsPath,
    managedInputsTrust: f.trust,
    rpcTransportUrl: f.hosted.proxyUrl,
    signingOrigin: f.origin,
    wizardDirectory: serviceWizardDir,
    media: { keyRef: "media-vault", keyGeneration: 1 },
    dns: { serverIpv4: "127.0.0.1" },
    canonicalIngress: { port: f.ingress.httpsPort, caFile: f.ingressTlsCertFile },
    wizard: {
      notice: "Storage repair upgrade test",
      deployment: wizardDeployment,
      configuration: {
        operatorPayments: f.input.config.operatorPayments,
        signingKeyId: f.input.config.feed.signingKeyId,
        policies: f.input.config.policies,
      },
      policy: f.policyDoc,
    },
  }) + "\n", { mode: 0o600 });

  const cfgPath = join(f.root, "upgrade-storage-repair.json");
  await f.writeCliConfig(
    {
      keyAuthenticationFile: authFile,
      keyAgent: { socket: agentSocket, web2SigningDirectory: signingDir },
      serviceConfigurationFile: serviceConfigPath,
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    } as Partial<Web2UpgradeOperationConfiguration>,
    cfgPath,
  );

  // Run the real installed upgrade operation in-process (routing only Filebase RPC to the local buckets) without any click:
  // MUST repair rev 1 into bucket 2 before authenticateWeb2InstallEnrollment and complete the upgrade!
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(urlStr).origin === "https://rpc.filebase.io")
      return handleFilebaseRpc(input instanceof Request ? input : new Request(input, init));
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    const outcome = await runWeb2UpgradeOperation(cfgPath, "upgrade");
    assert.ok("generation" in outcome && outcome.generation === 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(buckets.get(TOKEN_NEW)!.has(rev1Cid), true, "upgrade must put rev 1 in bucket 2");
  assert.equal(adds, 2, "exactly one repair upload into bucket 2");
});

test("Review 1: replacement key becomes active only after both configuration files confirm; returned oldStorageGone sets configurationMissing until storage-check confirms", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const rev1Cid = f.rev1.uri.slice(7);
  const rev2Cid = f.rev2.uri.slice(7);
  const addsBefore = f.filebase.adds;

  // Bucket 2 accepts rev 1 and fills up (HTTP 402) on rev 2.
  f.filebase.key(TOKEN_2);
  f.filebase.setMaxAdds(TOKEN_2, 1);
  await assert.rejects(
    f.send("storage-save", { token: TOKEN_2, requestId: "a1".repeat(16), baseGeneration: 1 }),
    (err: unknown) => (err as { code?: string }).code === "pin_provider_unavailable",
  );
  // Old key (gen 1) MUST remain active and both setup_pins rows stay confirmed at gen 1!
  assert.equal(await f.vault.activeGeneration(), 1, "old key must stay active while new bucket is missing rev 2");
  assert.equal(f.setup.snapshot().mediaStorage?.generation, 1);
  assert.equal(f.setup.snapshot().mediaStorage?.configurationMissing, undefined);
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 1);
  assert.equal((await f.pins.journal(f.rev2.operationId))?.generation, 1);
  assert.equal(f.filebase.has(TOKEN_2, rev1Cid), true);
  assert.equal(f.filebase.has(TOKEN_2, rev2Cid), false);

  // Free bucket 2 and retry: rev 1 is already held (NOT sent twice!), only rev 2 uploads, and gen 2 becomes active.
  f.filebase.setMaxAdds(TOKEN_2, undefined);
  const retrySave: Web2ActionView = await f.send("storage-save", { token: TOKEN_2, requestId: "a2".repeat(16), baseGeneration: 1 });
  assert.equal(retrySave.outcome?.state, "saved");
  assert.equal(await f.vault.activeGeneration(), 2);
  assert.equal(f.setup.snapshot().mediaStorage?.generation, 2);
  assert.equal(f.setup.snapshot().mediaStorage?.configurationMissing, undefined);
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 2);
  assert.equal((await f.pins.journal(f.rev2.operationId))?.generation, 2);
  assert.equal(f.filebase.has(TOKEN_2, rev2Cid), true);
  // 1 (rev 1) + 1 (failed rev 2 attempt) + 1 (successful rev 2) = addsBefore + 3 (rev 1 never sent twice!).
  assert.equal(f.filebase.adds, addsBefore + 3);

  // When NO old key is active (returned site with oldStorageGone: true) and the new bucket is full,
  // gen 2 saves with configurationMissing: true, and storage-check repairs it once space opens.
  const ret = await createSetupHarness(t);
  await ret.reachRev2Prepared();
  const r1Cid = ret.rev1.uri.slice(7);
  const r2Cid = ret.rev2.uri.slice(7);
  await rm(join(ret.root, "wizard", "community-media-vault"), { recursive: true, force: true });
  await mkdir(join(ret.root, "wizard", "community-media-vault"), { mode: 0o700 });
  await writeFile(
    join(ret.root, "wizard", "community-media-vault", "returned-tokens.json"),
    JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 0, bucket: "community-a", roots: [r1Cid] }),
    { mode: 0o600 },
  );
  await ret.reopenStorageAndSetup();
  ret.filebase.key(TOKEN_RET_FULL);
  ret.filebase.setFull(TOKEN_RET_FULL, true);
  await assert.rejects(
    ret.send("storage-save", { token: TOKEN_RET_FULL, requestId: "a3".repeat(16), baseGeneration: null, oldStorageGone: true }),
    (err: unknown) => (err as { code?: string }).code === "pin_provider_unavailable",
  );
  assert.equal(await ret.vault.activeGeneration(), 2);
  assert.equal(ret.setup.snapshot().mediaStorage?.generation, 2);
  assert.equal(ret.setup.snapshot().mediaStorage?.configurationMissing, true, "missing configs must mark Needs attention");

  // Reopening setup preserves configurationMissing across restarts until storage-check confirms both files.
  await ret.reopenStorageAndSetup();
  assert.equal(ret.setup.snapshot().mediaStorage?.configurationMissing, true);

  ret.filebase.setFull(TOKEN_RET_FULL, false);
  const checked: Web2ActionView = await ret.send("storage-check", {});
  assert.equal(checked.outcome?.state, "ok");
  assert.equal(checked.mediaStorage?.configurationMissing, undefined, "storage-check must clear configurationMissing after pinning both files");
  assert.equal(ret.filebase.has(TOKEN_RET_FULL, r1Cid), true);
  assert.equal(ret.filebase.has(TOKEN_RET_FULL, r2Cid), true);
  assert.equal((await ret.pins.journal(ret.rev1.operationId))?.generation, 2);
  assert.equal((await ret.pins.journal(ret.rev2.operationId))?.generation, 2);
});

test("Review 2: normal return without a saved storage key proceeds through installation-prepare without stopping", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const rev1Cid = f.rev1.uri.slice(7);

  // Simulate a returned copy placed before step 5: confirmed rows in configuration-pins.sqlite,
  // no saved storage key yet (activeGeneration() === null), and returned journal reset to phase=registered with installPlan=null.
  const journalPath = join(f.root, "wizard", "web2-wizard-original.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as Record<string, unknown>;
  await writeFile(
    journalPath,
    JSON.stringify({
      ...journal,
      revision: Number(journal.revision) + 1,
      phase: "registered",
      pending: null,
      installDraft: null,
      installPlan: null,
      installationCommitment: null,
      observation: null,
      installationReselection: null,
    }),
    { mode: 0o600 },
  );
  await rm(join(f.root, "wizard", "community-media-vault"), { recursive: true, force: true });
  await mkdir(join(f.root, "wizard", "community-media-vault"), { mode: 0o700 });
  await writeFile(
    join(f.root, "wizard", "community-media-vault", "returned-tokens.json"),
    JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 0, roots: [rev1Cid] }),
    { mode: 0o600 },
  );
  await f.reopenStorageAndSetup();
  assert.equal(await f.vault.activeGeneration(), null);

  // Following the documented guide order: installation-prepare MUST succeed without throwing community_storage_access_unconfirmed.
  const planned = await f.send("installation-prepare", {});
  assert.ok(planned.installPlan?.planId, "installation-prepare must succeed on a returned site before storage is connected");
});

test("Review 3: returned bucket verification samples setup and media files across kinds and ages, excludes given-up buckets, and still recognizes the bucket when the newest videos were removed since the copy", { timeout: 60_000 }, async (t) => {
  const makeReturnVault = async (mode: "with-media" | "no-media" | "after-gone") => {
    const dir = await mkdtemp(join(tmpdir(), "pirate-return-roots-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await privateDirectory(dir);
    for (const sub of [
      "opened",
      "opened/state",
      "opened/state/wizard",
      "opened/state/wizard/web2-configuration-pins",
      "opened/state/wizard/community-pin-journal",
      "opened/keys",
      "opened/setup",
      "opened/setup/public",
      "state",
      "state/data",
      "state/maintenance",
      "state/plans",
      "state/wizard",
      "state/service",
      "keys",
      "setup",
      "setup/public",
      "lease",
      "agent",
      "handoff",
    ]) {
      await mkdir(join(dir, sub), { mode: 0o700 });
    }
    const rev1 = await preparePin(new TextEncoder().encode('{"rev":1}'), "application/json");
    const rev2 = await preparePin(new TextEncoder().encode('{"rev":2}'), "application/json");
    const song = await preparePin(new TextEncoder().encode("song-audio-bytes"), "audio/mpeg");
    const newestVideo1 = await preparePin(new TextEncoder().encode("newest-video-1"), "video/mp4");
    const newestManifest1 = await preparePin(new TextEncoder().encode('{"video":1}'), "application/json");
    const newestVideo2 = await preparePin(new TextEncoder().encode("newest-video-2"), "video/mp4");
    const newestManifest2 = await preparePin(new TextEncoder().encode('{"video":2}'), "application/json");

    const name = mode === "after-gone" ? "bucket-live" : mode === "no-media" ? "bucket-configs" : "bucket-a";
    const bindNames = (db: DatabaseSync) => {
      db.exec("CREATE TABLE pin_bucket_names(generation INTEGER PRIMARY KEY, bucket TEXT)");
      db.prepare("INSERT INTO pin_bucket_names VALUES(1,?),(2,?)").run(mode === "after-gone" ? "bucket-gone" : name, name);
    };
    const setupDb = new DatabaseSync(join(dir, "opened/state/wizard/web2-configuration-pins/configuration-pins.sqlite"));
    setupDb.exec("CREATE TABLE setup_pins(operation_id TEXT, uri TEXT, generation INTEGER, state TEXT, created_at INTEGER)");
    setupDb.prepare("INSERT INTO setup_pins VALUES(?,?,?,?,?)").run("rev1", rev1.uri, 1, "confirmed", 10);
    setupDb.prepare("INSERT INTO setup_pins VALUES(?,?,?,?,?)").run("rev2", rev2.uri, 2, "confirmed", 20);
    bindNames(setupDb);
    setupDb.close();

    if (mode !== "no-media") {
      const pinDb = new DatabaseSync(join(dir, "opened/state/wizard/community-pin-journal/pin-journal.sqlite"));
      pinDb.exec(
        "CREATE TABLE funded_pins(operation_id TEXT PRIMARY KEY, intent_json TEXT, state TEXT, created_at INTEGER);" +
          "CREATE TABLE pin_credentials(operation_id TEXT PRIMARY KEY, generation INTEGER);" +
          "CREATE TABLE pin_buckets_gone(through INTEGER PRIMARY KEY, noted_at INTEGER);" +
          "CREATE TABLE video_pin_removals(operation_id TEXT PRIMARY KEY, completed INTEGER);",
      );
      pinDb.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run("song1", JSON.stringify(song), "confirmed", 5);
      pinDb.prepare("INSERT INTO pin_credentials VALUES(?,?)").run("song1", 1);
      pinDb.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run("vid1", JSON.stringify(newestVideo1), "confirmed", 30);
      pinDb.prepare("INSERT INTO pin_credentials VALUES(?,?)").run("vid1", 2);
      pinDb.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run("man1", JSON.stringify(newestManifest1), "confirmed", 31);
      pinDb.prepare("INSERT INTO pin_credentials VALUES(?,?)").run("man1", 2);
      pinDb.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run("vid2", JSON.stringify(newestVideo2), "confirmed", 40);
      pinDb.prepare("INSERT INTO pin_credentials VALUES(?,?)").run("vid2", 2);
      pinDb.prepare("INSERT INTO funded_pins VALUES(?,?,?,?)").run("man2", JSON.stringify(newestManifest2), "confirmed", 41);
      pinDb.prepare("INSERT INTO pin_credentials VALUES(?,?)").run("man2", 2);
      if (mode === "after-gone") {
        pinDb.prepare("INSERT INTO pin_buckets_gone VALUES(?,?)").run(1, 15);
      }
      bindNames(pinDb);
      pinDb.close();
    }
    await writeFile(
      join(dir, "opened/state/wizard/web2-wizard-original.json"),
      JSON.stringify({
        schema: "pirate.web2-wizard-original/1",
        revision: 1,
        phase: "running",
        enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
      }),
      { mode: 0o600 },
    );
    await writeFile(join(dir, "opened/setup/public/identities.json"), "{}", { mode: 0o600 });

    await placeCommunityReturn({
      opened: join(dir, "opened"),
      copySha256: "a".repeat(64),
      state: join(dir, "state"),
      keys: join(dir, "keys"),
      setup: join(dir, "setup"),
    });

    const returnedTokens = JSON.parse(
      await readFile(join(dir, "state/wizard/community-media-vault/returned-tokens.json"), "utf8"),
    ) as { roots?: string[] };

    const identity = await processIdentity(process.pid);
    assert(identity);
    const installationId = "return-roots-" + randomBytes(8).toString("hex");
    const lease = await acquireOperation(join(dir, "lease"), "return-roots", installationId, { disposable: true }, identity.pidNamespace);
    const pair = generateKeyPairSync("ed25519");
    await writeFile(join(dir, "agent/host-issuer"), pair.privateKey.export({ format: "der", type: "pkcs8" }), { mode: 0o600 });
    const master = randomBytes(32);
    await writeFile(join(dir, "agent/community-media"), master, { mode: 0o600 });
    master.fill(0);
    const authKey = randomBytes(32);
    const agent = await startManagedKeyAgent({
      socket: join(dir, "agent/agent.sock"),
      directory: join(dir, "agent"),
      installationId,
      authenticationKey: authKey,
      lease,
      keys: [{ ref: "community-media", generation: 1, path: join(dir, "agent/community-media"), bytes: 32 }],
      signingKeyFile: join(dir, "agent/host-issuer"),
      trust: { keyId: "issuer", spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") },
      permittedProfileDigests: new Set(),
      capturedRoots: [join(dir, "state/wizard")],
    });
    const channel = await createManagedKeyClient({
      socket: join(dir, "agent/agent.sock"),
      installationId,
      authenticationKey: authKey,
      lease,
      web2SigningDirectory: join(dir, "handoff"),
    });
    const filebase = makeFilebase();
    const vault = await openCommunityMediaVault({
      stateRoot: join(dir, "state/wizard"),
      lease,
      channel,
      keyRef: "community-media",
      keyGeneration: 1,
      installationId,
      send: filebase.send,
    });
    t.after(async () => {
      vault.dispose();
      channel.dispose();
      await agent.close();
    });
    return {
      vault,
      filebase,
      returnedTokens,
      rev1Cid: rev1.uri.slice(7),
      rev2Cid: rev2.uri.slice(7),
      songCid: song.uri.slice(7),
      newestVideo1Cid: newestVideo1.uri.slice(7),
      newestManifest2Cid: newestManifest2.uri.slice(7),
    };
  };

  // Site with media: setup files, oldest media and newest media are all sampled.
  // Removing the two newest videos (four pins) after the copy still recognizes the right bucket,
  // while another bucket holding none of the site's files is refused as other-bucket.
  const withMedia = await makeReturnVault("with-media");
  const roots = new Set(withMedia.returnedTokens.roots ?? []);
  assert.ok(roots.has(withMedia.rev2Cid), "setup files must be sampled alongside media");
  assert.ok(roots.has(withMedia.songCid), "oldest song must be sampled alongside newest videos");
  assert.ok(roots.has(withMedia.newestManifest2Cid), "newest media must still be sampled");
  withMedia.filebase.key(fbKey("rotated", "bucket-a"));
  withMedia.filebase.seed(fbKey("rotated", "bucket-a"), withMedia.rev1Cid, new TextEncoder().encode('{"rev":1}'));
  withMedia.filebase.seed(fbKey("rotated", "bucket-a"), withMedia.rev2Cid, new TextEncoder().encode('{"rev":2}'));
  withMedia.filebase.seed(fbKey("rotated", "bucket-a"), withMedia.songCid, new TextEncoder().encode("song-audio-bytes"));
  // Newest two videos (vid1/man1/vid2/man2) were removed after the copy, so bucket-A no longer holds them.
  withMedia.filebase.key("bucket-empty");

  assert.deepEqual(
    await withMedia.vault.checkAndSave({ requestId: "b1".repeat(16), token: "bucket-empty", baseGeneration: null }),
    { state: "other-bucket" },
    "another bucket with none of the site's files must be refused",
  );
  const okA = await withMedia.vault.checkAndSave({ requestId: "b2".repeat(16), token: fbKey("rotated", "bucket-a"), baseGeneration: null });
  assert.equal(okA.state, "saved", "the real bucket must pass even when the two newest videos were removed since the copy");

  // After a prior bucket (gen 1) was given up, neither gen 1 funded_pins nor gen 1 setup_pins enter roots.
  const afterGone = await makeReturnVault("after-gone");
  const liveRoots = new Set(afterGone.returnedTokens.roots ?? []);
  assert.equal(liveRoots.has(afterGone.rev1Cid), false, "given-up gen 1 setup file must be excluded");
  assert.equal(liveRoots.has(afterGone.songCid), false, "given-up gen 1 media must be excluded");
  assert.ok(liveRoots.has(afterGone.rev2Cid), "live gen 2 setup file must be sampled");
  assert.ok(liveRoots.has(afterGone.newestVideo1Cid), "live gen 2 media must be sampled");
  afterGone.filebase.key("bucket-gone");
  afterGone.filebase.seed("bucket-gone", afterGone.rev1Cid, new TextEncoder().encode('{"rev":1}'));
  afterGone.filebase.seed("bucket-gone", afterGone.songCid, new TextEncoder().encode("song-audio-bytes"));
  afterGone.filebase.key(fbKey("rotated", "bucket-live"));
  afterGone.filebase.seed(fbKey("rotated", "bucket-live"), afterGone.rev2Cid, new TextEncoder().encode('{"rev":2}'));
  assert.deepEqual(
    await afterGone.vault.checkAndSave({ requestId: "b5".repeat(16), token: "bucket-gone", baseGeneration: null }),
    { state: "other-bucket" },
    "a given-up bucket must not match through old setup or media pins",
  );
  assert.equal(
    (await afterGone.vault.checkAndSave({ requestId: "b6".repeat(16), token: fbKey("rotated", "bucket-live"), baseGeneration: null })).state,
    "saved",
  );

  // Site without media: config files alone prove the bucket.
  const noMedia = await makeReturnVault("no-media");
  assert.deepEqual(new Set(noMedia.returnedTokens.roots), new Set([noMedia.rev1Cid, noMedia.rev2Cid]));
  noMedia.filebase.key("bucket-empty");
  noMedia.filebase.key(fbKey("rotated", "bucket-configs"));
  noMedia.filebase.seed(fbKey("rotated", "bucket-configs"), noMedia.rev1Cid, new TextEncoder().encode('{"rev":1}'));
  assert.deepEqual(
    await noMedia.vault.checkAndSave({ requestId: "b3".repeat(16), token: "bucket-empty", baseGeneration: null }),
    { state: "other-bucket" },
  );
  const okConfigs = await noMedia.vault.checkAndSave({ requestId: "b4".repeat(16), token: fbKey("rotated", "bucket-configs"), baseGeneration: null });
  assert.equal(okConfigs.state, "saved");
});

test("Review 5 & 6: repair prefers signed installation plan over stale wizard plan, validates fallback with parsePlan, and probes prepared rows before adding", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const signedRev1Cid = f.rev1.uri.slice(7);
  const rev2Cid = f.rev2.uri.slice(7);

  // Write the genuine signed installation plan (plans/web2-original.json).
  await mkdir(join(f.root, "plans"), { recursive: true, mode: 0o700 });
  const originalPlan: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "plan-1",
    installationId: f.installationId,
    durableScope: "1".repeat(64),
    generation: 1,
    draft: f.savedDraft,
    releaseArtifactDigest: h("b"),
    releaseSourceDigest: h("c"),
    targetDigest: "d".repeat(64),
    hostFingerprint: "e".repeat(64),
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1",
      transactionHash: REG_TX,
      registrationBlock: String(BigInt(f.base.policy.deployment.deploymentBlock) + 1n),
      registrationBlockHash: REG_BLOCK_HASH,
      safeBlock: String(BigInt(f.base.policy.deployment.deploymentBlock) + 10n),
      safeBlockHash: SAFE_BLOCK_HASH,
      observedAt: String(NOW),
      configurationRevision: 1,
      configurationSha256: f.rev1.sha256.slice(2),
    },
    registrationAuthority: {
      registrar: f.base.policy.registrar,
      registrarRevision: String(f.base.policy.registrarRevision),
      maxSafeBlockAgeSeconds: String(f.base.policy.maxSafeBlockAgeSeconds),
    },
  };
  await writeFile(
    join(f.root, "plans", "web2-original.json"),
    JSON.stringify(signRecord(originalPlan, f.trust, f.issuer)),
    { mode: 0o600 },
  );

  // Overwrite web2-wizard-original.json with a stale/different internally-consistent plan!
  const wizardPath = join(f.root, "wizard", "web2-wizard-original.json");
  const realJournal = JSON.parse(await readFile(wizardPath, "utf8")) as {
    plan: {
      profile: unknown;
      config: Record<string, unknown> & { app: { label: string; origin: string } };
      uri: string;
      registrar: Address;
      registrarRevision: string;
      commitment: Hex;
    };
  };
  const staleConfig = {
    ...realJournal.plan.config,
    app: { ...realJournal.plan.config.app, label: "Stale Wizard Plan" },
  };
  const stalePin = await preparePin(new TextEncoder().encode(canonical(staleConfig)), "application/json");
  const staleProfile = parseWeb2ProfileDocument(realJournal.plan.profile);
  const stalePlan = prepareWeb2Registration(
    staleProfile,
    staleConfig,
    stalePin.uri,
    realJournal.plan.registrar,
    BigInt(realJournal.plan.registrarRevision),
  );
  await writeFile(
    wizardPath,
    JSON.stringify(wire({ ...realJournal, plan: stalePlan })),
    { mode: 0o600 },
  );

  // Move to fresh bucket 2 via vault directly (launch-version state).
  f.filebase.key(TOKEN_2);
  await f.vault.checkAndSave({ requestId: "c1".repeat(16), token: TOKEN_2, baseGeneration: 1 });
  const addsBeforeSigned = f.filebase.adds;
  await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    planDirectory: join(f.root, "plans"),
    trust: f.trust,
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.equal(f.filebase.has(TOKEN_2, signedRev1Cid), true, "signed installation plan must win over stale wizard plan");
  assert.equal(f.filebase.has(TOKEN_2, stalePin.uri.slice(7)), false, "stale wizard plan must not be uploaded");
  assert.equal(f.filebase.has(TOKEN_2, rev2Cid), true);
  assert.equal(f.filebase.adds, addsBeforeSigned + 2);

  // Now remove signed plan and tamper wizard plan commitment: parsePlan must reject it and upload nothing.
  await rm(join(f.root, "plans", "web2-original.json"), { force: true });
  await writeFile(
    wizardPath,
    JSON.stringify({
      ...realJournal,
      plan: { ...realJournal.plan, commitment: "0x" + "ff".repeat(32) },
    }),
    { mode: 0o600 },
  );
  f.filebase.key(TOKEN_3);
  await f.vault.checkAndSave({ requestId: "c2".repeat(16), token: TOKEN_3, baseGeneration: 2 });
  const addsBeforeTampered = f.filebase.adds;
  const tamperedRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    planDirectory: join(f.root, "plans"),
    trust: f.trust,
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(tamperedRes, { checked: 0, repaired: 0 });
  assert.equal(f.filebase.adds, addsBeforeTampered, "tampered wizard commitment must be rejected by parsePlan");

  // Review 6a: a prepared row left by an interrupted look is probed before adding (zero uploads when already held!).
  await writeFile(wizardPath, JSON.stringify(realJournal), { mode: 0o600 });
  // Restore genuine signed plan and seed a fresh bucket 4 that ALREADY holds rev 1 & rev 2,
  // while leaving a 'prepared' row (generation=NULL) in configuration-pins.sqlite!
  await writeFile(
    join(f.root, "plans", "web2-original.json"),
    JSON.stringify(signRecord(originalPlan, f.trust, f.issuer)),
    { mode: 0o600 },
  );
  const rev1Bytes = new TextEncoder().encode(canonical(realJournal.plan.config));
  const rev2Row = await f.pins.journal(f.rev2.operationId);
  assert.ok(rev2Row);
  f.filebase.key(TOKEN_4);
  f.filebase.seed(TOKEN_4, signedRev1Cid, rev1Bytes);
  // Copy rev 2 bytes from bucket 1 into bucket 4.
  const rev2Bytes = f.bucket1.pins.get(rev2Cid);
  assert.ok(rev2Bytes);
  f.filebase.seed(TOKEN_4, rev2Cid, rev2Bytes);
  await f.vault.checkAndSave({ requestId: "c3".repeat(16), token: TOKEN_4, baseGeneration: 3 });

  // Reset rev 1 row to state='prepared', generation=NULL, result_json=NULL (simulating an interrupted first check).
  const pinDbPath = join(f.root, "wizard", "web2-configuration-pins", "configuration-pins.sqlite");
  const pinDb = new DatabaseSync(pinDbPath);
  pinDb.prepare("UPDATE setup_pins SET state='prepared',generation=NULL,provider_receipt_json=NULL,result_json=NULL WHERE operation_id=?").run(f.rev1.operationId);
  pinDb.close();

  const addsBeforePrepared = f.filebase.adds;
  await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    planDirectory: join(f.root, "plans"),
    trust: f.trust,
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.equal(f.filebase.adds, addsBeforePrepared, "prepared row already held in active bucket must confirm with zero uploads");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.state, "confirmed");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 4);
});

test("Round 2 Point 1: during setup a pending rev 2 upload refused by the old storage must also confirm in the new bucket before switching, and HTTP 402/storage codes show plain copy", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachPublishingAttached();
  const rev1Cid = f.rev1.uri.slice(7);

  // Mount real Wizard HTTP server to check the exact status and plain-prose message.
  const server = createWizardServer(
    undefined,
    join(f.root, "wizard"),
    { infisical: false, cloudflare: false },
    { web2: f.setup, authorizeWeb2: async () => {} },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const postAction = async (action: string, body: Record<string, unknown> = {}) => {
    const state = await (await fetch(`${origin}/api/web2/state`)).json() as { csrf: string; view: { revision: number } };
    const res = await fetch(`${origin}/api/web2/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Wizard-Token": state.csrf, Origin: origin },
      body: JSON.stringify({ ...body, revision: state.view.revision }),
    });
    return { status: res.status, body: await res.json() as { code?: string; error?: string; view?: Web2ActionView } };
  };

  // Bucket 1 is full when activation-prepare tries rev 2 (no sidecar saved yet!).
  f.filebase.setFull(TOKEN_1, true);
  const firstFail = await postAction("activation-prepare");
  assert.equal(firstFail.status, 503);
  assert.equal(firstFail.body.code, "pin_provider_unavailable");
  assert.equal(
    firstFail.body.error,
    "This storage plan is full. Raise the plan in the same Filebase account.",
    "HTTP 402 full plan must advise raising the plan in the same Filebase account",
  );
  assert.equal(f.setup.snapshot().activation?.prepared, false, "sidecar is not saved yet");

  // Bucket 2 has room for rev 1 ONLY: storage-save MUST also require pending rev 2 and keep bucket 1 active!
  f.filebase.key(TOKEN_2);
  f.filebase.setMaxAdds(TOKEN_2, 1);
  const partialSwitch = await postAction("storage-save", { token: TOKEN_2, requestId: "d1".repeat(16), baseGeneration: 1 });
  assert.equal(partialSwitch.status, 503);
  assert.equal(partialSwitch.body.code, "pin_provider_unavailable");
  assert.equal(
    partialSwitch.body.error,
    "This storage plan is full. Raise the plan in the same Filebase account.",
  );
  assert.equal(await f.vault.activeGeneration(), 1, "bucket 2 must NOT become active before pending rev 2 confirms");
  assert.equal(f.filebase.has(TOKEN_2, rev1Cid), true);

  // Stale baseGeneration (409) also returns plain words, never generic admin copy.
  const stale409 = await postAction("storage-save", { token: TOKEN_2, requestId: "d2".repeat(16), baseGeneration: 99 });
  assert.equal(stale409.status, 409);
  assert.equal(stale409.body.code, "media_storage_generation_changed");
  assert.equal(stale409.body.error, "The storage key was changed in another window. Enter a new key to replace it.");

  // Free bucket 2 and retry storage-save: rev 1 is already held (not sent twice), pending rev 2 uploads, gen 2 commits!
  const addsBeforeRetry = f.filebase.adds;
  f.filebase.setMaxAdds(TOKEN_2, undefined);
  const okSwitch = await postAction("storage-save", { token: TOKEN_2, requestId: "d3".repeat(16), baseGeneration: 1 });
  assert.equal(okSwitch.status, 200);
  assert.equal(await f.vault.activeGeneration(), 2);
  assert.equal(f.filebase.adds, addsBeforeRetry + 1, "only pending rev 2 uploads; rev 1 is not sent twice");

  // Finishing activation-prepare now writes the sidecar with ZERO extra uploads.
  const addsBeforeAct = f.filebase.adds;
  const actDone = await postAction("activation-prepare");
  assert.equal(actDone.status, 200);
  assert.equal(f.setup.snapshot().activation?.prepared, true);
  assert.equal(f.filebase.adds, addsBeforeAct, "activation-prepare must not re-upload confirmed rev 2");
});

test("Round 2 Point 2: healthy first setup makes zero Filebase calls during installation-prepare and settled storage-reconcile", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.send("prepare", f.selection);
  await f.send("authorize", { signature: SIGNATURE });
  assert.equal((await f.pins.journal(f.rev1.operationId))?.state, "confirmed");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 1);

  // Simulate a temporary Filebase outage right before installation-prepare!
  f.filebase.setOffline(true);
  const callsBeforeInstall = f.filebase.calls;
  const planned = await f.send("installation-prepare");
  assert.ok(planned.installPlan?.planId, "healthy first setup must proceed through installation-prepare during a Filebase outage");
  assert.equal(f.filebase.calls, callsBeforeInstall, "installation-prepare must make zero Filebase calls when active gen is already confirmed");

  // Reconciling an already-settled requestId also makes zero Filebase calls!
  const rec: Web2ActionView = await f.send("storage-reconcile", { requestId: "11".repeat(16) });
  assert.equal(rec.outcome?.state, "saved");
  assert.equal(f.filebase.calls, callsBeforeInstall, "settled storage-reconcile must make zero Filebase calls");
  f.filebase.setOffline(false);
});

test("Round 2 Point 4: unreadable signed plan never falls back to wizard plan, and Check again probes prepared rows before adding", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();
  const rev1Cid = f.rev1.uri.slice(7);
  const rev2Cid = f.rev2.uri.slice(7);

  // Write a corrupted (unreadable/invalid) signed plans/web2-original.json while valid web2-wizard-original.json exists.
  await mkdir(join(f.root, "plans"), { recursive: true, mode: 0o700 });
  await writeFile(join(f.root, "plans", "web2-original.json"), "{corrupt json", { mode: 0o600 });
  f.filebase.key(TOKEN_2);
  await f.vault.checkAndSave({ requestId: "e1".repeat(16), token: TOKEN_2, baseGeneration: 1 });
  const addsBeforeCorrupt = f.filebase.adds;
  const corruptRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    planDirectory: join(f.root, "plans"),
    trust: f.trust,
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(corruptRes, { checked: 0, repaired: 0 }, "corrupt signed plan must not fall back to wizard plan");
  assert.equal(f.filebase.adds, addsBeforeCorrupt);

  // Check again (storage-check) on a site with configurationMissing=true probes an existing prepared row before adding!
  const rev1Bytes = f.bucket1.pins.get(rev1Cid);
  const rev2Bytes = f.bucket1.pins.get(rev2Cid);
  assert.ok(rev1Bytes && rev2Bytes);
  // Seed bucket 2 with BOTH files already held, and leave rev 1 as 'prepared' (interrupted look) in configuration-pins.sqlite.
  f.filebase.seed(TOKEN_2, rev1Cid, rev1Bytes);
  f.filebase.seed(TOKEN_2, rev2Cid, rev2Bytes);
  const pinDb = new DatabaseSync(join(f.root, "wizard", "web2-configuration-pins", "configuration-pins.sqlite"));
  pinDb.prepare("UPDATE setup_pins SET state='prepared',generation=NULL,provider_receipt_json=NULL,result_json=NULL WHERE operation_id=?").run(f.rev1.operationId);
  pinDb.close();

  await f.reopenStorageAndSetup();
  assert.equal(f.setup.snapshot().mediaStorage?.configurationMissing, true);
  const addsBeforeCheck = f.filebase.adds;
  const checked: Web2ActionView = await f.send("storage-check", {});
  assert.equal(checked.outcome?.state, "ok");
  assert.equal(checked.mediaStorage?.configurationMissing, undefined);
  assert.equal(f.filebase.adds, addsBeforeCheck, "Check again must confirm an already-held prepared row with zero uploads");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.state, "confirmed");
  assert.equal((await f.pins.journal(f.rev1.operationId))?.generation, 2);
});

test("startup repairWeb2ConfigurationPins recovers an unavailable observation before returning early, writes no file while offline, and keeps declined refused", { timeout: 60_000 }, async (t) => {
  const f = await createSetupHarness(t);
  await f.reachRev2Prepared();

  // Both rev 1 and rev 2 are already confirmed at generation 1.
  assert.equal((await f.pins.journal(f.rev1.operationId))?.state, "confirmed");
  assert.equal((await f.pins.journal(f.rev2.operationId))?.state, "confirmed");
  const vaultDir = join(f.root, "wizard", "community-media-vault");
  const observationCount = async () =>
    (await readdir(vaultDir)).filter((name) => name.includes("-observation-")).length;

  // Settings "Check again" during an outage writes an "unavailable" observation.
  f.filebase.setOffline(true);
  assert.deepEqual(await f.vault.recheckActive(), { state: "unavailable" });
  assert.equal((await f.vault.status())?.observation.outcome, "unavailable");
  assert.equal(await observationCount(), 1);

  // Restart while Filebase is still offline: probes once before early return,
  // writes no duplicate file, does not throw, and leaves observation unavailable.
  await f.reopenStorageAndSetup();
  const callsWhileDown = f.filebase.calls;
  const downRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(downRes, { checked: 2, repaired: 0 });
  assert.equal(f.filebase.calls, callsWhileDown + 1);
  assert.equal(await observationCount(), 1, "still-unavailable startup probe must write no new file");
  assert.equal((await f.vault.status())?.observation.outcome, "unavailable");

  // Restart once Filebase is back: probes once before early return and saves "ok".
  f.filebase.setOffline(false);
  await f.reopenStorageAndSetup();
  const callsOnRecovery = f.filebase.calls;
  const recoveredRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(recoveredRes, { checked: 2, repaired: 0 });
  assert.equal(f.filebase.calls, callsOnRecovery + 1);
  assert.equal(await observationCount(), 2);
  assert.equal((await f.vault.status())?.observation.outcome, "ok");

  // A healthy observation makes zero Filebase calls at startup.
  const callsWhenOk = f.filebase.calls;
  const okRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(okRes, { checked: 2, repaired: 0 });
  assert.equal(f.filebase.calls, callsWhenOk);

  // A "declined" observation (e.g. wrong key / wrong bucket) stays refused with
  // zero Filebase calls at startup even after restart.
  const declineVault = await openCommunityMediaVault({
    stateRoot: join(f.root, "wizard"),
    lease: f.lease,
    channel: f.key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId: f.installationId,
    send: async () => new Response("unauthorized", { status: 401 }),
  });
  t.after(() => declineVault.dispose());
  assert.deepEqual(await declineVault.recheckActive(), { state: "declined" });
  declineVault.dispose();

  await f.reopenStorageAndSetup();
  const callsWhenDeclined = f.filebase.calls;
  const declinedRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(declinedRes, { checked: 2, repaired: 0 });
  assert.equal(f.filebase.calls, callsWhenDeclined, "declined observation must not auto-probe on startup");
  assert.equal((await f.vault.status())?.observation.outcome, "declined");

  // HTTP 402 at Check again persists "unavailable" (not "declined"), so after
  // the plan is raised and the service restarts, startup recovers to "ok" automatically.
  const fullVault = await openCommunityMediaVault({
    stateRoot: join(f.root, "wizard"),
    lease: f.lease,
    channel: f.key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId: f.installationId,
    send: async () => new Response("plan full", { status: 402 }),
  });
  t.after(() => fullVault.dispose());
  assert.deepEqual(await fullVault.recheckActive(), { state: "declined", reason: "plan-full" });
  assert.equal((await fullVault.status())?.observation.outcome, "unavailable");
  fullVault.dispose();

  await f.reopenStorageAndSetup();
  const callsAfterPlanRaise = f.filebase.calls;
  const afterPlanRaiseRes = await repairWeb2ConfigurationPins({
    wizardDirectory: join(f.root, "wizard"),
    vault: f.vault,
    lease: f.lease,
    installationId: f.installationId,
    send: f.filebase.send,
  });
  assert.deepEqual(afterPlanRaiseRes, { checked: 2, repaired: 0 });
  assert.equal(f.filebase.calls, callsAfterPlanRaise + 1);
  assert.equal((await f.vault.status())?.observation.outcome, "ok");
});
