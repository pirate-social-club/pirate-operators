import { test, expect, type Locator, type Page } from "@playwright/test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { createWizardServer } from "../server/http.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { createWeb2Setup, type Web2Setup } from "../server/web2-setup.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { acquireOperation, privateDirectory, processIdentity } from "../../../deploy/linux/backend-state.ts";
import { openCommunityMediaVault } from "../../../deploy/linux/community-media-bootstrap.ts";
import type { CommunitySpeechCredential } from "../../../deploy/linux/community-speech-credential.ts";
import type { TrustAnchor } from "../../../deploy/linux/installed-records.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "../../../deploy/linux/managed-key-channel.ts";
import type {
  ConfiguredGrantSelection,
  GrantAttachmentObservation,
  ManagedOwnerGrantPort,
  OwnerGrantScope,
} from "../../../deploy/linux/web2-operator-inputs.ts";
import type { Web2PrivatePracticePolicySelection } from "../../../deploy/linux/web2-private-practice-release.ts";
import { configuredGrantSelection } from "../../../deploy/linux/web2-publishing-attachment.ts";
import { openWeb2ConfigurationPins } from "../../../deploy/linux/web2-configuration-pins.ts";
import { canonical, hashJson, hashText } from "../../../packages/community/common.ts";
import { directoryV3Runtime } from "../../../packages/community/generated/directory-v3.ts";
import { enrollmentTypedData, policyHash } from "../../../packages/community/hosted-enrollment.ts";
import { preparePin } from "../../../packages/community/ipfs.ts";
import { ownerAuthorizationTypedData } from "../../../packages/community/owner-authorization-typed-data.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import { directoryV3Abi, directoryV3Build, parseWeb2ProfileDocument } from "../../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../../packages/community/web2-registration-chain.ts";
import type { LinuxWeb2Draft, LinuxWeb2PlanSummary } from "../../../packages/community-setup/linux-web2-profile.ts";
import { danceSourceHash } from "../../../packages/dance-chain/v2/wire.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../../packages/dance/contracts.ts";
import { digest } from "../../../packages/protocol/index.ts";
import { ownerGrantDigest, validateOwnerGrant } from "../../../packages/release/owner-grant.ts";
import { filebasePinLs } from "../../../test/fixtures/filebase-pin-ls.ts";
import { a, h } from "../../../test/fixtures/web2-directory.ts";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";

// Real built Wizard UI + real createWizardServer + real createWeb2Setup + real
// openWeb2ConfigurationPins + real openCommunityMediaVault. Only Filebase, the
// chain RPC, the registrar, the installer and the grant service are simulated.
// Ways this could fail: a refused configuration upload, a lost reply without
// the file, a lost reply with the file after rotating away from a revoked key,
// or a full storage followed by a new key leaves Try again stuck forever, or a
// file already held by storage is sent twice.
test.describe.configure({ timeout: 90_000 });

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const NOW = 1_800_000_000;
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
const fbKey = (id: string, bucket = "community-a") =>
  Buffer.from(`${id}:secret-${id}:${bucket}`).toString("base64");
const TOKEN_1 = fbKey("k1");
const TOKEN_1B = fbKey("k1b");
const TOKEN_2 = fbKey("k2");
const TOKEN_OTHER_BUCKET = fbKey("other", "community-b");
const TOKEN_TAB1 = fbKey("tab1");
const TOKEN_TAB2 = fbKey("tab2");
const TOKEN_TIMEOUT = fbKey("timeout");
const TOKEN_BUSY = fbKey("busy");

type AddFault = "refused" | "lost-before" | "lost-after";

const wire = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)));

function makeFilebase() {
  const buckets = new Map<string, { pins: Set<string>; full: boolean; gatewayRefused: boolean; maxAdds?: number; adds: number }>();
  const allBuckets: Array<{ pins: Set<string>; full: boolean; gatewayRefused: boolean; maxAdds?: number; adds: number }> = [];
  const published = new Map<string, Uint8Array>();
  let adds = 0;
  let nextAddFault: AddFault | undefined;
  return {
    get adds() { return adds; },
    key(token: string, sibling?: string) {
      const bucket = sibling ? buckets.get(sibling)! : { pins: new Set<string>(), full: false, gatewayRefused: false, adds: 0 };
      assert.ok(bucket);
      if (!sibling) allBuckets.push(bucket);
      buckets.set(token, bucket);
      return bucket;
    },
    revoke(token: string) { assert.ok(buckets.delete(token)); },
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
    setGatewayRefused(token: string, refused: boolean) {
      const bucket = buckets.get(token);
      assert.ok(bucket);
      bucket.gatewayRefused = refused;
    },
    has(token: string, cid: string) { return buckets.get(token)?.pins.has(cid) ?? false; },
    failNextAdd(fault: AddFault) { nextAddFault = fault; },
    async send(request: Request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ipfs/")) {
        const cid = url.pathname.slice(6);
        const bytes = published.get(cid);
        const served = bytes && allBuckets.some((b) => !b.gatewayRefused && b.pins.has(cid));
        return served ? new Response(bytes.slice()) : new Response("missing", { status: 403 });
      }
      const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
      const bucket = buckets.get(token);
      if (!bucket) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      if (url.pathname === "/api/v0/add") {
        adds++;
        if (bucket.full || (bucket.maxAdds !== undefined && bucket.adds >= bucket.maxAdds))
          return new Response(JSON.stringify({ error: "storage_quota_exceeded" }), { status: 402 });
        const fault = nextAddFault;
        nextAddFault = undefined;
        if (fault === "refused")
          return new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 });
        if (fault === "lost-before")
          throw new Error("simulated lost add reply before storage");
        bucket.adds++;
        const bytes = new Uint8Array(await ((await request.formData()).get("file") as File).arrayBuffer());
        const cid = (await preparePin(bytes, "application/json")).uri.slice(7);
        bucket.pins.add(cid);
        published.set(cid, bytes);
        if (fault === "lost-after")
          throw new Error("simulated lost add reply after storage");
        return Response.json({ Hash: cid });
      }
      assert.equal(url.pathname, "/api/v0/pin/ls");
      return filebasePinLs(url, bucket.pins);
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

