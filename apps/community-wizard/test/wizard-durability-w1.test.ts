import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  stringToHex,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
} from "../../../packages/community/common.ts";
import { preparePin } from "../../../packages/community/ipfs.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  web2ProfileDocument,
} from "../../../packages/community/web2-directory.ts";
import { directoryV3Runtime } from "../../../packages/community/generated/directory-v3.ts";
import { linuxWeb2DraftFrom } from "../../../packages/community-setup/linux-web2-profile.ts";
import { danceSourceHash } from "../../../packages/dance-chain/v2/wire.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../../packages/dance/contracts.ts";
import { digest } from "../../../packages/protocol/index.ts";
import type { Web2PrivatePracticePolicySelection } from "../../../deploy/linux/web2-private-practice-release.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2ActivationSetup } from "../server/web2-activation-setup.ts";
import type { Web2Setup } from "../server/web2-setup.ts";
import {
  ACTIVATION_OBSERVE_MS,
  ACTIVATION_SAFE_BLOCK_BUDGET_MS,
  classifyObserveFailure,
  isActivationPendingError,
  safeErrorCode,
  stoppedFailureFromError,
  stoppedStatusPresentation,
} from "../src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

test("stopped-screen failure helpers preserve safe error codes and withhold unsafe internals", () => {
  const codedRunnerError = Object.assign(
    new Error(
      "The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
    ),
    {
      status: 409,
      code: "web2_private_practice_activation_plan_missing",
    },
  );
  const stopped = stoppedFailureFromError(codedRunnerError);
  assert.deepEqual(stopped, {
    kind: "stopped",
    message:
      "The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
    code: "web2_private_practice_activation_plan_missing",
    detail:
      "The retained original installation plan is missing for private-practice activation. Reconcile installation status before retrying.",
  });
  assert.deepEqual(
    stoppedStatusPresentation({ detail: stopped.detail, code: stopped.code }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      detail: stopped.detail,
      code: "web2_private_practice_activation_plan_missing",
    },
  );

  // Raw non-runner exceptions never leak raw messages or unsafe codes onto StatusPage.
  const leaked = Object.assign(
    new Error("provider secret sk_live_fixture_000\n    at internal.ts:42"),
    { code: "ERR_ASSERTION" },
  );
  const sanitized = stoppedFailureFromError(leaked);
  assert.equal(sanitized.code, undefined);
  assert.equal(sanitized.detail, undefined);
  assert.deepEqual(
    stoppedStatusPresentation({
      detail: "line1\nline2",
      code: "Not A Code!",
    }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
    },
  );
  assert.equal(safeErrorCode("web2_activation_safe_block_pending"), "web2_activation_safe_block_pending");
  assert.equal(safeErrorCode("ERR_ASSERTION"), undefined);
  assert.equal(safeErrorCode("a"), undefined);
  assert.equal(safeErrorCode("has space"), undefined);
});

test("safe_block_pending observation policy polls across >15s and 12-15m window without tripping temporary limit", () => {
  assert.equal(ACTIVATION_OBSERVE_MS, 5000);
  assert.ok(
    ACTIVATION_SAFE_BLOCK_BUDGET_MS >= 12 * 60 * 1000 &&
      ACTIVATION_SAFE_BLOCK_BUDGET_MS <= 15 * 60 * 1000,
    "safe-block observation budget must cover MegaETH's 6-7 minute lag with headroom",
  );

  // Over 100 consecutive safe_block_pending / transaction_pending polls (>8 minutes at 5s)
  // never exhaust OBSERVE_TEMPORARY_LIMIT = 5.
  let temporaryCount = 0;
  for (let poll = 0; poll < 100; poll++) {
    const err = Object.assign(new Error("waiting"), {
      status: 503,
      code:
        poll < 5
          ? "web2_activation_transaction_pending"
          : "web2_activation_safe_block_pending",
    });
    assert.equal(isActivationPendingError(err), true);
    const decision = classifyObserveFailure({
      key: "activation-reconcile",
      error: err,
      temporaryCount,
      temporaryLimit: 5,
    });
    assert.equal(decision.tolerate, true, `poll ${poll} must keep polling`);
    assert.equal(decision.nextTemporaryCount, 0);
    temporaryCount = decision.nextTemporaryCount;
  }

  // Non-pending 503 errors still exhaust OBSERVE_TEMPORARY_LIMIT = 5.
  for (let i = 1; i <= 5; i++) {
    const d = classifyObserveFailure({
      key: "activation-reconcile",
      error: Object.assign(new Error("rpc down"), {
        status: 503,
        code: "web2_activation_directory_unavailable",
      }),
      temporaryCount,
      temporaryLimit: 5,
    });
    assert.equal(d.tolerate, true);
    assert.equal(d.nextTemporaryCount, i);
    temporaryCount = d.nextTemporaryCount;
  }
  const sixth = classifyObserveFailure({
    key: "activation-reconcile",
    error: Object.assign(new Error("rpc down"), {
      status: 503,
      code: "web2_activation_directory_unavailable",
    }),
    temporaryCount,
    temporaryLimit: 5,
  });
  assert.equal(sixth.tolerate, false);

  // Hard 409 failures stop immediately (never tolerated as temporary).
  const reverted = classifyObserveFailure({
    key: "activation-reconcile",
    error: Object.assign(new Error("reverted"), {
      status: 409,
      code: "web2_activation_transaction_reverted",
    }),
    temporaryCount: 0,
    temporaryLimit: 5,
  });
  assert.equal(reverted.tolerate, false);
});

