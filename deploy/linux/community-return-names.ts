import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { savedEnsMirror, settledEnsPage } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { receiptMember, type Web2EnsMirrorConfig } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { canonical, object } from "../../packages/community/common.ts";
import { hash } from "./backend-state.ts";
import { PAGE_ARCHIVE, PAGE_RECORD, primaryFolder } from "./community-copy-files.ts";
import type { CommunityReturn } from "./community-return-plan.ts";
import { policyPrimary, verifiedPrimaryIdentity } from "./shared-ingress.ts";
import { spkiSha256OfCertificate, type HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { canonicalDigest, readPrivateBytes, readPrivateJSON, readPrivateText, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { readAdmittedCar, readSignedWeb2EnsMirrorAdmission, validateWeb2EnsMirrorAdmission, type Web2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { siteKeyLabel } from "./web2-host-ens-name.ts";
import { hostEnsFolder, isHostEnsFolder, nextMember } from "./web2-host-ens-setup.ts";
import { readWeb2HostIssuerPublic, web2HostIssuerPublic } from "./web2-host-issuer.ts";
import { certificateFits, createRedirectLeaf, hostRedirect, redirectRecords } from "./web2-host-keys.ts";
import type { Web2HostProvisionConfig } from "./web2-host-provision.ts";
import { policySpeechUnits } from "./web2-maintenance-transition.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { extractConfiguredMirrors } from "./web2-state-preserving-upgrade.ts";

/** The names of the lost site, from the policy that its host signed. An upgrade can
 * have added one, so no file of setup is asked. The public records of each name hold
 * a key, so a name comes back with that key: a new one would switch the name off. */
export interface CopiedNames {
  /** Only a redirect can return without a matching pair below the keys folder. */
  hns: { name: string; folder: string | null; primary?: never } |
    { name: string; folder: string; primary: Pick<HnsRedirectTls, "tlsCertSha256" | "allowedSpkiSha256"> & { records?: string[] } } | null;
  /** As setup asks for it. `ensName` is null if the copy does not say the name. */
  ens: { ensName: string | null; ensKey?: { label: string; ipns: string }; ensRpcUrl?: string; publishedRootCid?: string; neverConfirmed?: true;
    /** The installed page is one for phones. Its successor keeps the key. */
    member?: NonNullable<ReturnType<typeof receiptMember>> } | null;
}
interface SavedMirror { ens: string | null; createdIpns?: string | null; published: { ipns: string; rootCid: string } | null }

async function orMissing<T>(reading: Promise<T>): Promise<T | undefined> {
  return reading.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}
const exists = async (path: string) => await orMissing(lstat(path)) !== undefined;

/** What the host of the lost site signed last. */
async function copiedPolicy(opened: string) {
  const { trust } = await readWeb2HostIssuerPublic(join(opened, "keys/issuer"));
  const backend = await orMissing(readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; ensMirrorAdmissionFile?: string }>(
    join(opened, "state/service/service-secrets/backend.json"), 16 * 1024 ** 2));
  assert(backend, "community_return_copy_incomplete");
  return { trust, policy: verifyRecord(backend.bindingPolicy, trust), ensAdmissionFile: backend.ensMirrorAdmissionFile };
}

/** The speech units that upgrades raised. Setup's own files know only the first ones. */
export const copiedSpeechUnits = async (opened: string) => policySpeechUnits((await copiedPolicy(opened)).policy);

/** What setup makes new for each site, although stored practice names a digest of it.
 * A Study lesson and its result name the release that the site had first. A Karaoke
 * ticket names the window, and its result is refused under another one. Upgrades keep both. */
export interface CopiedLearning {
  releaseHash: string;
  window: { quoteValidFrom: number; quoteValidUntil: number; cutoff?: number };
}
export async function copiedLearning(opened: string): Promise<CopiedLearning | undefined> {
  const { policy } = await copiedPolicy(opened), learning = (policy.privatePractice ?? policy.privatePracticeTemplate)?.learning;
  if (!learning) return undefined;
  const { quoteValidFrom, quoteValidUntil, cutoff } = learning.karaokeOperator;
  return { releaseHash: learning.releaseHash, window: { quoteValidFrom, quoteValidUntil, ...(cutoff === undefined ? {} : { cutoff }) } };
}

export async function copiedNames(opened: string, serverIpv4?: string): Promise<CopiedNames> {
  const { trust, policy, ensAdmissionFile } = await copiedPolicy(opened), redirect = policy.ingress?.hnsRedirect;
  const primary = policyPrimary(policy), keys = join(opened, "keys");
  let hns: CopiedNames["hns"] = null;
  if (primary) {
    const folder = primaryFolder(primary);
    const identity = await verifiedPrimaryIdentity({ ...primary,
      tlsKeyFile: join(keys, folder, "leaf.key"), tlsCertFile: join(keys, folder, "leaf.pem") });
    hns = { name: primary.hnsHostname, folder, primary: { ...identity,
      ...(serverIpv4 !== undefined && { records: redirectRecords(primary, serverIpv4) }) } };
  } else if (redirect) {
    hns = { name: redirect.hnsHostname, folder: await leafFolder(keys, redirect.allowedSpkiSha256) };
  }
  return { hns, ens: await copiedEns(opened, policy, trust, ensAdmissionFile) };
}

/** By its key, because an unused page of setup can have left another certificate. */
async function leafFolder(keys: string, allowed: readonly string[]) {
  const pages = await orMissing(readdir(join(keys, "redirects"))) ?? [];
  for (const folder of ["redirect", ...pages.map((name) => "redirects/" + name)]) {
    const pem = await orMissing(readFile(join(keys, folder, "leaf.pem"))), key = await orMissing(readFile(join(keys, folder, "leaf.key")));
    // The ingress refuses a damaged pair, and that would stop the whole return.
    if (pem && certificateFits(key, pem) && allowed.includes(spkiSha256OfCertificate(new X509Certificate(pem)))) return folder;
  }
  return null;
}

/** What the site says about the signed file of its .eth name. */
export interface EnsAdmission {
  trust: TrustAnchor;
  policy: Pick<Web2RuntimeBindingPolicy, "installationId" | "origin" | "ensMirrorAdmissionSha256">;
  /** The file that the service was set to. */
  configured?: string;
}
/** Undefined if the site has no such name, and without `ensConfig` if the copy lacks the whole
 * file. Then the name does not get its key back. A copy asks this too. */
export async function copiedEnsAdmission(opened: string, { trust, policy, configured }: EnsAdmission):
  Promise<{ ensConfig?: Web2EnsMirrorConfig; member?: ReturnType<typeof receiptMember> } | undefined> {
  const expectedSha256 = policy.ensMirrorAdmissionSha256, byDefault = join(opened, "state/wizard/web2-ens-mirror-admission.json");
  if (!expectedSha256 && !configured && !await exists(byDefault)) return undefined;
  const folder = join(opened, "keys/ens"), made = await orMissing(readdir(folder, { withFileTypes: true })) ?? [];
  for (const [end, admissionFile] of [["/wizard/web2-ens-mirror-admission.json", byDefault],
    ["/ens/admission.json", join(folder, "admission.json")], // Signed by the operator.
    ...made.filter((entry) => entry.isDirectory()).map(({ name }) => [`/ens/${name}/admission.json`, join(folder, name, "admission.json")])] as [string, string][]) {
    // An older policy does not name the digest. Then only the file that the site was set to counts.
    if (!expectedSha256 && !(configured ?? byDefault).endsWith(end)) continue;
    const bytes = await orMissing(readFile(admissionFile));
    if (!bytes || expectedSha256 && hash(bytes) !== expectedSha256) continue;
    const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, trust, installationId: policy.installationId,
      canonicalOrigin: policy.origin, ...(expectedSha256 ? { expectedSha256 } : {}) });
    const member = admission && receiptMember(admission.receipt);
    return { ensConfig: admission?.ensConfig, ...(member && { member }) };
  }
  return {};
}

