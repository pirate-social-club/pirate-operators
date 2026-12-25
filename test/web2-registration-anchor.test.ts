import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  encodeAbiParameters,
  encodeEventTopics,
  TransactionReceiptNotFoundError,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { createWeb2ActivationSetup } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { createWeb2PublishingSetup } from "../apps/community-wizard/server/web2-publishing-setup.ts";
import { OPERATOR_STEP_POLL_MS } from "../apps/community-wizard/src/setup/setup-failure.ts";
import type { ConfiguredGrantSelection } from "../deploy/linux/web2-operator-inputs.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "../deploy/linux/web2-pending-private-practice.ts";
import type { Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import { liveWeb2RegistrationAnchor } from "../deploy/linux/web2-profile-authority.ts";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { directoryV3Abi, directoryV3Build, web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../packages/community-setup/linux-web2-profile.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const UNCLOSED_BLOCK_HASH = `0x${"f".repeat(64)}` as Hex;

test("OPERATOR_STEP_POLL_MS is lowered to 1 s", () => {
  assert.equal(OPERATOR_STEP_POLL_MS, 1_000);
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

  // Transport errors propagate unchanged.
  receiptFn = async () => {
    throw new Error("rpc_timeout");
  };
  await assert.rejects(() => liveWeb2RegistrationAnchor(client, staleDiskDraft), /rpc_timeout/);
});

test("web2-publishing-setup narrows provisional latest reads to the live registration block and refuses contradictory receipts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-pub-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = await renewalFixture();
  const { clock, directoryState, chain, draft, config, scope } = fixture;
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
        address: draft.configuration.publisher,
        sign: async () => `0x${"11".repeat(65)}` as Hex,
      }),
    },
    publishing: {
      chain: { ...chain, initialSetup: true },
      authenticateEnrollment: async () => {},
      grants: {
        prepare: async () => selection,
        attach: async () => ({
          schema: "pirate.web2-publishing-attachment/1",
          grant: selection.grant,
          ownerAuthorization: {} as never,
          admissionReference: "first",
        }),
        reconcile: async () => null,
      },
    },
  });

  directoryState.logRanges.length = 0;
  await publishing.act("publishing-prepare", { ownerWallet: scope.ownerWallet }, draftWithStaleReceipt);
  assert.ok(directoryState.logRanges.length > 0, "expected Directory eth_getLogs call");
  assert.ok(
    directoryState.logRanges.every(([from]) => from === 51n),
    `expected provisional publishing read to start at registration block 51, got ${JSON.stringify(directoryState.logRanges)}`,
  );

  // Contradictory closed receipt (reverted) must fail closed rather than falling back to deploymentBlock.
  directoryState.receiptStatus = "0x0";
  await assert.rejects(
    () => publishing.act("publishing-prepare", { ownerWallet: scope.ownerWallet }, draftWithStaleReceipt),
    (err: unknown) => err instanceof CommunityError && err.code === "directory_registration_event_mismatch",
  );
});