const cleanups: Array<() => unknown> = [];
test.afterEach(async () => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) await cleanup();
});

async function setupFixture(initialToken = TOKEN_1) {
  const root = await mkdtemp(join(tmpdir(), "web2-setup-upload-"));
  await privateDirectory(root);
  for (const name of ["lease", "keys", "handoff", "pins", "wizard", "dns"])
    await mkdir(join(root, name), { mode: 0o700 });
  const identity = await processIdentity(process.pid);
  assert(identity);
  const installationId = "setup-upload-" + randomBytes(8).toString("hex");
  const lease = await acquireOperation(join(root, "lease"), "setup-upload", installationId, { disposable: true }, identity.pidNamespace);
  const pair = generateKeyPairSync("ed25519");
  const issuer = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = {
    keyId: "setup-upload-issuer",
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
    capturedRoots: [join(root, "pins")],
  });
  const key = await createManagedKeyClient({
    socket: join(root, "keys/agent.sock"),
    installationId,
    authenticationKey,
    lease,
    web2SigningDirectory: join(root, "handoff"),
  });
  const filebase = makeFilebase();
  filebase.key(initialToken);
  let vault = await openCommunityMediaVault({
    stateRoot: join(root, "pins"),
    lease,
    channel: key,
    keyRef: "community-media",
    keyGeneration: 1,
    installationId,
    send: filebase.send,
  });
  let pins = await openWeb2ConfigurationPins({
    stateRoot: join(root, "pins"),
    vault,
    lease,
    installationId,
    send: filebase.send,
  });
  let agentClosed = false;
  cleanups.push(async () => {
    await pins.close();
    vault.dispose();
    key.dispose();
    if (!agentClosed) await agent.close();
    await rm(root, { recursive: true, force: true });
  });

  const saved = await vault.checkAndSave({ requestId: "11".repeat(16), token: initialToken, baseGeneration: null });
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
  await dns.select({ name: "Upload test", hostname: "community.example.com" });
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
      releaseHash: digest({ release: "setup-upload-test" }),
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
          publicityPolicyHash: hashText("setup-upload-publicity/2"),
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
    | { communityKey: Hex; installationId: Hex; uri: string; sha256: Hex; origin: string }
    | undefined;
  let rev1Pin: { operationId: Hex; uri: string } | undefined;
  let rev2Pin: { operationId: Hex; uri: string } | undefined;
  let identityPayload: Record<string, unknown> = {};
  let planSummary: LinuxWeb2PlanSummary | undefined;
  let pauseFirstPin = false;
  let failRegistrarPrepare = false;
  let lastPin: { operationId: Hex; uri: string } | undefined;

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

  const createSetup = () => createWeb2Setup(join(root, "wizard"), {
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
      lastPin = { operationId: pin.operationId, uri: pin.uri };
      if (!rev1Pin) rev1Pin = lastPin;
      else if (pin.operationId !== rev1Pin.operationId) rev2Pin = lastPin;
      if (pauseFirstPin) throw new Error("paused before first configuration upload");
      await pins.pin(pin);
    },
    configurationPins: pins,
    installation: {
      stateWriterConflicts: async () => [],
      async prepare(value) {
        const draft = value as LinuxWeb2Draft;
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
            communityId: draft.enrollment.communityId,
            origin: draft.origin,
            name: draft.name,
            controller: draft.configuration.controller,
            publisher: draft.configuration.publisher,
            registrationTransaction: null,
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
  let setup = await createSetup();
  cleanups.push(() => setup.settled());

  const send = (action: string, body: Record<string, unknown> = {}) =>
    setup.send(action, { ...body, revision: setup.snapshot().revision });
  const selection = { controller, publisher: PUBLISHER, noticeAccepted: true };

  return {
    get setup() { return setup; },
    filebase,
    get vault() { return vault; },
    get pins() { return pins; },
    send,
    selection,
    lastPin: () => lastPin!,
    rev1Pin: () => rev1Pin!,
    rev2Pin: () => rev2Pin!,
    failRegistrarPrepare: (fail: boolean) => { failRegistrarPrepare = fail; },
    stopAgent: async () => { if (!agentClosed) { agentClosed = true; await agent.close(); } },
    /** Simulates a returned live community whose vault has no saved key yet and
     * returned-tokens.json expects the old bucket's root. */
    async stageReturnedLiveWithoutKey(oldRoots: string[]) {
      await setup.settled();
      await pins.close();
      vault.dispose();
      await rm(join(root, "pins", "community-media-vault"), { recursive: true, force: true });
      await mkdir(join(root, "pins", "community-media-vault"), { mode: 0o700 });
      await writeFile(
        join(root, "pins", "community-media-vault", "returned-tokens.json"),
        JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 0, roots: oldRoots }),
        { mode: 0o600 },
      );
      vault = await openCommunityMediaVault({
        stateRoot: join(root, "pins"),
        lease,
        channel: key,
        keyRef: "community-media",
        keyGeneration: 1,
        installationId,
        send: filebase.send,
      });
      pins = await openWeb2ConfigurationPins({
        stateRoot: join(root, "pins"),
        vault,
        lease,
        installationId,
        send: filebase.send,
      });
      setup = await createSetup();
    },
    /** Stages a live community with both rev 1 and rev 2 confirmed in bucket 1. */
    async stageLive() {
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
      const sidecarPath = join(root, "wizard", "web2-activation-sidecar.json");
      const sidecar = JSON.parse(await readFile(sidecarPath, "utf8")) as Record<string, unknown>;
      await writeFile(sidecarPath, canonical({ ...sidecar, transactionHash: h("4"), confirmedOnChain: true, activationPending: false, live: true }) + "\n", { mode: 0o600 });
      await setup.settled();
      setup = await createSetup();
      assert.equal(setup.snapshot().activation?.live, true);
    },
    /** Saves the rev 1 enrollment request without having touched setup_pins yet,
     * so loading the Wizard page triggers the first configuration upload. */
    async stageRev1() {
      pauseFirstPin = true;
      await assert.rejects(send("prepare", selection), /paused before first configuration upload/);
      pauseFirstPin = false;
      assert.equal(setup.snapshot().enrollmentStep, "prepare");
      assert.equal(filebase.adds, 0);
    },
    /** Completes rev 1, installation, registration and publishing so loading the
     * Wizard page triggers the rev 2 configuration upload (activation-prepare). */
    async stageRev2() {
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
      assert.equal(setup.snapshot().publishing?.live, true);
      assert.equal(setup.snapshot().publishing?.attached, true);
      assert.equal(setup.snapshot().activation?.prepared, false);
    },
  };
}