/** Backups check page bytes separately from recovering a name and key.
 * Only a policy pin selects a page. Never open the paths in an admission.
 * A returned site keeps the earlier backend and its pages below state/returned. */
export async function copiedPageProblems(
  records: ReadonlyMap<string | undefined, Buffer>,
  check: (name: string, receipt: Web2EnsMirrorAdmission["receipt"]) => Promise<void>,
) {
  const backend = "state/service/service-secrets/backend.json", saved = "state/wizard/ens-mirror/web2-ens-mirror-original.json";
  const problems: { object: string; reason: string }[] = [];
  const problem = (object: string) => problems.push({ object, reason: "the .eth page cannot be verified against its signed admission in this copy" });
  const read = (name: string) => JSON.parse(records.get(name)!.toString("utf8"));
  let object = backend;
  try {
    // Ordinary copies have their own installation check. No legacy record
    // without a policy pin creates a new archive requirement.
    let service;
    try { service = read(backend); } catch { return problems; }
    if (service?.bindingPolicy?.body?.ensMirrorAdmissionSha256 === undefined) return problems;
    object = "keys/issuer/issuer-public.json";
    assert(records.get(object)!.length <= 65_536);
    const { trust } = web2HostIssuerPublic(read(object));
    object = backend;
    const current = verifyRecord<Web2RuntimeBindingPolicy>(service.bindingPolicy, trust);
    const { installationId, origin, publisherCustody } = current;
    const digest = current.ensMirrorAdmissionSha256;
    assert(current.schema === "pirate.web2-runtime-binding-policy/1" && digest);
    const pin = (sha256: string, ipns: string) => {
      assert(publisherCustody?.keyReference && publisherCustody.publisher && Number.isSafeInteger(publisherCustody.generation) && publisherCustody.generation > 0);
      const identity = canonicalDigest({ trust, installationId, origin, publisherCustody });
      return canonicalDigest({ identity, ensMirrorAdmissionSha256: sha256, ipns });
    };

    object = saved;
    const state = records.get(saved);
    assert(!state || state.length <= 65_536);
    const journal = state ? savedEnsMirror(read(saved)) : undefined;

    // A signed destination identifies the installed file independently of
    // the admission digest. In particular a cancelled proposal keeps it.
    function installedFile(prefix: string, policy: Web2RuntimeBindingPolicy, configured?: string) {
      object = prefix + backend;
      const change = policy.target?.ensPageChange;
      if (change) assert(configured && change.to.file === configured);
      return configured;
    }

    async function page(prefix: string, sha256: string, configured?: string) {
      const match = configured?.match(/^(.*\/ens)\/([a-f0-9]{16}\/)?admission\.json$/);
      const name = match ? prefix + "keys/ens/" + (match[2] ?? "") + "admission.json"
        : "state/wizard/web2-ens-mirror-admission.json";
      object = name;
      if (configured !== undefined) {
        assert(configured.startsWith("/") && join(configured) === configured);
        assert(match || configured.endsWith("/wizard/web2-ens-mirror-admission.json"));
      }
      if (prefix) assert(match?.[2]);
      const bytes = records.get(name);
      assert(bytes && bytes.length <= 131_072 && hash(bytes) === sha256);
      const admission = validateWeb2EnsMirrorAdmission(verifyRecord(read(name), trust), { installationId, canonicalOrigin: origin });
      const { receipt, carFile, ensConfig } = admission;
      // Older admissions leave name selection to the Wizard. The policy
      // still pins the signed receipt, even without a publication pin.
      if (ensConfig.ens || journal?.ens || journal?.published) {
        // A flat admission can retain the generated archive. Compare the
        // original root when known, but open only the copied signed suffix.
        const archive = carFile.match(/^(.*\/ens)\/(([a-f0-9]{16}\/)page\/car\/)?site\.car$/);
        assert(archive && join(carFile) === carFile);
        if (match) {
          assert(archive[1] === match[1]);
          if (match[2]) assert(archive[3] === match[2]);
        }
        const car = prefix + "keys/ens/" + (archive[2] ?? "") + "site.car";
        try { await check(car, receipt); } catch { problem(car); }
      }
      return admission;
    }

    let file = installedFile("", current, service.ensMirrorAdmissionFile);
    const installed = await page("", digest, file);
    object = saved;
    const change = current.target?.ensPageChange;
    const published = journal?.published;
    if (!journal || !published) {
      assert(!change);
      return problems;
    }
    const { ipns } = published, { transition, publicationPin } = journal;
    const { expectedCommunityId, rootCid } = installed.receipt;
    assert(journal.ens && journal.communityId === expectedCommunityId && journal.canonicalOrigin === origin);
    const same = (admission: Web2EnsMirrorAdmission) => {
      const { expectedIpns, allowCreate } = admission.ensConfig;
      assert(expectedIpns === ipns || !expectedIpns && allowCreate && journal.createdIpns === ipns);
      assert(admission.ensConfig.ens === installed.ensConfig.ens && admission.ensConfig.keyLabel === installed.ensConfig.keyLabel &&
        admission.receipt.expectedCommunityId === expectedCommunityId);
    };
    same(installed);
    const shown = ({ receipt }: Web2EnsMirrorAdmission, sha256: string) => {
      assert(receipt.rootCid === published.rootCid && receipt.carSha256 === published.carSha256 &&
        receipt.sourceCommit === published.sourceCommit);
      if (publicationPin) assert(pin(sha256, ipns) === publicationPin);
    };
    if (installed.ensConfig.ens) assert(journal.ens === installed.ensConfig.ens);
    else assert(!publicationPin);
    if (!publicationPin) {
      assert(!change);
      shown(installed, digest);
      return problems;
    }
    const switching = transition?.to === rootCid ? transition : undefined;
    // Match the Wizard's repair rule. A lost renewal can need both pages
    // even when the last switch completed.
    const repair = switching && !switching.pending && (!journal.pendingWrite || journal.pendingWrite.refreshed);
    if (published.rootCid === rootCid) {
      shown(installed, digest);
      if (!switching || repair) return problems;
    }
    if (switching) assert(pin(digest, ipns) === switching.toPin);
    const from = switching?.from ?? published.rootCid, fromPin = switching?.fromPin ?? publicationPin;

    // Follow only the immediate predecessor until reaching the pinned source.
    // Another copy of the same admission elsewhere cannot replace these bytes.
    let prefix = "", policy = current, selected = installed;
    for (;;) {
      const upgrade = policy.target?.ensPageChange;
      if (upgrade && (!prefix || upgrade.from.rootCid === from)) {
        const { from: prior, to } = upgrade;
        assert(to.sha256 === policy.ensMirrorAdmissionSha256 && to.rootCid === selected.receipt.rootCid &&
          upgrade.communityId === expectedCommunityId && upgrade.ens === journal.ens && upgrade.ipns === ipns);
        assert(to.carSha256 === selected.receipt.carSha256 && to.sourceCommit === selected.receipt.sourceCommit &&
          to.releaseManifestSha256 === selected.receipt.releaseManifestSha256);
        assert(prior.file);
        const source = await page(prefix, prior.sha256, prior.file);
        same(source);
        const receipt = source.receipt;
        assert(receipt.rootCid === prior.rootCid && receipt.carSha256 === prior.carSha256 &&
          receipt.sourceCommit === prior.sourceCommit && receipt.releaseManifestSha256 === prior.releaseManifestSha256);
        if (!upgrade.keepPublished) {
          assert(prior.rootCid === from && upgrade.publicationPin === fromPin && pin(prior.sha256, ipns) === fromPin);
          if (published.rootCid === from) shown(source, prior.sha256);
        } else assert(upgrade.action === "previous" && upgrade.publicationPin === publicationPin &&
          switching && published.rootCid === rootCid);
        // A cancellation can displace the original source. A matching root
        // alone cannot substitute for the admission that the journal pinned.
        if (transition && transition.to === published.rootCid &&
          (upgrade.keepPublished || !switching && transition.pending)) {
          object = saved;
          if (transition.from === prior.rootCid) assert(pin(prior.sha256, ipns) === transition.fromPin);
          else if (transition.from === rootCid) assert(pin(digest, ipns) === transition.fromPin);
          else {
            const folder = prefix + "keys/ens/";
            const entry = [...records].find(([name, body]) => name?.startsWith(folder) &&
              /^([a-f0-9]{16}\/)?admission\.json$/.test(name.slice(folder.length)) && pin(hash(body), ipns) === transition.fromPin);
            // With no saved locator the Wizard looks beside the installed
            // generated folder, including the flat admission in that root.
            assert(entry && entry[0] && file && /\/ens\/[a-f0-9]{16}\/admission\.json$/.test(file));
            const location = join(dirname(dirname(file)), entry[0].slice(folder.length));
            const retained = await page(prefix, hash(entry[1]), location);
            same(retained);
            assert(retained.receipt.rootCid === transition.from);
          }
        }
        break;
      }
      prefix += "state/returned/";
      object = prefix + backend;
      const old = read(object);
      policy = verifyRecord<Web2RuntimeBindingPolicy>(old.bindingPolicy, trust);
      const sha256 = policy.ensMirrorAdmissionSha256;
      assert(sha256 && policy.schema === current.schema && policy.installationId === installationId && policy.origin === origin &&
        isDeepStrictEqual(policy.publisherCustody, publisherCustody));
      file = installedFile(prefix, policy, old.ensMirrorAdmissionFile);
      selected = await page(prefix, sha256, file);
      same(selected);
      if (selected.receipt.rootCid === from) {
        assert(pin(sha256, ipns) === fromPin);
        if (published.rootCid === from) shown(selected, sha256);
        break;
      }
    }
  } catch { problem(object); }
  return problems;
}

