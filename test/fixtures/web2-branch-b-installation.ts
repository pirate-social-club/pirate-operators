// A populated Branch B Linux Web2 installation for offline upgrade tests.
//
// Generation 4 is installed through the Wizard's own reselection of a retired
// generation 3: static private Study, Karaoke and Dance, `.pirate` names, and a
// publishing attachment held in the signed release graph. It then carries an
// owner, a distinct member, a published song with stems, a Dance reference and
// Study and Karaoke results, over the same local chain, Docker stand-in and
// real TLS container the other upgrade tests use.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";
import {
  createWalletClient,
  http,
  type Account,
  type Address,
  type Hex,
} from "viem";
import { foundry } from "viem/chains";
import {
  createWeb2Journal,
  web2Wire,
  type Journal,
} from "../../apps/community-wizard/server/web2-journal.ts";
import { reselectRegisteredPlan } from "../../apps/community-wizard/server/web2-installation-reselection.ts";
import { createWeb2PublishingSetup } from "../../apps/community-wizard/server/web2-publishing-setup.ts";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../../deploy/linux/backend-state.ts";
import { startPairedOperator } from "../../deploy/linux/bootstrap-local-target.ts";
import { openInstalledCommunityDanceRenderer } from "../../deploy/linux/community-dance-renderer-bootstrap.ts";
import type { NativeGraph } from "../../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
} from "../../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../../deploy/linux/installed-release.ts";
import type {
  InstalledContainer,
  InstalledTarget,
} from "../../deploy/linux/local-target-controller.ts";
import { startManagedKeyAgent } from "../../deploy/linux/managed-key-channel.ts";
import type { PublicIngress } from "../../deploy/linux/public-ingress.ts";
import type {
  GrantAttachmentObservation,
  ManagedOwnerGrantPort,
  PublisherProofSigner,
} from "../../deploy/linux/web2-operator-inputs.ts";
import type { Web2PrivatePracticePolicySelection } from "../../deploy/linux/web2-private-practice-release.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../../deploy/linux/web2-service-lease.ts";
import { createWeb2BootstrapInstallation } from "../../deploy/linux/web2-service.ts";
import type { Web2UpgradeOperationConfiguration } from "../../deploy/linux/web2-upgrade-cli.ts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  deployCommunityActivation,
} from "../../harness/megaeth/deploy-community-activation.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  enrollmentTypedData,
  planDocument,
  policyDocument,
} from "../../packages/community/hosted-enrollment.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import { validateWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import {
  directoryV3Abi,
  parseWeb2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import { checkedHostedPreparation } from "../../packages/community-setup/hosted-enrollment-client.ts";
