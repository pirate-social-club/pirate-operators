import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { AUTHORITATIVE_ANSWER, decode, encode, type Answer } from "@dnsquery/dns-packet";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse, type Request as MiniflareRequest } from "miniflare";
import { initializeWeb2Schema, type Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import type { CommunityFeed } from "../packages/community/application-api.ts";
import { filebasePinLs } from "./fixtures/filebase-pin-ls.ts";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { canonicalDigest, readPrivateJSON, verifyRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import { attendedCommand, type AttendedReceiver } from "../deploy/linux/web2-attended-import.ts";
import { registrationIngress } from "./fixtures/origin-signer.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";
import { createProductionWeb2BootstrapInputs, hostPublishingDelivery } from "../deploy/linux/web2-production-bootstrap.ts";
import { createWeb2TelegramSetup } from "../apps/community-wizard/server/web2-telegram-setup.ts";
import { communityTelegramService } from "../deploy/linux/community-telegram-service.ts";
import { communityTelegramSocket } from "../deploy/linux/community-release-path.ts";
import { openInstalledCommunitySpeech } from "../deploy/linux/community-speech-bootstrap.ts";
import { openInstalledCommunityTelegram } from "../deploy/linux/community-telegram-bootstrap.ts";
import { fetchCommunitySpeechSocket } from "../deploy/linux/community-speech-socket.ts";
import { journalFixture } from "./telegram-fixture.ts";
import { fetchCommunityTelegramSocket, listenCommunityTelegram } from "../deploy/linux/community-telegram-socket.ts";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  applyWeb2TelegramToGraph,
  verifyWeb2TelegramSecretCustody,
  web2TelegramIsWizardManaged,
  web2TelegramUsesSpeechService,
  type Web2TelegramPolicySelection,
} from "../deploy/linux/web2-telegram-release.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { preparePin, publicGateways } from "../packages/community/ipfs.ts";
import { keccak256, serializeTransaction, type Hex } from "viem";
import { provisionWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { initializeWeb2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { authenticateWeb2InstallEnrollment, type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { web2TargetDigest } from "../deploy/linux/web2-runtime-binding.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import type { InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import type { Web2PublishingActivation } from "../packages/community/web2-publishing-activation.ts";
import { ownerGrantDigest } from "../packages/release/owner-grant.ts";
import { managedServicesFixture } from "./fixtures/managed-first-song-services.ts";
import { pairedNamedOrigin } from "./fixtures/paired-named-origin.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";
import { elevenLabsAccepts } from "./fixtures/elevenlabs.ts";

// Use the fresh Web2 base and overlays. The numbered migrations alone omit
// the catalog read by the Linux Worker's first public feed request.
async function initializePairedApplication(db: D1Database, nativeOriginal: string, artifactDigest: Hex) {
  const directory = "apps/community-wizard/infra/migrations";
  const names = communityMigrations(await readdir(directory), {
    rewards: true, ownerPublishing: true, v4: true, rewardClosure: true, media: true, dance: true, studyGraderV5: true,
  });
  const split = async (root: string, files: string[], ...profile: string[]): Promise<Web2SchemaPlan["overlays"]> => {
    const { stdout } = await promisify(execFile)("/usr/bin/python3",
      ["-B", "deploy/linux/split-migrations.py", root, JSON.stringify(files), ...profile]);
    return JSON.parse(stdout);
  };
  const migrations = await split(directory, names);
  await db.batch(migrations.flatMap(row => row.statements.map(sql => db.prepare(sql))));
  const overlays = await split(process.cwd(), [
    "packages/community/catalog-phase-rebuild.sql",
    "packages/community/catalog-obligation.sql",
    "packages/community/native-business.sql",
  ], "web2-first-song/1");
  await initializeWeb2Schema(db, { schema: "pirate.linux-web2-schema/1", overlays }, artifactDigest.slice(2));
  await initializeWeb2NativeOriginal(db, nativeOriginal);
}

async function assertEmptyFeed(worker: Miniflare, origin: string, communityId: Hex) {
  const response = await worker.dispatchFetch(origin + "/api/feed");
  assert.equal(response.status, 200, await response.clone().text());
  const feed = await response.json() as CommunityFeed;
  assert.equal(feed.schema, "pirate.community-feed/1");
  assert.equal(feed.communityId, communityId);
  assert.deepEqual(feed.posts, []);
}

for (const mode of ["DNS", "ENS", "HNS"] as const)
test("production paired setup " + mode + " recovers the registrar's original after a lost prepare reply", async (t) => {
  // Miniflare's optional Request.cf metadata download has no role in this local proof.
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-proof-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const installed = await services.linuxInputs();
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const named = mode === "DNS" ? undefined
    : await pairedNamedOrigin(evidence, policy, installed.installationId, mode === "ENS" ? "ens" : "hns");
  const hostname = named ? new URL(named.origin).hostname : "wizard-community.example", ipv4 = "203.0.113.10";
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  const questions: string[] = [];
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      questions.push(q.type + " " + q.name);
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    socket.send(encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise<void>((done) => socket.close(done)));
  resolver.setServers(["127.0.0.1:" + socket.address().port]);

  // Simulate only Filebase and its public gateway. The real registrar independently
  // retrieves the uploaded bytes via the local fixture's HTTP content gateway.
  const token = randomBytes(32).toString("hex"), added: string[] = [];
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (publicGateways.some(gateway => url.origin === gateway) && request.method === "GET") {
      assert.match(url.pathname, /^\/ipfs\/[a-z0-9]+$/);
      return fetch(services.chain.deployment.ipfsGateways[0] + url.pathname, { redirect: "error" });
    }
    assert.equal(url.origin, "https://rpc.filebase.io");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization") === "Bearer " + token, true);
    if (url.pathname === "/api/v0/pin/ls")
      return filebasePinLs(url, added);
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer()), pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    services.chain.contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  const speechKey = "sk_fixture_production_speech_" + randomBytes(8).toString("hex");
  const speechTransport = async (request: Request) =>
    request.headers.get("xi-api-key") === speechKey
      ? elevenLabsAccepts(request)
      : new Response("refused", { status: 401 });
  // What the owner reads before the first approval comes from the signed policy, never from a command.
  const comments = { DNS: undefined, ENS: { enabled: false }, HNS: { requested: true } }[mode];
  const applicationBindings = comments ? [{ name: "SONG_ENGAGEMENT_PROFILE_JSON", text: JSON.stringify(comments) }] : [];
  let configPath: string | undefined;
  wizard = await hostedWizardFixture({
    observeInstallationAttempts: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async open({ directory, deployment, configuration, notice, transport }) {
        if (!configPath) {
          // Sign just the metadata consumed at factory startup. There is no executable
          // release, installer admission, or package signing in this setup-only proof.
          const artifactDigest = hashText("disposable bootstrap artifact reference");
          const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          configPath = join(directory, "backend.json");
          await writeFile(configPath, canonical({
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId, applicationBindings, secretBindings: [], actors: [] },
              target: { installationId: installed.installationId }, origin: "https://" + hostname,
              ...(named ? { ingress: named.ingress } : {}),
              currentAdmissionFile: join(directory, "admission.json"), bindingDirectory: directory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: join(directory, "signing") },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            speech: { keyRef: "community-speech", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          }), { mode: 0o600, flag: "wx" });
        }
        return createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: installed.transport,
          ...(!named ? { dnsResolver: resolver } : {}),
          pinTransport, contentTransport: pinTransport, speechTransport,
        }, named?.forInstallation);
      },
    },
  });
  const f = wizard;
  const denied = await f.raw("GET", "/api/web2/state", undefined, { pair: false });
  assert.equal(denied.status, 403);
  assert.equal((await f.raw("GET", "/api/web2/state", undefined, { host: hostname })).status, 403);
  assert.equal((await f.raw("POST", "/api/web2/dns-select", {}, { csrf: "incorrect" })).status, 403);
  const initial = await f.state();
  assert.equal(initial.phase, "empty");
  assert.equal(initial.comments, mode === "HNS");
  const preparedInput = { ...f.prepareInput, ...(named ? { communityAddress: named.address } : {}) };
  assert.deepEqual(initial.serverPublisher, {
    address: services.registration.scope.publisher, custodyBindingDigest: services.registration.custody.custodyBindingDigest,
  });
  let verified = initial.dns;
  let challenge = initial.dns?.challenge;
  if (named) {
    assert.equal(initial.dns, null);
    assert.deepEqual(initial.supportedCommunityAddresses, [named.address.kind]);
    assert.equal((await f.post("dns-select", { name: f.communityName, hostname })).status, 503);
    assert.equal((await f.post("prepare", { ...preparedInput, origin: named.origin })).status, 400);
    await f.send("identity-save", { name: f.communityName });
    assert.equal(named.count(), 0);
  } else {
    assert.equal(initial.dns?.control, "unstarted");
    assert.deepEqual(initial.supportedCommunityAddresses, []);
    const unsupported = await f.post("prepare", { ...preparedInput, communityAddress: { kind: "ens", name: "sound.eth" } });
    assert.equal(unsupported.status, 503);
    assert.equal(unsupported.body.code, "web2_origin_issuer_unavailable");
    const other = await f.post("dns-select", { name: f.communityName, hostname: "other.example" });
    assert.equal(other.status, 409);
    assert.equal(other.body.code, "web2_dns_hostname_not_this_server");
    assert.equal((await f.state()).dns?.control, "unstarted");
    const selected = await f.send("dns-select", { name: f.communityName, hostname });
    challenge = selected.dns?.challenge;
    assert(challenge && challenge.expiresAt > Date.now());
    assert.equal(challenge.txtName, txtName);
    assert.equal((await f.send("dns-check", {})).dns?.control, "mismatch");
    const refused = await f.prepareResponse();
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "web2_dns_control_required");
    assert.equal(await f.preparationCount(), 0);
    txtValue = challenge.value;
    verified = (await f.send("dns-check", {})).dns;
    assert.equal(verified?.control, "verified");
    assert.equal(verified.verifiedHostname, hostname);
    assert.deepEqual(verified.routingAddresses, [ipv4]);
    for (const question of ["A " + hostname, "AAAA " + hostname, "TXT " + txtName]) assert(questions.includes(question));
  }
  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");
  const noSpeech = await f.post("prepare", preparedInput);
  assert.equal(noSpeech.status, 409);
  assert.equal(noSpeech.body.code, "web2_speech_credential_required");
  assert.equal(await f.preparationCount(), 0);
  const savedSpeech = await f.send("speech-save", { requestId: randomBytes(16).toString("hex"), apiKey: speechKey, baseGeneration: null });
  assert.equal(savedSpeech.speechCredential?.state, "saved");
  if (named) assert.equal(named.count(), 0);
  else assert(challenge && challenge.expiresAt > Date.now());
  f.dropPrepareReply();
  const lost = await f.send("prepare", preparedInput);
  assert.equal(lost.phase, "unknown");
  assert.equal(lost.challenge, null);
  assert(lost.selection);
  assert.equal(lost.selection.origin, "https://" + hostname);
  const durable = await f.preparationOriginal();
  assert(durable);
  const before = await readPrivateJSON<Journal>(f.journal);
  assert(before.plan);
  assert.equal(before.prepared, null);
  assert.deepEqual(before.plan, JSON.parse(durable.body).plan);
  assert.deepEqual(added, [lost.selection.configurationUri.slice(7)]);

  await f.restart();
  const reopened = await f.state();
  assert.equal(reopened.phase, "unknown");
  assert.deepEqual(reopened.dns, verified);
  assert.deepEqual(reopened.selection, lost.selection);
  if (named) {
    assert.equal(named.count(), 1);
    assert.deepEqual(reopened.communityAddress, named.address);
    assert.equal(reopened.selection?.name, f.communityName);
    assert.deepEqual(questions, []);
  } else assert(challenge && challenge.expiresAt > Date.now());
  const recovered = await f.send("resume-prepare", {});
  assert.equal(recovered.phase, "prepared");
  assert.deepEqual(recovered.selection, lost.selection);
  const after = await readPrivateJSON<Journal>(f.journal);
  assert.deepEqual(after.plan, before.plan);
  assert.deepEqual(after.prepared?.enrollment, JSON.parse(durable.body));
  assert.equal(after.prepared?.enrollmentId, durable.id);
  assert(recovered.challenge);
  assert.deepEqual(recovered.challenge, after.prepared.typedData);
  assert.deepEqual(await f.preparationOriginal(), durable);
  assert.equal(await f.preparationCount(), 1);
  assert.equal(added.length, 1);
  assert.equal(f.broadcasts(), 0);
  assert.equal(f.installationAttempts(), 0);

  const report = join(evidence, "paired-entry.json");
  await writeFile(report, JSON.stringify({
    scope: "Local paired setup through registrar preparation and restart", chainId: policy.deployment.chainId,
    revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    diffSha256: hashText(execFileSync("git", ["diff", "--no-ext-diff", "HEAD"], { encoding: "utf8" })),
    mode, dnsQuestions: questions, verifiedHostname: verified?.verifiedHostname, routingAnswers: verified?.routingAddresses,
    phases: [initial.phase, lost.phase, reopened.phase, recovered.phase], selection: recovered.selection,
    enrollmentId: durable.id, requestHash: durable.request_hash, enrollmentSha256: hashText(durable.body),
    planCommitment: before.plan.commitment, prepareRows: await f.preparationCount(), pinAdds: added.length,
    setupBroadcasts: f.broadcasts(), installationAttempts: f.installationAttempts(),
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});

test("paired prepare succeeds with managed record absent and late grant transport stays closed before consumption", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-latebind-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const installed = await services.linuxInputs();
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const hostname = "wizard-latebind.example", ipv4 = "203.0.113.10";
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    socket.send(encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise<void>((done) => socket.close(done)));
  resolver.setServers(["127.0.0.1:" + socket.address().port]);

  const token = randomBytes(32).toString("hex"), added: string[] = [];
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (publicGateways.some(gateway => url.origin === gateway) && request.method === "GET")
      return fetch(services.chain.deployment.ipfsGateways[0] + url.pathname, { redirect: "error" });
    assert.equal(url.origin, "https://rpc.filebase.io");
    if (url.pathname === "/api/v0/pin/ls")
      return filebasePinLs(url, added);
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer()), pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    services.chain.contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  let grantRequests = 0;
  const countingManagedTransport = async (request: Request) => {
    grantRequests++;
    return installed.transport(request);
  };
  // The signed managed inputs cannot exist before the original registration
  // transaction is produced inside the Wizard, so they are held away for startup.
  const heldInputs = installed.installedInputsFile + ".held";
  const originalInputBytes = await readFile(installed.installedInputsFile);
  await rename(installed.installedInputsFile, heldInputs);
  let capturedFactory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;

  const speechKey = "sk_fixture_production_speech_" + randomBytes(8).toString("hex");
  const speechTransport = async (request: Request) =>
    request.headers.get("xi-api-key") === speechKey
      ? elevenLabsAccepts(request)
      : new Response("refused", { status: 401 });
  let configPath: string | undefined;
  wizard = await hostedWizardFixture({
    observeInstallationAttempts: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async open({ directory, deployment, configuration, notice, transport }) {
        if (!configPath) {
          const artifactDigest = hashText("disposable bootstrap artifact reference");
          const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          configPath = join(directory, "backend.json");
          const sourcePath = "node_modules/viem/_esm/accounts/privateKeyToAccount.js";
          const sourceSha256 = hashText("disposable packaged dependency");
          const backendConfiguration = {
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
              files: { ["source/" + sourcePath]: sourceSha256 },
              sourceHashes: { [sourcePath]: sourceSha256 },
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId, applicationBindings: [], secretBindings: [], actors: [] },
              target: { installationId: installed.installationId }, origin: "https://" + hostname,
              publisherCustody: { keyReference: services.registration.custody.keyReference,
                generation: services.registration.custody.generation, publisher: services.registration.custody.publisher },
              currentAdmissionFile: join(directory, "admission.json"), bindingDirectory: directory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: join(directory, "signing") },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            speech: { keyRef: "community-speech", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          };
          await writeFile(configPath, canonical({
            ...backendConfiguration,
            wizard: { ...backendConfiguration.wizard, issuerPrivateKey: "disposable forbidden field" },
          }), { mode: 0o600, flag: "wx" });
          await assert.rejects(createProductionWeb2BootstrapInputs(configPath), /production_issuer_private_key_refused/);
          await writeFile(configPath, canonical(backendConfiguration), { mode: 0o600 });
          // Recovery precedes both the binding and storage journal readers.
          // A refusal must release the foreground lease for ordinary startup.
          const lock = join(directory, "web2-renewal-cutover.json");
          const mixed = join(directory, "web2-signing-sidecar.json");
          const bound = join(directory, "web2-bound-runtime.json");
          const bytes = JSON.stringify({schema: "pirate.web2-renewal-cutover/1", archiveDigest: "a".repeat(64)}) + "\n";
          await writeFile(mixed, "null", {mode:0o600,flag:"wx"});
          await writeFile(lock, bytes, {mode:0o600,flag:"wx"});
          await writeFile(bound, "{}", {mode:0o600,flag:"wx"});
          const {openForegroundInstallation} = await import("../deploy/linux/web2-service.ts");
          for (const reason of ["web2_renewal_cutover_changed","web2_renewal_bound_release_required"]) {
            const waiting = await createProductionWeb2BootstrapInputs(configPath);
            if (reason === "web2_renewal_cutover_changed") await writeFile(lock, bytes.replace("a".repeat(64),"b".repeat(64)));
            await assert.rejects(openForegroundInstallation(waiting, directory), {code:reason});
            assert.equal(await readFile(mixed,"utf8"),"null");
            await writeFile(lock,bytes);
          }
          await unlink(mixed);
          await unlink(bound);
          await unlink(lock);
        }
        capturedFactory = await createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: countingManagedTransport, dnsResolver: resolver,
          pinTransport, contentTransport: pinTransport,
          speechTransport: async (request: Request) =>
            request.headers.get("xi-api-key") === "sk_fixture_speech_ok"
              ? elevenLabsAccepts(request)
              : new Response("refused", { status: 401 }),
        }); return capturedFactory;
      },
    },
  });
  const f = wizard;
  const initial = await f.state();
  assert.equal(initial.phase, "empty");
  assert.deepEqual(initial.serverPublisher, {
    address: services.registration.scope.publisher, custodyBindingDigest: services.registration.custody.custodyBindingDigest,
  });
  const selected = await f.send("dns-select", { name: f.communityName, hostname });
  txtValue = selected.dns?.challenge?.value ?? "";
  assert(txtValue);
  assert.equal((await f.send("dns-check", {})).dns?.control, "verified");
  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");
  const savedSpeech = await f.send("speech-save", { requestId: randomBytes(16).toString("hex"), apiKey: "sk_fixture_speech_ok", baseGeneration: null });
  assert.equal(savedSpeech.speechCredential?.state, "saved");
  const prepared = await f.prepare();
  assert.equal(prepared.phase, "prepared");
  assert.equal(await f.preparationCount(), 1);

  assert.equal((await f.state()).publishingDelivery, "waiting");
  assert(capturedFactory);
  const grants = capturedFactory.binding.publishing!.grants;
  const scope = structuredClone(services.registration.scope);
  const unavailable = await grants.prepare(structuredClone(scope)).then(
    () => ({ code: "unexpected-success" as string }), (error) => ({ code: (error as { message?: string }).message ?? "unknown" }));
  assert.equal(unavailable.code, "managed_inputs_unavailable");
  await services.mutateCustodyGeneration();
  const mismatched = await grants.prepare(structuredClone(scope)).then(
    () => ({ code: "unexpected-success" as string }), (error) => ({ code: (error as { message?: string }).message ?? "unknown" }));
  assert.equal(mismatched.code, "managed_installed_custody_changed");
  await writeFile(installed.installedInputsFile, originalInputBytes, { mode: 0o600 });
  const preConsumption = await grants.prepare(structuredClone(scope)).then(
    () => ({ code: "unexpected-success" as string }), (error) => ({ code: (error as { message?: string }).message ?? "unknown" }));
  assert.equal(preConsumption.code, "web2_publishing_registration_required");
  assert.equal(grantRequests, 0);

  const report = join(evidence, "paired-latebind.json");
  await writeFile(report, JSON.stringify({
    scope: "Paired prepare with managed inputs absent, late grant refusal and pre-consumption gate",
    phases: [initial.phase, prepared.phase], enrollmentPrepareRows: await f.preparationCount(),
    unavailableRefusal: unavailable.code, mismatchedRefusal: mismatched.code,
    preConsumptionRefusal: preConsumption.code, grantRequests,
    setupBroadcasts: f.broadcasts(),
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});

test("production paired wizard drives consumed registration through managed attach activation and replay", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-positive-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence, deferredOriginal: true });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  t.after(async () => {
    try { await wizard?.close(); } finally { await services.close(); }
  });
  const signingDirectory = join(evidence, "signing");
  const bindingDirectory = join(evidence, "binding");
  const installPlanFile = join(bindingDirectory, "web2-original.json");
  const activationFile = join(bindingDirectory, "web2-publishing-activation.json");
  await mkdir(signingDirectory, { mode: 0o700 });
  await mkdir(bindingDirectory, { mode: 0o700 });
  const installed = await services.linuxInputs({ directory: signingDirectory, installPlanFile, attended: true });
  const initialSocket = await lstat(installed.keyAgentSocket);
  const checkRole = () => installed.key.withSecret("service-auth", 1, async bytes => hashText(Buffer.from(bytes).toString()));
  // Even a syntactically valid signed record planted before admission must not release the dormant credential.
  await assert.rejects(checkRole(), /install_handover_required/);
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const hostname = "wizard-positive.example", ipv4 = "203.0.113.10";
  const origin = "https://" + hostname;
  const artifactDigest = hashText("disposable bootstrap artifact reference");
  const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
  const durableScope = canonicalDigest({ fixture: "ordinary Wizard managed attach", installationId: installed.installationId });
  const nativeRuntimeDirectory = join(evidence, "native");
  const hostFingerprint = "fixture-installation";
  const target: InstalledTarget = {
    installationId: installed.installationId, daemonId: "fixture", docker: "/fixture/docker",
    dockerSha256: "1".repeat(64), socket: "/fixture/docker.sock", dockerConfig: join(evidence, "docker"),
    stateRoot: evidence, maintenanceDirectory: join(evidence, "maintenance"), resourceDirectory: join(evidence, "resources"),
    outputDirectory: join(evidence, "output"), cwd: evidence, environment: {},
    containers: [], hostWriters: [], allowedReadOnlyRoots: [], allowedWritableRoots: [],
  };
  const ingress = publicIngressFrom({
    schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example", upstreamCaFile: join(evidence, "ca.pem"), upstreamCaSha256: "2".repeat(64),
    executable: "/fixture/caddy", executableSha256: "3".repeat(64), configurationFile: join(evidence, "Caddyfile"),
    dataDirectory: join(evidence, "ingress"), httpPort: 80, httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  });
  const targetDigest = web2TargetDigest(target, ingress, nativeRuntimeDirectory);
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      if (q.type === "TXT" && q.name === txtName) answers.push({ ...q, type: "TXT", data: txtValue });
      if (q.type === "A" && q.name === hostname) answers.push({ ...q, type: "A", data: ipv4 });
    }
    socket.send(encode({ type: "response", flags: AUTHORITATIVE_ANSWER, id, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  t.after(() => new Promise<void>((done) => socket.close(done)));
  resolver.setServers(["127.0.0.1:" + socket.address().port]);

  const token = randomBytes(32).toString("hex"), added: string[] = [];
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (publicGateways.some(gateway => url.origin === gateway) && request.method === "GET")
      return fetch(services.chain.deployment.ipfsGateways[0] + url.pathname, { redirect: "error" });
    assert.equal(url.origin, "https://rpc.filebase.io");
    if (url.pathname === "/api/v0/pin/ls")
      return filebasePinLs(url, added);
    assert.equal(url.pathname, "/api/v0/add");
    const file = (await request.formData()).get("file");
    assert(file instanceof File);
    const bytes = new Uint8Array(await file.arrayBuffer()), pin = await preparePin(bytes, "application/json");
    const cid = pin.uri.slice(7);
    added.push(cid);
    services.chain.contents.set(cid, bytes);
    return Response.json({ Hash: cid });
  };

  let grantRequests = 0;
  const countingManagedTransport = async (request: Request) => {
    grantRequests++;
    return installed.transport(request);
  };

  const speechKey = "sk_fixture_production_speech_" + randomBytes(8).toString("hex");
  const speechTransport = async (request: Request) =>
    request.headers.get("xi-api-key") === speechKey
      ? elevenLabsAccepts(request)
      : new Response("refused", { status: 401 });
  let configPath: string | undefined;
  let factory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;
  const authority = {
    client: services.chain.client, send: pinTransport, now: () => BigInt(Math.floor(Date.now() / 1000)),
    deployment: policyDocument(policy).deployment, registrar: policy.registrar,
    registrarRevision: BigInt(policy.registrarRevision), maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
  };
  wizard = await hostedWizardFixture({
    scriptedInstallation: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async retainInstallPlan(draft, scripted) {
        const plan: Web2InstallPlan = {
          schema: "pirate.linux-web2-install-plan/1", planId: scripted.planId,
          installationId: installed.installationId, generation: 1, durableScope, draft,
          releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
          targetDigest, hostFingerprint, enrollment: await authenticateWeb2InstallEnrollment({ ...authority, initialSetup: true }, draft),
          registrationAuthority: {
            registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
            maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds),
          },
        };
        await writeFile(installPlanFile, canonical(installed.provisionSigner(plan)), { flag: "wx", mode: 0o600 });
        await writeFile(activationFile, "", { flag: "wx", mode: 0o600 });
        return {
          ...scripted, planDigest: canonicalDigest(plan),
          binding: {
            generation: plan.generation, planId: plan.planId, durableScope, targetDigest, hostFingerprint,
            releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
          },
        };
      },
      async open({ directory, deployment, configuration, notice, transport }) {
        if (!configPath) {
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          configPath = join(directory, "backend.json");
          await writeFile(configPath, canonical({
            schema: "pirate.production-web2-bootstrap/1", installationId: installed.installationId, controlDirectory,
            trust: installed.trust, bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId, durableScope, applicationBindings: [], secretBindings: [], actors: [] },
              origin, target, ingress, nativeRuntimeDirectory, hostFingerprint,
              publisherCustody: { keyReference: services.registration.custody.keyReference,
                generation: services.registration.custody.generation, publisher: services.registration.custody.publisher },
              currentAdmissionFile: join(bindingDirectory, "admission.json"), bindingDirectory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: signingDirectory },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            speech: { keyRef: "community-speech", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          }), { mode: 0o600, flag: "wx" });
        }
        factory = await createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport, managedTransport: countingManagedTransport, dnsResolver: resolver,
          pinTransport, contentTransport: pinTransport,
          speechTransport: async (request: Request) =>
            request.headers.get("xi-api-key") === "sk_fixture_speech_ok"
              ? elevenLabsAccepts(request)
              : new Response("refused", { status: 401 }),
        });
        return factory;
      },
    },
  });
  const f = wizard;
  let view = await f.send("dns-select", { name: f.communityName, hostname });
  txtValue = view.dns?.challenge?.value ?? "";
  assert(txtValue);
  assert.equal((await f.send("dns-check", {})).dns?.control, "verified");
  const saved = await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  assert.equal(saved.mediaStorage?.state, "saved");
  const savedSpeech = await f.send("speech-save", { requestId: randomBytes(16).toString("hex"), apiKey: "sk_fixture_speech_ok", baseGeneration: null });
  assert.equal(savedSpeech.speechCredential?.state, "saved");
  const beforeAuthorization = await services.chain.rpc("evm_snapshot");
  const baseHeight = BigInt(await services.chain.rpc("eth_blockNumber") as Hex);
  await services.chain.rpc("anvil_mine", ["0x1", "0x0"]);
  view = await f.prepare();
  assert.equal(view.phase, "prepared");
  view = await f.send("authorize", { signature: await f.sign(view.challenge) });
  await f.install();
  await f.mine();
  view = await f.send("reconcile", {});
  const consumed = view.enrollment?.operations.some(
    (operation) => operation.kind === "registration" && operation.state === "consumed");
  assert.equal(consumed, true);
  const registrationOperation = view.enrollment?.operations.find(
    (operation) => operation.kind === "registration" && operation.state === "consumed");
  assert(registrationOperation?.transactionHash);
  // The retained plan was signed before the registrar sent its transaction.
  // Its block alone cannot settle a later registration.
  const approval = verifyRecord(
    await readPrivateJSON<SignedRecord<Web2InstallPlan>>(installPlanFile), installed.trust,
  ).enrollment;
  assert(approval.schema === "pirate.linux-web2-installation-authorization/1" && "includedBlock" in approval);
  const registrationReceipt = await services.chain.client.getTransactionReceipt({
    hash: registrationOperation.transactionHash as Hex,
  });
  const beforeRegistration = registrationReceipt.blockNumber - 1n;
  assert(beforeRegistration >= BigInt(approval.includedBlock));
  await services.chain.holdSafe(beforeRegistration);
  try {
    await f.restart();
    assert.equal(factory?.binding.chain.initialSetup, true,
      "the authorization block cannot settle a later registration");
  } finally {
    services.chain.releaseSafe();
  }
  assert(factory?.binding.publishing);
  const grants = factory.binding.publishing.grants;
  const requestsBeforeRefusal = grantRequests;
  await assert.rejects(grants.prepare(services.registration.scope),
    /web2_publishing_original_transaction_changed/);
  assert.equal(grantRequests, requestsBeforeRefusal);

  // Derive the synthetic managed registration from the actual consumed registrar
  // operation: reconstruct the raw transaction exactly as the profile authority does,
  // bind it to the Wizard-retained prepared enrollment plan, then seed the service
  // and write the installed inputs through the real provisioning producers.
  const expectedHash = registrationOperation.transactionHash as Hex;
  const tx = await services.chain.client.getTransaction({ hash: expectedHash });
  assert(tx.type === "eip1559" && tx.to !== null && tx.blockHash !== null);
  const raw = serializeTransaction({
    type: "eip1559", chainId: tx.chainId, nonce: tx.nonce, gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    to: tx.to, value: tx.value, data: tx.input, accessList: tx.accessList,
  }, { r: tx.r, s: tx.s, v: tx.v });
  assert.equal(keccak256(raw), expectedHash);
  const wizardOriginal = await readPrivateJSON<Journal>(f.journal);
  assert(view.enrollment && wizardOriginal.plan && wizardOriginal.installDraft);
  const { configuration, deployment } = wizardOriginal.installDraft;
  const derived = structuredClone(services.registration);
  Object.assign(derived.scope, {
    enrollmentId: view.enrollment.enrollmentId,
    installationId: configuration.installationId,
    deploymentDigest: hashJson(deployment),
    communityId: configuration.communityId,
    origin: configuration.app.origin,
    controller: configuration.controller,
    publisher: configuration.publisher,
    postsContract: configuration.postsContract,
    policy: configuration.policies.admission,
  });
  Object.assign(derived.grant, {
    communityId: configuration.communityId,
    communityOrigin: configuration.app.origin,
    policy: configuration.policies.admission,
    destination: { chainId: configuration.chainId, postsContract: configuration.postsContract, publisher: configuration.publisher },
  });
  derived.grant.sha256 = ownerGrantDigest(derived.grant);
  derived.deployment = deployment;
  derived.configurationSha256 = hashJson(configuration);
  derived.registrationOriginal = { plan: wizardOriginal.plan, rawTransaction: raw, transactionHash: expectedHash };
  const derivedSigned = installed.provisionSigner(derived);
  await services.admitDerivedRegistration(derivedSigned);
  const derivedInputsBody = { schema: "pirate.linux-web2-managed-service-inputs/1" as const, installationId: installed.installationId,
    serviceTrust: installed.trust, registration: derivedSigned, publisherPolicy: installed.record.body.publisherPolicy,
    managedProfileHash: hashText("managed fixture profile"), managedProfileGeneration: 1 };
  const derivedInputs = await provisionWeb2ManagedServiceInputs({ body: derivedInputsBody, trust: installed.trust,
    signing: installed.key, keyReference: "host-issuer", generation: 1 });
  // Exercise first delivery in the original service session. The service fixture
  // initially installed the mismatched record above to test its refusal.
  const packet = { commitment: hashText("fixture install"), initialized: hashText("fixture initialized"), record: derivedInputs };
  const sealDigest = hashJson(packet);
  const pending = join(evidence, "attended-approval.json"), sealed = join(evidence, "sealed.json");
  const receiver = {
    schema: "pirate.attended-managed-import/1", installationId: installed.installationId,
    inputsTrust: installed.trust, managedInputsFile: installed.installedInputsFile,
    credential: derived.credential, planDigest: wizardOriginal.installPlan!.planDigest,
    registrationHash: expectedHash, sealDigest,
  };
  // A valid signature can omit practice or select another contract. Use the
  // consumed registration and the Wizard's delivery callback on separate host
  // directories, including requests retained by an earlier staging command.
  assert(configPath);
  const backend = await readPrivateJSON<Record<string, unknown>>(configPath);
  const site = verifyRecord(factory.binding.policy, installed.trust);
  const template = renewalPractice(wizardOriginal.installDraft, evidence, false);
  const primaryIngress = registrationIngress(origin, true);
  const placement = { ipv4, ipv6: null, hostFingerprint: "1".repeat(64) };
  const bindingPolicy = installed.provisionSigner({ ...site, hostFingerprint: placement.hostFingerprint,
    ingress: publicIngressFrom({ ...primaryIngress, tls: { ...primaryIngress.tls, placement } }),
    privatePracticeTemplate: template, preassignedCommunityKey: configuration.communityKey });
  const host = { bindingPolicy: verifyRecord(bindingPolicy, installed.trust), managedInputsTrust: installed.trust, policy };
  const recognition = configuration.policies.recognition!;
  const slot = installed.provisionSigner({
    schema: "pirate.recognition-collector/1" as const, communityId: configuration.communityId,
    installationId: configuration.installationId, configurationSha256: derived.configurationSha256,
    publisher: configuration.publisher, siteOrigin: origin, serviceOrigin: recognition.origin, signer: recognition.signer,
  });
  const routed = (learningRecords?: Hex) => installed.provisionSigner({ ...derivedInputsBody, collector: { original: slot,
    ...(learningRecords ? { practice: installed.provisionSigner({ ...slot.body,
      configurationSha256: hashJson({ ...configuration, configurationRevision: 2, learningRecords }) }) } : {}),
  } });
  const matched = routed(template.learning!.contract);
  for (const [label, record, refusal] of [
    ["absent", derivedInputs, /collector_selection_required/],
    ["single", routed(), /invalid_fields/],
    ["different", routed("0x9999999999999999999999999999999999999999"), /collector_installation_changed/],
    ["matched", matched, null],
  ] as const) {
    const dir = join(evidence, "primary-" + label), managedInputsFile = join(dir, "managed-inputs.json");
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "backend.json"), canonical({ ...backend, bindingPolicy, managedInputsFile }), { mode: 0o600 });
    const preview = hostPublishingDelivery(managedInputsFile, host);
    assert.equal(await preview(), "waiting");
    const delivery = { ...packet, record }, sealedFile = join(dir, "sealed.json");
    await writeFile(sealedFile, canonical(delivery), { mode: 0o600 });
    const target: AttendedReceiver = { ...receiver, schema: "pirate.attended-managed-import/1",
      managedInputsFile, sealDigest: hashJson(delivery) };
    const approval = hashJson(target), stage = () => attendedCommand("stage-attended", target, approval, sealedFile, target.sealDigest);
    const path = managedInputsFile + ".attended-request";
    if (refusal) {
      await assert.rejects(stage(), refusal);
      await assert.rejects(lstat(path), { code: "ENOENT" });
      await writeFile(path, canonical({ receiver: target, packet: delivery, approval }) + "\n", { flag: "wx", mode: 0o600 });
    } else {
      assert.deepEqual(await stage(), { sealDigest: target.sealDigest, admitted: false });
    }
    const retained = await readFile(path);
    if (refusal) await assert.rejects(preview(), refusal);
    else assert.deepEqual(await preview(), derived.grant);
    await assert.rejects(lstat(managedInputsFile), { code: "ENOENT" });
    await assert.rejects(lstat(managedInputsFile + ".attended-proof"), { code: "ENOENT" });
    assert.deepEqual(await readFile(path), retained);
    // The installed file takes precedence even when a valid request remains.
    const current = refusal ? record : routed();
    await writeFile(managedInputsFile, canonical(current), { flag: "wx", mode: 0o600 });
    await assert.rejects(preview(), refusal ?? /invalid_fields/);
    assert.deepEqual(await readFile(path), retained);
    assert.equal(await readFile(managedInputsFile, "utf8"), canonical(current));
  }
  const active = join(evidence, "primary-installed.json");
  await writeFile(active, canonical(matched), { flag: "wx", mode: 0o600 });
  assert.deepEqual(await hostPublishingDelivery(active, host)(), derived.grant);
  assert.equal(grantRequests, requestsBeforeRefusal);
  await writeFile(pending, canonical(receiver), { flag: "wx", mode: 0o600 });
  await writeFile(sealed, canonical(packet), { flag: "wx", mode: 0o600 });
  const deliver = async (action = "stage-attended", approval = hashJson(receiver)) => JSON.parse((await promisify(execFile)(
    process.execPath, [join(import.meta.dirname, "../deploy/linux/web2-managed-delivery-cli.ts"),
      "--action", action, "--config", pending, "--commitment", approval, "--packet", sealed,
      "--seal-digest", sealDigest], { env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() }, timeout: 30_000 })).stdout);
  await assert.rejects(deliver(), /install_destination_conflict/);
  await unlink(installed.installedInputsFile);
  // Missing delivery may arrive later. A conflicting route or malformed request
  // must explain the refusal without showing terms or admitting the packet.
  const assertDelivery = async (expected: "waiting" | "refused" | "ready", refusal?: string) => {
    const { publishingDelivery, publishingDeliveryRefusal, publishingTerms } = await f.state();
    assert.equal(publishingDelivery, expected);
    assert.equal(publishingDeliveryRefusal, refusal);
    assert.deepEqual(publishingTerms, expected === "ready" ? derived.grant : undefined);
  };
  await assertDelivery("waiting");
  const request = installed.installedInputsFile + ".attended-request";
  // The actual ordinary Wizard must not show terms for a selected route.
  await writeFile(installed.installedInputsFile, canonical(matched), { flag: "wx", mode: 0o600 });
  await assertDelivery("refused", "collector_selection_unexpected");
  await assert.rejects(grants.prepare(derived.scope), /collector_selection_unexpected/);
  await unlink(installed.installedInputsFile);
  await assertDelivery("waiting");
  await writeFile(request, "{}\n", { flag: "wx", mode: 0o600 });
  await assertDelivery("refused", "invalid_fields");
  await assert.rejects(grants.prepare(derived.scope), /invalid_fields/);
  await unlink(request);
  await assert.rejects(deliver("stage-attended", hashText("unreviewed")), /install_receiver_changed/);
  await assert.rejects(grants.prepare(derived.scope), /managed_inputs_unavailable/);
  const stages = await Promise.allSettled([deliver(), deliver()]);
  assert(stages.some(r => r.status === "fulfilled"), "one private handoff must be retained");
  const staged = await deliver();
  assert.equal(staged.sealDigest, sealDigest);
  assert.equal(staged.admitted, false);
  await assertDelivery("ready");
  await assert.rejects(deliver("read-attended"), /install_receipt_unavailable/);
  await assert.rejects(checkRole(), /install_handover_required/);
  await assert.rejects(lstat(installed.installedInputsFile), { code: "ENOENT" });
  const changed = { ...receiver, planDigest: "0".repeat(64) };
  await writeFile(pending, canonical(changed));
  await assert.rejects(deliver("stage-attended", hashJson(changed)), /install_destination_conflict/);
  await writeFile(pending, canonical(receiver));
  await assert.rejects(grants.prepare({ ...derived.scope, ownerWallet: "0x" + "8".repeat(40) } as typeof derived.scope),
    /managed_scope_changed/);
  assert.equal(grantRequests, requestsBeforeRefusal);
  await assert.rejects(checkRole(), /install_handover_required/);
  await assert.rejects(f.send("publishing-prepare", {
    ownerWallet: services.registration.scope.ownerWallet, rolesReviewed: false,
  }), /web2_roles_review_required/);
  await assert.rejects(checkRole(), /install_handover_required/);
  const reviewed = await f.send("publishing-prepare", {
    ownerWallet: services.registration.scope.ownerWallet, rolesReviewed: true,
  });
  assert(reviewed.publishing && !reviewed.publishing.attached);
  assert.deepEqual(reviewed.publishing.selection.grant, derived.grant);
  assert.equal(reviewed.publishingTerms, undefined);
  const imported = await deliver("read-attended");
  assert.deepEqual(imported, { commitment: packet.commitment, sealDigest, handbackDigest: hashJson(receiver),
    recordDigest: hashJson(packet.record), credentialDigest: hashJson(derived.credential) });
  const fileBeforeReplay = await lstat(installed.installedInputsFile);
  assert.deepEqual(await readPrivateJSON(installed.installedInputsFile), derivedInputs);
  assert.equal(await checkRole(), derived.credential.sha256);
  assert.equal((await lstat(installed.keyAgentSocket)).ino, initialSocket.ino);
  assert.deepEqual(await deliver(), staged);
  assert.deepEqual(await deliver("read-attended"), imported);
  assert.equal((await lstat(installed.installedInputsFile)).ino, fileBeforeReplay.ino);

  // Exercise the chain-first order through the same grant port used by the
  // binder, first before it has a plan and then after its signed plan has
  // been retained but its response has not reached the Wizard.
  const initialWizard = await readFile(f.journal);
  const initialPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(installPlanFile);
  const registeredDraft = linuxWeb2DraftFrom({
    ...wizardOriginal.installDraft, enrollment: view.enrollment,
  });
  const registeredPlan = installed.provisionSigner({
    ...verifyRecord(initialPlan, installed.trust),
    draft: registeredDraft,
    enrollment: await authenticateWeb2InstallEnrollment(authority, registeredDraft),
  });
  const heldPlanFile = installPlanFile + ".fixture-held";
  const advancedEnrollment = {
    ...registeredDraft.enrollment,
    operations: [...registeredDraft.enrollment.operations, {
      kind: "topup", state: "planned", transactionHash: null, receipt: null,
    }],
  };
  await rename(installPlanFile, heldPlanFile);
  try {
    const beforePlan = {
      ...wizardOriginal, enrollment: advancedEnrollment,
      installPlan: null, installDraft: null, observation: null, pending: null,
    };
    await writeFile(f.journal, canonical(beforePlan));
    const selection = await grants.prepare(derived.scope, registeredDraft);
    await writeFile(installPlanFile, canonical(registeredPlan), { flag: "wx", mode: 0o600 });
    await writeFile(f.journal, canonical({
      ...beforePlan, installDraft: registeredDraft, pending: "installation-prepare",
    }));
    assert.equal((await grants.prepare(derived.scope, registeredDraft)).selectionDigest, selection.selectionDigest);
  } finally {
    await rename(heldPlanFile, installPlanFile);
    await writeFile(f.journal, initialWizard);
  }

  const grantsBefore = grantRequests;
  view = await f.send("publishing-prepare", { ownerWallet: services.registration.scope.ownerWallet, rolesReviewed: true });
  assert(view.publishing);
  assert.equal(view.publishing.requestDigest, reviewed.publishing.requestDigest);
  assert(grantRequests > grantsBefore);
  view = await f.send("publishing-authorize", {
    signature: await f.sign(view.publishing.typedData),
    requestDigest: view.publishing.requestDigest,
    reviewed: true,
  });
  view = await f.send("publishing-attach", {});
  assert.equal(view.publishing?.attached, true);
  const activation = await readPrivateJSON<SignedRecord<Web2PublishingActivation>>(activationFile);
  const original = verifyRecord(activation, installed.trust);
  assert.equal(original.installationId, installed.installationId);
  assert.equal(original.attachment.selection.scope.enrollmentId, view.enrollment?.enrollmentId);
  assert.equal(original.managedProfileHash, hashText("managed fixture profile"));
  assert.equal(original.managedProfileGeneration, 1);
  const plan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(installPlanFile);
  const finalPlan = verifyRecord(plan, installed.trust);
  // The generation-one plan still records inclusion after registration settles.
  // A live attachment must recheck the safe chain even in that original process.
  assert("includedBlock" in finalPlan.enrollment);
  const registeredAttachment = factory.communityStorage?.registeredAttachment;
  assert(registeredAttachment);
  assert.equal((await registeredAttachment()).digest, original.attachmentDigest);
  const settledGrants = grantRequests;
  await services.chain.holdSafe(0n);
  try {
    await assert.rejects(registeredAttachment(), /original_install_registration_not_safe/);
    assert.equal(grantRequests, settledGrants);
  } finally {
    services.chain.releaseSafe();
  }
  const tagsBeforeRead = services.chain.blockTags.length;
  assert.equal((await registeredAttachment()).digest, original.attachmentDigest);
  const tags = services.chain.blockTags.slice(tagsBeforeRead);
  assert(tags.includes("safe"));
  assert(!tags.includes("latest"));
  const nativeOriginal = canonical({
    schema: "pirate.web2-native-application-original/1", trust: installed.trust,
    durableScope: finalPlan.durableScope, record: plan,
    release: installed.provisionSigner({
      schema: "pirate.complete-linux-web2-release/1",
      artifactDigest: finalPlan.releaseArtifactDigest, sourceDigest: finalPlan.releaseSourceDigest,
      graph: { installationId: finalPlan.installationId, durableScope: finalPlan.durableScope,
        directoryRuntimeBinding: JSON.stringify(finalPlan.draft.deployment) },
    }),
  });
  // Restart the actual Linux Worker against one persistent D1 store. Read the
  // signed activation file on each boot as native workerd's text embed does.
  const app = await build({ entryPoints: ["services/linux-community.ts"], bundle: true, write: false,
    format: "esm", platform: "browser", external: ["node:*"], logLevel: "silent" });
  const sessionToken = randomBytes(32).toString("hex"), csrf = randomBytes(32).toString("hex");
  async function checkPublication(ready: boolean, initialize = false) {
    const worker = new Miniflare({
      name: "linux-publication-profile", modules: true, script: app.outputFiles[0]!.text,
      compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "paired-application" }, d1Persist: join(evidence, "application-d1"),
      r2Buckets: ["MEDIA"],
      bindings: {
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginal,
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        WEB2_PUBLISHING_ACTIVATION_JSON: await readFile(activationFile, "utf8"),
        RECOGNITION_PROFILE_JSON: JSON.stringify(configuration.policies.recognition),
        COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + Buffer.from(services.publisherKey).toString("hex"),
      },
      serviceBindings: {
        COMMUNITY_PIN_SERVICE: async () => MiniflareResponse.json({ bytes: 2 ** 40 }),
        MANAGED_RELEASE_SERVICE: async (request: MiniflareRequest) =>
          services.health(Object.fromEntries(request.headers)),
      },
      outboundService: async (request: MiniflareRequest) => {
        const url = new URL(request.url);
        assert([new URL(deployment.rpcUrl).origin, ...deployment.ipfsGateways.map(gateway => new URL(gateway).origin)].includes(url.origin));
        const result = await fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers),
          body: request.method === "POST" ? await request.arrayBuffer() : undefined });
        return new MiniflareResponse(await result.arrayBuffer(), { status: result.status, headers: Object.fromEntries(result.headers) });
      },
    });
    try {
      if (initialize) {
        const db = await worker.getD1Database("DB");
        await initializePairedApplication(db, nativeOriginal, artifactDigest);
        const now = Date.now();
        await db.batch([
          db.prepare("INSERT INTO community_accounts VALUES(?,?,?)").bind("owner", hashText("fixture owner author"), now),
          db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)").bind("binding", "owner", derived.scope.ownerWallet, now),
          db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?,?,?,?)").bind(
            hashText(sessionToken), configuration.communityId, origin, "owner", "binding", csrf, now + 600000),
        ]);
      }
      const response = await worker.dispatchFetch(origin + "/api/capabilities");
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json() as { publication: boolean }).publication, ready);
      if (ready) await assertEmptyFeed(worker, origin, configuration.communityId);
      // Invalid declaration allows the real owner route to show whether it
      // passed the managed-service gate without reserving a submission.
      const reserve = await worker.dispatchFetch(origin + "/api/uploads", {
        method: "POST", body: "{}", headers: {
          origin, cookie: "__Host-community_session=" + sessionToken,
          "x-csrf-token": csrf, "content-type": "application/json", "idempotency-key": sessionToken,
        },
      });
      assert.equal(reserve.status, ready ? 400 : 503, await reserve.clone().text());
      assert.deepEqual(await reserve.json(), { error: ready ? "invalid_fields" : "release_service_unavailable" });
    } finally {
      await worker.dispose();
    }
  }
  await checkPublication(true, true);
  const nextHash = hashText("managed fixture profile with another installation");
  await services.setManagedProfileHash(nextHash);
  await checkPublication(false);
  async function writeManagedProfile(managedProfileGeneration: number, managedProfileHash: Hex) {
    const signed = await provisionWeb2ManagedServiceInputs({ body: {
      ...derivedInputsBody, managedProfileGeneration, managedProfileHash,
    }, trust: installed.trust, signing: installed.key, keyReference: "host-issuer", generation: 1 });
    await writeFile(installed.installedInputsFile, canonical(signed), { mode: 0o600 });
  }
  await writeManagedProfile(1, nextHash);
  await assert.rejects(f.send("publishing-reconcile", {}), /web2_publishing_activation_changed/);
  assert.deepEqual(await readPrivateJSON(activationFile), activation);
  await writeFile(installed.installedInputsFile, canonical({
    ...derivedInputs, body: { ...derivedInputs.body, managedProfileHash: nextHash, managedProfileGeneration: 2 },
  }), { mode: 0o600 });
  await assert.rejects(f.send("publishing-reconcile", {}));
  assert.deepEqual(await readPrivateJSON(activationFile), activation);
  await writeManagedProfile(2, nextHash);
  view = await f.send("publishing-reconcile", {});
  assert.equal(view.publishing?.attached, true);
  const updated = await readPrivateJSON<SignedRecord<Web2PublishingActivation>>(activationFile);
  assert.deepEqual(verifyRecord(updated, installed.trust), {
    ...original, managedProfileGeneration: 2, managedProfileHash: nextHash,
  });
  assert.deepEqual(await readPrivateJSON(installPlanFile), plan);
  await checkPublication(true);
  await services.setManagedProfileHash(original.managedProfileHash);
  await checkPublication(false);
  await services.setManagedProfileHash(nextHash);
  await writeFile(installed.installedInputsFile, canonical(derivedInputs), { mode: 0o600 });
  await assert.rejects(f.send("publishing-reconcile", {}), /web2_publishing_activation_changed/);
  assert.deepEqual(await readPrivateJSON(activationFile), updated);
  await writeManagedProfile(2, nextHash);

  // Publisher and grant credentials stay available while the disposable issuer
  // file is absent. Replay must reuse the signed record without calling it.
  const issuerPath = join(dirname(installed.keyAgentSocket), "host-issuer");
  await rename(issuerPath, issuerPath + ".held");
  await f.restart();
  assert.equal(factory.binding.chain.initialSetup, false, "a settled generation-one restart must use safe authority");
  const restartedTags = services.chain.blockTags.length;
  view = await f.send("publishing-reconcile", {});
  const replayTags = services.chain.blockTags.slice(restartedTags);
  assert(replayTags.includes("safe") && !replayTags.includes("latest"));
  assert.equal(view.publishing?.attached, true);
  assert.deepEqual(await readPrivateJSON(activationFile), updated);
  assert.equal(f.broadcasts(), 1);

  // A first plan signed on inclusion keeps the block it saw. If the network
  // then included the same registration elsewhere, attachment still recovers.
  // Evidence recorded at safe is final.
  const keptJournal = await readFile(f.journal, "utf8"), keptPlan = await readFile(installPlanFile, "utf8");
  const activationFor = (draft: typeof registeredDraft) => installed.provisionSigner({ ...verifyRecord(updated, installed.trust), draftDigest: hashJson(draft) });
  let recordedActivation = updated;
  async function useRecordedBlock(initialSetup: boolean) {
    const blockHash = hashText("a block the network replaced");
    const recorded = linuxWeb2DraftFrom({ ...registeredDraft, enrollment: { ...registeredDraft.enrollment,
      operations: registeredDraft.enrollment.operations.map(op => op.kind === "registration"
        ? { ...op, receipt: { ...(op.receipt as object), blockHash } } : op) } });
    const body = { ...finalPlan, draft: recorded, enrollment: {
      ...await authenticateWeb2InstallEnrollment({ ...authority, initialSetup }, registeredDraft),
      registrationBlockHash: blockHash } } as Web2InstallPlan;
    // Model a separate register-first install. Its signed activation must
    // commit to the exact same original draft as its signed install plan.
    recordedActivation = activationFor(recorded);
    await writeFile(activationFile, canonical(recordedActivation), { mode: 0o600 });
    const planDigest = canonicalDigest(body), journal = JSON.parse(keptJournal) as Journal;
    await writeFile(installPlanFile, canonical(installed.provisionSigner(body)), { mode: 0o600 });
    await writeFile(f.journal, canonical({ ...journal, installDraft: recorded, enrollment: recorded.enrollment,
      installPlan: { ...journal.installPlan!, planDigest,
        summary: { ...journal.installPlan!.summary, registrationTransaction: expectedHash } },
      observation: { ...journal.observation, planDigest } }));
  }
  await f.restart(() => useRecordedBlock(true));
  assert.equal((await factory.communityStorage!.registeredAttachment!()).digest, original.attachmentDigest);
  assert.equal((await f.send("publishing-reconcile", {})).publishing?.attached, true);
  assert.deepEqual(await readPrivateJSON(activationFile), recordedActivation);
  await f.restart(() => useRecordedBlock(false));
  await assert.rejects(factory.communityStorage!.registeredAttachment!(), /install_chain_reorganized/);
  await assert.rejects(f.send("publishing-reconcile", {}), /install_chain_reorganized/);
  assert.equal(f.broadcasts(), 1);
  await writeFile(activationFile, canonical(updated), { mode: 0o600 });
  await writeFile(installPlanFile, keptPlan, { mode: 0o600 });
  await writeFile(f.journal, keptJournal);

  // Replace the authorization block in the local chain. Even after a
  // successful settled restart the old approval may never be replayed.
  const retainedHeight = BigInt(approval.includedBlock);
  assert(retainedHeight > baseHeight);
  const grantsBeforeReorg = grantRequests;
  await assert.rejects(f.restart(async () => {
    assert.equal(await services.chain.rpc("evm_revert", [beforeAuthorization]), true);
    await services.chain.rpc("anvil_setBalance", [finalPlan.draft.configuration.publisher, "0x42"]);
    await services.chain.rpc("anvil_mine", ["0x" + (retainedHeight - baseHeight + 64n).toString(16), "0x0"]);
    const replaced = await services.chain.client.getBlock({ blockNumber: retainedHeight });
    assert.equal(replaced.number, retainedHeight);
    assert.notEqual(replaced.hash, approval.includedBlockHash);
  }), /install_chain_reorganized/);
  assert.equal(grantRequests, grantsBeforeReorg);
  assert.equal(f.broadcasts(), 1);
  assert.deepEqual(await readPrivateJSON(installPlanFile), plan);
  const report = join(evidence, "paired-positive.json");
  await writeFile(report, JSON.stringify({
    scope: "Production paired wizard through consumed registration, managed grant attach and activation",
    consumedRegistration: consumed, transactionHash: registrationOperation?.transactionHash,
    grantRequests, publishingAttached: view.publishing?.attached, setupBroadcasts: f.broadcasts(),
    attendedImport: imported, replayWithoutIssuer: true, recoveredChainFirstPlanAfterEnrollmentProgress: true,
    installedProfiles: { matching: true, mismatchRefused: true, updatedAfterRestart: true, oldHashRefused: true },
  }, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(report);
});

