/** Which files a community copy takes. A file that no line here names is left out
 * and listed in the result, so a new file, or a token under a new name, can never
 * get into a copy unseen. Name each file as exactly as its writer allows. */
import assert from "node:assert/strict";
import { access, constants, lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { phoneKeyFile } from "./phone-address.ts";
import { policyPrimary } from "./shared-ingress.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const HEX = "(0x)?[0-9a-f]+";
const each = (folder: string, names: string) => new RegExp(`^${folder}(${names})$`);

export type CopyRoot = "state" | "keys" | "setup";

/** SQLite databases below the state folder. Their logs belong to them. */
export const DATABASES = [
  /^data\/(db|objects|jobs|scheduler|operator|telegram|readiness|dance-renderer)\/([\w.-]+\/)*[\w.-]+\.sqlite$/,
  /^wizard\/community-pin-journal\/pin-journal\.sqlite$/,
  /^wizard\/web2-configuration-pins\/configuration-pins\.sqlite$/,
];

/** Setup makes these once, for every community. No other server can make them again, and
 * a return stops without them. The policy names the others, such as `publisher.hex`. */
export const NEEDED_KEYS = [...["channel", "media", "speech", "publisher"].map(name => `keys/roles/${name}.bin`), "keys/issuer/issuer-ed25519.pkcs8.der",
  "state/inputs/operator.hex", "state/inputs/live-feed.hex"];

/** Setup and the Wizard write these on every server. A return reads them too. */
export const NEEDED_RECORDS: [record: string, pattern: RegExp][] = [
  ["setup/public/identities.json", /^setup\/public\/identities\.json$/],
  ["setup/public/host-*/provision.json", /^setup\/public\/host-[a-f0-9]{16}\/provision\.json$/],
  ["state/wizard/web2-wizard-original.json", /^state\/wizard\/web2-wizard-original\.json$/],
  ["keys/issuer/issuer-public.json", /^keys\/issuer\/issuer-public\.json$/],
  ["state/inputs/upstream-ca.crt", /^state\/inputs\/upstream-ca\.crt$/],
];

/** Once the owner approved the publishing permission, the key service of a site that setup
 * made gives out its credential only with all three. Without one nobody can post on the
 * site, and none can after a return. The proof is written before the approved inputs. */
export const APPROVED_INPUTS = "state/service/service-secrets/managed-inputs.json";
export const NEEDED_TO_POST = ["keys/roles/service-auth.txt", APPROVED_INPUTS + ".attended-request", APPROVED_INPUTS + ".attended-proof"];
export const AGENT = /^setup\/public\/host-[a-f0-9]{16}\/agent\.json$/;
/** A missing or damaged role cannot establish manual delivery. */
export function postingRole(agent: Buffer, credential: string) {
  try {
    const { keys } = JSON.parse(agent.toString()) as {
      keys?: { ref?: string; attended?: unknown; generation?: number; bytes?: number; path?: string }[];
    };
    if (!Array.isArray(keys)) return;
    const roles = keys.filter(key => key?.ref === "service-auth");
    if (roles.some(role => role.attended)) return "attended";
    const [role] = roles;
    if (roles.length === 1 && role.generation === 1 && role.bytes === 43 && role.path === credential &&
        !Object.hasOwn(role, "attended") && Object.keys(role).length === 4) return "manual";
  } catch { /* No evidence of a manual installation. */ }
}

/** A publishing renewal changed the keys and records of these sites in ways that
 * a return does not follow yet. */
export const RENEWED = /^(wizard\/web2-renewal-[a-z0-9-]+\.json|plans\/web2-renewal-(promotion|cutover)\.json|plans\/renewal-archives\/.+|service\/service-secrets\/managed-inputs\.json\.renewal)$/;

/** Only the public records used to identify an admitted page and its
 * predecessors. Older placements nest one level per return. */
export const PAGE_RECORD = /^(state\/returned\/)*(keys\/ens\/([a-f0-9]{16}\/)?admission\.json|state\/service\/service-secrets\/backend\.json)$|^state\/wizard\/(ens-mirror\/web2-ens-mirror-original|web2-ens-mirror-admission)\.json$/;
export const PAGE_ARCHIVE = /^(state\/returned\/)*keys\/ens\/([a-f0-9]{16}\/page\/car\/)?site\.car$/;

export const FILES: Record<CopyRoot, RegExp[]> = {
  state: [
    /^phone\/address-ed25519\.pkcs8\.der$/,
    /^wizard\/primary-approval(-[1-9][0-9]*)?\.json$/,
    /^wizard\/primary-approval-[1-9][0-9]*\.done$/,
    /^installation-owner\.json$/,
    // The records of a machine that was lost before. A return keeps them here.
    /^returned\/((placed|site|plan)\.json|(state|keys|setup)\/([\w.-]+\/)*[\w.-]+)$/,
    /^data\/readiness\/web2-initialize-receipt\.json$/,
    // Keys that host setup makes once. swarm-auth.txt is a token.
    each("inputs/", "(publisher|operator|live-feed|drawing)\\.hex|readback\\.key|server\\.(key|crt)|upstream-ca\\.crt|probe-plan\\.json"),
    each("plans/", `web2-(original|original-native|launch|start-intent|binding-intent|bound-runtime|upgrade|upgrade-(completed|predecessor-${HEX}|` +
      "staged|bound-runtime|admission|prior-admission|prior-launch)|restore-completed|" +
      "(publishing|private-practice)-activation-(applied|restart)|renewal-(promotion|cutover))\\.json|web2-upgrade-prior-ingress\\.caddyfile"),
    each(`plans/renewal-archives/${HEX}/`, "web2-renewal-promotion\\.json|(previous|successor)/(managed|web2-(signing-[a-z]+|renewal-[a-z0-9-]+))\\.json"),
    each("admission/", "web2-(host-admission|publishing-activation|private-practice-activation)\\.json"),
    each("provision/", `commitment\\.json|provision-receipt-${HEX}\\.json|bee-client-pack\\.json|` +
      "attempts/[\\w-]+/(attempt|(request|start|end|signed)-[a-z-]+)\\.json"),
    each("service/", "web2-(local-installation|runtime-profile)\\.json"),
    each("service/service-secrets/", "backend\\.json|managed-inputs\\.json(\\.attended-(request|proof)|\\.renewal)?"),
    each("wizard/", "web2-(wizard-(original|initialized)|signing-(selection|initialized|accepted|sidecar)|renewal-[a-z0-9-]+|" +
      "activation-(sidecar|transaction)|ens-mirror-admission)\\.json"),
    each("wizard/", "dns-journal/web2-dns-original\\.json|ens-mirror/web2-ens-mirror-original\\.json|telegram-bot/state\\.json"),
  ],
  keys: [
    each("roles/", "(channel|media|speech|publisher)\\.bin|service-auth\\.txt"),
    each("issuer/", "issuer-ed25519\\.pkcs8\\.der|issuer-public\\.json"),
    each("drawing/", "drawing\\.hex"),
    /^(redirect|redirects\/[\w.-]+)\/leaf\.(pem|key)$/,
    each(`ens/${HEX}/`, "(admission|receipt)\\.json|page/car/site\\.car"),
    // Signed by the operator, as host-setup.md describes.
    each("ens/", "admission\\.json|site\\.car"),
    each("names/", "names\\.json"),
    each("agent/handoff/", `web2-(intent|signed|transaction)-${HEX}\\.json`),
    each("signed/", "(bootstrap|binding-policy)\\.json"),
    // One folder for each upgrade.
    each("gen-[\\w-]+/", "(bootstrap|binding-policy|owner-approval|agent)\\.json"),
  ],
  setup: [
    each("public/", `(identities|layout)\\.json|host-${HEX}/(provision|temporary-agent|agent|funding|lifetimes|preflight|application-profile|receipt)\\.json`),
    each("requests/", "services\\.json"),
  ],
};

/** Files and folders that are left out on purpose. A folder is one line in the
 * result. Everything else that is not taken gets the reason "unknown". */
const LEFT_OUT: Record<CopyRoot, [pattern: RegExp, reason: string][]> = {
  state: [
    [/^inputs\/swarm-auth\.txt$/, "token"],
    [/^wizard\/ens-mirror\/filebase-ipns\.token$/, "token"],
    [/^wizard\/telegram-bot\/.*\.secret(\..+)?$/, "token"],
    [/^wizard\/community-(media|speech)-vault$/, "token"],
    [/^copy-work-\d+$/, "a copy that did not finish"],
    [/^maintenance\/(backups|restore-preserved|pirate-web2-inspect-[\w-]+)$/, "older database"],
    [/^data\/\.restore-db-[\w.-]+$/, "older database"],
    [/^(output|docker-config|native|ingress-data|control|pairing|resources|Caddyfile)$/, "made again"],
    [/^wizard\/dance-renderer$/, "made again"],
    [/^inputs\/ingress-ca\.pem$/, "made again"],
    [/^private-playback$/, "made again"],
    [/^plans\/web2-ingress-wait-observation\.json$/, "made again"],
  ],
  keys: [
    [/^agent\/(control|socket)$/, "made again"],
    [/^names\/owner-access\.txt$/, "owner's link"],
  ],
  setup: [
    [/^(attended|upgrades)$/, "work of setup, with the owner's link"],
    [/^(inbox|incoming)$/, "downloaded release"],
    // Both ends are Python's mkdtemp. Setup unpacks its tools into the first and never
    // removes it. The second stays only from a killed setup, and only root can read it.
    [/^tools-[a-z0-9_]{8}$/, "downloaded release"],
    [/^tmp[a-z0-9_]{8}$/, "work of a setup that was stopped"],
    [/^(lock|timing(-parts)?\.jsonl)$/, "made again"],
    [/^public\/host-[0-9a-f]{16}\/private-(live|author)(-units)?\.json$/, "made again"],
    [/^requests\/(identities|layout|ens|compose|names|redirect|credential|recognition|inspect|writer-site)\.json$/, "made again"],
  ],
};
export const leftOutReason = (root: CopyRoot, path: string) => LEFT_OUT[root].find(([pattern]) => pattern.test(path))?.[1];

/** Folders that the installation makes. One of these that cannot be read is a fault, whoever
 * owns it by now: what it holds would be missed without a word. The runtime names the folder
 * of each store after its key in full-native-config.ts, which ends with the site's scope. */
const OURS: Record<CopyRoot, RegExp> = {
  state: /^(data|(admission|inputs|phone|plans|provision|returned|service|wizard)(\/.+)?)$|^data\/(db|objects|jobs|scheduler|operator|telegram|readiness|dance-renderer)$|\/(miniflare-[\w-]+|[\w-]+-[0-9a-f]{64}|blobs)$/,
  keys: /^(agent|drawing|ens|gen-[\w-]+|issuer|names|redirects?|roles|signed)(\/.+)?$/,
  setup: /^(public|requests)(\/.+)?$/,
};
export const NOT_OURS = "not a folder of the site";
/** `lost+found`, which every disk of its own has, or another account's folder that the site
 * cannot open. Nothing of the site is in it, so it stops neither uploads nor a copy. */
export async function notOurs(root: CopyRoot, inside: string, path: string) {
  if (basename(inside) === "lost+found") return true;
  if (OURS[root].test(inside)) return false;
  // If it is gone by now, the caller finds that out as before.
  const owner = await lstat(path).then(row => row.uid, () => undefined);
  if (owner === undefined || owner === process.getuid?.()) return false;
  return access(path, constants.R_OK | constants.X_OK).then(() => false, (error: NodeJS.ErrnoException) => error.code === "EACCES");
}

/** Bytes of all databases with their logs: what a copy lays on the disk. The site can
 * remove a file or a folder meanwhile. `passed` hears of each folder that is not ours. */
export async function databaseBytes(state: string, passed: (folder: string) => void = () => {}) {
  const gone = (error: unknown) => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; };
  let total = 0;
  async function visit(inside: string) {
    for (const entry of await readdir(join(state, inside), { withFileTypes: true }).catch(gone) ?? []) {
      const below = inside + entry.name;
      if (entry.isDirectory()) {
        if (entry.name === "blobs" || leftOutReason("state", below)) continue;
        if (await notOurs("state", below, join(state, below))) passed(join(state, below));
        else await visit(below + "/");
      } else if (entry.isFile() && DATABASES.some(pattern => pattern.test(below.replace(/-wal$/, ""))))
        total += (await lstat(join(state, below)).catch(gone))?.size ?? 0;
    }
  }
  for (const folder of ["data/", "wizard/"]) await visit(folder);
  return total;
}