test("HTTP server maps coded AssertionError to 409/503 JSON, withholds raw assertions, and surfaces codes through client", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-wizard-http-w1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let mode:
    | "known-assertion"
    | "unknown-assertion"
    | "unavailable-assertion"
    | "raw-assertion"
    | "generated-assertion"
    | "community-409" = "known-assertion";

  const fakeWeb2 = {
    snapshot: () => ({
      schema: "pirate.web2-wizard-view/1",
      revision: 1,
      phase: "running",
      busy: false,
      signingOrigin: null,
      serverPublisher: null,
      publishing: null,
      activation: null,
      notice: "test",
      policy: {
        chainId: 6343,
        serviceOrigin: "https://hosted.example",
        admissionPolicy: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
        controllerInitialWei: "0",
        publisherInitialWei: "0",
      },
      selection: null,
      challenge: null,
      enrollment: null,
      controllerAuthorized: false,
      registrationRetryRequired: false,
      installationUnconfirmed: false,
      fundingAvailable: false,
      fundingAuthorized: false,
      recipients: [],
      installationAvailable: true,
      installPlan: null,
      installationApproved: false,
      installationChallenge: null,
      observation: null,
      mediaStorage: null,
      speechCredential: null,
      telegram: null,
      dns: null,
    }),
    async send() {
      if (mode === "known-assertion") {
        assert(false, "web2_private_practice_activation_plan_missing");
      }
      if (mode === "unknown-assertion") {
        assert(false, "web2_custom_invariant_failed");
      }
      if (mode === "unavailable-assertion") {
        assert(false, "directory_binding_event_unavailable");
      }
      if (mode === "raw-assertion") {
        assert(false, "leaked secret=fixture-token-999 failed");
      }
      if (mode === "generated-assertion") {
        assert.equal(1, 2);
      }
      throw new CommunityError("web2_private_practice_activation_plan_missing", 409);
    },
    async settled() {},
    publishingAttachment: async () => {
      throw new Error("unused");
    },
  } as unknown as Web2Setup;

  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    {
      web2: fakeWeb2,
      authorizeWeb2: async () => {},
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = `http://127.0.0.1:${addr.port}`;

  const client = createWeb2WizardClient((input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
    return fetch(`${origin}${path}`, {
      ...init,
      headers: { ...(init?.headers as Record<string, string>), Origin: origin },
    });
  });
  const snap = await client.state();

  // 1. Known coded AssertionError -> 409 with exact web2Corrections message + code.
  mode = "known-assertion";
  const err1 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err1 instanceof Error);
  assert.equal((err1 as { status?: number }).status, 409);
  assert.equal(
    (err1 as { code?: string }).code,
    "web2_private_practice_activation_plan_missing",
  );
  const stopped1 = stoppedFailureFromError(err1);
  assert.equal(stopped1.code, "web2_private_practice_activation_plan_missing");
  assert.match(stopped1.detail ?? "", /retained original installation plan is missing/);

  // 2. Unknown snake-case AssertionError -> coded 409 with safe fallback message.
  mode = "unknown-assertion";
  const err2 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err2 instanceof Error);
  assert.equal((err2 as { status?: number }).status, 409);
  assert.equal((err2 as { code?: string }).code, "web2_custom_invariant_failed");
  assert.match(err2.message, /This Web2 step did not complete/);

  // 3. Snake-case *_unavailable AssertionError -> coded 503.
  mode = "unavailable-assertion";
  const err3 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err3 instanceof Error);
  assert.equal((err3 as { status?: number }).status, 503);
  assert.equal(
    (err3 as { code?: string }).code,
    "directory_binding_event_unavailable",
  );

  // 4. Raw/arbitrary AssertionError -> uncoded 502 with message withheld.
  mode = "raw-assertion";
  const res4 = await fetch(`${origin}/api/web2/activation-reconcile`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wizard-Token": snap.csrf,
    },
    body: JSON.stringify({ revision: snap.view.revision }),
  });
  assert.equal(res4.status, 502);
  const body4 = (await res4.json()) as { code?: string; error: string };
  assert.equal(body4.code, undefined);
  assert.ok(!JSON.stringify(body4).includes("fixture-token-999"));

  // 5. Generated AssertionError (assert.equal(1, 2)) -> uncoded 502 with details withheld.
  mode = "generated-assertion";
  const res5 = await fetch(`${origin}/api/web2/activation-reconcile`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "X-Wizard-Token": snap.csrf,
    },
    body: JSON.stringify({ revision: snap.view.revision }),
  });
  assert.equal(res5.status, 502);
  const body5 = (await res5.json()) as { code?: string; error: string };
  assert.equal(body5.code, undefined);
  assert.match(body5.error, /Provider errors are withheld/);

  // 6. Coded CommunityError 409 behaves identically.
  mode = "community-409";
  const err6 = await client
    .send("activation-reconcile", {}, snap)
    .then(() => null, (e: unknown) => e);
  assert.ok(err6 instanceof Error);
  assert.equal((err6 as { status?: number }).status, 409);
  assert.equal(
    (err6 as { code?: string }).code,
    "web2_private_practice_activation_plan_missing",
  );
});

