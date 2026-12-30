import { createHash } from "node:crypto";
import { profileDigest } from "./profile-canonical.ts";
import type { installationPlanCommitmentTypedData } from "../../packages/community/web2-installation-commitment.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

// The release approver runs a pinned copy of this file and profile-canonical.ts
// without node_modules. Keep every other import type-only.

type Policy = Web2RuntimeBindingPolicy;

export interface UpgradeRow {
  label: string;
  text: string;
}

/** What the owner reads and signs. The page adds no meaning of its own. */
export interface Web2UpgradeApprovalView {
  schema: "pirate.web2-upgrade-approval-view/1";
  planDigest: string;
  state: "review" | "approved" | "expired";
  address: string;
  /** Lines written by whoever made the release, or null if it has none. */
  note: string[] | null;
  /** A Docker client change is its own maintenance step, never part of a release. */
  kind: "release" | "docker";
  changes: UpgradeRow[];
  unchanged: string[];
  during: string[];
  /** Who approved the release for this server, or the shipped release whose digest
   * the owner compares with the one they were given. Exactly one of the two. */
  reviewer?: { releaseId: string; keySha256: string };
  release?: { version: string; digest: string };
  /** The last moment to begin. A release approver's deadline is as signed. */
  approveBeforeMs: number;
  details: UpgradeRow[];
  signing: {
    origin: string;
    controller: string;
    requestDigest: string;
    data: ReturnType<typeof installationPlanCommitmentTypedData>;
  };
}

export interface UpgradeDescription {
  kind: "release" | "docker";
  changes: UpgradeRow[];
  unchanged: string[];
  /** Technical differences. They must be shown too. */
  details: UpgradeRow[];
}

/** `message` and `code` are the refusal. `cause.path` names the setting. */
class UpgradeRefusal extends Error {
  readonly code: string;
  readonly status = 409;
  constructor(code: string, path?: string) {
    super(code, path === undefined ? undefined : { cause: { path } });
    this.code = code;
  }
}
const refuse = (code: string, path?: string): never => { throw new UpgradeRefusal("web2_upgrade_approval_" + code, path); };
const unexplained = (path: string): never => refuse("unexplained_change", path);

const same = (a: unknown, b: unknown) =>
  a === undefined || b === undefined ? a === b : profileDigest({ value: a }) === profileDigest({ value: b });
const changedKeys = (a: object, b: object) => {
  const before = a as Record<string, unknown>, after = b as Record<string, unknown>;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !same(before[key], after[key]));
};
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const short = (hex: string) => hex.replace(/^(sha256:|0x)/, "").slice(0, 12);
const date = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const unique = (rows: readonly unknown[]) => new Set(rows.map((row) => profileDigest({ value: row }))).size === rows.length;

const EMPTY_LIST = Symbol("an empty list"), EMPTY_RECORD = Symbol("an empty record");

/** One value in words. Text that could display as something else is refused. */
/** Each raised amount beside the signed one in the practice record. */
const SPEECH: Record<string, ["speechDailyUnits" | "speechMemberDailyUnits" | "speechGuestDailyUnits",
  "dailyUnits" | "perAccountDailyUnits" | "telegramTrialUnits", string]> = {
  speechDailyUnits: ["speechDailyUnits", "dailyUnits", "Speech allowance: units per day"],
  speechMemberDailyUnits: ["speechMemberDailyUnits", "perAccountDailyUnits", "Speech allowance: units per account per day"],
  speechGuestDailyUnits: ["speechGuestDailyUnits", "telegramTrialUnits", "Speech allowance: units for Telegram trials"],
};

