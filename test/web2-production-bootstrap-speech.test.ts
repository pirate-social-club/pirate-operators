import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AUTHORITATIVE_ANSWER, decode, encode, type Answer } from "@dnsquery/dns-packet";
import { privateKeyToAccount } from "viem/accounts";
import {
  createProductionWeb2BootstrapInputs,
  validateProductionWeb2BootstrapConfiguration,
} from "../deploy/linux/web2-production-bootstrap.ts";
import { resolveWeb2BootstrapSpeechDecision } from "../deploy/linux/web2-production-speech.ts";
import { openCommunitySpeechVault } from "../deploy/linux/community-speech-bootstrap.ts";
import { acquireWeb2BootstrapControl } from "../deploy/linux/web2-service-lease.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
} from "../deploy/linux/managed-key-channel.ts";
import { acquireOperation, privateFile, processIdentity } from "../deploy/linux/backend-state.ts";
import { signRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { policyDocument, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { elevenLabsAccepts } from "./fixtures/elevenlabs.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";

const sha256Hex = (body: string) => createHash("sha256").update(body).digest("hex");

async function inertFile(dir: string, name: string, body = name) {
  const path = join(dir, name);
  await writeFile(path, body, { mode: 0o600 });
  return { path, sha256: sha256Hex(body) };
}

async function buildCompleteSongsOnlyPolicy(input: {
  dir: string;
  installationId: string;
  origin: string;
  artifactDigest: string;
  sourceDigest: string;
  publisherCustody: { keyReference: string; generation: number; publisher: string };
}): Promise<Web2RuntimeBindingPolicy> {
  const upstreamCa = await inertFile(input.dir, "upstream-ca.pem");
  const ingressBin = await inertFile(input.dir, "caddy");
  const readbackKey = await inertFile(input.dir, "readback.key");
  const durableScope = sha256Hex("durable:" + input.installationId);
  const now = Math.floor(Date.now() / 1000);
  return {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: input.artifactDigest,
    bootstrapSourceDigest: input.sourceDigest,
    installationId: input.installationId,
    generation: 1,
    issuedAt: now - 60,
    expiresAt: now + 86_400,
    origin: input.origin,
    hostFingerprint: sha256Hex("host:" + input.installationId),
    publisherCustody: input.publisherCustody,
    currentAdmissionFile: join(input.dir, "admission.json"),
    bindingDirectory: input.dir,
    nativeRuntimeDirectory: join(input.dir, "runtime"),
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin: input.origin,
      upstream: "https://127.0.0.1:18443",
      upstreamServerName: new URL(input.origin).hostname,
      upstreamCaFile: upstreamCa.path,
      upstreamCaSha256: upstreamCa.sha256,
      executable: ingressBin.path,
      executableSha256: ingressBin.sha256,
      configurationFile: join(input.dir, "caddy.conf"),
      dataDirectory: join(input.dir, "ingress-data"),
      httpPort: 80,
      httpsPort: 443,
      tls: { kind: "public-acme", directory: "https://acme.example/directory" },
    },
    graph: {
      installationId: input.installationId,
      releaseRoot: input.dir,
      durableScope,
      requiredRoles: ["application", "media"],
      stateRoots: {
        configuration: input.dir,
        database: join(input.dir, "db"),
        media: join(input.dir, "media"),
        scheduler: join(input.dir, "scheduler"),
      },
      socket: join(input.dir, "runtime", "control.sock"),
      actors: [],
      tls: {
        certificateFile: join(input.dir, "server.crt"),
        keyFile: join(input.dir, "server.key"),
      },
      readbackKeyFile: readbackKey.path,
      probePlanFile: join(input.dir, "probe-plan.json"),
      secretBindings: [],
      applicationBindings: [],
      allowedOrigins: [input.origin],
      queueConfiguration: {
        name: "community-jobs",
        version: 1,
        scope: durableScope,
        batchSize: 10,
        defaultDelaySeconds: 0,
        leaseMs: 30_000,
        maxAttempts: 5,
        maxBytes: 16_777_216,
        maxEntries: 1000,
        retryDelaySeconds: 1,
      },
      maintenanceConfiguration: {
        name: "community-maintenance",
        version: 1,
        scope: durableScope,
        intervalSeconds: 60,
        leaseMs: 30_000,
        retryDelaySeconds: 5,
      },
    } as unknown as Web2RuntimeBindingPolicy["graph"],
    target: {
      installationId: input.installationId,
      maintenanceDirectory: join(input.dir, "maintenance"),
    } as unknown as Web2RuntimeBindingPolicy["target"],
  };
}

function sampleLearningSelection(study: boolean, karaoke: boolean) {
  return {
    study,
    karaoke,
    contract: "0x1111111111111111111111111111111111111111" as const,
    releaseHash: hashText("study-release"),
    speechAdmission: {
      keyGeneration: "1",
      dailyUnits: 100,
      websiteStudyReservedUnits: 60,
      telegramTrialUnits: 20,
      perAccountDailyUnits: 10,
    },
    speechBudget: { service: "operator", className: "SpeechBudget" },
    karaokeOperator: {
      service: "operator",
      address: "0x2222222222222222222222222222222222222222" as const,
      communityAddress: "0x3333333333333333333333333333333333333333" as const,
      paymentChainId: 6343,
      signatureChainId: 6343,
      paymentToken: "0x4444444444444444444444444444444444444444" as const,
      rpcUrl: "https://rpc.example",
      signerKeyFile: "/var/lib/pirate/publisher.hex",
      quoteValidFrom: 1000,
      quoteValidUntil: 2000,
    },
  };
}

test("resolveWeb2BootstrapSpeechDecision classifies songs-only, speech-requiring, contradictory, and incomplete policies", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "speech-decision-"));
  const base = await buildCompleteSongsOnlyPolicy({
    dir,
    installationId: "inst-decision-1",
    origin: "https://songs.example",
    artifactDigest: hashText("artifact"),
    sourceDigest: hashText("source"),
    publisherCustody: {
      keyReference: "publisher",
      generation: 1,
      publisher: "0x5555555555555555555555555555555555555555",
    },
  });

  // 1. Confirmed songs-only policy -> speech not required.
  assert.deepEqual(resolveWeb2BootstrapSpeechDecision(base), {
    required: false,
    reason: "confirmed_no_speech_policy",
  });

  // 2. Explicitly disabled Telegram or direct-endpoint Telegram -> speech not required.
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      telegram: { schema: "pirate.web2-telegram-policy/1", enabled: false },
    }),
    { required: false, reason: "confirmed_no_speech_policy" },
  );
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      telegram: {
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        mode: "static",
        stateRoot: join(dir, "telegram"),
        botId: "123456789",
        generation: 1,
        botTokenFile: join(dir, "bot.token"),
        webhookSecretFile: join(dir, "webhook.secret"),
        speech: {
          mode: "direct-endpoint",
          apiKeyFile: join(dir, "direct-speech.key"),
        },
      },
    }),
    { required: false, reason: "confirmed_no_speech_policy" },
  );

  // 3. Telegram wizard-managed (default community-speech-service) -> speech required.
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      telegram: {
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        mode: "wizard-managed",
        stateRoot: join(dir, "telegram"),
      },
    }),
    { required: true, reason: "telegram_community_speech" },
  );

  // 4. Study / Karaoke template and static privatePractice -> speech required.
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      privatePracticeTemplate: {
        schema: "pirate.web2-private-practice-policy/1",
        learning: sampleLearningSelection(true, false),
      },
    }),
    { required: true, reason: "private_practice_template_learning" },
  );
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      privatePracticeTemplate: {
        schema: "pirate.web2-private-practice-policy/1",
        learning: sampleLearningSelection(false, true),
      },
    }),
    { required: true, reason: "private_practice_template_learning" },
  );
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      privatePractice: {
        schema: "pirate.web2-private-practice-policy/1",
        learning: sampleLearningSelection(true, true),
      },
    }),
    { required: true, reason: "private_practice_learning" },
  );

  // 5. Dance-only template still requires speech to stay aligned with Wizard activation gating.
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      privatePracticeTemplate: {
        schema: "pirate.web2-private-practice-policy/1",
      },
    }),
    { required: true, reason: "private_practice_template_activation" },
  );

  // 6. Contradictory policies fail safely by throwing.
  assert.throws(
    () =>
      resolveWeb2BootstrapSpeechDecision({
        ...base,
        speechDailyUnits: 200,
      }),
    /web2_speech_units_invalid/,
  );
  assert.throws(
    () =>
      resolveWeb2BootstrapSpeechDecision({
        ...base,
        graph: {
          ...base.graph,
          speechDailyUnits: 200,
        } as unknown as Web2RuntimeBindingPolicy["graph"],
      }),
    /web2_speech_units_direct_binding/,
  );
  assert.throws(
    () =>
      resolveWeb2BootstrapSpeechDecision({
        ...base,
        privatePractice: {
          schema: "pirate.web2-private-practice-policy/1",
          learning: sampleLearningSelection(true, false),
        },
        privatePracticeTemplate: {
          schema: "pirate.web2-private-practice-policy/1",
          learning: sampleLearningSelection(true, false),
        },
      }),
    /web2_private_practice_template_conflict/,
  );
  assert.throws(
    () =>
      resolveWeb2BootstrapSpeechDecision({
        ...base,
        privatePracticeTemplate: {
          schema: "pirate.web2-private-practice-policy/1",
          learning: sampleLearningSelection(false, false),
        },
      }),
    /web2_learning_activity_required/,
  );

  // 7. Direct speech or Telegram graph bindings/roles fail closed.
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      graph: {
        ...base.graph,
        applicationBindings: [{ name: "COMMUNITY_SPEECH_SERVICE", text: "1" }],
      },
    }),
    { required: true, reason: "direct_graph_speech_binding" },
  );
  assert.deepEqual(
    resolveWeb2BootstrapSpeechDecision({
      ...base,
      graph: {
        ...base.graph,
        requiredRoles: ["application", "media", "operator"],
      },
    }),
    { required: true, reason: "direct_graph_speech_role" },
  );

  // 8. Incomplete / legacy signed policy fails closed and identifies exact missing authority.
  const incomplete = structuredClone(base) as unknown as Record<string, unknown>;
  delete incomplete.issuedAt;
  delete incomplete.expiresAt;
  delete incomplete.hostFingerprint;
  delete (incomplete.graph as Record<string, unknown>).requiredRoles;
  const legacyDecision = resolveWeb2BootstrapSpeechDecision(
    incomplete as unknown as Web2RuntimeBindingPolicy,
  );
  assert.equal(legacyDecision.required, true);
  assert.equal(legacyDecision.reason, "incomplete_signed_policy_authority");
  assert.deepEqual(legacyDecision.missingAuthority, [
    "validityWindow",
    "hostFingerprint",
    "graph.requiredRoles",
  ]);
  t.diagnostic("Verified speech decision matrix");
});

