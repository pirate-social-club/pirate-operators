import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createWeb2Setup } from "../apps/community-wizard/server/web2-setup.ts";
import {
  classifyRevertedOperations,
  stoppedStatusPresentation,
} from "../apps/community-wizard/src/setup/setup-failure.ts";
import {
  DirectBalanceShortfallError,
  readVerifiedFundingBalances,
  verifyDirectPaidStepBalance,
} from "../deploy/linux/web2-direct-balance.ts";
import {
  selectedWeb2Network,
  WEB2_NETWORKS,
  web2NetworkByChainId,
} from "../deploy/linux/web2-network-profile.ts";
import { CommunityError, hashText } from "../packages/community/common.ts";
import { enrollmentTypedData, policyHash } from "../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { wizardInputs } from "./fixtures/web2-wizard-inputs.ts";

const DIRECTORY = ("0x" + "1".repeat(40)) as Address;
const CONTROLLER = ("0x" + "2".repeat(40)) as Address;
const PUBLISHER = ("0x" + "3".repeat(40)) as Address;
const OTHER = ("0x" + "4".repeat(40)) as Address;
const COMMUNITY_ID = ("0x" + "a".repeat(64)) as Hex;
const SAFE_HASH = ("0x" + "b".repeat(64)) as Hex;
const REORG_HASH = ("0x" + "c".repeat(64)) as Hex;

interface RpcFixture {
  chainId?: number;
  safeNumber?: bigint;
  safeHash?: Hex;
  recheckHash?: Hex;
  safeTimestamp?: bigint;
  revision?: bigint;
  onchainController?: Address;
  onchainPublisher?: Address;
  safeWei?: bigint;
  latestWei?: bigint;
}

function fakeClient(cfg: RpcFixture = {}): PublicClient {
  const safeNumber = cfg.safeNumber ?? 100n;
  const safeHash = cfg.safeHash ?? SAFE_HASH;
  const recheckHash = cfg.recheckHash ?? safeHash;
  const safeTimestamp = cfg.safeTimestamp ?? 1_750_000_000n;
  return {
    getChainId: async () => cfg.chainId ?? WEB2_NETWORKS.testnet.chainId,
    getBlock: async (args?: { blockTag?: string; blockNumber?: bigint }) => {
      if (args?.blockTag === "safe") {
        return { number: safeNumber, hash: safeHash, timestamp: safeTimestamp };
      }
      if (args?.blockNumber === safeNumber) {
        return { number: safeNumber, hash: recheckHash, timestamp: safeTimestamp };
      }
      throw new Error("unexpected_block_query");
    },
    readContract: async () => ({
      registry: DIRECTORY,
      tldHash: COMMUNITY_ID,
      configurationRevision: cfg.revision ?? 1n,
      configuration: {
        controller: cfg.onchainController ?? CONTROLLER,
        publisher: cfg.onchainPublisher ?? PUBLISHER,
      },
    }),
    getBalance: async (args: { address: Address; blockNumber?: bigint; blockTag?: string }) => {
      if (args.blockNumber === safeNumber) return cfg.safeWei ?? 200_000_000_000_000n;
      if (args.blockTag === "latest") return cfg.latestWei ?? 200_000_000_000_000n;
      throw new Error("unexpected_balance_query");
    },
  } as unknown as PublicClient;
}

const baseInput = (client: PublicClient) => ({
  client,
  expectedChainId: WEB2_NETWORKS.testnet.chainId,
  directory: DIRECTORY,
  communityId: COMMUNITY_ID,
  controller: CONTROLLER,
  publisher: PUBLISHER,
  payer: PUBLISHER,
  role: "publisher" as const,
  minimumWei: 100_000_000_000_000n,
  maxSafeBlockAgeSeconds: 120,
  nowSeconds: () => 1_750_000_030,
});

test("network profile enables MegaETH testnet 6343 with revision 10 and refuses mainnet or unknown stages", () => {
  const net = selectedWeb2Network("testnet");
  assert.equal(net.chainId, 6343);
  assert.equal(net.sharedRegistrarRevision, "10");
  assert.equal(net.registrarValidUntil, 2112969986);
  assert.equal(net.faucetUrl, "https://testnet.megaeth.com");
  assert.equal(web2NetworkByChainId(6343).stage, "testnet");
  assert.throws(() => selectedWeb2Network("mainnet"), /central_network_disabled/);
  assert.throws(() => selectedWeb2Network("staging"), /central_network_disabled/);
  assert.throws(() => web2NetworkByChainId(1), /central_network_disabled/);
});

