import { exact, insist } from "../../../packages/community/common.ts";
import type {
  CommunityMediaStorage,
  StorageDeclineReason,
} from "../../../deploy/linux/community-media-storage.ts";

export type { StorageDeclineReason } from "../../../deploy/linux/community-media-storage.ts";

/** Wizard-facing orchestration of the community media credential vault. The
 * vault is the durable record, so this module keeps no journal of its own:
 * refresh and restart recovery read the committed generations back exactly,
 * and an interrupted save is recovered through the operator-held request id
 * without the token ever being asked for again. No secret value appears in
 * any view or outcome. */
export interface Web2MediaStorageView {
  state: "empty" | "saved";
  generation?: number;
  savedAt?: number;
  pinCount?: number;
  checkedAt?: number;
  observation?: {
    outcome: "ok" | "declined" | "unavailable";
    checkedAt: number;
    pinCount?: number;
  };
  /** True when the active storage does not yet hold every community configuration file. */
  configurationMissing?: boolean;
  /** True on a returned site before the first storage key has been saved. */
  returning?: true;
  recoveryBlocked?: true;
  needsResave?: true;
  unverified?: true;
  pendingRemovals?: string[];
}

/** The typed result of a storage action, part of the public view contract.
 * The browser reads it without casts; no secret material is ever present. */
export type Web2StorageOutcome =
  | { action: "storage-save"; state: "saved"; generation: number; recovered: boolean; notRemoved?: string[] }
  | { action: "storage-save"; state: "declined"; reason?: StorageDeclineReason }
  | { action: "storage-save"; state: "unavailable"; unreadable?: true }
  | { action: "storage-save"; state: "other-bucket"; bucket?: string }
  | { action: "storage-reconcile"; state: "saved"; generation: number; notRemoved?: string[] }
  | { action: "storage-reconcile"; state: "not-saved" }
  | { action: "storage-check"; state: "ok"; pinCount?: number }
  | { action: "storage-check"; state: "declined"; reason?: StorageDeclineReason }
  | { action: "storage-check"; state: "unavailable" };

export function createWeb2StorageSetup(input: {
  storage: CommunityMediaStorage | null;
}) {
  async function read(): Promise<Web2MediaStorageView | null> {
    if (!input.storage) return null;
    const status = await input.storage.status(true);
    if (!status) return input.storage.isReturning()
      ? { state: "empty", returning: true, ...(input.storage.recoveryBlocked() ? { recoveryBlocked: true } : {}) }
      : { state: "empty" };
    return {
      state: "saved",
      generation: status.generation,
      ...(status.needsResave ? { needsResave: true } : {}),
      ...(status.unverified ? { unverified: true } : {}),
      ...(status.pendingRemovals ? { pendingRemovals: status.pendingRemovals } : {}),
      savedAt: status.savedAt,
      ...(status.check.pinCount === undefined
        ? {}
        : { pinCount: status.check.pinCount }),
      checkedAt: status.check.checkedAt,
      observation: structuredClone(status.observation),
    };
  }
  return {
    read,
    async act(
      action: string,
      body: Record<string, unknown>,
      options?: {
        beforeCommit?: (candidate: { token: string; generation: number }) => Promise<void>;
      },
    ): Promise<Web2StorageOutcome> {
      insist(input.storage, "media_storage_unavailable", 503);
      if (action === "storage-save") {
        // Only the second choice after a refusal carries the last field.
        exact(body, ["token", "requestId", "baseGeneration", ...("oldStorageGone" in body ? ["oldStorageGone"] : [])]);
        insist(
          (!("oldStorageGone" in body) || (body.oldStorageGone === true && body.baseGeneration === null)) &&
          typeof body.token === "string" &&
            typeof body.requestId === "string" &&
            (body.baseGeneration === null ||
              (Number.isSafeInteger(body.baseGeneration) &&
                (body.baseGeneration as number) > 0)),
          "media_storage_input_invalid",
        );
        const outcome = await input.storage.checkAndSave({
          requestId: body.requestId,
          token: body.token,
          baseGeneration: body.baseGeneration as number | null,
          ...(body.oldStorageGone ? { oldStorageGone: true } : {}),
          ...(options?.beforeCommit ? { beforeCommit: options.beforeCommit } : {}),
        });
        return { action, ...outcome } as Web2StorageOutcome;
      }
      if (action === "storage-reconcile") {
        exact(body, ["requestId"]);
        insist(typeof body.requestId === "string", "media_storage_input_invalid");
        const outcome = await input.storage.reconcile({
          requestId: body.requestId,
        });
        return { action, ...outcome } as Web2StorageOutcome;
      }
      if (action === "storage-check") {
        exact(body, []);
        const outcome = await input.storage.recheckActive();
        insist(
          outcome.state !== "missing",
          "media_storage_credential_missing",
          409,
        );
        return { action, ...outcome } as Web2StorageOutcome;
      }
      insist(false, "unknown_web2_action", 404);
    },
  };
}
export type Web2StorageSetup = ReturnType<typeof createWeb2StorageSetup>;