/** The caller extracted these names exclusively into a new private folder.
 * Recheck the selected archives even if an earlier writer reported success. */
export async function openedPageProblems(folder: string, names: string[]) {
  const records = new Map<string, Buffer>();
  for (const name of names) {
    if (!PAGE_RECORD.test(name) && name !== "keys/issuer/issuer-public.json") continue;
    const limit = name.endsWith("/backend.json") ? 16 * 1024 ** 2 : name.endsWith("admission.json") ? 131_072 : 65_536;
    const body = await readPrivateBytes(join(folder, name), limit).catch(() => undefined);
    if (body) records.set(name, body);
    else if (name === "state/service/service-secrets/backend.json" || name.endsWith("web2-ens-mirror-original.json"))
      return [{ object: name, reason: "the copied .eth page selection could not be read" }];
  }
  return copiedPageProblems(records, async (name, receipt) => {
    assert(PAGE_ARCHIVE.test(name));
    await readAdmittedCar({ carFile: join(folder, name), receipt });
  });
}

async function copiedEns(opened: string, policy: Web2RuntimeBindingPolicy, trust: TrustAnchor, configured?: string): Promise<CopiedNames["ens"]> {
  const admission = await copiedEnsAdmission(opened, { trust, policy, ...(configured ? { configured } : {}) });
  if (!admission) return null;
  const config = admission.ensConfig;
  const saved = await orMissing(readPrivateJSON<SavedMirror>(join(opened, "state/wizard/ens-mirror/web2-ens-mirror-original.json")));
  const ipns = config?.expectedIpns ?? saved?.published?.ipns ?? saved?.createdIpns;
  return {
    ensName: config?.ens ?? saved?.ens ?? null,
    // Without the label setup cannot find the key, and says so itself.
    ...(config && ipns ? { ensKey: { label: config.keyLabel, ipns } } : {}),
    ...(config ? { ensRpcUrl: config.rpcUrl } : {}),
    // With a key and a signed page, a server that comes back cannot tell what the name showed.
    ...(saved?.published ? { publishedRootCid: saved.published.rootCid } : policy.ensMirrorAdmissionSha256 ? { neverConfirmed: true as const } : {}),
    ...(admission.member ? { member: admission.member } : {}),
  };
}