test("direct paid-step balance check passes on reconciled safe registration with sufficient min(safe, latest)", async () => {
  const res = await verifyDirectPaidStepBalance(
    baseInput(fakeClient({ safeWei: 150_000_000_000_000n, latestWei: 120_000_000_000_000n })),
  );
  assert.equal(res.chainId, 6343);
  assert.equal(res.payer, PUBLISHER);
  assert.equal(res.effectiveWei, 120_000_000_000_000n);
  assert.equal(res.safeBlockHash, SAFE_HASH);
});

test("direct paid-step balance check refuses shortfall using min(safe, latest) and surfaces verified payer details", async () => {
  await assert.rejects(
    verifyDirectPaidStepBalance(
      baseInput(fakeClient({ safeWei: 50_000_000_000_000n, latestWei: 500_000_000_000_000n })),
    ),
    (err: unknown) => {
      assert(err instanceof DirectBalanceShortfallError);
      assert.equal(err.code, "insufficient_publisher_balance");
      assert.deepEqual(err.shortfall, {
        payer: PUBLISHER,
        chainId: 6343,
        minimumWei: "100000000000000",
        balanceWei: "50000000000000",
      });
      return true;
    },
  );
  const shown = stoppedStatusPresentation({ code: "insufficient_publisher_balance" });
  assert.match(shown.detail ?? "", /posting wallet needs test ETH/);
});

test("direct paid-step balance check refuses unreconciled registration, wrong chain, stale safe block, reorg, and wrong payer", async () => {
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ revision: 0n }))),
    /web2_balance_registration_unreconciled/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ onchainPublisher: OTHER }))),
    /web2_balance_registration_unreconciled/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ onchainController: OTHER }))),
    /web2_balance_registration_unreconciled/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ chainId: 1 }))),
    /web2_balance_chain_mismatch/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ safeTimestamp: 1_749_999_000n }))),
    /web2_balance_safe_block_stale/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance(baseInput(fakeClient({ recheckHash: REORG_HASH }))),
    /web2_balance_reorg_detected/,
  );
  await assert.rejects(
    verifyDirectPaidStepBalance({ ...baseInput(fakeClient()), payer: OTHER }),
    /web2_balance_payer_mismatch/,
  );
});

test("permanent-start verified funding balance reader takes min(safe, latest) and rejects reorg", async () => {
  const rows = await readVerifiedFundingBalances({
    rpcUrl: "https://rpc.example",
    accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100000000000000" }],
    nowSeconds: () => 1_750_000_030,
    client: fakeClient({ safeWei: 80_000_000_000_000n, latestWei: 200_000_000_000_000n }),
  });
  assert.equal(rows[0]!.balanceWei, "80000000000000");
  assert.equal(rows[0]!.funded, false);

  await assert.rejects(
    readVerifiedFundingBalances({
      rpcUrl: "https://rpc.example",
      accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100000000000000" }],
      nowSeconds: () => 1_750_000_030,
      client: fakeClient({ recheckHash: REORG_HASH }),
    }),
    /host_setup_funding_unreadable/,
  );
});