async function openWizard(page: Page, setup: Web2Setup, lang?: "ar") {
  const server = createWizardServer(
    undefined,
    dist,
    { infisical: false, cloudflare: false },
    { web2: setup, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await page.context().route(`${SIGNING_ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Simulated signing site</title>" }),
  );
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST")
      posts.push(new URL(request.url()).pathname.replace("/api/web2/", ""));
  });
  const { port } = server.address() as AddressInfo;
  await page.goto(`http://127.0.0.1:${port}/?setup=linux-web2${lang ? `&lang=${lang}` : ""}`);
  return posts;
}

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const shown = (locator: Locator) => expect(locator).toBeVisible({ timeout: 20_000 });

const configurations = [
  {
    name: "first configuration (rev 1)",
    stage: (f: Awaited<ReturnType<typeof setupFixture>>) => f.stageRev1(),
    retryAction: "resume-prepare",
    nextHeading: "Register your community",
  },
  {
    name: "second configuration (rev 2)",
    stage: (f: Awaited<ReturnType<typeof setupFixture>>) => f.stageRev2(),
    retryAction: "activation-prepare",
    nextHeading: "Turn on Study, Karaoke and Dance",
  },
] as const;

for (const cfg of configurations) {
  test(`${cfg.name}: Try again sends again after a refused upload`, async ({ page }) => {
    const f = await setupFixture();
    await cfg.stage(f);
    const addsBefore = f.filebase.adds;
    f.filebase.failNextAdd("refused");

    const posts = await openWizard(page, f.setup);
    await shown(heading(page, "Setup stopped"));
    expect(f.filebase.adds).toBe(addsBefore + 1);
    expect((await f.pins.journal(f.lastPin().operationId))?.state).toBe("uncertain");

    await button(page, "Try again").click();
    await shown(heading(page, cfg.nextHeading));
    expect(f.filebase.adds).toBe(addsBefore + 2);
    expect(posts.filter((p) => p === cfg.retryAction)).toHaveLength(2);
    const journal = await f.pins.journal(f.lastPin().operationId);
    expect(journal?.state).toBe("confirmed");
    expect(journal?.generation).toBe(1);
  });

  test(`${cfg.name}: Try again sends again after a lost reply when storage does not have the file`, async ({ page }) => {
    const f = await setupFixture();
    await cfg.stage(f);
    const addsBefore = f.filebase.adds;
    f.filebase.failNextAdd("lost-before");

    const posts = await openWizard(page, f.setup);
    await shown(heading(page, "Setup stopped"));
    expect(f.filebase.adds).toBe(addsBefore + 1);
    expect((await f.pins.journal(f.lastPin().operationId))?.providerReceipt).toBeNull();

    await button(page, "Try again").click();
    await shown(heading(page, cfg.nextHeading));
    expect(f.filebase.adds).toBe(addsBefore + 2);
    expect(posts.filter((p) => p === cfg.retryAction)).toHaveLength(2);
    const journal = await f.pins.journal(f.lastPin().operationId);
    expect(journal?.state).toBe("confirmed");
    expect(journal?.generation).toBe(1);
  });

  test(`${cfg.name}: Try again finds a file already stored after a lost reply without sending twice`, async ({ page }) => {
    // Same storage key: found and not sent again.
    const same = await setupFixture();
    await cfg.stage(same);
    const sameAdds = same.filebase.adds;
    same.filebase.failNextAdd("lost-after");

    await openWizard(page, same.setup);
    await shown(heading(page, "Setup stopped"));
    expect(same.filebase.adds).toBe(sameAdds + 1);

    await button(page, "Try again").click();
    await shown(heading(page, cfg.nextHeading));
    expect(same.filebase.adds).toBe(sameAdds + 1);
    expect((await same.pins.journal(same.lastPin().operationId))?.state).toBe("confirmed");

    // Rotated key for the same bucket after revoking the original key: still found and not sent again.
    const rotated = await setupFixture();
    await cfg.stage(rotated);
    const rotatedAdds = rotated.filebase.adds;
    rotated.filebase.failNextAdd("lost-after");

    await openWizard(page, rotated.setup);
    await shown(heading(page, "Setup stopped"));
    expect(rotated.filebase.adds).toBe(rotatedAdds + 1);
    await expect(button(page, "Change storage key")).toHaveCount(0);

    rotated.filebase.key(TOKEN_1B, TOKEN_1);
    rotated.filebase.revoke(TOKEN_1);

    await button(page, "Try again").click();
    await shown(button(page, "Change storage key"));
    await shown(heading(page, "Setup stopped"));
    await expect(page.locator('[data-error-code="community_storage_access_unconfirmed"]')).toBeVisible();

    await page.reload();
    await shown(heading(page, "Setup stopped"));
    await shown(button(page, "Change storage key"));
    await expect(page.locator('[data-error-code="community_storage_access_unconfirmed"]')).toBeVisible();

    await button(page, "Change storage key").click();
    await shown(heading(page, "Connect storage"));
    await page.getByLabel("Filebase key").fill(TOKEN_1B);
    await button(page, "Save").click();

    await shown(heading(page, cfg.nextHeading));
    expect(rotated.filebase.adds).toBe(rotatedAdds + 1);
    const journal = await rotated.pins.journal(rotated.lastPin().operationId);
    expect(journal?.state).toBe("confirmed");
    expect(journal?.generation).toBe(2);
  });

  test(`${cfg.name}: Change storage key sends with a new storage key after a full storage refused the upload`, async ({ page }) => {
    const f = await setupFixture();
    await cfg.stage(f);
    const addsBefore = f.filebase.adds;
    f.filebase.setFull(TOKEN_1, true);

    const posts = await openWizard(page, f.setup);
    await shown(heading(page, "Setup stopped"));
    await shown(button(page, "Try again"));
    await shown(button(page, "Change storage key"));
    await expect(page.locator('[data-error-code="pin_provider_unavailable"]')).toBeVisible();
    expect(f.filebase.adds).toBe(addsBefore + 1);
    expect((await f.pins.journal(f.lastPin().operationId))?.providerReceipt?.status).toBe(402);

    // Phone width: both buttons fit inside the viewport without overlap.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
    const changeBox = await button(page, "Change storage key").boundingBox();
    const retryBox = await button(page, "Try again").boundingBox();
    assert(changeBox && retryBox);
    expect(
      changeBox.x + changeBox.width <= retryBox.x ||
      retryBox.x + retryBox.width <= changeBox.x ||
      changeBox.y + changeBox.height <= retryBox.y ||
      retryBox.y + retryBox.height <= changeBox.y,
    ).toBe(true);

    // Reload returns to the same stopped page with the same button.
    await page.reload();
    await shown(heading(page, "Setup stopped"));
    await shown(button(page, "Try again"));
    await shown(button(page, "Change storage key"));
    await expect(page.locator('[data-error-code="pin_provider_unavailable"]')).toBeVisible();
    expect(f.filebase.adds).toBe(addsBefore + 2);

    // Bucket 1 stays full; before anything is stored (rev 1) another bucket works, and after rev 1 a working key of the same bucket continues setup.
    const replacement = cfg.retryAction === "resume-prepare" ? TOKEN_OTHER_BUCKET : TOKEN_2;
    f.filebase.key(replacement);
    await button(page, "Change storage key").click();
    await shown(heading(page, "Connect storage"));
    await page.getByLabel("Filebase key").fill(replacement);
    await button(page, "Save").click();

    await shown(heading(page, cfg.nextHeading));
    expect(f.filebase.adds).toBe(addsBefore + (cfg.retryAction === "activation-prepare" ? 4 : 3));
    expect(posts.filter((p) => p === cfg.retryAction)).toHaveLength(3);
    const pin = f.lastPin();
    const journal = await f.pins.journal(pin.operationId);
    expect(journal?.state).toBe("confirmed");
    expect(journal?.generation).toBe(2);
    expect(f.filebase.has(replacement, pin.uri.slice(7))).toBe(true);
    expect(f.filebase.has(replacement, f.rev1Pin().uri.slice(7))).toBe(true);
  });
  test(`${cfg.name}: refusing gateway shows Change storage key on Setup stopped and confirms with a working key`, async ({ page }) => {
    const f = await setupFixture();
    await cfg.stage(f);
    f.filebase.setGatewayRefused(TOKEN_1, true);

    await openWizard(page, f.setup);
    await shown(heading(page, "Setup stopped"));
    await expect(page.locator('[data-error-code="public_ipfs_unavailable"]')).toBeVisible();
    await shown(button(page, "Try again"));
    await shown(button(page, "Change storage key"));

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);

    f.filebase.key(TOKEN_2);
    await button(page, "Change storage key").click();
    await shown(heading(page, "Connect storage"));
    await page.getByLabel("Filebase key").fill(TOKEN_2);
    await button(page, "Save").click();

    await shown(heading(page, cfg.nextHeading));
    const pin = f.lastPin();
    const journal = await f.pins.journal(pin.operationId);
    expect(journal?.state).toBe("confirmed");
    expect(journal?.generation).toBe(2);
    expect(f.filebase.has(TOKEN_2, pin.uri.slice(7))).toBe(true);
    expect(f.filebase.has(TOKEN_2, f.rev1Pin().uri.slice(7))).toBe(true);
  });
}

test("confirmed upload whose old key was revoked shows coded Setup stopped with Change storage key and recovers with a rotated key", async ({ page }) => {
  const f = await setupFixture();
  f.failRegistrarPrepare(true);
  await assert.rejects(f.send("prepare", f.selection), /hosted_request_refused/);
  f.failRegistrarPrepare(false);
  expect((await f.pins.journal(f.rev1Pin().operationId))?.state).toBe("confirmed");
  const addsAfterConfirm = f.filebase.adds;

  f.filebase.key(TOKEN_1B, TOKEN_1);
  f.filebase.revoke(TOKEN_1);

  await openWizard(page, f.setup);
  await shown(heading(page, "Setup stopped"));
  await expect(page.locator("[data-error-code]")).toBeVisible();
  await shown(button(page, "Change storage key"));

  await button(page, "Change storage key").click();
  await shown(heading(page, "Connect storage"));
  await page.getByLabel("Filebase key").fill(TOKEN_1B);
  await button(page, "Save").click();

  await shown(heading(page, "Register your community"));
  expect(f.filebase.adds).toBe(addsAfterConfirm);
  expect((await f.pins.journal(f.rev1Pin().operationId))?.generation).toBe(2);
});

test("replacing with a key whose storage fills up after rev 1 keeps the old key active, does not auto-reconcile, and retries without duplicating rev 1", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();
  const rev1Cid = f.rev1Pin().uri.slice(7);
  const rev2Cid = f.rev2Pin().uri.slice(7);
  const addsBefore = f.filebase.adds;

  const posts = await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await shown(heading(page, "Settings"));
  await page.getByRole("button", { name: /Storage/ }).click();
  await shown(heading(page, "Storage"));
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  // Replacement key accepts rev 1 and fills up (HTTP 402) on rev 2.
  f.filebase.key(TOKEN_2);
  f.filebase.setMaxAdds(TOKEN_2, 1);
  await page.getByLabel("Filebase key").fill(TOKEN_2);
  await button(page, "Save").click();

  await shown(heading(page, "Setup stopped"));
  await expect(page.locator('[data-error-code="pin_provider_unavailable"]')).toBeVisible();
  await expect(
    page.getByText("This storage bucket is full. Use another storage key, or free space and try again.", { exact: true }),
  ).toBeVisible();
  await shown(button(page, "Try again"));
  await shown(button(page, "Change storage key"));
  // A coded refusal must NEVER fire an automatic storage-reconcile!
  expect(posts.filter((p) => p === "storage-save")).toHaveLength(1);
  expect(posts.filter((p) => p === "storage-reconcile")).toHaveLength(0);
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(1);
  expect(f.setup.snapshot().mediaStorage?.configurationMissing).toBeUndefined();

  // Back, empty field, and reload all rightly keep showing the old active storage (gen 1, Connected).
  await button(page, "Change storage key").click();
  await shown(heading(page, "Connect storage"));
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(1);

  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));
  await button(page, "Save").click();
  await shown(heading(page, "Storage"));
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(1);

  await page.reload();
  await shown(heading(page, "Your community is live"));
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(1);

  // Try TOKEN_2 again (still full on rev 2 -> rev 1 is NOT uploaded twice), then free space and click Try again.
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await page.getByLabel("Filebase key").fill(TOKEN_2);
  await button(page, "Save").click();
  await shown(heading(page, "Setup stopped"));
  expect(posts.filter((p) => p === "storage-reconcile")).toHaveLength(0);
  // First try: +2 (rev1 ok, rev2 402); second try: +1 (rev1 held so skipped, rev2 402).
  expect(f.filebase.adds).toBe(addsBefore + 3);

  f.filebase.setMaxAdds(TOKEN_2, undefined);
  await button(page, "Try again").click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  expect(f.filebase.has(TOKEN_2, rev1Cid)).toBe(true);
  expect(f.filebase.has(TOKEN_2, rev2Cid)).toBe(true);
  expect(f.filebase.adds).toBe(addsBefore + 4);
});

