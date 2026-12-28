/** The owner chooses the community's names here, on a paired page that host
 * setup or an upgrade opens before it prepares anything to sign. This process runs as the
 * service account. It reads where the .eth name points and makes the Handshake
 * certificate, so the owner sees a refusal and the records at once. It signs
 * and publishes nothing. The caller checks the saved names again as root. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { canonicalEnsName } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { handshakeRecords } from "../../apps/community-wizard/server/web2-handshake-records.ts";
import {
  normalizeHandshakeName, normalizePlainEnsName, type HostNameKind, type HostNamesView,
} from "../../packages/community-setup/host-names.ts";
import { CommunityError, exact, insist, object } from "../../packages/community/common.ts";
import { privateDirectory } from "./backend-state.ts";
import { selectMember, type MemberProposal } from "./web2-host-member.ts";
import { canonicalDigest, readPrivateJSON } from "./installed-records.ts";
import type { PairedOperatorClock } from "./paired-operator-session.ts";
import { hostEnsName } from "./web2-host-ens-name.ts";
import { hostRedirect } from "./web2-host-keys.ts";
import { replacePrivateFile, servePairedPage } from "./web2-paired-page.ts";

export const NAMES_FILE = "names.json";
const SAVED = "pirate.web2-host-names-choice/1";

export interface HostNamesConfiguration {
  schema: "pirate.web2-host-names/1";
  installationId: string;
  hostname: string;
  serverIpv4: string;
  offer: HostNameKind[];
  /** A fresh primary checks ENS only after the separate member review. */
  freshPrimary?: boolean;
  member?: MemberProposal;
  portsClosed: boolean;
  /** The page belongs to an upgrade of a running site. */
  upgrade?: true;
  /** For the owner's SSH line. Without it the line has marked parts to fill in. */
  ssh?: { destination: string; port: number };
  /** Private folder for the saved names, the access file and the pairing record. */
  directory: string;
  /** Private folder with one certificate folder for each Handshake name. */
  redirects: string;
  /** The built Wizard of the installed release. */
  dist: string;
  frontPort: number;
  innerPort: number;
}

interface Choice { hns: string | null; ens: string | null }

export async function readNamesConfiguration(path: string) {
  const cfg = await readPrivateJSON<HostNamesConfiguration>(path);
  assert(cfg.schema === "pirate.web2-host-names/1" && Array.isArray(cfg.offer) &&
    (cfg.member ? cfg.offer.length === 0 && !cfg.upgrade : cfg.offer.length > 0) &&
    cfg.offer.every((kind) => kind === "hns" || kind === "ens"), "host_names_configuration_invalid");
  await privateDirectory(cfg.directory);
  await privateDirectory(cfg.redirects);
  return cfg;
}

