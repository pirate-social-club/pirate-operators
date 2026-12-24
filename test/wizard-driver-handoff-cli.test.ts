import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { runWizardDriverFlow, type DriverBrowserSession } from "../harness/wizard-driver-flow.ts";
import type { DriverEvent } from "../harness/wizard-driver-protocol.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { RELEASE_POLICY, RELEASE_POLICY_HASH } from "../packages/community/manifest-core.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";

const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../harness/wizard-driver-handoff-cli.ts");
const h = hashText;
const controller = "0x" + "1".repeat(40);
const publisher = "0x" + "2".repeat(40);
const directoryAddress = "0x" + "3".repeat(40);
const registrarAddress = "0x" + "4".repeat(40);
const postsContract = "0x" + "5".repeat(40);
const moderationSigner = "0x" + "6".repeat(40);
const zeroAddress = "0x" + "0".repeat(40);

function makePrivateDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  return dir;
}

function writePrivate(path: string, value: unknown): string {
  writeFileSync(path, JSON.stringify(value) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function runCli(args: string[]) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function parseError(stderr: string): string {
  const parsed = JSON.parse(stderr) as { error?: string };
  assert.equal(typeof parsed.error, "string");
  return parsed.error!;
}

const selection = {
  name: "fixture-community",
  origin: "https://music.example",
  communityId: h("community"),
  controller,
  publisher,
  installationId: h("directory-install"),
  configurationUri: "ipfs://fixture",
};
const message = {
  expiresAt: String(Math.floor(Date.now() / 1000) + 1800),
  controller,
  publisher,
  origin: selection.origin,
  installationId: selection.installationId,
  configurationUri: selection.configurationUri,
  enrollmentId: h("enrollment"),
  communityKey: h("key"),
  policyHash: h("policy"),
  noticeSha256: h("notice"),
  registrationCommitment: h("commitment"),
};
const domain = { chainId: 6343, verifyingContract: directoryAddress };
const host = {
  installationId: "fixture-host",
  planId: "web2-" + message.enrollmentId.slice(2),
  planDigest: "a".repeat(64),
};
const txReceipt = { transactionHash: h("transaction"), blockHash: h("block"), blockNumber: "13" };
const policy = { version: "fixture", sha256: h("policy") };
const grant = {
  communityId: selection.communityId,
  ownerWallet: controller,
  communityOrigin: selection.origin,
  destination: { publisher, chainId: 6343 },
  policy,
  validFrom: 1,
  expiresAt: 4_000_000_000,
};
const scope = {
  ...host,
  communityId: selection.communityId,
  transactionHash: txReceipt.transactionHash,
  profileHash: h("profile"),
  grantSha256: hashJson(grant),
  selectionDigest: h("selection"),
  admissionReference: "fixture-admission",
  pinCustody: "community",
};
const sealDigest = h("seal");
const commitment = h("managed-install");
const dns = {
  selection: { hostname: "music.example", name: selection.name },
  serverIpv4: "203.0.113.10",
  challenge: { txtName: "_pirate-challenge.music.example", value: "fixture-txt", expiresAt: Date.now() + 600_000 },
  control: "verified",
  verifiedHostname: "music.example",
  routing: "answers",
  routingAddresses: ["203.0.113.10"],
};
const idle = { prepared: false, live: false, pending: false, transactionHash: null, confirmedOnChain: false };
const freshView = {
  schema: "pirate.web2-wizard-view/1",
  phase: "empty",
  busy: false,
  selection: null,
  communityAddress: null,
  observation: null,
  publishing: null,
  installPlan: null,
  enrollment: null,
  installationApproved: false,
  installationUnconfirmed: false,
  registrationRetryRequired: false,
  revision: 1,
  activation: idle,
  dns,
  controllerAuthorized: false,
  installationAvailable: true,
  policy: { chainId: 6343, serviceOrigin: "https://service.example", controllerInitialWei: "0", publisherInitialWei: "0" },
  signingOrigin: "https://wallet.example",
  serverPublisher: { address: publisher, custodyBindingDigest: h("custody") },
  fundingAvailable: false,
  fundingAuthorized: false,
};
const selectedView = { ...freshView, phase: "prepared", selection, challenge: { domain, message } };
const planView = {
  ...selectedView,
  controllerAuthorized: true,
  enrollmentStep: "install",
  installPlan: {
    ...host,
    binding: { planId: host.planId, generation: 1 },
    summary: { ...selection, registrationTransaction: null },
  },
};
const runningView = {
  ...planView,
  phase: "running",
  enrollmentStep: "registered",
  installationApproved: true,
  installationReselectionAvailable: true,
  observation: { ...host, state: "running" },
  enrollment: {
    enrollmentId: message.enrollmentId,
    communityId: selection.communityId,
    installationId: selection.installationId,
    configurationUri: selection.configurationUri,
    operations: [{ kind: "registration", state: "consumed", transactionHash: txReceipt.transactionHash, receipt: txReceipt }],
  },
};
const authorization = {
  schema: "pirate.owner-publishing-authorization/2",
  communityId: selection.communityId,
  ownerWallet: controller,
  policy,
  validFrom: grant.validFrom,
  expiresAt: grant.expiresAt,
};
const typedData = {
  domain: { name: "Pirate Owner Publishing Authorization", version: "2", ...domain },
  primaryType: "OwnerPublishingAuthorization",
  types: {
    OwnerPublishingAuthorization: [
      { name: "schema", type: "string" },
      { name: "communityId", type: "bytes32" },
      { name: "ownerWallet", type: "address" },
      { name: "policyVersion", type: "string" },
      { name: "policySha256", type: "bytes32" },
      { name: "validFrom", type: "uint64" },
      { name: "expiresAt", type: "uint64" },
    ],
  },
  message: {
    schema: authorization.schema,
    communityId: selection.communityId,
    ownerWallet: controller,
    policyVersion: policy.version,
    policySha256: policy.sha256,
    validFrom: "1",
    expiresAt: "4000000000",
  },
};
const preparedPublishing = {
  authorized: false,
  attached: false,
  grantAttached: false,
  live: true,
  pending: false,
  activationPending: false,
  authorization,
  typedData,
  requestDigest: hashJson(typedData),
  selection: { selectionDigest: scope.selectionDigest, grant: { sha256: scope.grantSha256, ...grant } },
};
const publishingView = {
  ...runningView,
  publishing: { ...preparedPublishing, authorized: true, attached: true, grantAttached: true },
  activation: { ...idle, prepared: true, requestDigest: h("batch"), batch: {} },
};
const fullBinding = {
  scope: "service-wide",
  target: {
    prefix: "fixture",
    accountId: "a".repeat(32),
    workerId: "b".repeat(32),
    databaseId: "11111111-2222-3333-4444-555555555555",
    packageDigest: h("package"),
  },
  hostPolicyHash: h("host-policy"),
  issuerHash: h("issuer"),
  configurationSha256: h("configuration"),
  registrar: registrarAddress,
  registrarRevision: "9",
  origin: selection.origin,
  hostInstallationId: host.installationId,
  serviceOrigin: freshView.policy.serviceOrigin,
  communityId: selection.communityId,
  directoryInstallationId: selection.installationId,
  controller,
  publisher,
  chainId: 6343,
  directory: domain.verifyingContract,
  enrollmentId: message.enrollmentId,
  communityKey: message.communityKey,
  configUri: selection.configurationUri,
  commitment: message.registrationCommitment,
  policyHash: message.policyHash,
  noticeSha256: message.noticeSha256,
};
const armedReport = {
  binding: fullBinding,
  review: h("review"),
  pending: null,
  phase: "armed",
  originalHash: null,
};
const closedReport = {
  binding: fullBinding,
  review: h("review"),
  pending: { nonce: 1, requestHash: h("request") },
  phase: "closed",
  originalHash: null,
  registration: {
    ...txReceipt,
    communityId: selection.communityId,
    nonce: 1,
    safeBlockNumber: "13",
    safeBlockHash: txReceipt.blockHash,
  },
};

test("CLI subprocess generates all five STEP-ready.json files accepted by wizard-driver-handoff.ts", async (t) => {
  const root = makePrivateDir("handoff-e2e-");
  const handoffDir = join(root, "handoff");
  const evidenceDir = join(root, "evidence");
  mkdirSync(handoffDir, { mode: 0o700 });
  mkdirSync(evidenceDir, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dnsReceiptFile = writePrivate(join(evidenceDir, "dns-receipt.json"), {
    hostname: "music.example",
    txtName: dns.challenge.txtName,
    txtValue: dns.challenge.value,
    serverIpv4: dns.serverIpv4,
    routingAddresses: [dns.serverIpv4],
  });
  const armedFile = writePrivate(join(evidenceDir, "armed.json"), armedReport);
  const closedFile = writePrivate(join(evidenceDir, "closed.json"), closedReport);
  const handback = {
    schema: "pirate.managed-install-handback/1",
    installationId: host.installationId,
    serviceStopped: true,
    agentStopped: true,
    leaseReleased: true,
    evidenceDigest: h("stop"),
  };
  const handbackFile = writePrivate(join(evidenceDir, "handback.json"), handback);
  const sealFile = writePrivate(join(evidenceDir, "seal.json"), {
    action: "seal",
    commitment,
    targetDigest: h("seal-target"),
    sealDigest,
  });
  const deliveryFile = writePrivate(join(evidenceDir, "delivery-receipt.json"), {
    commitment,
    sealDigest,
    handbackDigest: hashJson(handback),
    recordDigest: h("record"),
    credentialDigest: h("role"),
  });
  const restartFile = writePrivate(join(evidenceDir, "restart.json"), {
    serviceRunning: true,
    agentRunning: true,
    agentStartedFirst: true,
    recordDigest: h("record"),
    credentialDigest: h("role"),
    evidenceDigest: h("restart"),
  });
  const scopeFile = writePrivate(join(evidenceDir, "scope.json"), scope);
  const attachFile = writePrivate(join(evidenceDir, "attach.json"), {
    action: "attach",
    commitment,
    targetDigest: h("attach-target"),
  });
  const healthFile = writePrivate(join(evidenceDir, "health-receipt.json"), {
    action: "health",
    commitment,
    targetDigest: h("health-target"),
  });

  // Exercise dns-ready through real runWizardDriverFlow hold.
  const dnsDir = join(root, "dns-handoff");
  mkdirSync(dnsDir, { mode: 0o700 });
  const dnsScreens = ["Name your community", "Connect storage", "Domains", "Add a domain", "Connect your domain",
    "Domains", "Connect speech"];
  let dnsScreen = 0;
  const unexpected = async (): Promise<never> => assert.fail("unexpected operation");
  const dnsBrowser: DriverBrowserSession = {
    allowMutations: () => {},
    activationHeld: () => false,
    observeInstallation: unexpected,
    preparePublishing: unexpected,
    goto: async () => {},
    hasPairingForm: async () => true,
    submitPairingCode: async () => true,
    currentHeading: async () => dnsScreens[dnsScreen]!,
    hasStoppedAlert: async () => false,
    fillField: async () => {},
    clickButton: async () => { dnsScreen++; },
    clickButtonAndWaitAction: async () => { dnsScreen++; return { ok: true, status: 200 }; },
    clickButtonAndWaitPopup: unexpected,
    promptClosed: () => false,
    close: async () => {},
    readState: async () => ({
      ok: true,
      snapshot: {
        csrf: "fixture",
        view: {
          ...freshView,
          mediaStorage: { state: dnsScreen < 2 ? "empty" : "saved" },
          dns: dnsScreen < 4
            ? null
            : {
                ...dns,
                selection: { hostname: "music.example", name: "Test" },
                control: dnsScreen >= 5 ? "verified" : "pending",
                verifiedHostname: dnsScreen >= 5 ? "music.example" : null,
              },
        },
      },
    }),
  };
  const dnsResult = await runWizardDriverFlow({
    origin: "http://127.0.0.1:8000",
    input: { mode: "fresh", pairingCode: "fixture", communityName: "Test", domain: "music.example", handoffDirectory: dnsDir,
      filebaseKey: "fixture-storage-key" },
    sound: false,
    promptTimeoutMs: 1000,
    stepTimeoutMs: 1000,
    pollIntervalMs: 1,
    browser: dnsBrowser,
    emit(event) {
      if (event.event === "hold" && event.step === "dns") {
        const res = runCli([
          "dns-ready",
          "--handoff-dir", dnsDir,
          "--checkpoint", event.checkpoint!,
          "--receipt", dnsReceiptFile,
        ]);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(statSync(join(dnsDir, "dns-ready.json")).mode & 0o777, 0o600);
      }
    },
    notify: unexpected,
  });
  assert.equal(dnsResult.reason, "missing_input");
  assert.equal(dnsScreen, dnsScreens.length - 1, "setup stops at the missing speech key");

  // Exercise enrollment-ready, registration-ready, delivery-ready, and health-ready end to end.
  const stages = [
    ["Connect your wallet", freshView],
    ["Register your community", { ...selectedView, enrollmentStep: "approve" }],
    ["Install on this server", planView],
    ["Turn on publishing", runningView],
    ["Turn on Study, Karaoke, and Dance", publishingView],
    ["Your community is live", { ...publishingView, activation: { ...publishingView.activation, live: true, confirmedOnChain: true, transactionHash: h("activity") } }],
  ] as const;
  let index = 0;
  let open = false;
  let reads = 0;
  let observed = false;
  let reviewed = false;
  let healthy = false;
  let remounted = false;
  let revision = 1;
  let mountedRevision = 1;
  const events: DriverEvent[] = [];

  const browser: DriverBrowserSession = {
    allowMutations: () => {},
    activationHeld: () => index === 4 && !remounted,
    observeInstallation: async () => { revision++; observed = true; return true; },
    preparePublishing: async () => { revision++; reviewed = true; return true; },
    goto: async () => { mountedRevision = revision; if (index === 4) remounted = true; },
    hasPairingForm: async () => true,
    submitPairingCode: async () => true,
    currentHeading: async () => (index === 4 && !remounted ? "Setup stopped" : stages[index]![0]),
    hasStoppedAlert: async () => false,
    fillField: unexpected,
    clickButton: unexpected,
    clickButtonAndWaitAction: unexpected,
    close: async () => {},
    async clickButtonAndWaitPopup(_label, _timeout, checkpoint?: (stillReserved: () => boolean) => Promise<void>) {
      if (index === 3) {
        assert(observed && reviewed && mountedRevision === revision);
        if (checkpoint) {
          try { await checkpoint(() => true); }
          catch { return false; }
        }
      } else {
        assert.equal(checkpoint, undefined);
      }
      if (index === 4) assert(!healthy && remounted);
      open = true;
      return true;
    },
    promptClosed: () => open && index === 2 && reads >= 1,
    async readState() {
      if (open && index === 2 && reads === 0) {
        reads = 1;
        return { ok: true, snapshot: { csrf: "fixture-csrf", view: { ...planView, busy: true } } };
      }
      if (open && ++reads === 2) {
        index++;
        open = false;
        reads = 0;
      }
      if (index === 3 && observed) {
        return {
          ok: true,
          snapshot: {
            csrf: "fixture-csrf",
            view: { ...runningView, activation: idle, publishing: reviewed ? structuredClone(preparedPublishing) : null, revision },
          },
        };
      }
      const view = stages[index]![1];
      if (index === 4 && !remounted) {
        return { ok: true, snapshot: { csrf: "fixture-csrf", view: { ...publishingView, activation: idle, revision: 2 } } };
      }
      return { ok: true, snapshot: { csrf: "fixture-csrf", view: observed ? { ...view, revision: 2 } : view } };
    },
  };

  const flowOptions = {
    origin: "http://127.0.0.1:8000",
    sound: true,
    promptTimeoutMs: 2000,
    stepTimeoutMs: 2000,
    pollIntervalMs: 1,
    browser,
    notify: async () => true,
    emit(event: DriverEvent) {
      events.push(event);
      if (event.event !== "hold") return;
      if (event.step === "enrollment") {
        const res = runCli([
          "enrollment-ready",
          "--handoff-dir", handoffDir,
          "--checkpoint", event.checkpoint!,
          "--report", armedFile,
        ]);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(statSync(join(handoffDir, "enrollment-ready.json")).mode & 0o777, 0o600);
      } else if (event.step === "registration") {
        const res = runCli([
          "registration-ready",
          "--handoff-dir", handoffDir,
          "--checkpoint", event.checkpoint!,
          "--report", closedFile,
        ]);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(statSync(join(handoffDir, "registration-ready.json")).mode & 0o777, 0o600);
      } else if (event.step === "health") {
        const res = runCli([
          "health-ready",
          "--handoff-dir", handoffDir,
          "--checkpoint", event.checkpoint!,
          "--attach", attachFile,
          "--health", healthFile,
          "--scope", scopeFile,
        ]);
        assert.equal(res.status, 0, res.stderr);
        assert.equal(statSync(join(handoffDir, "health-ready.json")).mode & 0o777, 0o600);
        healthy = true;
      }
    },
  };

  const first = await runWizardDriverFlow({
    ...flowOptions,
    input: {
      mode: "fresh",
      pairingCode: "fixture-code",
      handoffDirectory: handoffDir,
      domain: "music.example",
      communityName: selection.name,
    },
  });
  assert.equal(first.exitCode, 5);
  const deliveryCheckpoint = events.at(-1)!.checkpoint!;
  const deliveryRes = runCli([
    "delivery-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", deliveryCheckpoint,
    "--commitment", commitment,
    "--handback", handbackFile,
    "--seal", sealFile,
    "--delivery", deliveryFile,
    "--restart", restartFile,
    "--scope", scopeFile,
  ]);
  assert.equal(deliveryRes.status, 0, deliveryRes.stderr);
  assert.equal(statSync(join(handoffDir, "delivery-ready.json")).mode & 0o777, 0o600);

  const resumed = await runWizardDriverFlow({
    ...flowOptions,
    input: {
      mode: "resume",
      pairingCode: "fixture-resume-code",
      handoffDirectory: handoffDir,
      checkpoint: deliveryCheckpoint,
      commitment,
    },
  });
  assert.equal(resumed.exitCode, 0);
  assert.equal(events.at(-1)?.event, "complete");
});

test("enrollment-request projects the four-field request without exporting Wizard secrets", async (t) => {
  const root = makePrivateDir("handoff-req-");
  const deploymentDir = join(root, "deployment");
  const journalDir = join(root, "journal");
  const outDir = join(root, "out");
  mkdirSync(deploymentDir, { mode: 0o700 });
  mkdirSync(journalDir, { mode: 0o700 });
  mkdirSync(outDir, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const communityKey = h("k1-community-key");
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = h("k1-directory-install");
  const hostInstallationId = "host-k1";
  const noticeSha256 = h("k1-notice");
  const profile = {
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory: directoryAddress,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "b".repeat(40),
    deploymentBlock: "12345",
    communityId,
    communityKey,
    installationId,
  };
  const config = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: directoryAddress,
    communityId,
    communityKey,
    installationId,
    configurationRevision: 1,
    postsContract,
    controller,
    publisher,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: { label: "Example", origin: "https://music.example" },
    feed: { endpoint: "https://music.example/api/feed", signingKeyId: "feed-key-1" },
    policies: {
      admission: { version: RELEASE_POLICY, sha256: RELEASE_POLICY_HASH },
      moderationSigner,
    },
    publisherRevocations: [],
  };
  const uri = (await preparePin(new TextEncoder().encode(canonical(config)), "application/json")).uri;
  const keys = generateKeyPairSync("ed25519");
  const trust = {
    keyId: "issuer-k1",
    spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const hostPolicy = signRecord(
    {
      schema: "pirate.web2-runtime-binding-policy/1",
      installationId: hostInstallationId,
      graph: { installationId: hostInstallationId },
      target: { installationId: hostInstallationId },
      origin: config.app.origin,
      publisherCustody: { publisher },
      preassignedCommunityKey: communityKey,
      issuedAt: 1,
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
    trust,
    keys.privateKey.export({ format: "der", type: "pkcs8" }),
  );
  const target = {
    accountId: "a".repeat(32),
    workerId: "b".repeat(32),
    databaseId: "11111111-2222-3333-4444-555555555555",
    projectId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
    registrarReference: "REGISTRAR_KEY",
    packageDigest: h("k1-package"),
  };

  const targetFile = writePrivate(join(root, "target.json"), target);
  const trustFile = writePrivate(join(root, "trust.json"), trust);
  const hostPolicyFile = writePrivate(join(root, "host-policy.json"), hostPolicy);
  const servicePolicyFile = writePrivate(join(root, "service-policy.json"), { noticeSha256 });
  const wizardPlanFile = writePrivate(join(root, "wizard-plan.json"), {
    cookie: "secret-wizard-cookie",
    invitation: "secret-invite-code",
    controllerSignature: "0xdeadbeef",
    csrf: "secret-csrf",
    plan: { profile, config, uri, controllerSignature: "0xdeadbeef" },
  });
  const outFile = join(outDir, "enrollment-req.json");

  const res = runCli([
    "enrollment-request",
    "--deployment", deploymentDir,
    "--journal", journalDir,
    "--target", targetFile,
    "--trust", trustFile,
    "--host-policy", hostPolicyFile,
    "--wizard-plan", wizardPlanFile,
    "--service-policy", servicePolicyFile,
    "--out", outFile,
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(statSync(outFile).mode & 0o777, 0o600);

  const rawOut = readFileSync(outFile, "utf8");
  for (const secret of ["secret-wizard-cookie", "secret-invite-code", "0xdeadbeef", "secret-csrf"]) {
    assert(!rawOut.includes(secret), `exported forbidden field ${secret}`);
  }
  const projected = JSON.parse(rawOut) as Record<string, any>;
  assert.deepEqual(Object.keys(projected).sort(), ["deployment", "journal", "selection", "target"]);
  assert.deepEqual(Object.keys(projected.selection).sort(), ["hostInstallationId", "hostPolicy", "preparation", "trust"]);
  assert.deepEqual(Object.keys(projected.selection.preparation).sort(), ["config", "noticeSha256", "profile", "uri"]);
  assert.equal(projected.selection.hostInstallationId, hostInstallationId);
  assert.equal(projected.selection.preparation.profile.deploymentBlock, "12345");
  assert.equal(projected.selection.preparation.uri, uri);
  assert.equal(projected.selection.preparation.noticeSha256, noticeSha256);

  // EEXIST conflict on --out fails closed.
  const conflict = runCli([
    "enrollment-request",
    "--deployment", deploymentDir,
    "--journal", journalDir,
    "--target", targetFile,
    "--trust", trustFile,
    "--host-policy", hostPolicyFile,
    "--wizard-plan", wizardPlanFile,
    "--service-policy", servicePolicyFile,
    "--out", outFile,
  ]);
  assert.equal(conflict.status, 2);
  assert.equal(parseError(conflict.stderr), "handoff_already_exists");

  // Wrong CID in wizard-plan fails closed.
  const badCidPlan = writePrivate(join(root, "bad-cid-plan.json"), {
    plan: { profile, config, uri: "ipfs://bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku" },
  });
  const badCid = runCli([
    "enrollment-request",
    "--deployment", deploymentDir,
    "--journal", journalDir,
    "--target", targetFile,
    "--trust", trustFile,
    "--host-policy", hostPolicyFile,
    "--wizard-plan", badCidPlan,
    "--service-policy", servicePolicyFile,
    "--out", join(outDir, "bad-cid.json"),
  ]);
  assert.equal(badCid.status, 2);
  assert.equal(parseError(badCid.stderr), "configuration_cid_mismatch");
  assert(!existsSync(join(outDir, "bad-cid.json")));
});

test("negative controls fail closed without writing STEP-ready.json", (t) => {
  const root = makePrivateDir("handoff-neg-");
  const handoffDir = join(root, "handoff");
  const evidenceDir = join(root, "evidence");
  mkdirSync(handoffDir, { mode: 0o700 });
  mkdirSync(evidenceDir, { mode: 0o700 });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dnsHandoff = {
    schema: "pirate.wizard-driver-handoff/1",
    step: "dns",
    requestId: "req-dns-1",
    challenge: dns.challenge,
    selection: dns.selection,
    serverIpv4: dns.serverIpv4,
  };
  writePrivate(join(handoffDir, "dns.json"), dnsHandoff);
  const dnsCheckpoint = hashJson(dnsHandoff);
  const validReceipt = writePrivate(join(evidenceDir, "dns-receipt.json"), {
    hostname: dns.selection.hostname,
    txtName: dns.challenge.txtName,
    txtValue: dns.challenge.value,
    serverIpv4: dns.serverIpv4,
    routingAddresses: [dns.serverIpv4],
  });

  // 1. Mismatched checkpoint
  const wrongCheckpoint = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", h("wrong-checkpoint"),
    "--receipt", validReceipt,
  ]);
  assert.equal(wrongCheckpoint.status, 2);
  assert.equal(parseError(wrongCheckpoint.stderr), "handoff_checkpoint_mismatch");
  assert(!existsSync(join(handoffDir, "dns-ready.json")));

  // 2. Extra key in receipt
  const extraKeyReceipt = writePrivate(join(evidenceDir, "extra-key.json"), {
    hostname: dns.selection.hostname,
    txtName: dns.challenge.txtName,
    txtValue: dns.challenge.value,
    serverIpv4: dns.serverIpv4,
    routingAddresses: [dns.serverIpv4],
    extra: true,
  });
  const extraKey = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", extraKeyReceipt,
  ]);
  assert.equal(extraKey.status, 2);
  assert.equal(parseError(extraKey.stderr), "invalid_fields");
  assert(!existsSync(join(handoffDir, "dns-ready.json")));

  // 3. Symlinked receipt and symlinked handoff directory
  const symlinkReceipt = join(evidenceDir, "dns-link.json");
  symlinkSync(validReceipt, symlinkReceipt);
  const symFile = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", symlinkReceipt,
  ]);
  assert.equal(symFile.status, 2);
  assert.equal(parseError(symFile.stderr), "backend_file_not_canonical");
  assert(!existsSync(join(handoffDir, "dns-ready.json")));

  const symlinkDir = join(root, "handoff-link");
  symlinkSync(handoffDir, symlinkDir);
  const symDir = runCli([
    "dns-ready",
    "--handoff-dir", symlinkDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", validReceipt,
  ]);
  assert.equal(symDir.status, 2);
  assert.equal(parseError(symDir.stderr), "backend_path_not_canonical");

  // 4. Non-private mode (0644 file and 0755 directory)
  const worldReadableReceipt = writePrivate(join(evidenceDir, "public-receipt.json"), {
    hostname: dns.selection.hostname,
    txtName: dns.challenge.txtName,
    txtValue: dns.challenge.value,
    serverIpv4: dns.serverIpv4,
    routingAddresses: [dns.serverIpv4],
  });
  chmodSync(worldReadableReceipt, 0o644);
  const nonPrivateFile = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", worldReadableReceipt,
  ]);
  assert.equal(nonPrivateFile.status, 2);
  assert.equal(parseError(nonPrivateFile.stderr), "backend_private_file_required");

  const publicDir = join(root, "public-handoff");
  mkdirSync(publicDir, { mode: 0o755 });
  chmodSync(publicDir, 0o755);
  writePrivate(join(publicDir, "dns.json"), dnsHandoff);
  const nonPrivateDir = runCli([
    "dns-ready",
    "--handoff-dir", publicDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", validReceipt,
  ]);
  assert.equal(nonPrivateDir.status, 2);
  assert.equal(parseError(nonPrivateDir.stderr), "backend_private_directory_required");

  // 5. Missing evidence
  const missingEvidence = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", join(evidenceDir, "does-not-exist.json"),
  ]);
  assert.equal(missingEvidence.status, 2);
  assert.equal(parseError(missingEvidence.stderr), "handoff_evidence_missing");

  // 6. Wrong digest on delivery-ready
  const deliveryHandoff = {
    schema: "pirate.wizard-driver-handoff/1",
    step: "delivery",
    requestId: "req-delivery-1",
    original: {
      ...host,
      binding: {
        scope: "service-wide",
        origin: selection.origin,
        controller,
        publisher,
        serviceOrigin: freshView.policy.serviceOrigin,
        hostInstallationId: host.installationId,
        communityId: selection.communityId,
        directoryInstallationId: selection.installationId,
        chainId: 6343,
        directory: domain.verifyingContract,
        communityKey: message.communityKey,
        enrollmentId: message.enrollmentId,
        configUri: selection.configurationUri,
        commitment: message.registrationCommitment,
        policyHash: message.policyHash,
        noticeSha256: message.noticeSha256,
      },
      identity: h("identity"),
      transactionHash: txReceipt.transactionHash,
      blockHash: txReceipt.blockHash,
      blockNumber: txReceipt.blockNumber,
      enrollmentDigest: h("enrollment-digest"),
    },
    review: h("review"),
    registration: closedReport.registration,
    pending: closedReport.pending,
  };
  writePrivate(join(handoffDir, "delivery.json"), deliveryHandoff);
  const deliveryCheckpoint = hashJson(deliveryHandoff);
  const handback = {
    schema: "pirate.managed-install-handback/1",
    installationId: host.installationId,
    serviceStopped: true,
    agentStopped: true,
    leaseReleased: true,
    evidenceDigest: h("stop"),
  };
  const wrongDigest = runCli([
    "delivery-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", deliveryCheckpoint,
    "--commitment", commitment,
    "--handback", writePrivate(join(evidenceDir, "hb.json"), handback),
    "--seal", writePrivate(join(evidenceDir, "sl.json"), { action: "seal", commitment, sealDigest }),
    "--delivery", writePrivate(join(evidenceDir, "dl.json"), {
      commitment,
      sealDigest: h("wrong-seal-digest"),
      handbackDigest: hashJson(handback),
      recordDigest: h("record"),
      credentialDigest: h("role"),
    }),
    "--restart", writePrivate(join(evidenceDir, "rs.json"), {
      serviceRunning: true,
      agentRunning: true,
      agentStartedFirst: true,
      recordDigest: h("record"),
      credentialDigest: h("role"),
      evidenceDigest: h("restart"),
    }),
    "--scope", writePrivate(join(evidenceDir, "sc.json"), scope),
  ]);
  assert.equal(wrongDigest.status, 2);
  assert.equal(parseError(wrongDigest.stderr), "delivery_receipt_mismatch");
  assert(!existsSync(join(handoffDir, "delivery-ready.json")));

  // 7. EEXIST conflict when STEP-ready.json already exists
  const firstWrite = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", validReceipt,
  ]);
  assert.equal(firstWrite.status, 0, firstWrite.stderr);
  const originalContent = readFileSync(join(handoffDir, "dns-ready.json"), "utf8");
  const secondWrite = runCli([
    "dns-ready",
    "--handoff-dir", handoffDir,
    "--checkpoint", dnsCheckpoint,
    "--receipt", validReceipt,
  ]);
  assert.equal(secondWrite.status, 2);
  assert.equal(parseError(secondWrite.stderr), "handoff_already_exists");
  assert.equal(readFileSync(join(handoffDir, "dns-ready.json"), "utf8"), originalContent);
});