test("returned site with oldStorageGone on a full bucket repeats cleanly with Try again after freeing space", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();
  const rev1Cid = f.rev1Pin().uri.slice(7);
  const rev2Cid = f.rev2Pin().uri.slice(7);
  await f.stageReturnedLiveWithoutKey([rev1Cid]);

  await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));
  await expect(page.getByText("Copy a key for your community’s bucket from", { exact: false })).toBeVisible();
  await expect(page.getByText("Create a bucket in", { exact: false })).toHaveCount(0);

  f.filebase.key(TOKEN_OTHER_BUCKET);
  f.filebase.setFull(TOKEN_OTHER_BUCKET, true);
  await page.getByLabel("Filebase key").fill(TOKEN_OTHER_BUCKET);
  await button(page, "Save").click();
  await button(page, "Old storage is gone, use this one").click();
  await shown(heading(page, "Use this storage instead?"));
  await button(page, "Use this storage").click();

  await shown(heading(page, "Setup stopped"));
  await expect(page.locator('[data-error-code="pin_provider_unavailable"]')).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  expect(f.setup.snapshot().mediaStorage?.configurationMissing).toBe(true);

  // Freeing space and clicking Try again directly preserves baseGeneration: null and recovers the committed request.
  f.filebase.setFull(TOKEN_OTHER_BUCKET, false);
  await button(page, "Try again").click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  expect(f.setup.snapshot().mediaStorage?.configurationMissing).toBeUndefined();
  expect(f.filebase.has(TOKEN_OTHER_BUCKET, rev1Cid)).toBe(true);
  expect(f.filebase.has(TOKEN_OTHER_BUCKET, rev2Cid)).toBe(true);
});

