import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  stringToHex,
  TransactionReceiptNotFoundError,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { createWeb2ActivationSetup } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { createWeb2PublishingSetup } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import {
  OPERATOR_STEP_POLL_MS,
  PUBLISHING_GAP_POLL_MS,
} from "../apps/community-wizard/src/setup/setup-failure.ts";
import type { ConfiguredGrantSelection } from "../deploy/linux/web2-operator-inputs.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "../deploy/linux/web2-pending-private-practice.ts";
import type { Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import { liveWeb2RegistrationAnchor } from "../deploy/linux/web2-profile-authority.ts";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { UNREGISTERED_OWNER_POLICY_HASH, UNREGISTERED_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { directoryV3Abi, directoryV3Build, web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../packages/community-setup/linux-web2-profile.ts";
import { danceSourceHash } from "../packages/dance-chain/v2/wire.ts";
import { digest } from "../packages/protocol/index.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const UNCLOSED_BLOCK_HASH = `0x${"f".repeat(64)}` as Hex;
const formatRanges = (ranges: readonly [bigint, bigint][]) =>
  ranges.map(([from, to]) => `[${from}..${to}]`).join(", ");

test("registration readiness stays at 3 s while local publishing-gap polling is 1 s", () => {
  assert.equal(OPERATOR_STEP_POLL_MS, 3_000);
  assert.equal(PUBLISHING_GAP_POLL_MS, 1_000);
});

test("liveWeb2RegistrationAnchor binds live closed receipt, ignores disk block fields, and rejects contradictory evidence", async () => {
  const fixture = await renewalFixture();
  const regOp = fixture.draft.enrollment.operations.find(
    (op) => op.kind === "registration" && op.state === "consumed",
  )!;
  const regHash = regOp.transactionHash!;
  const liveBlockHash = `0x${"ab".repeat(32)}` as Hex;

  // Disk op.receipt carries stale block metadata; helper must use the live receipt only.
  const staleDiskDraft: LinuxWeb2Draft = {
    ...fixture.draft,
    enrollment: {
      ...fixture.draft.enrollment,
      operations: fixture.draft.enrollment.operations.map((op) =>
        op === regOp
          ? {
              ...op,
              receipt: {
                transactionHash: regHash,
                blockNumber: "1",
                blockHash: `0x${"11".repeat(32)}`,
              },
            }
          : op,
      ),
    },
  };

  let receiptFn: (args: { hash: Hex }) => Promise<unknown> = async () => ({
    status: "success",
    transactionHash: regHash,
    blockNumber: 51n,
    blockHash: liveBlockHash,
    logs: [{ blockHash: liveBlockHash }],
  });
  const client = {
    getTransactionReceipt: (args: { hash: Hex }) => receiptFn(args),
  } as unknown as PublicClient;

  assert.deepEqual(await liveWeb2RegistrationAnchor(client, staleDiskDraft), {
    transactionHash: regHash.toLowerCase(),
    blockNumber: 51n,
    blockHash: liveBlockHash,
  });

  // Absent consumed operation or zero hash returns undefined without RPCs.
  let called = false;
  const noCallClient = {
    getTransactionReceipt: async () => {
      called = true;
      throw new Error("should not call RPC");
    },
  } as unknown as PublicClient;
  assert.equal(
    await liveWeb2RegistrationAnchor(noCallClient, {
      ...staleDiskDraft,
      enrollment: { ...staleDiskDraft.enrollment, operations: [] },
    }),
    undefined,
  );
  assert.equal(
    await liveWeb2RegistrationAnchor(noCallClient, {
      ...staleDiskDraft,
      enrollment: {
        ...staleDiskDraft.enrollment,
        operations: [{ kind: "registration", state: "consumed", transactionHash: zeroHash, receipt: null }],
      },
    }),
    undefined,
  );
  assert.equal(called, false);

  // Missing receipt and early/unclosed receipts return undefined.
  receiptFn = async ({ hash }) => {
    throw new TransactionReceiptNotFoundError({ hash });
  };
  assert.equal(await liveWeb2RegistrationAnchor(client, staleDiskDraft), undefined);

  for (const early of [
    { status: "success", transactionHash: regHash, blockNumber: 51n, blockHash: null, logs: [] },
    { status: "success", transactionHash: regHash, blockNumber: 51n, blockHash: UNCLOSED_BLOCK_HASH, logs: [] },
    { status: "success", transactionHash: regHash, blockNumber: 51n, blockHash: liveBlockHash, logs: [{ blockHash: null }] },
  ]) {
    receiptFn = async () => early;
    assert.equal(await liveWeb2RegistrationAnchor(client, staleDiskDraft), undefined);
  }

  // Contradictory closed receipts (reverted or wrong transactionHash) throw rather than discarding evidence.
  for (const bad of [
    { status: "reverted", transactionHash: regHash, blockNumber: 51n, blockHash: liveBlockHash, logs: [] },
    { status: "success", transactionHash: `0x${"cd".repeat(32)}`, blockNumber: 51n, blockHash: liveBlockHash, logs: [] },
  ]) {
    receiptFn = async () => bad;
    await assert.rejects(
      () => liveWeb2RegistrationAnchor(client, staleDiskDraft),
      (err: unknown) => err instanceof CommunityError && err.status === 503 && err.code === "directory_registration_event_mismatch",
    );
  }

  // Transient transport errors in the optional lookup count as "no hint"
  // so the full scan follows and never stops an approval.
  receiptFn = async () => {
    throw new Error("rpc_timeout");
  };
  assert.equal(await liveWeb2RegistrationAnchor(client, staleDiskDraft), undefined);
});

test("web2-publishing-setup narrows provisional latest reads to the live registration block and refuses contradictory receipts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-pub-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await renewalFixture();
  const { clock, directoryState, chain, draft, config, scope, custodyBindingDigest } = fixture;
  const granted = config("first", clock.now - 30, clock.now + 600);
  const grantBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope,
    grant: granted.registrations[0]!.body.grant,
    admissionReference: "first",
  };
  const selection: ConfiguredGrantSelection = {
    ...grantBody,
    selectionDigest: hashJson(grantBody),
  };

  // Poison disk op.receipt blockNumber to prove publishing-setup ignores disk block fields.
  const draftWithStaleReceipt: LinuxWeb2Draft = {
    ...draft,
    enrollment: {
      ...draft.enrollment,
      operations: draft.enrollment.operations.map((op) =>
        op.kind === "registration" && op.state === "consumed"
          ? {
              ...op,
              receipt: {
                transactionHash: op.transactionHash,
                blockNumber: "50",
                blockHash: `0x${"99".repeat(32)}`,
              },
            }
          : op,
      ),
    },
  };

  const publishing = await createWeb2PublishingSetup(dir, {
    hostInstallationId: scope.hostInstallationId,
    now: () => clock.now,
    publisher: {
      selected: async () => ({
        address: scope.publisher,
        custodyBindingDigest,
      }),
      signEnrollment: async () => assert.fail("no enrollment signing"),
    },
    publishing: {
      chain: { ...chain, initialSetup: true },
      authenticateEnrollment: async () => {},
      activate: async () => {},
      grants: {
        prepare: async () => selection,
        attach: async () => assert.fail("no attach in prepare test"),
        reconcile: async () => assert.fail("no reconcile in prepare test"),
      },
    },
  });

  directoryState.logRanges.length = 0;
  await publishing.act(
    "publishing-prepare",
    { ownerWallet: scope.ownerWallet, rolesReviewed: true },
    draftWithStaleReceipt,
  );
  assert.ok(directoryState.logRanges.length > 0, "expected Directory eth_getLogs call");
  assert.ok(
    directoryState.logRanges.every(([from]) => from === 51n),
    `expected provisional publishing read to start at registration block 51, got ${formatRanges(directoryState.logRanges)}`,
  );

  // Contradictory closed receipt (reverted) must fail closed rather than falling back to deploymentBlock.
  directoryState.receiptStatus = "0x0";
  await assert.rejects(
    () =>
      publishing.act(
        "publishing-prepare",
        { ownerWallet: scope.ownerWallet, rolesReviewed: true },
        draftWithStaleReceipt,
      ),
    (err: unknown) => err instanceof CommunityError && err.code === "directory_registration_event_mismatch",
  );
});

async function makeTwoRevSetupFixture() {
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
  const name = "Anchor Test Community";
  const origin = "https://anchor-test.example";
  const dirBytecode = directoryV3Runtime;
  const dirCodeHash = directoryV3Build.runtimeCodeHash;
  const postsCodeHash = hashText("posts-runtime");
  const nowSec = 1_796_000_100n;

  const regTxHash = hashText("anchor-reg-tx-1");
  const wrongRegTxHash = hashText("anchor-wrong-reg-tx-1");
  const actTxHash = hashText("anchor-act-tx-1");
  const failedActTxHash = hashText("anchor-failed-act-tx-1");
  const regBlockHash = hashText("anchor-block-10");
  const safe12Hash = hashText("anchor-block-12");
  const actBlockHash = hashText("anchor-block-25");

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
    app: { label: name, origin },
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

  const configRev2 = {
    ...configRev1,
    configurationRevision: 2,
    learningRecords: learningAddr,
  };
  const rev2Bytes = new TextEncoder().encode(canonical(configRev2));
  const rev2Pin = await preparePin(rev2Bytes, "application/json");
  const rev2Sha = hashJson(configRev2);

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

  const ipfsStore = new Map<string, Uint8Array>([
    [rev1Pin.uri.slice("ipfs://".length), rev1Bytes],
    [rev2Pin.uri.slice("ipfs://".length), rev2Bytes],
  ]);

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

  const state = {
    safeHead: 12n,
    latestHead: 12n,
    onLatestBlockRead: undefined as (() => void) | undefined,
    logFromBlocks: [] as bigint[],
    blockTags: [] as string[],
    receiptReadsByHash: new Map<string, number>(),
    rev2Uri: rev2Pin.uri,
    rev2Sha,
    rev2Published: false,
    validFromSaved: 0n,
    expiresAtSaved: 0n,
  };

  const blocks: Record<string, { number: bigint; hash: Hex; timestamp: bigint }> = {
    "1": { number: 1n, hash: hashText("anchor-block-1"), timestamp: nowSec - 100n },
    "8": { number: 8n, hash: hashText("anchor-block-8"), timestamp: nowSec - 70n },
    "10": { number: 10n, hash: regBlockHash, timestamp: nowSec - 60n },
    "12": { number: 12n, hash: safe12Hash, timestamp: nowSec - 30n },
    "25": { number: 25n, hash: actBlockHash, timestamp: nowSec - 5n },
  };

  const countReceipt = (hash: string) => {
    state.receiptReadsByHash.set(hash, (state.receiptReadsByHash.get(hash) ?? 0) + 1);
  };

  const client = {
    getChainId: async () => CHAIN_ID,
    getBlock: async (args: { blockTag?: string; blockNumber?: bigint }) => {
      if (args.blockTag) state.blockTags.push(args.blockTag);
      if (args.blockTag === "safe") return blocks[String(state.safeHead)]!;
      if (args.blockTag === "latest") {
        const block = blocks[String(state.latestHead)]!;
        state.onLatestBlockRead?.();
        return block;
      }
      return blocks[String(args.blockNumber)]!;
    },
    getCode: async () => dirBytecode,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const h = hash.toLowerCase();
      countReceipt(h);
      if (h === regTxHash) {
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
      if (h === wrongRegTxHash) {
        // Valid closed receipt at block 10, but NOT the transaction that emitted rev 1.
        return {
          status: "success",
          transactionHash: wrongRegTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          logs: [],
        };
      }
      if (h === actTxHash) {
        return {
          status: "success",
          transactionHash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          logs: [
            makeConfigLog(2n, learningAddr, state.rev2Sha, state.rev2Uri, 25n, actBlockHash, actTxHash, 0),
            makeOriginLog(2n, 25n, actBlockHash, actTxHash, 1),
          ],
        };
      }
      if (h === failedActTxHash) {
        return {
          status: "reverted",
          transactionHash: failedActTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          logs: [],
        };
      }
      throw new TransactionReceiptNotFoundError({ hash });
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      state.logFromBlocks.push(fromBlock);
      const all = [
        makeConfigLog(1n, zeroAddress, rev1Sha, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
        ...(state.rev2Published
          ? [makeConfigLog(2n, learningAddr, state.rev2Sha, state.rev2Uri, 25n, actBlockHash, actTxHash, 0)]
          : []),
      ];
      return all.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
    readContract: async (args: { address: Address; functionName: string; blockNumber?: bigint }) => {
      const at = args.blockNumber ?? state.latestHead;
      const rev = at >= 25n && state.rev2Published ? 2n : 1n;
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
                sha256Digest: rev === 2n ? state.rev2Sha : rev1Sha,
                uri: rev === 2n ? state.rev2Uri : rev1Pin.uri,
              },
            };
          case "getBinding":
            return { communityKey, installationId };
          case "getOrigin":
            return { sha256Digest: hashText(origin), revision: 1n, controllerRevision: 1n };
          case "isDiscoverable":
          case "isWeb2Verified":
          case "isHnsVerified":
            return false;
          case "getWeb2Verification":
            return [0n, { originHash: zeroHash, observedAt: 0n, validUntil: 0n }] as const;
          case "getHnsAttachment":
            return [0n, { nameHash: zeroHash, observedAt: 0n, validUntil: 0n }] as const;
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
        if (args.functionName === "isAdmitted") return true;
        if (args.functionName === "ownerContext") {
          return [1n, 2n, controller, controller, state.validFromSaved, state.expiresAtSaved] as const;
        }
      }
      throw new Error(`unexpected readContract ${args.address}.${args.functionName}`);
    },
  } as unknown as PublicClient;

  const send = async (request: Request) => {
    const cid = request.url.split("/ipfs/")[1] ?? "";
    const bytes = ipfsStore.get(cid);
    if (!bytes) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const makeDraft = (txHash: Hex): LinuxWeb2Draft =>
    linuxWeb2DraftFrom({
      schema: "pirate.linux-web2-draft/1",
      name,
      origin,
      deployment: {
        schema: "pirate.community-deployment/2",
        name,
        origin,
        planId: "a".repeat(64),
        postingPeriod: "weekly-v1",
        rpcUrl: "https://rpc.example",
        ipfsGateways: ["https://ipfs.example"],
        managedOrigin: "https://managed.example",
        directoryProfile,
        posts: {
          address: posts,
          runtimeCodeHash: postsCodeHash,
          deploymentBlock: "1",
        },
        freshness: { maxSafeBlockAgeSeconds: "120" },
      },
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: hashText("anchor-enroll-1"),
        communityId,
        installationId,
        profile: directoryProfile,
        configurationUri: rev1Pin.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: txHash,
            receipt: {
              transactionHash: txHash,
              blockNumber: "1",
              blockHash: hashText("stale-disk-block"),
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
      releaseHash: digest({ release: "anchor-test" }),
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
          learningRecordsRuntimeHash: dirCodeHash,
          posts,
          postsRuntimeHash: postsCodeHash,
          executionRule: keccak256(stringToHex("directory-current-publisher/1")),
          deploymentBlock: 10n,
          runtimeCodeHash: dirCodeHash,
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

  const { communityId: _c, communityKey: _k, installationId: _i, ...dirDeployment } = directoryProfile;
  const chain = {
    client,
    send,
    now: () => nowSec,
    maxSafeBlockAgeSeconds: 120n,
    deployment: dirDeployment,
    registrar,
    registrarRevision: 1n,
  };

  return {
    state,
    ipfsStore,
    chain,
    template,
    makeDraft,
    communityId,
    learningAddr,
    danceAddr,
    rev2Pin,
    rev2Sha,
    regTxHash,
    wrongRegTxHash,
    actTxHash,
    failedActTxHash,
    nowSec,
  };
}

test("web2-activation-setup narrows provisional latest reads, retries proven lag, and fails immediately on wrong rev-1 provenance", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-act-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fx = await makeTwoRevSetupFixture();

  const openSetup = (directory: string, firstActivation: (hash?: Hex) => Promise<boolean> = async () => true) =>
    createWeb2ActivationSetup(directory, {
      activation: {
        template: fx.template,
        chain: { ...fx.chain, initialSetup: true },
        firstActivation,
        activate: async () => hashText("act-digest"),
      },
      pinConfiguration: async (pin) => {
        fx.state.rev2Uri = pin.uri;
        fx.state.rev2Sha = pin.sha256;
        fx.ipfsStore.set(pin.uri.slice("ipfs://".length), pin.bytes);
      },
      activateRuntime: async () => ({ restartElapsedMs: 100 }),
      now: () => Number(fx.nowSec),
    });

  // Prepare at rev 1 (latestHead = 12n, rev2Published = false).
  const draft = fx.makeDraft(fx.regTxHash);
  const setup = await openSetup(dir);
  await setup.act("activation-prepare", {}, draft);
  const prepared = setup.snapshot()!;
  const rawSidecar = JSON.parse(
    await readFile(join(dir, "web2-activation-sidecar.json"), "utf8"),
  ) as { validFromSeconds: number; expiresAtSeconds: number };
  fx.state.validFromSaved = BigInt(rawSidecar.validFromSeconds);
  fx.state.expiresAtSaved = BigInt(rawSidecar.expiresAtSeconds);

  // 1. Proven lag (readDirectory observes through = 8n < registration = 10n):
  // retries inside 5 s with refreshed live receipt, succeeds once latestHead
  // advances to 25n, and anchors eth_getLogs at registration block 10n.
  fx.state.rev2Published = true;
  fx.state.latestHead = 8n;
  fx.state.onLatestBlockRead = () => {
    // Advance immediately on the first latest read: proves retry decision comes
    // from readDirectory's own through=8n cause rather than re-sampling latest.
    fx.state.latestHead = 25n;
  };
  fx.state.logFromBlocks.length = 0;
  fx.state.receiptReadsByHash.clear();
  await setup.act(
    "activation-confirm",
    { transactionHash: fx.actTxHash, requestDigest: prepared.requestDigest },
    draft,
  );
  assert.equal(setup.snapshot()?.live, true);
  // Attempt 1 (hint read, then through=8n lag before scan) + Attempt 2 (hint read + rev-1 proof read) = 3.
  assert.equal(
    fx.state.receiptReadsByHash.get(fx.regTxHash),
    3,
    "proven-lag retry must refresh the live registration receipt and prove rev 1 once",
  );
  assert.ok(
    fx.state.logFromBlocks.length > 0 && fx.state.logFromBlocks.every((from) => from === 10n),
    `expected anchored getLogs fromBlock 10, got ${fx.state.logFromBlocks.join(",")}`,
  );

  // 2. Wrong rev-1 provenance (through = 25n >= 10n, live receipt at block 10n is
  // a different tx that did not emit rev 1): prepare via safe head, then confirm
  // via latest with includedAt and verify it fails immediately with zero lag retry.
  const dir2 = await mkdtemp(join(tmpdir(), "web2-act-wrong-rev1-"));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  fx.state.rev2Published = false;
  fx.state.latestHead = 12n;
  fx.state.onLatestBlockRead = undefined;
  const wrongDraft = fx.makeDraft(fx.wrongRegTxHash);
  const setup2 = await openSetup(dir2, async (hash) => hash !== undefined);
  await setup2.act("activation-prepare", {}, wrongDraft);
  const prepared2 = setup2.snapshot()!;
  const rawSidecar2 = JSON.parse(
    await readFile(join(dir2, "web2-activation-sidecar.json"), "utf8"),
  ) as { validFromSeconds: number; expiresAtSeconds: number };
  fx.state.validFromSaved = BigInt(rawSidecar2.validFromSeconds);
  fx.state.expiresAtSaved = BigInt(rawSidecar2.expiresAtSeconds);

  fx.state.rev2Published = true;
  fx.state.latestHead = 25n;
  fx.state.receiptReadsByHash.clear();
  await assert.rejects(
    () =>
      setup2.act(
        "activation-confirm",
        { transactionHash: fx.actTxHash, requestDigest: prepared2.requestDigest },
        wrongDraft,
      ),
    (err: unknown) => err instanceof CommunityError && err.code === "directory_registration_event_mismatch",
  );
  assert.equal(
    fx.state.receiptReadsByHash.get(fx.wrongRegTxHash),
    1,
    "wrong rev-1 provenance must fail immediately with 1 hint read and zero lag retries",
  );
  assert.equal(
    fx.state.receiptReadsByHash.get(fx.regTxHash),
    1,
    "readDirectory verified the real rev-1 proof receipt once before failing provenance match",
  );
});

test("web2-pending-private-practice keeps failed reported activation on safe and anchors unreported first activation at both sites", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-pending-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fx = await makeTwoRevSetupFixture();
  fx.state.rev2Published = true;
  fx.state.safeHead = 12n;
  fx.state.latestHead = 25n;
  fx.state.validFromSaved = fx.nowSec - 10n;
  fx.state.expiresAtSaved = fx.nowSec + 3600n;
  const draft = fx.makeDraft(fx.regTxHash);
  const activationFile = join(dir, "web2-private-practice-activation.json");
  const sidecarFile = join(dir, "web2-activation-sidecar.json");

  const writeSidecar = async (transactionHash: Hex | null) => {
    const batch = { calls: [] };
    const sidecar = {
      schema: "pirate.web2-activation-sidecar/1",
      communityId: fx.communityId,
      configurationRevision: 2,
      configurationUri: fx.rev2Pin.uri,
      configurationSha256: fx.rev2Sha,
      learningRecords: fx.learningAddr,
      danceVerdicts: fx.danceAddr,
      validFromSeconds: Number(fx.state.validFromSaved),
      expiresAtSeconds: Number(fx.state.expiresAtSaved),
      commandId: hashText("cmd"),
      commandHash: hashText("cmd-hash"),
      batch,
      requestDigest: hashJson(batch),
      transactionHash,
      confirmedOnChain: false,
      activationPending: true,
      live: false,
      restartElapsedMs: null,
    };
    await writeFile(sidecarFile, JSON.stringify(sidecar), { mode: 0o600 });
  };

  // 1. Failed reported activation must keep discovery on "safe" (never provisional "latest").
  await writeSidecar(fx.failedActTxHash);
  fx.state.blockTags.length = 0;
  fx.state.receiptReadsByHash.clear();
  const failedResult = await readConfirmedPendingPrivatePracticeActivation({
    wizardDirectory: dir,
    privatePracticeActivationFile: activationFile,
    privatePracticeTemplate: fx.template,
    draft,
    chain: { ...fx.chain, initialSetup: false },
    firstActivation: true,
  });
  assert.equal(failedResult, null);
  assert.ok(!fx.state.blockTags.includes("latest"), "failed reported activation must stay on safe");
  // Safe discovery verifies rev-1 proof receipt once, with zero provisional hint reads.
  assert.equal(fx.state.receiptReadsByHash.get(fx.regTxHash), 1);

  // 2. Unreported first activation anchors provisional "latest" reads at registration block 10n
  // independently at both discovery (line 183) and confirmation (line 225).
  await writeSidecar(null);
  fx.state.blockTags.length = 0;
  fx.state.logFromBlocks.length = 0;
  fx.state.receiptReadsByHash.clear();
  const pending = await readConfirmedPendingPrivatePracticeActivation({
    wizardDirectory: dir,
    privatePracticeActivationFile: activationFile,
    privatePracticeTemplate: fx.template,
    draft,
    chain: { ...fx.chain, initialSetup: false },
    firstActivation: true,
  });
  assert.ok(pending !== null, "expected unreported pending rev 2 activation to verify");
  assert.equal(pending.activationTransactionHash, fx.actTxHash);
  // Two anchored provisional reads x (1 live hint receipt + 1 rev-1 proof receipt) = 4.
  assert.equal(fx.state.receiptReadsByHash.get(fx.regTxHash), 4);
  assert.ok(
    fx.state.logFromBlocks.length >= 2 && fx.state.logFromBlocks.every((from) => from === 10n),
    `expected both pending-practice provisional scans to start at block 10, got ${fx.state.logFromBlocks.join(",")}`,
  );
});
