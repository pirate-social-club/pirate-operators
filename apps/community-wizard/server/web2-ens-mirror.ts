import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Hex } from "viem";
import {
  bytes32,
  CommunityError,
  exact,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { httpsOrigin } from "../../../packages/community/manifest-core.ts";
import {
  checkEnsContent,
  publishEnsListener,
  republishEnsListener,
} from "./ens-listener.ts";
import {
  canonicalBareCid,
  canonicalBareIpnsKey,
  canonicalEnsName,
  classifyEnsPublishOutage,
  COMMIT_HEX_RE,
  createOriginMirrorAdmissionVerifier,
  parseCheckedListenerReceipt,
  SHA256_HEX_RE,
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

export {
  canonicalBareCid,
  canonicalBareIpnsKey,
  canonicalEnsName,
  classifyEnsPublishOutage,
  createOriginMirrorAdmissionVerifier,
  mergePreservedMirrors,
  mirrorsForNewPage,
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
  publishedStale?: boolean;
  /** Whole seconds that the published record stays valid, 0 once it ran out.
   * By the server's clock. Absent before the first publish. */
  validForSeconds?: number;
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

/** What the server recorded about the page under the ENS name. */
export interface PersistedEnsMirrorJournal {
  schema: "pirate.web2-ens-mirror-original/1";
  revision: number;
  communityId: Hex | null;
  canonicalOrigin: string | null;
  ens: string | null;
  createdIpns?: string | null;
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

export interface Web2EnsMirrorInputs {
  directory: string;
  lease?: { assertHeld(): Promise<void> };
  ipnsCredential: {
    isConfigured(): Promise<boolean>;
    useIpnsToken<T>(action: (token: string) => Promise<T>): Promise<T>;
  };
  checkedListener: {
    receipt: CheckedListenerReceipt;
    loadCar(): Promise<Uint8Array>;
  };
  ensConfig: Web2EnsMirrorConfig;
  mirrorAdmission?: MirrorAdmissionVerifier;
  /** The pages that the host's signed policy lists. After an upgrade it names
   * the published page too, which is then renewed until the owner publishes the
   * installed one. Without it only the installed page is renewed. */
  signedMirrors?: () => Promise<readonly string[]>;
  verifyAdmission?: () => Promise<void>;
  provider?: EnsListenerProvider;
  fetcher?: typeof fetch;
  clock?: () => number;
  renewal?: EnsMirrorRenewalSchedulerOptions;
  /** Called when no saved state exists, on a first start or after a loss. */
  onEmptyState?: () => void;
}

export const ENS_MIRROR_JOURNAL = "web2-ens-mirror-original.json";
export const MAX_JOURNAL_BYTES = 65_536;

export function validateJournal(raw: unknown): PersistedEnsMirrorJournal {
  const row = object(raw);
  const allowedKeys = [
    "schema",
    "revision",
    "communityId",
    "canonicalOrigin",
    "ens",
    ...(Object.hasOwn(row, "createdIpns") ? ["createdIpns"] : []),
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
    published,
    check,
    ...(renewal !== null ? { renewal } : {}),
  };
}

/** Throws a fixed code when its own directory or saved state is unusable. The
 * host then runs without the mirror, so nothing is published. The damaged file
 * stays as it is for the operator. */
export async function createWeb2EnsMirrorSetup(input: Web2EnsMirrorInputs) {
  const receipt = parseCheckedListenerReceipt(input.checkedListener.receipt);
  const ensConfig = validateEnsMirrorConfig(input.ensConfig);
  const provider: Required<EnsListenerProvider> = input.provider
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
  const journalPath = join(directory, ENS_MIRROR_JOURNAL);

  async function persist(next: PersistedEnsMirrorJournal): Promise<void> {
    if (input.lease) await input.lease.assertHeld();
    const tmpPath = join(
      directory,
      `.web2-ens-mirror-original.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
    );
    const handle = await open(tmpPath, "wx", 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(next) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmpPath, journalPath);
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

  let state: PersistedEnsMirrorJournal;
  try {
    const meta = await lstat(journalPath);
    insist(
      meta.isFile() &&
        !meta.isSymbolicLink() &&
        meta.nlink === 1 &&
        meta.uid === process.getuid!() &&
        !(meta.mode & 0o077) &&
        meta.size <= MAX_JOURNAL_BYTES,
      "web2_ens_mirror_original_unreadable",
      503,
    );
    const text = await readFile(journalPath, "utf8");
    try {
      state = validateJournal(JSON.parse(text));
    } catch {
      throw new CommunityError("web2_ens_mirror_original_changed", 503);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
    await persist(state);
  }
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

  function validity(published: PersistedEnsMirrorJournal["published"]) {
    if (!published) return {};
    const ttl = published.ttlSeconds ?? LEGACY_IPNS_PUBLISH_TTL_SECONDS;
    return {
      validForSeconds: Math.max(0, Math.floor(published.publishedAt + ttl - clock())),
    };
  }

  /** The published page is the installed one, or an earlier one that the host's
   * signed policy still lists. The saved state alone is no proof. */
  async function mayRenew(
    published: NonNullable<PersistedEnsMirrorJournal["published"]>,
  ): Promise<boolean> {
    if (published.rootCid === receipt.rootCid)
      return (
        published.carSha256 === receipt.carSha256 &&
        published.sourceCommit === receipt.sourceCommit
      );
    try {
      return (await input.signedMirrors?.())?.includes(published.rootCid) ?? false;
    } catch {
      return false;
    }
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
    const publishedStale = Boolean(
      published &&
        clock() - published.publishedAt >=
          (published.ttlSeconds ?? LEGACY_IPNS_PUBLISH_TTL_SECONDS),
    );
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
      publishedStale,
      ...validity(published),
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
    // A projection refresh changes only local readiness. Keep the prior
    // admission observation without a second request to the canonical app.
    // A site that did not list the page yet is asked again.
    if (outcome.action === "ens-refresh" && cached?.checkedListener &&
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
    const publishedStale = Boolean(
      published &&
        clock() - published.publishedAt >=
          (published.ttlSeconds ?? LEGACY_IPNS_PUBLISH_TTL_SECONDS),
    );
    return {
      ...cached,
      state: published ? "published" : "idle",
      ens,
      ipns: published?.ipns ?? null,
      published: published ? { ...published } : null,
      publishedStale,
      ...validity(published),
      renewal: renewal ? { ...renewal } : null,
      check: check ? { ...check } : null,
    };
  }

  let busy = false;

  async function act(
    action: string,
    body: Record<string, unknown>,
    selection: Web2EnsMirrorSelection | null,
  ): Promise<Web2EnsMirrorOutcome> {
    insist(!busy, "web2_ens_mirror_busy", 409);
    busy = true;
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
        return {
          action,
          state: "refreshed",
          storageReady: await input.ipnsCredential.isConfigured(),
        };
      }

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
        exact(body, [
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
        insist(
          body.expectedRootCid === receipt.rootCid &&
            body.expectedCarSha256 === receipt.carSha256,
          "ens_mirror_receipt_changed",
          409,
        );
        if (input.verifyAdmission) {
          await input.verifyAdmission();
        }

        const persistedIpns =
          state.published?.ipns ?? state.createdIpns ?? undefined;
        if (
          persistedIpns &&
          ensConfig.expectedIpns &&
          persistedIpns !== ensConfig.expectedIpns
        ) {
          return {
            action: "ens-publish",
            state: "unavailable",
            errorCode: "ens_mirror_ipns_key_custody_conflict",
          };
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

        const pinnedIpns =
          state.published?.ipns ?? state.createdIpns ?? ensConfig.expectedIpns;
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

        let effectivePinnedIpns = pinnedIpns;
        let result: unknown;
        try {
          result = await input.ipnsCredential.useIpnsToken(async (token) =>
            provider.publishEnsListener({
              token,
              car,
              carSha256: receipt.carSha256,
              rootCid: receipt.rootCid,
              keyLabel: ensConfig.keyLabel,
              ...(pinnedIpns !== undefined ? { expectedIpns: pinnedIpns } : {}),
              allowCreate,
              allowLostPublishRecovery: !isSamePointerRepublish,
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
              },
              ...(input.fetcher ? { fetcher: input.fetcher } : {}),
            }),
          );
        } catch (error) {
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
        const next: PersistedEnsMirrorJournal = {
          ...state,
          revision: state.revision + 1,
          communityId: verifiedSelection.communityId,
          canonicalOrigin: verifiedSelection.origin,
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
        await persist(next);
        state = next;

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
      busy = false;
    }
  }

  async function recordRenewalFailure(
    now: number,
    errorCode: EnsPublishOutageCode,
    initialRetrySeconds: number,
    maxRetrySeconds: number,
  ): Promise<EnsMirrorRenewalTickResult> {
    const consecutiveFailures = (state.renewal?.consecutiveFailures ?? 0) + 1;
    const retryDelay = computeNextRenewalRetrySeconds(
      consecutiveFailures,
      initialRetrySeconds,
      maxRetrySeconds,
    );
    const nextRetryAt = now + retryDelay;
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
    if (busy) {
      return { outcome: "skipped", reason: "busy" };
    }
    busy = true;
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
      if (
        state.canonicalOrigin !== receipt.canonicalOrigin ||
        state.communityId.toLowerCase() !==
          receipt.expectedCommunityId.toLowerCase() ||
        !(await mayRenew(state.published))
      ) {
        return { outcome: "skipped", reason: "receipt_mismatch" };
      }

      const now = clock();
      const dueAt = state.published.publishedAt + refreshIntervalSeconds;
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

      if (input.verifyAdmission) {
        try {
          await input.verifyAdmission();
        } catch {
          return { outcome: "skipped", reason: "admission_invalid" };
        }
      }

      const admission = await readAdmission(
        { communityId: state.communityId, origin: state.canonicalOrigin },
        state.published.rootCid,
      );
      if (admission.state !== "admitted") {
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
        state.published.ipns !== ensConfig.expectedIpns
      ) {
        return await recordRenewalFailure(
          now,
          "ens_mirror_ipns_key_custody_conflict",
          initialRetrySeconds,
          maxRetrySeconds,
        );
      }

      const expectedIpns = state.published.ipns;
      const expectedRootCid = state.published.rootCid;
      let result: unknown;
      try {
        result = await input.ipnsCredential.useIpnsToken(async (token) =>
          provider.republishEnsListener({
            token,
            rootCid: expectedRootCid,
            keyLabel: ensConfig.keyLabel,
            expectedIpns,
            ...(input.fetcher ? { fetcher: input.fetcher } : {}),
          }),
        );
      } catch (error) {
        return await recordRenewalFailure(
          now,
          classifyEnsPublishOutage(error),
          initialRetrySeconds,
          maxRetrySeconds,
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
      const next: PersistedEnsMirrorJournal = {
        ...state,
        revision: state.revision + 1,
        published: {
          ...state.published,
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
      try {
        await persist(next);
        state = next;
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
      busy = false;
    }
  }

  scheduler = createEnsMirrorRenewalScheduler({
    runOnce: renewIfDue,
    clock,
    defaults: input.renewal,
  });

  return {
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