function words(value: unknown, path: string): string {
  if (value === undefined) return "none";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "symbol") return value.description!;
  const text = String(value);
  if (/[\p{Cf}\ufffd]/u.test(text)) return unexplained(path);
  if (text.length > 200 || /\p{Cc}/u.test(text))
    return `text of ${count(text.length, "character")}, digest ${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
  return text || "empty text";
}

function leaves(value: unknown, path = "", into = new Map<string, unknown>()) {
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    // A mark of its own, so that no text can equal it.
    if (!entries.length) into.set(path, Array.isArray(value) ? EMPTY_LIST : EMPTY_RECORD);
    for (const [key, item] of entries) leaves(item, path ? `${path}.${key}` : key, into);
  } else if (value !== undefined) into.set(path, value);
  return into;
}

/** Setting, its name for people, and whether it belongs in the main list. */
type Names = ReadonlyArray<readonly [path: RegExp, label: string, main?: "main"]>;

const LIVE: Names = [
  [/^enabled$/, "Live", "main"],
  [/^hostWallet$/, "Live host account", "main"],
  [/^swarmNodeUrl$/, "Live storage service", "main"],
  [/^swarmGatewayUrl$/, "Live playback service", "main"],
  [/^postageBatchId$/, "Live storage payment batch", "main"],
  [/^paidOwner$/, "Account that pays for Live", "main"],
  [/^gnosisRpcUrls\.\d+$/, "Network service for Live payments", "main"],
  [/^feedKeyFile$/, "File with the Live feed key"],
  [/^nodeAuthTokenFile$/, "File with the Live storage password"],
  [/^schema$/, "Live record format"],
];

const PRACTICE: Names = [
  [/^learning\.study$/, "Study", "main"],
  [/^learning\.karaoke$/, "Karaoke", "main"],
  [/^learning\.contract$/, "Learning results contract", "main"],
  [/^learning\.karaokeOperator\.address$/, "Account that signs Study and Karaoke results", "main"],
  [/^learning\.karaokeOperator\.issuerAddress$/, "Study and Karaoke issuer account", "main"],
  [/^learning\.karaokeOperator\.communityAddress$/, "Karaoke community account", "main"],
  [/^learning\.karaokeOperator\.paymentToken$/, "Karaoke payment token", "main"],
  [/^learning\.karaokeOperator\.paymentsContract$/, "Karaoke payments contract", "main"],
  [/^learning\.karaokeOperator\.rpcUrl$/, "Karaoke network service", "main"],
  [/^learning\.karaokeOperator\.realtimeSpeechUrl$/, "Karaoke speech service", "main"],
  [/^learning\.karaokeOperator\.origin$/, "Karaoke address", "main"],
  [/^learning\.karaokeOperator\.(paymentChainId|signatureChainId)$/, "Karaoke network number"],
  [/^learning\.karaokeOperator\.(quoteValidFrom|quoteValidUntil|cutoff|initialNow)$/, "Karaoke time limit"],
  [/^learning\.karaokeOperator\.(signerKeyFile|operatorKeyFile)$/, "Karaoke key file"],
  [/^learning\.karaokeOperator\.(service|module|role|stateRoot)$/, "Karaoke service"],
  [/^learning\.speechAdmission\.dailyUnits$/, "Speech allowance: units per day", "main"],
  [/^learning\.speechAdmission\.perAccountDailyUnits$/, "Speech allowance: units per account per day", "main"],
  [/^learning\.speechAdmission\.websiteStudyReservedUnits$/, "Speech allowance: units kept for Study on the website", "main"],
  [/^learning\.speechAdmission\.telegramTrialUnits$/, "Speech allowance: units for Telegram trials", "main"],
  [/^learning\.speechAdmission\.keyGeneration$/, "Speech allowance: key number", "main"],
  [/^learning\.speechBudget\.(service|className)$/, "Speech allowance counter"],
  [/^learning\.releaseHash$/, "Learning results release"],
  [/^dance\.source\.pin\.(directory|learningRecords|posts)$/, "Dance contract", "main"],
  [/^dance\.source\.(capturePolicy|domain\.verifier)$/, "Dance contract", "main"],
  [/^dance\.rendererUpstreamUrl$/, "Dance scoring address", "main"],
  [/^dance\.renderer(Service|Module|Role|StateRoot)$/, "Dance scoring service"],
  [/^dance\.publisherKeyFile$/, "Dance key file"],
  [/^dance\.policy\.(consent|reviewerConsent)\.(version|termsHash|publicityPolicyHash|text|admission)$/, "Dance consent terms"],
  [/^dance\.policy\.(version|configurationRevision|rulesEpoch|mediaEpoch|captureTtlMs|rulesDocument|rubricText|mediaPolicyDocument)$/, "Dance rules"],
  [/^dance\.source\.(schema|sourceHash|capturePolicyRuntimeHash|domain\.(chainId|communityId))$/, "Dance source record"],
  [/^dance\.source\.pin\.(directoryRuntimeHash|learningRecordsRuntimeHash|postsRuntimeHash|executionRule|deploymentBlock|runtimeCodeHash)$/, "Dance source record"],
  [/^rewards\.profile\.mode$/, "Rewards mode", "main"],
  [/^rewards\.profile\.token$/, "Rewards token", "main"],
  [/^rewards\.profile\.operatorWallet$/, "Account that runs Rewards", "main"],
  [/^rewards\.profile\.payoutWallet$/, "Account that pays prizes", "main"],
  [/^rewards\.profile\.drawingWallet$/, "Account that sends draws", "main"],
  [/^rewards\.profile\.ticketWallet$/, "Account that holds tickets", "main"],
  [/^rewards\.profile\.rpcUrl$/, "Rewards network service", "main"],
  [/^rewards\.profile\.quicknet\.prizeAtomic$/, "Prize, in the token’s smallest unit", "main"],
  [/^rewards\.profile\.quicknet\.(numerator|denominator)$/, "Prize odds", "main"],
  [/^rewards\.simulatedPrizeUsdcAtomic$/, "Simulated prize, in the token’s smallest unit", "main"],
  [/^rewards\.(simulatedVeryBridgeUrl|simulatedVeryVerifierUrl)$/, "Simulated palm scan service", "main"],
  [/^rewards\.megapotRpcUrl$/, "Ticket network service", "main"],
  [/^rewards\.drawingKeyFile$/, "Rewards draw key file"],
  [/^rewards\.profile\.quicknet\.(delayMs|sealMarginMs|verifierCodeHash)$/, "Rewards draw rule"],
  [/^rewards\.profile\.(schema|programId|chainId|decimals|veryAppId|resultSourceHash)$/, "Rewards program"],
  [/^rewards\.profile\.rehearsalHistory$/, "Past Rewards rehearsals"],
  [/^rewards\.profile\.rehearsal(History\.\d+)?\.(schema|offerId|prizeUsdcAtomic)$/, "Rewards rehearsal"],
  [/^schema$/, "Practice record format"],
];

/** Every changed value by name. A value without a name here is refused. */
function settings(root: string, names: Names, prior: unknown, next: unknown) {
  const before = leaves(prior), after = leaves(next);
  const main: UpgradeRow[] = [], details: UpgradeRow[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) === after.get(path)) continue;
    const rule = names.find(([pattern]) => pattern.test(path));
    if (!rule) return unexplained(`${root}.${path}`);
    const [pattern, name, place] = rule;
    // One name can cover several settings, so say which one this is.
    const label = /[|+]|\\d/.test(pattern.source) ? `${name} (${path.split(".").slice(-2).join(".")})` : name;
    const from = words(before.get(path), path), to = words(after.get(path), path);
    // Two values that differ must also read differently.
    if (from === to) return unexplained(`${root}.${path}`);
    (place ? main : details).push({ label, text: `${from} → ${to}` });
  }
  return { main, details };
}

/** The signed record from web2-docker-transition.ts, checked field by field. */
function dockerChange(prior: Policy, next: Policy) {
  const change = (next.target as { dockerBinaryTransition?: unknown }).dockerBinaryTransition;
  if (change === undefined && prior.target.dockerSha256 === next.target.dockerSha256) return false;
  const expected = {
    schema: "pirate.web2-docker-binary-transition/1",
    installationId: prior.installationId,
    priorGeneration: prior.generation,
    targetGeneration: prior.generation + 1,
    priorPolicyBodyDigest: profileDigest(prior),
    releaseArtifactDigest: next.bootstrapArtifactDigest,
    docker: prior.target.docker,
    priorSha256: prior.target.dockerSha256,
    successorSha256: next.target.dockerSha256,
  };
  if (prior.target.dockerSha256 === next.target.dockerSha256 || !same(change, expected)) refuse("docker_change_invalid");
  return true;
}

/** One-attempt Live give-up record on target, checked field by field without extra imports. */
function giveUpLiveChange(prior: Policy, next: Policy) {
  const value = next.target.giveUpLive;
  if (value === undefined) return undefined;
  if (!prior.live?.enabled || typeof value !== "object" || value === null || Array.isArray(value))
    return unexplained("target.giveUpLive");
  const row = value as unknown as Record<string, unknown>;
  const expectedKeys = [
    "schema", "id", "code", "paid", "state", "replayUntil", "storageFundingUntil",
    "paymentState", "consequences", "consequenceSha256", "approvalNonce",
    ...(Object.hasOwn(row, "activeUpload") ? ["activeUpload"] : []),
  ];
  const keys = Object.keys(row);
  if (keys.length !== expectedKeys.length || !expectedKeys.every((key) => Object.hasOwn(row, key)))
    return unexplained("target.giveUpLive");
  const priorPaid = Object.hasOwn(prior.live, "paidOwner");
  const validCode = row.code === "web2_live_paid_capture_active" ||
    row.code === "web2_live_paid_replay_unsettled" || row.code === "web2_live_capture_active";
  const validState = row.state === "preparing" || row.state === "live" || row.state === "ended";
  const validPayment = row.paymentState === "none" || row.paymentState === "releasable" ||
    row.paymentState === "spent" || row.paymentState === "unknown";
  if (
    row.schema !== "pirate.web2-live-give-up/1" ||
    typeof row.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.id) ||
    !validCode ||
    typeof row.paid !== "boolean" || row.paid !== (row.code !== "web2_live_capture_active") || row.paid !== priorPaid ||
    !validState ||
    !(row.replayUntil === null || (typeof row.replayUntil === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(row.replayUntil))) ||
    row.storageFundingUntil !== null ||
    !validPayment ||
    (!row.paid && row.paymentState !== "none") ||
    (row.activeUpload !== undefined && typeof row.activeUpload !== "boolean") ||
    !Array.isArray(row.consequences) || row.consequences.length === 0 || row.consequences.length > 8 ||
    !row.consequences.every((line) => typeof line === "string" && line.length > 0 && line.length <= 400 && !/[\p{Cc}\p{Cf}\ufffd]/u.test(line)) ||
    !row.consequences.some((line) => (line as string).includes(row.id as string)) ||
    typeof row.consequenceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(row.consequenceSha256) ||
    typeof row.approvalNonce !== "string" || !/^[0-9a-f]{64}$/.test(row.approvalNonce) ||
    row.approvalNonce === prior.target.giveUpLive?.approvalNonce
  ) return unexplained("target.giveUpLive");
  const digest = profileDigest({
    id: row.id,
    code: row.code,
    paid: row.paid,
    state: row.state,
    replayUntil: row.replayUntil,
    storageFundingUntil: row.storageFundingUntil,
    paymentState: row.paymentState,
    ...(row.activeUpload !== undefined ? { activeUpload: row.activeUpload } : {}),
    consequences: row.consequences,
  });
  if (row.consequenceSha256 !== digest) return unexplained("target.giveUpLive");
  return value;
}

/** The background clock may only go from 300 to 60 seconds, under its record. */
function clockChange(prior: Policy, next: Policy) {
  const before = prior.graph.maintenanceConfiguration, after = next.graph.maintenanceConfiguration;
  const change = next.target.maintenanceTransition;
  if (change === undefined && same(before, after)) return undefined;
  const clock = before as Record<string, unknown>;
  const successor = { ...clock, intervalSeconds: 60 };
  const known = ["version", "scope", "name", "intervalSeconds", "retryDelaySeconds", "leaseMs"];
  if (clock.intervalSeconds !== 300 || Object.keys(clock).length !== known.length || !known.every((key) => Object.hasOwn(clock, key)) ||
    !same(after, successor) || !same(change, {
      schema: "pirate.web2-maintenance-transition/1",
      installationId: prior.installationId,
      priorGeneration: prior.generation,
      targetGeneration: prior.generation + 1,
      schedulerRoot: prior.graph.stateRoots.scheduler,
      priorPolicyBodyDigest: profileDigest(prior),
      prior: clock,
      successor,
    })) return unexplained("graph.maintenanceConfiguration");
  return `They run every 60 seconds instead of every 300. A failed run is still tried again after ${words(clock.retryDelaySeconds, "retryDelaySeconds")} seconds, ` +
    `and a run may still take up to ${Number(clock.leaseMs) / 1000} seconds.`;
}

/** What the new release adds to the database, from the two plans that the
 * signed releases list. No summary written by a tool is used. */
function databaseChange(prior: Uint8Array, next: Uint8Array, priorRelease: Web2BootstrapRelease, nextRelease: Web2BootstrapRelease) {
  type Entry = { name: string; sha256: string };
  const read = (bytes: Uint8Array, release: Web2BootstrapRelease) => {
    if (createHash("sha256").update(bytes).digest("hex") !== release.files["migration-plan.json"]) refuse("database_plan_mismatch");
    const plan = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as
      { schema?: unknown; migrations?: Entry[]; web2Schema?: { overlays?: Entry[] } };
    const { migrations, web2Schema } = plan;
    if (plan.schema !== "pirate.linux-migration-plan/1" || !Array.isArray(migrations) || !Array.isArray(web2Schema?.overlays))
      return refuse("database_plan_mismatch");
    const pick = (rows: Entry[]) => rows.map(({ name, sha256 }) => ({ name, sha256 }));
    return { migrations: pick(migrations), overlays: pick(web2Schema.overlays), rest: { ...plan, migrations: 0, web2Schema: { ...web2Schema, overlays: 0 }, releaseSha256: 0 } };
  };
  const before = read(prior, priorRelease), after = read(next, nextRelease);
  if (!same(before.migrations, after.migrations.slice(0, before.migrations.length)) || !same(before.rest, after.rest))
    return unexplained("migration-plan.json");
  const added = after.migrations.slice(before.migrations.length).map((row) => row.name);
  const names = [...new Set([...before.overlays, ...after.overlays].map((row) => row.name))];
  const pick = (rows: Entry[], name: string) => rows.filter((row) => row.name === name);
  const setup = names.filter((name) => !same(pick(before.overlays, name), pick(after.overlays, name)));
  if (!setup.length && !same(before.overlays, after.overlays)) return unexplained("migration-plan.json");
  return [
    ...(added.length ? [`${count(added.length, "addition")}: ${added.map((name) => words(name, "migrations")).join(", ")}`] : []),
    ...(setup.length ? [`${count(setup.length, "changed setup file")}: ${setup.map((name) => words(name, "web2Schema")).join(", ")}`] : []),
  ];
}

function mirrors(policy: Policy): string[] {
  const rows = policy.graph.applicationBindings.filter((row) => row.name === "COMMUNITY_MIRRORS_JSON");
  if (!rows.length) return [];
  let value: unknown;
  try { value = JSON.parse(rows[0]!.text!); } catch { return unexplained("graph.applicationBindings"); }
  if (rows.length !== 1 || !Array.isArray(value) || !value.every((row) => typeof row === "string"))
    return unexplained("graph.applicationBindings");
  return value;
}

/** Compares the installed policy and release with the ones to approve. The
 * owner's page and the release approver both use this one function. Every
 * difference must match a rule here. An unknown one is refused, so neither can
 * stay silent about a change. It checks no signature. */
export function describeUpgrade(input: {
  prior: Policy;
  next: Policy;
  priorRelease: Web2BootstrapRelease;
  nextRelease: Web2BootstrapRelease;
  /** Exact bytes of migration-plan.json from each release. */
  priorMigrationPlan: Uint8Array;
  nextMigrationPlan: Uint8Array;
  /** The ENS name in the admission whose digest the new policy names. */
  ensName?: string;
}): UpgradeDescription {
  const { prior, next, priorRelease, nextRelease } = input;
  if (next.generation !== prior.generation + 1) refuse("generation_invalid");
  for (const [policy, release] of [[prior, priorRelease], [next, nextRelease]] as const) {
    if (release.artifactDigest !== "0x" + profileDigest(release.files) || release.sourceDigest !== "0x" + profileDigest(release.sourceHashes) ||
      policy.bootstrapArtifactDigest !== release.artifactDigest || policy.bootstrapSourceDigest !== release.sourceDigest)
      refuse("release_record_invalid");
    if (policy.graph.releaseRoot !== release.root) unexplained("graph.releaseRoot");
  }
  if (next.graph.schemaPath !== nextRelease.root + "/workerd.capnp") unexplained("graph.schemaPath");
  if (next.graph.migrationPlanFile !== nextRelease.root + "/migration-plan.json") unexplained("graph.migrationPlanFile");
  for (const key of changedKeys(priorRelease, nextRelease)) {
    if (["sourceHead", "sourceTree", "imageId", "artifactDigest", "sourceDigest", "files", "sourceHashes", "root"].includes(key)) continue;
    if (key === "sourceRoot" && nextRelease.sourceRoot === nextRelease.root + "/source") continue;
    if (key === "execution" && changedKeys(priorRelease.execution, nextRelease.execution).every((field) => field === "nodeSha256") &&
      nextRelease.execution.nodeSha256 === nextRelease.files[nextRelease.execution.node]) continue;
    unexplained("release." + key);
  }

  const extra: UpgradeRow[] = [], details: UpgradeRow[] = [];
  const add = (label: string, text: string) => { extra.push({ label, text }); };
  let live = false;
  const page = next.target.ensPageChange;
  const changingPage = !!page && page.generation === next.generation;
  if (changingPage) {
    const { from, to, action, keepPublished } = page;
    const listed = mirrors(prior);
    if ((keepPublished && (action !== "previous" || page.publicationPin !== prior.target.ensPageChange?.publicationPin)) ||
      page.priorPolicyDigest !== profileDigest(prior) || from.sha256 !== prior.ensMirrorAdmissionSha256 ||
      to.sha256 !== next.ensMirrorAdmissionSha256 || from.sha256 === to.sha256 || from.rootCid === to.rootCid ||
      !listed.includes(from.rootCid) || (action === "previous"
        ? !same(prior.target.ensPageChange?.from, to) || !listed.includes(to.rootCid) || !same(listed, mirrors(next))
        : action !== "replace" || listed.includes(to.rootCid) || to.sourceCommit !== nextRelease.sourceHead ||
          !same([...listed, to.rootCid], mirrors(next)))) unexplained("target.ensPageChange");
    add("ENS page", keepPublished
      ? `Keep the published page for ${words(page.ens, "ens")} and cancel the waiting update. No Publish is needed.`
      : `Prepare the ${action === "previous" ? "previous" : "new"} page for ${words(page.ens, "ens")}. The current page keeps renewing until you choose Publish.`);
    if (next.ingress.phone) add("Phones", `The page keeps its key and address, ${words(next.ingress.phone.ipv4, "ingress.phone")}.`);
    details.push({ label: "IPNS", text: words(page.ipns, "ipns") });
    for (const [label, record] of [[keepPublished ? "Waiting" : "Current", from], [keepPublished ? "Published" : "Proposed", to]] as const)
      for (const [field, value] of [["root", record.rootCid], ["admission SHA-256", record.sha256],
        ["commit", record.sourceCommit], ["archive SHA-256", record.carSha256], ["manifest SHA-256", record.releaseManifestSha256]] as const)
        details.push({ label: label + " " + field, text: words(value, "ensPageChange") });
  }

  for (const key of changedKeys(prior, next)) {
    if (["generation", "bootstrapArtifactDigest", "bootstrapSourceDigest", "graph", "target"].includes(key)) continue;
    if (key === "issuedAt") details.push({ label: "Valid from", text: `${date(prior.issuedAt)} → ${date(next.issuedAt)}` });
    else if (key === "expiresAt") add("Runs until", `${date(prior.expiresAt)} → ${date(next.expiresAt)}`);
    else if (key === "live" && next.live?.enabled) {
      const rows = settings("live", LIVE, prior.live, next.live);
      extra.push(...rows.main);
      details.push(...rows.details);
      live = true;
    } else if (key === "liveClient" && prior.liveClient && next.liveClient &&
      changedKeys(prior.liveClient, next.liveClient).every((field) => field === "shipmentSha256")) {
      add("Live storage program", `It is installed again from the new version: ${short(prior.liveClient.shipmentSha256 ?? "none")} → ${short(next.liveClient.shipmentSha256 ?? "none")}`);
      live = true;
    } else if (key === "privatePractice" && next.privatePractice) {
      const rows = settings("privatePractice", PRACTICE, prior.privatePractice, next.privatePractice);
      extra.push(...rows.main);
      details.push(...rows.details);
      if (!rows.main.length) add("Practice", `${count(rows.details.length, "technical setting")} changed, listed under Details.`);
    } else if (Object.hasOwn(SPEECH, key)) {
      // Without the field, the amount in the practice record counts, and never less.
      const [name, field, label] = SPEECH[key]!;
      const total = (policy: Policy) => {
        const signed = (policy.privatePractice ?? policy.privatePracticeTemplate)?.learning?.speechAdmission[field],
          units = policy[name] ?? signed;
        if (signed === undefined || !Number.isSafeInteger(units) || units! < signed) throw new UpgradeRefusal("web2_speech_units_invalid");
        return units;
      };
      add(label, `${words(total(prior), key)} → ${words(total(next), key)}`);
    } else if (key === "telegram" && !prior.telegram?.enabled && same(next.telegram, {
      schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed", stateRoot: next.target.stateRoot + "/data/telegram",
    })) {
      // Only this exact addition. The owner connects a bot later, in the Wizard.
      add("Telegram", "Turns on the Telegram bot");
      details.push({ label: "Telegram data folder", text: words(next.target.stateRoot + "/data/telegram", "telegram.stateRoot") });
    } else if (key === "ingress" && !prior.ingress.hnsRedirect && next.ingress.hnsRedirect &&
      changedKeys(prior.ingress, next.ingress).every((field) => field === "hnsRedirect")) {
      const { hnsHostname, tlsCertSha256 } = next.ingress.hnsRedirect;
      add("Handshake name", `Adds ${words(hnsHostname, "ingress.hnsRedirect")}. It sends visitors to ${new URL(prior.origin).host}.`);
      details.push({ label: "Handshake certificate", text: words(tlsCertSha256, "ingress.hnsRedirect") });
    } else if (key === "ensMirrorAdmissionSha256" && changingPage) {
      continue;
    } else if (key === "ensMirrorAdmissionSha256" && prior.ensMirrorAdmissionSha256 === undefined && input.ensName !== undefined) {
      // The policy names only the digest, so the caller reads the name from that file.
      add("ENS name", `Adds ${words(input.ensName, key)}. Publish it from Status after the upgrade.`);
      details.push({ label: "ENS page record", text: words(next.ensMirrorAdmissionSha256, key) });
    } else unexplained(key);
  }

  const clock = clockChange(prior, next);
  if (clock) add("Background tasks", clock);
  for (const key of changedKeys(prior.graph, next.graph)) {
    if (["releaseRoot", "schemaPath", "migrationPlanFile", "maintenanceConfiguration"].includes(key)) continue;
    if (key === "allowedOrigins" && live && next.live?.enabled) {
      // Turning on Live adds the origin of its storage service and no other.
      const origin = new URL(next.live.swarmNodeUrl).origin;
      if (!same(next.graph.allowedOrigins, [...prior.graph.allowedOrigins, origin])) unexplained("graph.allowedOrigins");
      add("New connection", words(origin, "graph.allowedOrigins"));
    } else if (key === "applicationBindings") {
      const rest = (policy: Policy) => policy.graph.applicationBindings.filter((row) => row.name !== "COMMUNITY_MIRRORS_JSON");
      if (!same(rest(prior), rest(next))) unexplained("graph.applicationBindings");
      const list = (rows: string[]) => rows.map((row) => words(row, "graph.applicationBindings")).join(", ") || "none";
      const before = mirrors(prior), after = mirrors(next);
      if (!same(before, after)) add("Mirrors", `${list(before)} → ${list(after)}`);
    } else if (key === "stateRoots") {
      for (const name of changedKeys(prior.graph.stateRoots, next.graph.stateRoots).sort()) {
        if (Object.hasOwn(prior.graph.stateRoots, name)) unexplained("graph.stateRoots");
        add("New data folder", `${words(name, "graph.stateRoots")}: ${words(next.graph.stateRoots[name], "graph.stateRoots")}`);
      }
    } else unexplained("graph." + key);
  }

  const docker = dockerChange(prior, next);
  const giveUp = giveUpLiveChange(prior, next);
  if (giveUp) {
    add("Live given up", `${giveUp.id} — ${giveUp.consequences[0]}`);
    if (giveUp.consequences.length > 1) {
      add("Live consequences", giveUp.consequences.slice(1).join(" "));
    }
    details.push({ label: "Live given up", text: giveUp.id });
    details.push({ label: "Live consequence digest", text: giveUp.consequenceSha256 });
    details.push({ label: "Live approval attempt", text: giveUp.approvalNonce });
  }
  for (const key of changedKeys(prior.target, next.target)) {
    // Checked above. A record used by an earlier upgrade is dropped by the next.
    if (["containers", "dockerSha256", "dockerBinaryTransition", "maintenanceTransition", "giveUpLive"].includes(key)) continue;
    if (key === "ensPageChange" && changingPage) continue;
    if (key === "livePolicyDigest" && next.live?.enabled && next.target.livePolicyDigest === profileDigest(next.live))
      details.push({ label: "Live settings digest", text: next.target.livePolicyDigest });
    else unexplained("target." + key);
  }
  const containers = prior.target.containers;
  if (containers.length !== next.target.containers.length || new Set(next.target.containers.map((row) => row.key)).size !== containers.length)
    unexplained("target.containers");
  for (const before of containers) {
    const after = next.target.containers.find((row) => row.key === before.key) ?? unexplained("target.containers");
    if (after.imageId !== nextRelease.imageId) refuse("image_mismatch");
    if (new Set(after.roles).size !== after.roles.length) unexplained("target.containers.roles");
    if (!unique(after.mounts) || new Set(after.mounts.map((row) => row.target)).size !== after.mounts.length) unexplained("target.containers.mounts");
    for (const key of changedKeys(before, after)) {
      if (key === "imageId") continue;
      if (key === "name") details.push({ label: "Container", text: `${words(before.name, key)} → ${words(after.name, key)}` });
      else if (key === "configurationDigest")
        details.push({ label: "Container settings digest", text: `${words(before.configurationDigest, key)} → ${words(after.configurationDigest, key)}` });
      else if (key === "argv") {
        const moved = before.argv.map((arg) =>
          arg.startsWith(prior.graph.releaseRoot + "/") ? next.graph.releaseRoot + arg.slice(prior.graph.releaseRoot.length) : arg);
        const line = (args: string[]) => args.map((arg) => words(arg, "target.containers.argv")).map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
        if (!same(moved, after.argv)) add("Start command", `${line(moved)} → ${line(after.argv)}`);
      } else if (key === "roles") {
        if (!before.roles.every((role) => after.roles.includes(role))) unexplained("target.containers.roles");
        for (const role of after.roles) if (!before.roles.includes(role)) add("New service", words(role, "target.containers.roles"));
      } else if (key === "mounts") {
        const has = (rows: readonly unknown[], row: unknown) => rows.some((other) => same(row, other));
        if (!before.mounts.every((row) => has(after.mounts, row))) unexplained("target.containers.mounts");
        for (const row of after.mounts) {
          if (has(before.mounts, row)) continue;
          if (Object.keys(row).length !== 3 || typeof row.source !== "string" || typeof row.target !== "string" || typeof row.readOnly !== "boolean") unexplained("target.containers.mounts");
          add("Folder access", `${words(row.source, "target.containers.mounts")}, seen by the program as ${words(row.target, "target.containers.mounts")}: ${row.readOnly ? "read only" : "read and write"}`);
        }
      } else unexplained("target.containers." + key);
    }
  }

  const database = databaseChange(input.priorMigrationPlan, input.nextMigrationPlan, priorRelease, nextRelease);
  const rebuilt = (["sourceHead", "sourceTree", "imageId", "artifactDigest", "sourceDigest", "files", "sourceHashes"] as const)
    .some((key) => !same(priorRelease[key], nextRelease[key]));
  // A Docker client change is its own operation on the identical release.
  if (docker && (rebuilt || database.length || extra.some((row) => row.label !== "Runs until"))) refuse("docker_with_release");

  const priorFiles = Object.keys(priorRelease.files), nextFiles = Object.keys(nextRelease.files);
  const changed = nextFiles.filter((path) => Object.hasOwn(priorRelease.files, path) && priorRelease.files[path] !== nextRelease.files[path]).length;
  const added = nextFiles.filter((path) => !Object.hasOwn(priorRelease.files, path)).length;
  const removed = priorFiles.filter((path) => !Object.hasOwn(nextRelease.files, path)).length;
  return {
    kind: docker ? "docker" : "release",
    changes: [
      ...(rebuilt
        ? [
            { label: "Version", text: `${short(priorRelease.sourceHead)} → ${short(nextRelease.sourceHead)}` },
            { label: "Program image", text: `${short(priorRelease.imageId)} → ${short(nextRelease.imageId)}` },
            { label: "Files", text: `${changed} changed, ${added} added, ${removed} removed` },
          ]
        : []),
      { label: "Installation", text: `${prior.generation} → ${next.generation}` },
      ...(docker
        ? [{
            label: "Docker",
            text: `The server’s Docker program changes: ${short(prior.target.dockerSha256)} → ${short(next.target.dockerSha256)}. Going back needs the old Docker packages.`,
          }]
        : []),
      ...database.map((text) => ({ label: "Database", text })),
      ...extra,
    ],
    unchanged: [
      `Your address, ${prior.origin}`,
      "Your community and the account that owns it",
      "The folders that hold your posts, songs and members",
      ...(rebuilt ? [] : ["The version, its image and all its files"]),
      ...(database.length ? [] : ["The database structure"]),
      ...(docker ? [] : ["The server’s Docker program"]),
      ...(prior.live?.enabled && !live ? ["Live settings"] : []),
    ],
    details: [{ label: "Release folder", text: `${priorRelease.root} → ${nextRelease.root}` }, ...details],
  };
}
