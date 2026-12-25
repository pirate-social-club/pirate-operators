import { isServer } from "@solidjs/web";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { createProfileClient, type ProfileClient } from "./client.ts";
import { checkAccountRestricted } from "../../live/account-restricted.ts";
import { recheckSessionOn401 } from "../../live/session-recheck.ts";
import {
  createProfileController,
  type ProfileControllerState,
  type ProfileIdentity,
} from "./controller.ts";

/** Call inside App's existing Solid owner. No effects before real bootstrap. */
export function createCommunityProfileIntegration(options: {
  communityId: () => string;
  identity: () => ProfileIdentity | null;
  ready: () => boolean;
  skipAnonymousOwnerRead?: boolean;
  client?: (communityId: string) => ProfileClient;
}) {
  const [state, setState] = createSignal<ProfileControllerState>({
    view: { kind: "loading" },
    mutation: "idle",
  });
  const key = () => {
    const value = options.identity();
    return `${options.communityId()}:${value ? `${value.scopeKey}:${value.authorId}:${value.csrf}` : "anonymous"}`;
  };
  const [stateKey, setStateKey] = createSignal("");
  let disposed = false;
  const publish = (value: ProfileControllerState) => {
    if (disposed) return;
    setStateKey(key());
    setState(value);
  };
  const safeState = (): ProfileControllerState =>
    !disposed && options.ready() && stateKey() === key()
      ? state()
      : { view: { kind: "loading" }, mutation: "idle" };
  let active: ReturnType<typeof createProfileController> | undefined;
  const [client, setClient] = createSignal<ProfileClient | undefined>(
    undefined,
  );
  let community = "";
  createEffect(
    () =>
      [
        options.ready(),
        options.communityId(),
        options.identity()?.scopeKey,
        options.identity()?.authorId,
        options.identity()?.csrf,
      ] as const,
    ([ready, id]) => {
      if (!ready || !id) {
        active?.dispose();
        active = undefined;
        setClient(undefined);
        community = "";
        setState({ view: { kind: "loading" }, mutation: "idle" });
        return;
      }
      if (community !== id || !active) {
        active?.dispose();
        community = id;
        const created = (options.client ?? createProfileClient)(id);
        setClient(created);
        active = createProfileController({
          client: created,
          identity: options.identity,
          changed: publish,
          onForbidden: () => { if (!disposed) void checkAccountRestricted(); },
          onUnauthorized: () => { if (!disposed) void recheckSessionOn401(); },
        });
      }
      if (isServer) return;
      active.sync();
      if (options.skipAnonymousOwnerRead && !options.identity()) {
        publish({ view: { kind: "anonymous" }, mutation: "idle" });
        return;
      }
      void active.load();
    },
  );
  onCleanup(() => {
    disposed = true;
    active?.dispose();
    active = undefined;
  });
  return {
    state: safeState,
    client: () => disposed ? undefined : client(),
    authorityKey: () => {
      const value = options.identity();
      return value ? `${value.scopeKey}:${value.authorId}` : "anonymous";
    },
    controller: () => active,
    ownerAccountId: () => {
      const current = safeState();
      return current.view.kind === "ready" &&
        options.identity()?.authorId === current.view.owner.profile.authorId
        ? current.view.owner.accountId
        : undefined;
    },
  };
}
export type CommunityProfileIntegration = ReturnType<
  typeof createCommunityProfileIntegration
>;
