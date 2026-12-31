import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { createPublicClient, http, type Address } from "viem";
import type { Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { hashJson } from "../../packages/community/common.ts";
import { hostedEnrollmentStatusFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { nativeCanonical, nativeDigest } from "../../packages/community/native-business-binding.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import { web2NativeOriginal, web2NativeUpgrade, type Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { createJSON, hash, privateDirectory } from "./backend-state.ts";
import { assertClosedNameReturn } from "./closed-name-return.ts";
import { primaryFolder } from "./community-copy-files.ts";
import { copiedReleaseNote, placeCommunityReturn, returnedHost, returnedJournal, returnedPinsHash, returnMaterial } from "./community-return-files.ts";
import { replacePrivate, returnedDatabase, type ReturnedSite } from "./community-return-finish.ts";
import { copiedLearning, copiedNames, copiedSpeechUnits, returnedEnsPublication, returnedRedirect, type CopiedNames } from "./community-return-names.ts";
import { otherSites, type OtherSite } from "./community-return-other-site.ts";
import { checkReturnRelease, madeByRelease, readReturnedPlan, returnSchemaIntact, type CommunityReturn, type ReturnMigrationPlan, type ReturnReleaseCheck } from "./community-return-plan.ts";
import { openSqliteD1, sqliteD1 } from "./d1-sqlite.ts";
import { canonicalDigest, readPrivateBytes, readPrivateJSON, readPrivateText, signRecord, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { primaryAdmission, requireCanonicalTrust, requireOtherMachine, requireRegistrarPins, requireReturnAddresses, type PrimaryPlacement } from "./primary-admission.ts";
import { policyPrimary, verifiedPrimaryIdentity } from "./shared-ingress.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";
import { refusedApproval } from "./web2-attended-import.ts";
import { authenticateInstalledWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { web2PrivatePracticeRevisionBinding } from "./web2-private-practice-release.ts";
import { selectsPaidLive } from "./web2-live-release.ts";
import { preservedCollector } from "./web2-state-preserving-upgrade.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { measuredHostFingerprint } from "./web2-host-compose.ts";
import type { Web2HostProvisionConfig } from "./web2-host-provision.ts";
import { verifyHostIdentities, type HostIdentities } from "./web2-host-keys.ts";
import { readWeb2HostIssuerPublic, withIssuerKey } from "./web2-host-issuer.ts";

/** The two steps of setup for a community that comes back from a copy. */
export interface PlaceReturn {
  opened: string; copySha256: string; state: string; keys: string; setup: string;
  hostname: string; serverIpv4: string;
  /** As a person typed it, to say that this server is destroyed. */
  oldServer: string;
  /** The migration plan of the release that setup installs. */
  migrationPlan: string;
  /** The commit of the release that setup installs. */
  sourceHead?: string;
  /** Pin from the fixed setup choices, independent of the opened copy. */
  shipmentSha256?: string;
  /** Explicit primary intent can never be satisfied by a plain site or a redirect. */
  hostnameMode?: "hns-primary";
  /** This machine, which must not be the lost one. Only for a Handshake main address. */
  machine?: { daemonId: string; installationId: string };
  /** The Handshake name in the choices file. */
  hnsHostname?: string;
  /** For private Live: what setup reserved at the storage writer of this server. */
  writer?: { serviceHash: string; paidOwner: string };
}
/** The digest of the copy, beside what was in it. */
const SENT = "copy-sha256";
const LIMIT = 16 * 1024 ** 2;
const BACKEND = "service/service-secrets/backend.json";

type Policy = Web2RuntimeBindingPolicy;
/** The policy that the lost server ran with. The site's own issuer signed it. */
async function signedPolicy(state: string, issuerDir: string): Promise<Policy | undefined> {
  const saved = await readPrivateJSON<{ bindingPolicy: SignedRecord<Policy> }>(join(state, BACKEND), LIMIT)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
  return saved && verifyRecord(saved.bindingPolicy, (await readWeb2HostIssuerPublic(issuerDir)).trust);
}

/** The old writer can still run, and who has its key can spend its batches. So
 * nothing of it may serve again: not the account that pays, and neither right. */
function newWriter(old: Policy["live"], next: { serviceHash?: string; playbackHash?: string; paidOwner?: string }) {
  if (!selectsPaidLive(old) || !old.privateWriter) return;
  const { serviceHash, playbackHash } = old.privateWriter;
  assert(next.paidOwner?.toLowerCase() !== old.paidOwner.toLowerCase() &&
    ![next.serviceHash, next.playbackHash].some(right => right === serviceHash || right === playbackHash), "private_live_writer_reused");
}

/** The lost site chose comments with one app, or none. Under another app it would
 * not know the copied memberships, and without one the comments would be gone. */
function sameVerification(old: Pick<Policy, "graph">, next: Pick<Policy, "graph">) {
  const [before, now] = [old, next].map(({ graph }) => {
    const text = graph?.applicationBindings?.find(({ name }) => name === "SONG_ENGAGEMENT_PROFILE_JSON")?.text;
    const profile = text === undefined ? undefined : JSON.parse(text) as { requested?: boolean; appId?: string };
    return profile?.requested ? profile.appId : undefined;
  });
  assert(before === now, "community_return_other_verification");
}

/** Compared while the services file can still be corrected: before setup prepares what is signed. */
export async function checkReturnedVerification(state: string, issuerDir: string, next: Pick<Policy, "graph">) {
  const prior = await signedPolicy(join(state, "returned/state"), issuerDir);
  assert(prior, "community_return_copy_incomplete");
  sameVerification(prior, next);
}

type Plan = Awaited<ReturnType<typeof readReturnedPlan>>;
type Bootstrap = Web2HostProvisionConfig["bootstrapBody"];
type CheckPlacement = Pick<PlaceReturn, "copySha256" | "state" | "keys" | "setup" | "machine" | "serverIpv4" | "shipmentSha256" | "migrationPlan"> &
  { checkPlacement: true; serviceHash?: string };

async function catalogOriginal(plan: Plan, prior: Policy, trust: TrustAnchor, permit = false) {
  const original = await web2NativeOriginal(plan.original);
  const catalog = catalogOwner(original.record.body.draft.configuration.policies.admission);
  if (!catalog && !permit) return;
  assert(nativeDigest(original) === plan.digest && canonicalDigest(original.trust) === canonicalDigest(trust) &&
    original.record.body.installationId === prior.installationId && original.record.body.draft.origin === prior.origin,
    "community_return_other_community");
  return catalog ? original : undefined;
}

const unverified = "community_return_release_unverified";
async function shipmentBootstrap({ setup, shipmentSha256 }: Pick<PlaceReturn, "setup" | "shipmentSha256">) {
  const inbox = join(setup, "inbox");
  const index = await readPrivateBytes(join(inbox, "shipment.json"), LIMIT);
  assert(hash(index) === shipmentSha256, unverified);
  const bytes = await readPrivateBytes(join(inbox, "bootstrap-body.json"), LIMIT);
  assert(hash(bytes) === JSON.parse(index.toString()).files["bootstrap-body.json"].sha256, unverified);
  return JSON.parse(bytes.toString()) as Bootstrap;
}

// Upgrades promote the local boot entry last. The original remains at its
// initial generation. Compare each release root only with its own policy.
async function catalogRelease(state: string, prior: Policy, plan: Plan, original: Web2NativeOriginal, next: Bootstrap,
  database: string, migrationPlan: string) {
  const current = plan.upgrade === null ? original : (await web2NativeUpgrade(plan.upgrade, plan.original)).upgrade;
  const active = current.record.body;
  const local = await readPrivateJSON<{ schema: string; trust: TrustAnchor; release: SignedRecord<Bootstrap> }>(
    join(state, "service/web2-local-installation.json"), LIMIT);
  const old = verifyRecord(local.release, original.trust);
  assert(local.schema === "pirate.web2-local-installation/1" && canonicalDigest(local.trust) === canonicalDigest(original.trust) &&
    prior.schema === "pirate.web2-runtime-binding-policy/1" && active.generation === prior.generation &&
    active.hostFingerprint === prior.hostFingerprint && old.root === prior.graph.releaseRoot &&
    old.schema === "pirate.linux-web2-bootstrap-release/1" && next.schema === old.schema &&
    /^[a-f0-9]{40}$/.test(old.sourceHead) && old.sourceHead === next.sourceHead && old.sourceTree === next.sourceTree &&
    old.imageId === next.imageId && old.artifactDigest === prior.bootstrapArtifactDigest &&
    old.sourceDigest === prior.bootstrapSourceDigest && old.artifactDigest === active.releaseArtifactDigest &&
    old.sourceDigest === active.releaseSourceDigest && old.artifactDigest === next.artifactDigest &&
    old.sourceDigest === next.sourceDigest && [old, next].every(b => b.artifactDigest === "0x" + canonicalDigest(b.files) &&
      b.sourceDigest === "0x" + canonicalDigest(b.sourceHashes)), unverified);
  // Compare the actual database, including an already committed placement.
  // The plan is extracted before installation. Only its signed bytes count.
  const bytes = await readFile(migrationPlan);
  assert(hash(bytes) === old.files["migration-plan.json"], unverified);
  const migrations = JSON.parse(bytes.toString()) as ReturnMigrationPlan;
  const db = new DatabaseSync(await returnedDatabase(join(database, "data/db")), { readOnly: true });
  try {
    const d1 = sqliteD1(db) as unknown as D1Database;
    assert.deepEqual(await readReturnedPlan(d1), plan, unverified);
    const { draft } = original.record.body;
    assert(plan.original === nativeCanonical(original) && await madeByRelease(d1, migrations) && returnSchemaIntact(db, plan.digest) &&
      db.prepare("SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?")
        .get(draft.enrollment.communityId, draft.origin) &&
      db.prepare("SELECT 1 FROM _pirate_web2_schema WHERE singleton=1 AND release_sha256=?").get(migrations.releaseSha256) &&
      !db.prepare("SELECT 1 FROM _pirate_linux_migrations WHERE release_sha256 IS NOT ?").get(migrations.releaseSha256), unverified);
    if (plan.upgrade !== null) {
      assert(plan.upgrade === nativeCanonical(current) && "releaseSha256" in current &&
        current.releaseSha256 === migrations.releaseSha256 &&
        db.prepare(`SELECT 1 FROM _pirate_web2_active_release WHERE singleton=1 AND original_digest=?
          AND generation=? AND upgrade_digest=? AND release_sha256=?`)
          .get(plan.digest, active.generation, nativeDigest(current), migrations.releaseSha256), unverified);
    }
  } finally { db.close(); }
  return { build: canonicalDigest({ release: local.release, next, active: nativeDigest(current) }), active };
}

// Only read the prior delivery. Setup installs an attended service role, so
// neither an unapproved request nor the signed packet alone is sufficient.
async function catalogDelivery(state: string, keys: string, archive: string, prior: Policy,
  original: Web2NativeOriginal, release: Awaited<ReturnType<typeof catalogRelease>>, destination = state,
  provision?: Web2HostProvisionConfig) {
  const { active, build } = release, { draft } = original.record.body;
  const policy = provision?.bindingPolicyBody ?? prior, { installationId } = policy;
  const path = "service/service-secrets/managed-inputs.json", managed = join(state, path);
  const { managedInputsFile, managedInputsTrust } = await readPrivateJSON<Pick<Web2HostProvisionConfig,
    "managedInputsFile" | "managedInputsTrust">>(join(archive, BACKEND), LIMIT);
  assert(managedInputsFile === join(prior.target.stateRoot, path) && (!provision ||
    provision.managedInputsFile === managed && canonicalDigest(managedInputsTrust) === canonicalDigest(provision.managedInputsTrust)),
  "community_return_managed_trust_changed");
  const learning = (p: Pick<Policy, "privatePractice" | "privatePracticeTemplate">) => {
    const practice = p.privatePractice ?? p.privatePracticeTemplate;
    return practice && web2PrivatePracticeRevisionBinding(practice).learningContract;
  };
  const expected = learning(prior);
  if (provision) assert(expected === learning(policy), "community_return_practice_changed");
  const record = await readPrivateBytes(managed, LIMIT);
  const packet = JSON.parse(record.toString()) as SignedRecord<InstalledWeb2ManagedServiceInputs>;
  const installed = authenticateInstalledWeb2ManagedServiceInputs(packet, managedInputsTrust, installationId);
  const { r } = installed;
  const raw = await readPrivateText(join(state, "wizard/web2-wizard-original.json"), LIMIT);
  const wizard: Journal = state === archive ? returnedJournal(raw) : JSON.parse(raw);
  const enrollment = hostedEnrollmentStatusFrom(wizard.enrollment);
  const registration = enrollment.operations.find(op => op.kind === "registration");
  assert(registration && enrollment.enrollmentId === draft.enrollment.enrollmentId &&
    enrollment.installationId === draft.enrollment.installationId && enrollment.communityId === draft.enrollment.communityId &&
    enrollment.configurationUri === draft.enrollment.configurationUri &&
    canonicalDigest(enrollment.profile) === canonicalDigest(draft.enrollment.profile), "community_return_other_community");
  assert(wizard.phase === "registered" && wizard.installPlan === null && wizard.installationCommitment === null &&
    registration.state === "consumed" && registration.transactionHash === r.registrationOriginal.transactionHash &&
    r.scope.enrollmentId === draft.enrollment.enrollmentId && r.scope.controller === draft.configuration.controller &&
    r.configurationSha256 === hashJson(draft.configuration) && canonicalDigest(r.deployment) === canonicalDigest(draft.deployment),
  "community_return_registration_changed");
  // Reuse copy admission for the archived activation. Never apply it here.
  const signedActivation = await readPrivateJSON<SignedRecord<unknown>>(
    join(archive, "admission/web2-publishing-activation.json"));
  const activation = web2PublishingActivationBody(verifyRecord(signedActivation, original.trust), original.record.body);
  const check = preservedCollector(draft.configuration, policy, installed, activation, expected);
  assert(check && (!original.record.body.publishingAttachmentDigest ||
    original.record.body.publishingAttachmentDigest === activation.attachment.digest), "community_return_registration_changed");
  for (const evidence of [original.record.body.enrollment, active.enrollment])
    if (evidence.schema === "pirate.linux-web2-enrollment-evidence/1") check(evidence);
  // The new agent checks the receiver against its own path. Never rewrite the approval.
  assert(managedInputsFile === join(destination, path), "community_return_delivery_changed");
  const request = await readPrivateBytes(managed + ".attended-request", LIMIT);
  const proof = await readPrivateBytes(managed + ".attended-proof");
  const credential = await readPrivateBytes(join(keys, "roles/service-auth.txt"), 43);
  try {
    const refused = refusedApproval({ managedInputsFile, inputsTrust: managedInputsTrust }, installationId,
      { request, proof, credential, record });
    assert(!refused.length, "community_return_delivery_changed");
  } finally { credential.fill(0); }
  return canonicalDigest({ build, managedInputsTrust, packet, signedActivation, wizard, request: hash(request), proof: hash(proof) });
}

async function primaryTarget(input: Pick<PlaceReturn, "serverIpv4" | "machine" | "state">) {
  assert(input.machine, "hns_primary_placement_invalid");
  return { ipv4: input.serverIpv4, ipv6: null,
    hostFingerprint: await measuredHostFingerprint({ ...input.machine, paths: { state: input.state } }) };
}

// Re-read the placement before cleanup, including after a crash. Do not rely
// on a flag in the saved step to distinguish a catalog site from a legacy one.
async function checkPlacement(input: CheckPlacement) {
  const { state, keys, copySha256 } = input, archive = join(state, "returned/state"), issuer = join(keys, "issuer");
  const prior = await signedPolicy(archive, issuer);
  const primary = prior && policyPrimary(prior);
  assert(prior && primary, "community_return_copy_incomplete");
  const db = sqliteD1(new DatabaseSync(await returnedDatabase(join(state, "data/db")), { readOnly: true }));
  let plan;
  try { plan = await readReturnedPlan(db as unknown as D1Database); } finally { db.close(); }
  const publicIssuer = await readWeb2HostIssuerPublic(issuer);
  const original = await catalogOriginal(plan, prior, publicIssuer.trust);
  if (!original) return null;
  const next = await primaryTarget(input), old = requireOtherMachine(prior, next);
  const release = await catalogRelease(archive, prior, plan, original, await shipmentBootstrap(input), state, input.migrationPlan)
    .catch(() => { throw Error(unverified); });
  const build = await catalogDelivery(state, keys, archive, prior, original, release);
  const placed = await readPrivateJSON<{ copySha256: string; kept: string[]; identitiesSha256: string;
    materialSha256: string; pinsSha256: string }>(
    join(state, "returned/placed.json"), LIMIT);
  const site = await readPrivateJSON<ReturnedSite>(join(state, "returned/site.json"), 65536);
  assert(placed.copySha256 === copySha256 && placed.kept.includes("state/" + BACKEND) &&
    placed.kept.includes("state/service/web2-local-installation.json") &&
    placed.identitiesSha256 === hash(await readPrivateBytes(join(input.setup, "public/identities.json"))),
  "community_return_not_placed");
  assert.deepEqual(await readPrivateJSON(join(state, "maintenance/maintenance-guard.json")),
    { schema: RETURN_GUARD, copySha256 }, "community_return_guard_changed");
  // Use the same read-only checks as closed setup, against the restored
  // paths and the old registrar decision. Neither ceremony may create a key.
  const identities = await readPrivateJSON<HostIdentities>(join(input.setup, "public/identities.json"));
  for (const dir of [join(input.setup, "public"), join(state, "inputs"), join(keys, "roles")]) await privateDirectory(dir);
  await verifyHostIdentities(identities, { inputs: join(state, "inputs"), roles: join(keys, "roles"),
    hostname: prior.ingress.upstreamServerName, serviceHash: input.serviceHash });
  await withIssuerKey(issuer, publicIssuer, async () => {});
  const folder = join(keys, primaryFolder(primary));
  const entrance = { ...primary, tlsKeyFile: join(folder, "leaf.key"), tlsCertFile: join(folder, "leaf.pem") };
  const held = await assertClosedNameReturn({ state, keys, installationId: prior.installationId, identities,
    trust: original.trust, controller: original.record.body.draft.configuration.controller,
    ingress: { ...prior.ingress, configurationFile: join(state, "Caddyfile"),
      tls: { kind: "hns-primary", placement: next, entrance } },
    liveSelected: prior.live !== undefined, drawingWallet: await drawingAddress(keys), approval: "prior" });
  assert(placed.materialSha256 === await returnMaterial(input, false) &&
    placed.pinsSha256 === await returnedPinsHash(state), "community_return_placement_changed");
  await held();
  return placementDigest(placed, site, prior, old.ipv4, next, plan.digest, build);
}

export async function placeHostReturn(input: PlaceReturn | CheckPlacement, look: Pick<OtherSite, "addresses" | "port" | "timeoutMs"> = {}) {
  if ("checkPlacement" in input) {
    assert(input.checkPlacement === true, "community_return_not_placed");
    return { placementDigest: await checkPlacement(input) };
  }
  // The receiving script wrote it. A choices file of an earlier return names another one.
  const sent = await readFile(join(input.opened, SENT), "utf8").catch(() => "");
  assert(sent.trim() === input.copySha256, "community_return_other_copy");
  const releaseNote = await copiedReleaseNote(input.opened);
  const copyReleaseState = releaseNote.state === "ok" ? undefined : releaseNote.state;
  // A refused return must not switch the opened copy to WAL mode.
  const fileToCheck = await returnedDatabase(join(input.opened, "state/data/db"));
  const db = sqliteD1(new DatabaseSync(fileToCheck, { readOnly: true }));
  let release: ReturnReleaseCheck, savedPlan: Plan | undefined;
  try {
    const d1 = db as unknown as D1Database;
    const plan = JSON.parse(await readFile(input.migrationPlan, "utf8")) as ReturnMigrationPlan;
    release = await checkReturnRelease(
      d1, plan,
      { copyRelease: releaseNote.commit, copyReleaseState, thisRelease: input.sourceHead },
    );
    if (!release.ok) {
      return {
        otherRelease: {
          copy: releaseNote.commit,
          ...(copyReleaseState ? { copyState: copyReleaseState } : {}),
        },
      };
    }
    if (input.hostnameMode === "hns-primary") savedPlan = await readReturnedPlan(d1);
  } finally { db.close(); }
  const names = await copiedNames(input.opened, input.serverIpv4), speechUnits = await copiedSpeechUnits(input.opened),
    learning = await copiedLearning(input.opened);
  if (input.hostnameMode !== undefined)
    assert(input.hostnameMode === "hns-primary" && names.hns?.primary, "hns_primary_selection_invalid");
  if (names.hns && !names.hns.primary && input.hnsHostname !== undefined && input.hnsHostname !== names.hns.name)
    return { otherName: names.hns.name };
  const publicFiles = join(input.opened, "setup/public");
  const hosts = await Promise.all((await readdir(publicFiles)).filter((name) => /^host-[a-f0-9]{16}$/.test(name))
    .map(async (name) => {
      const raw = await readPrivateText(join(publicFiles, name, "provision.json"), LIMIT);
      const { live, ingress } = (JSON.parse(raw) as Partial<Web2HostProvisionConfig>).bindingPolicyBody ?? {};
      return { ...returnedHost(raw), privateLive: Boolean(live?.enabled &&
        (selectsPaidLive(live) && live.privateWriter || ingress?.tls.kind === "hns-primary")) };
    }));
  // What setup saved is not signed, so it can only ask for a writer, not say which one was used.
  const { writer } = input;
  if (writer || hosts.some(({ privateLive }) => privateLive)) {
    const live = (await signedPolicy(join(input.opened, "state"), join(input.opened, "keys/issuer")))?.live;
    assert(selectsPaidLive(live) && live.privateWriter, "private_live_return_refused");
    assert(writer, "private_live_writer_required");
    assert(/^(?!0{64}$)[a-f0-9]{64}$/.test(writer.serviceHash) && /^0x(?!0{40}$)[a-fA-F0-9]{40}$/.test(writer.paidOwner),
      "private_live_writer_invalid");
    newWriter(live, writer);
  }
  const host = hosts.find((row) => row.dns.serverIpv4 === input.oldServer);
  assert(host, "community_return_old_server_not_confirmed");
  const identities = await readPrivateJSON<HostIdentities>(join(publicFiles, "identities.json"));
  assert(identities.hostname === input.hostname, "community_return_other_hostname");
  // An older release or an implicit choice may inspect a copy but cannot place it.
  if (names.hns?.primary) {
    assert(input.hnsHostname === undefined, "hns_primary_not_redirect");
    assert(input.hostname === names.hns.name, "community_return_other_hostname");
    try {
      assert(input.hostnameMode === "hns-primary");
      requireRegistrarPins();
    } catch { return { primary: { name: names.hns.name, ...names.hns.primary } }; }
  }
  const own = [...new Set([input.serverIpv4, ...Object.values(networkInterfaces()).flatMap((rows) => rows ?? [])
    .filter((row) => !row.internal).map((row) => row.address)])];
  const old = [...new Set(hosts.map((row) => row.dns.serverIpv4))];
  let primary: { policy: Policy; next: PrimaryPlacement; originalDigest: string; build: string } | undefined;
  // Setup asks this again when it composes. By then the opened copy is gone.
  if (names.hns?.primary) {
    const state = join(input.opened, "state"), issuer = join(input.opened, "keys/issuer");
    const policy = await signedPolicy(state, issuer);
    assert(policy && savedPlan, "hns_primary_placement_invalid");
    const next = await primaryTarget(input), previous = requireOtherMachine(policy, next);
    requireReturnAddresses({ own, old }, previous, next);
    const original = await catalogOriginal(savedPlan, policy, (await readWeb2HostIssuerPublic(issuer)).trust);
    if (original) {
      assert(input.oldServer === previous.ipv4, "community_return_old_server_not_confirmed");
      assert(release.copyRelease && release.copyRelease === release.thisRelease, unverified);
      const bootstrap = await shipmentBootstrap(input);
      assert(bootstrap.sourceHead === release.thisRelease, unverified);
      const verified = await catalogRelease(state, policy, savedPlan, original, bootstrap, state, input.migrationPlan)
        .catch(() => { throw Error(unverified); });
      const build = await catalogDelivery(state, join(input.opened, "keys"), state, policy, original, verified, input.state);
      primary = { policy, next, originalDigest: savedPlan.digest, build };
    }
  }
  assert(!(await otherSites({ ...look, hostname: input.hostname, own, old, primaryPins: names.hns?.primary?.allowedSpkiSha256 })).length, "community_return_old_site_answers");

  const returned = join(input.state, "returned"), file = join(returned, "site.json");
  const saved = await readPrivateJSON<ReturnedSite>(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  let site = saved;
  // Before anything is placed, so that the counts are compared after some time.
  if (!site) {
    const client = createPublicClient({ transport: http(host.rpcTransportUrl, { timeout: 20_000, retryCount: 2 }) });
    const drawing = await drawingAddress(join(input.opened, "keys"));
    let accounts: ReturnedSite["accounts"];
    try {
      assert(await client.getChainId() === 6343);
      accounts = Object.fromEntries(await Promise.all(Object.entries({ ...identities.addresses, ...(drawing ? { drawing } : {}) })
        .map(async ([name, address]) => [name, { address, transactions: await client.getTransactionCount({ address: address as Address }) }])));
    } catch {
      throw new Error("community_return_chain_unreadable"); // An RPC error can quote its address.
    }
    site = { schema: "pirate.community-return-site/1", hostname: input.hostname, own, old, readAt: Date.now(), accounts };
  }
  // A committed receipt skips every write. Always derive the expectation
  // from the opened evidence, never from the files a retry happened to find.
  const materialSha256 = primary && await returnMaterial({ state: join(input.opened, "state"),
    keys: join(input.opened, "keys"), setup: join(input.opened, "setup") }, true);
  const placed = await placeCommunityReturn({ ...input, materialSha256 });
  await privateDirectory(returned);
  if (!saved) await createJSON(returned, "site", site);
  const hns = names.hns?.primary ? await returnedPrimary(input.keys, names.hns)
    : names.hns && await returnedRedirect(input.keys, names.hns, input.serverIpv4);
  let digest: string | undefined;
  if (primary) {
    const receipt = await readPrivateJSON<{ materialSha256: string }>(join(returned, "placed.json"), LIMIT);
    assert(receipt.materialSha256 === materialSha256, "community_return_placement_changed");
    digest = placementDigest(receipt, site, primary.policy, input.oldServer, primary.next, primary.originalDigest, primary.build);
    assert(await checkPlacement({ ...input, checkPlacement: true, serviceHash: input.writer?.serviceHash }) === digest,
      "community_return_placement_changed");
  }
  return { ...(digest ? { placementDigest: digest } : {}), ...(placed.storageWarning ? { storageWarning: placed.storageWarning } : {}), placed: placed.placed, kept: placed.kept.length, accounts: site.accounts, names: { hns, ens: names.ens },
    ...(Object.keys(speechUnits).length ? { speechUnits } : {}), ...(learning ? { learning } : {}),
    ...(release.warning ? { releaseWarning: release.warning } : {}) };
}
async function returnedPrimary(keys: string, hns: Extract<CopiedNames["hns"], { primary: object }>) {
  const { records, ...pins } = hns.primary;
  assert(records);
  const tls = { ...pins, hnsHostname: hns.name, tlsCertFile: join(keys, hns.folder, "leaf.pem"),
    tlsKeyFile: join(keys, hns.folder, "leaf.key") };
  await verifiedPrimaryIdentity(tls);
  return { name: hns.name, newKey: false, primary: { tls, records } };
}

async function drawingAddress(keys: string) {
  const raw = await readFile(join(keys, "drawing/drawing.hex"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  const { privateKeyToAccount } = await import("viem/accounts");
  return privateKeyToAccount(raw.trim() as `0x${string}`).address.toLowerCase();
}

interface PermitInput {
  state: string; plans: string; issuerDir: string; provision: string;
  copySha256?: string; placementDigest?: string;
}

// The setup journal keeps this comparison across cleanup. It is neither a
// signature nor evidence that a former writer has stopped.
function placementDigest(placed: unknown, site: ReturnedSite, prior: Policy, oldServer: string,
  next: PrimaryPlacement, originalDigest: string, build: string) {
  return canonicalDigest({ placed, site, prior, oldServer, next, originalDigest, build });
}

async function guardedCatalogReturn(input: PermitInput, provision: Web2HostProvisionConfig, prior: Policy,
  original: Web2NativeOriginal, plan: Plan, body: CommunityReturn, placed: unknown) {
  const { state, plans, issuerDir } = input, keys = dirname(issuerDir);
  assert(input.placementDigest, "community_return_not_placed");
  assert(input.copySha256 === body.copySha256, "community_return_other_copy");
  const signed = await readPrivateJSON<SignedRecord<Policy>>(join(keys, "signed/binding-policy.json"), LIMIT);
  const policy = verifyRecord(signed, original.trust);
  const { ingress, installationId, target, hostFingerprint } = policy;
  const { draft } = original.record.body;
  const now = Date.now();
  assert(canonicalDigest(policy) === canonicalDigest(provision.bindingPolicyBody) &&
    policy.schema === "pirate.web2-runtime-binding-policy/1" && policy.generation === 1 &&
    policy.issuedAt <= now && now < policy.expiresAt && policyPrimary(policy) &&
    installationId === provision.installationId && installationId === prior.installationId &&
    installationId === target.installationId && installationId === policy.graph.installationId &&
    target.stateRoot === state && target.maintenanceDirectory === join(state, "maintenance") &&
    ingress.configurationFile === join(state, "Caddyfile") && policy.bindingDirectory === plans &&
    policy.graph.durableScope === original.durableScope && policy.preassignedCommunityKey === prior.preassignedCommunityKey &&
    canonicalDigest(policy.publisherCustody) === canonicalDigest(prior.publisherCustody) &&
    canonicalDigest(provision.trust) === canonicalDigest(original.trust), "community_return_policy_changed");
  const next = requireCanonicalTrust(ingress);
  assert(next && next.ipv4 === provision.dns.serverIpv4 && next.hostFingerprint === hostFingerprint &&
    hostFingerprint === await measuredHostFingerprint({ installationId, daemonId: target.daemonId, paths: { state } }),
  "community_return_other_machine");
  const old = requireOtherMachine(prior, next);
  const site = await readPrivateJSON<ReturnedSite>(join(state, "returned/site.json"), 65536);
  const bootstrap = verifyRecord(await readPrivateJSON<SignedRecord<Bootstrap>>(
    join(keys, "signed/bootstrap.json"), LIMIT), original.trust);
  assert(canonicalDigest(bootstrap) === canonicalDigest(provision.bootstrapBody) && bootstrap.root === policy.graph.releaseRoot &&
    bootstrap.artifactDigest === policy.bootstrapArtifactDigest && bootstrap.sourceDigest === policy.bootstrapSourceDigest, unverified);
  const archive = join(state, "returned/state");
  const release = await catalogRelease(archive, prior, plan, original, bootstrap, state, policy.graph.migrationPlanFile)
    .catch(() => { throw Error(unverified); });

  const build = await catalogDelivery(state, keys, archive, prior, original, release, state, provision);
  assert(site.readAt <= now && input.placementDigest === placementDigest(placed, site, prior, old.ipv4, next, body.originalDigest, build),
    "community_return_placement_changed");

  // As at composition, the old decision permits closed preparation only.
  const identities = await readPrivateJSON<HostIdentities>(join(dirname(input.provision), "../identities.json"));
  const refusal = await primaryAdmission(ingress, draft.enrollment, true);
  if (refusal && refusal !== "hns_primary_approval_mismatch") throw Error(refusal);
  const checkGuard = await assertClosedNameReturn({ state, keys, installationId, trust: original.trust, identities,
    ingress, controller: provision.wizard.controller!, drawingWallet: await drawingAddress(keys),
    liveSelected: policy.live !== undefined, approval: refusal ? "prior" : "current" });
  return checkGuard;
}

/** Allows exactly this copy to come back on exactly this machine. */
export async function permitHostReturn(input: PermitInput) {
  const placed = await readPrivateJSON<{ copySha256: string }>(join(input.state, "returned/placed.json"), LIMIT);
  const provision = await readPrivateJSON<Web2HostProvisionConfig>(input.provision, LIMIT);
  const policy = provision.bindingPolicyBody;
  const db = openSqliteD1(await returnedDatabase(join(input.state, "data/db")));
  let plan;
  try { plan = await readReturnedPlan(db as unknown as D1Database); } finally { db.close(); }
  const { record: { body: old } } = JSON.parse(plan.original) as { record: { body: { draft: { enrollment: { communityId: string } } } } };
  const body: CommunityReturn = { schema: "pirate.web2-community-return/1", installationId: policy.installationId,
    durableScope: policy.graph.durableScope, communityId: old.draft.enrollment.communityId, copySha256: placed.copySha256,
    originalDigest: plan.digest, hostFingerprint: policy.hostFingerprint };
  const issuer = await readWeb2HostIssuerPublic(input.issuerDir);
  const prior = await signedPolicy(join(input.state, "returned/state"), input.issuerDir);
  assert(prior, "community_return_copy_incomplete");
  const live = selectsPaidLive(policy.live) ? policy.live : undefined;
  newWriter(prior.live, { ...live?.privateWriter, paidOwner: live?.paidOwner });
  sameVerification(prior, policy);
  let checkGuard: (() => Promise<void>) | undefined;
  if (policyPrimary(prior) || policy.ingress?.tls?.kind === "hns-primary" || input.placementDigest) {
    const original = await catalogOriginal(plan, prior, issuer.trust, true);
    assert(original || !input.placementDigest, "community_return_other_community");
    if (original) checkGuard = await guardedCatalogReturn(input, provision, prior, original, plan, body, placed);
  }
  const file = join(input.plans, "web2-return.json");
  const saved = await readPrivateJSON<SignedRecord<CommunityReturn>>(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (saved) {
    assert(canonicalDigest(verifyRecord(saved, issuer.trust)) === canonicalDigest(body), "community_return_permit_changed");
    await checkGuard?.();
  } else await withIssuerKey(input.issuerDir, issuer, async (key) => {
    await checkGuard?.();
    await createJSON(input.plans, "web2-return", signRecord(body, issuer.trust, key));
  });
  if (provision.ensMirrorAdmissionFile) {
    // A missing or unproved mirror must not prevent the rest of the site
    // coming back. Never rewrite an unverified or subsequently changed pin.
    const change = await returnedEnsPublication(input.state, dirname(input.issuerDir), issuer.trust, body, provision)
      .catch(() => undefined);
    if (change) {
      assert.deepEqual(await readPrivateJSON(join(input.state, "maintenance/maintenance-guard.json")),
        { schema: RETURN_GUARD, copySha256: body.copySha256 }, "community_return_guard_changed");
      await privateDirectory(dirname(change.file));
      assert(await readPrivateText(change.file, 65_536) === change.original, "web2_ens_mirror_original_changed");
      await replacePrivate(change.file, change.updated);
    }
  }
  return { copySha256: body.copySha256, originalDigest: body.originalDigest, hostFingerprint: body.hostFingerprint };
}