test("returned site with oldStorageGone on a full bucket shows Needs attention in Settings until Check again confirms both files", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();
  const rev1Cid = f.rev1Pin().uri.slice(7);
  const rev2Cid = f.rev2Pin().uri.slice(7);
  await f.stageReturnedLiveWithoutKey([rev1Cid]);

  await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  f.filebase.key(TOKEN_OTHER_BUCKET);
  f.filebase.setFull(TOKEN_OTHER_BUCKET, true);
  await page.getByLabel("Filebase key").fill(TOKEN_OTHER_BUCKET);
  await button(page, "Save").click();
  await button(page, "Old storage is gone, use this one").click();
  await shown(heading(page, "Use this storage instead?"));
  await button(page, "Use this storage").click();

  await shown(heading(page, "Setup stopped"));
  await expect(page.locator('[data-error-code="pin_provider_unavailable"]')).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  expect(f.setup.snapshot().mediaStorage?.configurationMissing).toBe(true);

  // Reloading opens Settings automatically with Storage marked Needs attention.
  await page.reload();
  await shown(heading(page, "Settings"));
  await expect(page.getByRole("button", { name: /Storage/ })).toContainText("Needs attention");
  await page.getByRole("button", { name: /Storage/ }).click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Community files aren’t confirmed in this storage yet.", { exact: true })).toBeVisible();

  // Freeing the bucket and clicking Check again confirms both files and switches Storage to Connected.
  f.filebase.setFull(TOKEN_OTHER_BUCKET, false);
  await button(page, "Check again").click();
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.configurationMissing).toBeUndefined();
  expect(f.filebase.has(TOKEN_OTHER_BUCKET, rev1Cid)).toBe(true);
  expect(f.filebase.has(TOKEN_OTHER_BUCKET, rev2Cid)).toBe(true);
});

