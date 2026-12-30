import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { D1Database } from "@cloudflare/workers-types";
import { createPublicClient, http, type Address } from "viem";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { createJSON, privateDirectory } from "./backend-state.ts";
import { copiedReleaseNote, placeCommunityReturn, returnedHost } from "./community-return-files.ts";
import { replacePrivate, returnedDatabase, type ReturnedSite } from "./community-return-finish.ts";
import { copiedLearning, copiedNames, copiedSpeechUnits, returnedEnsPublication, returnedRedirect, type CopiedNames } from "./community-return-names.ts";
import { otherSites, type OtherSite } from "./community-return-other-site.ts";
import { checkReturnRelease, readReturnedPlan, type CommunityReturn, type ReturnMigrationPlan, type ReturnReleaseCheck } from "./community-return-plan.ts";
import { openSqliteD1, sqliteD1 } from "./d1-sqlite.ts";
import { canonicalDigest, readPrivateJSON, readPrivateText, signRecord, verifyRecord, type SignedRecord } from "./installed-records.ts";
import { requireOtherMachine, requireRegistrarPins, requireReturnAddresses } from "./primary-admission.ts";
import { policyPrimary, verifiedPrimaryIdentity } from "./shared-ingress.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";
import { selectsPaidLive } from "./web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { measuredHostFingerprint } from "./web2-host-compose.ts";
import type { Web2HostProvisionConfig } from "./web2-host-provision.ts";
import type { HostIdentities } from "./web2-host-keys.ts";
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

export async function placeHostReturn(input: PlaceReturn, look: Pick<OtherSite, "addresses" | "port" | "timeoutMs"> = {}) {
  // The receiving script wrote it. A choices file of an earlier return names another one.
  const sent = await readFile(join(input.opened, SENT), "utf8").catch(() => "");
  assert(sent.trim() === input.copySha256, "community_return_other_copy");
  const releaseNote = await copiedReleaseNote(input.opened);
  const copyReleaseState = releaseNote.state === "ok" ? undefined : releaseNote.state;
  // A refused return must not switch the opened copy to WAL mode.
  const fileToCheck = await returnedDatabase(join(input.opened, "state/data/db"));
  const db = sqliteD1(new DatabaseSync(fileToCheck, { readOnly: true }));
  let release: ReturnReleaseCheck;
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
  // Setup asks this again when it composes. By then the opened copy is gone.
  if (names.hns?.primary) {
    const policy = await signedPolicy(join(input.opened, "state"), join(input.opened, "keys/issuer"));
    assert(policy && input.machine, "hns_primary_placement_invalid");
    const next = { ipv4: input.serverIpv4, ipv6: null,
      hostFingerprint: await measuredHostFingerprint({ ...input.machine, paths: { state: input.state } }) };
    requireReturnAddresses({ own, old }, requireOtherMachine(policy, next), next);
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
  const placed = await placeCommunityReturn(input);
  await privateDirectory(returned);
  if (!saved) await createJSON(returned, "site", site);
  const hns = names.hns?.primary ? await returnedPrimary(input.keys, names.hns)
    : names.hns && await returnedRedirect(input.keys, names.hns, input.serverIpv4);
  return { ...(placed.storageWarning ? { storageWarning: placed.storageWarning } : {}), placed: placed.placed, kept: placed.kept.length, accounts: site.accounts, names: { hns, ens: names.ens },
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

/** Allows exactly this copy to come back on exactly this machine. */
export async function permitHostReturn(input: { state: string; plans: string; issuerDir: string; provision: string }) {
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
  if (policyPrimary(prior) || policy.ingress?.tls?.kind === "hns-primary") {
    // The signed catalog policy survives even the loss of every managed file.
    // A silent former host can still poll with the same publisher. Until its
    // retirement and fresh admission can be established, leave the guard in place.
    const original = await web2NativeOriginal(plan.original);
    assert(nativeDigest(original) === plan.digest && canonicalDigest(original.trust) === canonicalDigest(issuer.trust) &&
      original.record.body.installationId === prior.installationId && original.record.body.draft.origin === prior.origin,
      "community_return_other_community");
    assert(!catalogOwner(original.record.body.draft.configuration.policies.admission),
      "community_return_collector_retirement_required");
  }
  const file = join(input.plans, "web2-return.json");
  const saved = await readPrivateJSON<SignedRecord<CommunityReturn>>(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (saved) assert(canonicalDigest(verifyRecord(saved, issuer.trust)) === canonicalDigest(body), "community_return_permit_changed");
  else await withIssuerKey(input.issuerDir, issuer, async (key) => {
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