import type { LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import {
  MEDIA_VERSION,
  type MediaRecord,
} from "../../packages/community-media/contracts.ts";
import { rewardScore, type LineOutcome } from "../../packages/protocol/payments.ts";
import type { KaraokeResultBody } from "../../packages/protocol/payments.ts";
import { digest, sign } from "../../packages/protocol/index.ts";
import { songKeyOf } from "../../packages/protocol/records.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../../packages/dance/contracts.ts";
import { preparePrivateDanceState } from "../../services/dance-private-practice-state.ts";
import { projectReadyMediaRoutineSelection } from "../../services/dance-reference-selection.ts";
import { publicPostsProfile } from "../../services/first-song-runtime.ts";
import { leaseDistinctLoopbackPorts } from "./distinct-loopback-ports.ts";
import {
  DISPOSABLE_CONTAINER_SCRIPT,
  createDisposableCommunityHost,
  createImmutableReleaseTree,
  createUpgradeDockerStub,
  execFileAsync,
  extractCookieHeader,
  httpsCall,
  loadMigrationAndSchemaPlan,
  makeContainerSpec,
  prepareDisposableSong,
  publishDisposableSong,
  sendDisposableSong,
  type DisposableSong,
  restoreWritable,
  seedDisposableSong,
  waitForUpstreamReady,
} from "./web2-upgrade-installation.ts";

const GEN4_SOURCE_HEAD = "ccc51085a57ee9ae7330401d8009c676b4d41245";
const GEN5_SOURCE_HEAD = "5".repeat(40);
const CONSENT_TEXT = "Private practice and review terms.";
/** Song 1's words. The second and third are the ones a provider mishears. */
export const SONG_LYRICS = [
  "First line of the preserved song",
  "There's nothin' to them but that blue refrain",
  "Those jazzin' blues are driving me insane",
  "Second line survives upgrade",
  "Harbor lights are calling me home",
];
/** One 24 ms MPEG-1 Layer III frame at 48 kHz and 128 kbit/s. */
const MP3_FRAME_BYTES = 384;

export interface BranchBMember {
  account: Account;
  accountId: string;
  authorId: Hex;
  wallet: Address;
  cookie: string;
}

function realMp3(frames: number) {
  const bytes = new Uint8Array(frames * MP3_FRAME_BYTES);
  for (let frame = 0; frame < frames; frame++)
    bytes.set([0xff, 0xfb, 0x94, 0x00], frame * MP3_FRAME_BYTES);
  return bytes;
}
const sha256Hex = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export async function createBranchBInstallation(
  t: TestContext,
  options: {
    runtimeDirectory?: string;
    /** Lyrics of further finished songs, each older than the next and song 1. */
    earlierSongs?: string[];
    /** What the owner signs. Small numbers without it. */
    limits?: OwnerBudgetGrant["limits"];
  } = {},
) {
  // The host Dance renderer listens on a Unix socket beside the readback key.
  // A short root keeps that path inside the kernel's 108-byte limit.
  const host = await createDisposableCommunityHost({
    rootPrefix: "pw2-",
    ...options,
  });
  const {
    root,
    hosted,
    signingKey,
    trust,
    installationId,
    durableScope,
    origin,
    originHost,
    upstreamPort,
    upstreamServerName,
    dirs,
    tls,
    upstreamCa,
    ingressCa,
    recognitionProfile,
    publisherWallet,
    input,
    prepared,
    deployment,
    draft,
    chain,
  } = host;
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse())
        await cleanup().catch(() => undefined);
      await hosted.close();
      await restoreWritable(dirs.gen1Release);
      await restoreWritable(dirs.gen2Release);
      await rm(root, { recursive: true, force: true });
    } finally {
      await host.releasePorts().catch(() => {});
    }
  });

  // The runtime profile and every restart use the same pair. Keep the
  // claims while resumeOriginal runs and between listener lifetimes.
  const controlPorts = await leaseDistinctLoopbackPorts(2);
  cleanups.push(controlPorts.release);
  const [frontPort, innerPort] = controlPorts.ports;

  const controller = hosted.accounts.controller;
  const ownerWallet = controller.address.toLowerCase() as Address;
  const communityId = input.config.communityId;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const wizardDir = join(root, "wizard");
  const nonceDir = join(root, "nonces");
  const operatorRoot = join(dirs.state, "operator");
  const rendererRoot = join(dirs.state, "dance-renderer");
  for (const dir of [wizardDir, nonceDir, operatorRoot, rendererRoot])
    await mkdir(dir, { recursive: true, mode: 0o700 });

  // --- Publishing attached by the owner while the community is at revision 1.
  const grantDraft = {
    schema: "pirate.owner-publishing-grant/1" as const,
    sha256: ("0x" + "00".repeat(32)) as Hex,
    communityId,
    communityOrigin: origin,
    ownerWallet,
    policy: input.config.policies.admission,
    destination: {
      chainId: input.config.chainId,
      postsContract: input.config.postsContract,
      publisher: input.config.publisher,
    },
    validFrom: nowSec() - 60,
    expiresAt: nowSec() + 7200,
    limits: options.limits ?? {
      songs: 3,
      pinAdds: 15,
      pinBytes: String(64 * 1024 * 1024),
      recognitionRequests: 12,
      postFeeWei: "90000000000000",
    },
  };
  const ownerGrant = validateOwnerGrant({
    ...grantDraft,
    sha256: ownerGrantDigest(grantDraft),
  });
  const admissionReference = "branch-b-fixture-admission";
  let grantAttached = false;
  const observeGrant = (
    selectionDigest: GrantAttachmentObservation["selectionDigest"],
  ): GrantAttachmentObservation => ({
    selectionDigest,
    grantDigest: ownerGrant.sha256 as Hex,
    admissionReference,
    state: grantAttached ? "attached" : "absent",
  });
  const grants: ManagedOwnerGrantPort = {
    async prepare(scope) {
      const body = {
        schema: "pirate.web2-configured-owner-grant/1" as const,
        scope,
        grant: ownerGrant,
        admissionReference,
      };
      return { ...body, selectionDigest: hashJson(body) as Hex };
    },
    async reconcile(selectionDigest) {
      return observeGrant(selectionDigest);
    },
    async attach(selectionDigest) {
      grantAttached = true;
      return observeGrant(selectionDigest);
    },
  };
  const publisher: PublisherProofSigner = {
    async selected() {
      return {
        address: input.config.publisher,
        custodyBindingDigest: hashText("branch-b-fixture-custody") as Hex,
      };
    },
    async signEnrollment() {
      throw new Error("unexpected_publisher_enrollment_signature");
    },
  };
  const publishing = { directory: wizardDir, grants, publisher };
  const setup = await createWeb2PublishingSetup(wizardDir, {
    hostInstallationId: installationId,
    publisher,
    publishing: { chain, grants },
    now: nowSec,
  });
  await setup.act(
    "publishing-prepare",
    { ownerWallet, rolesReviewed: true },
    draft,
  );
  const review = setup.snapshot();
  assert(review);
  await setup.act(
    "publishing-authorize",
    {
      signature: await controller.signTypedData(
        ownerAuthorizationTypedData(review.authorization, input.config),
      ),
      requestDigest: review.requestDigest,
      reviewed: true,
    },
    draft,
  );
  await setup.act("publishing-attach", {}, draft);

  // --- Private Study, Karaoke and Dance contracts, then community revision 2.
  await hosted.rpc("anvil_setCode", [
    CANONICAL_CREATE2_FACTORY,
    CANONICAL_CREATE2_FACTORY_RUNTIME,
  ]);
  const activation = await deployCommunityActivation({
    rpcUrl: hosted.proxyUrl,
    privateKey: ("0x" + "1".padStart(64, "0")) as Hex,
    directory: hosted.directory,
    posts: hosted.posts.address,
    communityKey: input.profile.communityKey,
    dryRun: false,
  });
  assert(activation.source);
  const learningRecords =
    activation.learningRecords.address.toLowerCase() as Address;
  const config = validateWeb2Configuration(
    { ...input.config, configurationRevision: 2, learningRecords },
    parseWeb2ProfileDocument(deployment.directoryProfile),
  ) as CommunityConfig;
  const configBytes = new TextEncoder().encode(canonical(config));
  const configPin = await preparePin(configBytes, "application/json");
  hosted.pins.set(configPin.uri, configBytes);
  const controllerClient = createWalletClient({
    account: controller,
    chain: { ...foundry, id: 6343 },
    transport: http(hosted.proxyUrl, { retryCount: 0 }),
  });
  const revised = await controllerClient.writeContract({
    address: hosted.directory,
    abi: directoryV3Abi,
    functionName: "configureHostedCommunity",
    args: [
      communityId,
      1n,
      {
        controller: config.controller,
        publisher: config.publisher,
        operatorPayments: config.operatorPayments,
        learningRecords,
        sha256Digest: hashJson(config) as Hex,
        uri: configPin.uri,
      },
      hashText(origin) as Hex,
    ],
  });
  await hosted.mine([revised]);
  assert.equal(
    (await hosted.client.getTransactionReceipt({ hash: revised })).status,
    "success",
  );

  // --- Signed host policies for the retired, running and successor generations.
  const secretFile = async (name: string, value: string) => {
    const path = join(dirs.secrets, name);
    // Workers receive these files verbatim, so a trailing newline breaks them.
    await writeFile(path, value, { mode: 0o600 });
    return path;
  };
  const key = (n: number) => "0x" + String(n).padStart(64, "0");
  // Names refuse a signing key on volatile storage, so it cannot live in /tmp.
  const durableBase = join(process.cwd(), ".local");
  await mkdir(durableBase, { recursive: true, mode: 0o700 });
  const namesKeyDir = await mkdtemp(join(durableBase, "branch-b-names-"));
  await chmod(namesKeyDir, 0o700);
  cleanups.push(() => rm(namesKeyDir, { recursive: true, force: true }));
  const namesSigningKeyFile = join(namesKeyDir, "names-signing.pem");

  const privatePractice: Web2PrivatePracticePolicySelection = {
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningRecords,
      releaseHash: digest({ release: "branch-b-upgrade-fixture" }),
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: operatorRoot,
        address: ownerWallet,
        issuerAddress: input.config.publisher,
        communityAddress: ownerWallet,
        paymentChainId: 6343,
        signatureChainId: 6343,
        paymentToken: "0x0000000000000000000000000000000000000001",
        rpcUrl: hosted.proxyUrl,
        signerKeyFile: await secretFile("karaoke-signer.key", key(5)),
        operatorKeyFile: await secretFile("karaoke-operator.key", key(4)),
        quoteValidFrom: nowSec() - 600,
        quoteValidUntil: nowSec() + 86_400,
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
          termsHash: hashText(CONSENT_TEXT),
          publicityPolicyHash: hashText("branch-b-fixture-publicity"),
          text: CONSENT_TEXT,
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm for the 7-second interval.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: activation.source,
      rendererService: "dance-renderer",
      rendererStateRoot: rendererRoot,
      publisherKeyFile: await secretFile("dance-publisher.key", key(5)),
    },
  };
  const pirateNames: NonNullable<Web2RuntimeBindingPolicy["pirateNames"]> = {
    schema: "pirate.web2-pirate-names-policy/1",
    enabled: true,
    claimServiceBaseUrl: "https://names.example",
    audience: "pirate-name-claim-service:pirate",
    issuer: new URL(origin).hostname,
    keyId: "branch-b-fixture-names",
    signingKeyFile: namesSigningKeyFile,
    publicKeyFile: join(namesKeyDir, "names-public.pem"),
  };

  const gen4ImageId = "sha256:" + hash("image:branch-b-gen4");
  const gen5ImageId = "sha256:" + hash("image:branch-b-gen5");
  const actorModules = (marker: string) => ({
    "operator.mjs": `// fixture module ${marker} operator.mjs\n`,
    "dance-renderer.mjs": `// fixture module ${marker} dance-renderer.mjs\n`,
    "source/deploy/linux/community-speech-bootstrap.ts": `// fixture ${marker}\n`,
  });
  const releaseTree = async (
    releaseRoot: string,
    sourceHead: string,
    imageId: string,
    marker: string,
    studyGraderV5: boolean,
  ) =>
    createImmutableReleaseTree(
      releaseRoot,
      sourceHead,
      hash("tree:" + marker).slice(0, 40),
      imageId,
      await loadMigrationAndSchemaPlan(hash("release-tree:" + marker), {
        privateDance: true,
        studyGraderV5,
      }),
      marker,
      trust,
      signingKey,
      undefined,
      actorModules(marker),
    );
  const gen4Bootstrap = await releaseTree(
    dirs.gen1Release,
    GEN4_SOURCE_HEAD,
    gen4ImageId,
    "branch-b-gen4",
    false,
  );
  const gen5Bootstrap = await releaseTree(
    dirs.gen2Release,
    GEN5_SOURCE_HEAD,
    gen5ImageId,
    "branch-b-gen5",
    true,
  );

  const daemonId = "DAEMON-BRANCH-B-UPGRADE-01";
  const networkId = hash("network:" + installationId);
  const hostFingerprint = canonicalDigest({
    machineId: (await readFile("/etc/machine-id", "utf8")).trim(),
    daemonId,
    installationId,
    stateRoot: root,
  });
  const containerLogFile = join(root, "container.log");
  await writeFile(containerLogFile, "", { mode: 0o600 });
  const docker = await createUpgradeDockerStub(root, {
    daemonId,
    networkId,
    containerScript: DISPOSABLE_CONTAINER_SCRIPT,
    logFile: containerLogFile,
    availableImages: [gen4ImageId, gen5ImageId],
    containers: [],
    counts: { create: 0, start: 0, stop: 0, rm: 0 },
    injectLostReply: null,
    injectStartFailure: false,
  });
  cleanups.push(() => docker.stopAllProcesses());
  const dockerSocket = join(root, "docker.sock");
  const socketServer = createNetServer();
  socketServer.listen(dockerSocket);
  await once(socketServer, "listening");
  await chmod(dockerSocket, 0o600);
  cleanups.push(
    () => new Promise<void>((resolve) => socketServer.close(() => resolve())),
  );

  const stateRoots = {
    configuration: dirs.plan,
    database: dirs.database,
    objects: dirs.objects,
    jobs: dirs.jobs,
    scheduler: dirs.scheduler,
    readiness: dirs.readiness,
  };
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName,
    upstreamCaFile: tls.certificateFile,
    upstreamCaSha256: tls.caSha256,
    executable: host.caddyStubPath,
    executableSha256: hash(await readFile(host.caddyStubPath)),
    configurationFile: join(dirs.ingressConfig, "Caddyfile"),
    dataDirectory: dirs.ingressData,
    httpPort: host.ingressHttpPort,
    httpsPort: host.ingressHttpsPort,
    tls: { kind: "local-fixture-ca" },
  };
  const containerFor = (
    releaseRoot: string,
    imageId: string,
    generation: number,
  ): InstalledContainer => {
    const spec = makeContainerSpec(
      installationId,
      releaseRoot,
      imageId,
      dirs.plan,
      networkId,
      stateRoots,
      dirs.runtime,
      `pirate-web2-gen${generation}`,
      upstreamPort,
    );
    return {
      ...spec,
      roles: [...spec.roles, "operator", "dance-renderer"],
      mounts: [
        ...spec.mounts,
        ...[operatorRoot, rendererRoot].map((path) => ({
          source: path,
          target: path,
          readOnly: false,
        })),
      ],
    };
  };
  const targetFor = (container: InstalledContainer): InstalledTarget => ({
    installationId,
    daemonId,
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket: dockerSocket,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [dirs.plan],
    allowedWritableRoots: [dirs.state, dirs.runtime],
    containers: [container],
  });
  const graphFor = (
    releaseRoot: string,
  ): Omit<NativeGraph, "directoryRuntimeBinding"> => ({
    installationId,
    durableScope,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots,
    socket: join(dirs.runtime, "control.sock"),
    applicationBindings: [
      {
        name: "APPLICATION_PROFILE_HASH",
        text: hashText("branch-b-app-profile"),
      },
      {
        name: "RECOGNITION_PROFILE_JSON",
        text: JSON.stringify(recognitionProfile),
      },
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope },
    allowedOrigins: [origin, hosted.proxyUrl, "https://names.example"],
    secretBindings: [
      {
        name: "COMMUNITY_PUBLISHER_PRIVATE_KEY",
        path: host.publisherKeyFile,
      },
    ],
    listenAddress: `127.0.0.1:${upstreamPort}`,
    tls: { keyFile: tls.keyFile, certificateFile: tls.certificateFile },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile: join(dirs.plan, "probe-plan.json"),
    readbackKeyFile: host.readbackKeyFile,
  });
  const issuedAt = Date.now() - 120_000;
  const currentAdmissionFile = join(dirs.admission, "web2-host-admission.json");
  const policyFor = (
    generation: number,
    release: { artifactDigest: string; sourceDigest: string },
    releaseRoot: string,
    imageId: string,
  ): Web2RuntimeBindingPolicy => ({
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    generation,
    issuedAt,
    expiresAt: issuedAt + 86_400_000,
    origin,
    hostFingerprint,
    bootstrapArtifactDigest: release.artifactDigest,
    bootstrapSourceDigest: release.sourceDigest,
    bindingDirectory: dirs.plan,
    currentAdmissionFile,
    nativeRuntimeDirectory: dirs.runtime,
    publisherCustody: {
      keyReference: "publisher-signing-key",
      generation: 1,
      publisher: input.config.publisher,
    },
    target: targetFor(containerFor(releaseRoot, imageId, generation)),
    ingress,
    graph: graphFor(releaseRoot),
  });

  const gen3Release = {
    artifactDigest: hashText("branch-b-gen3-artifact") as Hex,
    sourceDigest: hashText("branch-b-gen3-source") as Hex,
  };
  const gen3Policy = signRecord(
    policyFor(
      3,
      gen3Release,
      join(root, "release-gen3"),
      "sha256:" + hash("image:branch-b-gen3"),
    ),
    trust,
    signingKey,
  );
  const retiredBindingPolicyFile = join(dirs.secrets, "gen3-policy.json");
  await writeFile(
    retiredBindingPolicyFile,
    JSON.stringify(gen3Policy) + "\n",
    { mode: 0o600 },
  );
  const gen4PolicyBody: Web2RuntimeBindingPolicy = {
    ...policyFor(4, gen4Bootstrap.body, dirs.gen1Release, gen4ImageId),
    retiredBindingPolicyFile,
    retiredBindingPolicyDigest: canonicalDigest(gen3Policy),
    privatePractice,
    pirateNames,
  };
  const gen5PolicyBody: Web2RuntimeBindingPolicy = {
    ...policyFor(5, gen5Bootstrap.body, dirs.gen2Release, gen5ImageId),
    retiredBindingPolicyFile,
    retiredBindingPolicyDigest: canonicalDigest(gen3Policy),
    privatePractice,
    pirateNames,
  };
  const gen4Policy = signRecord(gen4PolicyBody, trust, signingKey);
  const gen5Policy = signRecord(gen5PolicyBody, trust, signingKey);
  const targetDigestOf = (policy: Web2RuntimeBindingPolicy) =>
    web2TargetDigest(policy.target, ingress, dirs.runtime);

  const approve = async (
    binding: LinuxWeb2PlanSummary["binding"],
  ): Promise<Web2InstallationPlanCommitment> => {
    const unsigned = unsignedInstallationPlanCommitment({
      enrollmentId: draft.enrollment.enrollmentId,
      installationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      ...binding,
    });
    return {
      schema: "pirate.web2-installation-plan-commitment/1",
      ...unsigned,
      controllerSignature: await controller.signTypedData(
        installationPlanCommitmentTypedData(
          parseWeb2ProfileDocument(draft.enrollment.profile),
          unsigned,
        ),
      ),
    };
  };

  /** The foreground control service: lease, Dance renderer and installation. */
  const unexpectedSignature = async (): Promise<never> => {
    throw new Error("unexpected_sign_on_service_restart");
  };
  const openControlService = async (
    bootstrap: SignedRecord<Web2BootstrapRelease>,
    policy: SignedRecord<Web2RuntimeBindingPolicy>,
    options: { sign?: boolean } = {},
  ) => {
    const control = await acquireWeb2ServiceControl(
      dirs.control,
      installationId,
    );
    let renderer:
      | Awaited<ReturnType<typeof openInstalledCommunityDanceRenderer>>
      | undefined;
    try {
      const signer = <T>() =>
        options.sign
          ? async (body: T) => signRecord(body, trust, signingKey)
          : unexpectedSignature;
      const binding = {
        bootstrap,
        trust,
        policy,
        lease: control.lease,
        chain,
        now: Date.now,
        publishing,
        signRelease: signer<
          Parameters<
            Parameters<
              typeof createWeb2BootstrapInstallation
            >[0]["signRelease"]
          >[0]
        >(),
        signApplicationRelease: signer<
          Parameters<
            Parameters<
              typeof createWeb2BootstrapInstallation
            >[0]["signApplicationRelease"]
          >[0]
        >(),
        signAdmission: signer<
          Parameters<
            Parameters<
              typeof createWeb2BootstrapInstallation
            >[0]["signAdmission"]
          >[0]
        >(),
        signProfile: signer<Web2InstallPlan>(),
      };
      const installation = await createWeb2BootstrapInstallation(
        binding,
        wizardDir,
      );
      renderer = await openInstalledCommunityDanceRenderer(
        wizardDir,
        binding,
        {},
      );
      const opened = renderer;
      return {
        installation,
        async close() {
          try {
            await installation.shutdownService();
          } finally {
            await opened.close();
            await control.closeControl();
          }
        },
      };
    } catch (error) {
      await renderer?.close().catch(() => undefined);
      await control.closeControl().catch(() => undefined);
      throw error;
    }
  };

  // --- The Wizard's own journal, from the generation 3 it installed first.
  let store = await createWeb2Journal(
    wizardDir,
    hosted.policy,
    installationId,
    nowSec,
  );
  const saveJournal = async (next: Partial<Journal>) => {
    await store.save({ ...store.journal, ...next });
    store = await createWeb2Journal(
      wizardDir,
      hosted.policy,
      installationId,
      nowSec,
    );
  };
  const registration = draft.enrollment.operations[0]!;
  const planId = "web2-" + draft.enrollment.enrollmentId.slice(2);
  const gen3Binding: LinuxWeb2PlanSummary["binding"] = {
    generation: 3,
    planId,
    durableScope,
    releaseArtifactDigest: gen3Release.artifactDigest,
    releaseSourceDigest: gen3Release.sourceDigest,
    targetDigest: targetDigestOf(gen3Policy.body),
    hostFingerprint,
  };
  const gen3Plan: LinuxWeb2PlanSummary = {
    planId,
    planDigest: hash("branch-b-gen3-plan"),
    installationId,
    binding: gen3Binding,
    summary: {
      communityId,
      origin,
      name: draft.name,
      controller: input.config.controller,
      publisher: input.config.publisher,
      registrationTransaction: registration.transactionHash,
      verifiedListing: false,
      namesEnabled: false,
      learningEnabled: false,
      danceEnabled: false,
    },
  };
  await saveJournal({
    request: {
      name: draft.name,
      origin,
      controller: input.config.controller,
      publisher: input.config.publisher,
    },
    plan: web2Wire(planDocument(prepared.e.plan)),
    deployment: deployment as Journal["deployment"],
    prepared: checkedHostedPreparation(
      {
        schema: "pirate.hosted-enrollment/1",
        enrollmentId: prepared.e.id,
        expiresAt: prepared.e.expiresAt,
        typedData: web2Wire(enrollmentTypedData(prepared.e)),
      },
      prepared.e.plan,
      hosted.policy,
      prepared.e.expiresAt - 1,
    ),
    controllerSignature: prepared.auth.controllerSignature,
    enrollment: draft.enrollment,
    phase: "registered",
  });
  await saveJournal({
    installDraft: store.enrollmentDraft(),
    installPlan: gen3Plan,
    installationCommitment: await approve(gen3Binding),
    observation: {
      planId,
      planDigest: gen3Plan.planDigest,
      installationId,
      state: "running",
    },
    phase: "running",
  });

  // --- Generation 4, selected, approved and applied exactly as the Wizard does.
  const gen4Service = await openControlService(gen4Bootstrap, gen4Policy, {
    sign: true,
  });
  cleanups.push(() => gen4Service.close());
  const { port } = gen4Service.installation;
  assert(port.checkReselection && port.checkRegisteredApproval);
  await saveJournal(
    await reselectRegisteredPlan(store, port.checkReselection.bind(port), {
      planId: gen3Plan.planId,
      planDigest: gen3Plan.planDigest,
    }),
  );
  const reselection = store.journal.installationReselection;
  assert(reselection);
  await saveJournal({ installDraft: store.enrollmentDraft() });
  const gen4Plan = await port.prepare(store.journal.installDraft!, reselection);
  const gen4Approval = await approve(gen4Plan.binding);
  await saveJournal({
    installPlan: gen4Plan,
    installationCommitment: gen4Approval,
  });
  const gen4Selection = {
    planId: gen4Plan.planId,
    planDigest: gen4Plan.planDigest,
  };
  await port.checkRegisteredApproval(gen4Selection, gen4Approval);
  const gen4Observation = await port.apply(gen4Selection);
  assert.equal(gen4Observation.state, "running");
  await saveJournal({ observation: gen4Observation, phase: "running" });
  const gen4ContainerId = (await docker.readState()).containers[0]!.Id;

  // --- Two people sign in, and the owner sets a profile.
  const call = (
    path: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string | Uint8Array;
    } = {},
  ) =>
    httpsCall({
      port: upstreamPort,
      ca: upstreamCa,
      serverName: upstreamServerName,
      host: originHost,
      path,
      ...options,
    });
  const signIn = async (
    account: (typeof hosted.accounts)["controller"],
  ): Promise<BranchBMember & { csrf: string }> => {
    const post = async (path: string, body: unknown) => {
      const response = await call(path, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, response.body.toString("utf8"));
      return response;
    };
    const challenge = JSON.parse(
      (
        await post("/api/auth/challenge", { address: account.address })
      ).body.toString("utf8"),
    ) as { id: string; message: string };
    const verified = await post("/api/auth/verify", {
      id: challenge.id,
      signature: await account.signMessage({ message: challenge.message }),
    });
    const cookie = extractCookieHeader(verified.headers);
    const read = async (path: string) => {
      const response = await call(path, { headers: { cookie } });
      assert.equal(response.status, 200, response.body.toString("utf8"));
      return JSON.parse(response.body.toString("utf8")) as Record<
        string,
        unknown
      >;
    };
    const session = await read("/api/session");
    const profile = await read("/api/profile/owner");
    return {
      account,
      wallet: account.address.toLowerCase() as Address,
      cookie,
      csrf: String(session.csrf),
      authorId: session.authorId as Hex,
      accountId: String(profile.accountId),
    };
  };
  const owner = await signIn(hosted.accounts.controller);
  const member = await signIn(hosted.accounts.stranger);
  assert.notEqual(owner.accountId, member.accountId);
  for (const [who, displayName, mutationId] of [
    [owner, "Harbor Steward", "33333333-3333-4333-8333-333333333333"],
    [member, "Tide Singer", "44444444-4444-4444-8444-444444444444"],
  ] as const) {
    const put = await call("/api/profile/owner", {
      method: "PUT",
      headers: {
        origin,
        cookie: who.cookie,
        "x-csrf-token": who.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        mutationId,
        expectedRevision: 0,
        displayName,
        bio: `${displayName} before the upgrade`,
        avatarRef: null,
        coverRef: null,
      }),
    });
    assert.equal(put.status, 200, put.body.toString("utf8"));
  }

  // --- Song 1, its stems, a member's Dance reference and practice results.
  const audioBytes = realMp3(500);
  const earlier: { song: DisposableSong; transactionHash: Hex }[] = [];
  if (options.earlierSongs) {
    // Many share a block. Each block moves the chain's clock on by a second, and
    // the application refuses a safe block that is ahead of its own clock.
    const anvil = (method: string, ...params: unknown[]) =>
      hosted.client.request({ method: method as never, params: params as never });
    await anvil("evm_setAutomine", false);
    for (let at = 0; at < options.earlierSongs.length; at += 50) {
      for (const [index, lyrics] of options.earlierSongs.slice(at, at + 50).entries()) {
        const song = await prepareDisposableSong(hosted, input.config, {
          authorId: owner.authorId,
          audioBytes,
          configurationRevision: 2,
          lyrics,
          postId: hashText(`earlier-song-${at + index}`) as Hex,
        });
        const transactionHash = await sendDisposableSong(publisherWallet, song);
        earlier.push({ song, transactionHash });
      }
      await anvil("evm_mine");
    }
    await anvil("evm_setAutomine", true);
    await hosted.mine(earlier.map((row) => row.transactionHash));
  }
  const song = await prepareDisposableSong(hosted, input.config, {
    authorId: owner.authorId,
    audioBytes,
    configurationRevision: 2,
    allowsDerivatives: true,
    lyrics: SONG_LYRICS.join("\n"),
  });
  const publishTxHash = await publishDisposableSong(
    hosted,
    publisherWallet,
    song,
  );
  const songKey = songKeyOf({
    chainId: 6343,
    posts: config.postsContract,
    communityId,
    postId: song.postId,
  }) as Hex;
  // The running application records revision 2 before anything depends on it.
  assert.equal((await call("/api/feed")).status, 200);

  const stopContainer = (id: string) =>
    execFileAsync(docker.docker, ["container", "stop", "--time", "30", id]);
  const ready = () =>
    waitForUpstreamReady(
      upstreamPort,
      upstreamCa,
      upstreamServerName,
      originHost,
    );
  const startContainer = async (id: string) => {
    await execFileAsync(docker.docker, ["container", "start", id]);
    await ready();
  };
  const withStoppedState = async <T>(
    use: (db: D1Database, media: R2Bucket) => Promise<T>,
  ) => {
    const mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('seed'); } }",
      compatibilityDate: "2026-08-06",
      d1Databases: { DB: `database-${durableScope}` },
      r2Buckets: { MEDIA: `objects-${durableScope}` },
      d1Persist: dirs.database,
      r2Persist: dirs.objects,
    });
    try {
      return await use(
        await mf.getD1Database("DB"),
        (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket,
      );
    } finally {
      await mf.dispose();
    }
  };

  const studyProfileHash = digest({
    schema: "pirate.study-private-runtime/5",
    version: 5,
    chainId: 6343,
    communityId,
    sourceChainId: 6343,
    contract: learningRecords,
    releaseHash: privatePractice.learning!.releaseHash,
    speechPolicyHash: digest({
      ...privatePractice.learning!.speechAdmission,
      communityId,
    }),
  }) as Hex;
  const mediaId = "55555555-5555-4555-8555-555555555555";
  const rendition = randomBytes(48_000);
  const stemBytes = {
    instrumental: new Uint8Array(randomBytes(6_000)),
    vocals: realMp3(500),
  };

  await stopContainer(gen4ContainerId);
  await withStoppedState(async (db, media) => {
    const now = Date.now();
    for (const row of earlier)
      await seedDisposableSong({
        db,
        media,
        ...row,
        accountId: owner.accountId,
        ownerWallet,
        now: hosted.state.clock,
        further: true,
      });
    const { submissionId } = await seedDisposableSong({
      db,
      media,
      song,
      accountId: owner.accountId,
      ownerWallet,
      transactionHash: publishTxHash,
      now: hosted.state.clock,
    });
    for (const [slot, bytes] of Object.entries(stemBytes)) {
      const sha256 = "0x" + sha256Hex(bytes);
      const objectKey = `submissions/${submissionId}/${slot}.mp3`;
      const stored = await media.put(objectKey, bytes, {
        customMetadata: { sha256 },
      });
      await db
        .prepare(
          `INSERT INTO media_stems(submission_id,slot,sha256,byte_length,state,
            object_key,object_etag,duration_ms,created_at,sealed_at)
           VALUES(?,?,?,?,'sealed',?,?,12000,?,?)`,
        )
        .bind(
          submissionId,
          slot,
          sha256,
          bytes.byteLength,
          objectKey,
          stored!.etag,
          now,
          now,
        )
        .run();
    }

    // The member finished a private Study lesson of two lines.
    const lessonId = "lesson-branch-b-1";
    await db
      .prepare(
        `INSERT INTO study_lessons(lesson_id,account_id,community_id,request_id,
          song_json,state_json,revision,started_at) VALUES(?,?,?,?,?,?,1,?)`,
      )
      .bind(
        lessonId,
        member.accountId,
        communityId,
        "lesson-request-1",
        JSON.stringify({ postId: song.postId }),
        JSON.stringify({
          status: "completed",
          completedAt: now - 49_000,
          cards: [{}, {}],
          privateV5: {
            schema: "pirate.study-private-entry/5",
            version: 5,
            publication: { kind: "private" },
            profileHash: studyProfileHash.toLowerCase(),
            learner: member.wallet,
          },
        }),
        now - 60_000,
      )
      .run();
    for (const [n, correct] of [
      [1, true],
      [2, false],
    ] as const)
      await db
        .prepare(
          `INSERT INTO study_attempts(attempt_id,account_id,community_id,
            request_id,line_json,policy,started_at,completed_at,state,lesson_id,
            presentation_number,take_number,grade_json)
           VALUES(?,?,?,?,?,'script_aware_token_phonetic_v4',?,?,'assessed',?,?,1,?)`,
        )
        .bind(
          `attempt-${n}`,
          member.accountId,
          communityId,
          `attempt-request-${n}`,
          JSON.stringify({ lineId: `line-${n}` }),
          now - 50_000,
          now - 49_000,
          lessonId,
          n,
          JSON.stringify({
            correct,
            matchKind: correct ? "exact" : "none",
            policyRevision: "1",
          }),
        )
        .run();

    // The operator signed the member's completed Karaoke take.
    const lines: LineOutcome[] = [
      { lineId: "l1", lineVersion: 1, status: "assessed", scoreBps: 9000 },
      { lineId: "l2", lineVersion: 1, status: "assessed", scoreBps: 8800 },
    ];
    const score = rewardScore(lines);
    const ticketId = digest({ ticket: "branch-b-fixture" }) as Hex;
    const endedAt = nowSec() - 120;
    const summary = {
      scoreBps: score.rewardScoreBps ?? 0,
      coverageBps: 10_000,
      scoringVersion: 5,
    };
    const result: KaraokeResultBody = {
      serviceMode: "internal",
      attemptId: digest(ticketId) as Hex,
      ticketId,
      communityId,
      participant: member.wallet,
      songHash: songKey,
      manifestSha256: digest({ manifest: songKey }) as Hex,
      quoteId: digest({ quote: communityId }) as Hex,
      community: ownerWallet,
      mode: "performance",
      status: "completed",
      finality: "final",
      revision: 1,
      startedAt: endedAt - 60,
      lastAudioAt: endedAt - 5,
      performanceEndedAt: endedAt - 2,
      endedAt,
      closedAtBlock: 1,
      summary,
      summaryHash: digest(summary) as Hex,
      lines,
      billing: [],
      linesHash: digest(lines) as Hex,
      billingHash: digest([]) as Hex,
      linesTotal: score.linesTotal,
      unmeasuredCount: score.unmeasuredCount,
      rewardScoreBps: score.rewardScoreBps,
      paidCount: 0,
      paidAmount: "0",
    };
    await db
      .prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(
        `publicKaraokeResult:${member.wallet}:${song.postId}:${ticketId}`,
        JSON.stringify({
          postId: song.postId,
          result: await sign("result", result, key(4) as Hex, 6343),
        }),
      )
      .run();

    // The member's ready public video is a choreography others can practise.
    const renditionKey = `community-media/${encodeURIComponent(communityId)}/${mediaId}/rendition/1`;
    const renditionSha256 = sha256Hex(rendition);
    await media.put(renditionKey, rendition, {
      customMetadata: { sha256: renditionSha256 },
      httpMetadata: { contentType: "video/mp4" },
    });
    const video: MediaRecord = {
      version: MEDIA_VERSION,
      id: mediaId,
      requestId: "member-routine-request-1",
      revision: 1,
      state: "ready",
      purpose: "public-feed",
      publicConsent: true,
      danceIntent: "new_choreography",
      communityId,
      accountId: member.accountId,
      songKey,
      songRevision: 1,
      audioSha256: song.audioPin.sha256.slice(2),
      recordingSha256: sha256Hex(new Uint8Array(randomBytes(32))),
      startSample: 0,
      durationSamples: 7 * 48_000,
      mediaPolicyVersion: DANCE_PRIVATE_MEDIA_POLICY.version,
      sourceBytes: 64_000,
      createdAt: now - 30_000,
      uploadExpiresAt: now + 3_600_000,
      expiresAt: now + 30 * 86_400_000,
      attempts: 1,
      renditionKey,
      rendition: {
        sha256: renditionSha256,
        bytes: rendition.byteLength,
        durationMs: 7_000,
        width: 720,
        height: 1280,
        videoCodec: "h264",
        audioCodec: "aac",
      },
      sealedAt: now - 25_000,
      readyAt: now - 20_000,
    };
    await db
      .prepare(
        `INSERT INTO community_media(id,community_id,account_id,request_id,
          revision,state,purpose,expires_at,ready_at,body)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        mediaId,
        communityId,
        member.accountId,
        video.requestId,
        video.revision,
        video.state,
        video.purpose,
        video.expiresAt,
        video.readyAt,
        JSON.stringify(video),
      )
      .run();
    const policy = privatePractice.dance!.policy;
    await preparePrivateDanceState({
      db,
      config,
      policy,
      policyHash: hashJson(policy),
      current() {},
    });
    const project = () =>
      projectReadyMediaRoutineSelection({
        db,
        config,
        reads: {
          client: hosted.client,
          profile: publicPostsProfile(deployment),
          transport: communityIpfsTransport(deployment),
        },
        currentConfiguration: async () => structuredClone(config),
        mediaId,
      });
    // The index reads a part of many songs at a time.
    while (
      await project().then(
        () => false,
        (error: { code?: string }) => {
          if (error.code === "public_index_catching_up") return true;
          throw error;
        },
      )
    );
  });
  // Actor processes own these roots; the upgrade must never touch their bytes.
  await writeFile(join(operatorRoot, "actor-state.bin"), randomBytes(512), {
    mode: 0o600,
  });
  await writeFile(join(rendererRoot, "actor-state.bin"), randomBytes(512), {
    mode: 0o600,
  });
  await startContainer(gen4ContainerId);
  await gen4Service.close();

  // --- The installed key agent admits exactly generation 5.
  const originalPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(dirs.plan, "web2-original.json"),
  );
  const gen5BootstrapFile = join(dirs.secrets, "gen5-bootstrap.json");
  await writeFile(gen5BootstrapFile, JSON.stringify(gen5Bootstrap) + "\n", {
    mode: 0o600,
  });
  const gen5PolicyFile = join(dirs.secrets, "gen5-policy.json");
  await writeFile(gen5PolicyFile, JSON.stringify(gen5Policy) + "\n", {
    mode: 0o600,
  });
  const speechKeyFile = join(dirs.secrets, "speech-vault-v1.key");
  await writeFile(speechKeyFile, randomBytes(32), { mode: 0o400 });
  const self = await processIdentity(process.pid);
  assert(self);
  const keySocket = join(dirs.keyAgent, "key-agent.sock");
  const gen5TargetDigest = targetDigestOf(gen5PolicyBody);
  const keyServer = await startManagedKeyAgent({
    directory: dirs.keyAgent,
    socket: keySocket,
    installationId,
    authenticationKey: host.keyAuthBytes,
    lease: await acquireOperation(
      dirs.keyLease,
      "managed-key-server-lease",
      installationId,
      { kind: "managed-key-server" },
      self.pidNamespace,
    ),
    keys: [
      { ref: "speech-vault-v1", generation: 1, path: speechKeyFile, bytes: 32 },
    ],
    signingKeyFile: host.signingKeyFile,
    trust,
    permittedProfileDigests: new Set<string>(),
    web2Signing: {
      directory: dirs.web2Signing,
      admissions: [
        {
          purpose: "full-release",
          generation: 5,
          bootstrapFile: gen5BootstrapFile,
          durableScope,
        },
        {
          purpose: "application-release",
          generation: 5,
          bootstrapFile: gen5BootstrapFile,
          durableScope,
        },
        {
          purpose: "host-admission",
          generation: 5,
          hostFingerprint,
          releaseArtifactDigest: gen5Bootstrap.body.artifactDigest,
          targetDigest: gen5TargetDigest,
        },
        {
          purpose: "install-plan",
          generation: 5,
          durableScope,
          hostFingerprint,
          releaseArtifactDigest: gen5Bootstrap.body.artifactDigest,
          releaseSourceDigest: gen5Bootstrap.body.sourceDigest,
          targetDigest: gen5TargetDigest,
          registeredPlan: {
            currentAdmissionFile: join(dirs.plan, "web2-upgrade-admission.json"),
            boundRuntimeFile: join(
              dirs.plan,
              "web2-upgrade-bound-runtime.json",
            ),
            registrationAuthority: originalPlan.body.registrationAuthority,
            bindingPolicyFile: gen5PolicyFile,
          },
        },
      ],
    },
    capturedRoots: [dirs.plan, dirs.database, dirs.objects],
  });
  cleanups.push(() => keyServer.close());

  // --- The operator's boot entry names generation 4 until the upgrade lands.
  const serviceDir = join(root, "service");
  const serviceSecretsDir = join(serviceDir, "service-secrets");
  await mkdir(serviceSecretsDir, { recursive: true, mode: 0o700 });
  const serviceConfigurationFile = join(
    serviceDir,
    "web2-local-installation.json",
  );
  const runtimeProfileFile = join(serviceDir, "web2-runtime-profile.json");
  const {
    schema: _schema,
    name: _name,
    origin: _origin,
    planId: _planId,
    directoryProfile: _directoryProfile,
    ...wizardDeployment
  } = deployment;
  for (const [path, value] of [
    [
      runtimeProfileFile,
      {
        schema: "pirate.linux-web2-runtime/1",
        installationId,
        backendConfigurationFile: join(dirs.gen1Release, "source/backend.ts"),
        wizardDirectory: wizardDir,
        pairingNonceDirectory: nonceDir,
        frontPort,
        innerPort,
      },
    ],
    [
      serviceConfigurationFile,
      {
        schema: "pirate.web2-local-installation/1",
        release: gen4Bootstrap,
        trust,
        runtimeProfileFile,
      },
    ],
    [
      join(serviceSecretsDir, "backend.json"),
      {
        schema: "pirate.production-web2-bootstrap/1",
        installationId,
        controlDirectory: dirs.control,
        bootstrap: gen4Bootstrap,
        trust,
        bindingPolicy: gen4Policy,
        keyAuthenticationFile: host.keyAuthenticationFile,
        keyAgent: { socket: keySocket, web2SigningDirectory: dirs.web2Signing },
        managedInputsFile: join(serviceSecretsDir, "managed-inputs.json"),
        managedInputsTrust: trust,
        rpcTransportUrl: hosted.proxyUrl,
        signingOrigin: origin,
        wizardDirectory: wizardDir,
        media: { keyRef: "media-vault", keyGeneration: 1 },
        speech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
        dns: { serverIpv4: "127.0.0.1" },
        canonicalIngress: {
          port: ingress.httpsPort,
          caFile: host.ingressTls.certificateFile,
        },
        wizard: {
          notice: "Branch B upgrade fixture",
          deployment: wizardDeployment,
          configuration: {
            operatorPayments: input.config.operatorPayments,
            signingKeyId: input.config.feed.signingKeyId,
            policies: input.config.policies,
          },
          policy: policyDocument(hosted.policy),
        },
      },
    ],
  ] as const)
    await writeFile(path, JSON.stringify(value) + "\n", { mode: 0o600 });

  const memberCookieFile = join(dirs.secrets, "member-session.txt");
  await writeFile(memberCookieFile, member.cookie + "\n", { mode: 0o600 });
  const gen5Approval = await approve({
    ...gen3Binding,
    generation: 5,
    releaseArtifactDigest: gen5Bootstrap.body.artifactDigest as Hex,
    releaseSourceDigest: gen5Bootstrap.body.sourceDigest as Hex,
    targetDigest: gen5TargetDigest,
  });
  // A chain read needs a safe block that is recent, and not ahead of this
  // host's clock. Each mined block moves the chain's clock on by a second, so
  // mine only once the safe block is old, then let this clock catch up.
  const freshSafeBlock = async () => {
    const age = async () =>
      Math.floor(Date.now() / 1000) -
      Number((await hosted.client.getBlock({ blockTag: "safe" })).timestamp);
    if ((await age()) > 60) await hosted.mine();
    while ((await age()) < 0) await delay(100);
  };
  const operationFile = join(root, "upgrade-operation.json");
  const writeOperation = async (
    overrides: Partial<Web2UpgradeOperationConfiguration> = {},
  ) => {
    await freshSafeBlock();
    const operation: Web2UpgradeOperationConfiguration = {
      schema: "pirate.linux-web2-upgrade-operation/1",
      installationId,
      controlDirectory: dirs.control,
      trust,
      priorPolicy: gen4Policy,
      successorBootstrap: gen5Bootstrap,
      successorPolicy: gen5Policy,
      controllerApproval: gen5Approval,
      keyAuthenticationFile: host.keyAuthenticationFile,
      keyAgent: { socket: keySocket, web2SigningDirectory: dirs.web2Signing },
      rpcTransportUrl: hosted.proxyUrl,
      policy: policyDocument(hosted.policy),
      serviceConfigurationFile,
      readback: {
        expectedPostId: song.postId,
        sessionCookieFile: memberCookieFile,
        expectedSessionAuthorId: member.authorId,
        expectedProfileDisplayName: "Tide Singer",
        timeoutMs: 25_000,
      },
      ...overrides,
    };
    await writeFile(operationFile, JSON.stringify(operation) + "\n", {
      mode: 0o600,
    });
    return operationFile;
  };

  /** The control service as `pirate` starts it after an upgrade: it resumes the
   * installed original before it listens, and signs nothing. */
  const restartControlService = async (
    bootstrap: SignedRecord<Web2BootstrapRelease>,
    policy: SignedRecord<Web2RuntimeBindingPolicy>,
  ) => {
    await freshSafeBlock();
    const service = await openControlService(bootstrap, policy);
    try {
      const paired = await startPairedOperator({
        installationId,
        frontPort,
        innerPort,
        setup: "linux-web2",
        pairingSecret: randomBytes(32),
        pairingNonceDirectory: nonceDir,
        assertHeld: async () => {},
        beforeListen: () => service.installation.resumeOriginal(),
        createRuntime: async () => {
          const server = createHttpServer((_request, response) => {
            response.writeHead(200).end("ok");
          });
          return {
            server,
            listen: (listenPort: number) =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(listenPort, "127.0.0.1", () => resolve());
              }),
            close: () =>
              new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
              }),
          };
        },
      });
      return {
        port: service.installation.port,
        async close() {
          await paired.close(() => service.installation.port.close());
          await service.close();
        },
      };
    } catch (error) {
      await service.close().catch(() => undefined);
      throw error;
    }
  };

  const reopenJournal = async () =>
    (
      await createWeb2Journal(wizardDir, hosted.policy, installationId, nowSec)
    ).journal;

  /** What each person and an anonymous visitor can currently read. */
  /** The time left for a sign-in runs down between two readings; all else stays. */
  const withoutCountdown = (body: unknown): unknown => {
    if (!body || typeof body !== "object" || !("expiresInMs" in body)) return body;
    const { expiresInMs, ...rest } = body;
    assert(typeof expiresInMs === "number" && expiresInMs > 0, "a sign-in has time left");
    return rest;
  };
  const observe = async () => {
    await ready();
    const reads: Array<[label: string, path: string, cookie?: string]> = [
      ["owner session", "/api/session", owner.cookie],
      ["member session", "/api/session", member.cookie],
      ["owner profile", "/api/profile/owner", owner.cookie],
      ["member profile", "/api/profile/owner", member.cookie],
      ["public feed", "/api/feed"],
      ["public song audio", `/api/public/posts/${song.postId}/audio`],
      ["member activity", `/api/public/authors/${member.authorId}/activity`],
      ["owner activity", `/api/public/authors/${owner.authorId}/activity`],
      ["study results", `/api/public/study/results?wallet=${member.wallet}`],
      [
        "karaoke results",
        `/api/public/karaoke/results?wallet=${member.wallet}`,
      ],
      [
        "instrumental stem",
        `/api/karaoke/posts/${song.postId}/instrumental`,
        member.cookie,
      ],
      ["dance song", `/api/dance/songs/${song.postId}`, member.cookie],
      [
        "dance catalogue",
        `/api/dance/catalogue?songKey=${songKey}`,
        owner.cookie,
      ],
      ["dance video", `/api/media/${mediaId}/playback`, owner.cookie],
    ];
    const seen: Record<string, { status: number; body: unknown }> = {};
    for (const [label, path, cookie] of reads) {
      const response = await call(path, cookie ? { headers: { cookie } } : {});
      const type = String(response.headers["content-type"] ?? "");
      seen[label] = {
        status: response.status,
        body: type.includes("json")
          ? withoutCountdown(JSON.parse(response.body.toString("utf8")))
          : sha256Hex(response.body),
      };
    }
    return seen;
  };

  /** Every durable application row, read without starting the application. */
  const storedRows = async () => {
    const files = (await readdir(dirs.database, { recursive: true })).filter(
      (name) => name.endsWith(".sqlite"),
    );
    const rows: Record<string, unknown[]> = {};
    for (const file of files) {
      const db = new DatabaseSync(join(dirs.database, file), {
        readOnly: true,
      });
      try {
        const tables = db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type='table'
             AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>;
        for (const { name } of tables)
          rows[name] = db
            .prepare(`SELECT * FROM "${name}"`)
            .all()
            .map((row) => JSON.stringify(row))
            .sort();
      } finally {
        db.close();
      }
    }
    return rows;
  };
  const storedFiles = async () => {
    const files: Record<string, string> = {};
    for (const path of [
      join(operatorRoot, "actor-state.bin"),
      join(rendererRoot, "actor-state.bin"),
      namesSigningKeyFile,
      pirateNames.publicKeyFile,
      join(wizardDir, "web2-wizard-original.json"),
      join(dirs.plan, "web2-original.json"),
    ])
      files[path] = sha256Hex(await readFile(path));
    return files;
  };

  const state = await docker.readState();
  state.counts = { create: 0, start: 0, stop: 0, rm: 0 };
  await docker.writeState(state);

  return {
    root,
    dirs,
    hosted,
    trust,
    signingKey,
    installationId,
    origin,
    originHost,
    upstreamPort,
    upstreamServerName,
    upstreamCa,
    ingress,
    ingressCa,
    docker,
    wizardDir,
    readbackKeyFile: host.readbackKeyFile,
    owner,
    member,
    song,
    songKey,
    mediaId,
    stemBytes,
    rendition,
    privatePractice,
    pirateNames,
    reselection,
    gen4Plan,
    gen4Policy,
    gen4Bootstrap,
    gen4ContainerId,
    gen5Policy,
    gen5PolicyBody,
    gen5PolicyFile,
    gen5Bootstrap,
    serviceConfigurationFile,
    journalPath: join(dirs.plan, "web2-upgrade-journal.json"),
    call,
    durableScope,
    studyProfileHash,
    freshSafeBlock,
    writeOperation,
    openControlService,
    signIn,
    approve,
    proxyUrl: hosted.proxyUrl,
    ready,
    restartControlService,
    reopenJournal,
    observe,
    storedRows,
    storedFiles,
    startContainer,
    stopContainer,
  };
}
export type BranchBInstallation = Awaited<
  ReturnType<typeof createBranchBInstallation>
>;
