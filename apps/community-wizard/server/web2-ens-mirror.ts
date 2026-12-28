import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Hex } from "viem";
import { canonicalDigest, verifyRecord, type SignedRecord, type TrustAnchor } from "../../../deploy/linux/installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "../../../deploy/linux/web2-runtime-binding.ts";
import {
  bytes32,
  CommunityError,
  exact,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { holdsPin } from "../../../packages/community/pin-missing.ts";
import { httpsOrigin } from "../../../packages/community/manifest-core.ts";
import {
  checkEnsContent,
  EnsPublishTargetMismatch,
  publishEnsListener,
  readEnsListenerTarget,
  republishEnsListener,
} from "./ens-listener.ts";
import {
  canonicalBareCid,
  canonicalBareIpnsKey,
  canonicalEnsName,
  classifyEnsPublishOutage,
  COMMIT_HEX_RE,
  createOriginMirrorAdmissionVerifier,
  parseCheckedPageReceipt,
  SHA256_HEX_RE,
  validateEnsMirrorConfig,
  type CheckedListenerReceipt,
  type CheckedMemberReceipt,
  type EnsCheckOutcome,
  type EnsListenerProvider,
  type EnsPublishOutageCode,
  type MirrorAdmissionResult,
  type MirrorAdmissionState,
  type MirrorAdmissionVerifier,
  type Web2EnsMirrorConfig,
} from "./web2-ens-mirror-admission.ts";

export {
  canonicalBareCid,
  canonicalBareIpnsKey,
  canonicalEnsName,
  classifyEnsPublishOutage,
  createOriginMirrorAdmissionVerifier,
  mergePreservedMirrors,
  parseCheckedListenerReceipt,
  validateEnsMirrorConfig,
  type CheckedListenerReceipt,
  type EnsCheckOutcome,
  type EnsListenerProvider,
  type EnsPublishOutageCode,
  type MirrorAdmissionResult,
  type MirrorAdmissionState,
  type MirrorAdmissionVerifier,
  type Web2EnsMirrorConfig,
} from "./web2-ens-mirror-admission.ts";

import {
  computeNextRenewalRetrySeconds,
  createEnsMirrorRenewalScheduler,
  IPNS_PUBLISH_TTL_SECONDS,
  IPNS_REFRESH_INTERVAL_SECONDS,
  IPNS_RENEWAL_RETRY_INITIAL_SECONDS,
  IPNS_RENEWAL_RETRY_MAX_SECONDS,
  LEGACY_IPNS_PUBLISH_TTL_SECONDS,
  parseRenewalState,
  type EnsMirrorRenewalSchedulerOptions,
  type EnsMirrorRenewalState,
  type EnsMirrorRenewalTickResult,
} from "./web2-ens-mirror-renewal.ts";

export {
  IPNS_PUBLISH_TTL_SECONDS,
  IPNS_REFRESH_INTERVAL_SECONDS,
  IPNS_RENEWAL_CHECK_INTERVAL_MS,
  IPNS_RENEWAL_MIN_DELAY_MS,
  IPNS_RENEWAL_RETRY_INITIAL_SECONDS,
  IPNS_RENEWAL_RETRY_MAX_SECONDS,
  type EnsMirrorRenewalSchedulerOptions,
  type EnsMirrorRenewalState,
  type EnsMirrorRenewalTickResult,
} from "./web2-ens-mirror-renewal.ts";

export interface Web2EnsMirrorSelection {
  communityId: Hex;
  origin: string;
}

export interface Web2EnsMirrorView {
  state: "idle" | "published";
  ens: string | null;
  ipns: string | null;
  canonicalOrigin: string | null;
  checkedListener: {
    rootCid: string;
    carSha256: string;
    sourceCommit: string;
  } | null;
  published: {
    ipns: string;
    rootCid: string;
    carSha256: string;
    sourceCommit: string;
    publishedAt: number;
    ttlSeconds?: number;
  } | null;
  /** A read can describe the target but never establish a new validity period. */
  trackingTarget?: true;
  canConfirmCurrent?: true;
  /** The owner should look at the name, and the page that it shows is renewed meanwhile. */
  renewalContinues?: true;
  confirmationSourceRootCid?: string;
  targetIssue?: "prior-update" | "retry-published" | "unconfirmed" | "previous" | "destination" | "other" | "unavailable";
  publishedStale?: boolean;
  /** Not renewed for two days, whatever the reason. A renewal that is skipped,
   * for example while the site does not answer, records no failure. */
  renewalOverdue?: boolean;
  renewal?: EnsMirrorRenewalState | null;
  mirrorAdmission: MirrorAdmissionState;
  activeMirrors?: readonly string[];
  nextMirrors?: readonly string[];
  check: {
    outcome: EnsCheckOutcome;
    checkedAt: number;
  } | null;
  storageReady: boolean;
}

export type Web2EnsMirrorOutcome =
  | { action: "ens-refresh"; state: "refreshed"; storageReady: boolean }
  | { action: "ens-publish"; state: "confirmed" }
  | { action: "ens-select"; state: "selected"; ens: string }
  | {
      action: "ens-publish";
      state: "published";
      ens: string;
      ipns: string;
      rootCid: string;
      mirrorAdmission: MirrorAdmissionState;
    }
  | {
      action: "ens-publish";
      state: "unavailable";
      errorCode: EnsPublishOutageCode;
    }
  | {
      action: "ens-check";
      state: "checked";
      outcome: EnsCheckOutcome;
      mirrorAdmission: MirrorAdmissionState;
      checkedAt: number;
    };

// Only the synthetic proposal can supply positive evidence of an empty key.
// No provider error or missing path maps to this value.
const ABSENT = "authoritative-absence";
interface FirstObservation {
  target: string;
  pin: string;
  conflict?: true;
}

interface PersistedEnsMirrorJournal {
  schema: "pirate.web2-ens-mirror-original/1";
  revision: number;
  communityId: Hex | null;
  canonicalOrigin: string | null;
  ens: string | null;
  createdIpns?: string | null;
  publicationPin?: string;
  // Before the first switch there is no transition on which to record a hold.
  targetConflict?: true;
  pendingWrite?: { ipns: string; rootCid: string; startedAt: number; refreshed?: true; first?: FirstObservation };
  // Each pin binds the signed admission (including name, receipt and archive),
  // installation, publisher custody, trust and IPNS key. Keep both after success.
  transition?: {
    from: string;
    fromPin: string;
    to: string;
    toPin: string;
    startedAt: number;
    unresolved?: { rootCid: string; pin: string; startedAt: number };
    pending: boolean;
    // Only the target disagreed. Any separate pendingWrite still stands.
    observedOnly?: true;
  };
  published: {
    ipns: string;
    rootCid: string;
    carSha256: string;
    sourceCommit: string;
    publishedAt: number;
    ttlSeconds?: number;
  } | null;
  check: {
    outcome: EnsCheckOutcome;
    checkedAt: number;
  } | null;
  renewal?: EnsMirrorRenewalState | null;
}

interface ListenerPolicy {
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  admissionFile: string;
}

export interface Web2EnsMirrorInputs {
  /** Host only. Both records use the installation's existing trust anchor.
   * A host with only the installed page cannot authorize a change of root. */
  listenerPolicies?: {
    trust: TrustAnchor;
    installed: ListenerPolicy;
    retained?: ListenerPolicy;
    /** A placed copy has its own archive path. Only the host can resolve it. The page that
     * the site came back with need not be the one that the lost site's policy names. */
    readReturned?: () => Promise<ListenerPolicy & { sha256: string; carFile: string }>;
    verifyFirst?: () => Promise<void>;
  };
  directory: string;
  lease?: { assertHeld(): Promise<void> };
  ipnsCredential: {
    isConfigured(): Promise<boolean>;
    useIpnsToken<T>(action: (token: string) => Promise<T>): Promise<T>;
  };
  checkedListener: {
    receipt: CheckedListenerReceipt | CheckedMemberReceipt;
    /** Refuse a missing local archive before probing the running site. */
    checkArchive?(): Promise<void>;
    loadCar(): Promise<Uint8Array>;
  };
  ensConfig: Web2EnsMirrorConfig;
  mirrorAdmission?: MirrorAdmissionVerifier;
  verifyAdmission?: () => Promise<void>;
  provider?: EnsListenerProvider;
  /** Disabled proposal. Only synthetic transports supply this observation.
   * The installed host has no such input or provider mapping. */
  syntheticFirstWrite?: {
    authoritativeAbsence(ipns: string): Promise<{ kind: typeof ABSENT; ipns: string } | undefined>;
  };
  fetcher?: typeof fetch;
  clock?: () => number;
  renewal?: EnsMirrorRenewalSchedulerOptions;
  /** Called when no saved state exists, on a first start or after a loss. */
  onEmptyState?: () => void;
}

const MAX_JOURNAL_BYTES = 65_536;
const UNCONFIRMED = "ens_mirror_write_unconfirmed_check_provider";
const INVALID_POLICY = "ens_mirror_verify_published_admission";
const LATE_WRITE_SECONDS = 60 * 60;
// The service lease excludes other processes. Handles opened under that
// same lease share one writer, including while a provider reply is pending.
const writers = new Set<string>();

/** One rule for an upgrade and for setup after a return: which page was published last, with no
 * write or target in doubt. A finished switch and an older write that a later refresh made good
 * stay on record for good. The caller still proves the page under its pin. */
export function settledEnsPage<T extends Pick<PersistedEnsMirrorJournal,
  "published" | "publicationPin" | "targetConflict" | "transition" | "pendingWrite">>(saved: T | undefined):
  saved is T & { published: NonNullable<T["published"]>; publicationPin: string } {
  return !!(saved?.published && saved.publicationPin && !saved.targetConflict && !saved.transition?.pending &&
    (!saved.pendingWrite || saved.pendingWrite.refreshed));
}

/** Also for a copy of the site, which names a damaged one. */
export function savedEnsMirror(raw: unknown): PersistedEnsMirrorJournal {
  const row = object(raw);
  const allowedKeys = [
    "schema",
    "revision",
    "communityId",
    "canonicalOrigin",
    "ens",
    ...(Object.hasOwn(row, "createdIpns") ? ["createdIpns"] : []),
    ...(Object.hasOwn(row, "publicationPin") ? ["publicationPin"] : []),
    ...(row.targetConflict === true ? ["targetConflict"] : []),
    ...(Object.hasOwn(row, "transition") ? ["transition"] : []),
    ...(Object.hasOwn(row, "pendingWrite") ? ["pendingWrite"] : []),
    "published",
    "check",
    ...(Object.hasOwn(row, "renewal") ? ["renewal"] : []),
  ];
  exact(row, allowedKeys);
  insist(
    row.schema === "pirate.web2-ens-mirror-original/1" &&
      Number.isSafeInteger(row.revision) &&
      (row.revision as number) >= 0,
    "web2_ens_mirror_original_changed",
    503,
  );
  const communityId = row.communityId === null ? null : bytes32(row.communityId);
  const canonicalOrigin =
    row.canonicalOrigin === null ? null : httpsOrigin(row.canonicalOrigin);
  const ens = row.ens === null ? null : canonicalEnsName(row.ens);
  const createdIpns =
    Object.hasOwn(row, "createdIpns") && row.createdIpns !== null
      ? canonicalBareIpnsKey(
          row.createdIpns,
          "web2_ens_mirror_original_changed",
        )
      : null;
  let published: PersistedEnsMirrorJournal["published"] = null;
  if (row.published !== null) {
    const pub = object(row.published);
    const hasTtl = Object.hasOwn(pub, "ttlSeconds");
    exact(pub, [
      "ipns",
      "rootCid",
      "carSha256",
      "sourceCommit",
      "publishedAt",
      ...(hasTtl ? ["ttlSeconds"] : []),
    ]);
    insist(
      typeof pub.carSha256 === "string" &&
        SHA256_HEX_RE.test(pub.carSha256) &&
        typeof pub.sourceCommit === "string" &&
        COMMIT_HEX_RE.test(pub.sourceCommit) &&
        Number.isSafeInteger(pub.publishedAt) &&
        (pub.publishedAt as number) > 0 &&
        (!hasTtl || pub.ttlSeconds === IPNS_PUBLISH_TTL_SECONDS),
      "web2_ens_mirror_original_changed",
      503,
    );
    published = {
      ipns: canonicalBareIpnsKey(pub.ipns, "web2_ens_mirror_original_changed"),
      rootCid: canonicalBareCid(pub.rootCid, "web2_ens_mirror_original_changed"),
      carSha256: pub.carSha256,
      sourceCommit: pub.sourceCommit,
      publishedAt: pub.publishedAt as number,
      ...(hasTtl ? { ttlSeconds: pub.ttlSeconds as number } : {}),
    };
  }
  let check: PersistedEnsMirrorJournal["check"] = null;
  if (row.check !== null) {
    const obs = object(row.check);
    exact(obs, ["outcome", "checkedAt"]);
    insist(
      (obs.outcome === "found" ||
        obs.outcome === "missing" ||
        obs.outcome === "elsewhere" ||
        obs.outcome === "unavailable") &&
        Number.isSafeInteger(obs.checkedAt) &&
        (obs.checkedAt as number) > 0,
      "web2_ens_mirror_original_changed",
      503,
    );
    check = {
      outcome: obs.outcome,
      checkedAt: obs.checkedAt as number,
    };
  }
  if (
    published !== null &&
    createdIpns !== null &&
    published.ipns !== createdIpns
  ) {
    throw new CommunityError("web2_ens_mirror_original_changed", 503);
  }
  const changed = "web2_ens_mirror_original_changed";
  const publicationPin = row.publicationPin;
  insist(publicationPin === undefined ||
    (published && ens && communityId && canonicalOrigin &&
      typeof publicationPin === "string" && SHA256_HEX_RE.test(publicationPin)), changed, 503);
  let pendingWrite: PersistedEnsMirrorJournal["pendingWrite"];
  if (row.pendingWrite !== undefined) {
    const pending = object(row.pendingWrite);
    exact(pending, ["ipns", "rootCid", "startedAt", ...(pending.refreshed === true ? ["refreshed"] : []),
      ...(pending.first !== undefined ? ["first"] : [])]);
    const ipns = canonicalBareIpnsKey(pending.ipns, changed);
    insist(Number.isSafeInteger(pending.startedAt) && (pending.startedAt as number) > 0 &&
      ipns === (published?.ipns ?? createdIpns ?? ipns), changed, 503);
    pendingWrite = { ipns, rootCid: canonicalBareCid(pending.rootCid, changed), startedAt: pending.startedAt as number };
    if (pending.first !== undefined) {
      const first = object(pending.first);
      exact(first, ["target", "pin", ...(first.conflict === true ? ["conflict"] : [])]);
      insist(!published && ens && communityId && canonicalOrigin &&
        typeof first.pin === "string" && SHA256_HEX_RE.test(first.pin) &&
        (first.target !== ABSENT || createdIpns === ipns), changed, 503);
      pendingWrite.first = {
        target: first.target === ABSENT ? ABSENT : canonicalBareCid(first.target, changed),
        pin: first.pin, ...(first.conflict === true ? { conflict: true as const } : {}),
      };
    }
    if (pending.refreshed === true) {
      insist(publicationPin && published?.rootCid === pendingWrite.rootCid, changed, 503);
      pendingWrite.refreshed = true;
    }
  }
  let transition: PersistedEnsMirrorJournal["transition"];
  if (row.transition !== undefined) {
    const entry = object(row.transition);
    const { fromPin, toPin, startedAt, pending } = entry;
    exact(entry, ["from", "fromPin", "to", "toPin", "startedAt", "pending",
      ...(entry.observedOnly === true ? ["observedOnly"] : []),
      ...(entry.unresolved !== undefined ? ["unresolved"] : [])]);
    const from = canonicalBareCid(entry.from, changed);
    const to = canonicalBareCid(entry.to, changed);
    insist(from !== to && published && publicationPin &&
      typeof fromPin === "string" && SHA256_HEX_RE.test(fromPin) &&
      typeof toPin === "string" && SHA256_HEX_RE.test(toPin) && fromPin !== toPin &&
      typeof pending === "boolean" && Number.isSafeInteger(startedAt) && (startedAt as number) > 0 &&
      ((pending && published.rootCid === from && publicationPin === fromPin && !pendingWrite) ||
        (published.rootCid === to && publicationPin === toPin && (!pendingWrite || pendingWrite.rootCid === to))),
      changed, 503);
    transition = { from, fromPin, to, toPin, pending, startedAt: startedAt as number };
    if (entry.observedOnly === true) {
      insist(pending && published.rootCid === to, changed, 503);
      transition.observedOnly = true;
    }
    if (entry.unresolved !== undefined) {
      const earlier = object(entry.unresolved);
      exact(earlier, ["rootCid", "pin", "startedAt"]);
      insist(typeof earlier.pin === "string" && SHA256_HEX_RE.test(earlier.pin) &&
        Number.isSafeInteger(earlier.startedAt) && (earlier.startedAt as number) > 0, changed, 503);
      transition.unresolved = { rootCid: canonicalBareCid(earlier.rootCid, changed),
        pin: earlier.pin, startedAt: earlier.startedAt as number };
    }
  }
  insist(!row.targetConflict || (published && !transition), changed, 503);
  const renewal =
    Object.hasOwn(row, "renewal") && row.renewal !== null
      ? parseRenewalState(row.renewal)
      : null;
  return {
    schema: "pirate.web2-ens-mirror-original/1",
    revision: row.revision as number,
    communityId,
    canonicalOrigin,
    ens,
    ...(createdIpns !== null ? { createdIpns } : {}),
    ...(publicationPin ? { publicationPin } : {}),
    ...(pendingWrite ? { pendingWrite } : {}),
    ...(transition ? { transition } : {}),
    ...(row.targetConflict === true ? { targetConflict: true as const } : {}),
    published,
    check,
    ...(renewal !== null ? { renewal } : {}),
  };
}

/** Not renewed for two days, whatever the reason. It is renewed once a day. */
export const ensMirrorOverdue = (published: { publishedAt: number } | null, nowSeconds: number) =>
  published !== null && nowSeconds - published.publishedAt >= 2 * IPNS_REFRESH_INTERVAL_SECONDS;

/** Throws a fixed code when its own directory or saved state is unusable. The
 * host then runs without the mirror, so nothing is published. The damaged file
 * stays as it is for the operator. */
export async function createWeb2EnsMirrorSetup(input: Web2EnsMirrorInputs) {
  const receipt = parseCheckedPageReceipt(input.checkedListener.receipt);
  const ensConfig = validateEnsMirrorConfig(input.ensConfig);
  if (receipt.schema === "pirate.member-offline-check/1")
    insist(input.verifyAdmission && receipt.member.ens === ensConfig.ens, "named_member_page_required", 409);
  const provider: {
    publishEnsListener: typeof publishEnsListener;
    republishEnsListener: typeof republishEnsListener;
    checkEnsContent: typeof checkEnsContent;
  } = input.provider
    ? {
        publishEnsListener: input.provider.publishEnsListener,
        republishEnsListener:
          input.provider.republishEnsListener ??
          (async () => {
            throw new Error("ens_republish_provider_unavailable");
          }),
        checkEnsContent: input.provider.checkEnsContent,
      }
    : {
        publishEnsListener,
        republishEnsListener,
        checkEnsContent,
      };
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const mirrorAdmission: MirrorAdmissionVerifier =
    input.mirrorAdmission ??
    createOriginMirrorAdmissionVerifier({
      transport: (request) =>
        (input.fetcher ?? fetch)(request, { redirect: "manual" }),
    });

  const directory = resolve(input.directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(directory);
  insist(
    (await realpath(directory)) === directory &&
      dirStat.isDirectory() &&
      !dirStat.isSymbolicLink() &&
      dirStat.uid === process.getuid!() &&
      !(dirStat.mode & 0o077),
    "private_web2_ens_mirror_state_required",
    503,
  );
  const journalPath = join(directory, "web2-ens-mirror-original.json");
  const sourceReference = (pin: string) => join(directory, `web2-ens-source-${pin}.json`);

  let saved: string | null = null;
  async function readJournal(): Promise<string | null> {
    try {
      const meta = await lstat(journalPath);
      insist(meta.isFile() && !meta.isSymbolicLink() && meta.nlink === 1 &&
        meta.uid === process.getuid!() && !(meta.mode & 0o077) && meta.size <= MAX_JOURNAL_BYTES,
        "web2_ens_mirror_original_unreadable", 503);
      return await readFile(journalPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new CommunityError("web2_ens_mirror_original_unreadable", 503);
    }
  }

  async function assertCurrent() {
    if (input.lease) await input.lease.assertHeld();
    insist(await readJournal() === saved, "web2_ens_mirror_original_changed", 409);
  }

  async function writeSnapshot(path: string, bytes: string) {
    const tmpPath = join(
      directory,
      `.web2-ens-mirror-original.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const handle = await open(tmpPath, "wx", 0o600);
    try {
      try {
        await handle.writeFile(bytes, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmpPath, path);
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await rm(tmpPath, { force: true });
    }
  }

  async function persist(next: PersistedEnsMirrorJournal): Promise<void> {
    await assertCurrent();
    const bytes = JSON.stringify(next) + "\n";
    await writeSnapshot(journalPath, bytes);
    saved = bytes;
  }

  let state: PersistedEnsMirrorJournal;
  saved = await readJournal();
  if (saved !== null) {
    try {
      state = savedEnsMirror(JSON.parse(saved));
    } catch {
      throw new CommunityError("web2_ens_mirror_original_changed", 503);
    }
  } else {
    input.onEmptyState?.();
    state = {
      schema: "pirate.web2-ens-mirror-original/1",
      revision: 0,
      communityId: null,
      canonicalOrigin: null,
      ens: null,
      published: null,
      check: null,
    };
    insist(!writers.has(directory), "web2_ens_mirror_busy", 409);
    writers.add(directory);
    try {
      await persist(state);
    } finally {
      writers.delete(directory);
    }
  }
  const nameConflict = (state.publicationPin || state.pendingWrite?.first) && ensConfig.ens !== state.ens;
  // The signed name wins over a saved one. An old check says nothing about it.
  if (ensConfig.ens !== undefined && state.ens !== ensConfig.ens)
    state = { ...state, ens: ensConfig.ens, check: null };

  function assertSelectionMatchesReceipt(
    selection: Web2EnsMirrorSelection | null,
  ): Web2EnsMirrorSelection {
    insist(selection !== null, "ens_mirror_selection_required", 409);
    const origin = httpsOrigin(selection.origin);
    const communityId = bytes32(selection.communityId);
    insist(
      origin === receipt.canonicalOrigin &&
        communityId.toLowerCase() === receipt.expectedCommunityId.toLowerCase(),
      "ens_mirror_receipt_selection_mismatch",
      409,
    );
    return { communityId, origin };
  }

  function stateMatchesSelection(selection: Web2EnsMirrorSelection): boolean {
    if (!state.communityId || !state.canonicalOrigin) return true;
    return (
      state.communityId.toLowerCase() === selection.communityId.toLowerCase() &&
      state.canonicalOrigin === selection.origin
    );
  }

  const trackingTarget = () => !!(state.transition || state.targetConflict);
  let targetIssue: Web2EnsMirrorView["targetIssue"] = trackingTarget() ? "unconfirmed" : undefined;
  let unsettled: PersistedEnsMirrorJournal["transition"];

  function freshness(published: PersistedEnsMirrorJournal["published"]) {
    const age = published ? clock() - published.publishedAt : 0;
    const confirmation = published && targetIssue === "prior-update" ? heldCurrent() : undefined;
    return {
      trackingTarget: published && trackingTarget() ? true as const : undefined,
      targetIssue: published ? targetIssue : undefined,
      canConfirmCurrent: confirmation ? true as const : undefined,
      renewalContinues: published && unsettled && (targetIssue === "previous" || targetIssue === "destination") ? true as const : undefined,
      confirmationSourceRootCid: confirmation?.keepPublished ? confirmation.from.rootCid : undefined,
      publishedStale: Boolean(
        published && age >= (published.ttlSeconds ?? LEGACY_IPNS_PUBLISH_TTL_SECONDS),
      ),
      renewalOverdue: ensMirrorOverdue(published, clock()),
    };
  }

  async function readAdmission(
    selection: Web2EnsMirrorSelection | null,
    rootCid = receipt.rootCid,
  ): Promise<MirrorAdmissionResult> {
    if (!selection) return { state: "pending" };
    if (
      selection.origin !== receipt.canonicalOrigin ||
      selection.communityId.toLowerCase() !==
        receipt.expectedCommunityId.toLowerCase()
    ) {
      return { state: "unavailable" };
    }
    return mirrorAdmission.checkAdmission({
      origin: selection.origin,
      communityId: selection.communityId,
      rootCid,
    });
  }

  async function read(
    selection: Web2EnsMirrorSelection | null,
  ): Promise<Web2EnsMirrorView> {
    if (input.lease) await input.lease.assertHeld();
    const matched =
      selection !== null &&
      selection.origin === receipt.canonicalOrigin &&
      selection.communityId.toLowerCase() ===
        receipt.expectedCommunityId.toLowerCase();
    const admission = await readAdmission(selection);
    const storageReady = await input.ipnsCredential.isConfigured();
    const usableState =
      matched && selection !== null && stateMatchesSelection(selection);
    const published = usableState ? state.published : null;
    const ens = usableState ? state.ens : null;
    const check = usableState ? state.check : null;
    const renewal = usableState ? (state.renewal ?? null) : null;
    return {
      state: published ? "published" : "idle",
      ens,
      ipns: published?.ipns ?? null,
      canonicalOrigin: selection?.origin ?? null,
      checkedListener: matched
        ? {
            rootCid: receipt.rootCid,
            carSha256: receipt.carSha256,
            sourceCommit: receipt.sourceCommit,
          }
        : null,
      published: published ? { ...published } : null,
      ...freshness(published),
      renewal: renewal ? { ...renewal } : null,
      mirrorAdmission: admission.state,
      ...(admission.activeMirrors
        ? { activeMirrors: [...admission.activeMirrors] }
        : {}),
      ...(admission.nextMirrors
        ? { nextMirrors: [...admission.nextMirrors] }
        : {}),
      check: check ? { ...check } : null,
      storageReady,
    };
  }

  async function readAfterAction(
    cached: Web2EnsMirrorView | null,
    selection: Web2EnsMirrorSelection,
    outcome: Web2EnsMirrorOutcome,
  ): Promise<Web2EnsMirrorView> {
    // Reuse a single page's admission for a storage refresh. During a
    // switch the owner also needs the new observation and current listing.
    if (outcome.action === "ens-refresh" && !trackingTarget() && cached?.checkedListener &&
        cached.mirrorAdmission === "admitted" &&
        cached.canonicalOrigin === selection.origin) {
      return { ...cached, storageReady: outcome.storageReady };
    }
    return read(selection);
  }

  function syncView(
    cached: Web2EnsMirrorView | null,
    selection: Web2EnsMirrorSelection | null,
  ): Web2EnsMirrorView | null {
    if (!cached) return null;
    const matched =
      selection !== null &&
      selection.origin === receipt.canonicalOrigin &&
      selection.communityId.toLowerCase() ===
        receipt.expectedCommunityId.toLowerCase();
    const usableState =
      matched && selection !== null && stateMatchesSelection(selection);
    const published = usableState ? state.published : null;
    const ens = usableState ? state.ens : null;
    const check = usableState ? state.check : null;
    const renewal = usableState ? (state.renewal ?? null) : null;
    return {
      ...cached,
      state: published ? "published" : "idle",
      ens,
      ipns: published?.ipns ?? null,
      published: published ? { ...published } : null,
      ...freshness(published),
      renewal: renewal ? { ...renewal } : null,
      check: check ? { ...check } : null,
    };
  }

  // A settled switch still guards the observed target. It is not approval
  // for a later installation, which must start from the confirmed page.
  function installedTransition() {
    return state.transition?.to === receipt.rootCid ? state.transition : undefined;
  }

  // A returned site has two pages of its own: the old one that it came back with and the installed
  // new one. While the name shows either, the owner may publish the new one. Only the host's proof
  // of both under their signed pins makes a site one of these, so ask verifyPages(true) as well.
  const mayBeReturned = !!input.listenerPolicies?.readReturned && !input.listenerPolicies.retained &&
    !input.listenerPolicies.installed.policy.body.target?.ensPageChange;
  /** The new page waits, and this journal knows of no order for it. */
  const unordered = () => mayBeReturned && !!state.published && state.published.rootCid !== receipt.rootCid && !installedTransition();
  /** The same, and the name showed something other than the old page before. */
  const doubtWhileWaiting = () => unordered() && !!(state.targetConflict || state.transition?.pending);

  const proposal = input.syntheticFirstWrite;
  // The installed host supplies one named policy. Only its explicit key can
  // authorize a starting CID. Creation and older reservations stay A-only.
  const installedKey = input.listenerPolicies && !input.listenerPolicies.retained && ensConfig.ens
    ? ensConfig.expectedIpns : undefined;
  function guardStartingTarget() {
    return !!(proposal || installedKey) && !state.published && (!state.pendingWrite || !!state.pendingWrite.first);
  }

  // Older observations and synthetic proposals require the entire original policy.
  function policyFirstPin(pagePin: string, target: string) {
    insist(input.listenerPolicies, INVALID_POLICY, 409);
    // An observation from the synthetic proposal cannot authorize an installed write.
    return canonicalDigest({ pagePin, target, policy: input.listenerPolicies.installed.policy.body,
      ...(proposal ? {} : { installedKey }) });
  }

  // The verified page pin survives unrelated changes to the host release.
  function firstPin(pagePin: string, target: string) {
    if (proposal) return policyFirstPin(pagePin, target);
    insist(installedKey, INVALID_POLICY, 409);
    return canonicalDigest({ pagePin, target, installedKey });
  }

  // Only a publication made under its verified policy can authorize the
  // two-page path. Never derive the old pin from whatever is installed now.
  async function verifyPages(switching: boolean, options: { checkArchive?: boolean } = {}) {
    const pages = input.listenerPolicies;
    const pending = state.pendingWrite;
    const first = guardStartingTarget();
    insist(!pending?.first || first, INVALID_POLICY, 409);
    if (first && proposal) insist(pages && input.fetcher && ensConfig.ens, INVALID_POLICY, 409);
    if (!pages && !switching && !state.publicationPin) return;
    insist(pages && input.lease && !input.provider && !nameConflict, INVALID_POLICY, 409);
    // Load the host verifier only for the policy-backed path.
    const { readSignedWeb2EnsMirrorAdmission, readAdmittedCar, findRetainedEnsAdmission } =
      await import("../../../deploy/linux/web2-ens-mirror.ts");
    const { trust, installed } = pages;
    async function checked(page: ListenerPolicy, retained?: { file: string; sha256: string }) {
      const policy = verifyRecord(page.policy, trust);
      const { installationId, origin, publisherCustody } = policy;
      const ensMirrorAdmissionSha256 = retained?.sha256 ?? policy.ensMirrorAdmissionSha256;
      insist(policy.schema === "pirate.web2-runtime-binding-policy/1" &&
        origin === receipt.canonicalOrigin && publisherCustody &&
        publisherCustody.keyReference && publisherCustody.publisher &&
        Number.isSafeInteger(publisherCustody.generation) &&
        ensMirrorAdmissionSha256 && SHA256_HEX_RE.test(ensMirrorAdmissionSha256), INVALID_POLICY, 409);
      const admission = await readSignedWeb2EnsMirrorAdmission({
        admissionFile: retained?.file ?? page.admissionFile, optional: false, trust, installationId,
        canonicalOrigin: origin, expectedSha256: ensMirrorAdmissionSha256,
      });
      insist(admission && admission.receipt.expectedCommunityId === receipt.expectedCommunityId &&
        admission.ensConfig.ens === state.ens && admission.ensConfig.keyLabel === ensConfig.keyLabel,
        INVALID_POLICY, 409);
      // Site-only generations can change without changing the page pin.
      const identity = canonicalDigest({ trust, installationId, origin, publisherCustody });
      const pin = (ipns: string, digest = ensMirrorAdmissionSha256) =>
        canonicalDigest({ identity, ensMirrorAdmissionSha256: digest, ipns });
      return { admission, identity, pin, change: policy.target?.ensPageChange };
    }
    const current = await checked(installed);
    insist(isDeepStrictEqual(current.admission.receipt, receipt) &&
      isDeepStrictEqual(current.admission.ensConfig, ensConfig), INVALID_POLICY, 409);
    const published = state.published;
    // A replacement always has an earlier publication. A lost journal cannot
    // turn it into permission to write to a new or unknown target.
    const approved = current.change;
    if (approved) {
      insist(published && approved.ipns === published.ipns && approved.ens === state.ens &&
        approved.communityId === receipt.expectedCommunityId && approved.to.rootCid === receipt.rootCid &&
        approved.to.sha256 === installed.policy.body.ensMirrorAdmissionSha256, INVALID_POLICY, 409);
    }
    if (!published && !pending?.first) await pages.verifyFirst?.();
    if (first) {
      if (pending?.first) {
        const { target, pin } = pending.first;
        const pagePin = current.pin(pending.ipns);
        // Never convert a legacy pin. It can only match under the original policy.
        insist(pin === firstPin(pagePin, target) || (!proposal && pin === policyFirstPin(pagePin, target)),
          INVALID_POLICY, 409);
      }
      await readAdmittedCar(current.admission);
    }
    if (switching) {
      const returned = approved || pages.retained ? undefined : await pages.readReturned?.();
      const retained = approved ? installed : pages.retained ?? returned;
      insist(published && retained && state.publicationPin &&
        ((ensConfig.expectedIpns === published.ipns && !ensConfig.allowCreate) ||
          (approved?.action === "previous" && ensConfig.allowCreate && state.createdIpns === published.ipns)),
        INVALID_POLICY, 409);
      const old = await checked(retained, approved?.from ?? (returned && { file: returned.admissionFile, sha256: returned.sha256 }));
      const { receipt: original, ensConfig: previous } = old.admission;
      // Cancelling a proposal signs the destination that stayed published.
      const change = installedTransition();
      if (approved && (approved.keepPublished || (!change && state.transition?.pending))) {
        insist(approved.from.rootCid === original.rootCid &&
          approved.to.file === installed.admissionFile &&
          approved.to.carSha256 === receipt.carSha256 && approved.to.sourceCommit === receipt.sourceCommit &&
          approved.to.releaseManifestSha256 === receipt.releaseManifestSha256 &&
          approved.from.carSha256 === original.carSha256 && approved.from.sourceCommit === original.sourceCommit &&
          approved.from.releaseManifestSha256 === original.releaseManifestSha256, INVALID_POLICY, 409);
      }
      if (approved?.keepPublished) {
        insist(approved.keepPublished === true && approved.action === "previous" &&
          change && published.rootCid === change.to && approved.publicationPin === current.pin(published.ipns) &&
          approved.publicationPin === state.publicationPin, INVALID_POLICY, 409);
      } else if (approved) insist(old.pin(published.ipns) === approved.publicationPin, INVALID_POLICY, 409);
      const confirmed = original.rootCid === published.rootCid ? original : receipt;
      const matchesKey = (config: Web2EnsMirrorConfig) => config.expectedIpns === published.ipns ||
        (!config.expectedIpns && config.allowCreate && state.createdIpns === published.ipns);
      insist(old.identity === current.identity && matchesKey(previous) &&
        confirmed.rootCid === published.rootCid && confirmed.carSha256 === published.carSha256 &&
        confirmed.sourceCommit === published.sourceCommit, INVALID_POLICY, 409);
      await readAdmittedCar(returned ? { ...old.admission, carFile: returned.carFile } : old.admission);

      if (!approved?.keepPublished) {
        insist(old.pin(published.ipns) === (change?.fromPin ?? state.publicationPin) &&
          original.rootCid === (change?.from ?? published.rootCid), INVALID_POLICY, 409);
      }
      if (change) insist(change.toPin === current.pin(published.ipns), INVALID_POLICY, 409);

      // The historical source may be the waiting page, the cancelled
      // proposal, or neither. Always bind it to the recorded source pin.
      const history = state.transition;
      if (approved && history && published.rootCid === history.to &&
          (approved.keepPublished || (!change && history.pending))) {
        let source = original.rootCid === history.from ? old : current;
        if (source.admission.receipt.rootCid !== history.from) {
          const historical = await findRetainedEnsAdmission(installed.admissionFile, sourceReference(history.fromPin),
            digest => current.pin(published.ipns, digest) === history.fromPin);
          source = await checked(installed, historical);
          await readAdmittedCar(source.admission);
        }
        insist(source.pin(published.ipns) === history.fromPin && source.admission.receipt.rootCid === history.from &&
          matchesKey(source.admission.ensConfig), INVALID_POLICY, 409);
      }
      await readAdmittedCar(current.admission);
    } else if (published && state.publicationPin) {
      insist(current.pin(published.ipns) === state.publicationPin, INVALID_POLICY, 409);
      if (options.checkArchive) {
        insist(published.rootCid === receipt.rootCid && published.carSha256 === receipt.carSha256 &&
          published.sourceCommit === receipt.sourceCommit &&
          ((ensConfig.expectedIpns === published.ipns && !ensConfig.allowCreate) ||
            (approved?.action === "previous" && ensConfig.allowCreate && state.createdIpns === published.ipns)),
          INVALID_POLICY, 409);
        await readAdmittedCar(current.admission);
      }
    }
    return current.pin;
  }

  function targetChanged(error: unknown) {
    return error instanceof Error &&
      (error.message === "ens_ipns_target_changed" || error.message === "ens_ipns_resolve_mismatch");
  }

  function withTargetConflict(): PersistedEnsMirrorJournal {
    if (state.transition?.pending) return state;
    return state.transition
      ? { ...state, transition: { ...state.transition, pending: true, observedOnly: true } }
      : { ...state, targetConflict: true };
  }

  async function holdTargetConflict() {
    if (state.targetConflict || state.transition?.pending) return;
    const next = { ...withTargetConflict(), revision: state.revision + 1 };
    await persist(next);
    state = next;
  }

  // A late write and an outside change look identical. A discrepancy after
  // success requires the owner even if a later read finds the new page again.
  async function observeTarget(confirmCurrent = false) {
    unsettled = undefined;
    const seen = await readTarget(confirmCurrent);
    // After a return an unsettled switch does not stop renewal. It only renews what the name shows,
    // and never prolongs the old page once the new one was confirmed.
    const change = mayBeReturned && state.transition?.pending ? installedTransition() : undefined;
    if (change && (targetIssue === "destination" || (targetIssue === "previous" && state.published?.rootCid === change.from)))
      unsettled = await verifyPages(true).then(() => change, () => undefined);
    return seen;
  }

  async function readTarget(confirmCurrent: boolean) {
    const { transition, published } = state;
    if (!trackingTarget() || !published) return;
    const destination = transition?.to ?? published.rootCid;
    try {
      await assertCurrent();
      await input.verifyAdmission?.();
      const waiting = receipt.rootCid !== destination;
      insist(!waiting || published.rootCid === destination, INVALID_POLICY, 409);
      const samePage = published.rootCid === receipt.rootCid;
      await verifyPages(confirmCurrent || !samePage);
      const path = await input.ipnsCredential.useIpnsToken(async token => {
        if (confirmCurrent) insist(await holdsPin(published.rootCid, token, input.fetcher ?? fetch) === "held", UNCONFIRMED, 409);
        return readEnsListenerTarget({ token, expectedIpns: published.ipns, keyLabel: ensConfig.keyLabel, fetcher: input.fetcher });
      });
      if (path === "/ipfs/" + destination) {
        targetIssue = (state.targetConflict || transition?.pending) && !doubtWhileWaiting()
          ? retryWhileWaiting() ? "retry-published" : waiting || heldCurrent() ? "prior-update" : "destination"
          : undefined;
        return true;
      }
      // An older copy was placed again. This site never ordered the page, but it is its own.
      if (path === "/ipfs/" + receipt.rootCid && unordered()) {
        targetIssue = "destination";
        return true;
      }
      targetIssue = transition && path === "/ipfs/" + transition.from &&
        !(waiting && input.listenerPolicies?.installed.policy.body.target?.ensPageChange)
        ? (waiting ? "prior-update" : "previous") : "other";
      await holdTargetConflict();
    } catch {
      targetIssue = "unavailable";
    }
  }

  // Reserve under the writer lock after provider preflight. A verified
  // refresh unlocks the owner's choice without erasing an earlier timeout.
  function reserve(rootCid: string, destinationPin?: string, first?: FirstObservation) {
    return async (ipns: string) => {
      const { published, pendingWrite, publicationPin } = state;
      const next = { ...state, revision: state.revision + 1 };
      if (destinationPin) {
        insist(published && publicationPin && ipns === published.ipns, INVALID_POLICY, 409);
        const transition = installedTransition();
        next.transition = transition ? { ...transition, pending: true, observedOnly: undefined,
          // A renewal of the old page keeps its distance from the last press.
          ...(mayBeReturned && published.rootCid === transition.from && { startedAt: clock() }) } : {
          from: published.rootCid, fromPin: publicationPin, to: rootCid, toPin: destinationPin,
          startedAt: clock(), pending: true,
          unresolved: state.transition?.unresolved ?? (pendingWrite && {
            rootCid: published.rootCid, pin: publicationPin, startedAt: pendingWrite.startedAt,
          }),
        };
        if (!transition) {
          next.pendingWrite = undefined;
          next.targetConflict = undefined;
          // Keep the verified source location before dispatch. A later cancellation
          // replaces the policy's source. Older readers require an exact journal.
          const choice = input.listenerPolicies?.installed.policy.body.target?.ensPageChange;
          if (choice && !choice.keepPublished) {
            insist(choice.publicationPin === publicationPin && choice.from.rootCid === published.rootCid,
              INVALID_POLICY, 409);
            await assertCurrent();
            await writeSnapshot(sourceReference(publicationPin), JSON.stringify(choice.from.file) + "\n");
          }
        }
      }
      // A manual refresh of the published destination also reserves a new
      // write, even when an earlier renewal already succeeded.
      if (!destinationPin || published?.rootCid === rootCid) {
        insist(!pendingWrite || (pendingWrite.ipns === ipns && pendingWrite.rootCid === rootCid), UNCONFIRMED, 409);
        next.pendingWrite = { ipns, rootCid, startedAt: pendingWrite?.startedAt ?? clock(), first };
        if (first) {
          next.communityId = receipt.expectedCommunityId;
          next.canonicalOrigin = receipt.canonicalOrigin;
        }
      }
      await persist(next);
      state = next;
      if (destinationPin) targetIssue = "unconfirmed";
    };
  }

  // Reserve before a possible archive import, then check again immediately
  // before dispatch. Never infer a starting point for an older reservation.
  async function guardFirstWrite(token: string, ipns: string, pin: (ipns: string) => string) {
    const proof = proposal && state.createdIpns === ipns && ensConfig.allowCreate && !ensConfig.expectedIpns
      ? await proposal.authoritativeAbsence(ipns) : undefined;
    let target: string;
    if (proof !== undefined) {
      if (!isDeepStrictEqual(proof, { kind: ABSENT, ipns })) throw new Error("ens_filebase_invalid_response");
      target = ABSENT;
    } else {
      const path = await readEnsListenerTarget({
        token, expectedIpns: ipns, keyLabel: ensConfig.keyLabel, fetcher: input.fetcher,
      });
      if (!path.startsWith("/ipfs/")) throw new Error("ens_filebase_invalid_response");
      try {
        target = canonicalBareCid(path.slice(6));
      } catch {
        throw new Error("ens_filebase_invalid_response");
      }
    }
    const pending = state.pendingWrite;
    if (!pending) {
      await reserve(receipt.rootCid, undefined, { target, pin: firstPin(pin(ipns), target) })(ipns);
      return;
    }
    insist(pending.first && pending.ipns === ipns && pending.rootCid === receipt.rootCid, UNCONFIRMED, 409);
    if (target !== receipt.rootCid && (pending.first.conflict || target !== pending.first.target)) {
      throw new Error("ens_ipns_target_changed");
    }
  }

  // Keep the original timeout. Only a pinned publication can release the
  // hold on switching pages, even after a successful same-page refresh.
  function afterRefresh(prior: PersistedEnsMirrorJournal["pendingWrite"], rootCid: string, publicationPin?: string) {
    if (prior?.rootCid !== rootCid) return undefined;
    return publicationPin ? { ...prior, first: undefined, refreshed: true as const } : prior;
  }

  // Confirm the published source while an update waits, or the destination
  // explicitly kept after cancelling a return. An in-flight switch still
  // records its source as published and must go through the write retry.
  function heldCurrent() {
    const { published, targetConflict, transition } = state;
    const change = input.listenerPolicies?.installed.policy.body.target?.ensPageChange;
    if (!published || !change || change.to.rootCid !== receipt.rootCid) return;
    // Older pending transitions can also represent a lost manual reply.
    // Only a known observation can be cleared without a verified write.
    if (transition?.pending && !transition.observedOnly) return;
    if (change.keepPublished) {
      if (change.action === "previous" && transition?.pending &&
        transition.to === receipt.rootCid &&
        published.rootCid === transition.to && change.publicationPin === transition.toPin) return change;
    } else if (change.from.rootCid === published.rootCid && published.rootCid !== receipt.rootCid &&
      (targetConflict || (transition?.pending && transition.to === published.rootCid))) return change;
  }

  function refreshedJournal(published: NonNullable<PersistedEnsMirrorJournal["published"]>,
    priorWrite: PersistedEnsMirrorJournal["pendingWrite"], publishedAt: number): PersistedEnsMirrorJournal {
    return {
      ...state,
      revision: state.revision + 1,
      pendingWrite: afterRefresh(priorWrite, published.rootCid, state.publicationPin),
      published: {
        ...published,
        publishedAt,
        ttlSeconds: IPNS_PUBLISH_TTL_SECONDS,
      },
      renewal: {
        lastAttemptAt: publishedAt,
        lastSuccessAt: publishedAt,
        lastFailureAt: null,
        lastErrorCode: null,
        consecutiveFailures: 0,
        nextRetryAt: null,
      },
    };
  }

  // The uncertain write concerns the published page. Retrying it must
  // leave the separate proposal waiting for its own owner action.
  function retryWhileWaiting() {
    const { transition, published, publicationPin } = state;
    const choice = input.listenerPolicies?.installed.policy.body.target?.ensPageChange;
    return transition?.pending && !transition.observedOnly && published?.rootCid === transition.to &&
      choice && !choice.keepPublished && choice.from.rootCid === published.rootCid &&
      choice.publicationPin === publicationPin && choice.to.rootCid === receipt.rootCid &&
      receipt.rootCid !== published.rootCid;
  }

  async function retryPublished(body: Record<string, unknown>, selection: Web2EnsMirrorSelection) {
    const { published, transition, pendingWrite, ens } = state;
    insist(retryWhileWaiting() && published && transition && ens && body.retryWhileWaitingFor === receipt.rootCid &&
      body.expectedRootCid === published.rootCid && body.expectedCarSha256 === published.carSha256, UNCONFIRMED, 409);
    const { ipns, rootCid } = published;
    const requireListing = async () => {
      const site = await readAdmission(selection, rootCid);
      insist(site.state === "admitted" && site.activeMirrors?.includes(rootCid) &&
        site.activeMirrors.includes(receipt.rootCid) && site.activeMirrors.includes(transition.from),
        "ens_mirror_list_both_pages", 409);
    };
    await requireListing();
    // Verify both signed pages and the published pin, retention and target.
    // Only a new verified provider reply can settle the older uncertainty.
    insist(await observeTarget(true), UNCONFIRMED, 409);
    try {
      const result = await input.ipnsCredential.useIpnsToken(token => provider.republishEnsListener({
        token, keyLabel: ensConfig.keyLabel, expectedIpns: ipns, rootCid, expectedCurrentRootCid: rootCid,
        beforePublish: async key => {
          insist(key === ipns, UNCONFIRMED, 409);
          await requireListing();
          await reserve(rootCid)(key);
        },
        ...(input.fetcher ? { fetcher: input.fetcher } : {}),
      }));
      insist(result.ipns === ipns && result.rootCid === rootCid, UNCONFIRMED, 409);
      const next = refreshedJournal(published, pendingWrite, clock());
      next.transition = { ...transition, pending: false };
      await persist(next);
      state = next;
      targetIssue = undefined;
    } catch {
      targetIssue = "unconfirmed";
      throw new CommunityError(UNCONFIRMED, 409);
    }
    return { action: "ens-publish", state: "published", ens, ipns, rootCid, mirrorAdmission: "admitted" } as const;
  }

  function blocked(rootCid: string): boolean {
    // The owner's press looks at the name first, whatever was seen before.
    if (unordered() && trackingTarget()) return rootCid !== receipt.rootCid && !!targetIssue;
    if (state.targetConflict && rootCid !== state.published?.rootCid) return true;
    // A third target is an unresolved provider change. Require a fresh
    // observation before considering either page for an owner retry.
    if (state.transition?.pending) return targetIssue === "other" || rootCid !== state.transition.to;
    const pending = state.pendingWrite;
    if (!pending) return false;
    return (pending.rootCid !== rootCid && !pending.refreshed) ||
      (state.published !== null && pending.rootCid !== state.published.rootCid);
  }

  async function act(
    action: string,
    body: Record<string, unknown>,
    selection: Web2EnsMirrorSelection | null,
  ): Promise<Web2EnsMirrorOutcome> {
    insist(!writers.has(directory),
      action === "ens-publish" && (state.transition?.pending || blocked(receipt.rootCid)) ? UNCONFIRMED : "web2_ens_mirror_busy", 409);
    writers.add(directory);
    try {
      if (input.lease) await input.lease.assertHeld();
      const verifiedSelection = assertSelectionMatchesReceipt(selection);
      insist(
        stateMatchesSelection(verifiedSelection),
        "ens_mirror_selection_changed",
        409,
      );

      if (action === "ens-refresh") {
        exact(body, []);
        await observeTarget();
        return {
          action,
          state: "refreshed",
          storageReady: await input.ipnsCredential.isConfigured(),
        };
      }

      insist(!nameConflict, INVALID_POLICY, 409);
      if (action === "ens-select") {
        exact(body, ["ens"]);
        const ens = canonicalEnsName(body.ens);
        insist(
          ensConfig.ens === undefined || ens === ensConfig.ens,
          "ens_mirror_name_fixed",
          409,
        );
        const changed = state.ens !== ens;
        const next: PersistedEnsMirrorJournal = {
          ...state,
          revision: state.revision + 1,
          communityId: verifiedSelection.communityId,
          canonicalOrigin: verifiedSelection.origin,
          ens,
          check: changed ? null : state.check,
        };
        await persist(next);
        state = next;
        return { action: "ens-select", state: "selected", ens };
      }

      if (action === "ens-publish") {
        const confirming = Object.hasOwn(body, "expectedWaitingRootCid");
        const retry = Object.hasOwn(body, "retryWhileWaitingFor");
        exact(body, [
          ...(confirming ? ["expectedWaitingRootCid"] : retry ? ["retryWhileWaitingFor"] : []),
          "confirmPublish",
          "expectedEns",
          "expectedRootCid",
          "expectedCarSha256",
        ]);
        insist(
          body.confirmPublish === true,
          "ens_mirror_confirmation_required",
          400,
        );
        insist(state.ens !== null, "ens_mirror_name_required", 409);
        insist(
          body.expectedEns === state.ens,
          "ens_mirror_name_changed",
          409,
        );
        if (retry) return await retryPublished(body, verifiedSelection);
        if (confirming) {
          const { published, transition } = state;
          const confirmation = heldCurrent();
          insist(confirmation && published && body.expectedWaitingRootCid === receipt.rootCid &&
            body.expectedRootCid === published.rootCid && body.expectedCarSha256 === published.carSha256,
            UNCONFIRMED, 409);
          const source = confirmation.from.rootCid;
          const site = await readAdmission(verifiedSelection, source);
          insist(site.state === "admitted" && site.activeMirrors?.includes(source) &&
            site.activeMirrors.includes(receipt.rootCid) &&
            (!transition || site.activeMirrors.includes(transition.from)), "ens_mirror_list_both_pages", 409);
          // Recheck both signed archives, storage retention, key and actual
          // target. Confirmation neither writes a pointer nor extends its TTL.
          insist(await observeTarget(true), UNCONFIRMED, 409);
          const next = { ...state, revision: state.revision + 1, targetConflict: undefined,
            transition: transition && { ...transition, pending: false, observedOnly: undefined } };
          await persist(next);
          state = next;
          targetIssue = undefined;
          return { action, state: "confirmed" };
        }
        insist(
          body.expectedRootCid === receipt.rootCid &&
            body.expectedCarSha256 === receipt.carSha256,
          "ens_mirror_receipt_changed",
          409,
        );
        insist(!blocked(receipt.rootCid), UNCONFIRMED, 409);
        await assertCurrent();
        if (input.verifyAdmission) {
          await input.verifyAdmission();
        }
        const previous = state.published;
        const transition = installedTransition();
        // Only a settled destination may restore its own pin. A lost reply or
        // a conflict still needs both pages, even if the target now agrees.
        const repair = !!transition && !transition.pending && (!state.pendingWrite || !!state.pendingWrite.refreshed);
        const switching = previous !== null && (previous.rootCid !== receipt.rootCid || !!transition);
        const needsBoth = switching && !repair;
        const pin = await verifyPages(needsBoth, { checkArchive: repair }).catch(() => {
          // A failed observation cannot release an unresolved target.
          throw new CommunityError(state.targetConflict || doubtWhileWaiting() ? UNCONFIRMED : INVALID_POLICY, 409);
        });
        const persistedIpns =
          state.published?.ipns ?? state.createdIpns ?? undefined;
        const pinnedIpns = persistedIpns ?? ensConfig.expectedIpns;
        if (
          (persistedIpns && ensConfig.expectedIpns && persistedIpns !== ensConfig.expectedIpns) ||
          (state.pendingWrite && state.pendingWrite.ipns !== pinnedIpns)
        ) {
          return {
            action: "ens-publish",
            state: "unavailable",
            errorCode: "ens_mirror_ipns_key_custody_conflict",
          };
        }

        // No token use, including a target observation, before the running
        // site admits the page. Check again after the archive import.
        const requireAdmission = async () => {
          if (!switching && !state.targetConflict) {
            const site = await readAdmission(verifiedSelection);
            insist(site.state === "admitted", "ens_mirror_admission_required", 409);
            return;
          }
          const source = needsBoth ? transition?.from ?? previous.rootCid : receipt.rootCid;
          const site = await readAdmission(verifiedSelection, source);
          const choice = input.listenerPolicies?.installed.policy.body.target?.ensPageChange;
          insist(site.state === "admitted" && site.activeMirrors?.includes(source) &&
            site.activeMirrors.includes(receipt.rootCid) &&
            (!needsBoth || !choice?.keepPublished || site.activeMirrors.includes(choice.from.rootCid)),
            "ens_mirror_list_both_pages", 409);
        };
        await input.checkedListener.checkArchive?.();
        await requireAdmission();
        let alreadyShown = false;
        if (unordered() && trackingTarget()) {
          await observeTarget();
          alreadyShown = targetIssue === "destination";
          // An open renewal of the old page could still land over the new one, so it is made good first.
          // Once the name shows the new page, no renewal can do that any more.
          insist(alreadyShown || (!targetIssue && (!state.pendingWrite || state.pendingWrite.refreshed)), UNCONFIRMED, 409);
        } else if (state.targetConflict || (state.transition && !state.transition.pending)) {
          await observeTarget();
          insist(state.targetConflict ? targetIssue === "destination" : !targetIssue, UNCONFIRMED, 409);
        }

        const car = await input.checkedListener.loadCar();
        insist(
          car instanceof Uint8Array && car.byteLength > 0,
          "ens_mirror_car_unavailable",
          503,
        );
        const actualSha256 = createHash("sha256").update(car).digest("hex");
        insist(
          actualSha256 === receipt.carSha256,
          "ens_mirror_car_digest_mismatch",
          409,
        );

        const allowCreate =
          state.published?.ipns || state.createdIpns
            ? false
            : ensConfig.allowCreate;
        const isSamePointerRepublish = Boolean(
          state.published &&
            pinnedIpns !== undefined &&
            state.published.ipns === pinnedIpns &&
            state.published.rootCid === receipt.rootCid,
        );

        const priorWrite = state.pendingWrite;
        let effectivePinnedIpns = pinnedIpns;
        let result: unknown;
        try {
          result = await input.ipnsCredential.useIpnsToken(async (token) => {
            const guard = pin && guardStartingTarget()
              ? (ipns: string) => guardFirstWrite(token, ipns, pin) : undefined;
            if (pinnedIpns) await guard?.(pinnedIpns);
            return provider.publishEnsListener({
              token,
              car,
              carSha256: receipt.carSha256,
              rootCid: receipt.rootCid,
              keyLabel: ensConfig.keyLabel,
              ...(pinnedIpns !== undefined ? { expectedIpns: pinnedIpns } : {}),
              allowCreate,
              allowLostPublishRecovery: !pin && !isSamePointerRepublish,
              expectedCurrentRootCid: guard ? undefined : needsBoth ? transition?.from ?? previous.rootCid :
                pin || state.targetConflict || priorWrite ? previous?.rootCid ?? priorWrite?.rootCid : undefined,
              allowCurrentDestination: needsBoth && (!!transition || alreadyShown),
              beforePublish: async ipns => {
                await requireAdmission();
                if (guard) {
                  await guard(ipns);
                  await assertCurrent();
                } else if (pin) {
                  await reserve(receipt.rootCid, switching ? pin(previous.ipns) : undefined)(ipns);
                } else await assertCurrent();
              },
              onKeyCreated: async (rawIpns) => {
                let createdIpns: string;
                try {
                  createdIpns = canonicalBareIpnsKey(
                    rawIpns,
                    "ens_mirror_provider_response_invalid",
                  );
                } catch {
                  throw new CommunityError(
                    "ens_mirror_provider_response_invalid",
                    502,
                  );
                }
                if (
                  effectivePinnedIpns !== undefined &&
                  createdIpns !== effectivePinnedIpns
                ) {
                  throw new CommunityError(
                    "ens_mirror_provider_response_invalid",
                    502,
                  );
                }
                effectivePinnedIpns = createdIpns;
                if (state.createdIpns !== createdIpns) {
                  const nextCreated: PersistedEnsMirrorJournal = {
                    ...state,
                    revision: state.revision + 1,
                    communityId: verifiedSelection.communityId,
                    canonicalOrigin: verifiedSelection.origin,
                    createdIpns,
                  };
                  await persist(nextCreated);
                  state = nextCreated;
                }
                await guard?.(createdIpns);
              },
              ...(input.fetcher ? { fetcher: input.fetcher } : {}),
            });
          });
        } catch (error) {
          const pending = state.pendingWrite;
          if (pending?.first && !pending.first.conflict && (targetChanged(error) ||
            (error instanceof EnsPublishTargetMismatch && error.rootCid !== pending.first.target))) {
            // A disagreement (including a mismatched readback) permanently
            // removes the starting target as an alternative to A.
            const next = { ...state, revision: state.revision + 1, pendingWrite: {
              ...pending, first: { ...pending.first, conflict: true as const },
            } };
            await persist(next);
            state = next;
          } else if (previous && targetChanged(error)) {
            targetIssue = "unconfirmed";
            await holdTargetConflict();
          }
          if (switching && installedTransition()) throw new CommunityError(UNCONFIRMED, 409);
          if (error instanceof CommunityError) throw error;
          return {
            action: "ens-publish",
            state: "unavailable",
            errorCode: classifyEnsPublishOutage(error),
          };
        }

        let publishedIpns: string;
        let publishedRootCid: string;
        try {
          insist(
            result !== null && typeof result === "object" && !Array.isArray(result),
            "ens_mirror_provider_response_invalid",
            502,
          );
          const candidate = result as { ipns?: unknown; rootCid?: unknown };
          publishedIpns = canonicalBareIpnsKey(
            candidate.ipns,
            "ens_mirror_provider_response_invalid",
          );
          publishedRootCid = canonicalBareCid(
            candidate.rootCid,
            "ens_mirror_provider_response_invalid",
          );
        } catch {
          throw new CommunityError("ens_mirror_provider_response_invalid", 502);
        }
        insist(
          publishedRootCid === receipt.rootCid,
          "ens_mirror_provider_response_invalid",
          502,
        );
        if (effectivePinnedIpns !== undefined) {
          insist(
            publishedIpns === effectivePinnedIpns,
            "ens_mirror_provider_response_invalid",
            502,
          );
        }

        const publishedAt = clock();
        // A legacy publication has no evidence excluding an earlier write.
        const publicationPin = previous && !state.publicationPin ? undefined : pin?.(publishedIpns);
        const next: PersistedEnsMirrorJournal = {
          ...state,
          revision: state.revision + 1,
          communityId: verifiedSelection.communityId,
          canonicalOrigin: verifiedSelection.origin,
          pendingWrite: afterRefresh(priorWrite, publishedRootCid, publicationPin),
          transition: state.transition && { ...state.transition, pending: false, observedOnly: undefined },
          targetConflict: undefined,
          publicationPin,
          published: {
            ipns: publishedIpns,
            rootCid: publishedRootCid,
            carSha256: receipt.carSha256,
            sourceCommit: receipt.sourceCommit,
            publishedAt,
            ttlSeconds: IPNS_PUBLISH_TTL_SECONDS,
          },
          check: state.published?.ipns === publishedIpns ? state.check : null,
          renewal: {
            lastAttemptAt: publishedAt,
            lastSuccessAt: publishedAt,
            lastFailureAt: null,
            lastErrorCode: null,
            consecutiveFailures: 0,
            nextRetryAt: null,
          },
        };
        try {
          await persist(next);
          state = next;
          targetIssue = undefined;
        } catch (error) {
          if (switching) throw new CommunityError(UNCONFIRMED, 409);
          throw error;
        }

        const admission = await readAdmission(verifiedSelection);
        return {
          action: "ens-publish",
          state: "published",
          ens: state.ens!,
          ipns: publishedIpns,
          rootCid: publishedRootCid,
          mirrorAdmission: admission.state,
        };
      }

      if (action === "ens-check") {
        exact(body, []);
        insist(
          state.ens !== null && state.published !== null,
          "ens_mirror_not_published",
          409,
        );
        await observeTarget();
        const checkedAt = clock();
        let rawResult: unknown;
        let providerFailed = false;
        try {
          rawResult = await provider.checkEnsContent({
            ens: state.ens,
            ipns: state.published.ipns,
            rpcUrl: ensConfig.rpcUrl,
            ...(input.fetcher ? { fetcher: input.fetcher } : {}),
          });
        } catch {
          providerFailed = true;
        }
        let outcome: EnsCheckOutcome;
        if (providerFailed) {
          outcome = "unavailable";
        } else {
          insist(
            rawResult === "found" ||
              rawResult === "missing" ||
              rawResult === "elsewhere",
            "ens_mirror_provider_response_invalid",
            502,
          );
          outcome = rawResult;
        }

        const next: PersistedEnsMirrorJournal = {
          ...state,
          revision: state.revision + 1,
          check: { outcome, checkedAt },
        };
        await persist(next);
        state = next;

        const admission = await readAdmission(verifiedSelection);
        return {
          action: "ens-check",
          state: "checked",
          outcome,
          mirrorAdmission: admission.state,
          checkedAt,
        };
      }

      insist(false, "unknown_web2_action", 404);
    } finally {
      writers.delete(directory);
    }
  }

  async function recordRenewalFailure(
    now: number,
    errorCode: EnsPublishOutageCode,
    initialRetrySeconds: number,
    maxRetrySeconds: number,
    conflict = false,
  ): Promise<EnsMirrorRenewalTickResult> {
    const consecutiveFailures = (state.renewal?.consecutiveFailures ?? 0) + 1;
    const retryDelay = computeNextRenewalRetrySeconds(
      consecutiveFailures,
      initialRetrySeconds,
      maxRetrySeconds,
    );
    const nextRetryAt = now + retryDelay;
    // Save the owner hold and the failure notice in the same journal revision.
    if (conflict) {
      targetIssue = "unconfirmed";
      state = withTargetConflict();
    }
    const next: PersistedEnsMirrorJournal = {
      ...state,
      revision: state.revision + 1,
      renewal: {
        lastAttemptAt: now,
        lastSuccessAt:
          state.renewal?.lastSuccessAt ?? state.published?.publishedAt ?? null,
        lastFailureAt: now,
        lastErrorCode: errorCode,
        consecutiveFailures,
        nextRetryAt,
      },
    };
    try {
      await persist(next);
      state = next;
    } catch {
      // If lease was lost or disk persist failed, do not advance state dishonestly.
    }
    return { outcome: "failed", errorCode, nextCheckAt: nextRetryAt };
  }

  let scheduler: ReturnType<typeof createEnsMirrorRenewalScheduler>;

  async function renewIfDue(
    overrides?: EnsMirrorRenewalSchedulerOptions,
  ): Promise<EnsMirrorRenewalTickResult> {
    const opts = { ...input.renewal, ...overrides };
    const refreshIntervalSeconds =
      opts.refreshIntervalSeconds ?? IPNS_REFRESH_INTERVAL_SECONDS;
    const initialRetrySeconds =
      opts.initialRetrySeconds ?? IPNS_RENEWAL_RETRY_INITIAL_SECONDS;
    const maxRetrySeconds =
      opts.maxRetrySeconds ?? IPNS_RENEWAL_RETRY_MAX_SECONDS;

    if (scheduler.isStopped()) {
      return { outcome: "skipped", reason: "stopped" };
    }
    if (writers.has(directory)) {
      return { outcome: "skipped", reason: "busy" };
    }
    writers.add(directory);
    try {
      if (input.lease) {
        try {
          await input.lease.assertHeld();
        } catch {
          return { outcome: "skipped", reason: "lease_unavailable" };
        }
      }
      if (
        !state.ens ||
        !state.published ||
        !state.communityId ||
        !state.canonicalOrigin
      ) {
        return { outcome: "skipped", reason: "not_published" };
      }
      await observeTarget();
      const change = unsettled;
      if (!change && (targetIssue || (state.transition?.pending && !doubtWhileWaiting()) || blocked(state.published.rootCid))) {
        return { outcome: "skipped", reason: UNCONFIRMED };
      }
      const published = change && targetIssue === "destination" ? { ...state.published, rootCid: receipt.rootCid,
        carSha256: receipt.carSha256, sourceCommit: receipt.sourceCommit } : state.published;
      // The journal cannot reserve a write of the old page while the new one is ordered.
      const ordered = change && state.published.rootCid === change.from;
      const waiting = published.rootCid !== receipt.rootCid;
      if (
        state.canonicalOrigin !== receipt.canonicalOrigin ||
        state.communityId.toLowerCase() !==
          receipt.expectedCommunityId.toLowerCase() ||
        (waiting ? !state.publicationPin :
          published.carSha256 !== receipt.carSha256 ||
          published.sourceCommit !== receipt.sourceCommit)
      ) {
        return { outcome: "skipped", reason: "receipt_mismatch" };
      }

      const now = clock();
      // An unanswered write of the new page can still arrive. Never follow it closely with the old one.
      const dueAt = Math.max(published.publishedAt + refreshIntervalSeconds,
        ordered && waiting ? change.startedAt + LATE_WRITE_SECONDS : 0);
      if (now < dueAt) {
        return { outcome: "not_due", nextCheckAt: dueAt };
      }
      if (
        state.renewal?.nextRetryAt !== null &&
        state.renewal?.nextRetryAt !== undefined &&
        now < state.renewal.nextRetryAt
      ) {
        return { outcome: "backoff", nextCheckAt: state.renewal.nextRetryAt };
      }

      let verifiedPolicy: boolean;
      try {
        await input.verifyAdmission?.();
        verifiedPolicy = !!(await verifyPages(waiting || !!change));
      } catch {
        return { outcome: "skipped", reason: "admission_invalid" };
      }

      const admission = await readAdmission({
        communityId: state.communityId,
        origin: state.canonicalOrigin,
      }, published.rootCid);
      if (admission.state !== "admitted" ||
        (waiting && !admission.activeMirrors?.includes(published.rootCid))) {
        return {
          outcome: "skipped",
          reason:
            admission.state === "pending"
              ? "mirror_pending"
              : "origin_unavailable",
        };
      }

      if (
        ensConfig.expectedIpns &&
        published.ipns !== ensConfig.expectedIpns
      ) {
        return await recordRenewalFailure(
          now,
          "ens_mirror_ipns_key_custody_conflict",
          initialRetrySeconds,
          maxRetrySeconds,
        );
      }

      const expectedIpns = published.ipns;
      const expectedRootCid = published.rootCid;
      const priorWrite = state.pendingWrite;
      let result: unknown;
      try {
        result = await input.ipnsCredential.useIpnsToken(async (token) =>
          provider.republishEnsListener({
            token,
            rootCid: expectedRootCid,
            keyLabel: ensConfig.keyLabel,
            expectedIpns,
            expectedCurrentRootCid: waiting || state.transition || state.pendingWrite ||
              input.listenerPolicies?.installed.policy.body.target?.ensPageChange?.keepPublished ? expectedRootCid : undefined,
            // A verified legacy page can reserve a write without acquiring a pin.
            beforePublish: verifiedPolicy && !ordered ? reserve(expectedRootCid) : assertCurrent,
            ...(input.fetcher ? { fetcher: input.fetcher } : {}),
          }),
        );
      } catch (error) {
        return await recordRenewalFailure(
          now,
          classifyEnsPublishOutage(error),
          initialRetrySeconds,
          maxRetrySeconds,
          targetChanged(error),
        );
      }

      let republishedIpns: string;
      let republishedRootCid: string;
      try {
        insist(
          result !== null && typeof result === "object" && !Array.isArray(result),
          "ens_mirror_provider_response_invalid",
          502,
        );
        const candidate = result as { ipns?: unknown; rootCid?: unknown };
        republishedIpns = canonicalBareIpnsKey(
          candidate.ipns,
          "ens_mirror_provider_response_invalid",
        );
        republishedRootCid = canonicalBareCid(
          candidate.rootCid,
          "ens_mirror_provider_response_invalid",
        );
        insist(
          republishedIpns === expectedIpns &&
            republishedRootCid === expectedRootCid,
          "ens_mirror_provider_response_invalid",
          502,
        );
      } catch {
        return await recordRenewalFailure(
          now,
          "ens_mirror_publish_unavailable",
          initialRetrySeconds,
          maxRetrySeconds,
        );
      }

      const publishedAt = clock();
      const next = refreshedJournal(published, priorWrite, publishedAt);
      // The owner ordered the new page, and this verified reply confirms it. A target that only
      // changed by itself still needs the owner.
      const settles = change && !waiting && !change.observedOnly;
      if (settles) Object.assign(next, { publicationPin: change.toPin, transition: { ...change, pending: false } });
      try {
        await persist(next);
        state = next;
        if (settles) targetIssue = undefined;
      } catch {
        return { outcome: "skipped", reason: "persist_failed" };
      }
      return {
        outcome: "renewed",
        ipns: republishedIpns,
        rootCid: republishedRootCid,
        publishedAt,
        nextCheckAt: publishedAt + refreshIntervalSeconds,
      };
    } finally {
      writers.delete(directory);
    }
  }

  if (trackingTarget() && !writers.has(directory)) {
    writers.add(directory);
    try {
      await observeTarget();
    } finally {
      writers.delete(directory);
    }
  }

  scheduler = createEnsMirrorRenewalScheduler({
    runOnce: renewIfDue,
    clock,
    defaults: input.renewal,
  });

  return {
    ...(receipt.schema === "pirate.member-offline-check/1" && {
      async readMemberPage() {
        await input.verifyAdmission!();
        const car = await input.checkedListener.loadCar();
        insist(createHash("sha256").update(car).digest("hex") === receipt.carSha256,
          "ens_mirror_car_digest_mismatch", 409);
        return structuredClone(receipt.member);
      },
    }),
    read,
    readAfterAction,
    syncView,
    act,
    renewIfDue,
    startRenewal: scheduler.start,
    stopRenewal: scheduler.stop,
  };
}

export type Web2EnsMirrorSetup = Awaited<
  ReturnType<typeof createWeb2EnsMirrorSetup>
>;