test("production bootstrap requires cfg.speech and wires installed Wizard Telegram connect, delivery, replace, restart, and disconnect", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-telegram-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence, deferredOriginal: true });
  let wizard: Awaited<ReturnType<typeof hostedWizardFixture>> | undefined;
  let hostSpeech: Awaited<ReturnType<typeof openInstalledCommunitySpeech>> | undefined;
  let hostTelegram: Awaited<ReturnType<typeof openInstalledCommunityTelegram>> | undefined;
  let worker: Miniflare | undefined;
  t.after(async () => {
    try { await worker?.dispose(); } catch {}
    try { await hostTelegram?.close(); } catch {}
    try { await hostSpeech?.close(); } catch {}
    try { await wizard?.close(); } finally { await services.close(); }
  });

  const bindingDirectory = join(evidence, "binding"), signingDirectory = join(evidence, "signing"),
    nativeRuntimeDirectory = join(evidence, "native-runtime"),
    telegramStateRoot = join(evidence, "telegram-do"),
    readbackKeyFile = join(evidence, "readback.key");
  await mkdir(bindingDirectory, { mode: 0o700 });
  await mkdir(signingDirectory, { mode: 0o700 });
  await mkdir(nativeRuntimeDirectory, { mode: 0o700 });
  await mkdir(telegramStateRoot, { mode: 0o700 });
  await writeFile(readbackKeyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  const installPlanFile = join(bindingDirectory, "web2-original.json");
  const activationFile = join(bindingDirectory, "web2-publishing-activation.json");
  const installed = await services.linuxInputs({ directory: signingDirectory, installPlanFile });
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const hostname = "wizard-telegram.example", origin = "https://" + hostname, ipv4 = "203.0.113.10";
  const socket = createSocket("udp4");
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  const txtName = "_pirate-challenge." + hostname;
  let txtValue = "unrelated TXT";
  socket.on("message", (wire, peer) => {
    const { id, questions: query } = decode(wire);
    const q = query?.[0];
    const answers: Answer[] = [];
    if (q) {
      if (q.type === "TXT" && q.name.toLowerCase() === txtName)
        answers.push({ type: "TXT", name: q.name, class: "IN", ttl: 60, data: txtValue });
      if (q.type === "A" && q.name.toLowerCase() === hostname)
        answers.push({ type: "A", name: q.name, class: "IN", ttl: 60, data: ipv4 });
    }
    socket.send(encode({ type: "response", id, flags: AUTHORITATIVE_ANSWER, questions: query, answers }), peer.port, peer.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  resolver.setServers(["127.0.0.1:" + socket.address().port]);
  t.after(() => new Promise<void>((resolve) => socket.close(() => resolve())));

  const token = "filebase-token-" + randomBytes(8).toString("hex");
  const pinned = new Map<string, Uint8Array>();
  const pinTransport = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === "https://rpc.filebase.io") {
      if (request.headers.get("authorization") !== "Bearer " + token) return new Response("refused", { status: 401 });
      if (url.pathname === "/api/v0/pin/ls")
        return filebasePinLs(url, pinned.keys());
      if (url.pathname === "/api/v0/add") {
        const form = await request.formData();
        const file = form.get("file");
        assert(file instanceof File);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const expected = await preparePin(bytes, "application/json");
        const cid = expected.uri.slice(7);
        pinned.set(cid, bytes);
        services.chain.contents.set(cid, bytes);
        return Response.json({ Hash: cid });
      }
    }
    if (publicGateways.some((gateway) => url.origin === gateway) && request.method === "GET") {
      const cid = url.pathname.split("/").pop() ?? "";
      const bytes = pinned.get(cid) ?? services.chain.contents.get(cid);
      if (bytes) return new Response(new Uint8Array(bytes), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const bot1Token = "9121969577:ProdBootstrapBotOne_0123456789abcdef";
  const bot2Token = "9221969588:ProdBootstrapBotTwo_0123456789abcdef";
  const bots = new Map<string, { id: string; username: string }>([
    [bot1Token, { id: "9121969577", username: "harborlightsbot" }],
    [bot2Token, { id: "9221969588", username: "harbornightsbot" }],
  ]);
  const telegramCalls: Array<{
    method: string;
    botId: string;
    token: string;
    body: Record<string, unknown>;
  }> = [];
  const telegramWebhooks = new Map<string, { url: string; secretToken: string }>();
  const telegramTransport: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) return new Response("not found", { status: 404 });
    const [, suppliedToken, method] = match;
    const bodyText =
      typeof init?.body === "string"
        ? init.body
        : init?.body instanceof Uint8Array
          ? new TextDecoder().decode(init.body)
          : "";
    const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
    const bot = bots.get(suppliedToken!);
    const botId = suppliedToken!.split(":")[0] ?? "";
    telegramCalls.push({ method: method!, botId, token: suppliedToken!, body });
    if (!bot) return Response.json({ ok: false, error_code: 401 }, { status: 401 });
    if (method === "getMe") {
      return Response.json({ ok: true, result: { id: Number(bot.id), is_bot: true, username: bot.username } });
    }
    if (method === "getWebhookInfo") {
      return Response.json({ ok: true, result: { url: telegramWebhooks.get(bot.id)?.url ?? "" } });
    }
    if (method === "setWebhook") {
      telegramWebhooks.set(bot.id, {
        url: String(body.url ?? ""),
        secretToken: String(body.secret_token ?? ""),
      });
      return Response.json({ ok: true, result: true });
    }
    if (method === "deleteWebhook") {
      telegramWebhooks.delete(bot.id);
      return Response.json({ ok: true, result: true });
    }
    if (method === "sendMessage") {
      return Response.json({
        ok: true,
        result: { message_id: telegramCalls.length, chat: { id: body.chat_id }, text: body.text ?? "" },
      });
    }
    return Response.json({ ok: true, result: true });
  };

  const durableScope = canonicalDigest({ fixture: "production Wizard Telegram", installationId: installed.installationId }),
    hostFingerprint = "fixture-installation",
    artifactDigest = hashText("disposable bootstrap artifact reference");
  const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
  const target: InstalledTarget = {
    installationId: installed.installationId, daemonId: "fixture", docker: "/fixture/docker",
    dockerSha256: "1".repeat(64), socket: "/fixture/docker.sock", dockerConfig: join(evidence, "docker"),
    stateRoot: evidence, maintenanceDirectory: join(evidence, "maintenance"), resourceDirectory: join(evidence, "resources"),
    outputDirectory: join(evidence, "output"), cwd: evidence, environment: {},
    containers: [], hostWriters: [], allowedReadOnlyRoots: [], allowedWritableRoots: [],
  };
  const ingress = publicIngressFrom({
    schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example", upstreamCaFile: join(evidence, "ca.pem"), upstreamCaSha256: "2".repeat(64),
    executable: "/fixture/caddy", executableSha256: "3".repeat(64), configurationFile: join(evidence, "Caddyfile"),
    dataDirectory: join(evidence, "ingress"), httpPort: 80, httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  });
  const targetDigest = web2TargetDigest(target, ingress, nativeRuntimeDirectory);

  // 1. Verify wizard-managed Telegram policy wiring into NativeGraph & capnp config
  //    contains zero static Telegram secret bindings while enabling both
  //    COMMUNITY_TELEGRAM_SERVICE and COMMUNITY_SPEECH_SERVICE.
  const baseGraph: NativeGraph = {
    installationId: installed.installationId,
    durableScope,
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      database: join(evidence, "db"),
      objects: join(evidence, "obj"),
      jobs: join(evidence, "jobs"),
      scheduler: join(evidence, "sched"),
      readiness: join(evidence, "ready"),
    },
    socket: join(evidence, "workerd.sock"),
    applicationBindings: [],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope },
    directoryRuntimeBinding: JSON.stringify({ origin }),
    allowedOrigins: [origin],
    secretBindings: [],
    listenAddress: "127.0.0.1:8788",
    tls: { keyFile: "/etc/pirate/tls.key", certificateFile: "/etc/pirate/tls.crt" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/opt/pirate/release/probe-plan.json",
    readbackKeyFile,
  };
  const applied = applyWeb2TelegramToGraph(baseGraph, {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: telegramStateRoot,
  });
  assert.equal(applied.telegramEnabled, true);
  assert.equal(applied.communitySpeech, true);
  assert.equal(web2TelegramIsWizardManaged(applied.graph), true);
  assert.equal(web2TelegramUsesSpeechService(applied.graph), true);
  assert.equal(applied.graph.secretBindings.length, 0);
  await verifyWeb2TelegramSecretCustody(applied.graph);
  const capnp = renderFullNativeConfig(applied.graph, "serve", "1".repeat(64), undefined, applied.graph.socket, true, true, true);
  assert(capnp.includes('name="COMMUNITY_TELEGRAM_SERVICE",service="community-telegram"'));
  assert(capnp.includes('name="COMMUNITY_SPEECH_SERVICE",service="community-speech"'));
  assert(capnp.includes('name="TELEGRAM_SIGNUP_FREE"'));
  assert(capnp.includes('name="TELEGRAM_WIZARD_MANAGED",text="1"'));

  const authority = {
    client: services.chain.client, send: pinTransport, now: () => BigInt(Math.floor(Date.now() / 1000)),
    deployment: policyDocument(policy).deployment, registrar: policy.registrar,
    registrarRevision: BigInt(policy.registrarRevision), maxSafeBlockAgeSeconds: BigInt(policy.maxSafeBlockAgeSeconds),
  };
  let configPath: string | undefined;
  let wizardDir: string | undefined;
  let factory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;
  wizard = await hostedWizardFixture({
    scriptedInstallation: true,
    productionEntry: {
      hostInstallationId: installed.installationId, chain: services.chain, policy, notice: "explicit local fixture notice",
      async retainInstallPlan(draft, scripted) {
        const plan: Web2InstallPlan = {
          schema: "pirate.linux-web2-install-plan/1", planId: scripted.planId,
          installationId: installed.installationId, generation: 1, durableScope, draft,
          releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
          targetDigest, hostFingerprint, enrollment: await authenticateWeb2InstallEnrollment(authority, draft),
          registrationAuthority: {
            registrar: authority.registrar, registrarRevision: String(authority.registrarRevision),
            maxSafeBlockAgeSeconds: String(authority.maxSafeBlockAgeSeconds),
          },
        };
        await writeFile(installPlanFile, canonical(installed.provisionSigner(plan)), { flag: "wx", mode: 0o600 });
        await writeFile(activationFile, "", { flag: "wx", mode: 0o600 });
        return {
          ...scripted, planDigest: canonicalDigest(plan),
          binding: {
            generation: plan.generation, planId: plan.planId, durableScope, targetDigest, hostFingerprint,
            releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest,
          },
        };
      },
      async open({ directory, deployment, configuration, notice, transport }) {
        wizardDir = directory;
        if (!configPath) {
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { mode: 0o700 });
          const baseConfig = {
            schema: "pirate.production-web2-bootstrap/1" as const,
            installationId: installed.installationId,
            controlDirectory,
            trust: installed.trust,
            bootstrap: installed.provisionSigner({
              schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest,
            }),
            bindingPolicy: installed.provisionSigner({
              schema: "pirate.web2-runtime-binding-policy/1", bootstrapArtifactDigest: artifactDigest,
              bootstrapSourceDigest: sourceDigest, installationId: installed.installationId, generation: 1,
              graph: { installationId: installed.installationId, durableScope, readbackKeyFile, applicationBindings: [], secretBindings: [], actors: [] },
              origin, target, ingress, nativeRuntimeDirectory, hostFingerprint,
              telegram: {
                schema: "pirate.web2-telegram-policy/1",
                enabled: true,
                mode: "wizard-managed",
                stateRoot: telegramStateRoot,
              },
              publisherCustody: { keyReference: services.registration.custody.keyReference,
                generation: services.registration.custody.generation, publisher: services.registration.custody.publisher },
              currentAdmissionFile: join(bindingDirectory, "admission.json"), bindingDirectory,
            }),
            keyAuthenticationFile: installed.keyAuthenticationFile,
            keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: signingDirectory },
            managedInputsFile: installed.installedInputsFile, managedInputsTrust: installed.trust,
            rpcTransportUrl: deployment.rpcUrl, signingOrigin: "https://signing.example", wizardDirectory: directory,
            media: { keyRef: "community-media", keyGeneration: 1 },
            dns: { serverIpv4: ipv4 },
            canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
            wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
          };
          // 2. Omitting cfg.speech must fail closed unconditionally.
          const missingSpeechPath = join(directory, "backend-no-speech.json");
          await writeFile(missingSpeechPath, canonical(baseConfig), { mode: 0o600, flag: "wx" });
          await assert.rejects(
            createProductionWeb2BootstrapInputs(missingSpeechPath),
            /production_web2_configuration_keys_changed/,
          );

          configPath = join(directory, "backend.json");
          await writeFile(
            configPath,
            canonical({ ...baseConfig, speech: { keyRef: "community-speech", keyGeneration: 1 } }),
            { mode: 0o600, flag: "wx" },
          );
        }
        factory = await createProductionWeb2BootstrapInputs(configPath, {
          hostedTransport: transport,
          managedTransport: installed.transport,
          dnsResolver: resolver,
          pinTransport,
          contentTransport: pinTransport,
          speechTransport: async (request: Request) =>
            request.headers.get("xi-api-key") === "sk_fixture_prod_speech"
              ? elevenLabsAccepts(request)
              : new Response("refused", { status: 401 }),
          telegramTransport,
        });
        assert(factory.communitySpeech, "production bootstrap must supply communitySpeech unconditionally");
        assert(factory.communityTelegram, "production bootstrap must supply communityTelegram");
        return factory;
      },
    },
  });
  const f = wizard;
  assert(factory && wizardDir);

  // 3. Drive disposable community through DNS, storage, required speech, install,
  //    registration, and publishing attach to live using the normal production constructor.
  let view = await f.send("dns-select", { name: f.communityName, hostname });
  txtValue = view.dns?.challenge?.value ?? "";
  assert.equal((await f.send("dns-check", {})).dns?.control, "verified");
  await f.send("storage-save", { requestId: randomBytes(16).toString("hex"), token, baseGeneration: null });
  const blockedPrepare = await f.post("prepare", f.prepareInput);
  assert.equal(blockedPrepare.status, 409);
  assert.equal(blockedPrepare.body.code, "web2_speech_credential_required");
  await f.send("speech-save", {
    requestId: randomBytes(16).toString("hex"),
    apiKey: "sk_fixture_prod_speech",
    baseGeneration: null,
  });
  view = await f.prepare();
  view = await f.send("authorize", { signature: await f.sign(view.challenge) });
  await f.install();
  await f.mine();
  view = await f.send("reconcile", {});
  const regOp = view.enrollment?.operations.find((op) => op.kind === "registration" && op.state === "consumed");
  assert(regOp?.transactionHash);
  const tx = await services.chain.client.getTransaction({ hash: regOp.transactionHash as Hex });
  assert(tx.type === "eip1559" && tx.to !== null && tx.blockHash !== null);
  const raw = serializeTransaction({
    type: "eip1559", chainId: tx.chainId, nonce: tx.nonce, gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
    to: tx.to, value: tx.value, data: tx.input, accessList: tx.accessList,
  }, { r: tx.r, s: tx.s, v: tx.v });
  const wizardOriginal = await readPrivateJSON<Journal>(f.journal);
  assert(view.enrollment && wizardOriginal.plan && wizardOriginal.installDraft);
  const { configuration, deployment } = wizardOriginal.installDraft;
  const derived = structuredClone(services.registration);
  Object.assign(derived.scope, {
    enrollmentId: view.enrollment.enrollmentId,
    installationId: configuration.installationId,
    deploymentDigest: hashJson(deployment),
    communityId: configuration.communityId,
    origin: configuration.app.origin,
    controller: configuration.controller,
    publisher: configuration.publisher,
    postsContract: configuration.postsContract,
    policy: configuration.policies.admission,
  });
  Object.assign(derived.grant, {
    communityId: configuration.communityId,
    communityOrigin: configuration.app.origin,
    policy: configuration.policies.admission,
    destination: { chainId: configuration.chainId, postsContract: configuration.postsContract, publisher: configuration.publisher },
  });
  derived.grant.sha256 = ownerGrantDigest(derived.grant);
  derived.deployment = deployment;
  derived.configurationSha256 = hashJson(configuration);
  derived.registrationOriginal = { plan: wizardOriginal.plan, rawTransaction: raw, transactionHash: regOp.transactionHash as Hex };
  const derivedSigned = installed.provisionSigner(derived);
  await services.admitDerivedRegistration(derivedSigned);
  const derivedInputs = await provisionWeb2ManagedServiceInputs({
    body: {
      schema: "pirate.linux-web2-managed-service-inputs/1",
      installationId: installed.installationId,
      serviceTrust: installed.trust,
      registration: derivedSigned,
      publisherPolicy: installed.record.body.publisherPolicy,
      managedProfileHash: hashText("managed fixture profile"),
      managedProfileGeneration: 1,
    },
    trust: installed.trust,
    signing: installed.key,
    keyReference: "host-issuer",
    generation: 1,
  });
  await writeFile(installed.installedInputsFile, canonical(derivedInputs), { mode: 0o600 });
  view = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
  view = await f.send("publishing-authorize", {
    signature: await f.sign(view.publishing!.typedData),
    requestDigest: view.publishing!.requestDigest,
    reviewed: true,
  });
  view = await f.send("publishing-attach", {});
  assert.equal(view.publishing?.live, true);
  assert.equal(view.telegram?.state, "disconnected");

  // 4. Open real host Unix-domain speech & Telegram proxies against the same
  //    Wizard state directory and boot the real linux-community Worker +
  //    TelegramSignupFreeState DO wired to COMMUNITY_TELEGRAM_SERVICE.
  const plan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(installPlanFile);
  const finalPlan = verifyRecord(plan, installed.trust);
  const nativeOriginal = canonical({
    schema: "pirate.web2-native-application-original/1", trust: installed.trust,
    durableScope: finalPlan.durableScope, record: plan,
    release: installed.provisionSigner({
      schema: "pirate.complete-linux-web2-release/1",
      artifactDigest: finalPlan.releaseArtifactDigest, sourceDigest: finalPlan.releaseSourceDigest,
      graph: { installationId: finalPlan.installationId, durableScope: finalPlan.durableScope,
        directoryRuntimeBinding: JSON.stringify(finalPlan.draft.deployment) },
    }),
  });
  const app = await build({ entryPoints: ["services/linux-community.ts"], bundle: true, write: false,
    format: "esm", platform: "browser", external: ["node:*"], logLevel: "silent" });
  const startHostAndWorker = async (initialize = false) => {
    await worker?.dispose();
    await hostTelegram?.close();
    await hostSpeech?.close();
    hostSpeech = await openInstalledCommunitySpeech(wizardDir!, factory!.binding, factory!.communitySpeech!);
    hostTelegram = await openInstalledCommunityTelegram(wizardDir!, factory!.binding, factory!.communityTelegram!);
    const telegramSocketPath = hostTelegram.socketPath;
    const speechSocketPath = hostSpeech.socketPath;
    worker = new Miniflare({
      name: "linux-telegram-wizard-managed",
      modules: true,
      script: app.outputFiles[0]!.text,
      compatibilityDate: "2026-08-06",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "paired-telegram-db" },
      d1Persist: join(evidence, "tg-app-d1"),
      r2Buckets: ["MEDIA"],
      durableObjects: {
        TELEGRAM_SIGNUP_FREE: { className: "TelegramSignupFreeState", useSQLite: true },
      },
      durableObjectsPersist: join(evidence, "tg-app-do"),
      bindings: {
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginal,
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
        WEB2_PUBLISHING_ACTIVATION_JSON: await readFile(activationFile, "utf8"),
        RECOGNITION_PROFILE_JSON: JSON.stringify(configuration.policies.recognition),
        COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + Buffer.from(services.publisherKey).toString("hex"),
        TELEGRAM_WIZARD_MANAGED: "1",
      },
      serviceBindings: {
        COMMUNITY_PIN_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
        MANAGED_RELEASE_SERVICE: async (request: MiniflareRequest) =>
          services.health(Object.fromEntries(request.headers)),
        COMMUNITY_SPEECH_SERVICE: async (request: MiniflareRequest) => {
          const res = await fetchCommunitySpeechSocket(
            speechSocketPath,
            new Request(request.url, {
              method: request.method,
              headers: Object.fromEntries(request.headers),
              body: request.method === "POST" ? await request.arrayBuffer() : undefined,
            }),
          );
          return new MiniflareResponse(await res.arrayBuffer(), {
            status: res.status,
            headers: Object.fromEntries(res.headers),
          });
        },
        COMMUNITY_TELEGRAM_SERVICE: async (request: MiniflareRequest) => {
          const res = await fetchCommunityTelegramSocket(
            telegramSocketPath,
            new Request(request.url, {
              method: request.method,
              headers: Object.fromEntries(request.headers),
              body: request.method === "POST" ? await request.arrayBuffer() : undefined,
            }),
          );
          return new MiniflareResponse(await res.arrayBuffer(), {
            status: res.status,
            headers: Object.fromEntries(res.headers),
          });
        },
      },
      outboundService: async (request: MiniflareRequest) => {
        const url = new URL(request.url);
        assert([new URL(deployment.rpcUrl).origin, ...deployment.ipfsGateways.map(gateway => new URL(gateway).origin)].includes(url.origin));
        const result = await fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers),
          body: request.method === "POST" ? await request.arrayBuffer() : undefined });
        return new MiniflareResponse(await result.arrayBuffer(), { status: result.status, headers: Object.fromEntries(result.headers) });
      },
    });
    if (initialize) {
      const db = await worker.getD1Database("DB");
      await initializePairedApplication(db, nativeOriginal, artifactDigest);
    }
  };
  await startHostAndWorker(true);

  const deliverStartUpdate = async (updateId: number, secretToken: string) =>
    worker!.dispatchFetch(origin + "/api/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": secretToken,
      },
      body: JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 70001, type: "private" },
          from: { id: 70001, is_bot: false, first_name: "Guest" },
          text: "/start",
        },
      }),
    });
  const waitForBotReply = async (botId: string, expectedToken: string, method: "sendMessage" | "unpinChatMessage", minCount: number) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const sent = telegramCalls.filter((c) => c.method === method && c.botId === botId);
      if (sent.length >= minCount) {
        assert.equal(sent[sent.length - 1]!.token, expectedToken);
        return sent[sent.length - 1]!;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(
      `timed out waiting for ${method} for bot ${botId}; calls=${JSON.stringify(telegramCalls.map((c) => ({ method: c.method, botId: c.botId })))}`,
    );
  };

  // Before connecting: webhook delivery fails closed with 404.
  const preConnect = await deliverStartUpdate(1, "any-secret-token");
  assert.equal(preConnect.status, 404, await preConnect.clone().text());

  // Connect Bot 1 through the production Wizard -> @harborlightsbot -> simulated delivery works.
  const conn1 = await f.send("telegram-connect", {
    botToken: bot1Token,
    requestId: "a".repeat(32),
    baseGeneration: 0,
  });
  assert.equal(conn1.telegram?.state, "connected");
  assert.equal(conn1.telegram?.username, "@harborlightsbot");
  assert.equal(conn1.telegram?.generation, 1);
  const hook1 = telegramWebhooks.get("9121969577");
  assert(hook1 && hook1.url === origin + "/api/telegram/webhook" && hook1.secretToken.length >= 32);
  assert.equal((await lstat(join(wizardDir, "telegram-bot/bot-token.secret"))).mode & 0o777, 0o600);
  // Wrong secret rejected with 401; active Bot 1 secret delivers and replies with Bot 1 token.
  assert.equal((await deliverStartUpdate(2, "wrong-secret-token")).status, 401);
  assert.equal((await deliverStartUpdate(3, hook1.secretToken)).status, 200);
  await waitForBotReply("9121969577", bot1Token, "sendMessage", 1);
  await assertEmptyFeed(worker!, origin, configuration.communityId);

  // Replace Bot 1 with Bot 2 through the production Wizard -> old secret immediately rejected,
  // Bot 1 webhook deleted, Bot 2 secret delivers and replies with Bot 2 token (no Worker restart).
  const conn2 = await f.send("telegram-connect", {
    botToken: bot2Token,
    requestId: "b".repeat(32),
    baseGeneration: 1,
  });
  assert.equal(conn2.telegram?.state, "connected");
  assert.equal(conn2.telegram?.username, "@harbornightsbot");
  assert.equal(conn2.telegram?.generation, 2);
  assert.equal(telegramWebhooks.has("9121969577"), false);
  const hook2 = telegramWebhooks.get("9221969588");
  assert(hook2 && hook2.secretToken !== hook1.secretToken);
  assert.equal((await deliverStartUpdate(4, hook1.secretToken)).status, 401);
  assert.equal((await deliverStartUpdate(5, hook2.secretToken)).status, 200);
  await waitForBotReply("9221969588", bot2Token, "sendMessage", 1);

  // Restart production bootstrap, host sockets, and Worker -> Bot 2 survives restart and still delivers.
  await f.restart();
  await startHostAndWorker(false);
  const restartedView = await f.state();
  assert.equal(restartedView.telegram?.state, "connected");
  assert.equal(restartedView.telegram?.username, "@harbornightsbot");
  assert.equal(restartedView.telegram?.generation, 2);
  assert.equal((await deliverStartUpdate(6, hook2.secretToken)).status, 200);
  // A second /start sends a new list. The DO storage still knows the old one, whose pin goes.
  await waitForBotReply("9221969588", bot2Token, "sendMessage", 2);
  await waitForBotReply("9221969588", bot2Token, "unpinChatMessage", 1);

  // Disconnect Bot 2 -> webhook deleted, secrets removed, delivery immediately rejected (404),
  // and stays disconnected across restart.
  const disc = await f.send("telegram-disconnect", { baseGeneration: 2 });
  assert.equal(disc.telegram?.state, "disconnected");
  assert.equal(telegramWebhooks.has("9221969588"), false);
  await assert.rejects(lstat(join(wizardDir, "telegram-bot/bot-token.secret")), /ENOENT/);
  assert.equal((await deliverStartUpdate(7, hook2.secretToken)).status, 404);

  await f.restart();
  await startHostAndWorker(false);
  assert.equal((await f.state()).telegram?.state, "disconnected");
  assert.equal((await deliverStartUpdate(8, hook2.secretToken)).status, 404);
});