test("a storage save and reconcile timeout still offers Change storage key on Setup stopped", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();

  await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  await page.route("**/api/web2/storage-save", (route) => route.abort("timedout"), { times: 1 });
  await page.route("**/api/web2/storage-reconcile", (route) => route.abort("timedout"), { times: 1 });
  await page.getByLabel("Filebase key").fill(TOKEN_TIMEOUT);
  await button(page, "Save").click();

  await shown(heading(page, "Setup stopped"));
  await shown(button(page, "Try again"));
  await shown(button(page, "Change storage key"));
  await button(page, "Change storage key").click();
  await shown(heading(page, "Connect storage"));
});

test("when the server stays busy after a lost storage reply, polling continues until idle so Change storage key works", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();

  await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  // Drop storage-save and report busy: true on the first two /api/web2/state reads, then idle.
  let stateReadsWhileBusy = 0;
  await page.route("**/api/web2/storage-save", (route) => route.abort("failed"), { times: 1 });
  await page.route("**/api/web2/state", async (route) => {
    const res = await route.fetch();
    const json = await res.json() as { view: Record<string, unknown> };
    stateReadsWhileBusy++;
    if (stateReadsWhileBusy <= 2) json.view.busy = true;
    await route.fulfill({ response: res, body: JSON.stringify(json) });
  });

  await page.getByLabel("Filebase key").fill(TOKEN_BUSY);
  await button(page, "Save").click();

  await shown(heading(page, "Setup stopped"));
  // Wait for polling to observe idle (3rd state read) and verify Change storage key then responds.
  await expect.poll(() => stateReadsWhileBusy, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  await button(page, "Change storage key").click();
  await shown(heading(page, "Connect storage"));
});