/** The certificate of the Handshake name in its place, and its records for the new
 * address. Without the old key it makes a new one, which needs a new TLSA record. */
export async function returnedRedirect(keys: string, hns: NonNullable<CopiedNames["hns"]>, serverIpv4: string) {
  assert(!hns.primary, "hns_primary_not_redirect");
  const { name, folder } = hns;
  const redirects = join(keys, "redirects");
  if (!folder) {
    // Half of a pair, or the pair of another key, cannot serve the name.
    for (const file of ["leaf.pem", "leaf.key"]) await rm(join(redirects, name, file), { force: true });
    await mkdir(redirects, { recursive: true, mode: 0o700 });
  }
  const tls = folder ? await createRedirectLeaf(join(keys, folder), name) : await hostRedirect(redirects, name);
  return { name, newKey: !folder, redirect: { tls, records: redirectRecords(tls, serverIpv4) } };
}

/** Reject even a valid signature repackaged outside the setup issuer. */
async function setupPage(admissionFile: string, expectedSha256: string, trust: TrustAnchor, installationId: string, canonicalOrigin: string) {
  const admission = await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, trust, installationId, canonicalOrigin, expectedSha256 });
  assert(admission);
  const { signature } = await readPrivateJSON<SignedRecord<unknown>>(admissionFile, 131_072);
  assert(hash(canonical({ schema: "pirate.local-signed-record/1", keyId: trust.keyId, body: admission, signature }) + "\n") === expectedSha256);
  return admission;
}