test("production bootstrap gates Wizard Telegram and socket on signed wizard-managed mode while retaining legacy static delivery", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "paired-tg-modes-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence, deferredOriginal: true });
  t.after(async () => {
    await services.close();
  });

  const signingDirectory = join(evidence, "signing");
  await mkdir(signingDirectory, { mode: 0o700 });
  const installed = await services.linuxInputs({
    directory: signingDirectory,
    installPlanFile: join(evidence, "web2-original.json"),
  });
  const policy = parsePolicyDocument(installed.record.body.publisherPolicy);
  const ipv4 = "203.0.113.10";
  const durableScope = canonicalDigest({ fixture: "production Telegram mode gating", installationId: installed.installationId });
  const hostFingerprint = "fixture-installation";
  const artifactDigest = hashText("disposable bootstrap artifact reference");
  const sourceDigest = hashText(await readFile("deploy/linux/web2-production-bootstrap.ts", "utf8"));
  const target: InstalledTarget = {
    installationId: installed.installationId, daemonId: "fixture", docker: "/fixture/docker",
    dockerSha256: "1".repeat(64), socket: "/fixture/docker.sock", dockerConfig: join(evidence, "docker"),
    stateRoot: evidence, maintenanceDirectory: join(evidence, "maintenance"), resourceDirectory: join(evidence, "resources"),
    outputDirectory: join(evidence, "output"), cwd: evidence, environment: {},
    containers: [], hostWriters: [], allowedReadOnlyRoots: [], allowedWritableRoots: [],
  };
  const ingress = publicIngressFrom({
    schema: "pirate.linux-public-ingress/1", origin: "https://modes.example", upstream: "https://127.0.0.1:43443",
    upstreamServerName: "upstream.example", upstreamCaFile: join(evidence, "ca.pem"), upstreamCaSha256: "2".repeat(64),
    executable: "/fixture/caddy", executableSha256: "3".repeat(64), configurationFile: join(evidence, "Caddyfile"),
    dataDirectory: join(evidence, "ingress"), httpPort: 80, httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  });
  const legacyBotId = "9331969511";
  const legacyBotToken = `${legacyBotId}:LegacyStaticBotToken_0123456789abc`;
  const legacyWebhookSecret = "LegacyStaticWebhookSecret_0123456789abcdef";
  const legacyBotTokenFile = join(evidence, "legacy-bot-token.secret");
  const legacyWebhookSecretFile = join(evidence, "legacy-webhook-secret.secret");
  const legacyTelegramStateRoot = join(evidence, "legacy-telegram-do");
  await mkdir(legacyTelegramStateRoot, { mode: 0o700 });
  await writeFile(legacyBotTokenFile, legacyBotToken + "\n", { mode: 0o600 });
  await writeFile(legacyWebhookSecretFile, legacyWebhookSecret + "\n", { mode: 0o600 });

  let providerCalls = 0;
  const telegramTransport: typeof fetch = async () => {
    providerCalls += 1;
    throw new Error("provider_call_must_not_occur");
  };
  const injectedSetup = await createWeb2TelegramSetup({
    directory: join(evidence, "injected-telegram"),
    transport: telegramTransport,
  });

  const cases: Array<{
    name: string;
    telegramPolicy?: Web2TelegramPolicySelection;
    expectGraphTelegram: boolean;
  }> = [
    { name: "absent", telegramPolicy: undefined, expectGraphTelegram: false },
    {
      name: "disabled",
      telegramPolicy: { schema: "pirate.web2-telegram-policy/1", enabled: false },
      expectGraphTelegram: false,
    },
    {
      name: "legacy-static",
      telegramPolicy: {
        schema: "pirate.web2-telegram-policy/1",
        enabled: true,
        mode: "static",
        stateRoot: legacyTelegramStateRoot,
        botId: legacyBotId,
        generation: 1,
        botTokenFile: legacyBotTokenFile,
        webhookSecretFile: legacyWebhookSecretFile,
        speech: { mode: "community-speech-service" },
      },
      expectGraphTelegram: true,
    },
  ];

  let legacyAppliedGraph: NativeGraph | undefined;
  let legacyOrigin = "";

  for (const modeCase of cases) {
    const caseDir = join(evidence, modeCase.name);
    const bindingDir = join(caseDir, "binding");
    const nativeRuntimeDir = join(caseDir, "native-runtime");
    const readbackKeyFile = join(caseDir, "readback.key");
    await mkdir(bindingDir, { recursive: true, mode: 0o700 });
    await mkdir(nativeRuntimeDir, { recursive: true, mode: 0o700 });
    await writeFile(readbackKeyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
    const hostname = `${modeCase.name}.modes.example`;
    const origin = `https://${hostname}`;

    const baseGraph: NativeGraph = {
      installationId: installed.installationId,
      durableScope,
      releaseRoot: "/opt/pirate/release",
      schemaPath: "/opt/pirate/release/workerd.capnp",
      stateRoots: {
        database: join(caseDir, "db"),
        objects: join(caseDir, "obj"),
        jobs: join(caseDir, "jobs"),
        scheduler: join(caseDir, "sched"),
        readiness: join(caseDir, "ready"),
      },
      socket: join(caseDir, "workerd.sock"),
      applicationBindings: [],
      actors: [],
      requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
      queueConfiguration: { scope: durableScope },
      maintenanceConfiguration: { scope: durableScope },
      directoryRuntimeBinding: JSON.stringify({ origin }),
      allowedOrigins:
        modeCase.name === "legacy-static"
          ? [origin, "https://api.telegram.org"]
          : [origin],
      secretBindings: [],
      listenAddress: "127.0.0.1:18788",
      tls: { keyFile: "/etc/pirate/tls.key", certificateFile: "/etc/pirate/tls.crt" },
      migrationPlanFile: "/opt/pirate/release/migration-plan.json",
      probePlanFile: "/opt/pirate/release/probe-plan.json",
      readbackKeyFile,
    };
    if (modeCase.telegramPolicy) {
      const applied = applyWeb2TelegramToGraph(baseGraph, modeCase.telegramPolicy);
      assert.equal(applied.telegramEnabled, modeCase.expectGraphTelegram);
      assert.equal(web2TelegramIsWizardManaged(applied.graph), false);
      await verifyWeb2TelegramSecretCustody(applied.graph);
      const capnp = renderFullNativeConfig(applied.graph, "serve", "2".repeat(64), undefined, applied.graph.socket, true, true, false);
      assert(!capnp.includes("COMMUNITY_TELEGRAM_SERVICE"));
      assert(!capnp.includes("TELEGRAM_WIZARD_MANAGED"));
      if (modeCase.name === "legacy-static") {
        legacyAppliedGraph = applied.graph;
        legacyOrigin = origin;
      }
    }

    let factory: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;
    let wizardDir: string | undefined;
    const f = await hostedWizardFixture({
      scriptedInstallation: true,
      productionEntry: {
        hostInstallationId: installed.installationId,
        chain: services.chain,
        policy,
        notice: "explicit local fixture notice",
        async open({ directory, deployment, configuration, notice, transport }) {
          wizardDir = directory;
          const controlDirectory = join(directory, "control");
          await mkdir(controlDirectory, { recursive: true, mode: 0o700 });
          const cfgPath = join(directory, `backend-${modeCase.name}.json`);
          await writeFile(
            cfgPath,
            canonical({
              schema: "pirate.production-web2-bootstrap/1",
              installationId: installed.installationId,
              controlDirectory,
              trust: installed.trust,
              bootstrap: installed.provisionSigner({
                schema: "pirate.linux-web2-bootstrap-release/1",
                artifactDigest,
                sourceDigest,
              }),
              bindingPolicy: installed.provisionSigner({
                schema: "pirate.web2-runtime-binding-policy/1",
                bootstrapArtifactDigest: artifactDigest,
                bootstrapSourceDigest: sourceDigest,
                installationId: installed.installationId,
                generation: 1,
                graph: { installationId: installed.installationId, durableScope, readbackKeyFile, applicationBindings: [], secretBindings: [], actors: [] },
                origin,
                target,
                ingress,
                nativeRuntimeDirectory: nativeRuntimeDir,
                hostFingerprint,
                ...(modeCase.telegramPolicy ? { telegram: modeCase.telegramPolicy } : {}),
                publisherCustody: {
                  keyReference: services.registration.custody.keyReference,
                  generation: services.registration.custody.generation,
                  publisher: services.registration.custody.publisher,
                },
                currentAdmissionFile: join(bindingDir, "admission.json"),
                bindingDirectory: bindingDir,
              }),
              keyAuthenticationFile: installed.keyAuthenticationFile,
              keyAgent: { socket: installed.keyAgentSocket, web2SigningDirectory: join(evidence, "signing") },
              managedInputsFile: installed.installedInputsFile,
              managedInputsTrust: installed.trust,
              rpcTransportUrl: deployment.rpcUrl,
              signingOrigin: "https://signing.example",
              wizardDirectory: directory,
              media: { keyRef: "community-media", keyGeneration: 1 },
              speech: { keyRef: "community-speech", keyGeneration: 1 },
              dns: { serverIpv4: ipv4 },
              canonicalIngress: { port: 443, caFile: join(directory, "unused-ca.pem") },
              wizard: { policy: installed.record.body.publisherPolicy, notice, configuration, deployment },
            }),
            { mode: 0o600 },
          );
          factory = await createProductionWeb2BootstrapInputs(cfgPath, {
            hostedTransport: transport,
            managedTransport: installed.transport,
            telegramTransport,
          });
          assert.equal(factory.communityTelegram, undefined, `${modeCase.name} must not expose communityTelegram`);
          await assert.rejects(
            openInstalledCommunityTelegram(directory, factory.binding, { transport: telegramTransport }),
            /community_telegram_wizard_managed_required/,
          );
          await assert.rejects(lstat(communityTelegramSocket(readbackKeyFile)), /ENOENT/);
          return factory;
        },
      },
    });
    try {
      assert(factory && wizardDir);
      // Even a manual attempt to pass an adapter into createWizard is refused for non-wizard-managed modes.
      await assert.rejects(
        factory.createWizard({
          directory: wizardDir,
          dist: join(evidence, "unused-dist"),
          installation: {} as never,
          authorization: {} as never,
          telegram: injectedSetup,
        }),
        /web2_telegram_wizard_managed_policy_required/,
      );

      const state = await f.state();
      assert.equal(state.telegram, null, `${modeCase.name} view.telegram must be null`);
      const connectRes = await f.post("telegram-connect", {
        botToken: legacyBotToken,
        requestId: "c".repeat(32),
        baseGeneration: 0,
      });
      assert.equal(connectRes.status, 503);
      assert.equal(connectRes.body.code, "web2_telegram_unavailable");
      const checkRes = await f.post("telegram-check", { requestId: "c".repeat(32) });
      assert.equal(checkRes.status, 503);
      assert.equal(checkRes.body.code, "web2_telegram_unavailable");
      const discRes = await f.post("telegram-disconnect", { baseGeneration: 0 });
      assert.equal(discRes.status, 503);
      assert.equal(discRes.body.code, "web2_telegram_unavailable");
      assert.equal(providerCalls, 0, `${modeCase.name} must issue zero Telegram provider calls`);
    } finally {
      await f.close();
    }
  }

  // Verify legacy static Telegram bindings rendered by applyWeb2TelegramToGraph
  // still deliver webhooks through the installed Worker without COMMUNITY_TELEGRAM_SERVICE.
  assert(legacyAppliedGraph && legacyOrigin);
  const legacyOutboundCalls: Array<{ url: string; method: string }> = [];
  const appBundle = await build({
    stdin: {
      contents: `
        import { TelegramSignupFreeStateImplementation } from "./services/community-application.ts";
        export default {
          fetch(req, env) {
            const url = new URL(req.url);
            if (url.pathname === "/api/telegram/webhook" && !url.search) {
              return env.TELEGRAM_SIGNUP_FREE.getByName("legacy-community").fetch(req);
            }
            return new Response("not_found", { status: 404 });
          },
        };
        export class TelegramSignupFreeState extends TelegramSignupFreeStateImplementation {}
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["node:*"],
    logLevel: "silent",
  });
  const staticBindings: Record<string, string> = {};
  for (const b of legacyAppliedGraph.applicationBindings) {
    if (b.text !== undefined) staticBindings[b.name] = b.text;
  }
  for (const s of legacyAppliedGraph.secretBindings) {
    staticBindings[s.name] = (await readFile(s.path, "utf8")).trim();
  }
  assert.equal(staticBindings.TELEGRAM_BOT_ID, legacyBotId);
  assert.equal(staticBindings.TELEGRAM_BOT_GENERATION, "1");
  assert.equal(staticBindings.TELEGRAM_BOT_TOKEN, legacyBotToken);
  assert.equal(staticBindings.TELEGRAM_WEBHOOK_SECRET, legacyWebhookSecret);
  assert.equal(staticBindings.TELEGRAM_WIZARD_MANAGED, undefined);

  const legacyDeployment = services.registration.deployment;
  const legacyWorker = new Miniflare({
    name: "linux-legacy-static-telegram",
    modules: true,
    script: appBundle.outputFiles[0]!.text,
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "legacy-static-db" },
    d1Persist: join(evidence, "legacy-d1"),
    r2Buckets: ["MEDIA"],
    durableObjects: {
      TELEGRAM_SIGNUP_FREE: { className: "TelegramSignupFreeState", useSQLite: true },
    },
    durableObjectsPersist: join(evidence, "legacy-do"),
    bindings: {
      ...staticBindings,
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(legacyDeployment),
    },
    serviceBindings: {
      COMMUNITY_PIN_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      MANAGED_RELEASE_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      COMMUNITY_SPEECH_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
    },
    outboundService: async (request: MiniflareRequest) => {
      const url = new URL(request.url);
      if (url.origin === "https://api.telegram.org") {
        legacyOutboundCalls.push({ url: request.url, method: request.method });
        assert(url.pathname.startsWith(`/bot${legacyBotToken}/`));
        const method = url.pathname.slice(`/bot${legacyBotToken}/`.length);
        if (method === "sendMessage") return MiniflareResponse.json({ ok: true, result: { message_id: 901 } });
        return MiniflareResponse.json({ ok: true, result: true });
      }
      const allowedOrigins = [
        new URL(legacyDeployment.rpcUrl).origin,
        ...legacyDeployment.ipfsGateways.map((gateway) => new URL(gateway).origin),
      ];
      if (allowedOrigins.includes(url.origin)) {
        const result = await fetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          body: request.method === "POST" ? await request.arrayBuffer() : undefined,
        });
        return new MiniflareResponse(await result.arrayBuffer(), {
          status: result.status,
          headers: Object.fromEntries(result.headers),
        });
      }
      return new MiniflareResponse("unexpected", { status: 502 });
    },
  });
  try {
    const db = await legacyWorker.getD1Database("DB");
    const migrationNames = (await readdir("apps/community-wizard/infra/migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort();
    for (const name of migrationNames) {
      const migration = await readFile("apps/community-wizard/infra/migrations/" + name, "utf8");
      await db.exec(migration.replace(/--[^\n]*/g, "").replace(/\r?\n/g, " "));
    }
    const deliverLegacy = (updateId: number, secretToken: string) =>
      legacyWorker.dispatchFetch(legacyDeployment.origin + "/api/telegram/webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": secretToken,
        },
        body: JSON.stringify({
          update_id: updateId,
          message: {
            message_id: updateId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 80001, type: "private" },
            from: { id: 80001, is_bot: false, first_name: "Guest" },
            text: "/start",
          },
        }),
      });
    assert.equal((await deliverLegacy(1, "wrong-secret")).status, 403);
    assert.equal((await deliverLegacy(2, legacyWebhookSecret)).status, 200);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !legacyOutboundCalls.some((c) => c.url.endsWith("/sendMessage"))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert(
      legacyOutboundCalls.some((c) => c.url === `https://api.telegram.org/bot${legacyBotToken}/sendMessage`),
      "legacy static Telegram delivery must send via static TELEGRAM_BOT_TOKEN",
    );
  } finally {
    await legacyWorker.dispose();
  }
});

test("community-telegram-service binds credentials to immutable generation files across overlapping replacement and delivery", async (t) => {
  const evidence = await mkdtemp(join(tmpdir(), "tg-gen-binding-"));
  const readbackKeyFile = join(evidence, "readback.key");
  await writeFile(readbackKeyFile, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });

  const bot1Id = "9411969501";
  const bot2Id = "9421969502";
  const bot1Token = `${bot1Id}:GenBoundBotOne_0123456789abcdef`;
  const bot2Token = `${bot2Id}:GenBoundBotTwo_0123456789abcdef`;
  const bots = new Map([
    [bot1Token, { id: bot1Id, username: "genboundonebot" }],
    [bot2Token, { id: bot2Id, username: "genboundtwobot" }],
  ]);
  const secretsByBot = new Map<string, string>();
  const webhooksByBot = new Map<string, string>();
  const deliveredCalls: Array<{ botId: string; token: string; method: string }> = [];
  let delayNextSetWebhookMs = 0;

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = /^\/bot([^/]+)\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    assert(match);
    const [, token, method] = match;
    const bot = bots.get(token!);
    if (!bot) return Response.json({ ok: false, error_code: 401 }, { status: 401 });
    const rawBody =
      init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : typeof init?.body === "string"
          ? init.body
          : "";
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    if (method === "getMe") {
      return Response.json({ ok: true, result: { id: Number(bot.id), is_bot: true, username: bot.username } });
    }
    if (method === "getWebhookInfo") {
      return Response.json({ ok: true, result: { url: webhooksByBot.get(bot.id) ?? "" } });
    }
    if (method === "setWebhook") {
      if (delayNextSetWebhookMs > 0) {
        const ms = delayNextSetWebhookMs;
        delayNextSetWebhookMs = 0;
        await new Promise((r) => setTimeout(r, ms));
      }
      secretsByBot.set(bot.id, String(parsed.secret_token ?? ""));
      webhooksByBot.set(bot.id, String(parsed.url ?? ""));
      return Response.json({ ok: true, result: true });
    }
    if (method === "setMyCommands") {
      return Response.json({ ok: true, result: true });
    }
    if (method === "deleteWebhook") {
      secretsByBot.delete(bot.id);
      webhooksByBot.delete(bot.id);
      return Response.json({ ok: true, result: true });
    }
    deliveredCalls.push({ botId: bot.id, token: token!, method: method! });
    return Response.json({ ok: true, result: { message_id: deliveredCalls.length } });
  };

  // 1. Stale mutable alias window: state.json points to Bot 2 (gen 2), while
  //    mutable bot-token.secret / webhook-secret.secret still hold Bot 1 (gen 1).
  const dir1 = join(evidence, "stale-alias");
  const setup1 = await createWeb2TelegramSetup({ directory: dir1, transport });
  const listener1 = await listenCommunityTelegram(
    readbackKeyFile,
    communityTelegramService({ setup: setup1, transport }),
  );
  t.after(() => listener1.close());
  const ctx = { origin: "https://genbound.example" };
  await setup1.act("telegram-connect", { botToken: bot1Token, requestId: "1".repeat(32), baseGeneration: 0 }, ctx);
  const bot1Secret = secretsByBot.get(bot1Id)!;
  assert(bot1Secret.length >= 32);
  await setup1.act("telegram-connect", { botToken: bot2Token, requestId: "2".repeat(32), baseGeneration: 1 }, ctx);
  const bot2Secret = secretsByBot.get(bot2Id)!;
  assert(bot2Secret.length >= 32 && bot2Secret !== bot1Secret);

  // Overwrite mutable aliases with Bot 1's stale credentials while state.json is Bot 2 gen 2.
  await writeFile(setup1.tokenPath, bot1Token + "\n", { mode: 0o600 });
  await writeFile(setup1.secretPath, bot1Secret + "\n", { mode: 0o600 });

  const staleVerify = await fetchCommunityTelegramSocket(
    listener1.socketPath,
    new Request("https://telegram.internal/v1/verify-webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": bot1Secret },
    }),
  );
  assert.equal(staleVerify.status, 401, "stale mutable alias secret must never authenticate active Bot 2");

  const validVerify = await fetchCommunityTelegramSocket(
    listener1.socketPath,
    new Request("https://telegram.internal/v1/verify-webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": bot2Secret },
    }),
  );
  assert.equal(validVerify.status, 200);
  assert.deepEqual(await validVerify.json(), { botId: bot2Id, generation: 2, username: "@genboundtwobot" });

  const sendGen2 = await fetchCommunityTelegramSocket(
    listener1.socketPath,
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": bot2Id,
        "x-pirate-telegram-generation": "2",
      },
      body: JSON.stringify({ chat_id: 1, text: "hello" }),
    }),
  );
  assert.equal(sendGen2.status, 200);
  assert.equal(deliveredCalls.length, 1);
  assert.equal(deliveredCalls[0]!.botId, bot2Id);
  assert.equal(deliveredCalls[0]!.token, bot2Token);

  // 2. Paused read() across replacement & retirement of gen 1:
  //    Request reads Bot 1 gen 1, replacement promotes Bot 2 gen 2 and unlinks gen 1 files,
  //    then the paused requests resume and must fail closed (404) with zero cross-bot pairing.
  const dir2 = join(evidence, "paused-read");
  const setup2 = await createWeb2TelegramSetup({ directory: dir2, transport });
  await setup2.act("telegram-connect", { botToken: bot1Token, requestId: "3".repeat(32), baseGeneration: 0 }, ctx);
  const s2Bot1Secret = secretsByBot.get(bot1Id)!;
  let releasePausedReads!: () => void;
  const pausedGate = new Promise<void>((resolve) => {
    releasePausedReads = resolve;
  });
  let pausedCount = 0;
  let twoPaused!: () => void;
  const waitTwoPaused = new Promise<void>((resolve) => {
    twoPaused = resolve;
  });
  let pauseReads = true;
  const wrappedSetup2 = {
    generationTokenPath: setup2.generationTokenPath,
    generationSecretPath: setup2.generationSecretPath,
    async read() {
      const v = await setup2.read();
      if (pauseReads && v.generation === 1) {
        pausedCount += 1;
        if (pausedCount === 2) twoPaused();
        await pausedGate;
      }
      return v;
    },
  };
  const dispatch2 = communityTelegramService({ setup: wrappedSetup2, transport });
  const callsBeforePaused = deliveredCalls.length;
  const pausedVerify = dispatch2(
    new Request("https://telegram.internal/v1/verify-webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": s2Bot1Secret },
    }),
  );
  const pausedSend = dispatch2(
    new Request("https://telegram.internal/v1/bot/sendMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pirate-telegram-bot-id": bot1Id,
        "x-pirate-telegram-generation": "1",
      },
      body: JSON.stringify({ chat_id: 2, text: "stale" }),
    }),
  );
  await waitTwoPaused;
  pauseReads = false;
  // Replace Bot 1 with Bot 2 while those two requests hold view.generation === 1.
  await setup2.act("telegram-connect", { botToken: bot2Token, requestId: "4".repeat(32), baseGeneration: 1 }, ctx);
  const s2Bot2Secret = secretsByBot.get(bot2Id)!;
  // Also fire a paused verify supplying Bot 2's secret against the retired gen 1 view:
  // gen 1's immutable secret file is gone, so it cannot verify as Bot 1 either.
  releasePausedReads();
  const [pausedVerifyRes, pausedSendRes] = await Promise.all([pausedVerify, pausedSend]);
  assert.equal(pausedVerifyRes.status, 404);
  assert.equal(pausedSendRes.status, 404);
  assert.equal(deliveredCalls.length, callsBeforePaused, "retired generation send must fail closed with zero upstream calls");
  // Sanity: fresh request for Bot 2 gen 2 succeeds immediately.
  const freshVerify = await dispatch2(
    new Request("https://telegram.internal/v1/verify-webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": s2Bot2Secret },
    }),
  );
  assert.equal(freshVerify.status, 200);
  assert.deepEqual(await freshVerify.json(), { botId: bot2Id, generation: 2, username: "@genboundtwobot" });

  // 3. Overlapping replacement + concurrent webhook/send storm:
  //    Every 200 verify must match the bot owning the supplied secret;
  //    every upstream Bot API call must pair the exact requested botId with its own token.
  const dir3 = join(evidence, "overlap-storm");
  const setup3 = await createWeb2TelegramSetup({ directory: dir3, transport });
  const dispatch3 = communityTelegramService({ setup: setup3, transport });
  await setup3.act("telegram-connect", { botToken: bot1Token, requestId: "5".repeat(32), baseGeneration: 0 }, ctx);
  const s3Bot1Secret = secretsByBot.get(bot1Id)!;
  delayNextSetWebhookMs = 40;
  const callsBeforeStorm = deliveredCalls.length;
  let replacementDone = false;
  const replacementPromise = setup3
    .act(
      "telegram-connect",
      { botToken: bot2Token, requestId: "6".repeat(32), baseGeneration: 1 },
      ctx,
    )
    .finally(() => {
      replacementDone = true;
    });
  const stormResults: Array<{ kind: string; status: number; claimedBotId?: string; expectedBotId: string }> = [];
  let postIterations = 0;
  for (let i = 0; i < 200 && postIterations < 3; i += 1) {
    if (replacementDone) postIterations += 1;
    const s3Bot2SecretNow = secretsByBot.get(bot2Id) ?? "not-yet-set-secret-token-000000000000";
    const [v1, v2, b1, b2] = await Promise.all([
      dispatch3(
        new Request("https://telegram.internal/v1/verify-webhook", {
          method: "POST",
          headers: { "x-telegram-bot-api-secret-token": s3Bot1Secret },
        }),
      ),
      dispatch3(
        new Request("https://telegram.internal/v1/verify-webhook", {
          method: "POST",
          headers: { "x-telegram-bot-api-secret-token": s3Bot2SecretNow },
        }),
      ),
      dispatch3(
        new Request("https://telegram.internal/v1/bot/sendMessage", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pirate-telegram-bot-id": bot1Id,
            "x-pirate-telegram-generation": "1",
          },
          body: JSON.stringify({ chat_id: 10 + i, text: "b1" }),
        }),
      ),
      dispatch3(
        new Request("https://telegram.internal/v1/bot/sendMessage", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pirate-telegram-bot-id": bot2Id,
            "x-pirate-telegram-generation": "2",
          },
          body: JSON.stringify({ chat_id: 20 + i, text: "b2" }),
        }),
      ),
    ]);
    for (const [res, expectedBotId, kind] of [
      [v1, bot1Id, "verify-b1"],
      [v2, bot2Id, "verify-b2"],
    ] as const) {
      if (res.status === 200) {
        const body = (await res.json()) as { botId: string; generation: number };
        assert.equal(body.botId, expectedBotId, `${kind} must never authenticate another bot`);
        stormResults.push({ kind, status: 200, claimedBotId: body.botId, expectedBotId });
      } else {
        assert([401, 404].includes(res.status), `unexpected verify status ${res.status}`);
      }
    }
    for (const [res, expectedBotId, kind] of [
      [b1, bot1Id, "send-b1"],
      [b2, bot2Id, "send-b2"],
    ] as const) {
      assert([200, 404, 409].includes(res.status), `unexpected ${kind} status ${res.status}`);
      stormResults.push({ kind, status: res.status, expectedBotId });
    }
    await new Promise((r) => setTimeout(r, 4));
  }
  await replacementPromise;
  // Every delivered Bot API call during the storm used the token belonging to its own botId.
  for (const call of deliveredCalls.slice(callsBeforeStorm)) {
    assert.equal(
      call.token,
      call.botId === bot1Id ? bot1Token : bot2Token,
      "upstream Bot API call must never mix bot identity and token across generations",
    );
  }
  assert(stormResults.some((r) => r.kind === "verify-b1" && r.status === 200));
  assert(stormResults.some((r) => r.kind === "verify-b2" && r.status === 200));
});

