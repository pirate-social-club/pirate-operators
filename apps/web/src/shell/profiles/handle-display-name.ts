import type { ProfileMutation } from "../../../../../packages/community-profile/contracts.ts";
import type { HandleStepState } from "../handle-step.ts";
import type { ProfileControllerState, ProfileIdentity } from "./controller.ts";

export interface HandleDisplayNameSyncController {
  readonly state: ProfileControllerState;
  readonly hasPending: boolean;
  load(): Promise<void>;
  save(
    fields: Omit<ProfileMutation, "mutationId" | "expectedRevision">,
  ): Promise<void>;
}

const isEmptyDisplayName = (value: string | null) =>
  value === null || value.trim() === "";

/** Writes a consumed `.pirate` handle into an empty community profile
 * `displayName` through the existing owner profile mutation. Idempotent per
 * session and handle; on an expectedRevision conflict, re-reads once and
 * writes once only if `displayName` is still empty. Never overwrites a
 * non-empty `displayName`, never backfills a profile held after return,
 * and never retries in a loop. */
export function createHandleDisplayNameSync(
  options: {
    onSynced?: () => void;
  } = {},
) {
  let attemptedKey = "";
  let inFlight = false;

  return {
    reset() {
      attemptedKey = "";
      inFlight = false;
    },
    async sync(input: {
      communityId: string;
      identity: ProfileIdentity | null;
      handleOwner: string | null;
      handle: HandleStepState;
      profile: ProfileControllerState;
      controller: HandleDisplayNameSyncController | undefined;
    }): Promise<boolean> {
      const { communityId, identity, handleOwner, handle, profile, controller } =
        input;
      if (
        inFlight ||
        !communityId ||
        !identity ||
        !handleOwner ||
        handle.owner !== handleOwner ||
        handle.claim?.state !== "consumed" ||
        !controller ||
        controller.hasPending ||
        profile.mutation !== "idle" ||
        profile.view.kind !== "ready"
      ) {
        return false;
      }
      const owner = profile.view.owner;
      if (
        owner.communityId !== communityId ||
        owner.profile.authorId !== identity.authorId ||
        !isEmptyDisplayName(owner.profile.displayName)
      ) {
        return false;
      }
      const claimedName = handle.claim.name.trim();
      if (!claimedName || [...claimedName].length > 80) {
        return false;
      }
      const attemptKey = JSON.stringify([
        communityId,
        identity.scopeKey,
        identity.authorId,
        identity.csrf,
        claimedName,
      ]);
      if (attemptKey === attemptedKey) {
        return false;
      }
      if (owner.profile.returnHeld === true) {
        attemptedKey = attemptKey;
        return false;
      }
      const isSynced = (state: ProfileControllerState) =>
        state.mutation === "idle" &&
        state.view.kind === "ready" &&
        state.view.owner.communityId === communityId &&
        state.view.owner.profile.authorId === identity.authorId &&
        state.view.owner.profile.displayName === claimedName;

      attemptedKey = attemptKey;
      inFlight = true;
      try {
        await controller.save({
          displayName: claimedName,
          bio: owner.profile.bio,
          avatarRef: owner.profile.avatarRef,
          coverRef: owner.profile.coverRef,
        });
        if (isSynced(controller.state)) {
          options.onSynced?.();
          return true;
        }
        if (controller.state.mutation !== "conflict" || controller.hasPending) {
          return false;
        }
        // Single bounded recovery for an expectedRevision conflict: re-read
        // once, and retry once only if revision moved and displayName is still empty.
        await controller.load();
        const reloaded = controller.state;
        if (
          controller.hasPending ||
          reloaded.view.kind !== "ready" ||
          reloaded.view.owner.communityId !== communityId ||
          reloaded.view.owner.profile.authorId !== identity.authorId ||
          reloaded.view.owner.profile.returnHeld === true ||
          reloaded.view.owner.profile.revision === owner.profile.revision ||
          !isEmptyDisplayName(reloaded.view.owner.profile.displayName)
        ) {
          return false;
        }
        await controller.save({
          displayName: claimedName,
          bio: reloaded.view.owner.profile.bio,
          avatarRef: reloaded.view.owner.profile.avatarRef,
          coverRef: reloaded.view.owner.profile.coverRef,
        });
        if (isSynced(controller.state)) {
          options.onSynced?.();
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        inFlight = false;
      }
    },
  };
}