async function makeTwoRevSetupFixture() {
  const dirBytecode = directoryV3Runtime.deployedBytecode.object as Hex;
  const directory = `0x${"11".repeat(20)}` as Address;
  const postsContract = `0x${"22".repeat(20)}` as Address;
  const controller = `0x${"33".repeat(20)}` as Address;
  const publisher = `0x${"44".repeat(20)}` as Address;
  const registrar = `0x${"55".repeat(20)}` as Address;
  const moderationSigner = `0x${"66".repeat(20)}` as Address;
  const learningAddr = `0x${"77".repeat(20)}` as Address;
  const communityKey = `0x${"aa".repeat(32)}` as Hex;
  const installationId = `0x${"bb".repeat(32)}` as Hex;
  const communityId = directoryInstanceId(6343, communityKey);
  const origin = "https://anchor-test.example";
  const nowSec = 1_750_000_000n;
  const regTxHash = `0x${"12".repeat(32)}` as Hex;
  const wrongRegTxHash = `0x${"13".repeat(32)}` as Hex;
  const actTxHash = `0x${"23".repeat(32)}` as Hex;
  const failedActTxHash = `0x${"24".repeat(32)}` as Hex;
  const regBlockHash = `0x${"a1".repeat(32)}` as Hex;
  const actBlockHash = `0x${"a2".repeat(32)}` as Hex;

  const rev1Config = {
    schema: "pirate.community-config/4" as const,
    chainId: 6343,
    directory,
    communityKey,
    communityId,
    installationId,
    configurationRevision: 1,
    postsContract,
    controller,
    publisher,
    operatorPayments: zeroAddress as Address,
    learningRecords: zeroAddress as Address,
    app: { label: "Anchor Test", origin },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId: "fixture" },
    policies: {
      admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
      moderationSigner,
    },
    publisherRevocations: [],
  };
  const rev1Pin = await preparePin(new TextEncoder().encode(canonical(rev1Config)), "application/json");
  const rev2Config = { ...rev1Config, configurationRevision: 2, learningRecords: learningAddr };
  const rev2Pin = await preparePin(new TextEncoder().encode(canonical(rev2Config)), "application/json");

  const ipfsStore = new Map<string, Uint8Array>([
    [rev1Pin.uri.slice("ipfs://".length), rev1Pin.bytes],
    [rev2Pin.uri.slice("ipfs://".length), rev2Pin.bytes],
  ]);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "1".repeat(40),
    deploymentBlock: 1n,
    communityId,
    communityKey,
    installationId,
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

  const state = {
    safeHead: 12n,
    latestHead: 25n,
    onLatestBlockRead: undefined as (() => void) | undefined,
    logFromBlocks: [] as bigint[],
    blockTags: [] as string[],
    regReceiptReads: 0,
    rev2Published: true,
    actReceiptOk: true,
  };

  const blocks: Record<string, { number: bigint; hash: Hex; timestamp: bigint }> = {
    "1": { number: 1n, hash: `0x${"b1".repeat(32)}` as Hex, timestamp: nowSec - 100n },
    "8": { number: 8n, hash: `0x${"b8".repeat(32)}` as Hex, timestamp: nowSec - 30n },
    "10": { number: 10n, hash: regBlockHash, timestamp: nowSec - 20n },
    "12": { number: 12n, hash: `0x${"bc".repeat(32)}` as Hex, timestamp: nowSec - 10n },
    "25": { number: 25n, hash: actBlockHash, timestamp: nowSec - 2n },
  };

  const client = {
    getChainId: async () => 6343,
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
      if (h === regTxHash) {
        state.regReceiptReads++;
        return {
          status: "success",
          transactionHash: regTxHash,
          blockNumber: 10n,
          blockHash: regBlockHash,
          logs: [
            makeConfigLog(1n, zeroAddress, rev1Pin.sha256, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
            makeOriginLog(1n, 10n, regBlockHash, regTxHash, 1),
          ],
        };
      }
      if (h === wrongRegTxHash) {
        state.regReceiptReads++;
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
          status: state.actReceiptOk ? "success" : "reverted",
          transactionHash: actTxHash,
          blockNumber: 25n,
          blockHash: actBlockHash,
          logs: state.actReceiptOk
            ? [
                makeConfigLog(2n, learningAddr, rev2Pin.sha256, rev2Pin.uri, 25n, actBlockHash, actTxHash, 0),
                makeOriginLog(2n, 25n, actBlockHash, actTxHash, 1),
              ]
            : [],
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
        makeConfigLog(1n, zeroAddress, rev1Pin.sha256, rev1Pin.uri, 10n, regBlockHash, regTxHash, 0),
        ...(state.rev2Published
          ? [makeConfigLog(2n, learningAddr, rev2Pin.sha256, rev2Pin.uri, 25n, actBlockHash, actTxHash, 0)]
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
                sha256Digest: rev === 2n ? rev2Pin.sha256 : rev1Pin.sha256,
                uri: rev === 2n ? rev2Pin.uri : rev1Pin.uri,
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
      name: "Anchor Test",
      origin,
      deployment: {
        schema: "pirate.community-deployment-profile/1",
        name: "fixture",
        planId: hashText("anchor-plan").slice(2),
        postingPeriod: "anchor-period",
        rpcUrl: "https://rpc.example",
        ipfsGateways: ["https://ipfs.example"],
        managedOrigin: "https://managed.example",
        directoryProfile,
        posts: {
          address: postsContract,
          runtimeCodeHash: hashText("posts-code"),
          deploymentBlock: "1",
        },
        freshness: { maxSafeBlockAgeSeconds: "120" },
      },
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: hashText("anchor-enrollment"),
        communityId,
        installationId,
        profile: directoryProfile,
        configurationUri: rev1Pin.uri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: txHash,
            receipt: { transactionHash: txHash, blockNumber: "1", blockHash: `0x${"ee".repeat(32)}` },
          },
        ],
      },
      configuration: rev1Config,
    });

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
  const template: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningAddr,
      releaseHash: hashText("anchor-release"),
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
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: "https://rpc.example",
        signerKeyFile: "/tmp/karaoke.key",
        operatorKeyFile: "/tmp/operator.key",
        quoteValidFrom: 1_700_000_000,
        quoteValidUntil: 2_000_000_000,
      },
    },
  };

  return {
    state,
    chain,
    template,
    makeDraft,
    communityId,
    learningAddr,
    rev2Pin,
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

  const openSetup = () =>
    createWeb2ActivationSetup(dir, {
      activation: {
        template: fx.template,
        chain: { ...fx.chain, initialSetup: true },
        activate: async () => hashText("act-digest"),
      },
      pinConfiguration: async () => {},
      activateRuntime: async () => ({ restartElapsedMs: 100 }),
      now: () => Number(fx.nowSec),
    });

  const draft = fx.makeDraft(fx.regTxHash);
  const setup = await openSetup();
  await setup.act("activation-prepare", {}, draft);

  // 1. Proven lag (latestHead = 8n < regBlock = 10n) retries inside 5 s,
  // refreshes the live receipt, and succeeds once latestHead catches up to 25n,
  // anchoring eth_getLogs at registration block 10n (not deploymentBlock 1n).
  fx.state.latestHead = 8n;
  let latestReads = 0;
  fx.state.onLatestBlockRead = () => {
    latestReads++;
    // First read is readDirectory's block read (8n); second is catch's proven-lag check (8n);
    // once proven-lag check completes, advance latestHead to 25n for the retry.
    if (latestReads >= 2) fx.state.latestHead = 25n;
  };
  fx.state.logFromBlocks.length = 0;
  fx.state.regReceiptReads = 0;
  await setup.act("activation-confirm", { transactionHash: fx.actTxHash }, draft);
  assert.ok(fx.state.regReceiptReads >= 2, "proven-lag retry must refresh the live registration receipt");
  assert.ok(
    fx.state.logFromBlocks.length > 0 && fx.state.logFromBlocks.every((from) => from === 10n),
    `expected anchored getLogs fromBlock 10, got ${fx.state.logFromBlocks}`,
  );

  // 2. Wrong rev-1 provenance (latestHead = 25n >= regBlock = 10n, but live receipt
  // at block 10n is for a different tx) must NOT retry as lag and must fail immediately.
  const dir2 = await mkdtemp(join(tmpdir(), "web2-act-wrong-rev1-"));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const wrongDraft = fx.makeDraft(fx.wrongRegTxHash);
  const setup2 = await createWeb2ActivationSetup(dir2, {
    activation: {
      template: fx.template,
      chain: { ...fx.chain, initialSetup: true },
      activate: async () => hashText("act-digest-2"),
    },
    pinConfiguration: async () => {},
    activateRuntime: async () => ({ restartElapsedMs: 100 }),
    now: () => Number(fx.nowSec),
  });
  await setup2.act("activation-prepare", {}, wrongDraft);
  fx.state.latestHead = 25n;
  fx.state.onLatestBlockRead = undefined;
  fx.state.regReceiptReads = 0;
  await assert.rejects(
    () => setup2.act("activation-confirm", { transactionHash: fx.actTxHash }, wrongDraft),
    (err: unknown) => err instanceof CommunityError && err.code === "directory_registration_event_mismatch",
  );
  assert.equal(fx.state.regReceiptReads, 1, "wrong rev-1 provenance must fail immediately without lag retry");
});

