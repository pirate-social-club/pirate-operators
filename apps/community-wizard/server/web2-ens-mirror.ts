import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Hex } from "viem";
import type { CommunityMediaStorage } from "../../../deploy/linux/community-media-storage.ts";
import {
  bytes32,
  CommunityError,
  exact,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { httpsOrigin } from "../../../packages/community/manifest-core.ts";
import { checkEnsContent, publishEnsListener } from "./ens-listener.ts";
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

export interface Web2EnsMirrorSelection {
  communityId: Hex;
  origin: string;
}

export const IPNS_PUBLISH_TTL_SECONDS = 48 * 60 * 60;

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
  } | null;
  publishedStale?: boolean;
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

interface PersistedEnsMirrorJournal {
  schema: "pirate.web2-ens-mirror-original/1";
  revision: number;
  communityId: Hex | null;
  canonicalOrigin: string | null;
  ens: string | null;
  published: {
    ipns: string;
    rootCid: string;
    carSha256: string;
    sourceCommit: string;
    publishedAt: number;
  } | null;
  check: {
    outcome: EnsCheckOutcome;
    checkedAt: number;
  } | null;
}

export interface Web2EnsMirrorInputs {
  directory: string;
  lease?: { assertHeld(): Promise<void> };
  mediaStorage: Pick<CommunityMediaStorage, "useToken" | "status"> | null;
  checkedListener: {
    receipt: CheckedListenerReceipt;
    loadCar(): Promise<Uint8Array>;
  };
  ensConfig: Web2EnsMirrorConfig;
  mirrorAdmission?: MirrorAdmissionVerifier;
  provider?: EnsListenerProvider;
  fetcher?: typeof fetch;
  clock?: () => number;
}

const MAX_JOURNAL_BYTES = 65_536;

function validateJournal(raw: unknown): PersistedEnsMirrorJournal {
  const row = object(raw);
  exact(row, [
    "schema",
    "revision",
    "communityId",
    "canonicalOrigin",
    "ens",
    "published",
    "check",
  ]);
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
  let published: PersistedEnsMirrorJournal["published"] = null;
  if (row.published !== null) {
    const pub = object(row.published);
    exact(pub, ["ipns", "rootCid", "carSha256", "sourceCommit", "publishedAt"]);
    insist(
      typeof pub.carSha256 === "string" &&
        SHA256_HEX_RE.test(pub.carSha256) &&
        typeof pub.sourceCommit === "string" &&
        COMMIT_HEX_RE.test(pub.sourceCommit) &&
        Number.isSafeInteger(pub.publishedAt) &&
        (pub.publishedAt as number) > 0,
      "web2_ens_mirror_original_changed",
      503,
    );
    published = {
      ipns: canonicalBareIpnsKey(pub.ipns, "web2_ens_mirror_original_changed"),
      rootCid: canonicalBareCid(pub.rootCid, "web2_ens_mirror_original_changed"),
      carSha256: pub.carSha256,
      sourceCommit: pub.sourceCommit,
      publishedAt: pub.publishedAt as number,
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
  return {
    schema: "pirate.web2-ens-mirror-original/1",
    revision: row.revision as number,
    communityId,
    canonicalOrigin,
    ens,
    published,
    check,
  };
}

export async function createWeb2EnsMirrorSetup(input: Web2EnsMirrorInputs) {
  const receipt = parseCheckedListenerReceipt(input.checkedListener.receipt);
  const ensConfig = validateEnsMirrorConfig(input.ensConfig);
  const provider: EnsListenerProvider = input.provider ?? {
    publishEnsListener,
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
    state = validateJournal(JSON.parse(await readFile(journalPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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

  async function isStorageReady(): Promise<boolean> {
    if (!input.mediaStorage) return false;
    try {
      const status = await input.mediaStorage.status();
      return Boolean(status && status.observation.outcome !== "declined");
    } catch {
      return false;
    }
  }

  async function readAdmission(
    selection: Web2EnsMirrorSelection | null,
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
      rootCid: receipt.rootCid,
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
    const storageReady = await isStorageReady();
    const usableState =
      matched && selection !== null && stateMatchesSelection(selection);
    const published = usableState ? state.published : null;
    const ens = usableState ? state.ens : null;
    const check = usableState ? state.check : null;
    const publishedStale = Boolean(
      published && clock() - published.publishedAt >= IPNS_PUBLISH_TTL_SECONDS,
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

      if (action === "ens-select") {
        exact(body, ["ens"]);
        const ens = canonicalEnsName(body.ens);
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
        insist(input.mediaStorage !== null, "media_storage_unavailable", 503);

        if (
          state.published?.ipns &&
          ensConfig.expectedIpns &&
          state.published.ipns !== ensConfig.expectedIpns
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

        const pinnedIpns = state.published?.ipns ?? ensConfig.expectedIpns;
        const allowCreate = state.published?.ipns ? false : ensConfig.allowCreate;

        let result: unknown;
        try {
          result = await input.mediaStorage.useToken(async (token) =>
            provider.publishEnsListener({
              token,
              car,
              carSha256: receipt.carSha256,
              rootCid: receipt.rootCid,
              keyLabel: ensConfig.keyLabel,
              ...(pinnedIpns !== undefined ? { expectedIpns: pinnedIpns } : {}),
              allowCreate,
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
        if (pinnedIpns !== undefined) {
          insist(
            publishedIpns === pinnedIpns,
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
          },
          check: state.published?.ipns === publishedIpns ? state.check : null,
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

  return { read, act };
}

export type Web2EnsMirrorSetup = Awaited<
  ReturnType<typeof createWeb2EnsMirrorSetup>
>;