test("wizard-managed Telegram DO alarm re-arms on transient 503/throw and completes acknowledged updates without another webhook while staying idle on 404 disconnect", async (t) => {
  const previous = process.env.CLOUDFLARE_CF_FETCH_ENABLED;
  process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_CF_FETCH_ENABLED;
    else process.env.CLOUDFLARE_CF_FETCH_ENABLED = previous;
  });
  const evidence = await mkdtemp(join(tmpdir(), "tg-alarm-recovery-"));
  const services = await managedServicesFixture({ evidenceDirectory: evidence });
  t.after(async () => {
    await services.close();
  });

  // 1. Direct DO alarm contract: 404 keeps disconnect idle; 503 and fetch throws re-arm and throw.
  const { TelegramSignupFreeStateImplementation } = await import("../services/community-application.ts");
  const makeAlarmStorage = () => {
    let scheduled: number | null = null;
    const storage = {
      async getAlarm() {
        return scheduled;
      },
      async setAlarm(at: number) {
        scheduled = at;
      },
      async transaction<T>(fn: (tx: { getAlarm(): Promise<number | null>; setAlarm(at: number): Promise<void> }) => Promise<T>) {
        return fn(storage);
      },
    };
    return storage;
  };

  const journal404 = journalFixture();
  t.after(journal404.close);
  const storage404 = Object.assign(makeAlarmStorage(), {
    sql: journal404.storage.sql,
    transactionSync: journal404.storage.transactionSync,
  });
  const disconnectedDo = new TelegramSignupFreeStateImplementation(
    { storage: storage404 } as unknown as DurableObjectState,
    {
      COMMUNITY_TELEGRAM_SERVICE: {
        async fetch() {
          return Response.json({ error: "telegram_not_connected" }, { status: 404 });
        },
      },
    } as never,
  );
  await disconnectedDo.alarm();
  assert.equal(await storage404.getAlarm(), null, "confirmed 404 disconnect must stay idle with zero new alarms");
  // While somebody waits for the bot, it looks whether it is connected again.
  journal404.store.set("lost-reply:waiting-member", {});
  const from404 = Date.now();
  await disconnectedDo.alarm();
  const armed404 = await storage404.getAlarm();
  assert(armed404 !== null && armed404 >= from404 + 300_000 && armed404 < from404 + 330_000);

  const storage503 = makeAlarmStorage();
  const unavailable503Do = new TelegramSignupFreeStateImplementation(
    { storage: storage503 } as unknown as DurableObjectState,
    {
      COMMUNITY_TELEGRAM_SERVICE: {
        async fetch() {
          return Response.json({ error: "telegram_proxy_unavailable" }, { status: 503 });
        },
      },
    } as never,
  );
  await assert.rejects(unavailable503Do.alarm(), /telegram_active_unavailable/);
  const armed503 = await storage503.getAlarm();
  assert(typeof armed503 === "number" && armed503 > 0, "transient 503 must re-arm durable alarm");

  const storageThrow = makeAlarmStorage();
  const unavailableThrowDo = new TelegramSignupFreeStateImplementation(
    { storage: storageThrow } as unknown as DurableObjectState,
    {
      COMMUNITY_TELEGRAM_SERVICE: {
        async fetch() {
          throw new Error("socket_temporarily_closed");
        },
      },
    } as never,
  );
  await assert.rejects(unavailableThrowDo.alarm(), /socket_temporarily_closed/);
  const armedThrow = await storageThrow.getAlarm();
  assert(typeof armedThrow === "number" && armedThrow > 0, "lookup throw must re-arm durable alarm");

  // A cold start needs the community's chain records. While they cannot be
  // read, every failed alarm leaves a later one, at most a minute away.
  const storageChain = makeAlarmStorage();
  const chainDownDo = new TelegramSignupFreeStateImplementation(
    { storage: storageChain } as unknown as DurableObjectState,
    {
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify({
        ...services.registration.deployment,
        rpcUrl: "https://127.0.0.1:9",
      }),
      COMMUNITY_TELEGRAM_SERVICE: {
        async fetch() {
          return Response.json({ botId: "9511969501", generation: 1 });
        },
      },
    } as never,
  );
  const pauses: number[] = [];
  for (let i = 0; i < 8; i++) {
    await storageChain.setAlarm(Number.MAX_SAFE_INTEGER);
    const from = Date.now();
    await assert.rejects(chainDownDo.alarm());
    pauses.push(((await storageChain.getAlarm()) as number) - from);
  }
  assert.ok(pauses[0]! >= 1000 && pauses[7]! >= 60_000 && pauses[7]! < 120_000, pauses.join());

  // 2. End-to-end Miniflare DO recovery: guest /start is acknowledged (200),
  //    /v1/active returns 503 on the first two alarm ticks, then recovers to 200
  //    and drains the acknowledged update without a second webhook.
  const botId = "9511969501";
  const botToken = `${botId}:AlarmRecoveryBot_0123456789abcdef`;
  let webhookSecret = "", webhookUrl = "";
  const deliveredCalls: Array<{ method: string; token: string }> = [];
  const telegramTransport: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const match = /^\/bot([^/]+)\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    assert(match);
    const [, token, method] = match;
    assert.equal(token, botToken);
    const rawBody =
      init?.body instanceof Uint8Array
        ? new TextDecoder().decode(init.body)
        : typeof init?.body === "string"
          ? init.body
          : "";
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    if (method === "getMe") {
      return Response.json({ ok: true, result: { id: Number(botId), is_bot: true, username: "alarmrecoverybot" } });
    }
    if (method === "getWebhookInfo") {
      return Response.json({ ok: true, result: { url: webhookUrl } });
    }
    if (method === "setWebhook") {
      webhookSecret = String(parsed.secret_token ?? "");
      webhookUrl = String(parsed.url ?? "");
      return Response.json({ ok: true, result: true });
    }
    if (method === "setMyCommands") {
      return Response.json({ ok: true, result: true });
    }
    if (method === "deleteWebhook") {
      webhookSecret = "";
      webhookUrl = "";
      return Response.json({ ok: true, result: true });
    }
    deliveredCalls.push({ method: method!, token: token! });
    return Response.json({ ok: true, result: { message_id: deliveredCalls.length } });
  };

  const setup = await createWeb2TelegramSetup({
    directory: join(evidence, "telegram-bot"),
    transport: telegramTransport,
  });
  const deployment = services.registration.deployment;
  await setup.act(
    "telegram-connect",
    { botToken, requestId: "9".repeat(32), baseGeneration: 0 },
    { origin: deployment.origin },
  );
  assert(webhookSecret.length >= 32);
  const proxyDispatch = communityTelegramService({ setup, transport: telegramTransport });

  let failActiveRemaining = 2;
  let active503Observed = 0;
  let active200Observed = 0;
  const appBundle = await build({
    stdin: {
      contents: `
        import { TelegramSignupFreeStateImplementation } from "./services/community-application.ts";
        export default {
          fetch(req, env) {
            const url = new URL(req.url);
            if (url.pathname === "/api/telegram/webhook" && !url.search) {
              return env.TELEGRAM_SIGNUP_FREE.getByName("alarm-recovery").fetch(req);
            }
            return new Response("not_found", { status: 404 });
          },
        };
        export class TelegramSignupFreeState extends TelegramSignupFreeStateImplementation {}
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["node:*"],
    logLevel: "silent",
  });

  const worker = new Miniflare({
    name: "linux-telegram-alarm-recovery",
    modules: true,
    script: appBundle.outputFiles[0]!.text,
    compatibilityDate: "2026-08-06",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "alarm-recovery-db" },
    d1Persist: join(evidence, "alarm-d1"),
    r2Buckets: ["MEDIA"],
    durableObjects: {
      TELEGRAM_SIGNUP_FREE: { className: "TelegramSignupFreeState", useSQLite: true },
    },
    durableObjectsPersist: join(evidence, "alarm-do"),
    bindings: {
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      TELEGRAM_WIZARD_MANAGED: "1",
    },
    serviceBindings: {
      COMMUNITY_PIN_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      MANAGED_RELEASE_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      COMMUNITY_SPEECH_SERVICE: async () => new MiniflareResponse(null, { status: 503 }),
      COMMUNITY_TELEGRAM_SERVICE: async (request: MiniflareRequest) => {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/v1/active" && failActiveRemaining > 0) {
          failActiveRemaining -= 1;
          active503Observed += 1;
          return MiniflareResponse.json({ error: "telegram_proxy_unavailable" }, { status: 503 });
        }
        const res = await proxyDispatch(
          new Request(request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            body: request.method === "POST" ? await request.arrayBuffer() : undefined,
          }),
        );
        if (request.method === "GET" && url.pathname === "/v1/active" && res.status === 200) {
          active200Observed += 1;
        }
        return new MiniflareResponse(await res.arrayBuffer(), {
          status: res.status,
          headers: Object.fromEntries(res.headers),
        });
      },
    },
    outboundService: async (request: MiniflareRequest) => {
      const url = new URL(request.url);
      const allowedOrigins = [
        new URL(deployment.rpcUrl).origin,
        ...deployment.ipfsGateways.map((gateway) => new URL(gateway).origin),
      ];
      if (allowedOrigins.includes(url.origin)) {
        const result = await fetch(request.url, {
          method: request.method,
          headers: Object.fromEntries(request.headers),
          body: request.method === "POST" ? await request.arrayBuffer() : undefined,
        });
        return new MiniflareResponse(await result.arrayBuffer(), {
          status: result.status,
          headers: Object.fromEntries(result.headers),
        });
      }
      return new MiniflareResponse("unexpected", { status: 502 });
    },
  });
  try {
    const db = await worker.getD1Database("DB");
    const migrationNames = (await readdir("apps/community-wizard/infra/migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort();
    for (const name of migrationNames) {
      const migration = await readFile("apps/community-wizard/infra/migrations/" + name, "utf8");
      await db.exec(migration.replace(/--[^\n]*/g, "").replace(/\r?\n/g, " "));
    }

    // Send ONE guest /start webhook; no second webhook is ever sent.
    const ack = await worker.dispatchFetch(deployment.origin + "/api/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": webhookSecret,
      },
      body: JSON.stringify({
        update_id: 101,
        message: {
          message_id: 101,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 90001, type: "private" },
          from: { id: 90001, is_bot: false, first_name: "Guest" },
          text: "/start",
        },
      }),
    });
    assert.equal(ack.status, 200, await ack.clone().text());

    // Wait for both 503 alarm failures AND automatic post-recovery delivery without another webhook.
    const deadline = Date.now() + 15_000;
    while (
      Date.now() < deadline &&
      !deliveredCalls.some((c) => c.method === "sendMessage")
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(active503Observed, 2, "must have observed both transient 503 /v1/active failures");
    assert(active200Observed >= 1, "must have recovered via re-armed alarm without another webhook");
    assert(
      deliveredCalls.some((c) => c.method === "sendMessage" && c.token === botToken),
      "acknowledged /start update must complete delivery after transient /v1/active 503 recovery",
    );
  } finally {
    await worker.dispose();
  }
});