test("web2-pending-private-practice keeps failed reported activation on safe and anchors unreported first activation at both sites", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web2-pending-anchor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fx = await makeTwoRevSetupFixture();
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
      configurationSha256: fx.rev2Pin.sha256,
      learningRecords: fx.learningAddr,
      danceVerdicts: zeroAddress,
      validFromSeconds: Number(fx.nowSec) - 10,
      expiresAtSeconds: Number(fx.nowSec) + 3600,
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
  fx.state.safeHead = 12n;
  fx.state.latestHead = 25n;
  fx.state.blockTags.length = 0;
  fx.state.regReceiptReads = 0;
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
  assert.equal(fx.state.regReceiptReads, 0, "safe discovery must not fetch provisional registration anchor");

  // 2. Unreported first activation anchors provisional "latest" reads at registration block 10n
  // independently at both discovery (line 183) and confirmation (line 225).
  await writeSidecar(null);
  fx.state.blockTags.length = 0;
  fx.state.logFromBlocks.length = 0;
  fx.state.regReceiptReads = 0;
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
  assert.equal(fx.state.regReceiptReads, 2, "both readWeb2InstallationDirectory sites must resolve live registration anchor independently");
  assert.ok(
    fx.state.logFromBlocks.length >= 2 && fx.state.logFromBlocks.every((from) => from === 10n),
    `expected both pending-practice provisional scans to start at block 10, got ${fx.state.logFromBlocks}`,
  );
});
