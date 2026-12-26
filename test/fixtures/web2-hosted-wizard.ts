import { authenticateWeb2Enrollment } from "../../deploy/linux/web2-profile-authority.ts";
import { authenticateReselection, checkRegisteredInstallApproval } from "../../deploy/linux/web2-installation-reselection.ts";
import type { LinuxWeb2Installation } from "../../packages/community-setup/linux-web2-profile.ts";
import { createWeb2Journal, web2Wire } from "../../apps/community-wizard/server/web2-journal.ts";
import { prepareWeb2WizardRegistration } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import { createHostedEnrollmentClient } from "../../packages/community-setup/hosted-enrollment-client.ts";
import { parseEnrollment, planDocument } from "../../packages/community/hosted-enrollment.ts";
import { filebasePinLs } from "./filebase-pin-ls.ts";
import { elevenLabsAccepts, elevenLabsInvalidKey } from "./elevenlabs.ts";
import { operatorSigningFixture, availablePorts } from "./linux-web2-installation.ts";
import { CommunityError } from "../../packages/community/common.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
// Actual Wizard HTTP + hosted handlers + D1 + existing real 6343 V3/Posts chain.
// Only immutable content transport and the external wallet transport are fixtures.
import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import {
  createPublicClient,
  createWalletClient,
  http,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import {
  canonical,
  hashJson,
  hashText,
  publicId,
  token,
} from "../../packages/community/common.ts";
import {
  provisionHostedInvite,
  allOperations,
  loadEnrollment,
} from "../../packages/community/hosted-enrollment-store.ts";
import {
  enrollmentTypedData,
  policyDocument,
  type HostedPolicy,
} from "../../packages/community/hosted-enrollment.ts";
import type { HostedRuntime } from "../../packages/community/hosted-topup-chain.ts";
import { createHostedEnrollmentService } from "../../services/hosted-community-enrollment.ts";
import {
  installationReadbackMessage,
  installationReadbackTypedData,
} from "../../packages/community/web2-installation-readback.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import { createHostedFundingService } from "../../services/hosted-community-funding.ts";
import {
  web2SongChain,
  web2Controller,
  web2Owner,
  web2Other,
  web2Publisher,
} from "./web2-first-song-chain.ts";
import {
  createWeb2Setup,
  type Web2SetupInputs,
  type Web2ActionView,
  type Web2WizardView,
} from "../../apps/community-wizard/server/web2-setup.ts";
import { createWeb2DnsSetup } from "../../apps/community-wizard/server/web2-dns-setup.ts";
import {
  createWeb2TelegramSetup,
  type Web2TelegramSetup,
} from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import type { Web2CoinOwnerPort } from "../../apps/community-wizard/server/web2-coin-setup.ts";
import { createWizardServer } from "../../apps/community-wizard/server/http.ts";
import { LinuxInputError } from "../../packages/community-setup/shared-linux-profile.ts";
import type { LinuxWeb2Draft, LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  createCommunityMediaStorage,
  type CommunityMediaStorage,
} from "../../deploy/linux/community-media-storage.ts";
import {
  createCommunitySpeechCredential,
  type CommunitySpeechCredential,
} from "../../deploy/linux/community-speech-credential.ts";
import {
  startManagedKeyAgent,
  createManagedKeyClient,
} from "../../deploy/linux/managed-key-channel.ts";
import type { Web2BootstrapInputs } from "../../deploy/linux/web2-service.ts";
import { startPairedOperator } from "../../deploy/linux/bootstrap-local-target.ts";
import {
  processIdentity,
  acquireOperation,
} from "../../deploy/linux/backend-state.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { linuxWeb2DraftFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import type { Web2PublishingAttachment } from "../../deploy/linux/web2-operator-inputs.ts";

export async function hostedWizardFixture(
  options: {
    serviceHomeMatched?: boolean;
    contractController?: boolean;
    sameRecipient?: boolean;
    /** Seed only the service-admitted funding enrollment preparation. The test
     * still uses the Wizard's real authorize/install/registration sequence. */
    fundedEnrollment?: boolean;
    /** Seconds that an enrollment approval lasts. */
    challengeSeconds?: number;
    /** Keep the submitted registration in the mempool until the test calls mine(). */
    holdRegistration?: boolean;
    invalidDeployment?: boolean;
    publishing?: boolean;
    ordinaryPublishing?: boolean;
    /** The host's check of the operator's delivery. Absent where none is needed. */
    /** Scripts when the delivery arrives. The terms are always those of the signing fixture. */
    publishingDelivery?: () => Promise<"waiting" | "ready">;
    /** The Handshake name of the signed policy. Null when it has none. */
    handshake?: Web2SetupInputs["handshake"];
    settlementReadMs?: number;
    grantWindowSeconds?:number;
    grantPostFeeWei?:string;
    signingOrigin?:string;
    signingClosureSha256?: string;
    signingPreflightTransport?: typeof fetch;
    checkSigningOrigin?: (input: { signingOrigin: string; openerOrigin: string }) => Promise<void>;
    observeInstallationAttempts?:boolean;
    scriptedInstallation?: boolean;
    /** The scripted host refuses an expired approval before it plans an install. */
    scriptedApprovalExpiry?: boolean;
    failFirstApply?: boolean;
    /** Reads the public address as the scripted start replies. */
    observeStart?(communityId: Hex): Promise<"running" | "starting" | "unavailable">;
    missingCustody?: boolean;
    /** False only to test fail-closed refusal when no speech vault is configured. */
    speech?: boolean;
    /** The site came back from its copy, with these files in its old bucket. */
    returnedRoots?: string[];
    /** False where the test drives speech verification itself; defaults to
     * matching preVerifyDns so enrollment tests start from the honest precondition. */
    preVerifySpeech?: boolean;
    /** False only to test hosts without Telegram setup configured. */
    telegram?: boolean;
    /** Optional community coin owner port (absent by default so existing sites
     * without a coin behave identically). */
    coin?: Web2CoinOwnerPort;
    /** Optional coin hold directories for upkeep tests. */
    coinHoldRoots?: Web2SetupInputs["coinHoldRoots"];
    /** Optional disk check so coin-free sites ask nothing of the coin service. */
    hasCoinStateOnDisk?: Web2SetupInputs["hasCoinStateOnDisk"];
    /** Optional backup copy check for a live coin signer. */
    isLiveCoinCopied?: Web2SetupInputs["isLiveCoinCopied"];
    /** Optional returned-server chain lookup before initializing coin storage. */
    checkReturnedCoinLaunch?: Web2SetupInputs["checkReturnedCoinLaunch"];
    /** Optional coin chain latest block time reader for launch-attempt expiry checks. */
    readCoinChainTime?: Web2SetupInputs["readCoinChainTime"];
    /** Optional stored attempt picture reader when coin storage lives in a separate test directory. */
    readCoinAttemptPicture?: Web2SetupInputs["readCoinAttemptPicture"];
    /** Optional coin read deadline override (capped at 3 s). */
    coinReadLimitMs?: number;
    /** Optional coin read timeout override for testing bounded silent reads. */
    coinReadTimeoutMs?: number;
    /** Optional coin action timeout override for testing bounded hung actions. */
    coinActionTimeoutMs?: number;
    activation?(attachment: Web2PublishingAttachment): Promise<void | string>;
    checkPublishingActivation?: LinuxWeb2Installation["checkPublishingActivation"];
    activatePublishing?: LinuxWeb2Installation["activatePublishing"];
    productionEntry?: {
      chain: Awaited<ReturnType<typeof web2SongChain>>;
      hostInstallationId: string;
      policy: HostedPolicy;
      notice: string;
      retainInstallPlan?(draft: LinuxWeb2Draft, summary: LinuxWeb2PlanSummary): Promise<LinuxWeb2PlanSummary>;
      open(context: Pick<Web2SetupInputs, "notice" | "deployment" | "configuration"> & {
        directory: string; transport: typeof fetch;
      }): Promise<Web2BootstrapInputs>;
    };
    /** False where the test drives DNS verification through the real browser
     * or actions itself; the fixture pre-verifies through real HTTP otherwise
     * so enrollment tests start from the honest precondition. */
    preVerifyDns?: boolean;
    /** The hostname the server was set up for, as the packaged service passes it. */
    serverHostname?: string;
    /** True when this server came back from a copy of a lost server. */
    returned?: boolean;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "pw2-wizard-"));
  const hostInstallationId = options.productionEntry?.hostInstallationId ?? "wizard-host-fixture";
  const publicRecognition = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("Wizard fixture recognition"),
    origin: "https://recognition.example",
    signer: web2Other.address.toLowerCase(),
    providerBindingSha256: hashText("explicit content fixture"),
  };
  const chain = options.productionEntry?.chain ?? await web2SongChain({
    ...publicRecognition,
    sha256: hashJson(publicRecognition),
  });
  const mf = new Miniflare({
    modules: true,
    script: "export default {fetch(){return new Response('unused')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  let server: ReturnType<typeof createWizardServer> | undefined;
  let paired: Awaited<ReturnType<typeof startPairedOperator>> | undefined;
  let factory: Web2BootstrapInputs | undefined;
  let fixtureMediaClose: (() => Promise<void>) | undefined;
  const closeChain = () => options.productionEntry ? Promise.resolve() : chain.close();
  async function stopPaired() {
    await paired?.close();
    paired = undefined;
    await factory?.closeControl();
    factory = undefined;
  }
  let sessionCookie = "wizard_fixture=paired";
  let setup: Awaited<ReturnType<typeof createWeb2Setup>> | undefined;
  let origin = "",
    csrf = "",
    dropRedeem = false,
    dropTopup = false,
    redeemLostBeforeDelivery = 0,
    redeemDeliveries = 0,
    dropPrepare = false,
    changePrepare = false;
  const origins: string[] = [];
  let nextStatusGate: { enter: () => void; wait: Promise<void> } | undefined;
  const statusReleases = new Set<() => void>();
  const nativeDirectory = options.productionEntry ? join(directory, "native") : resolve(".local/web2-owner-signing-implementation/completion/hosted-wizard/native");
  const nativePath = join(
    nativeDirectory,
    `fixture-${process.pid}-${publicId().slice(2, 18)}.json`,
  );
  let nativeFields: string[] = [];
  async function recordNative(state: string) {
    await writeFile(
      nativePath,
      JSON.stringify(
        {
          pid: process.pid,
          start: nativeFields[19],
          group: nativeFields[2],
          session: nativeFields[3],
          state,
          at: new Date().toISOString(),
          ports: [
            Number(new URL(chain.client.chain.rpcUrls.default.http[0]!).port),
            Number(new URL(chain.deployment.rpcUrl).port),
            ...origins.map((o) => Number(new URL(o).port)),
          ],
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  }
  try {
    await mkdir(nativeDirectory, { recursive: true });
    const nativeStat = await readFile("/proc/self/stat", "utf8");
    nativeFields = nativeStat.slice(nativeStat.lastIndexOf(")") + 2).split(" ");
    const db = await mf.getD1Database("DB"),
      sql = await readFile(
        "packages/community/schema/hosted-enrollment.sql",
        "utf8",
      );
    await db.batch(
      sql
        .replace(/--[^\n]*/g, "")
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
    const {
      communityKey: _key,
      communityId: _id,
      installationId: _installation,
      ...deployment
    } = chain.profile;
    const notice = options.productionEntry?.notice ??
      "Disposable local pilot: no backup or public availability guarantee.";
    const policy: HostedPolicy = options.productionEntry?.policy ?? {
      schema: "pirate.hosted-enrollment-policy/1",
      pilotId: "wizard-fixture",
      serviceOrigin: "https://hosted.example",
      deployment,
      registrar: web2Controller.address.toLowerCase() as Address,
      funder: web2Other.address.toLowerCase() as Address,
      registrarRevision: "1",
      noticeSha256: hashText(notice),
      inviteMaxSeconds: Math.max(3600, options.challengeSeconds ?? 0),
      challengeSeconds: options.challengeSeconds ?? 1800,
      maxSafeBlockAgeSeconds: 600,
      broadcastRetrySeconds: 10,
      maxBroadcastAttempts: 3,
      registrationGas: "3000000",
      topupGas: "50000",
      maxFeePerGas: "1000000",
      maxPriorityFeePerGas: "1",
      extraFeeCeiling: "0",
      extraFeeField: "none",
      globalCeiling: "1000000000000000000",
      communityCeiling: "100000000000000000",
      recipientCeiling: "100000000000000000",
      controllerInitialWei: options.contractController
        ? "0"
        : "1000000000000000",
      publisherInitialWei: options.contractController
        ? "0"
        : "2000000000000000",
    };
    const client = createPublicClient({
      chain: chain.client.chain,
      transport: http(chain.deployment.rpcUrl, { retryCount: 0 }),
      cacheTime: 0,
      pollingInterval: 20,
    });
    let retainedInstallSummary: LinuxWeb2PlanSummary | undefined;
    let registrarClosed = false;
    // The deployed Worker's refusal without its registrar key.
    const registrarUsable = () => {
      if (registrarClosed) throw new CommunityError("hosted_effect_key_unavailable", 503);
    };
    const runtime: HostedRuntime = {
      db,
      policy,
      client,
      now: () => Math.floor(Date.now() / 1000),
      registrar: {
        address: policy.registrar,
        async assertCanSign() { registrarUsable(); },
        async signTransaction(tx) {
          registrarUsable();
          return web2Controller.signTransaction(tx);
        },
      },
      funder: {
        address: policy.funder,
        signTransaction: (tx) => (policy.funder === web2Controller.address.toLowerCase() ? web2Controller : web2Other).signTransaction(tx),
      },
      readConfiguration: (uri) =>
        fetch(chain.deployment.ipfsGateways[0] + "/ipfs/" + uri.slice(7)),
      // Explicit external-site fixture: the registrar-facing HTTPS endpoint is
      // represented by the prepared enrollment's immutable configuration while
      // the Wizard ordering integration is assembled. Failure behavior itself
      // is exercised against the hosted service fixture, not by this stand-in.
      readInstallation: async (url) => {
        const requestUrl = new URL(String(url)),
          id = requestUrl.searchParams.get("enrollmentId");
        if (!id) return Response.json({ error: "missing enrollment" }, { status: 503, headers: { "cache-control": "no-store" } });
        try {
          const enrollment = await loadEnrollment(db, id as `0x${string}`),
            config = enrollment.plan.config,
            publisherAccount = [web2Publisher, web2Controller, web2Owner].find(
              (account) => account.address.toLowerCase() === config.publisher,
            ) ?? web2Controller,
            message = installationReadbackMessage({
              enrollmentId: id as Hex,
              config,
              nonce: requestUrl.searchParams.get("nonce") as Hex,
              installation: retainedInstallSummary?.binding ?? {
                generation: 1,
                planId: "web2-" + (requestUrl.searchParams.get("enrollmentId") as Hex).slice(2),
                durableScope: "a".repeat(64),
                releaseArtifactDigest: ("0x" + "b".repeat(64)) as Hex,
                releaseSourceDigest: ("0x" + "c".repeat(64)) as Hex,
                targetDigest: "d".repeat(64),
                hostFingerprint: "fixture-installation",
              },
            }),
            signature = await publisherAccount.signTypedData(
              installationReadbackTypedData(config, message),
            );
          return Response.json(
            {
              schema: "pirate.web2-installation-readback-response/1",
              configuration: config,
              proof: {
                schema: "pirate.web2-installation-readback/1",
                ...message,
                signature,
              },
            },
            { headers: { "cache-control": "no-store" } },
          );
        } catch {
          return Response.json({ error: "installation unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
        }
      },
    };
    const enrollment = createHostedEnrollmentService(runtime),
      funding = createHostedFundingService(runtime);
    let controller = web2Owner.address.toLowerCase() as Address;
    if (options.contractController) {
      const a = JSON.parse(
        await readFile("out/MockAccount.sol/MockAccount.json", "utf8"),
      ) as { abi: Abi; bytecode: { object: Hex } };
      const wallet = createWalletClient({
        account: web2Owner,
        chain: chain.client.chain,
        transport: http(chain.deployment.rpcUrl),
      });
      const hash = await wallet.deployContract({
        abi: a.abi,
        bytecode: a.bytecode.object,
        gasPrice: 1000000n,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert(receipt.contractAddress);
      controller = receipt.contractAddress.toLowerCase() as Address;
      const init = await wallet.writeContract({
        address: controller,
        abi: a.abi,
        functionName: "initialize",
        args: [web2Owner.address],
        gasPrice: 1000000n,
      });
      await client.waitForTransactionReceipt({ hash: init });
      await chain.rpc("anvil_mine", ["0x40", "0x0"]);
    }
    const inviteToken = options.sameRecipient || options.fundedEnrollment ? token() : undefined;
    if (inviteToken)
      await provisionHostedInvite(
        db,
        policy,
        {
          id: publicId(),
          token: inviteToken,
          allowanceId: publicId(),
          expiresAt: runtime.now() + 3500,
        },
        runtime.now(),
      );
    const before = chain.effects.broadcasts;
    let hostedCalls = 0, refuseHostedStatus = false;
    let interceptHosted: ((path: string, forward: () => Promise<Response>) => Promise<Response>) | undefined;
    const transport: typeof fetch = async (url, init) => {
      const request = new Request(url, init);
      hostedCalls++;
      if (request.url.endsWith("/redeem") && redeemLostBeforeDelivery > 0) {
        redeemLostBeforeDelivery--;
        throw Error("redeem lost before reaching the service");
      }
      if (request.url.endsWith("/redeem")) redeemDeliveries++;
      if (refuseHostedStatus && request.url.endsWith("/status"))
        return Response.json({error:"origin_not_admitted"}, {status:403});
      if (request.url.endsWith("/status") && nextStatusGate) {
        const gate = nextStatusGate;
        nextStatusGate = undefined;
        gate.enter();
        await gate.wait;
      }
      const path = new URL(request.url).pathname;
      const forward = () => (path === "/initial-topup" ? funding : enrollment)(request);
      const response = await (interceptHosted ? interceptHosted(path, forward) : forward());
      if (request.url.endsWith("/redeem") && dropRedeem) {
        dropRedeem = false;
        throw Error("real handler completed; acknowledgement lost");
      }
      if (request.url.endsWith("/initial-topup") && dropTopup) {
        dropTopup = false;
        throw Error("real funding completed; acknowledgement lost");
      }
      if (request.url.endsWith("/prepare") && dropPrepare && response.ok) {
        dropPrepare = false;
        throw Error("real preparation saved; acknowledgement lost");
      }
      if (request.url.endsWith("/prepare") && response.ok && changePrepare) {
        const body = (await response.json()) as {
          typedData: { message: { origin: string } };
        };
        body.typedData.message.origin = "https://changed.example";
        return Response.json(body);
      }
      return response;
    };
    const {
      schema: _schema,
      name: _name,
      origin: _origin,
      planId: _planId,
      directoryProfile: _profile,
      ...hostDeployment
    } = chain.deployment;
    const signing = options.productionEntry ? undefined : await operatorSigningFixture(directory,policy,options);
    // Real key-agent custody for the community media credential vault, the
    // same construction the Linux bootstrap performs. The Filebase transport
    // is the one injected boundary; the test controls token acceptance.
    async function openFixtureMedia() {
      for (const name of ["media-operation", "media-keys", "media-agent", "media-vault", "speech-vault", "media-cohort", "dns-journal"])
        await mkdir(join(directory, name), { mode: 0o700 });
      if (options.returnedRoots)
        await writeFile(join(directory, "media-vault", "returned-tokens.json"),
          JSON.stringify({ schema: "pirate.community-media-returned-tokens/1", last: 0, roots: options.returnedRoots }), { mode: 0o600 });
      const mediaFrame = await processIdentity(process.pid);
      assert(mediaFrame);
      const mediaLease = await acquireOperation(
        join(directory, "media-operation"),
        "wizard-media-storage",
        hostInstallationId,
        { purpose: "integration" },
        mediaFrame.pidNamespace,
      );
      const mediaPair = generateKeyPairSync("ed25519");
      await writeFile(
        join(directory, "media-keys", "issuer.der"),
        mediaPair.privateKey.export({ format: "der", type: "pkcs8" }),
        { mode: 0o600 },
      );
      await writeFile(join(directory, "media-keys", "master"), randomBytes(32), { mode: 0o600 });
      await writeFile(join(directory, "media-keys", "speech-master"), randomBytes(32), { mode: 0o600 });
      const mediaAuthKey = randomBytes(32);
      const mediaAgent = await startManagedKeyAgent({
        socket: join(directory, "media-agent", "key.sock"),
        directory: join(directory, "media-agent"),
        installationId: hostInstallationId,
        authenticationKey: mediaAuthKey,
        lease: mediaLease,
        keys: [
          {
            ref: "community-media",
            generation: 1,
            path: join(directory, "media-keys", "master"),
            bytes: 32,
          },
          {
            ref: "community-speech",
            generation: 1,
            path: join(directory, "media-keys", "speech-master"),
            bytes: 32,
          },
        ],
        signingKeyFile: join(directory, "media-keys", "issuer.der"),
        trust: {
          keyId: "wizard-media-issuer",
          spki: mediaPair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        },
        permittedProfileDigests: new Set(),
        capturedRoots: [join(directory, "media-cohort")],
      });
      fixtureMediaClose = () => mediaAgent.close();
      const mediaChannel = await createManagedKeyClient({
        socket: join(directory, "media-agent", "key.sock"),
        installationId: hostInstallationId,
        authenticationKey: mediaAuthKey,
        lease: mediaLease,
      });
      fixtureMediaClose = async () => { mediaChannel.dispose(); await mediaAgent.close(); };
      return { mediaLease, mediaChannel };
    }
    const fixtureMedia = options.productionEntry ? undefined : await openFixtureMedia();
    const filebase = {
      unavailable: false,
      accepted: new Map<string, number>(),
      calls: [] as Array<{ method: string; path: string; authorization: string | null }>,
    };
    const filebaseTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const authorization = request.headers.get("authorization");
      filebase.calls.push({
        method: request.method,
        path: url.pathname + url.search,
        authorization,
      });
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (filebase.unavailable) return new Response("unavailable", { status: 503 });
      if (!filebase.accepted.has(token))
        return new Response("refused", { status: 401 });
      const pins = Array.from({ length: filebase.accepted.get(token)! }, (_, i) =>
        "bafybeig" + String(i).padStart(40, "0"));
      return filebasePinLs(url, pins);
    };
    const elevenlabs = {
      accepted: new Set<string>(["sk_fixture_speech_preverified"]),
      /** An accepted key's refusals, by path. */
      refusals: new Map<string, (path: string) => Response | undefined>(),
      unavailable: false,
      calls: [] as Array<{ method: string; path: string; apiKey: string | null }>,
    };
    const elevenlabsTransport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      const apiKey = request.headers.get("xi-api-key");
      elevenlabs.calls.push({
        method: request.method,
        path: url.pathname + url.search,
        apiKey,
      });
      if (elevenlabs.unavailable)
        return new Response("unavailable", { status: 503 });
      if (!apiKey || !elevenlabs.accepted.has(apiKey)) return elevenLabsInvalidKey();
      return elevenlabs.refusals.get(apiKey)?.(url.pathname) ?? elevenLabsAccepts(request);
    };
    const telegram = {
      bots: new Map<string, { id: string; username: string }>(),
      webhooks: new Map<string, string>(),
      getMeUnavailable: false,
      getWebhookInfoUnavailable: false,
      getWebhookInfoFailOnce: false,
      setWebhookUnavailable: false,
      setWebhookFailOnce: false,
      setWebhookApplyThenLoseOnce: false,
      deleteWebhookUnavailable: false,
      deleteWebhookFailOnce: false,
      setMyCommandsUnavailable: false,
      setMyCommandsFailOnce: false,
      calls: [] as Array<{
        method: string;
        botId: string;
        body: Record<string, unknown>;
      }>,
    };
    const telegramTransport: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
      if (!match) return new Response("not found", { status: 404 });
      const [, tokenValue, method] = match;
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      const botId = tokenValue!.split(":")[0] ?? "";
      telegram.calls.push({ method: method!, botId, body });
      const bot = telegram.bots.get(tokenValue!);
      if (method === "getMe") {
        if (telegram.getMeUnavailable)
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        if (!bot)
          return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
        return new Response(
          JSON.stringify({
            ok: true,
            result: { id: Number(bot.id), is_bot: true, username: bot.username },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "getWebhookInfo") {
        if (telegram.getWebhookInfoFailOnce) {
          telegram.getWebhookInfoFailOnce = false;
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        }
        if (telegram.getWebhookInfoUnavailable)
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        if (!bot)
          return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
        return new Response(
          JSON.stringify({ ok: true, result: { url: telegram.webhooks.get(bot.id) ?? "" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "setWebhook") {
        if (telegram.setWebhookApplyThenLoseOnce) {
          telegram.setWebhookApplyThenLoseOnce = false;
          if (bot && typeof body.url === "string") {
            telegram.webhooks.set(bot.id, body.url);
          }
          throw new Error("simulated lost reply after provider applied setWebhook");
        }
        if (telegram.setWebhookFailOnce) {
          telegram.setWebhookFailOnce = false;
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        }
        if (telegram.setWebhookUnavailable)
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        if (!bot)
          return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
        if (typeof body.url === "string") {
          telegram.webhooks.set(bot.id, body.url);
        }
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "setMyCommands") {
        if (telegram.setMyCommandsFailOnce) {
          telegram.setMyCommandsFailOnce = false;
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        }
        if (telegram.setMyCommandsUnavailable)
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        if (!bot)
          return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "deleteWebhook") {
        if (telegram.deleteWebhookFailOnce) {
          telegram.deleteWebhookFailOnce = false;
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        }
        if (telegram.deleteWebhookUnavailable)
          return new Response(JSON.stringify({ ok: false, error_code: 503 }), { status: 503 });
        if (!bot)
          return new Response(JSON.stringify({ ok: false, error_code: 401 }), { status: 401 });
        telegram.webhooks.delete(bot.id);
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unknown method", { status: 404 });
    };
    // The community identity the fixture proves through real DNS verification:
    // preparation derives name and origin from that proof, so these exist only
    // for assertions and for the pre-verified selection.
    const communityName = "Wizard Garden";
    const communityHostname = "wizard-community.example";
    const prepareInput = {
      controller,
      publisher:options.sameRecipient ? controller : web2Publisher.address.toLowerCase(),noticeAccepted:true,
    };
    let installationAttempts=0;
    const installationUnavailable=async()=>{installationAttempts++;throw Error("fixture installation must not run after an expired owner window");};
    // Explicit Wizard sequencing stand-in. It preserves the draft, selection and
    // running state for UI/server tests; it is not installer, container, ingress
    // or public-HTTPS evidence. Those proofs belong to the installer and VM lane.
    let scriptedRetired = false, scriptedSuccessorDrift: "generation" | "digest" | "target" | null = null;
    let scriptedStatusUnavailable = false;
    // Slow start: apply and this many later status reads report "starting".
    // A lost apply reply: the host applies, then the reply never arrives.
    let scriptedStartingReads = 0, scriptedApplies = 0, scriptedLoseApplyReply = false, scriptedTimeoutNextApply: "abort-timeout" | "timeout" | null = null;
    let clockOffsetSeconds = 0;
    let fixedInstallationTime: bigint | undefined;
    const scriptedChain = { client, send:communityIpfsTransport(chain.deployment),
      now: () => fixedInstallationTime ?? BigInt(runtime.now() + clockOffsetSeconds), maxSafeBlockAgeSeconds:600n,
      deployment:{...policy.deployment,deploymentBlock:String(policy.deployment.deploymentBlock)},
      registrar:policy.registrar, registrarRevision:1n };

    const scripted=(): LinuxWeb2Installation =>{
      let plan:import("../../packages/community-setup/linux-web2-profile.ts").LinuxWeb2PlanSummary|null=null,
        running=false,
        applyFailed=!options.failFirstApply;
      let retainedDraft: LinuxWeb2Draft | null = null;
      let retiredPlanDigest: string | undefined;
      return {
        async checkRegisteredApproval(selection, commitment) {
          assert(retainedDraft && plan && selection.planId === plan.planId && selection.planDigest === plan.planDigest);
          const evidence = await authenticateWeb2Enrollment({ ...scriptedChain, initialSetup: true }, retainedDraft);
          await checkRegisteredInstallApproval(scriptedChain, retainedDraft, plan, commitment, evidence);
        },
        async checkReselection(draft, prior, commitment) {
          if (!scriptedRetired) throw new CommunityError("web2_installation_retirement_required", 409);
          await authenticateReselection(scriptedChain, draft, commitment);
          assert.equal(prior.installationId, hostInstallationId);
          retiredPlanDigest = prior.planDigest;
          return {policyDigest: "e".repeat(64), binding: {...prior.binding, generation: 2}};
        },
        async prepare(value:unknown) {
          const draft=linuxWeb2DraftFrom(value),
            registration=draft.enrollment.operations.find(op=>op.kind==="registration"&&op.state==="consumed");
          if (options.scriptedApprovalExpiry && !registration &&
            parseEnrollment(draft.authorization!.enrollment).expiresAt <= Math.floor(Date.now() / 1000))
            throw new CommunityError("install_enrollment_authorization_expired", 503);
          retainedDraft = draft;
          plan={
            planId:"web2-"+draft.enrollment.enrollmentId.slice(2),
            planDigest:scriptedSuccessorDrift === "digest" ? retiredPlanDigest! : hashText(canonical(draft)).slice(2),
            installationId:hostInstallationId,
            binding:{
              generation:scriptedRetired && scriptedSuccessorDrift !== "generation" ? 2 : 1,
              planId:"web2-" + draft.enrollment.enrollmentId.slice(2),
              durableScope:"a".repeat(64),
              releaseArtifactDigest:("0x" + "b".repeat(64)) as `0x${string}`,
              releaseSourceDigest:("0x" + "c".repeat(64)) as `0x${string}`,
              targetDigest:(scriptedSuccessorDrift === "target" ? "f" : "d").repeat(64),
              hostFingerprint:"fixture-installation",
            },
            summary:{
              communityId:draft.configuration.communityId,
              origin:draft.configuration.app.origin,
              name:draft.configuration.app.label,
              controller:draft.configuration.controller,
              publisher:draft.configuration.publisher,
              registrationTransaction:registration?.transactionHash ?? null,
              verifiedListing:false,
              namesEnabled:false,
              learningEnabled:false,
              danceEnabled:false,
            },
          };
          if (options.productionEntry?.retainInstallPlan) {
            plan = await options.productionEntry.retainInstallPlan(draft, plan);
            retainedInstallSummary = plan;
          }
          return structuredClone(plan);
        },
        async apply(selection:{planId:string;planDigest:string}) {
          if(!plan||selection.planId!==plan.planId||selection.planDigest!==plan.planDigest)throw Error("scripted installation selection changed");
          if(scriptedRetired && plan.binding.generation === 1) throw Error("original_web2_runtime_unavailable");
          scriptedApplies++;
          if(scriptedTimeoutNextApply){
            const shape=scriptedTimeoutNextApply;
            scriptedTimeoutNextApply=null;
            scriptedStatusUnavailable=true;
            if(shape==="timeout") throw new DOMException("The operation was aborted due to timeout","TimeoutError");
            throw Object.assign(new Error("The operation was aborted"),{
              name:"AbortError",
              code:"ABORT_ERR",
              cause:new DOMException("The operation was aborted due to timeout","TimeoutError"),
            });
          }
          if(!applyFailed){applyFailed=true;throw Error("scripted installation apply interrupted");}
          scriptedStatusUnavailable=false;
          running=true;
          if(scriptedLoseApplyReply){scriptedLoseApplyReply=false;throw Error("scripted installation apply reply lost");}
          if(options.observeStart)
            return {...selection,installationId:plan.installationId,state:await options.observeStart(plan.summary.communityId as Hex)};
          return {...selection,installationId:plan.installationId,state:scriptedStartingReads>0?"starting" as const:"running" as const};
        },
        async status(selection:{planId:string;planDigest:string}) {
          if(!plan||selection.planId!==plan.planId||selection.planDigest!==plan.planDigest)throw Error("scripted installation selection changed");
          if (scriptedStatusUnavailable) return {...selection, installationId:plan.installationId, state:"unavailable" as const};
          if(scriptedRetired && plan.binding.generation === 1) throw Error("original_web2_runtime_unavailable");
          if(running&&scriptedStartingReads>0){scriptedStartingReads--;return {...selection,installationId:plan.installationId,state:"starting" as const};}
          return {...selection,installationId:plan.installationId,state:running?"running" as const:"prepared" as const};
        },
        ...(options.checkPublishingActivation
          ? { checkPublishingActivation: options.checkPublishingActivation }
          : {}),
        ...(options.activatePublishing
          ? { activatePublishing: options.activatePublishing }
          : {}),
        async close() {},
      };
    };
    const scriptedPort=options.scriptedInstallation?scripted():undefined;
    const inputs = {
      get serviceHomeMatched() { return options.serviceHomeMatched; },
      policy,
      ...(options.settlementReadMs ? { settlementReadMs: options.settlementReadMs } : {}),
      ...(options.handshake === undefined ? {} : { handshake: options.handshake }),
      ...(options.observeInstallationAttempts ? {installation:{prepare:installationUnavailable,apply:installationUnavailable,status:installationUnavailable,close:async()=>{}}} : scriptedPort ? {installation:scriptedPort} : {}),
      ...(options.signingOrigin ? {signingOrigin:options.signingOrigin} : {}),
      ...(options.signingClosureSha256 !== undefined ? { signingClosureSha256: options.signingClosureSha256 } : {}),
      ...(options.signingPreflightTransport ? { signingPreflightTransport: options.signingPreflightTransport } : {}),
      ...(options.signingPreflightTransport ? {} : { checkSigningOrigin: options.checkSigningOrigin ?? (async () => {}) }),
      notice,
      hostInstallationId:hostInstallationId,
      ...(options.returned ? { returned: true } : {}),
      ...(signing && options.publishing ? { publishingDelivery: async () => {
        if (await options.publishingDelivery?.() === "waiting") return "waiting" as const;
        const saved = await readFile(join(directory, "web2-wizard-original.json"), "utf8").then(JSON.parse, () => null);
        if (!saved?.plan) return "waiting" as const;
        const { config } = saved.plan;
        return signing.terms({ communityId: config.communityId, origin: config.app.origin, ownerWallet: config.controller,
          policy: config.policies.admission, chainId: config.chainId, postsContract: config.postsContract, publisher: config.publisher });
      } } : {}),
      ...(signing && !options.missingCustody ? {publisherProof:signing.publisher} : {}),
      ...(signing && options.publishing ? {publishing:{grants:signing.grants,...(options.activation?{activate:options.activation}:{}),chain:{client,...(options.ordinaryPublishing ? {} : {initialSetup:true}),send:communityIpfsTransport(chain.deployment),now:()=>BigInt(Math.floor(Date.now()/1000)),
        maxSafeBlockAgeSeconds:600n,deployment:{...policy.deployment,deploymentBlock:String(policy.deployment.deploymentBlock)},registrar:policy.registrar,registrarRevision:1n}}} : {}),
      deployment: options.invalidDeployment
        ? { ...hostDeployment, ipfsGateways: [] }
        : hostDeployment,
      configuration: {
        operatorPayments: chain.current().operatorPayments,
        signingKeyId: chain.current().feed.signingKeyId,
        policies: chain.current().policies,
      },
      transport,
      mediaStorage: undefined as CommunityMediaStorage | undefined,
      speechCredential: undefined as CommunitySpeechCredential | undefined,
      telegram: undefined as Web2TelegramSetup | undefined,
      coin: options.coin,
      ...(options.coinHoldRoots ? { coinHoldRoots: options.coinHoldRoots } : {}),
      ...(options.hasCoinStateOnDisk
        ? { hasCoinStateOnDisk: options.hasCoinStateOnDisk }
        : {}),
      ...(options.isLiveCoinCopied
        ? { isLiveCoinCopied: options.isLiveCoinCopied }
        : {}),
      ...(options.checkReturnedCoinLaunch
        ? { checkReturnedCoinLaunch: options.checkReturnedCoinLaunch }
        : {}),
      ...(options.readCoinChainTime
        ? { readCoinChainTime: options.readCoinChainTime }
        : {}),
      ...(options.readCoinAttemptPicture
        ? { readCoinAttemptPicture: options.readCoinAttemptPicture }
        : {}),
      ...(options.coinReadLimitMs !== undefined
        ? { coinReadLimitMs: options.coinReadLimitMs }
        : {}),
      ...(options.coinReadTimeoutMs !== undefined
        ? { coinReadTimeoutMs: options.coinReadTimeoutMs }
        : {}),
      ...(options.coinActionTimeoutMs !== undefined
        ? { coinActionTimeoutMs: options.coinActionTimeoutMs }
        : {}),
      dns: undefined as import("../../apps/community-wizard/server/web2-dns-setup.ts").Web2DnsSetup | undefined,
      async pinConfiguration(value: { uri: string; bytes: Uint8Array }) {
        chain.contents.set(value.uri.slice(7), value.bytes);
      },
    };
    if(options.fundedEnrollment) {
      const selected={name:communityName,origin:"https://"+communityHostname,controller,publisher:prepareInput.publisher as Hex};
      const {plan,deployment}=await prepareWeb2WizardRegistration(policy,inputs.configuration,inputs.deployment,selected);
      await inputs.pinConfiguration({uri:plan.uri,bytes:new TextEncoder().encode(canonical(plan.config))});
      const oldClient=createHostedEnrollmentClient(policy,transport),prepared=await oldClient.prepare(plan,inviteToken!);
      const {journal,save}=await createWeb2Journal(directory,policy,inputs.hostInstallationId,runtime.now);
      Object.assign(journal,{request:selected,plan:web2Wire(planDocument(plan)),deployment,prepared,phase:"prepared"});
      await save();
    }
    if(options.sameRecipient) {
      const selected={name:communityName,origin:"https://"+communityHostname,controller,publisher:controller};
      const {plan,deployment}=await prepareWeb2WizardRegistration(policy,inputs.configuration,inputs.deployment,selected);
      await inputs.pinConfiguration({uri:plan.uri,bytes:new TextEncoder().encode(canonical(plan.config))});
      const oldClient=createHostedEnrollmentClient(policy,transport),prepared=await oldClient.prepare(plan,inviteToken!);
      const e=parseEnrollment(prepared.enrollment),proof=await web2Owner.signTypedData(enrollmentTypedData(e));
      const unsigned=unsignedInstallationPlanCommitment({
        enrollmentId:e.id,
        communityId:e.plan.profile.communityId,
        installationId:e.plan.profile.installationId,
        generation:1,
        planId:"web2-" + e.id.slice(2),
        durableScope:"a".repeat(64),
        releaseArtifactDigest:("0x" + "b".repeat(64)) as Hex,
        releaseSourceDigest:("0x" + "c".repeat(64)) as Hex,
        targetDigest:(scriptedSuccessorDrift === "target" ? "f" : "d").repeat(64),
        hostFingerprint:"fixture-installation",
      });
      const installationCommitment={schema:"pirate.web2-installation-plan-commitment/1",...unsigned,
        controllerSignature:await web2Owner.signTypedData(installationPlanCommitmentTypedData(e.plan.profile,unsigned))};
      const redeemed = await oldClient.redeem(prepared, proof, installationCommitment);
      const registration = redeemed.operations.find(op => op.kind === "registration")?.transactionHash;
      assert(registration);
      await chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] }, [registration]);
      const funded = await oldClient.topup(prepared, proof, [{ recipient: controller, signature: proof }]);
      const topups = funded.operations.filter(op => op.kind === "topup").map(op => {
        assert(op.transactionHash);
        return op.transactionHash;
      });
      assert(topups.length > 0);
      await chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] }, topups);
      const {journal,save}=await createWeb2Journal(directory,policy,inputs.hostInstallationId,runtime.now);
      Object.assign(journal,{request:selected,plan:web2Wire(planDocument(plan)),deployment,prepared,
        controllerSignature:proof,recipientProofs:[{recipient:controller,signature:proof}],
        enrollment:await oldClient.status(prepared,proof),phase:"funded"});
      await save();
    }
    let dnsVerified = false;
    let speechVerified = false;
    const dnsAnswers = {
      txt: new Map<string, string[]>(),
      a: new Map<string, string[]>(),
    };
    const dnsError = (code: string) =>
      Object.assign(new Error(code), { code });
    const dnsResolver = {
      async resolveTxt(name: string) {
        const found = dnsAnswers.txt.get(name);
        if (!found) throw dnsError("ENODATA");
        return found.map((value) => [value]);
      },
      async resolve4(name: string) {
        const found = dnsAnswers.a.get(name);
        if (!found) throw dnsError("ENODATA");
        return found;
      },
      async resolve6() {
        throw dnsError("ENODATA");
      },
    };
    const start = async () => {
      if (options.productionEntry) {
        const current = await options.productionEntry.open({
          directory, deployment: inputs.deployment, configuration: inputs.configuration, transport, notice,
        });
        factory = current;
        const installation = inputs.installation;
        assert(installation, "production fixture requires an explicit installation port");
        const nonceDirectory = join(directory, "pairing-nonces");
        await mkdir(nonceDirectory, { mode: 0o700, recursive: true });
        const pairingSecret = randomBytes(32), code = pairingSecret.toString("base64url");
        const [frontPort, innerPort] = await availablePorts(2) as [number, number];
        paired = await startPairedOperator({
          installationId: inputs.hostInstallationId,
          frontPort, innerPort,
          pairingSecret, pairingNonceDirectory: nonceDirectory, setup: "linux-web2",
          assertHeld: () => current.binding.lease.assertHeld(),
          createRuntime: (authorization) => current.createWizard({
            directory, dist: resolve("apps/community-wizard/dist"), installation, authorization,
            serviceHomeMatched: options.serviceHomeMatched ?? true,
          }),
        });
        origin = paired.origin;
        const linked = await fetch(origin + "/pair", {
          method: "POST", redirect: "manual", headers: { origin },
          body: new URLSearchParams({ code }),
        });
        assert.equal(linked.status, 303);
        const cookie = linked.headers.get("set-cookie")?.split(";")[0];
        assert(cookie);
        sessionCookie = cookie;
        pairingSecret.fill(0);
      } else {
        assert(fixtureMedia);
        inputs.mediaStorage?.dispose();
        inputs.mediaStorage = await createCommunityMediaStorage({
          directory: join(directory, "media-vault"),
          lease: fixtureMedia.mediaLease,
          channel: fixtureMedia.mediaChannel,
          keyRef: "community-media",
          keyGeneration: 1,
          installationId: hostInstallationId,
          openRemovals: () => (options.returnedRoots ?? []).map((root) => "ipfs://" + root),
          send: filebaseTransport,
        });
        inputs.speechCredential?.dispose();
        inputs.speechCredential =
          options.speech === false
            ? undefined
            : await createCommunitySpeechCredential({
                directory: join(directory, "speech-vault"),
                lease: fixtureMedia.mediaLease,
                channel: fixtureMedia.mediaChannel,
                keyRef: "community-speech",
                keyGeneration: 1,
                installationId: hostInstallationId,
                send: elevenlabsTransport,
              });
        inputs.telegram =
          options.telegram === false
            ? undefined
            : await createWeb2TelegramSetup({
                directory: join(directory, "telegram-bot"),
                transport: telegramTransport,
              });
        inputs.dns = await createWeb2DnsSetup({
          directory: join(directory, "dns-journal"),
          resolver: dnsResolver,
          // TEST-NET-3 documentation range: a stand-in for the public address
          // the packaged deployment will supply, never a real host.
          serverIpv4: "203.0.113.10",
          ...(options.serverHostname ? { hostname: options.serverHostname } : {}),
        });
        setup = await createWeb2Setup(directory, inputs);
        server = createWizardServer(
          undefined,
          resolve("apps/community-wizard/dist"),
          { infisical: false, cloudflare: false },
          {
            web2: setup,
            async authorizeWeb2(req) {
              // A private test channel, not a claim about the Linux pairing issuer.
              if (req.headers.cookie !== "wizard_fixture=paired")
                throw new LinuxInputError(
                  "operator_pairing_required",
                  "Use the original paired runner.",
                );
            },
          },
        );
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        origin =
          "http://127.0.0.1:" + (server.address() as { port: number }).port;
      }
      origins.push(origin);
      if (!options.productionEntry && options.preVerifyDns !== false && !dnsVerified) {
        // Self-contained plain HTTP: raw() is declared later in fixture setup
        // order, so the pre-verification cannot use it. Same real server
        // surface, same cookie, origin and CSRF requirements.
        const act = async (action: string, payload: object) => {
          const stateResponse = await fetch(origin + "/api/web2/state", {
            headers: { cookie: sessionCookie },
          });
          const stateBody = (await stateResponse.json()) as { csrf: string };
          const response = await fetch(origin + "/api/web2/" + action, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: sessionCookie,
              origin,
              "x-wizard-token": stateBody.csrf,
            },
            body: JSON.stringify(payload),
          });
          if (response.status !== 200)
            throw Error("fixture " + action + " failed: " + response.status);
          return (await response.json()) as {
            view: {
              dns: {
                challenge: { txtName: string; value: string } | null;
                control: string;
              };
            };
          };
        };
        const selected = await act("dns-select", {
          name: communityName,
          hostname: communityHostname,
        });
        dnsAnswers.txt.set(selected.view.dns.challenge!.txtName, [
          selected.view.dns.challenge!.value,
        ]);
        const checked = await act("dns-check", {});
        if (checked.view.dns.control !== "verified")
          throw Error("fixture dns verification did not verify");
        dnsVerified = true;
      }
      const shouldPreVerifySpeech =
        options.preVerifySpeech ?? options.preVerifyDns !== false;
      if (
        !options.productionEntry &&
        options.speech !== false &&
        shouldPreVerifySpeech &&
        !speechVerified
      ) {
        const stateResponse = await fetch(origin + "/api/web2/state", {
          headers: { cookie: sessionCookie },
        });
        const stateBody = (await stateResponse.json()) as { csrf: string };
        const response = await fetch(origin + "/api/web2/speech-save", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: sessionCookie,
            origin,
            "x-wizard-token": stateBody.csrf,
          },
          body: JSON.stringify({
            apiKey: "sk_fixture_speech_preverified",
            requestId: "1".repeat(32),
            baseGeneration: null,
          }),
        });
        if (response.status !== 200)
          throw Error("fixture speech-save failed: " + response.status);
        const saved = (await response.json()) as {
          view: { speechCredential?: { state?: string } };
        };
        if (saved.view.speechCredential?.state !== "saved")
          throw Error("fixture speech verification did not save");
        speechVerified = true;
      }
      await recordNative("running");
    };
    await start();
    const raw = async (
      method: string,
      path: string,
      body?: unknown,
      overrides: {
        pair?: boolean;
        host?: string;
        origin?: string;
        csrf?: string;
      } = {},
    ) => {
      // Node fetch rewrites Host to the URL host. node:http sends the requested
      // wire header, so the negative Host case reaches the actual server guard.
      return new Promise<{ status: number; body: Record<string, unknown> }>(
        (resolve, reject) => {
          const request = httpRequest(
            origin + path,
            {
              method,
              // Simulate a separate operator. Never reuse a fixture socket
              // that could have closed while the browser was running.
              agent: false,
              headers: {
                "content-type": "application/json",
                ...(overrides.pair === false
                  ? {}
                  : { cookie: sessionCookie }),
                ...(method === "POST"
                  ? {
                      origin: overrides.origin ?? origin,
                      "x-wizard-token": overrides.csrf ?? csrf,
                    }
                  : {}),
                host: overrides.host ?? new URL(origin).host,
              },
            },
            (response) => {
              const chunks: Buffer[] = [];
              let size = 0;
              response.on("data", (value: Buffer) => {
                size += value.length;
                if (size > 262144)
                  request.destroy(Error("fixture response bound"));
                else chunks.push(value);
              });
              response.on("error", (error) => {
                clearTimeout(deadline);
                reject(error);
              });
              response.on("end", () => {
                clearTimeout(deadline);
                try {
                  resolve({
                    status: response.statusCode!,
                    body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                  });
                } catch (error) {
                  reject(error);
                }
              });
            },
          );
          const deadline = setTimeout(
            () => request.destroy(Error("fixture HTTP deadline")),
            10000,
          );
          request.on("error", (error) => {
            clearTimeout(deadline);
            reject(error);
          });
          request.end(body === undefined ? undefined : JSON.stringify(body));
        },
      );
    };
    const state = async () => {
      const r = await raw("GET", "/api/web2/state");
      assert.equal(r.status, 200, JSON.stringify(r.body));
      csrf = r.body.csrf as string;
      return r.body.view as unknown as Web2WizardView;
    };
    const post = async (action: string, input: unknown, revision?: number) => {
      const current = await state();
      return raw("POST", "/api/web2/" + action, {
        ...(input as object),
        revision: revision ?? current.revision,
      });
    };
    const send = async (action: string, input: unknown) => {
      const r = await post(action, input);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.view as unknown as Web2ActionView;
    };
    const sign = async (typed: unknown, actor = controller) =>
      (actor.toLowerCase() === web2Publisher.address.toLowerCase()
        ? web2Publisher
        : web2Owner
      ).signTypedData(typed as ReturnType<typeof enrollmentTypedData>);
    const install = async () => {
      let view = await send("installation-prepare", {});
      const plan = view.installPlan;
      assert(plan);
      assert(view.installationChallenge);
      view = await send("install", {
        planId: plan.planId,
        planDigest: plan.planDigest,
        approved: true,
        installationSignature: await sign(view.installationChallenge),
      });
      assert.equal(view.observation?.state, "running");
      return view;
    };
    const stopServer = async () => {
      await setup?.settled();
      await stopPaired();
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server!.close((e) => (e ? reject(e) : resolve())),
        );
      }
    };
    let miningPaused = options.holdRegistration;
    if (miningPaused) await chain.rpc("evm_setAutomine", [false]);
    return {
      get origin() {
        return origin;
      },
      directory,
      installationAttempts:()=>installationAttempts,
      hostedCalls:()=>hostedCalls,
      refuseHostedStatus:()=>{refuseHostedStatus=true;},
      /** Removes the registrar's key, as disarming does, and returns it. */
      closeRegistrar:()=>{registrarClosed=true;},
      openRegistrar:()=>{registrarClosed=false;},
      /** Wraps each request to the hosted service; `forward` delivers it. */
      interceptHosted:(hook: typeof interceptHosted)=>{interceptHosted=hook;},
      reportInstallationUnavailable:(value:boolean)=>{scriptedStatusUnavailable=value;},
      /** The next apply and the following `reads` status reads report starting. */
      startSlowly:(reads:number)=>{scriptedStartingReads=reads;},
      /** The next successful apply takes effect, then its reply is lost. */
      loseNextApplyReply:()=>{scriptedLoseApplyReply=true;},
      /** The next apply times out waiting for upstream readiness before ingress starts, leaving status unavailable until a later apply finishes. */
      timeoutNextApply:(shape:"abort-timeout"|"timeout"="abort-timeout")=>{scriptedTimeoutNextApply=shape;},
      applies:()=>scriptedApplies,
      retireScriptedInstallation:()=>{scriptedRetired=true;},
      changeScriptedSuccessor:(value: typeof scriptedSuccessorDrift)=>{scriptedSuccessorDrift=value;},
      setInstallationTime(time: bigint | undefined) { fixedInstallationTime = time; },
      async advanceChainClock(timestamp: number) {
        // Only the first block is pinned. Anvil can cross a wall-clock second
        // while mining confirmations, so shift the host clock without freezing it.
        clockOffsetSeconds = timestamp - runtime.now();
        await chain.rpc("evm_setNextBlockTimestamp", [timestamp]);
        await chain.rpc("anvil_mine", ["0x40", "0x0"]);
        const safe = await client.getBlock({ blockTag: "safe" });
        return { safeTime: safe.timestamp, now: scriptedChain.now() };
      },
      nominatedOwner:web2Other.address.toLowerCase(),
      signingJournal:join(directory,"web2-signing-sidecar.json"),
      loseAttachmentReply:(outcome:"before"|"after"="after")=>signing!.loseAttachmentReply(outcome),
      waitForGrantExpiry:()=>signing!.waitForGrantExpiry(),
      attachmentEffects:()=>signing!.attachmentEffects(),
      attachmentUnknown:(value:boolean)=>signing!.attachmentUnknown(value),
      custodyUnavailable:()=>signing!.custodyUnavailable(),
      changeGrantSelection:(kind:"publisher")=>signing!.changeGrantSelection(kind),
      journal: join(directory, "web2-wizard-original.json"),
      dnsAnswers,
      prepareInput,
      communityName,
      communityHostname,
      raw,
      state,
      post,
      send,
      sign,
      install,
      prepare: () => send("prepare", prepareInput),
      prepareResponse: () => post("prepare", prepareInput),
      dropRedeemReply: () => {
        dropRedeem = true;
      },
      /** The next `times` redeem requests are lost before reaching the service. */
      loseRedeemBeforeDelivery: (times = 1) => {
        redeemLostBeforeDelivery = times;
      },
      /** Redeem requests the hosted service actually received. */
      redeemDeliveries: () => redeemDeliveries,
      /** The funding service runs for real; its acknowledgement to the runner is lost. */
      dropTopupReply: () => {
        dropTopup = true;
      },
      dropPrepareReply: () => {
        dropPrepare = true;
      },
      changePrepareReply: () => {
        changePrepare = true;
      },
      holdNextStatus() {
        let enter!: () => void, resolve!: () => void;
        const entered = new Promise<void>((done) => {
            enter = done;
          }),
          wait = new Promise<void>((done) => {
            resolve = done;
          });
        const release = () => {
          statusReleases.delete(release);
          resolve();
        };
        statusReleases.add(release);
        nextStatusGate = { enter, wait };
        return { entered, release };
      },
      broadcasts: () => chain.effects.broadcasts - before,
      /** The next transaction is accepted but never reaches the chain. */
      dropNextBroadcast: () => chain.dropNextBroadcast(),
      holdSafe: chain.holdSafe,
      releaseSafe: chain.releaseSafe,
      fork: async () => {
        const snapshot = await chain.rpc("evm_snapshot");
        return async () => assert.equal(await chain.rpc("evm_revert", [snapshot]), true);
      },
      registrationLedger: () => db.prepare("SELECT state, tx_hash FROM hosted_operations WHERE kind='registration'")
        .first<{state: string; tx_hash: string}>(),
      preparationOriginal: () => db.prepare("SELECT id,request_hash,body FROM hosted_preparations").first<{
        id: string; request_hash: string; body: string;
      }>(),
      preparationCount: async () =>
        (await db
          .prepare("SELECT COUNT(*) AS n FROM hosted_preparations")
          .first<{ n: number }>())!.n,
      mine: async () => {
        if (miningPaused) {
          await chain.rpc("evm_setAutomine", [true]);
          miningPaused = false;
        }
        return chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
      },
      recipientProofs: async (view: Web2WizardView) =>
        Promise.all(
          view.recipients.map(async (r) => ({
            recipient: r.address,
            signature: await sign(view.challenge, r.address),
          })),
        ),
      /** `whileStopped` runs between the old process state and the new one. */
      async restart(whileStopped?: () => Promise<void>) {
        await stopServer();
        await whileStopped?.();
        await start();
      },
      async artifact(label: string, view: Web2WizardView, details?: unknown) {
        const operations = view.enrollment
          ? await allOperations(db, view.enrollment.enrollmentId)
          : [];
        const original = JSON.parse(
          await readFile(join(directory, "web2-wizard-original.json"), "utf8"),
        );
        await mkdir(".local/web2-owner-signing-implementation/completion/hosted-wizard/evidence", { recursive: true });
        const artifactPath = `.local/web2-owner-signing-implementation/completion/hosted-wizard/evidence/${label}-${Date.now()}.json`;
        await writeFile(
          artifactPath,
          JSON.stringify(
            {
              schema: "pirate.web2-wizard-evidence/1",
              scope:
                "Actual Wizard HTTP, hosted handlers, D1 and disposable 6343 RPC; fixture paired/wallet/content transport; no installed Linux claim",
              view,
              sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], {
                encoding: "utf8",
              }).trim(),
              sourceTreeDirty: Boolean(
                execFileSync(
                  "git",
                  ["status", "--porcelain", "--untracked-files=no"],
                  { encoding: "utf8" },
                ).trim(),
              ),
              requestDigest:hashJson(original.request),
              configurationDigest:hashJson(original.plan.config),
              ...(await readFile(join(directory,"web2-signing-sidecar.json"),"utf8").then(raw=>{
                const sidecar=JSON.parse(raw);return {authorizationDigest:sidecar.accepted ? hashJson(sidecar.accepted) : null,
                  grantDigest:sidecar.selection.grant.sha256,selectionDigest:sidecar.selection.selectionDigest,attachmentDigest:sidecar.attachment?.digest ?? null};
              },()=>({}))),
              plan: original.plan,
              policy: policyDocument(policy),
              broadcasts: chain.effects.broadcasts - before,
              attachmentEffects: signing!.attachmentEffects(),
              ...(details === undefined ? {} : { details }),
              operations: operations.map((o) => ({
                kind: o.kind,
                transactionHash: o.tx_hash,
                // Only consumed disposable-fixture originals are exportable.
                // The product's public status never returns signed raw bytes.

                receipt: o.receipt ? JSON.parse(o.receipt) : null,
              })),
            },
            null,
            2,
          ),
        );
        return artifactPath;
      },
      filebase,
      elevenlabs,
      telegram,
      telegramDirectory: join(directory, "telegram-bot"),
      async close() {
        for (const release of statusReleases) release();
        inputs.mediaStorage?.dispose();
        inputs.speechCredential?.dispose();
        const results = await Promise.allSettled([
          stopServer(),
          mf.dispose(),
          closeChain(),
          fixtureMediaClose?.(),
        ]);
        const failures = results.filter((r) => r.status === "rejected");
        await recordNative(failures.length ? "cleanup-uncertain" : "closed");
        if (!failures.length) await rm(directory, { recursive: true });
        else
          throw new AggregateError(
            failures,
            "Wizard fixture cleanup retained private state",
          );
      },
    };
  } catch (error) {
    server?.closeAllConnections();
    server?.close();
    const results = await Promise.allSettled([stopPaired(), mf.dispose(), closeChain(), fixtureMediaClose?.()]);
    await recordNative(
      results.every((r) => r.status === "fulfilled")
        ? "closed"
        : "cleanup-uncertain",
    ).catch(() => {});
    if (results.every((r) => r.status === "fulfilled")) await rm(directory, { recursive: true });
    throw error;
  }
}