/** Setup has signed the return, but has not started the service. Only a settled
 * creation can become an explicit key here. On any missing proof leave the
 * original pin in force. The installed Wizard still requires exact equality. */
export async function returnedEnsPublication(state: string, keys: string, trust: TrustAnchor,
  permit: CommunityReturn, provision: Web2HostProvisionConfig) {
  const file = join(state, "wizard/ens-mirror/web2-ens-mirror-original.json");
  const original = await readPrivateText(file, 65_536), raw = object(JSON.parse(original));
  const saved = savedEnsMirror(raw), { published, publicationPin, createdIpns, ens } = saved;
  if (!settledEnsPage(saved) || !published || !ens || createdIpns !== published.ipns ||
    !Number.isSafeInteger(saved.revision + 1) || saved.transition) return;
  const { installationId, communityId, durableScope } = permit, { ipns } = published;
  const returned = join(state, "returned"), limit = 16 * 1024 ** 2;
  const old = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; ensMirrorAdmissionFile: string }>(
    join(returned, "state/service/service-secrets/backend.json"), limit);
  const prior = verifyRecord(old.bindingPolicy, trust);
  const current = verifyRecord(await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(
    join(keys, "signed/binding-policy.json"), limit), trust);
  const { origin, publisherCustody } = current;
  assert(current.hostFingerprint === permit.hostFingerprint && isDeepStrictEqual(current, provision.bindingPolicyBody));
  assert(publisherCustody?.keyReference && publisherCustody.publisher && Number.isSafeInteger(publisherCustody.generation) && publisherCustody.generation > 0);
  assert(saved.canonicalOrigin === origin && saved.communityId === communityId);
  const identity = canonicalDigest({ trust, installationId, origin, publisherCustody });
  const pin = (ensMirrorAdmissionSha256: string) => canonicalDigest({ identity, ensMirrorAdmissionSha256, ipns });
  assert(prior.ensMirrorAdmissionSha256 && pin(prior.ensMirrorAdmissionSha256) === publicationPin);
  assert(current.ensMirrorAdmissionSha256);
  if (current.ensMirrorAdmissionSha256 === prior.ensMirrorAdmissionSha256) return;

  const installed = await readPrivateJSON<{ release: SignedRecord<Web2BootstrapRelease> }>(
    join(returned, "state/service/web2-local-installation.json"), limit);
  const release = verifyRecord(installed.release, trust);
  const bootstrap = verifyRecord(await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(
    join(keys, "signed/bootstrap.json"), limit), trust);
  assert(release.schema === "pirate.linux-web2-bootstrap-release/1" && bootstrap.schema === release.schema &&
    release.sourceHead === bootstrap.sourceHead && bootstrap.sourceHead === published.sourceCommit &&
    release.artifactDigest === bootstrap.artifactDigest && release.sourceDigest === bootstrap.sourceDigest &&
    bootstrap.artifactDigest === "0x" + canonicalDigest(bootstrap.files));
  for (const policy of [prior, current]) {
    assert(policy.schema === "pirate.web2-runtime-binding-policy/1" && policy.installationId === installationId &&
      policy.origin === origin && policy.graph.installationId === installationId && policy.graph.durableScope === durableScope &&
      policy.preassignedCommunityKey === current.preassignedCommunityKey && isDeepStrictEqual(policy.publisherCustody, publisherCustody) &&
      policy.bootstrapArtifactDigest === bootstrap.artifactDigest && policy.bootstrapSourceDigest === bootstrap.sourceDigest &&
      extractConfiguredMirrors(policy.graph).includes(published.rootCid));
  }

  // Read the old archive only below the placed copy, never at an absolute
  // location supplied by the copy. Both paths must be exactly setup's own.
  async function page(path: string, expectedSha256: string, copied: boolean) {
    const folder = basename(dirname(path));
    assert(/^[0-9a-f]{16}$/.test(folder) && path === join(keys, "ens", folder, "admission.json"));
    const directory = copied ? join(returned, "keys/ens", folder) : dirname(path);
    const admissionFile = join(directory, "admission.json");
    const admission = await setupPage(admissionFile, expectedSha256, trust, installationId, origin);
    assert(admission.receipt.expectedCommunityId === communityId &&
      admission.ensConfig.ens === ens && admission.ensConfig.keyLabel === siteKeyLabel(installationId) &&
      folder === hostEnsFolder(admission.ensConfig, origin, communityId, bootstrap) &&
      admission.carFile === join(dirname(path), "page/car/site.car"));
    await readAdmittedCar({ receipt: admission.receipt, carFile: join(directory, "page/car/site.car") });
    return admission;
  }
  assert(provision.ensMirrorAdmissionFile);
  const first = await page(old.ensMirrorAdmissionFile, prior.ensMirrorAdmissionSha256, true);
  const next = await page(provision.ensMirrorAdmissionFile, current.ensMirrorAdmissionSha256, false);
  assert(first.ensConfig.allowCreate && !first.ensConfig.expectedIpns &&
    isDeepStrictEqual(next.ensConfig, { ...first.ensConfig, allowCreate: false, expectedIpns: ipns }) &&
    isDeepStrictEqual(first.receipt, next.receipt) && first.receipt.rootCid === published.rootCid &&
    first.receipt.carSha256 === published.carSha256 && first.receipt.sourceCommit === published.sourceCommit);
  return { file, original, updated: { ...raw, revision: saved.revision + 1, publicationPin: pin(current.ensMirrorAdmissionSha256) } };
}

