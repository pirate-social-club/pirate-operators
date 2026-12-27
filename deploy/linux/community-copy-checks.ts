/** Finds the small files of a copy that are damaged, so that a return, the first
 * start after it or posting would stop at them. Each is read by the function that
 * reads it there. Nothing here refuses a copy. */
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { createWeb2ActivationJournal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { savedEnsMirror } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { createWeb2Journal, requireSavedWeb2Selection, type PrimaryChoice } from "../../apps/community-wizard/server/web2-journal.ts";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { savedTelegramState } from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { bytes32 } from "../../packages/community/common.ts";
import type { Web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { APPROVED_INPUTS, NEEDED_TO_POST } from "./community-copy-files.ts";
import { CHANGED, returnedActivation, returnedHost, returnedJournal, returnedPublishing } from "./community-return-files.ts";
import { copiedEnsAdmission, type EnsAdmission } from "./community-return-names.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, verifyRecord, type SignedRecord } from "./installed-records.ts";
import type { Web2HostIssuerPublic } from "./web2-host-issuer.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { refusedApproval, type AttendedGate } from "./web2-attended-import.ts";
import { certificateFits, requireHostIdentities, requireServerCertificate, requireServiceCredential, type HostIdentities } from "./web2-host-keys.ts";

/** What the site's signed policy and its configuration say, which its files must fit. */
export interface CopiedSite {
  installationId: string; origin: string;
  /** The policy verified by the service reader before the copy started. */
  runtimePolicyDigest?: string;
  /** The enrollment policy that the Wizard starts with. */
  wizardPolicy?: unknown;
  /** Where the key service looks for the owner's approval, and whose signature it asks for. */
  approval?: AttendedGate;
  /** How the signed file of the .eth name is found. */
  ens?: EnsAdmission;
}

const WIZARD = "state/wizard/", ORIGINAL = "web2-wizard-original.json", INITIALIZED = "web2-wizard-initialized.json",
  ACTIVATION = "web2-activation-sidecar.json", SELECTION = "web2-signing-selection.json";
const SIGNING = ["web2-signing-initialized.json", "web2-signing-accepted.json", "web2-signing-sidecar.json"];
export const AUTHORITY = "state/inputs/upstream-ca.crt";
const CERTIFICATE = "state/inputs/server.crt", KEY = "state/inputs/server.key";
const CREDENTIAL = NEEDED_TO_POST[0]!;
export const IDENTITIES = "setup/public/identities.json", ISSUER_PUBLIC = "keys/issuer/issuer-public.json";
const PHONE_KEY = "state/phone/address-ed25519.pkcs8.der";
export const BACKEND = "state/service/service-secrets/backend.json";
/** The files that are read together. */
export const TOGETHER = new Set([...[ORIGINAL, INITIALIZED, ACTIVATION, SELECTION, ...SIGNING].map(name => WIZARD + name),
  AUTHORITY, CERTIFICATE, KEY, IDENTITIES, PHONE_KEY, APPROVED_INPUTS, ...NEEDED_TO_POST]);

/** The signed file of the .eth name. It holds no key. */
export const ENS_ADMISSION = /^(state\/wizard\/web2-ens-mirror-admission|keys\/ens\/([^/]+\/)?admission)\.json$/;

const json = (body: Buffer) => JSON.parse(body.toString("utf8")) as unknown;
export const reads = (use: () => unknown) => { try { use(); return true; } catch { return false; } };

export interface CopiedInstallation {
  database: string;
  files: ReadonlyMap<string | undefined, Buffer>;
  issuer: Web2HostIssuerPublic | undefined;
  currentDigest?: string;
}

/** Compare the signed installation with the bytes sent to the archive. Setup's
 * identities may have changed since the first read used to check the keys. */
export function installationProblems(db: DatabaseSync, original: Web2NativeOriginal,
  { database, files, issuer, currentDigest }: CopiedInstallation) {
  const problems: { object: string; reason: string }[] = [];
  let identities: HostIdentities | undefined;
  try { identities = json(files.get(IDENTITIES)!) as HostIdentities; } catch { /* Missing scope below. */ }
  if (identities?.durableScope !== original.durableScope)
    problems.push({ object: IDENTITIES, reason: "the copied durable scope is missing or differs from the signed installation" });

  if (!issuer) return problems; // The writer already reports the unreadable issuer.
  if (issuer.issuerDigest !== canonicalPublicKeyIdentity(original.trust)) {
    problems.push({ object: ISSUER_PUBLIC, reason: "the issuer differs from the signed installation" });
    return problems;
  }

  let policy: Web2RuntimeBindingPolicy;
  try {
    const { bindingPolicy } = json(files.get(BACKEND)!) as { bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> };
    policy = verifyRecord(bindingPolicy, issuer.trust);
    assert(policy.installationId === original.record.body.installationId);
    assert(!policy.privatePractice || !policy.privatePracticeTemplate);
    if (currentDigest !== undefined) assert(canonicalDigest(policy) === currentDigest);
  } catch {
    problems.push({ object: BACKEND, reason: "the current runtime policy is missing or cannot be verified with the copied issuer" });
    return problems;
  }

  // Compare only the copied bytes with the public identity in the verified policy.
  const ingress = policy.ingress;
  if (ingress?.tls?.kind === "hns-primary" && "phone" in ingress && !reads(() => {
    const body = files.get(PHONE_KEY);
    assert(body && body.length <= 128);
    const key = createPrivateKey({ key: body, format: "der", type: "pkcs8" });
    assert(key.asymmetricKeyType === "ed25519");
    const phone = ingress.phone as { publicKey: string };
    assert(createPublicKey(key).export({ format: "jwk" }).x === phone.publicKey);
  })) problems.push({ object: PHONE_KEY, reason: "the copied phone key is missing or differs from the configured phone identity" });

  const rewards = (policy.privatePractice ?? policy.privatePracticeTemplate)?.rewards;
  if (rewards === undefined) return problems;
  let programId: string;
  try { programId = bytes32(rewards.profile.programId); } catch {
    problems.push({ object: BACKEND, reason: "the signed rewards program ID is missing or invalid" });
    return problems;
  }
  if (identities?.rewardsProgramId !== programId)
    problems.push({ object: IDENTITIES, reason: "the copied rewards program ID differs from the signed runtime policy" });
  // First use creates the only row. Profile revisions can retain an older hash.
  if (!reads(() => {
    const rows = db.prepare("SELECT program_id FROM reward_programs LIMIT 2").all();
    assert(rows.length === 0 || rows.length === 1 && rows[0]!.program_id === programId);
  })) problems.push({ object: database, reason: "the rewards program ID is unreadable or differs from the signed runtime policy" });
  return problems;
}

export const authorityWhole = (body: Buffer, { upstreamCaSha256 }: HostIdentities) => createHash("sha256").update(body).digest("hex") === upstreamCaSha256;

/** Each by itself, and how a return, setup or the first start reads it. */
export const READ_ALONE: [name: RegExp, read: (body: Buffer) => unknown][] = [
  [/^state\/wizard\/web2-signing-sidecar\.json$/, body => returnedPublishing(body.toString("utf8"))],
  [/^state\/wizard\/web2-activation-sidecar\.json$/, body => returnedActivation(body.toString("utf8"))],
  [/^state\/wizard\/ens-mirror\/web2-ens-mirror-original\.json$/, body => savedEnsMirror(json(body))],
  [/^state\/wizard\/telegram-bot\/state\.json$/, body => savedTelegramState(body.toString("utf8"))],
  [/^setup\/public\/host-[a-f0-9]{16}\/provision\.json$/, body => returnedHost(body.toString("utf8"))],
  [/^keys\/roles\/service-auth\.txt$/, body => requireServiceCredential(body)],
];

/** Lays files in a private folder and lets the site's own reader open it there. A full disk or a
 * passing error looks like a refusal to some readers, so a refusal counts only twice, and only
 * while the folder can be written and read. Undefined if nothing can be said. */
async function opens<T>(work: string, files: [name: string, body: string | Buffer][], open: (directory: string) => Promise<T>) {
  for (let refused = 0, attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) await pause(250);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(work, "read-"));
      for (const [name, body] of files) {
        await mkdir(dirname(join(directory, name)), { recursive: true, mode: 0o700 });
        await writeFile(join(directory, name), body, { mode: 0o600, flag: "wx" });
      }
      const answer = await open(directory).then(value => ({ value }), () => undefined);
      if (answer) return answer;
      await writeFile(join(directory, "probe"), "probe", { mode: 0o600 });
      for (const [name] of files) await readFile(join(directory, name));
      if (++refused === 2) return { refused: true as const };
    } catch { /* Tried again. */ } finally {
      // The copy removes its whole work folder in the end.
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
  return undefined;
}

/** The damaged ones among the files that are read together, and those that could not be
 * checked. `files` holds their bytes as they went into the copy. `work` is a private folder of this copy: the
 * Wizard's own readers take a folder, so its records are laid there. No key is. */
export async function damagedTogether(files: ReadonlyMap<string | undefined, Buffer>, work: string,
  identities: HostIdentities | undefined, site: CopiedSite | undefined, renewed: boolean, primaryChoice?: PrimaryChoice) {
  const damaged = new Set<string>(), unchecked = new Set<string>();
  /** The signed file of the .eth name, if a return would not find it whole. */
  let nameless: string | undefined;
  const certificate = files.get(CERTIFICATE), key = files.get(KEY), authority = files.get(AUTHORITY);
  // A damaged authority is named above, and says nothing about the certificate.
  if (certificate && authority && identities && authorityWhole(authority, identities) && !reads(() => requireServerCertificate(certificate, authority, identities.hostname))) damaged.add(CERTIFICATE);
  else if (certificate && key && !certificateFits(key, certificate)) damaged.add(KEY);
  if (site && (!identities || !reads(() => requireHostIdentities(identities, new URL(site.origin).hostname)))) damaged.add(IDENTITIES);

  /** As the first start finds them: the return has changed some. */
  async function starts(names: string[], open: (directory: string) => Promise<unknown>) {
    const laid: [string, string | Buffer][] = [];
    for (const name of names) {
      const body = files.get(WIZARD + name), change = CHANGED["wizard/" + name];
      try { if (body) laid.push([name, change ? JSON.stringify(change(body.toString("utf8"))) : body]); } catch { return false; }
    }
    const answer = await opens(work, laid, open);
    if (!answer) unchecked.add(WIZARD + names.at(-1)!);
    return !answer || !("refused" in answer);
  }
  const there = (name: string) => files.has(WIZARD + name);
  const original = files.get(WIZARD + ORIGINAL);
  let hosted = false;
  if (original && !reads(() => {
    const journal = returnedJournal(original.toString("utf8"));
    requireSavedWeb2Selection(journal, primaryChoice);
    hosted = Boolean(journal.hostedOrigin);
  })) damaged.add(WIZARD + ORIGINAL);
  // Hosted addresses need the issuer's keys for the full read, but still have to fit the host mode.
  else if (site?.wizardPolicy !== undefined && original && !hosted) {
    const open = async (directory: string) => createWeb2Journal(directory, parsePolicyDocument(site.wizardPolicy),
      site.installationId, () => Math.floor(Date.now() / 1000));
    if (!await starts([ORIGINAL], open)) damaged.add(WIZARD + ORIGINAL);
    else if (there(INITIALIZED) && !await starts([ORIGINAL, INITIALIZED], open)) damaged.add(WIZARD + INITIALIZED);
  }
  if (there(ACTIVATION) && !await starts([ACTIVATION], createWeb2ActivationJournal)) damaged.add(WIZARD + ACTIVATION);
  // Each of the others must fit the owner's choice, and none is read without it.
  const signing = SIGNING.filter(there);
  if (there(SELECTION) || signing.length) {
    if (!there(SELECTION) || !await starts([SELECTION], createWeb2SigningJournal)) damaged.add(WIZARD + SELECTION);
    else {
      const unfit: string[] = [];
      for (const name of signing) if (!await starts([SELECTION, name], createWeb2SigningJournal)) unfit.push(name);
      // Two that repeat the whole choice do not both differ from it by chance.
      for (const name of unfit.length > 1 ? [SELECTION] : unfit) damaged.add(WIZARD + name);
    }
  }

  // A renewal gives these another form, and such a site cannot come back yet.
  const [credential, request, proof] = NEEDED_TO_POST.map(name => files.get(name)), record = files.get(APPROVED_INPUTS);
  if (site?.approval && !renewed && credential && request && proof && record) {
    const names = { credential: CREDENTIAL, request: NEEDED_TO_POST[1]!, proof: NEEDED_TO_POST[2]!, record: APPROVED_INPUTS };
    // verifyAttendedRole reads the proof with readPrivateJSON's default bound.
    if (proof.length > 2 ** 20) damaged.add(names.proof);
    for (const part of refusedApproval(site.approval, site.installationId, { credential, request, proof, record })) damaged.add(names[part]);
  } else if (site?.approval && !renewed && credential && record && !request && !proof) {
    // Manual delivery binds its credential directly to the installed registration.
    try {
      const { r } = authenticateInstalledWeb2ManagedServiceInputs(JSON.parse(record.toString()), site.approval.inputsTrust, site.installationId);
      if (r.credential.sha256 !== "0x" + createHash("sha256").update(credential).digest("hex")) damaged.add(CREDENTIAL);
    } catch { damaged.add(APPROVED_INPUTS); }
  }

  // The .eth name itself is in another file, but the label of its key is only in the signed one.
  if (site?.ens) {
    const { ens } = site, own = [...files].filter((row): row is [string, Buffer] => ENS_ADMISSION.test(row[0] ?? ""));
    const answer = await opens(work, own, directory => copiedEnsAdmission(directory, ens));
    const page = ens.configured?.match(/\/ens\/([^/]+\/)?admission\.json$/)?.[0];
    const file = page ? "keys" + page : ens.configured?.endsWith("/wizard/web2-ens-mirror-admission.json") === false ? ens.configured
      : WIZARD + "web2-ens-mirror-admission.json";
    if (!answer) unchecked.add(file);
    else if ("refused" in answer || answer.value && !answer.value.ensConfig) nameless = file;
  }
  return { damaged, unchecked, nameless };
}
