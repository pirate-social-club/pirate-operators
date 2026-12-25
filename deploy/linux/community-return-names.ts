import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { hash } from "./backend-state.ts";
import { spkiSha256OfCertificate } from "./hns-redirect-entrance.ts";
import { canonicalPublicKeyIdentity, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { certificateFits, createRedirectLeaf, hostRedirect, redirectRecords } from "./web2-host-keys.ts";
import { readWeb2HostIssuerPublic } from "./web2-host-issuer.ts";
import { policySpeechUnits } from "./web2-maintenance-transition.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

/** The names of the lost site, from the policy that its host signed. An upgrade can
 * have added one, so no file of setup is asked. The public records of each name hold
 * a key, so a name comes back with that key: a new one would switch the name off. */
export interface CopiedNames {
  /** `folder` is below the keys, and null if the copy does not have the key, or one that does not fit. */
  hns: { name: string; folder: string | null } | null;
  /** As setup asks for it. `ensName` is null if the copy does not say the name. */
  ens: { ensName: string | null; ensKey?: { label: string; ipns: string }; ensRpcUrl?: string; publishedRootCid?: string } | null;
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

export interface CopiedContract {
  address: Address;
  codeHash?: Hex;
}
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/;
const HASH32 = /^0x[0-9a-fA-F]{64}$/;
const ZERO_HASH32 = /^0x0{64}$/;
const validAddress = (value: unknown): Address | undefined =>
  typeof value === "string" && ADDRESS.test(value) && !ZERO_ADDRESS.test(value)
    ? (value.toLowerCase() as Address) : undefined;
const validHash = (value: unknown): Hex | undefined =>
  typeof value === "string" && HASH32.test(value) && !ZERO_HASH32.test(value)
    ? (value.toLowerCase() as Hex) : undefined;

/** The signed contract addresses and runtime code hashes that an alternate
 * chain provider must serve before a copy is placed. */
export async function copiedContracts(opened: string, originalJson: string): Promise<CopiedContract[]> {
  const { trust, policy } = await copiedPolicy(opened);
  let parsed: { record?: SignedRecord<unknown>; trust?: TrustAnchor };
  try {
    parsed = JSON.parse(originalJson) as { record?: SignedRecord<unknown>; trust?: TrustAnchor };
  } catch {
    assert.fail("community_return_copy_incomplete");
  }
  assert(parsed?.record && typeof parsed.record === "object", "community_return_copy_incomplete");
  if (parsed.trust) {
    assert(canonicalPublicKeyIdentity(parsed.trust) === canonicalPublicKeyIdentity(trust), "community_return_copy_incomplete");
  }
  const verified = verifyRecord(parsed.record, trust) as {
    draft?: {
      deployment?: {
        directoryProfile?: { chainId?: unknown; directory?: unknown; directoryCodeHash?: unknown };
        posts?: { address?: unknown; runtimeCodeHash?: unknown };
      };
    };
  };
  const deployment = verified?.draft?.deployment;
  const directory = validAddress(deployment?.directoryProfile?.directory);
  const directoryCodeHash = validHash(deployment?.directoryProfile?.directoryCodeHash);
  const posts = validAddress(deployment?.posts?.address);
  const postsCodeHash = validHash(deployment?.posts?.runtimeCodeHash);
  assert(
    deployment?.directoryProfile?.chainId === 6343 && directory && directoryCodeHash && posts && postsCodeHash,
    "community_return_copy_incomplete",
  );
  const byAddress = new Map<Address, Hex | undefined>();
  const add = (addr: Address | undefined, codeHash?: Hex) => {
    if (!addr) return;
    if (!byAddress.has(addr) || (codeHash && !byAddress.get(addr))) byAddress.set(addr, codeHash);
  };
  add(directory, directoryCodeHash);
  add(posts, postsCodeHash);
  const practice = policy.privatePractice ?? policy.privatePracticeTemplate;
  const danceSource = practice?.dance?.source;
  if (danceSource) {
    add(validAddress(danceSource.domain?.verifier), validHash(danceSource.pin?.runtimeCodeHash));
    add(validAddress(danceSource.pin?.learningRecords), validHash(danceSource.pin?.learningRecordsRuntimeHash));
    add(validAddress(danceSource.capturePolicy), validHash(danceSource.capturePolicyRuntimeHash));
  }
  add(validAddress(practice?.learning?.contract));
  add(validAddress(practice?.learning?.karaokeOperator?.paymentToken));
  add(validAddress(practice?.rewards?.profile?.token));
  return [...byAddress.entries()].map(([address, codeHash]) => (codeHash ? { address, codeHash } : { address }));
}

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

export async function copiedNames(opened: string): Promise<CopiedNames> {
  const { trust, policy, ensAdmissionFile } = await copiedPolicy(opened), redirect = policy.ingress?.hnsRedirect;
  return {
    hns: redirect ? { name: redirect.hnsHostname, folder: await leafFolder(join(opened, "keys"), redirect.allowedSpkiSha256) } : null,
    ens: await copiedEns(opened, policy, trust, ensAdmissionFile),
  };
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
export async function copiedEnsAdmission(opened: string, { trust, policy, configured }: EnsAdmission) {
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
    return { ensConfig: (await readSignedWeb2EnsMirrorAdmission({ admissionFile, optional: false, trust, installationId: policy.installationId,
      canonicalOrigin: policy.origin, ...(expectedSha256 ? { expectedSha256 } : {}) }))?.ensConfig };
  }
  return {};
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
    ...(saved?.published ? { publishedRootCid: saved.published.rootCid } : {}),
  };
}

/** The certificate of the Handshake name in its place, and its records for the new
 * address. Without the old key it makes a new one, which needs a new TLSA record. */
export async function returnedRedirect(keys: string, { name, folder }: NonNullable<CopiedNames["hns"]>, serverIpv4: string) {
  const redirects = join(keys, "redirects");
  if (!folder) {
    // Half of a pair, or the pair of another key, cannot serve the name.
    for (const file of ["leaf.pem", "leaf.key"]) await rm(join(redirects, name, file), { force: true });
    await mkdir(redirects, { recursive: true, mode: 0o700 });
  }
  const tls = folder ? await createRedirectLeaf(join(keys, folder), name) : await hostRedirect(redirects, name);
  return { name, newKey: !folder, redirect: { tls, records: redirectRecords(tls, serverIpv4) } };
}