async function startWizardHttp(
  factory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>>,
  wizardDir: string,
  distDir: string,
) {
  const runtime = await factory.createWizard({
    directory: wizardDir,
    dist: distDir,
    serviceHomeMatched: true,
    installation: {
      stateWriterConflicts: async () => [],
    } as never,
    authorization: {
      authorize: async () => {},
    },
  });
  await new Promise<void>((resolve, reject) => {
    runtime.server.once("error", reject);
    runtime.server.listen(0, "127.0.0.1", () => {
      runtime.server.removeListener("error", reject);
      resolve();
    });
  });
  const addr = runtime.server.address();
  assert(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  let csrf = "";
  let revision = 0;
  return {
    baseUrl,
    async state() {
      const res = await fetch(`${baseUrl}/api/web2/state`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { csrf: string; view: Record<string, any> };
      csrf = body.csrf;
      revision = body.view.revision;
      return body.view;
    },
    async post(action: string, body: Record<string, unknown>) {
      if (!csrf) await this.state();
      const res = await fetch(`${baseUrl}/api/web2/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          "x-wizard-token": csrf,
        },
        body: JSON.stringify({ revision, ...body }),
      });
      const json = (await res.json()) as Record<string, any>;
      if (typeof json.view?.revision === "number") revision = json.view.revision;
      return { status: res.status, body: (json.view ?? json) as Record<string, any> };
    },
    async close() {
      await runtime.close();
    },
  };
}

test("real production bootstrap + Wizard: songs-only skips speech across setup and resume, speech-required enforces it, legacy fails closed, and existing saved vault is preserved", async (t) => {
  const work = await mkdtemp(join("/tmp", "bootstrap-speech-e2e-"));
  const installationId = "inst-speech-e2e-1";
  const hostname = "songs-only.example";
  const origin = "https://" + hostname;
  const ipv4 = "203.0.113.10";
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";

  const dnsSocket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  dnsSocket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    dnsSocket.send(
      encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }),
      peer.port,
      peer.address,
    );
  });
  dnsSocket.bind(0, "127.0.0.1");
  await once(dnsSocket, "listening");
  t.after(() => new Promise<void>((done) => dnsSocket.close(done)));
  resolver.setServers(["127.0.0.1:" + dnsSocket.address().port]);

  // Real Ed25519 trust + managed key agent with media, speech, and publisher keys.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: sha256Hex(publicKey.export({ format: "der", type: "spki" }).toString("base64")),
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const keyDir = join(work, "keys");
  const agentDir = join(work, "agent");
  const leaseDir = join(work, "agent-lease");
  const distDir = join(work, "dist");
  await mkdir(keyDir, { mode: 0o700 });
  await mkdir(agentDir, { mode: 0o700 });
  await mkdir(leaseDir, { mode: 0o700 });
  await mkdir(distDir, { mode: 0o700 });
  await writeFile(join(distDir, "index.html"), "<!doctype html><title>Wizard</title>", { mode: 0o600 });

  const authKey = randomBytes(32);
  const authKeyFile = join(keyDir, "channel.bin");
  await writeFile(authKeyFile, authKey, { mode: 0o600 });
  const signingKeyFile = join(keyDir, "issuer.der");
  await writeFile(signingKeyFile, pkcs8, { mode: 0o600 });
  const mediaKeyFile = join(keyDir, "media.bin");
  const speechKeyFile = join(keyDir, "speech.bin");
  const publisherKeyFile = join(keyDir, "publisher.bin");
  const publisherPrivKey = ("0x" + randomBytes(32).toString("hex")) as `0x${string}`;
  const publisherAccount = privateKeyToAccount(publisherPrivKey);
  const controllerAccount = privateKeyToAccount(("0x" + randomBytes(32).toString("hex")) as `0x${string}`);
  await writeFile(mediaKeyFile, randomBytes(32), { mode: 0o600 });
  await writeFile(speechKeyFile, randomBytes(32), { mode: 0o600 });
  await writeFile(publisherKeyFile, Buffer.from(publisherPrivKey.slice(2), "hex"), { mode: 0o600 });

  const self = await processIdentity(process.pid);
  assert(self);
  const agentLease = await acquireOperation(
    leaseDir,
    "agent-op-1",
    installationId,
    { purpose: "agent" },
    self.pidNamespace,
  );
  const agentSocket = join(agentDir, "agent.sock");
  const agent = await startManagedKeyAgent({
    socket: agentSocket,
    directory: agentDir,
    installationId,
    authenticationKey: authKey,
    lease: agentLease,
    keys: [
      { ref: "community-media", generation: 1, path: mediaKeyFile, bytes: 32 },
      { ref: "community-speech", generation: 1, path: speechKeyFile, bytes: 32 },
      { ref: "community-publisher", generation: 1, path: publisherKeyFile, bytes: 32 },
    ],
    signingKeyFile,
    trust,
    permittedProfileDigests: new Set(),
    capturedRoots: [],
  });
  t.after(async () => {
    await agent.close();
    await rm(work, { recursive: true, force: true });
  });

  const token = randomBytes(32).toString("hex");
  const added: string[] = [];
  const contents = new Map<string, Uint8Array>();
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/ipfs/")) {
      const cid = url.pathname.slice("/ipfs/".length);
      const bytes = contents.get(cid);
      return bytes ? new Response(new Uint8Array(bytes), { status: 200 }) : new Response("missing", { status: 404 });
    }
    assert.equal(url.origin, "https://rpc.filebase.io");
    assert.equal(request.headers.get("authorization"), "Bearer " + token);
    if (url.pathname === "/api/v0/pin/ls") return filebasePinLs(url, added);
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  const hostedPolicy: HostedPolicy = {
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "host-speech-proof",
    serviceOrigin: "https://hosted.example",
    deployment: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x1111111111111111111111111111111111111111",
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "a".repeat(40),
      deploymentBlock: 1n,
    },
    registrar: "0x2222222222222222222222222222222222222222",
    funder: "0x3333333333333333333333333333333333333333",
    registrarRevision: "1",
    noticeSha256: hashText("host speech bootstrap proof"),
    inviteMaxSeconds: 3600,
    challengeSeconds: 1800,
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
    controllerInitialWei: "0",
    publisherInitialWei: "0",
  };

  const artifactDigest = hashText("disposable bootstrap artifact reference");
  const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
  const publisherCustody = {
    keyReference: "community-publisher",
    generation: 1,
    publisher: publisherAccount.address.toLowerCase(),
  };

  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("recognition-ns"),
    origin: "https://recognition.example",
    signer: "0x6666666666666666666666666666666666666666" as const,
    providerBindingSha256: hashText("recognition-provider"),
  };
  const wizardShared = {
    policy: policyDocument(hostedPolicy),
    notice: "host speech bootstrap proof",
    controller: controllerAccount.address.toLowerCase() as `0x${string}`,
    configuration: {
      operatorPayments: "0x0000000000000000000000000000000000000000" as const,
      signingKeyId: "signing-key-1",
      policies: {
        admission: {
          version: CATALOG_OWNER_POLICY_VERSION,
          sha256: CATALOG_OWNER_POLICY_HASH,
        },
        moderationSigner: "0x4444444444444444444444444444444444444444" as const,
        recognition: { ...recognitionBody, sha256: hashJson(recognitionBody) },
      },
    },
    deployment: {
      postingPeriod: "weekly-v1",
      rpcUrl: "http://127.0.0.1:1",
      ipfsGateways: ["https://gateway.pinata.cloud"],
      managedOrigin: "https://managed.example",
      posts: {
        address: "0x5555555555555555555555555555555555555555" as const,
        runtimeCodeHash: hashText("posts-code"),
        deploymentBlock: "1",
      },
      freshness: { maxSafeBlockAgeSeconds: "600" },
    },
  };

  const makeBackendConfig = async (
    label: string,
    bindingPolicyBody: Web2RuntimeBindingPolicy,
  ) => {
    const dir = join(work, label);
    const controlDir = join(dir, "control");
    const wizardDir = join(dir, "wizard");
    await mkdir(controlDir, { recursive: true, mode: 0o700 });
    await mkdir(wizardDir, { recursive: true, mode: 0o700 });
    const rawConfig = {
      schema: "pirate.production-web2-bootstrap/1",
      installationId,
      controlDirectory: controlDir,
      trust,
      bootstrap: signRecord(
        {
          schema: "pirate.linux-web2-bootstrap-release/1",
          artifactDigest,
          sourceDigest,
        },
        trust,
        pkcs8,
      ),
      bindingPolicy: signRecord(bindingPolicyBody, trust, pkcs8),
      keyAuthenticationFile: authKeyFile,
      keyAgent: { socket: agentSocket, web2SigningDirectory: join(dir, "signing") },
      managedInputsFile: join(dir, "managed-inputs.json"),
      managedInputsTrust: trust,
      rpcTransportUrl: "http://127.0.0.1:1",
      signingOrigin: "https://signing.example",
      wizardDirectory: wizardDir,
      media: { keyRef: "community-media", keyGeneration: 1 },
      // Internal vault keyRef is always provisioned on hosts; it must NOT imply speechRequired.
      speech: { keyRef: "community-speech", keyGeneration: 1 },
      dns: { serverIpv4: ipv4 },
      canonicalIngress: { port: 443, caFile: join(dir, "unused-ca.pem") },
      wizard: wizardShared,
    };
    const configPath = join(dir, "backend.json");
    await writeFile(configPath, canonical(rawConfig), { mode: 0o600, flag: "wx" });
    return { dir, controlDir, wizardDir, configPath, rawConfig };
  };

  const prepareBody = {
    controller: controllerAccount.address,
    publisher: publisherAccount.address,
    noticeAccepted: true,
  };

  // --- Mode A: Confirmed songs-only host + restart/resume + zero speech calls ---
  const songsDir = join(work, "songs-policy");
  await mkdir(songsDir, { mode: 0o700 });
  const songsPolicy = await buildCompleteSongsOnlyPolicy({
    dir: songsDir,
    installationId,
    origin,
    artifactDigest,
    sourceDigest,
    publisherCustody,
  });
  const songsCfg = await makeBackendConfig("songs-only", songsPolicy);
  const validatedSongs = await validateProductionWeb2BootstrapConfiguration(songsCfg.rawConfig);
  assert.equal(validatedSongs.speechRequired, false);
  assert.deepEqual(validatedSongs.speechDecision, {
    required: false,
    reason: "confirmed_no_speech_policy",
  });

  let speechCalls = 0;
  let hostedPrepareCalls = 0;
  const openSongsFactory = () =>
    createProductionWeb2BootstrapInputs(songsCfg.configPath, {
      dnsResolver: resolver,
      pinTransport,
      contentTransport: pinTransport,
      speechTransport: async () => {
        speechCalls++;
        throw new Error("songs_only_must_not_call_speech_provider");
      },
      hostedTransport: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.includes("prepare")) {
          hostedPrepareCalls++;
          return Response.json({ error: "hosted_stub_reached" }, { status: 503 });
        }
        return Response.json({ ok: true }, { status: 200 });
      },
    });

  let factory = await openSongsFactory();
  assert.equal(factory.communitySpeech, undefined);
  let wiz = await startWizardHttp(factory, songsCfg.wizardDir, distDir);
  try {
    const initial = await wiz.state();
    assert.equal(initial.speechRequired, false);
    assert.equal(initial.speechCredential, null);
    assert.equal(existsSync(join(songsCfg.wizardDir, "community-speech-vault")), false);

    const speechRefused = await wiz.post("speech-save", {
      requestId: randomBytes(16).toString("hex"),
      apiKey: "sk_should_not_run",
      baseGeneration: null,
    });
    assert.equal(speechRefused.status, 503);
    assert.equal(speechRefused.body.code, "speech_credential_unavailable");

    const selected = await wiz.post("dns-select", { name: "Songs Only Community", hostname });
    assert.equal(selected.status, 200);
    txtValue = selected.body.dns?.challenge?.value ?? "";
    const checked = await wiz.post("dns-check", {});
    assert.equal(checked.status, 200);
    assert.equal(checked.body.dns?.control, "verified");

    const stored = await wiz.post("storage-save", {
      requestId: randomBytes(16).toString("hex"),
      token,
      baseGeneration: null,
    });
    assert.equal(stored.status, 200);
    assert.equal(stored.body.mediaStorage?.state, "saved");
    // With storage saved on a confirmed songs-only host, approvalBlock is cleared without speech!
    assert.equal(stored.body.approvalBlock, undefined);

    // Prepare passes all local DNS, storage, and speech gates and reaches hostedTransport.
    const prep = await wiz.post("prepare", prepareBody);
    assert.equal(
      hostedPrepareCalls,
      1,
      `songs-only prepare must pass speech gate and reach enrollment service (got ${prep.status} ${JSON.stringify(prep.body)})`,
    );
    assert.notEqual(prep.body.code, "web2_speech_credential_required");
    assert.notEqual(prep.body.code, "web2_speech_check_required");
    assert.equal(speechCalls, 0);
  } finally {
    await wiz.close();
    await factory.closeControl();
  }

  // Resume on the same songs-only host: state, DNS, storage, speechRequired=false, and absent vault persist.
  factory = await openSongsFactory();
  assert.equal(factory.communitySpeech, undefined);
  wiz = await startWizardHttp(factory, songsCfg.wizardDir, distDir);
  try {
    const resumed = await wiz.state();
    assert.equal(resumed.speechRequired, false);
    assert.equal(resumed.speechCredential, null);
    assert.equal(resumed.dns?.control, "verified");
    assert.equal(resumed.mediaStorage?.state, "saved");
    assert.equal(resumed.approvalBlock, undefined);
    assert.equal(existsSync(join(songsCfg.wizardDir, "community-speech-vault")), false);
    assert.equal(speechCalls, 0);
  } finally {
    await wiz.close();
    await factory.closeControl();
  }

  // --- Mode A2: Pre-existing saved speech vault on a songs-only host is preserved ---
  const savedKey = "sk_fixture_existing_saved_" + randomBytes(6).toString("hex");
  const leaseControl = await acquireWeb2BootstrapControl(
    songsCfg.controlDir,
    installationId,
    songsPolicy.target.maintenanceDirectory,
  );
  const authFd = await privateFile(authKeyFile, 32);
  const authBytes = await authFd.readFile();
  await authFd.close();
  const keyClient = await createManagedKeyClient({
    socket: agentSocket,
    installationId,
    authenticationKey: authBytes,
    lease: leaseControl.lease,
    web2SigningDirectory: join(songsCfg.dir, "signing"),
  });
  authBytes.fill(0);
  try {
    const vault = await openCommunitySpeechVault({
      stateRoot: songsCfg.wizardDir,
      lease: leaseControl.lease,
      channel: keyClient,
      keyRef: "community-speech",
      keyGeneration: 1,
      installationId,
      send: async (request: Request) =>
        request.headers.get("xi-api-key") === savedKey
          ? elevenLabsAccepts(request)
          : new Response("refused", { status: 401 }),
    });
    const outcome = await vault.checkAndSave({
      requestId: randomBytes(16).toString("hex"),
      apiKey: savedKey,
      baseGeneration: null,
    });
    assert.equal(outcome.state, "saved");
  } finally {
    keyClient.dispose();
    await leaseControl.closeControl();
  }

  factory = await openSongsFactory();
  assert.equal(factory.communitySpeech, undefined);
  wiz = await startWizardHttp(factory, songsCfg.wizardDir, distDir);
  try {
    const preserved = await wiz.state();
    assert.equal(preserved.speechRequired, false);
    assert.equal(preserved.speechCredential?.state, "saved");
    assert.equal(preserved.speechCredential?.generation, 1);
  } finally {
    await wiz.close();
    await factory.closeControl();
  }

  // --- Mode B: Speech-required host (Telegram wizard-managed) + resume ---
  const reqDir = join(work, "telegram-policy");
  await mkdir(reqDir, { mode: 0o700 });
  const reqBase = await buildCompleteSongsOnlyPolicy({
    dir: reqDir,
    installationId,
    origin,
    artifactDigest,
    sourceDigest,
    publisherCustody,
  });
  const reqPolicy: Web2RuntimeBindingPolicy = {
    ...reqBase,
    telegram: {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      mode: "wizard-managed",
      stateRoot: join(reqDir, "telegram-state"),
    },
  };
  const reqCfg = await makeBackendConfig("speech-required", reqPolicy);
  const validatedReq = await validateProductionWeb2BootstrapConfiguration(reqCfg.rawConfig);
  assert.equal(validatedReq.speechRequired, true);
  assert.deepEqual(validatedReq.speechDecision, {
    required: true,
    reason: "telegram_community_speech",
  });

  const requiredSpeechKey = "sk_fixture_required_speech_" + randomBytes(6).toString("hex");
  let reqPrepareCalls = 0;
  const openReqFactory = () =>
    createProductionWeb2BootstrapInputs(reqCfg.configPath, {
      dnsResolver: resolver,
      pinTransport,
      contentTransport: pinTransport,
      speechTransport: async (request: Request) =>
        request.headers.get("xi-api-key") === requiredSpeechKey
          ? elevenLabsAccepts(request)
          : new Response("refused", { status: 401 }),
      hostedTransport: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.includes("prepare")) {
          reqPrepareCalls++;
          return Response.json({ error: "hosted_stub_reached" }, { status: 503 });
        }
        return Response.json({ ok: true }, { status: 200 });
      },
    });

  factory = await openReqFactory();
  assert(factory.communitySpeech, "speech-required host must expose communitySpeech");
  wiz = await startWizardHttp(factory, reqCfg.wizardDir, distDir);
  try {
    const initial = await wiz.state();
    assert.equal(initial.speechRequired, true);
    assert.equal(initial.speechCredential?.state, "empty");

    const selected = await wiz.post("dns-select", { name: "Songs Only Community", hostname });
    txtValue = selected.body.dns?.challenge?.value ?? "";
    assert.equal((await wiz.post("dns-check", {})).body.dns?.control, "verified");
    const stored = await wiz.post("storage-save", {
      requestId: randomBytes(16).toString("hex"),
      token,
      baseGeneration: null,
    });
    assert.equal(stored.body.mediaStorage?.state, "saved");

    const blocked = await wiz.post("prepare", prepareBody);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "web2_speech_credential_required");
    assert.equal(reqPrepareCalls, 0);

    const savedSpeech = await wiz.post("speech-save", {
      requestId: randomBytes(16).toString("hex"),
      apiKey: requiredSpeechKey,
      baseGeneration: null,
    });
    assert.equal(savedSpeech.status, 200);
    assert.equal(savedSpeech.body.speechCredential?.state, "saved");

    await wiz.post("prepare", prepareBody);
    assert.equal(reqPrepareCalls, 1);
  } finally {
    await wiz.close();
    await factory.closeControl();
  }

  // Resume on the speech-required host: speechRequired=true and saved speech credential persist.
  factory = await openReqFactory();
  assert(factory.communitySpeech);
  wiz = await startWizardHttp(factory, reqCfg.wizardDir, distDir);
  try {
    const resumed = await wiz.state();
    assert.equal(resumed.speechRequired, true);
    assert.equal(resumed.speechCredential?.state, "saved");
    assert.equal(resumed.approvalBlock, undefined);
  } finally {
    await wiz.close();
    await factory.closeControl();
  }

  // --- Mode C: Incomplete / legacy signed policy fails closed ---
  const legacyDir = join(work, "legacy-policy");
  await mkdir(legacyDir, { mode: 0o700 });
  const legacyPolicy = structuredClone(songsPolicy) as unknown as Record<string, unknown>;
  delete legacyPolicy.issuedAt;
  delete legacyPolicy.expiresAt;
  const legacyCfg = await makeBackendConfig(
    "legacy-incomplete",
    legacyPolicy as unknown as Web2RuntimeBindingPolicy,
  );
  const validatedLegacy = await validateProductionWeb2BootstrapConfiguration(legacyCfg.rawConfig);
  assert.equal(validatedLegacy.speechRequired, true);
  assert.deepEqual(validatedLegacy.speechDecision, {
    required: true,
    reason: "incomplete_signed_policy_authority",
    missingAuthority: ["validityWindow"],
  });
  factory = await createProductionWeb2BootstrapInputs(legacyCfg.configPath, {
    dnsResolver: resolver,
    pinTransport,
    contentTransport: pinTransport,
  });
  assert(factory.communitySpeech, "incomplete/legacy policy must fail closed and expose communitySpeech");
  wiz = await startWizardHttp(factory, legacyCfg.wizardDir, distDir);
  try {
    const state = await wiz.state();
    assert.equal(state.speechRequired, true);
    assert.equal(state.speechCredential?.state, "empty");
  } finally {
    await wiz.close();
    await factory.closeControl();
  }
});
