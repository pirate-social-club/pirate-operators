/** Finds the small files of a copy that are damaged, so that a return, the first
 * start after it or posting would stop at them. Each is read by the function that
 * reads it there. Nothing here refuses a copy. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWeb2ActivationJournal } from "../../apps/community-wizard/server/web2-activation-setup.ts";
import { savedEnsMirror } from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { createWeb2Journal } from "../../apps/community-wizard/server/web2-journal.ts";
import { createWeb2SigningJournal } from "../../apps/community-wizard/server/web2-signing-journal.ts";
import { savedTelegramState } from "../../apps/community-wizard/server/web2-telegram-setup.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { APPROVED_INPUTS, NEEDED_TO_POST } from "./community-copy-files.ts";
import { CHANGED, returnedActivation, returnedHost, returnedPublishing } from "./community-return-files.ts";
import { refusedApproval, type AttendedGate } from "./web2-attended-import.ts";
import { certificateFits, requireHostIdentities, requireServerCertificate, requireServiceCredential, type HostIdentities } from "./web2-host-keys.ts";
import { web2HostIssuerPublic } from "./web2-host-issuer.ts";

/** What the site's signed policy and its configuration say, which its files must fit. */
export interface CopiedSite {
  installationId: string; origin: string;
  /** The enrollment policy that the Wizard starts with. */
  wizardPolicy?: unknown;
  /** Where the key service looks for the owner's approval, and whose signature it asks for. */
  approval?: AttendedGate;
}

const WIZARD = "state/wizard/", ORIGINAL = "web2-wizard-original.json", INITIALIZED = "web2-wizard-initialized.json",
  ACTIVATION = "web2-activation-sidecar.json", SELECTION = "web2-signing-selection.json";
const SIGNING = ["web2-signing-initialized.json", "web2-signing-accepted.json", "web2-signing-sidecar.json"];
const AUTHORITY = "state/inputs/upstream-ca.crt", CERTIFICATE = "state/inputs/server.crt", KEY = "state/inputs/server.key";
const CREDENTIAL = NEEDED_TO_POST[0]!, IDENTITIES = "setup/public/identities.json";
/** The files that are read together. */
export const TOGETHER = new Set([...[ORIGINAL, INITIALIZED, ACTIVATION, SELECTION, ...SIGNING].map(name => WIZARD + name),
  AUTHORITY, CERTIFICATE, KEY, IDENTITIES, APPROVED_INPUTS, ...NEEDED_TO_POST]);

const json = (body: Buffer) => JSON.parse(body.toString("utf8")) as unknown;
export const reads = (use: () => unknown) => { try { use(); return true; } catch { return false; } };

const authorityWhole = (body: Buffer, { upstreamCaSha256 }: HostIdentities) => createHash("sha256").update(body).digest("hex") === upstreamCaSha256;

/** Each by itself, and how a return, setup or the first start reads it. */
export const READ_ALONE: [name: RegExp, read: (body: Buffer, identities: HostIdentities) => unknown][] = [
  [/^state\/wizard\/web2-signing-sidecar\.json$/, body => returnedPublishing(body.toString("utf8"))],
  [/^state\/wizard\/web2-activation-sidecar\.json$/, body => returnedActivation(body.toString("utf8"))],
  [/^state\/wizard\/ens-mirror\/web2-ens-mirror-original\.json$/, body => savedEnsMirror(json(body))],
  [/^state\/wizard\/telegram-bot\/state\.json$/, body => savedTelegramState(body.toString("utf8"))],
  [/^setup\/public\/host-[a-f0-9]{16}\/provision\.json$/, body => returnedHost(body.toString("utf8"))],
  [/^keys\/issuer\/issuer-public\.json$/, body => web2HostIssuerPublic(json(body))],
  [/^keys\/roles\/service-auth\.txt$/, body => requireServiceCredential(body)],
  [/^state\/inputs\/upstream-ca\.crt$/, (body, identities) => assert(authorityWhole(body, identities))],
];

/** The damaged ones among the files that are read together. `files` holds their
 * bytes as they went into the copy. `work` is a private folder of this copy: the
 * Wizard's own readers take a folder, so its records are laid there. No key is. */
export async function damagedTogether(files: ReadonlyMap<string | undefined, Buffer>, work: string,
  identities: HostIdentities, site: CopiedSite | undefined, renewed: boolean) {
  const damaged = new Set<string>();
  const certificate = files.get(CERTIFICATE), key = files.get(KEY), authority = files.get(AUTHORITY);
  // A damaged authority is named above, and says nothing about the certificate.
  if (certificate && authority && authorityWhole(authority, identities) && !reads(() => requireServerCertificate(certificate, authority, identities.hostname))) damaged.add(CERTIFICATE);
  else if (certificate && key && !certificateFits(key, certificate)) damaged.add(KEY);
  if (site && !reads(() => requireHostIdentities(identities, new URL(site.origin).hostname))) damaged.add(IDENTITIES);

  /** As the first start finds them: the return has changed some. */
  async function starts(names: string[], open: (directory: string) => Promise<unknown>) {
    const directory = await mkdtemp(join(work, "read-"));
    try {
      for (const name of names) {
        const body = files.get(WIZARD + name), change = CHANGED["wizard/" + name];
        let text: string | Buffer | undefined = body;
        try { if (body && change) text = JSON.stringify(change(body.toString("utf8"))); } catch { return false; }
        if (text !== undefined) await writeFile(join(directory, name), text, { mode: 0o600, flag: "wx" });
      }
      return await open(directory).then(() => true, () => false);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  const there = (name: string) => files.has(WIZARD + name);
  // An address that Pirate's own service gave out needs that service's keys here. Such a site is not made by setup.
  const original = files.get(WIZARD + ORIGINAL);
  if (site?.wizardPolicy !== undefined && original && reads(() => assert(!(json(original) as { hostedOrigin?: unknown }).hostedOrigin))) {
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
    for (const part of refusedApproval(site.approval, site.installationId, { credential, request, proof, record })) damaged.add(names[part]);
  }
  return damaged;
}