test("a 409 storage generation conflict never overwrites, empties the field, shows present state, and sends only a fresh key", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();

  const posts = await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  // Another window rotates storage from gen 1 to gen 2 before this window clicks Save.
  f.filebase.key(TOKEN_TAB2, TOKEN_1);
  await f.send("storage-save", { token: TOKEN_TAB2, requestId: "cc".repeat(16), baseGeneration: 1 });
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);

  f.filebase.key(TOKEN_TAB1);
  const field = page.getByLabel("Filebase key");
  await field.fill(TOKEN_TAB1);
  await button(page, "Save").click();

  await shown(heading(page, "Connect storage"));
  await expect(heading(page, "Setup stopped")).toHaveCount(0);
  await expect(button(page, "Try again")).toHaveCount(0);
  await expect(page.locator('[data-error-code="media_storage_generation_changed"]')).toBeVisible();
  await expect(
    page.getByText("The storage key was changed in another window. Enter a new key to replace it.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Current storage: Connected", { exact: true })).toBeVisible();
  await expect(field).toHaveValue("");
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  expect(posts.filter((p) => p === "storage-save")).toHaveLength(1);

  // Clicking Save with an empty field sends nothing and never resends the old entry.
  await button(page, "Save").click();
  await expect(page.getByText("Enter a key.", { exact: true })).toBeVisible();
  await button(page, "Save").click();
  await expect(page.getByText("Enter a key.", { exact: true })).toBeVisible();
  expect(posts.filter((p) => p === "storage-save")).toHaveLength(1);
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);

  // Only a fresh entry is sent under generation 2 and becomes generation 3.
  f.filebase.key(TOKEN_2, TOKEN_TAB2);
  await field.fill(TOKEN_2);
  await button(page, "Save").click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(3);
  expect(posts.filter((p) => p === "storage-save")).toHaveLength(2);
});

test("retrying a failed storage save after another window rotated storage refuses with 409 in Arabic instead of overwriting", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await setupFixture();
  await f.stageLive();

  await openWizard(page, f.setup, "ar");
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  // First attempt fails on a full bucket -> Setup stopped with Try again.
  f.filebase.key(TOKEN_TAB1);
  f.filebase.setFull(TOKEN_TAB1, true);
  await page.getByLabel("Filebase key").fill(TOKEN_TAB1);
  await button(page, "Save").click();
  await shown(heading(page, "Setup stopped"));
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(1);

  // Another window rotates storage to generation 2 while this window sits on Setup stopped.
  f.filebase.key(TOKEN_TAB2, TOKEN_1);
  await f.send("storage-save", { token: TOKEN_TAB2, requestId: "cd".repeat(16), baseGeneration: 1 });
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);

  // Even after freeing space, Try again keeps baseGeneration 1 and never overwrites generation 2.
  f.filebase.setFull(TOKEN_TAB1, false);
  await button(page, "Try again").click();
  await shown(heading(page, "Connect storage"));
  await expect(page.locator('[data-error-code="media_storage_generation_changed"]')).toBeVisible();
  await expect(
    page.getByText("تغيّر مفتاح التخزين في نافذة أخرى. أدخل مفتاحاً جديداً لاستبداله.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("التخزين الحالي: متّصل", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Filebase key")).toHaveValue("");
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(setupLayoutProblems, { rail: false })).toEqual([]);
});