test("activation-confirm and activation-reconcile wait cleanly through transaction_pending and safe_block_pending while preserving fail-closed verification", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pirate-wizard-act-lag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const CHAIN_ID = 6343;
  const directory = "0x1111111111111111111111111111111111111111" as Address;
  const posts = "0x2222222222222222222222222222222222222222" as Address;
  const learningAddr = "0x3333333333333333333333333333333333333333" as Address;
  const danceAddr = "0x4444444444444444444444444444444444444444" as Address;
  const captureAddr = "0x5555555555555555555555555555555555555555" as Address;
  const controller = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
  const publisher = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc" as Address;
  const registrar = "0x90f79bf6eb2c4f870365e785982e1f101e93b906" as Address;
  const communityKey = ("0x" + "1".repeat(64)) as Hex;
  const installationId = ("0x" + "2".repeat(64)) as Hex;
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);
  const origin = "https://lag-test.example";
  const dirBytecode = directoryV3Runtime;
  const dirCodeHash = directoryV3Build.runtimeCodeHash;
  const postsCodeHash = hashText("posts-runtime");

  const configRev1 = {
    schema: "pirate.community-config/4" as const,
    chainId: CHAIN_ID,
    directory,
    communityKey,
    communityId,
    installationId,
    controller,
    publisher,
    configurationRevision: 1,
    postsContract: posts,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: { label: "Lag Test Community", origin },
    feed: { signingKeyId: "pub-1", endpoint: `${origin}/api/feed` },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: publisher,
    },
    publisherRevocations: [],
  };
  const rev1Bytes = new TextEncoder().encode(canonical(configRev1));
  const rev1Pin = await preparePin(rev1Bytes, "application/json");
  const rev1Sha = hashJson(configRev1);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityKey,
    communityId,
    installationId,
  });

  const regTxHash = hashText("reg-tx-1");
  const regBlockHash = hashText("block-10");
  const actTxHash = hashText("act-tx-1");
  const actBlockHash = hashText("block-25");
  const safe12Hash = hashText("block-12");
  const nowSec = 1_796_000_100n;

  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: "Lag Test Community",
    origin,
    deployment: {
      schema: "pirate.community-deployment/2",
      name: "Lag Test Community",
      origin,
      planId: "a".repeat(64),
      postingPeriod: "weekly-v1",
      rpcUrl: "https://rpc.example",
      ipfsGateways: ["https://ipfs.example"],
      managedOrigin: "https://managed.example",
      posts: {
        address: posts,
        runtimeCodeHash: postsCodeHash,
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "120" },
      directoryProfile,
    },
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: hashText("enroll-lag-1"),
      communityId,
      installationId,
      profile: directoryProfile,
      configurationUri: rev1Pin.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: regTxHash,
          receipt: {
            transactionHash: regTxHash,
            blockNumber: "10",
            blockHash: regBlockHash,
          },
        },
      ],
    },
    configuration: configRev1,
  });

  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: digest({ release: "lag-test" }),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: "/tmp/operator",
        address: controller,
        issuerAddress: publisher,
        communityAddress: controller,
        paymentChainId: CHAIN_ID,
        signatureChainId: CHAIN_ID,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example",
        signerKeyFile: "/tmp/karaoke.key",
        operatorKeyFile: "/tmp/operator.key",
        quoteValidFrom: 1_700_000_000,
        quoteValidUntil: 2_000_000_000,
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
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: (() => {
        const domain = { chainId: 6343n, verifier: danceAddr, communityId };
        const pin = {
          directory,
          directoryRuntimeHash: dirCodeHash,
          learningRecords: learningAddr,
          learningRecordsRuntimeHash: hashText("lr-runtime"),
          posts,
          postsRuntimeHash: postsCodeHash,
          executionRule: keccak256(stringToHex("directory-current-publisher/1")),
          deploymentBlock: 10n,
          runtimeCodeHash: hashText("dv-runtime"),
        };
        return {
          schema: "pirate.dance-canonical-source/2" as const,
          domain: { chainId: "6343", verifier: danceAddr, communityId },
          pin: { ...pin, deploymentBlock: "10" },
          sourceHash: danceSourceHash(domain, pin),
          capturePolicy: captureAddr,
          capturePolicyRuntimeHash: hashText("cp-runtime"),
        };
      })(),
      rendererService: "dance-renderer",
      rendererStateRoot: "/tmp/dance-renderer",
      publisherKeyFile: "/tmp/dance-pub.key",
    },
  };

  const ipfsStore = new Map<string, Uint8Array>([
    [rev1Pin.uri.slice("ipfs://".length), rev1Bytes],
  ]);

  let safeHead = 12n;
  let actReceiptState: "missing" | "offline" | "success" | "reverted" = "missing";
  let rev2Uri = "";
  let rev2Sha: Hex = ("0x" + "0".repeat(64)) as Hex;
  let danceAdmitted = true;
  let validFromSaved = 0n;
  let expiresAtSaved = 0n;

  const blockMap = (): Record<string, { number: bigint; hash: Hex; timestamp: bigint }> => ({
    "10": { number: 10n, hash: regBlockHash, timestamp: nowSec - 60n },
    "12": { number: 12n, hash: safe12Hash, timestamp: nowSec - 30n },
    "25": { number: 25n, hash: actBlockHash, timestamp: nowSec - 5n },
  });

  const makeConfigLog = (
    revision: bigint,
    learningRecords: Address,
    sha256Digest: Hex,
    uri: string,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "ConfigurationPublished",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "ConfigurationPublished",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      revision,
      controller,
      publisher,
      zeroAddress,
      learningRecords,
      sha256Digest,
      uri,
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
      args: {
        communityId,
        revision,
        controller,
        publisher,
        operatorPayments: zeroAddress,
        learningRecords,
        sha256Digest,
        uri,
      },
    };
  };

  const makeOriginLog = (
    configurationRevision: bigint,
    blockNumber: bigint,
    blockHash: Hex,
    transactionHash: Hex,
    logIndex: number,
  ) => {
    const eventAbi = directoryV3Abi.find(
      (item) => item.type === "event" && item.name === "OriginConfigured",
    )!;
    const topics = encodeEventTopics({
      abi: directoryV3Abi,
      eventName: "OriginConfigured",
      args: { communityId },
    });
    const nonIndexed = eventAbi.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(nonIndexed, [
      configurationRevision,
      {
        sha256Digest: hashText(origin),
        revision: 1n,
        controllerRevision: 1n,
      },
    ]);
    return {
      address: directory,
      topics,
      data,
      blockNumber,
      blockHash,
      transactionHash,
      logIndex,
      removed: false,
    };
  };

  const mockClient = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (args: { blockTag?: string; blockNumber?: bigint }) => {
      const blocks = blockMap();
      if (args.blockTag === "safe") return blocks[String(safeHead)]!;
      return blocks[String(args.blockNumber)]!;
    },
    getCode: async () => dirBytecode,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash === regTxHash) {
        return {
          status: "success",
          transactionHash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          logs: [
            makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
            makeOriginLog(1n, 10n, regBlockHash, regTxHash, 1),
          ],
        };
      }
      if (hash === actTxHash) {
        if (actReceiptState === "missing") {
          throw new TransactionReceiptNotFoundError({ hash });
        }
        if (actReceiptState === "offline") throw new Error("fixture RPC offline");
        return {
          status: actReceiptState,
          transactionHash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          logs:
            actReceiptState === "success"
              ? [
                  makeConfigLog(
                    2n,
                    learningAddr,
                    rev2Sha,
                    rev2Uri,
                    25n,
                    actBlockHash,
                    actTxHash,
                    0,
                  ),
                  makeOriginLog(2n, 25n, actBlockHash, actTxHash, 1),
                ]
              : [],
        };
      }
      throw new Error("unknown tx");
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      const all = [
        makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
        ...(safeHead >= 25n && rev2Uri
          ? [
              makeConfigLog(
                2n,
                learningAddr,
                rev2Sha,
                rev2Uri,
                25n,
                actBlockHash,
                actTxHash,
                0,
              ),
            ]
          : []),
      ];
      return all.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
    readContract: async (args: { address: Address; functionName: string; blockNumber?: bigint }) => {
      const rev = safeHead >= 25n && rev2Uri ? 2n : 1n;
      if (args.address.toLowerCase() === directory) {
        switch (args.functionName) {
          case "getCommunity":
            return {
              configurationRevision: rev,
              listed: true,
              listingRevision: 1n,
              configuration: {
                controller,
                publisher,
                operatorPayments: zeroAddress,
                learningRecords: rev === 2n ? learningAddr : zeroAddress,
                sha256Digest: rev === 2n ? rev2Sha : rev1Sha,
                uri: rev === 2n ? rev2Uri : rev1Pin.uri,
              },
            };
          case "getBinding":
            return { communityKey, installationId };
          case "getOrigin":
            return {
              sha256Digest: hashText(origin),
              revision: 1n,
              controllerRevision: 1n,
            };
          case "isDiscoverable":
            return false;
          case "isWeb2Verified":
            return false;
          case "isHnsVerified":
            return false;
          case "getWeb2Verification":
            return [0n, { originHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getHnsAttachment":
            return [0n, { nameHash: ("0x" + "0".repeat(64)) as Hex, observedAt: 0n, validUntil: 0n }] as const;
          case "getWeb2ProofAuthority":
          case "getHnsProofAuthority":
            return [registrar, 1n, 0n] as const;
          case "getWeb2ProofGeneration":
          case "getHnsProofGeneration":
            return 1n;
        }
      }
      if (args.address.toLowerCase() === learningAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "isAdmitted") return true;
      }
      if (args.address.toLowerCase() === danceAddr) {
        if (args.functionName === "communityId") return communityId;
        if (args.functionName === "learningRecords") return learningAddr;
        if (args.functionName === "isAdmitted") return danceAdmitted;
        if (args.functionName === "ownerContext") {
          return [
            1n,
            2n,
            controller,
            controller,
            validFromSaved,
            expiresAtSaved,
          ] as const;
        }
      }
      throw new Error(`unexpected readContract ${args.address}.${args.functionName}`);
    },
  } as unknown as PublicClient;

  let hostActivateCalls = 0;
  let runtimeActivateCalls = 0;

  const { communityId: _c, communityKey: _k, installationId: _i, ...dirDeployment } =
    directoryProfile;

  const openSetup = () =>
    createWeb2ActivationSetup(dir, {
      activation: {
        template,
        chain: {
          client: mockClient,
          send: async (request: Request) => {
            const cid = request.url.split("/ipfs/")[1] ?? "";
            const bytes = ipfsStore.get(cid);
            if (!bytes) return new Response("not found", { status: 404 });
            return new Response(new Uint8Array(bytes), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
          now: () => nowSec,
          maxSafeBlockAgeSeconds: 120n,
          deployment: dirDeployment,
          registrar,
          registrarRevision: 1n,
        },
        activate: async () => {
          hostActivateCalls++;
          return hashText("activation-digest-1");
        },
      },
      pinConfiguration: async (pin) => {
        rev2Uri = pin.uri;
        rev2Sha = pin.sha256;
        ipfsStore.set(pin.uri.slice("ipfs://".length), pin.bytes);
      },
      activateRuntime: async () => {
        runtimeActivateCalls++;
        return { restartElapsedMs: 1234 };
      },
      now: () => Number(nowSec),
    });

  const setup = await openSetup();
  await setup.act("activation-prepare", {}, draft);
  const prepared = setup.snapshot()!;
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.waitingForSafeBlock, false);

  const rawSidecarAfterPrepare = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as { validFromSeconds: number; expiresAtSeconds: number };
  validFromSaved = BigInt(rawSidecarAfterPrepare.validFromSeconds);
  expiresAtSaved = BigInt(rawSidecarAfterPrepare.expiresAtSeconds);

  // 1. activation-confirm while transaction receipt is not yet indexed returns cleanly
  //    (no throw) with durable transactionHash + waitingForSafeBlock: true and 0 host activations.
  await setup.act(
    "activation-confirm",
    { transactionHash: actTxHash, requestDigest: prepared.requestDigest },
    draft,
  );
  const afterConfirm = setup.snapshot()!;
  assert.equal(afterConfirm.transactionHash, actTxHash);
  assert.equal(afterConfirm.confirmedOnChain, false);
  assert.equal(afterConfirm.pending, true);
  assert.equal(afterConfirm.waitingForSafeBlock, true);
  assert.equal(afterConfirm.live, false);
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  actReceiptState = "offline";
  await assert.rejects(
    () => setup.act("activation-reconcile", {}, draft),
    (error: unknown) => error instanceof CommunityError &&
      error.status === 503 && error.code === "web2_activation_directory_unavailable",
  );
  assert.equal(setup.snapshot()?.transactionHash, actTxHash);

  // 2. Receipt lands at block 25, but safe head stays at block 12 (MegaETH 6-7 minute lag).
  //    Poll activation-reconcile 12 times (>15s / >OBSERVE_TEMPORARY_LIMIT=5): every poll
  //    succeeds cleanly with waitingForSafeBlock: true and NEVER activates prematurely.
  actReceiptState = "success";
  for (let i = 0; i < 12; i++) {
    await setup.act("activation-reconcile", {}, draft);
    const snap = setup.snapshot()!;
    assert.equal(snap.waitingForSafeBlock, true);
    assert.equal(snap.confirmedOnChain, false);
    assert.equal(snap.pending, true);
    assert.equal(snap.live, false);
  }
  assert.equal(hostActivateCalls, 0);
  assert.equal(runtimeActivateCalls, 0);

  // 3. Reload from disk mid-wait: sidecar retains exact 18-key schema and waitingForSafeBlock stays true.
  const persistedSidecar = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(Object.keys(persistedSidecar).length, 18);
  const restarted = await openSetup();
  assert.equal(restarted.snapshot()?.waitingForSafeBlock, true);
  assert.equal(restarted.snapshot()?.confirmedOnChain, false);
  assert.equal(restarted.snapshot()?.transactionHash, actTxHash);

  // 4. Fail-closed check: a reverted receipt MUST still reject with 409 web2_activation_transaction_reverted.
  actReceiptState = "reverted";
  await assert.rejects(
    () => restarted.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_transaction_reverted",
  );
  assert.equal(hostActivateCalls, 0);

  // 5. Fail-closed check: safe head catches up, but dance contract is not admitted -> rejects 409!
  actReceiptState = "success";
  safeHead = 25n;
  danceAdmitted = false;
  await assert.rejects(
    () => restarted.act("activation-reconcile", {}, draft),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.status === 409 &&
      err.code === "web2_activation_onchain_effect_incomplete",
  );
  assert.equal(hostActivateCalls, 0);

  // 6. Once safe head catches up and all on-chain invariants pass, activation-reconcile
  //    completes host activation and marks live: true, waitingForSafeBlock: false.
  danceAdmitted = true;
  await restarted.act("activation-reconcile", {}, draft);
  const liveSnap = restarted.snapshot()!;
  assert.equal(liveSnap.confirmedOnChain, true);
  assert.equal(liveSnap.pending, false);
  assert.equal(liveSnap.waitingForSafeBlock, false);
  assert.equal(liveSnap.live, true);
  assert.equal(liveSnap.restartElapsedMs, 1234);
  assert.equal(hostActivateCalls, 1);
  assert.equal(runtimeActivateCalls, 1);
});