/** Keys among the policy's secret bindings. Any other binding stays unknown. */
const KEY_BINDINGS = new Set(["COMMUNITY_PUBLISHER_PRIVATE_KEY", "DANCE_PUBLISHER_PRIVATE_KEY", "KARAOKE_SIGNER_PRIVATE_KEY", "PRIVATE_KEY"]);

/** Only the two existing setup layouts travel in a copy. Never follow an
 * absolute path from the old host when checking an opened copy. */
export function primaryFolder(h: HnsRedirectTls, keys?: string) {
  const dir = dirname(h.tlsKeyFile);
  const folder = ["redirect", "redirects/" + h.hnsHostname].find(path => dir.endsWith("/" + path));
  assert(folder && (!keys || dir === join(keys, folder)) &&
    h.tlsKeyFile === join(dir, "leaf.key") && h.tlsCertFile === join(dir, "leaf.pem"),
    "hns_primary_identity_unavailable");
  return folder;
}

/** Files whose path only the signed policy knows: keys to take, and tokens that
 * stay out even under the name of a file that is otherwise taken. */
export function policyFiles(policy: Pick<Web2RuntimeBindingPolicy, "origin" | "graph" | "ingress" | "live" | "telegram" | "pirateNames" | "privatePractice" | "privatePracticeTemplate">) {
  const { graph, live, telegram, pirateNames } = policy, redirect = policy.ingress?.hnsRedirect, primary = policyPrimary(policy);
  const present = (paths: (string | undefined)[]) => [...new Set(paths.filter(path => path !== undefined))];
  const practice = [policy.privatePractice, policy.privatePracticeTemplate];
  const rewards = practice.map(row => row?.rewards).find(row => row?.drawingKeyFile && row.profile.drawingWallet);
  return {
    ...(primary && { primary }),
    // The community can come back without these, so their absence is told and refuses nothing.
    ...(redirect && { handshake: { name: redirect.hnsHostname, key: redirect.tlsKeyFile, certificate: redirect.tlsCertFile } }),
    ...(rewards && { drawing: { key: rewards.drawingKeyFile!, wallet: rewards.profile.drawingWallet! } }),
    keys: present([
      ...(primary && policy.ingress?.phone ? [phoneKeyFile(policy.ingress.dataDirectory)] : []),
      graph.readbackKeyFile, graph.tls?.keyFile, graph.tls?.certificateFile,
      ...(graph.secretBindings ?? []).filter(row => KEY_BINDINGS.has(row.name)).map(row => row.path),
      ...practice.flatMap(row => [row?.learning?.karaokeOperator?.signerKeyFile, row?.learning?.karaokeOperator?.operatorKeyFile,
        row?.dance?.publisherKeyFile, row?.rewards?.drawingKeyFile]),
      ...(live?.enabled ? [live.feedKeyFile] : []),
      ...(pirateNames?.enabled ? [pirateNames.signingKeyFile] : []),
    ]),
    tokens: present([
      ...(live?.enabled ? [live.nodeAuthTokenFile] : []),
      ...(telegram?.enabled ? [
        telegram.speech?.mode === "direct-endpoint" ? telegram.speech.apiKeyFile : undefined,
        ...(telegram.mode === "wizard-managed" ? [] : [telegram.botTokenFile, telegram.webhookSecretFile]),
      ] : []),
    ]),
  };
}