export async function createHostNames(cfg: HostNamesConfiguration, readEns: typeof hostEnsName = hostEnsName) {
  const member = cfg.member;
  const freshPrimary = cfg.freshPrimary === true && !cfg.upgrade;
  if (member) assert(!cfg.upgrade && !cfg.offer.length && member.installationId === cfg.installationId &&
    member.canonicalOrigin === "https://" + cfg.hostname && member.phone.ipv4 === cfg.serverIpv4, "host_names_configuration_invalid");
  let selected: ReturnType<typeof selectMember> | undefined;
  const offered = (kind: HostNameKind) => cfg.offer.includes(kind);
  let choice: Choice = { hns: null, ens: null }, records: HostNamesView["records"] = [];
  let state: HostNamesView["state"] = "choose", busy = false;
  let finished!: () => void;
  const done = new Promise<void>((resolve) => { finished = resolve; });

  const recordsFor = async (name: string | null) =>
    name ? handshakeRecords(await hostRedirect(cfg.redirects, name), cfg.serverIpv4).records : [];

  // Names from an earlier visit are shown again. Only the owner can end the page.
  const earlier = await readPrivateJSON<Choice & { hostname: string }>(join(cfg.directory, NAMES_FILE)).catch(() => null);
  if (!member && earlier?.hostname === cfg.hostname) {
    const hns = offered("hns") && typeof earlier.hns === "string" ? normalizeHandshakeName(earlier.hns) : null;
    const ens = offered("ens") && typeof earlier.ens === "string" ? normalizePlainEnsName(earlier.ens) : null;
    choice = { hns, ens };
  }

  const snapshot = (): HostNamesView => ({
    schema: "pirate.web2-host-names-view/1", state, hostname: cfg.hostname, offer: [...cfg.offer], ...choice,
    records: structuredClone(records), portsClosed: choice.hns !== null && cfg.portsClosed,
    ...(cfg.upgrade ? { upgrade: true } : {}),
    ...(member && { member: { native: "https://" + member.ens, gateway: "https://" + member.ens + ".limo",
      ipv4: member.phone.ipv4, version: member.version, communityId: member.expectedCommunityId,
      origins: selected?.phone.origins.slice() ?? [], ...(selected && { digest: canonicalDigest(selected) }) } }),
  });

  function spelled(kind: HostNameKind, value: unknown): string | null {
    if (value === null) return null;
    const code = kind === "hns" ? "host_names_hns_invalid" : "host_names_ens_invalid";
    insist(typeof value === "string" && offered(kind), code, 400);
    if (kind === "hns") {
      const name = normalizeHandshakeName(value);
      insist(name && name !== cfg.hostname, code, 400);
      return name;
    }
    const name = normalizePlainEnsName(value);
    insist(name && (!freshPrimary || name !== cfg.hostname), code, 400);
    try { insist(canonicalEnsName(name) === name, code, 400); }
    catch { throw new CommunityError(code, 400); }
    return name;
  }

  /** Setup can keep a key that exists, but only an administrator can name it. An
   * upgrade cannot keep one. */
  async function requireFreeEns(ensName: string) {
    const found = await readEns({ installationId: cfg.installationId, ensName });
    insist(found.state !== "rpc_unavailable", "host_names_ens_unread", 503);
    insist(found.state === "ready", cfg.upgrade ? "host_names_ens_content_in_use" : "host_names_ens_key_in_use", 409);
  }

  async function exclusively(work: () => Promise<void>) {
    insist(!busy, "host_names_busy", 409);
    insist(state !== "done", "host_names_done", 409);
    busy = true;
    try { await work(); return snapshot(); } finally { busy = false; }
  }

  return {
    done,
    snapshot,
    save: (value: unknown) => exclusively(async () => {
      const body = object(value);
      if (member) {
        exact(body, ["origins"]);
        selected = selectMember(member, body.origins);
        state = "saved";
        return;
      }
      exact(body, ["hns", "ens"]);
      const next: Choice = { hns: spelled("hns", body.hns), ens: spelled("ens", body.ens) };
      if (next.ens && !freshPrimary) await requireFreeEns(next.ens);
      const made = await recordsFor(next.hns);
      await replacePrivateFile(cfg.directory, NAMES_FILE, JSON.stringify({ schema: SAVED, hostname: cfg.hostname, ...next }) + "\n");
      choice = next;
      records = made;
      state = "saved";
    }),
    finish: (value: unknown) => exclusively(async () => {
      const body = object(value);
      // Another tab may have changed the selection since this one was shown.
      if (member) {
        exact(body, ["digest"]);
        insist(state === "saved" && selected && body.digest === canonicalDigest(selected), "host_names_changed", 409);
      } else {
        exact(body, ["hns", "ens"]);
        insist(state === "saved" && body.hns === choice.hns && body.ens === choice.ens, "host_names_changed", 409);
      }
      state = "done";
      finished();
    }),
  };
}

export async function serveHostNames(cfg: HostNamesConfiguration, options: { readEns?: typeof hostEnsName; clock?: PairedOperatorClock } = {}) {
  const names = await createHostNames(cfg, options.readEns);
  const page = await servePairedPage({
    installationId: cfg.installationId, setup: "web2-names", directory: cfg.directory, dist: cfg.dist,
    frontPort: cfg.frontPort, innerPort: cfg.innerPort, ssh: cfg.ssh, clock: options.clock,
    integrations: (authorizeNames) => ({ names, authorizeNames }),
  });
  return { ...page, done: names.done, snapshot: names.snapshot };
}