/** A site-only update kept the admission for the published page. Setup now
 * packs the installed release. The old pin must stay in force until Publish.
 * Read the same evidence before listing the old root and again on each use. */
export async function returnedEnsSource(state: string, trust: TrustAnchor, current: Web2RuntimeBindingPolicy,
  admissionFile: string, preparing?: Web2BootstrapRelease) {
  const saved = savedEnsMirror(await readPrivateJSON(join(state, "wizard/ens-mirror/web2-ens-mirror-original.json"), 65_536));
  const { published, publicationPin, ens, communityId } = saved;
  // Setup can only trust a settled page. The running site asks which two pages are its own,
  // whatever happened to the name since, and decides by what the name shows.
  assert(published && publicationPin && ens && communityId && (!preparing || settledEnsPage(saved)));
  const { installationId, origin, publisherCustody, ensMirrorAdmissionSha256 } = current;
  const { ipns } = published, limit = 16 * 1024 ** 2;
  assert(current.schema === "pirate.web2-runtime-binding-policy/1" && current.target.stateRoot === state &&
    current.graph.installationId === installationId && saved.canonicalOrigin === origin && ensMirrorAdmissionSha256 &&
    publisherCustody?.publisher && publisherCustody.keyReference && Number.isSafeInteger(publisherCustody.generation) &&
    publisherCustody.generation > 0);
  const identity = canonicalDigest({ trust, installationId, origin, publisherCustody });
  const directory = dirname(admissionFile), keys = dirname(dirname(directory));
  const bootstrap = preparing ?? verifyRecord(await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(
    join(keys, "signed/bootstrap.json"), limit), trust);
  assert(bootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
    bootstrap.artifactDigest === "0x" + canonicalDigest(bootstrap.files));
  const runs = (policy: Web2RuntimeBindingPolicy) => policy.bootstrapArtifactDigest === bootstrap.artifactDigest &&
    policy.bootstrapSourceDigest === bootstrap.sourceDigest;
  if (!runs(current)) {
    // An upgrade before Publish signs another release, and leaves in place what the return
    // signed. The page still waits under that policy, which must be of this same site.
    assert(!preparing);
    const made = verifyRecord(await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(
      join(keys, "signed/binding-policy.json"), limit), trust);
    assert(runs(made) && made.schema === current.schema && made.generation < current.generation &&
      made.installationId === installationId && made.origin === origin && made.target.stateRoot === state &&
      made.hostFingerprint === current.hostFingerprint && made.graph.durableScope === current.graph.durableScope &&
      made.preassignedCommunityKey === current.preassignedCommunityKey &&
      made.ensMirrorAdmissionSha256 === ensMirrorAdmissionSha256 && isDeepStrictEqual(made.publisherCustody, publisherCustody));
  }
  const next = await setupPage(admissionFile, ensMirrorAdmissionSha256, trust, installationId, origin);
  // Once the owner has ordered the new page, the switch to it names the old one with its pin.
  const change = saved.transition?.to === next.receipt.rootCid ? saved.transition : undefined;
  const { from: rootCid, fromPin: pin } = change ?? { from: published.rootCid, fromPin: publicationPin };
  assert(next.receipt.rootCid !== rootCid && next.receipt.expectedCommunityId === communityId &&
    next.receipt.sourceCommit === bootstrap.sourceHead && next.ensConfig.ens === ens &&
    !next.ensConfig.allowCreate && next.ensConfig.expectedIpns === ipns &&
    admissionFile === join(keys, "ens", basename(directory), "admission.json") &&
    isHostEnsFolder(basename(directory), next.ensConfig, origin, communityId, bootstrap, receiptMember(next.receipt)) &&
    next.carFile === join(directory, "page/car/site.car"));
  let returned = join(state, "returned");
  const listed = extractConfiguredMirrors(current.graph);
  assert(listed.includes(next.receipt.rootCid));
  if (!preparing) {
    assert(listed.includes(rootCid));
    const permit = verifyRecord(await readPrivateJSON<SignedRecord<CommunityReturn>>(join(current.bindingDirectory, "web2-return.json")), trust);
    const placed = await readPrivateJSON<{ copySha256: string }>(join(returned, "placed.json"), limit);
    assert(permit.schema === "pirate.web2-community-return/1" && permit.installationId === installationId &&
      permit.communityId === communityId && permit.durableScope === current.graph.durableScope &&
      permit.hostFingerprint === current.hostFingerprint && permit.copySha256 === placed.copySha256);
  }
  // A second copy nests the previous placement. Descend only past the same
  // authenticated waiting page. Never search for a policy that happens to fit.
  let later = receiptMember(next.receipt), { sourceHead } = bootstrap;
  for (;;) {
    const service = join(returned, "state/service");
    const old = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; ensMirrorAdmissionFile: string }>(
      join(service, "service-secrets/backend.json"), limit);
    const prior = verifyRecord(old.bindingPolicy, trust), digest = prior.ensMirrorAdmissionSha256;
    const release = verifyRecord((await readPrivateJSON<{ release: SignedRecord<Web2BootstrapRelease> }>(
      join(service, "web2-local-installation.json"), limit)).release, trust);
    assert(release.schema === bootstrap.schema && release.sourceHead === sourceHead &&
      (sourceHead !== bootstrap.sourceHead || runs(prior)) && release.artifactDigest === "0x" + canonicalDigest(release.files) &&
      prior.schema === current.schema && prior.installationId === installationId && prior.origin === origin &&
      prior.bootstrapArtifactDigest === release.artifactDigest && prior.bootstrapSourceDigest === release.sourceDigest &&
      prior.graph.installationId === installationId && prior.graph.durableScope === current.graph.durableScope &&
      prior.preassignedCommunityKey === current.preassignedCommunityKey && isDeepStrictEqual(prior.publisherCustody, publisherCustody) &&
      digest && extractConfiguredMirrors(prior.graph).includes(rootCid));
    // The signed absolute path identifies the layout on the lost machine.
    // Use just the checked folder name below the private placement.
    const copied = async (path: string, sha256: string) => {
      const folder = basename(dirname(path));
      assert(/^[0-9a-f]{16}$/.test(folder) && path.endsWith("/ens/" + folder + "/admission.json"));
      const local = join(returned, "keys/ens", folder), file = join(local, "admission.json");
      const page = await setupPage(file, sha256, trust, installationId, origin);
      assert(page.carFile === join(dirname(path), "page/car/site.car") &&
        page.receipt.expectedCommunityId === communityId && page.ensConfig.ens === ens &&
        isDeepStrictEqual(next.ensConfig, { ...page.ensConfig, allowCreate: false, expectedIpns: ipns }));
      return { page, member: receiptMember(page.receipt), file, carFile: join(local, "page/car/site.car"), sha256 };
    };
    let source = await copied(old.ensMirrorAdmissionFile, digest);
    const { page, member } = source;
    // Every return moves a member page, so a waiting one has a root of its own.
    // It must still be the exact page that the later one followed.
    assert(member ? later && isDeepStrictEqual(later, nextMember(member, later, later.phone.ipv4)) : !later);
    if (page.receipt.rootCid !== rootCid) {
      assert(extractConfiguredMirrors(prior.graph).includes(page.receipt.rootCid));
      await readAdmittedCar({ ...page, carFile: source.carFile });
      const upgrade = prior.target.ensPageChange;
      if (upgrade?.from.rootCid !== rootCid) {
        // It waited since a return, which packs the release that the site before it ran.
        assert(isDeepStrictEqual(page.ensConfig, next.ensConfig));
        later = member;
        ({ sourceCommit: sourceHead } = page.receipt);
        returned = join(returned, "state/returned");
        continue;
      }
      // It waited since an upgrade. The controller signed which page it follows, in this same copy.
      assert(upgrade.to.sha256 === digest && upgrade.to.rootCid === page.receipt.rootCid && upgrade.ens === ens &&
        upgrade.ipns === ipns && upgrade.communityId === communityId && upgrade.publicationPin === pin);
      source = await copied(upgrade.from.file, upgrade.from.sha256);
      assert(isDeepStrictEqual(source.member?.phone, member?.phone));
    }
    const { receipt, ensConfig } = source.page;
    const shown = published.rootCid === rootCid ? receipt : next.receipt;
    assert(receipt.rootCid === rootCid && shown.rootCid === published.rootCid &&
      shown.carSha256 === published.carSha256 && shown.sourceCommit === published.sourceCommit &&
      (ensConfig.allowCreate ? !ensConfig.expectedIpns && saved.createdIpns === ipns : ensConfig.expectedIpns === ipns) &&
      canonicalDigest({ identity, ensMirrorAdmissionSha256: source.sha256, ipns }) === pin);
    const { file: sourceFile, carFile, sha256 } = source;
    if (preparing) await readAdmittedCar({ ...source.page, carFile });
    return { rootCid, policy: old.bindingPolicy, admissionFile: sourceFile, sha256, carFile };
  }
}