test("on a live site a lost storage reply that reloads to not-saved reopens Connect storage and rejects empty Save", async ({ page }) => {
  const f = await setupFixture();
  await f.stageLive();

  const posts = await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));

  // Server commits gen 2 for Window 1, then both the save reply and reconcile drop.
  f.filebase.key(TOKEN_TAB1, TOKEN_1);
  await page.route(
    "**/api/web2/storage-save",
    async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await page.route("**/api/web2/storage-reconcile", (route) => route.abort("failed"), { times: 1 });
  await page.getByLabel("Filebase key").fill(TOKEN_TAB1);
  await button(page, "Save").click();
  await shown(heading(page, "Setup stopped"));
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);

  // Window 2 supersedes gen 2 with gen 3 before Window 1 reloads.
  f.filebase.key(TOKEN_TAB2, TOKEN_TAB1);
  await f.send("storage-save", { token: TOKEN_TAB2, requestId: "ce".repeat(16), baseGeneration: 2 });
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(3);

  // Reloading runs lostSave reconcile -> server says not-saved -> Connect storage opens with the error.
  await page.reload();
  await shown(heading(page, "Connect storage"));
  await expect(heading(page, "Your community is live")).toHaveCount(0);
  await expect(page.getByText("Not saved. Enter the key again.", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Filebase key")).toHaveValue("");

  // Clicking Save with an empty field after not-saved asks for a key instead of closing to Connected.
  const savesBeforeEmpty = posts.filter((p) => p === "storage-save").length;
  await button(page, "Save").click();
  await shown(heading(page, "Connect storage"));
  await expect(page.getByText("Enter a key.", { exact: true })).toBeVisible();
  expect(posts.filter((p) => p === "storage-save")).toHaveLength(savesBeforeEmpty);
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(3);

  // Entering a fresh key saves cleanly as generation 4.
  f.filebase.key(TOKEN_2, TOKEN_TAB2);
  await page.getByLabel("Filebase key").fill(TOKEN_2);
  await button(page, "Save").click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(4);
});

test("Setup stopped for a non-storage reason does not show Change storage key", async ({ page }) => {
  const f = await setupFixture();
  await f.stageRev1();
  f.failRegistrarPrepare(true);

  await openWizard(page, f.setup);
  await shown(heading(page, "Setup stopped"));
  await expect(page.locator('[data-error-code="hosted_request_refused"]')).toBeVisible();
  await shown(button(page, "Try again"));
  await expect(button(page, "Change storage key")).toHaveCount(0);
});

test("live site refuses another bucket naming the current bucket without Old storage is gone, accepts same-bucket rotation, and says try again if key agent is silent", async ({ page }) => {
  const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");
  const keyA1 = b64("ak1:as1:community-a");
  const keyA2 = b64("ak2:as2:community-a");
  const keyB = b64("bk1:bs1:other-bucket");
  const f = await setupFixture(keyA1);
  await f.stageLive();

  await openWizard(page, f.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));
  await expect(page.getByText("Copy a key for your community’s bucket from", { exact: false })).toBeVisible();
  await expect(page.getByText("Create a bucket in", { exact: false })).toHaveCount(0);

  // Entering a key of another bucket refuses before writing anything and never offers Old storage is gone.
  f.filebase.key(keyB);
  const addsBefore = f.filebase.adds;
  await page.getByLabel("Filebase key").fill(keyB);
  await button(page, "Save").click();
  await expect(
    page.getByText("This site’s files are in community-a. Use a key for that bucket.", { exact: true }),
  ).toBeVisible();
  await expect(button(page, "Old storage is gone, use this one")).toHaveCount(0);
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(1);
  expect(f.filebase.adds).toBe(addsBefore);

  // Entering a new key of the same bucket succeeds without re-uploading either configuration file.
  f.filebase.key(keyA2, keyA1);
  await page.getByLabel("Filebase key").fill(keyA2);
  await button(page, "Save").click();
  await shown(heading(page, "Storage"));
  await expect(page.getByText("Connected", { exact: true })).toBeVisible();
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);
  expect(f.filebase.adds).toBe(addsBefore);

  // With the key agent silent, replacing says "Try again", not wrong bucket.
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));
  await f.stopAgent();
  await page.getByLabel("Filebase key").fill(keyB);
  await button(page, "Save").click();
  await expect(page.getByText("Couldn’t check your current storage key. Try again.", { exact: true })).toBeVisible();
  await expect(button(page, "Old storage is gone, use this one")).toHaveCount(0);
  expect(f.setup.snapshot().mediaStorage?.generation).toBe(2);

  // If the saved key itself has an unreadable shape on a live site, replacing also says "Try again" and writes nothing.
  const opaque = await setupFixture("opaque-saved-key");
  await opaque.stageLive();
  const opaqueAdds = opaque.filebase.adds;
  opaque.filebase.key(keyB);
  await openWizard(page, opaque.setup);
  await shown(heading(page, "Your community is live"));
  await button(page, "Settings").click();
  await page.getByRole("button", { name: /Storage/ }).click();
  await button(page, "Replace key").click();
  await shown(heading(page, "Connect storage"));
  await page.getByLabel("Filebase key").fill(keyB);
  await button(page, "Save").click();
  await expect(page.getByText("Couldn’t check your current storage key. Try again.", { exact: true })).toBeVisible();
  await expect(button(page, "Old storage is gone, use this one")).toHaveCount(0);
  expect(opaque.setup.snapshot().mediaStorage?.generation).toBe(1);
  expect(opaque.filebase.adds).toBe(opaqueAdds);
});
