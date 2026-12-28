import type {
  OwnerProfile,
  ProfileMutation,
  ProfileMutationReceipt,
} from "../../../../../packages/community-profile/contracts.ts";
import { ProfileRequestError, type ProfileClient } from "./client.ts";
export interface ProfileIdentity {
  authorId: string;
  csrf: string;
  scopeKey: string;
}
export type OwnerProfileState =
  | { kind: "loading" | "anonymous" | "unavailable" }
  | { kind: "ready"; owner: OwnerProfile };
export interface ProfileControllerState {
  view: OwnerProfileState;
  mutation: "idle" | "saving" | "unknown" | "conflict" | "media-unavailable";
}

/** Private memory belongs to one captured authenticated session, never storage. */
export function createProfileController(options: {
  client: ProfileClient;
  identity: () => ProfileIdentity | null;
  changed: (state: ProfileControllerState) => void;
  onForbidden?: () => void;
  onUnauthorized?: () => void;
}) {
  let state: ProfileControllerState = {
    view: { kind: "loading" },
    mutation: "idle",
  };
  let scope = "",
    generation = 0,
    alive = true,
    request: AbortController | undefined;
  let pending: Readonly<ProfileMutation> | null = null;
  const key = () => {
    const value = options.identity();
    return value
      ? `${value.scopeKey}:${value.authorId}:${value.csrf}`
      : "anonymous";
  };
  const emit = (next: ProfileControllerState) => {
    state = next;
    options.changed(next);
  };
  const reset = () => {
    generation++;
    request?.abort();
    request = undefined;
    pending = null;
    emit({ view: { kind: "loading" }, mutation: "idle" });
  };
  const sync = () => {
    const next = key();
    if (next !== scope) {
      scope = next;
      reset();
    }
  };
  const start = () => {
    sync();
    request?.abort();
    request = new AbortController();
    const captured = key(),
      revision = ++generation;
    return {
      signal: request.signal,
      current: () =>
        alive &&
        revision === generation &&
        captured === key() &&
        !request?.signal.aborted,
    };
  };
  const apply = (receipt: ProfileMutationReceipt) => {
    const identity = options.identity();
    if (
      !identity ||
      receipt.mutationId !== pending?.mutationId ||
      receipt.profile.authorId !== identity.authorId ||
      state.view.kind !== "ready" ||
      receipt.profile.communityId !== state.view.owner.communityId
    )
      throw new ProfileRequestError(503, "profile_authority_changed");
    const owner = {
      ...state.view.owner,
      profile:
        receipt.profile.revision < state.view.owner.profile.revision
          ? state.view.owner.profile
          : receipt.profile,
    };
    pending = null;
    emit({ view: { kind: "ready", owner }, mutation: "idle" });
  };
  const load = async (loadOptions?: { notifyUnauthorized?: boolean }) => {
    const task = start(),
      identity = options.identity();
    emit({ ...state, view: { kind: "loading" } });
    try {
      const owner = await options.client.owner(task.signal);
      if (!task.current()) return;
      if (!identity || owner.profile.authorId !== identity.authorId)
        throw new ProfileRequestError(503, "profile_authority_changed");
      // Only a current, validated owner read resolves a revision conflict.
      // A missing save acknowledgement still needs its original receipt.
      emit({
        view: { kind: "ready", owner },
        mutation: state.mutation === "conflict" ? "idle" : state.mutation,
      });
    } catch (error) {
      if (task.current()) {
        emit({
          ...state,
          view: {
            kind:
              error instanceof ProfileRequestError && error.status === 401
                ? "anonymous"
                : "unavailable",
          },
        });
        if (
          error instanceof ProfileRequestError &&
          error.status === 401 &&
          loadOptions?.notifyUnauthorized !== false
        )
          options.onUnauthorized?.();
        if (error instanceof ProfileRequestError && error.status === 403)
          options.onForbidden?.();
      }
    }
  };
  /** True when the server had no room for the pictures, so nothing was saved. */
  const send = async (): Promise<boolean | undefined> => {
    sync();
    if (!pending || state.mutation === "saving" || state.view.kind !== "ready")
      return;
    const identity = options.identity(),
      body = pending;
    if (!identity) return;
    const task = start();
    emit({ ...state, mutation: "saving" });
    const recover = (error: unknown, writeRefusal = false) => {
      if (!task.current()) return;
      const definite =
        writeRefusal &&
        error instanceof ProfileRequestError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 401 &&
        error.status !== 403 &&
        error.status !== 408 &&
        error.status !== 429;
      if (definite) pending = null;
      const authorityLost =
        error instanceof ProfileRequestError &&
        (error.status === 401 || error.status === 403);
      emit({
        ...state,
        ...(authorityLost ? { view: { kind: "unavailable" as const } } : {}),
        mutation: definite ? "conflict" : "unknown",
      });
      if (error instanceof ProfileRequestError && error.status === 401)
        options.onUnauthorized?.();
      if (error instanceof ProfileRequestError && error.status === 403)
        options.onForbidden?.();
    };
    try {
      // A failed lookup says nothing about the original write. Keep its exact
      // body/id/revision and issue no PUT until a successful lookup resolves it.
      const known = await options.client.receipt(body.mutationId, task.signal);
      if (!task.current()) return;
      if (known !== null) {
        apply(known);
        return;
      }
    } catch (error) {
      recover(error);
      return;
    }
    let result: ProfileMutationReceipt;
    try {
      result = await options.client.save(body, identity.csrf, task.signal);
    } catch (error) {
      if (!task.current()) return;
      if (error instanceof ProfileRequestError) {
        // A refused PUT lets the editor correct the draft. A failed lookup
        // with the same code would say nothing about the original write.
        if (error.status === 409 && error.code === "profile_media_unavailable") {
          pending = null;
          emit({ ...state, mutation: "media-unavailable" });
          return;
        }
        if (error.status === 429 && error.code === "media_capacity_full") {
          pending = null;
          emit({ ...state, mutation: "idle" });
          return true;
        }
      }
      recover(error, true);
      return;
    }
    if (!task.current()) return;
    try {
      apply(result);
    } catch (error) {
      recover(error);
    }
  };
  return {
    get state() {
      return key() === scope
        ? state
        : { view: { kind: "loading" as const }, mutation: "idle" as const };
    },
    get hasPending() {
      return key() === scope && pending !== null;
    },
    sync,
    load,
    async save(
      fields: Omit<ProfileMutation, "mutationId" | "expectedRevision">,
    ) {
      sync();
      if (
        pending ||
        state.mutation === "conflict" ||
        state.view.kind !== "ready" ||
        !options.identity()
      )
        throw new Error("profile_save_unavailable");
      pending = Object.freeze({
        ...fields,
        mutationId: crypto.randomUUID(),
        expectedRevision: state.view.owner.profile.revision,
      });
      if (await send()) throw new Error("profile_save_unavailable");
    },
    async retry() {
      await send();
    },
    clear() {
      reset();
    },
    dispose() {
      alive = false;
      reset();
    },
  };
}