test("joined Wizard enforces effective publisherMinimumWei distinct from publisherInitialWei and with zero initial transfer while keeping reconciliation open", async (t) => {
  const controllerAccount = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex);
  const publisherAccount = privateKeyToAccount(("0x" + "22".repeat(32)) as Hex);
  const controllerAddress = controllerAccount.address.toLowerCase() as Address;
  const publisherAddress = publisherAccount.address.toLowerCase() as Address;

  async function runScenario(opts: {
    label: string;
    publisherInitialWei: string;
    effectiveMinimumWei: bigint;
    shortWei: bigint;
    fundedWei: bigint;
  }) {
    const dir = await mkdtemp(join(tmpdir(), `direct-balance-${opts.label}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));

    let currentWei = opts.shortWei;
    let reconcileCalls = 0;
    let prepareCalls = 0;

    const base = await wizardInputs();
    const policy = {
      ...base.policy,
      registrarRevision: "10",
      publisherInitialWei: opts.publisherInitialWei,
      controllerInitialWei: "0",
    };
    const nowSec = 1_750_000_030;
    const enrollmentId = hashText(`enrollment-${opts.label}`);
    const registrationTx = hashText(`reg-tx-${opts.label}`);
    const topupTx = hashText(`topup-tx-${opts.label}`);

    let savedEnrollmentId = "" as Hex;
    let savedProfile: ReturnType<typeof parseWeb2ProfileDocument> | undefined;
    let savedUri = "";

    const transport: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/readiness")) {
        return Response.json({
          schema: "pirate.hosted-enrollment-readiness/1",
          open: true,
          policyHash: policyHash(policy),
          registrarRevision: policy.registrarRevision,
        });
      }
      if (url.endsWith("/prepare")) {
        const profile = parseWeb2ProfileDocument(body.profile);
        savedProfile = profile;
        savedUri = body.uri;
        const plan = prepareWeb2Registration(
          profile,
          body.config,
          body.uri,
          policy.registrar,
          BigInt(policy.registrarRevision),
        );
        savedEnrollmentId = hashText(`hosted-enrollment:${plan.commitment}`);
        const expiresAt = nowSec + policy.challengeSeconds;
        const enrollment = {
          schema: "pirate.hosted-enrollment/1" as const,
          id: savedEnrollmentId,
          inviteId: null,
          allowanceId: null,
          expiresAt,
          policyHash: policyHash(policy),
          noticeSha256: policy.noticeSha256,
          plan,
        };
        const typedData = JSON.parse(
          JSON.stringify(enrollmentTypedData(enrollment), (_k, v) =>
            typeof v === "bigint" ? String(v) : v,
          ),
        );
        return Response.json({
          schema: "pirate.hosted-enrollment/1",
          enrollmentId: savedEnrollmentId,
          expiresAt,
          typedData,
        });
      }
      const operations = [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: registrationTx,
          receipt: null,
        },
        ...(opts.publisherInitialWei !== "0"
          ? [
              {
                kind: "topup",
                state: "consumed",
                transactionHash: topupTx,
                receipt: null,
              },
            ]
          : []),
      ];
      return Response.json({
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: savedEnrollmentId,
        communityId: savedProfile!.communityId,
        installationId: savedProfile!.installationId,
        profile: { ...savedProfile!, deploymentBlock: String(savedProfile!.deploymentBlock) },
        configurationUri: savedUri,
        operations,
      });
    };

    const setup = await createWeb2Setup(dir, {
      ...base,
      policy,
      controller: controllerAddress,
      speechRequired: false,
      speechCredential: undefined,
      serviceHomeMatched: true,
      publisherProof: {
        selected: async () => ({
          address: publisherAddress,
          custodyBindingDigest: ("0x" + "d".repeat(64)) as Hex,
        }),
      } as never,
      mediaStorage: {
        status: async () => ({
          generation: 1,
          savedAt: 1,
          check: { pinCount: 1, responseSha256: "a".repeat(64), checkedAt: 1 },
          observation: { outcome: "ok", checkedAt: 1, pinCount: 1 },
        }),
      } as never,
      clock: () => nowSec,
      pinConfiguration: async () => {},
      dns: {
        snapshot: () => ({
          schema: "pirate.web2-dns-view/1",
          serverIpv4: "203.0.113.10",
          serverHostname: "songs.example",
          verifiedHostname: "songs.example",
          challenge: null,
          verification: null,
          routing: null,
        }),
        act: async () => {
          throw new Error("unexpected_dns_act");
        },
        reset: async () => {},
      } as never,
      transport,
      checkPaidStepBalance: async (req) => {
        const rpc = fakeClient({
          onchainController: controllerAddress,
          onchainPublisher: publisherAddress,
          safeWei: currentWei,
          latestWei: currentWei,
        });
        const verified = await verifyDirectPaidStepBalance({
          client: rpc,
          expectedChainId: policy.deployment.chainId,
          directory: policy.deployment.directory,
          communityId: req.communityId,
          controller: req.controller,
          publisher: publisherAddress,
          payer: req.payer,
          role: "publisher",
          minimumWei: opts.effectiveMinimumWei,
          maxSafeBlockAgeSeconds: policy.maxSafeBlockAgeSeconds,
          nowSeconds: () => nowSec,
        });
        return {
          payer: verified.payer,
          chainId: verified.chainId,
          minimumWei: String(verified.minimumWei),
          balanceWei: String(verified.effectiveWei),
        };
      },
      publishing: {
        authenticateEnrollment: async () => {
          prepareCalls++;
          throw new CommunityError("prepare_reached_after_balance_check", 503);
        },
        chain: {
          client: fakeClient({
            onchainController: controllerAddress,
            onchainPublisher: publisherAddress,
          }),
          send: async () => new Response(null, { status: 404 }),
          now: () => BigInt(nowSec),
          maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
          deployment: { ...policy.deployment, deploymentBlock: String(policy.deployment.deploymentBlock) },
          registrar: policy.registrar,
          registrarRevision: BigInt(policy.registrarRevision),
        },
        grants: {
          prepare: async () => {
            prepareCalls++;
            throw new CommunityError("prepare_reached_after_balance_check", 503);
          },
          attach: async () => {
            throw new CommunityError("attach_not_expected", 503);
          },
          reconcile: async () => {
            reconcileCalls++;
            return null;
          },
        } as never,
      },
    });

    await setup.send("identity-save", {
      revision: setup.snapshot().revision,
      name: "songs",
    });
    const prepared = await setup.send("prepare", {
      revision: setup.snapshot().revision,
      controller: controllerAddress,
      publisher: publisherAddress,
      noticeAccepted: true,
    });
    assert(prepared.challenge);
    const sig = await controllerAccount.signTypedData(prepared.challenge as never);
    await setup.send("authorize", {
      revision: setup.snapshot().revision,
      signature: sig,
    });
    await setup.send("registration-status", { revision: setup.snapshot().revision });

    // 1. Short against effective publisherMinimumWei: publishing-prepare is refused
    //    and shortfall is surfaced, while publishing-reconcile remains available.
    await assert.rejects(
      setup.send("publishing-prepare", {
        revision: setup.snapshot().revision,
        ownerWallet: controllerAddress,
        rolesReviewed: true,
      }),
      (err: unknown) =>
        err instanceof CommunityError && err.code === "insufficient_publisher_balance",
    );
    assert.equal(prepareCalls, 0);
    assert.deepEqual(setup.snapshot().publisherFundingShortfall, {
      address: publisherAddress,
      chainId: 6343,
      minimumWei: String(opts.effectiveMinimumWei),
      balanceWei: String(opts.shortWei),
    });

    // Reconciliation must NEVER be blocked by insufficient balance: it reaches
    // the publishing reconciler directly rather than throwing insufficient_publisher_balance.
    await assert.rejects(
      setup.send("publishing-reconcile", { revision: setup.snapshot().revision }),
      (err: unknown) =>
        err instanceof CommunityError && err.code === "web2_publishing_review_required",
    );
    assert.equal(reconcileCalls, 0);

    // 2. Once publisher holds effectiveMinimumWei, publishing-prepare clears shortfall and runs.
    currentWei = opts.fundedWei;
    await assert.rejects(
      setup.send("publishing-prepare", {
        revision: setup.snapshot().revision,
        ownerWallet: controllerAddress,
        rolesReviewed: true,
      }),
      (err: unknown) =>
        err instanceof CommunityError && err.code === "prepare_reached_after_balance_check",
    );
    assert.equal(prepareCalls, 1);
    assert.equal(setup.snapshot().publisherFundingShortfall, undefined);
  }

  // Scenario A: effective minimum (200e12) differs from publisherInitialWei (100e12).
  // Holding 150e12 exceeds the top-up amount yet must still be refused against the effective minimum.
  await runScenario({
    label: "distinct-min",
    publisherInitialWei: "100000000000000",
    effectiveMinimumWei: 200_000_000_000_000n,
    shortWei: 150_000_000_000_000n,
    fundedWei: 200_000_000_000_000n,
  });

  // Scenario B: zero initial transfer (publisherInitialWei === "0") still enforces effective minimum.
  await runScenario({
    label: "zero-topup",
    publisherInitialWei: "0",
    effectiveMinimumWei: 100_000_000_000_000n,
    shortWei: 50_000_000_000_000n,
    fundedWei: 100_000_000_000_000n,
  });
});

test("open shared publisher top-up exposes fundingAvailable, preserves settlementPending, and posts publisher proof to /initial-topup", async (t) => {
  const controllerAccount = privateKeyToAccount(("0x" + "33".repeat(32)) as Hex);
  const publisherAccount = privateKeyToAccount(("0x" + "44".repeat(32)) as Hex);
  const controllerAddress = controllerAccount.address.toLowerCase() as Address;
  const publisherAddress = publisherAccount.address.toLowerCase() as Address;
  const dir = await mkdtemp(join(tmpdir(), "open-publisher-topup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const base = await wizardInputs();
  const policy = {
    ...base.policy,
    registrarRevision: "10",
    controllerInitialWei: "0",
    publisherInitialWei: "100000000000000",
  };
  const nowSec = 1_750_000_030;
  const registrationTx = hashText("open-topup-reg-tx");
  const topupTx = hashText("open-topup-tx");
  let savedEnrollmentId = "" as Hex;
  let savedProfile: ReturnType<typeof parseWeb2ProfileDocument> | undefined;
  let savedUri = "";
  let settled = false;
  let topupCalls = 0;
  let lastTopupRecipients: Array<{ recipient: string; signature: string }> = [];

  const transport: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/readiness")) {
      return Response.json({
        schema: "pirate.hosted-enrollment-readiness/1",
        enrollmentId: savedEnrollmentId,
        registration: "open",
      });
    }
    if (url.endsWith("/prepare")) {
      const profile = parseWeb2ProfileDocument(body.profile);
      savedProfile = profile;
      savedUri = body.uri;
      const plan = prepareWeb2Registration(
        profile,
        body.config,
        body.uri,
        policy.registrar,
        BigInt(policy.registrarRevision),
      );
      savedEnrollmentId = hashText(`hosted-enrollment:${plan.commitment}`);
      const expiresAt = nowSec + policy.challengeSeconds;
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: savedEnrollmentId,
        inviteId: null,
        allowanceId: null,
        expiresAt,
        policyHash: policyHash(policy),
        noticeSha256: policy.noticeSha256,
        plan,
      };
      const typedData = JSON.parse(
        JSON.stringify(enrollmentTypedData(enrollment), (_k, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      );
      return Response.json({
        schema: "pirate.hosted-enrollment/1",
        enrollmentId: savedEnrollmentId,
        expiresAt,
        typedData,
      });
    }
    if (url.endsWith("/initial-topup")) {
      topupCalls++;
      lastTopupRecipients = body.recipientProofs;
      return Response.json({
        schema: "pirate.hosted-enrollment-status/1",
        enrollmentId: savedEnrollmentId,
        communityId: savedProfile!.communityId,
        installationId: savedProfile!.installationId,
        profile: { ...savedProfile!, deploymentBlock: String(savedProfile!.deploymentBlock) },
        configurationUri: savedUri,
        operations: [
          {
            kind: "registration",
            state: "consumed",
            transactionHash: registrationTx,
            receipt: { blockNumber: "100", settlementPending: false },
          },
          {
            kind: "topup",
            state: "consumed",
            transactionHash: topupTx,
            receipt: null,
          },
        ],
      });
    }
    return Response.json({
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: savedEnrollmentId,
      communityId: savedProfile!.communityId,
      installationId: savedProfile!.installationId,
      profile: { ...savedProfile!, deploymentBlock: String(savedProfile!.deploymentBlock) },
      configurationUri: savedUri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: registrationTx,
          receipt: { blockNumber: "100", settlementPending: !settled },
        },
      ],
    });
  };

  const setup = await createWeb2Setup(dir, {
    ...base,
    policy,
    controller: controllerAddress,
    speechRequired: false,
    speechCredential: undefined,
    serviceHomeMatched: true,
    publisherProof: {
      selected: async () => ({
        address: publisherAddress,
        custodyBindingDigest: ("0x" + "e".repeat(64)) as Hex,
      }),
      signEnrollment: async ({ prepared }: { prepared: { typedData: unknown } }) => {
        const sig = await publisherAccount.signTypedData(
          prepared.typedData as Parameters<typeof publisherAccount.signTypedData>[0],
        );
        return { recipient: publisherAddress, signature: sig };
      },
    } as never,
    mediaStorage: {
      status: async () => ({
        generation: 1,
        savedAt: 1,
        check: { pinCount: 1, responseSha256: "a".repeat(64), checkedAt: 1 },
        observation: { outcome: "ok", checkedAt: 1, pinCount: 1 },
      }),
    } as never,
    clock: () => nowSec,
    pinConfiguration: async () => {},
    dns: {
      snapshot: () => ({
        schema: "pirate.web2-dns-view/1",
        serverIpv4: "203.0.113.10",
        serverHostname: "open-topup.example",
        verifiedHostname: "open-topup.example",
        challenge: null,
        verification: null,
        routing: null,
      }),
      act: async () => {
        throw new Error("unexpected_dns_act");
      },
      reset: async () => {},
    } as never,
    transport,
  });

  await setup.send("identity-save", {
    revision: setup.snapshot().revision,
    name: "Open Topup Community",
  });
  await setup.send("prepare", {
    revision: setup.snapshot().revision,
    controller: controllerAddress,
    publisher: publisherAddress,
    noticeAccepted: true,
  });
  const preparedSnap = setup.snapshot();
  assert.equal(preparedSnap.fundingAvailable, true);
  assert.deepEqual(preparedSnap.recipients, [
    { address: publisherAddress, value: "100000000000000" },
  ]);

  const controllerSig = await controllerAccount.signTypedData(
    preparedSnap.challenge as Parameters<typeof controllerAccount.signTypedData>[0],
  );
  await setup.send("authorize", {
    revision: setup.snapshot().revision,
    signature: controllerSig,
  });
  await setup.send("registration-status", {
    revision: setup.snapshot().revision,
  });
  // settlementPending MUST be preserved (not stripped by unfunded background observer) so the Wizard waits before /initial-topup.
  const regOp = setup.snapshot().enrollment?.operations.find((op) => op.kind === "registration");
  assert.equal(
    (regOp?.receipt as { settlementPending?: boolean } | null)?.settlementPending,
    true,
  );

  settled = true;
  await setup.send("registration-status", { revision: setup.snapshot().revision });
  const settledReg = setup.snapshot().enrollment?.operations.find((op) => op.kind === "registration");
  assert.equal(
    (settledReg?.receipt as { settlementPending?: boolean } | null)?.settlementPending,
    false,
  );

  await setup.send("topup", { revision: setup.snapshot().revision });
  assert.equal(topupCalls, 1);
  assert.equal(lastTopupRecipients.length, 1);
  assert.equal(lastTopupRecipients[0]!.recipient, publisherAddress);
});

test("readVerifiedFundingBalances fails closed on unavailable or stale safe block", async () => {
  const nowSec = 1_800_000_000;
  // Unavailable safe block must fail closed rather than falling back to latest.
  await assert.rejects(
    readVerifiedFundingBalances({
      rpcUrl: "http://127.0.0.1:0",
      expectedChainId: 6343,
      accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100" }],
      nowSeconds: () => nowSec,
      client: {
        getChainId: async () => 6343,
        getBlock: async () => {
          throw new Error("safe_tag_unsupported");
        },
        getBalance: async () => 1_000n,
      } as unknown as PublicClient,
    }),
    /host_setup_funding_unreadable/,
  );

  // Stale safe block must fail closed.
  await assert.rejects(
    readVerifiedFundingBalances({
      rpcUrl: "http://127.0.0.1:0",
      expectedChainId: 6343,
      maxSafeBlockAgeSeconds: 600,
      accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100" }],
      nowSeconds: () => nowSec,
      client: {
        getChainId: async () => 6343,
        getBlock: async () => ({
          number: 50n,
          hash: SAFE_HASH,
          timestamp: BigInt(nowSec - 601),
        }),
        getBalance: async () => 1_000n,
      } as unknown as PublicClient,
    }),
    /host_setup_funding_unreadable/,
  );

  // Fresh non-reorged safe block returns min(safe, latest).
  const ok = await readVerifiedFundingBalances({
    rpcUrl: "http://127.0.0.1:0",
    expectedChainId: 6343,
    maxSafeBlockAgeSeconds: 600,
    accounts: [{ name: "publisher", address: PUBLISHER, minimumWei: "100" }],
    nowSeconds: () => nowSec,
    client: {
      getChainId: async () => 6343,
      getBlock: async () => ({
        number: 50n,
        hash: SAFE_HASH,
        timestamp: BigInt(nowSec - 30),
      }),
      getBalance: async ({ blockNumber }: { blockNumber?: bigint }) =>
        blockNumber === 50n ? 120n : 200n,
    } as unknown as PublicClient,
  });
  assert.deepEqual(ok, [
    {
      name: "publisher",
      address: PUBLISHER,
      minimumWei: "100",
      chainId: 6343,
      balanceWei: "120",
      funded: true,
    },
  ]);
});

test("reverted publisher top-up recovers via external funding on prepare and attach while refusing uncertain effects and failed registration", async (t) => {
  const controllerAccount = privateKeyToAccount(("0x" + "71".repeat(32)) as Hex);
  const publisherAccount = privateKeyToAccount(("0x" + "72".repeat(32)) as Hex);
  const controllerAddress = controllerAccount.address.toLowerCase() as Address;
  const publisherAddress = publisherAccount.address.toLowerCase() as Address;

  // UI classification checks.
  assert.equal(
    classifyRevertedOperations({
      operations: [
        { kind: "registration", state: "consumed", receipt: { settlementPending: false } },
        { kind: "topup", state: "reverted" },
      ],
      controllerInitialWei: "0",
      recipients: [{ address: publisherAddress }],
      publisherAddress,
    }),
    "recoverable-publisher-topup",
  );
  assert.equal(
    classifyRevertedOperations({
      operations: [{ kind: "registration", state: "reverted" }],
      controllerInitialWei: "0",
      recipients: [{ address: publisherAddress }],
      publisherAddress,
    }),
    "failed-registration",
  );
  assert.equal(
    classifyRevertedOperations({
      operations: [
        { kind: "registration", state: "consumed", receipt: { settlementPending: true } },
        { kind: "topup", state: "reverted" },
      ],
      controllerInitialWei: "0",
      recipients: [{ address: publisherAddress }],
      publisherAddress,
    }),
    "none",
  );
  assert.equal(
    classifyRevertedOperations({
      operations: [
        { kind: "registration", state: "consumed", receipt: { settlementPending: false } },
        { kind: "topup", state: "dispatched" },
        { kind: "topup", state: "reverted" },
      ],
      controllerInitialWei: "0",
      recipients: [{ address: publisherAddress }],
      publisherAddress,
    }),
    "none",
  );
  // Invite-funded multi-recipient policy keeps legacy failed-topup behavior.
  assert.equal(
    classifyRevertedOperations({
      operations: [
        { kind: "registration", state: "consumed" },
        { kind: "topup", state: "consumed" },
        { kind: "topup", state: "reverted" },
      ],
      controllerInitialWei: "1000000000000000",
      recipients: [{ address: controllerAddress }, { address: publisherAddress }],
      publisherAddress,
    }),
    "failed-topup",
  );

  // Server checks across publisher-balance-check, publishing-prepare, and publishing-attach.
  const dir = await mkdtemp(join(tmpdir(), "web2-reverted-topup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const base = await wizardInputs();
  const policy = {
    ...base.policy,
    controllerInitialWei: "0",
    publisherInitialWei: "100000000000000",
  };
  const nowSec = 1_750_000_030;
  let currentWei = 10_000_000_000_000n;
  let regState: "consumed" | "reverted" = "consumed";
  let regSettlementPending = false;
  let topupState: "reverted" | "planned" | "signed" | "dispatched" = "reverted";
  let prepareCalls = 0;
  let attachCalls = 0;
  let topupCalls = 0;
  let savedProfile: ReturnType<typeof parseWeb2ProfileDocument> | undefined;
  let savedConfig: { communityId: Hex; installationId: Hex } | undefined;
  let savedEnrollmentId = "" as Hex;
  let savedUri = "";
  const regTx = ("0x" + "99".repeat(32)) as Hex;

  const transport: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
    const ok = (payload: unknown) =>
      new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    if (url.endsWith("/readiness")) {
      return ok({
        schema: "pirate.hosted-enrollment-readiness/1",
        enrollmentId: savedEnrollmentId,
        registration: "open",
      });
    }
    if (url.endsWith("/prepare")) {
      const profile = parseWeb2ProfileDocument(reqBody.profile);
      savedProfile = profile;
      savedConfig = reqBody.config;
      savedUri = reqBody.uri;
      const plan = prepareWeb2Registration(
        profile,
        reqBody.config,
        reqBody.uri,
        policy.registrar,
        BigInt(policy.registrarRevision),
      );
      savedEnrollmentId = hashText(`hosted-enrollment:${plan.commitment}`);
      const expiresAt = nowSec + policy.challengeSeconds;
      const enrollment = {
        schema: "pirate.hosted-enrollment/1" as const,
        id: savedEnrollmentId,
        inviteId: null,
        allowanceId: null,
        expiresAt,
        policyHash: policyHash(policy),
        noticeSha256: policy.noticeSha256,
        plan,
      };
      const typedData = JSON.parse(
        JSON.stringify(enrollmentTypedData(enrollment), (_k, v) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      );
      return ok({
        schema: "pirate.hosted-enrollment/1",
        enrollmentId: savedEnrollmentId,
        expiresAt,
        typedData,
      });
    }
    if (url.endsWith("/initial-topup")) {
      topupCalls++;
      return ok({});
    }
    return ok({
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: savedEnrollmentId,
      communityId: savedConfig!.communityId,
      installationId: savedConfig!.installationId,
      profile: { ...savedProfile!, deploymentBlock: String(savedProfile!.deploymentBlock) },
      configurationUri: savedUri,
      operations: [
        {
          kind: "registration",
          state: regState,
          transactionHash: regTx,
          receipt: { blockNumber: "100", settlementPending: regSettlementPending },
        },
        {
          kind: "topup",
          state: topupState,
          transactionHash: ("0x" + "aa".repeat(32)) as Hex,
          receipt: topupState === "reverted" ? { blockNumber: "101", status: "reverted" } : null,
        },
      ],
    });
  };

  const setup = await createWeb2Setup(dir, {
    ...base,
    policy,
    controller: controllerAddress,
    speechRequired: false,
    speechCredential: undefined,
    serviceHomeMatched: true,
    publisherProof: {
      selected: async () => ({
        address: publisherAddress,
        custodyBindingDigest: ("0x" + "e".repeat(64)) as Hex,
      }),
    } as never,
    mediaStorage: {
      status: async () => ({
        generation: 1,
        savedAt: 1,
        check: { pinCount: 1, responseSha256: "a".repeat(64), checkedAt: 1 },
        observation: { outcome: "ok", checkedAt: 1, pinCount: 1 },
      }),
    } as never,
    clock: () => nowSec,
    pinConfiguration: async () => {},
    dns: {
      snapshot: () => ({
        schema: "pirate.web2-dns-view/1",
        serverIpv4: "203.0.113.10",
        serverHostname: "reverted-topup.example",
        verifiedHostname: "reverted-topup.example",
        challenge: null,
        verification: null,
        routing: null,
      }),
      act: async () => {
        throw new Error("unexpected_dns_act");
      },
      reset: async () => {},
    } as never,
    transport,
    checkPaidStepBalance: async (req) => {
      const verified = await verifyDirectPaidStepBalance({
        client: fakeClient({
          safeWei: currentWei,
          latestWei: currentWei,
          onchainController: controllerAddress,
          onchainPublisher: publisherAddress,
        }),
        expectedChainId: 6343,
        directory: policy.deployment.directory,
        communityId: req.communityId,
        controller: controllerAddress,
        publisher: publisherAddress,
        payer: req.payer,
        role: "publisher",
        minimumWei: 100_000_000_000_000n,
        maxSafeBlockAgeSeconds: policy.maxSafeBlockAgeSeconds,
        nowSeconds: () => nowSec,
      });
      return {
        payer: verified.payer,
        chainId: verified.chainId,
        minimumWei: String(verified.minimumWei),
        balanceWei: String(verified.effectiveWei),
      };
    },
    publishing: {
      authenticateEnrollment: async () => {
        prepareCalls++;
        throw new CommunityError("prepare_reached_after_balance_check", 503);
      },
      chain: {
        client: fakeClient({
          onchainController: controllerAddress,
          onchainPublisher: publisherAddress,
        }),
        send: async () => new Response(null, { status: 404 }),
        now: () => BigInt(nowSec),
        maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
        deployment: { ...policy.deployment, deploymentBlock: String(policy.deployment.deploymentBlock) },
        registrar: policy.registrar,
        registrarRevision: BigInt(policy.registrarRevision),
      },
      grants: {
        prepare: async () => {
          prepareCalls++;
          throw new CommunityError("prepare_reached_after_balance_check", 503);
        },
        attach: async () => {
          attachCalls++;
          throw new CommunityError("attach_reached_after_balance_check", 503);
        },
        reconcile: async () => null,
      } as never,
    },
  });

  await setup.send("identity-save", { revision: setup.snapshot().revision, name: "Reverted Topup" });
  const prepared = await setup.send("prepare", {
    revision: setup.snapshot().revision,
    controller: controllerAddress,
    publisher: publisherAddress,
    noticeAccepted: true,
  });
  const sig = await controllerAccount.signTypedData(prepared.challenge as never);
  await setup.send("authorize", { revision: setup.snapshot().revision, signature: sig });
  await setup.send("registration-status", { revision: setup.snapshot().revision });
  assert(savedProfile);

  // 1. With reverted top-up and unfunded publisher: balance check, prepare, and attach all report shortfall (never replay topup).
  for (const [action, body] of [
    ["publisher-balance-check", {}],
    ["publishing-prepare", { ownerWallet: controllerAddress, rolesReviewed: true }],
    ["publishing-attach", {}],
  ] as const) {
    await assert.rejects(
      setup.send(action, { revision: setup.snapshot().revision, ...body }),
      (err: unknown) => err instanceof CommunityError && err.code === "insufficient_publisher_balance",
    );
  }
  assert.equal(setup.snapshot().publisherFundingShortfall?.address, publisherAddress);
  assert.equal(topupCalls, 0);

  // 2. Once externally funded: balance check succeeds, and BOTH publishing-prepare and publishing-attach pass the balance gate!
  currentWei = 200_000_000_000_000n;
  const checked = await setup.send("publisher-balance-check", { revision: setup.snapshot().revision });
  assert.equal(checked.publisherFundingShortfall, undefined);
  await assert.rejects(
    setup.send("publishing-prepare", {
      revision: setup.snapshot().revision,
      ownerWallet: controllerAddress,
      rolesReviewed: true,
    }),
    (err: unknown) => err instanceof CommunityError && err.code === "prepare_reached_after_balance_check",
  );
  assert.equal(prepareCalls, 1);
  await assert.rejects(
    setup.send("publishing-attach", { revision: setup.snapshot().revision }),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_publishing_review_required",
  );
  assert.equal(attachCalls, 0);
  assert.equal(topupCalls, 0);

  // 3. Planned, signed, and dispatched top-ups remain behind reconciliation (refused BEFORE balance check).
  for (const state of ["planned", "signed", "dispatched"] as const) {
    topupState = state;
    await setup.send("registration-status", { revision: setup.snapshot().revision });
    for (const [action, body] of [
      ["publisher-balance-check", {}],
      ["publishing-prepare", { ownerWallet: controllerAddress, rolesReviewed: true }],
      ["publishing-attach", {}],
    ] as const) {
      await assert.rejects(
        setup.send(action, { revision: setup.snapshot().revision, ...body }),
        (err: unknown) => err instanceof CommunityError && err.code === "web2_balance_registration_unreconciled",
      );
    }
  }

  // 4. Unsettled or reverted registration is always refused with safe_registration_required.
  topupState = "reverted";
  regSettlementPending = true;
  await setup.send("registration-status", { revision: setup.snapshot().revision });
  await assert.rejects(
    setup.send("publisher-balance-check", { revision: setup.snapshot().revision }),
    (err: unknown) => err instanceof CommunityError && err.code === "safe_registration_required",
  );
  regSettlementPending = false;
  regState = "reverted";
  await setup.send("registration-status", { revision: setup.snapshot().revision });
  await assert.rejects(
    setup.send("publishing-prepare", {
      revision: setup.snapshot().revision,
      ownerWallet: controllerAddress,
      rolesReviewed: true,
    }),
    (err: unknown) => err instanceof CommunityError && err.code === "safe_registration_required",
  );
  assert.equal(topupCalls, 0);
});
